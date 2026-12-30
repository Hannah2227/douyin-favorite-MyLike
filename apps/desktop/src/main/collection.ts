import { randomUUID } from 'node:crypto'
import type { Account, CollectionTask, Snapshot } from '../shared/contracts'
import type { Database } from './storage/client'
import type { DouyinEngine } from './douyin/engine'
import { parseLikedPage, parseMedia } from './douyin/parse'
import { AppError, publicError } from './errors'
import { PageProgress, EndConfirmation, EmptyPageTraversal } from './read-recovery'
import { collectionPolicy as policy } from './collection-policy'
import { readRecovery } from './recovery'
import type { RuntimeEventInput } from '../shared/runtime-events'

type Runner = <T>(
  accountId: string,
  operation: (check: () => void) => Promise<T>,
  background?: boolean
) => Promise<T>
type Policy = typeof policy

export class CollectionService {
  private controller: AbortController | null = null
  private loop: Promise<void> | null = null
  private current: CollectionTask | null = null
  activity: Snapshot['collectionActivity'] = null
  constructor(
    private readonly db: Pick<Database, 'call'>,
    private readonly engine: Pick<DouyinEngine, 'request' | 'cancel' | 'release' | 'snapshot'> &
      Partial<Pick<DouyinEngine, 'assertAvailable'>>,
    private readonly run: Runner,
    private readonly identity: (accountId: string, check: () => void) => Promise<Account>,
    private readonly changed: (committed?: boolean) => void,
    private readonly timing: Policy = policy,
    private readonly report: (accountId: string, event: RuntimeEventInput) => void = () => {}
  ) {}
  get running(): boolean {
    return !!this.loop
  }
  private launch(task: CollectionTask): void {
    this.current = task
    const controller = new AbortController()
    this.controller = controller
    this.loop = this.collect(task, controller.signal).finally(() => {
      this.activity = null
      this.loop = null
      this.controller = null
      this.changed()
    })
    this.changed()
  }
  async start(
    accountId: string,
    mode: CollectionTask['mode'],
    options?: { headOnly?: boolean }
  ): Promise<CollectionTask> {
    if (this.loop) throw new AppError('BUSY', '请先暂停或停止现有采集任务。')
    this.engine.assertAvailable?.(accountId, 'likes')
    const previous = await this.db.call('collection', { accountId })
    const resumeModes: CollectionTask['mode'][] = options?.headOnly ? [] : [mode]
    if (previous && resumeModes.includes(previous.mode) && previous.status !== 'completed')
      return this.control(accountId, previous.id, 'resume')
    if (mode === 'update' && previous && previous.status !== 'completed')
      return this.control(accountId, previous.id, 'resume')
    if (mode === 'incremental' && previous?.mode === 'incremental' && previous.status !== 'completed')
      return this.control(accountId, previous.id, 'resume')
    const task = await this.db.call('startCollection', {
      accountId,
      id: randomUUID(),
      mode,
      ...(options?.headOnly ? { headOnly: true } : {})
    })
    this.launch(task)
    return task
  }
  async control(
    accountId: string,
    taskId: string,
    action: 'pause' | 'resume' | 'stop'
  ): Promise<CollectionTask> {
    if (action === 'resume') {
      if (this.loop) throw new AppError('BUSY', '采集任务正在收口，请稍后继续。')
      this.engine.assertAvailable?.(accountId, 'likes')
      const task = await this.db.call('updateCollection', {
        accountId,
        taskId,
        status: 'running',
        reason: null
      })
      this.launch(task)
      return task
    }
    const ownsLoop = this.current?.id === taskId && this.current.accountId === accountId
    if (ownsLoop) {
      this.controller?.abort()
      // A pause must not cancel a foreground media request which owns the lane.
      if (this.activity === 'requesting') this.engine.cancel()
    }
    const task = await this.db.call('updateCollection', {
      accountId,
      taskId,
      status: action === 'pause' ? 'paused' : 'stopped',
      reason: action === 'pause' ? '已暂停，可继续已保存进度。' : '已停止，不会自动重启；仍可手动继续。'
    })
    if (ownsLoop) await this.loop
    this.changed()
    return task
  }
  async pause(): Promise<void> {
    if (this.loop && this.current) await this.control(this.current.accountId, this.current.id, 'pause')
  }
  private async wait(ms: number, signal: AbortSignal): Promise<void> {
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
  /** 「刷新互动数据」：只按缺失互动计数的作品逐个读取详情补齐，不重扫已完整的作品。 */
  private async collectRefresh(initial: CollectionTask, signal: AbortSignal): Promise<void> {
    const interval = 300
    let task = initial,
      retries = 0,
      identityChecked = false,
      steps = 0
    const valid = () => {
      if (signal.aborted) throw new AppError('CANCELLED', '采集已停止。')
    }
    while (!signal.aborted && task.status === 'running') {
      try {
        const target = await this.db.call('refreshMetricsNext', {
          accountId: task.accountId,
          taskId: task.id
        })
        if (!target.workId) {
          task = await this.db.call('refreshMetricsFinish', {
            accountId: task.accountId,
            taskId: task.id
          })
          this.current = task
          this.changed(true)
          break
        }
        const workId = target.workId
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
              if (!identityChecked) {
                await this.identity(task.accountId, guard)
                identityChecked = true
                guard()
              }
              this.engine.assertAvailable?.(task.accountId, 'detail')
              try {
                const payload = await this.engine.request(task.accountId, 'detail', {
                  aweme_id: workId,
                  publish_video_strategy_type: '2',
                  pc_client_type: '1'
                })
                guard()
                const media = parseMedia(payload as Record<string, unknown>)
                guard()
                const work = media.work
                const hasMetrics =
                  work.likeCount !== undefined ||
                  work.commentCount !== undefined ||
                  work.collectCount !== undefined
                return await this.db.call('refreshMetricsSave', {
                  accountId: task.accountId,
                  taskId: task.id,
                  workId,
                  ...(work.likeCount === undefined ? {} : { likeCount: work.likeCount }),
                  ...(work.commentCount === undefined ? {} : { commentCount: work.commentCount }),
                  ...(work.collectCount === undefined ? {} : { collectCount: work.collectCount }),
                  skipped: !hasMetrics
                })
              } catch (error) {
                // 作品已不可访问/无法取得详情：记为跳过并继续其余作品，不阻塞整批刷新。
                if (
                  error instanceof AppError &&
                  ['CONTENT_UNAVAILABLE', 'WORK_UNAVAILABLE'].includes(error.code)
                ) {
                  guard()
                  return await this.db.call('refreshMetricsSave', {
                    accountId: task.accountId,
                    taskId: task.id,
                    workId,
                    skipped: true
                  })
                }
                throw error
              }
            } finally {
              if (this.activity === 'requesting') this.activity = 'waiting'
            }
          },
          true
        )
        retries = 0
        task = saved
        this.current = task
        steps++
        this.changed(steps % 5 === 0)
        if (task.status === 'running') await this.wait(interval, signal)
      } catch (error) {
        if (signal.aborted) return
        const detail = publicError(error)
        if (['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING', 'TASK_CHANGED'].includes(detail.code)) return
        const recovery = readRecovery({
          source: 'likes',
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
        try {
          await this.db.call('updateCollection', {
            accountId: task.accountId,
            taskId: task.id,
            status: 'paused',
            reason: detail.message,
            errorCode: detail.code
          })
        } catch {
          console.error('[MyLike] Refresh paused; progress could not be updated.')
        }
        return
      }
    }
  }
  private async collect(initial: CollectionTask, signal: AbortSignal): Promise<void> {
    if (initial.mode === 'refresh') {
      await this.collectRefresh(initial, signal)
      return
    }
    const progress = new PageProgress()
    const ending = new EndConfirmation()
    let traversal = new EmptyPageTraversal(initial.cursor)
    let task = initial,
      retries = 0,
      segmentPages = 0,
      segmentStart = Date.now()
    const noAvailableItems =
      '平台暂未返回可采集内容，可能是临时限制或内容不可访问，尚未确认末尾。断点已保留，请稍后继续。'
    const valid = () => {
      if (signal.aborted) throw new AppError('CANCELLED', '采集已停止。')
    }
    while (!signal.aborted && task.status === 'running') {
      try {
        this.engine.assertAvailable?.(task.accountId, 'likes')
        const recycled =
          segmentPages >= this.timing.pagesPerSegment || Date.now() - segmentStart >= this.timing.segmentMs
        if (recycled) {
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
          segmentPages = 0
          segmentStart = Date.now()
        }
        this.activity = 'waiting'
        this.changed()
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
              const page = parseLikedPage(
                await this.engine.request(task.accountId, 'likes', {
                  sec_user_id: account.remoteId!,
                  max_cursor: traversal.cursor,
                  min_cursor: '0',
                  count: '18',
                  publish_video_strategy_type: '2',
                  pc_client_type: '1'
                }),
                { allowEmpty: true }
              )
              guard()
              const confirmed = ending.check(
                `${task.phase}:${traversal.cursor}`,
                page.items.map((item) => item.id),
                page.hasMore
              )
              if (page.hasMore && !page.items.length) {
                traversal.check(page.cursor)
                this.activity = 'probing'
                return null
              }
              if (!confirmed) {
                this.activity = 'confirming'
                this.report(task.accountId, {
                  kind: 'task',
                  message: '喜欢采集收到结束标记，稍后在同一断点再次确认。'
                })
                this.changed()
                return null
              }
              progress.check(
                task.phase,
                page.items.map((item) => item.id),
                page.hasMore
              )
              const saved = await this.db.call('saveCollectionPage', {
                accountId: task.accountId,
                taskId: task.id,
                remoteId: account.remoteId!,
                checkpointCursor: task.cursor,
                requestCursor: traversal.cursor,
                traversedCursors: traversal.requests,
                ...page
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
          task = saved
          traversal = new EmptyPageTraversal(task.cursor)
          retries = 0
        }
        this.current = task
        segmentPages++
        this.changed()
        if (task.status === 'running')
          await this.wait(saved ? this.timing.interval : this.timing.retry, signal)
      } catch (error) {
        if (signal.aborted) return
        const detail = publicError(error)
        ending.reset()
        traversal = new EmptyPageTraversal(task.cursor)
        const recovery = readRecovery({
          source: 'likes',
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
        try {
          await this.db.call('updateCollection', {
            accountId: task.accountId,
            taskId: task.id,
            status: 'paused',
            reason: ['EMPTY_PAGE', 'EMPTY_RESPONSE'].includes(detail.code)
              ? noAvailableItems
              : detail.message,
            errorCode: ['EMPTY_PAGE', 'EMPTY_RESPONSE', 'EMPTY_PAGE_LIMIT'].includes(detail.code)
              ? 'NO_AVAILABLE_ITEMS'
              : detail.code
          })
        } catch {
          console.error('[MyLike] Collection paused; progress could not be updated.')
        }
        return
      }
    }
  }
}
