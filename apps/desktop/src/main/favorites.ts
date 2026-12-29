import { randomUUID } from 'node:crypto'
import type { Account, FavoritesTask, Snapshot } from '../shared/contracts'
import type { Database } from './storage/client'
import type { DouyinEngine } from './douyin/engine'
import { parseFavoriteFolders, parseFavoritesPage } from './douyin/parse'
import { AppError, publicError } from './errors'
import { PageProgress, EndConfirmation, EmptyPageTraversal } from './read-recovery'
import { COLLECTION_PAGE_SIZE, collectionPolicy as policy } from './collection-policy'
import { readRecovery } from './recovery'
import type { RuntimeEventInput } from '../shared/runtime-events'
import { favoriteReadOperation } from '../shared/task-presentation'

type Runner = <T>(
  accountId: string,
  operation: (check: () => void) => Promise<T>,
  background?: boolean
) => Promise<T>
export class FavoritesService {
  private loop: Promise<void> | null = null
  private controller: AbortController | null = null
  private current: FavoritesTask | null = null
  activity: Snapshot['favoritesActivity'] = null
  constructor(
    private readonly db: Pick<Database, 'call'>,
    private readonly engine: Pick<DouyinEngine, 'request' | 'cancel' | 'release' | 'snapshot'> &
      Partial<Pick<DouyinEngine, 'assertAvailable'>>,
    private readonly run: Runner,
    private readonly identity: (accountId: string, check: () => void) => Promise<Account>,
    private readonly changed: (committed?: boolean) => void,
    private readonly timing = policy,
    private readonly report: (accountId: string, event: RuntimeEventInput) => void = () => {},
    private readonly interrupted?: (task: FavoritesTask) => void
  ) {}
  get running() {
    return !!this.loop
  }
  async start(accountId: string, mode: 'sync' | 'update' = 'sync'): Promise<FavoritesTask> {
    if (this.loop) throw new AppError('BUSY', '请先暂停现有收藏同步任务。')
    const previous = await this.db.call('favoritesTask', { accountId, mode })
    this.engine.assertAvailable?.(accountId, favoriteReadOperation(previous))
    const task = await this.db.call('favoritesStart', { accountId, id: randomUUID(), mode })
    this.launch(task)
    return task
  }
  async control(
    accountId: string,
    taskId: string,
    action: 'pause' | 'resume' | 'stop',
    mode: 'sync' | 'update' = 'sync'
  ): Promise<FavoritesTask> {
    if (action === 'resume' && this.loop) throw new AppError('BUSY', '收藏同步正在收口，请稍后继续。')
    if (action === 'resume') {
      const previous = await this.db.call('favoritesTask', { accountId, mode })
      if (previous?.id === taskId) this.engine.assertAvailable?.(accountId, favoriteReadOperation(previous))
    }
    const owns = this.current?.id === taskId && this.current.accountId === accountId
    if (owns && action !== 'resume') {
      this.controller?.abort()
      if (this.activity === 'requesting') this.engine.cancel()
    }
    const task = await this.db.call('favoritesUpdate', {
      accountId,
      taskId,
      mode,
      status: action === 'resume' ? 'running' : action === 'pause' ? 'paused' : 'stopped',
      reason: action === 'resume' ? null : '收藏同步已暂停，可继续已保存的分页和收藏夹进度。'
    })
    if (action === 'resume') this.launch(task)
    else if (owns) await this.loop
    this.changed()
    return task
  }
  async pause() {
    if (this.loop && this.current)
      await this.control(this.current.accountId, this.current.id, 'pause', this.current.mode)
  }
  private parameters(cursor: string, folderId: string | null) {
    return {
      cursor,
      count: COLLECTION_PAGE_SIZE,
      ...(folderId ? { collects_id: folderId } : {})
    }
  }
  private launch(task: FavoritesTask) {
    this.current = task
    const controller = new AbortController()
    this.controller = controller
    this.loop = Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return this.collect(task, controller.signal)
      })
      .finally(() => {
        this.loop = null
        this.controller = null
        this.activity = null
        this.changed()
      })
    void this.loop.catch(() => console.error('[MyLike] Favorites task could not persist its state.'))
    this.changed()
  }
  private async wait(ms: number, signal: AbortSignal) {
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
  private async collect(initial: FavoritesTask, signal: AbortSignal) {
    const progress = new PageProgress()
    const ending = new EndConfirmation()
    let traversal = new EmptyPageTraversal(initial.cursor)
    let folderFailures = 0
    let task = initial,
      retries = 0,
      pages = 0,
      started = Date.now()
    const valid = () => {
      if (signal.aborted) throw new AppError('CANCELLED', '收藏同步已停止。')
    }
    while (!signal.aborted && task.status === 'running') {
      try {
        this.engine.assertAvailable?.(
          task.accountId,
          task.stage === 'all' ? 'favorites' : task.stage === 'folders' ? 'folders' : 'folderItems'
        )
        if (pages >= this.timing.pagesPerSegment || Date.now() - started >= this.timing.segmentMs) {
          this.activity = 'recycling'
          this.changed()
          await this.run(
            task.accountId,
            async (check) => {
              check()
              valid()
              if (this.engine.snapshot().status !== 'visible') this.engine.release()
            },
            true
          )
          await this.wait(this.timing.cooldown, signal)
          valid()
          pages = 0
          started = Date.now()
        }
        this.activity = 'waiting'
        this.changed()
        let nextDelay = this.timing.interval
        const saved = await this.run(
          task.accountId,
          async (check) => {
            const guard = () => {
              check()
              valid()
            }
            guard()
            this.activity = 'requesting'
            this.changed()
            try {
              const account = await this.identity(task.accountId, guard)
              guard()
              const result = await this.engine.request(
                task.accountId,
                task.stage === 'all' ? 'favorites' : task.stage === 'folders' ? 'folders' : 'folderItems',
                this.parameters(traversal.cursor, task.folderId),
                { collectionTaskId: task.id }
              )
              guard()
              const page =
                task.stage === 'folders'
                  ? parseFavoriteFolders(result, { allowEmpty: true })
                  : parseFavoritesPage(result, { allowEmpty: true })
              const received = 'folders' in page ? page.folders.length : page.received
              if (page.hasMore && !received) {
                ending.reset()
                const confirming = traversal.check(page.cursor, 'favorites') === 'confirm'
                if (confirming) nextDelay = this.timing.retry
                this.activity = confirming ? 'confirming' : 'probing'
                this.changed()
                return null
              }
              const ids =
                'folders' in page
                  ? page.folders.map((folder) => folder.id)
                  : page.items.map((item) => item.id)
              if (
                !ending.check(`${task.stage}:${task.folderId ?? ''}:${traversal.cursor}`, ids, page.hasMore)
              ) {
                traversal.pendingEnd()
                nextDelay = this.timing.retry
                this.activity = 'confirming'
                this.report(task.accountId, {
                  kind: 'task',
                  message: '收藏同步收到结束标记，稍后在同一断点再次确认。'
                })
                this.changed()
                return null
              }
              progress.check(`${task.stage}:${task.folderId ?? ''}`, ids, page.hasMore)
              const saved = await this.db.call('favoritesSave', {
                accountId: task.accountId,
                taskId: task.id,
                mode: task.mode,
                remoteId: account.remoteId!,
                stage: task.stage,
                folderId: task.folderId,
                requestCursor: traversal.cursor,
                checkpointCursor: task.cursor,
                traversedCursors: traversal.requests,
                ...page,
                incomplete: traversal.requests.length > 1
              })
              this.changed(true)
              return saved
            } finally {
              if (this.activity !== 'confirming' && this.activity !== 'probing') this.activity = 'waiting'
            }
          },
          true
        )
        if (saved) {
          if (
            task.stage === 'folder' &&
            saved.folderId !== task.folderId &&
            !saved.issues?.some((i) => i.folderId === task.folderId)
          )
            folderFailures = 0
          task = saved
          retries = 0
          traversal = new EmptyPageTraversal(task.cursor)
        }
        this.current = task
        pages++
        this.changed()
        if (task.status === 'running') await this.wait(nextDelay, signal)
      } catch (error) {
        if (signal.aborted) return
        const detail = publicError(error)
        ending.reset()
        traversal.resetConfirmation()
        const recovery = readRecovery({
          source: 'favorites',
          code: detail.code,
          retries,
          baseDelay: this.timing.retry,
          visible: this.engine.snapshot().status === 'visible'
        })
        if (recovery) {
          this.activity = recovery.activity
          this.changed()
          if (recovery.rebuild) {
            try {
              await this.run(
                task.accountId,
                async (check) => {
                  check()
                  valid()
                  this.engine.release()
                },
                true
              )
            } catch {
              if (signal.aborted) return
            }
          }
          retries++
          await this.wait(recovery.delay, signal)
          continue
        }
        if (
          task.stage === 'folder' &&
          task.folderId &&
          [
            'INVALID_RESPONSE',
            'UPSTREAM_CHANGED',
            'EMPTY_PAGE',
            'EMPTY_PAGE_LIMIT',
            'EMPTY_RESPONSE',
            'CURSOR_STALLED',
            'END_UNCONFIRMED'
          ].includes(detail.code) &&
          ++folderFailures < 3
        ) {
          const folderId = task.folderId
          try {
            task = await this.db.call('favoritesDefer', {
              mode: task.mode,
              accountId: task.accountId,
              taskId: task.id,
              folderId,
              requestCursor: task.cursor,
              reason: detail.message,
              errorCode: detail.code
            })
          } catch {
            await this.db.call('favoritesUpdate', {
              mode: task.mode,
              accountId: task.accountId,
              taskId: task.id,
              status: 'paused',
              reason: '收藏夹异常状态未能保存，已停止后续请求并保留原断点。',
              errorCode: 'STORAGE_ERROR'
            })
            return
          }
          this.report(task.accountId, {
            kind: 'task',
            operation: 'folderItems',
            code: 'FOLDER_DEFERRED',
            message: `收藏夹 ${folderId} 暂缓同步：${detail.message} 已保留原有分类并继续其他收藏夹。`
          })
          this.current = task
          retries = 0
          traversal = new EmptyPageTraversal(task.cursor)
          this.changed(true)
          continue
        }
        try {
          const paused = await this.db.call('favoritesUpdate', {
            accountId: task.accountId,
            taskId: task.id,
            mode: task.mode,
            status: 'paused',
            reason:
              folderFailures >= 3
                ? '连续多个收藏夹异常，可能为平台整体故障，已暂停并保留各夹断点。'
                : detail.message,
            errorCode: detail.code
          })
          if (detail.code === 'VERIFICATION_REQUIRED' && !signal.aborted) this.interrupted?.(paused)
        } catch {
          console.error('[MyLike] Favorites progress could not be updated.')
        }
        return
      }
    }
  }
}
