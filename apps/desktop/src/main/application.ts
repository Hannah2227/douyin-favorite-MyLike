import { COLLECTION_PAGE_SIZE } from './collection-policy'
import { PlaybackRequests } from './playback-requests'
import { HealthMonitor } from './health'
import { favoriteReadOperation } from '../shared/task-presentation'
import { douyinWorkLink } from '../shared/work-link'
import type { HealthSnapshot } from '../shared/health'
import { FavoritesService } from './favorites'
import { FavoriteActions } from './favorite-actions'
import { app, shell, clipboard, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  Account,
  Command,
  CollectionTask,
  Diagnostics,
  FavoritesTask,
  MobileLibrarySource,
  PlaybackScope,
  Query,
  Snapshot
} from '../shared/contracts'
import { Database } from './storage/client'
import { DouyinEngine } from './douyin/engine'
import {
  parseIdentity,
  parseLikedPage,
  parseLikeState,
  parseWork,
  parseWriteResult,
  parseFavoriteFolders,
  parseFavoritesPage
} from './douyin/parse'
import { Authentication } from './authentication'
import type { AccessTarget } from './douyin/page-state'
import type { Operation } from './douyin/page-request'
import { AppError } from './errors'
import { version } from '../../package.json'
import { RequestLane } from './request-lane'
import { CollectionService, likedParameters } from './collection'
import { AccountService } from './accounts'
import { DataMaintenance } from './data-maintenance'
import { UnlikeService } from './unlike'
import { metadataBytes } from './storage/usage'
import { runtimeEventCategory, type RuntimeEventInput } from '../shared/runtime-events'
import { runExport, saveMobileLibrary } from './mobile-export'
import { themeSchema, type Theme } from '../shared/preferences'
import { rememberedBounds } from './window-state'

const storedTheme = themeSchema.catch('dark')
export const themeColors = {
  light: { color: '#f2f3f7', symbolColor: '#202436' },
  classic: { color: '#13131a', symbolColor: '#ececf2' },
  dark: { color: '#181818', symbolColor: '#f2f2f2' }
}

export class Application {
  private readonly health = new HealthMonitor()
  private readonly healthRuns = new Map<string, Promise<HealthSnapshot>>()
  private readonly healthAfterAuth = new Set<string>()
  private readonly accessChecks = new Map<string, { accountId: string; operation: string; at: number }>()
  private playerVisible = false
  private busy = false
  private epoch = 0
  private libraryRevision = 0
  private watchedRevision = 0
  private readonly playbackRequests: PlaybackRequests
  private closing = false
  private exportingMobileLibrary = false
  private exportJob?: Promise<unknown>
  private accountAction: Promise<unknown> | null = null
  private readonly accounts: AccountService
  private readonly maintenance: DataMaintenance
  private readonly lane = new RequestLane()
  private readonly favorites: FavoritesService
  private readonly favoriteActions: FavoriteActions
  private readonly collection: CollectionService
  private readonly unlike: UnlikeService
  private readonly authentication: Authentication
  private admission: Promise<void> = Promise.resolve()
  constructor(
    readonly database: Database,
    readonly engine: DouyinEngine,
    private readonly changed: () => void,
    private readonly parent: () => BrowserWindow | null = () => null,
    storageWarning: () => string | undefined = () => undefined,
    private readonly small?: import('./small-window').SmallWindow
  ) {
    this.playbackRequests = new PlaybackRequests(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      parent
    )
    engine.setObserver((accountId, event) => this.record(accountId, event))
    this.authentication = new Authentication(
      engine,
      this.run.bind(this),
      async (accountId, target, check, kind) => {
        await this.verifyAccess(accountId, target, check, kind === 'login')
        if (this.healthAfterAuth.delete(accountId) && !this.authentication.hasPendingCollection(accountId))
          setTimeout(() => {
            if (!this.closing) void this.checkHealth(accountId).catch(() => {})
          }, 0)
      },
      changed,
      this.record.bind(this)
    )
    engine.setAttentionHandler((event) => {
      if (event.type === 'closed') this.healthAfterAuth.delete(event.accountId)
      if (event.type === 'required') this.clearAccessChecks(event.accountId)
      if (!this.closing) this.authentication.handle(event)
    })
    this.collection = new CollectionService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) this.libraryRevision++
        changed()
      },
      undefined,
      this.record.bind(this),
      this.resumeAfterVerification.bind(this)
    )
    this.favorites = new FavoritesService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) this.libraryRevision++
        changed()
      },
      undefined,
      this.record.bind(this),
      this.resumeAfterVerification.bind(this)
    )
    this.unlike = new UnlikeService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) this.libraryRevision++
        changed()
      }
    )
    this.favoriteActions = new FavoriteActions(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      () => {
        this.libraryRevision++
        changed()
      }
    )
    this.accounts = new AccountService(
      database,
      engine,
      this.exclusive.bind(this),
      this.active.bind(this),
      this.quiesce.bind(this),
      changed
    )
    this.maintenance = new DataMaintenance(storageWarning)
  }
  private record(accountId: string, event: RuntimeEventInput) {
    if (!this.closing && event.operation && event.code !== 'FAVORITE_PAGE_SKIPPED') {
      if (event.operation !== 'self' || event.code)
        this.health.observe(accountId, event.operation, event.code, undefined, false, event.rule)
      this.changed()
    }
    if (this.closing || !runtimeEventCategory(event)) return
    void this.database
      .call('appendRuntimeEvent', { accountId, event })
      .then(() => this.changed())
      .catch(() => console.error('[MyLike] Runtime record could not be saved.'))
  }
  async snapshot(): Promise<Snapshot> {
    const data = await this.database.call('appSnapshot', undefined)
    const { activeAccountId } = data
    return {
      ...data,
      theme: storedTheme.parse(data.theme),
      engine: this.engine.snapshot(),
      authentication: this.authentication.snapshot(),
      health: activeAccountId ? this.health.snapshot(activeAccountId) : null,
      busy: this.busy,
      recovery: activeAccountId ? this.engine.recovery(activeAccountId) : [],
      accessChecks: [...this.accessChecks.values()].filter((item) => item.accountId === activeAccountId),
      collectionActivity: this.collection.activity,
      favoritesActivity: this.favorites.activity,
      libraryRevision: this.libraryRevision,
      watchedRevision: this.watchedRevision,
      version
    }
  }
  async applyAppearance(theme?: Theme): Promise<void> {
    const value = theme ?? storedTheme.parse(await this.database.call('setting', { key: 'theme' }))
    const colors =
      this.playerVisible && value === 'light'
        ? { color: '#111113', symbolColor: '#ececf2' }
        : themeColors[value]
    const win = this.parent()
    if (!win || win.isDestroyed()) return
    win.setBackgroundColor(colors.color)
    if (this.small) this.small.setOverlay(colors)
    else if (process.platform === 'win32') win.setTitleBarOverlay({ ...colors, height: 30 })
  }
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.admission
    let release!: () => void
    this.admission = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await action()
    } finally {
      release()
    }
  }
  private async active(accountId: string): Promise<Account> {
    const account = await this.database.call('activeAccount', undefined)
    if (!account || account.id !== accountId)
      throw new AppError('ACCOUNT_CHANGED', '操作账号已变化，请重新选择。')
    return account
  }
  private async currentPlaybackWork(scope: PlaybackScope & { workId: string }) {
    const queue = await this.database.call('queueState', { accountId: scope.accountId })
    if (
      !queue ||
      queue.queueId !== scope.queueId ||
      queue.revision !== scope.revision ||
      queue.work.id !== scope.workId
    )
      throw new AppError('QUEUE_CHANGED', '播放作品已变化，请在当前作品重新操作。')
    return queue
  }
  private async likeCurrent(scope: PlaybackScope & { workId: string }): Promise<{ liked: true }> {
    const { accountId, workId } = scope
    await this.active(accountId)
    this.assertAvailable(accountId, ['detail'])
    return this.run(accountId, async (check) => {
      const verifyTarget = async () => {
        check()
        if (this.unlike.running) throw new AppError('BUSY', '请等待当前取消点赞或收藏任务结束。')
        if ((await this.currentPlaybackWork(scope)).source === 'local')
          throw new AppError('INVALID_INPUT', '本地库的抖音状态仅供查看。')
        await this.database.call('likeWriteGuard', { accountId, workId })
        check()
      }
      const read = () => this.engine.request(accountId, 'detail', { aweme_id: workId })
      await verifyTarget()
      const account = await this.identity(accountId, check)
      const detail = await read()
      const liked = parseLikeState(detail, workId)
      const work = parseWork(detail.aweme_detail)
      await verifyTarget()
      if (!liked) {
        this.assertAvailable(accountId, ['likeAdd'])
        try {
          parseWriteResult(await this.engine.request(accountId, 'likeAdd', { aweme_id: workId }))
        } catch (error) {
          if (error instanceof AppError && error.code === 'API_REJECTED') throw error
          throw new AppError('WRITE_UNCONFIRMED', '点赞结果未确认。再次点击时会先核对抖音上的状态。')
        }
        try {
          if (!parseLikeState(await read(), workId)) throw new Error('Like not confirmed')
        } catch {
          throw new AppError('WRITE_UNCONFIRMED', '抖音尚未确认点赞状态。再次点击时会先核对。')
        }
      }
      await this.database.call('savePage', {
        accountId,
        remoteId: account.remoteId!,
        items: [work],
        preserveCheckpoint: true,
        cursor: '0',
        hasMore: false
      })
      this.libraryRevision++
      this.changed()
      return { liked: true }
    })
  }
  private async run<T>(
    accountId: string,
    operation: (check: () => void) => Promise<T>,
    background = false
  ): Promise<T> {
    const epoch = this.epoch
    const check = () => {
      if (epoch !== this.epoch) throw new AppError('CANCELLED', '操作已停止，旧结果已丢弃。')
    }
    return this.lane.run(background, async () => {
      await this.exclusive(async () => {
        if (this.closing) throw new AppError('CLOSING', '应用正在退出，未发送新的请求。')
        if (this.accountAction) throw new AppError('BUSY', '账号操作正在收口，请稍候。')
        check()
        await this.active(accountId)
        this.busy = true
      })
      this.changed()
      try {
        const result = await operation(check)
        check()
        return result
      } finally {
        this.busy = false
        this.changed()
      }
    })
  }
  private async identity(accountId: string, check: () => void): Promise<Account> {
    const identity = parseIdentity(await this.engine.request(accountId, 'self'))
    check()
    try {
      const account = await this.database.call('bindAccount', { accountId, ...identity })
      check()
      this.health.observe(accountId, 'self')
      return account
    } catch (error) {
      if (error instanceof AppError) this.health.observe(accountId, 'self', error.code)
      if (error instanceof AppError && ['IDENTITY_MISMATCH', 'DUPLICATE_ACCOUNT'].includes(error.code))
        this.engine.requireAttention(accountId, 'login', { operation: 'self', parameters: {} })
      throw error
    }
  }
  private async verifyAccess(
    accountId: string,
    target: AccessTarget | null,
    check: () => void,
    loginCheck = false
  ): Promise<Account> {
    const account = await this.active(accountId)
    this.assertAvailable(accountId, target ? [target.operation] : [])
    check()
    let identity: ReturnType<typeof parseIdentity>
    try {
      identity = parseIdentity(
        await this.engine.request(accountId, 'self', {}, { recovery: true, loginCheck })
      )
    } catch (error) {
      // Before login, self can reject with HTTP 200 instead of an empty user.
      // Only this identity check uses the two-second login cadence. Explicit
      // HTTP rate limits and failures of the blocked business API stay distinct.
      if (loginCheck && error instanceof AppError && error.code === 'API_REJECTED')
        throw new AppError('LOGIN_PENDING', '尚未取得已登录身份，请完成窗口中的登录。')
      throw error
    }
    check()
    if (account.remoteId && account.remoteId !== identity.remoteId)
      throw new AppError(
        'IDENTITY_MISMATCH',
        '窗口登录的身份与这个账号不一致，请切回原账号或添加新的本地账号。'
      )
    if (target && target.operation !== 'self') {
      const data = await this.engine.request(
        accountId,
        target.operation,
        target.operation === 'likes'
          ? { ...target.parameters, sec_user_id: identity.remoteId }
          : target.parameters,
        { recovery: true }
      )
      check()
      const options = { allowEmpty: this.authentication.hasPendingCollection(accountId) }
      if (target.operation === 'likes') parseLikedPage(data, options)
      else if (target.operation === 'folders') parseFavoriteFolders(data, options)
      else if (['favorites', 'folderItems'].includes(target.operation)) parseFavoritesPage(data, options)
      else if (target.operation === 'detail') {
        if (String(data.aweme_detail?.aweme_id) !== target.parameters.aweme_id)
          throw new AppError('WORK_UNAVAILABLE', '原作品详情尚未恢复，请稍后重试。')
      }
    }
    check()
    const state = await this.engine.pageState(accountId)
    check()
    if (!state.ready) throw new AppError('BROWSER_NOT_READY', '抖音页面尚未就绪，请稍候核验。')
    if (state.captcha) throw new AppError('VERIFICATION_REQUIRED', '请先完成抖音窗口中的安全验证。')
    const bound = await this.database.call('bindAccount', { accountId, ...identity })
    check()
    // Only the complete read-only recovery check grants this UI evidence.
    // A healthy self response followed by a failed target must not unlock it.
    this.health.observe(accountId, 'self')
    const at = Date.now()
    for (const operation of new Set(['self', target?.operation ?? 'self']))
      this.accessChecks.set(JSON.stringify([accountId, operation]), { accountId, operation, at })
    return bound
  }
  private resumeAfterVerification(task: CollectionTask | FavoritesTask) {
    const { accountId, id, updatedAt } = task
    const epoch = this.epoch
    this.authentication.afterVerification(accountId, () => {
      void this.exclusive(async () => {
        const busy = () =>
          this.closing ||
          this.accountAction ||
          epoch !== this.epoch ||
          this.collection.running ||
          this.favorites.running ||
          this.unlike.running ||
          this.authentication.snapshot()
        if (busy()) return
        await this.active(accountId)
        const current =
          'stage' in task
            ? await this.database.call('favoritesTask', { accountId, mode: task.mode })
            : await this.database.call('collection', { accountId })
        if (
          busy() ||
          current?.id !== id ||
          current.status !== 'paused' ||
          current.updatedAt !== updatedAt ||
          current.cursor !== task.cursor ||
          current.errorCode !== task.errorCode
        )
          return
        if ('stage' in task) await this.favorites.control(accountId, id, 'resume', task.mode)
        else await this.collection.control(accountId, id, 'resume')
      }).catch(() =>
        this.record(accountId, { kind: 'auth', message: '验证后未能自动续采，请检查任务状态。' })
      )
    })
  }
  private async checkHealth(accountId: string): Promise<HealthSnapshot> {
    if (this.authentication.hasPendingCollection(accountId))
      throw new AppError('BUSY', '请先在抖音窗口完成验证，采集会自动继续。')
    const existing = this.healthRuns.get(accountId)
    if (existing) return existing
    const run = (async () => {
      await this.active(accountId)
      this.engine.allowAttention()
      this.health.begin(accountId)
      this.changed()
      let completed = false
      try {
        await this.run(accountId, async (check) => {
          const identityWaiting = this.engine.recovery(accountId).some((r) => r.operation === 'self')
          let identity: Account
          try {
            identity = await this.verifyAccess(accountId, null, check, true)
          } catch (caught) {
            const error =
              caught instanceof AppError
                ? caught
                : new AppError('STORAGE_ERROR', '暂时无法读取本地账号信息。')
            if (error instanceof AppError) {
              this.health.observe(accountId, 'self', error.code, error.retryAt, !identityWaiting, error.rule)
              if (
                [
                  'AUTH_REQUIRED',
                  'LOGIN_PENDING',
                  'IDENTITY_MISMATCH',
                  'DUPLICATE_ACCOUNT',
                  'VERIFICATION_REQUIRED'
                ].includes(error.code)
              ) {
                this.healthAfterAuth.add(accountId)
                this.engine.requireAttention(
                  accountId,
                  error.code === 'VERIFICATION_REQUIRED' ? 'verification' : 'login',
                  { operation: 'self', parameters: {} }
                )
              }
            }
            if (error instanceof AppError && ['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING'].includes(error.code))
              throw error
            return
          }
          const favorites = await this.database.call('favoritesTask', { accountId })
          const targets: AccessTarget[] = [
            {
              operation: 'likes',
              parameters: likedParameters(identity.remoteId!, '0')
            },
            { operation: 'favorites', parameters: { cursor: '0', count: COLLECTION_PAGE_SIZE } },
            { operation: 'folders', parameters: { cursor: '0', count: COLLECTION_PAGE_SIZE } }
          ]
          if (favorites?.stage === 'folder' && favorites.folderId)
            targets.push({
              operation: 'folderItems',
              parameters: {
                collects_id: favorites.folderId,
                cursor: '0',
                count: COLLECTION_PAGE_SIZE
              }
            })
          for (const issue of (favorites?.issues ?? []).slice(0, 5))
            targets.push({
              operation: 'folderItems',
              parameters: { collects_id: issue.folderId, cursor: '0', count: COLLECTION_PAGE_SIZE }
            })
          const seen = new Set<string>(),
            failed = new Set<string>()
          let attention = false
          for (const target of targets) {
            check()
            const key = JSON.stringify(target)
            if (seen.has(key)) continue
            seen.add(key)
            let attempted = false
            try {
              this.engine.assertAvailable(accountId, target.operation)
              attempted = true
              const data = await this.engine.request(accountId, target.operation, target.parameters, {
                recovery: true
              })
              const page =
                target.operation === 'likes'
                  ? parseLikedPage(data, { allowEmpty: true })
                  : target.operation === 'folders'
                    ? parseFavoriteFolders(data, { allowEmpty: true })
                    : parseFavoritesPage(data, { allowEmpty: true })
              // Refresh folder-item evidence even after a completed sync. Otherwise
              // its old successful entry expires while the manual check never revisits it.
              if (
                'folders' in page &&
                page.folders.length &&
                !targets.some((t) => t.operation === 'folderItems')
              )
                targets.push({
                  operation: 'folderItems',
                  parameters: { collects_id: page.folders[0]!.id, cursor: '0', count: COLLECTION_PAGE_SIZE }
                })
              if (page.hasMore && ('folders' in page ? !page.folders.length : !page.items.length))
                throw new AppError('EMPTY_PAGE', '暂时未能取得可用内容，请稍后核验。')
              check()
              if (failed.has(target.operation)) continue
              this.health.observe(accountId, target.operation)
            } catch (error) {
              if (!(error instanceof AppError)) throw error
              if (['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING'].includes(error.code)) throw error
              // One failed operation counts once per explicit round, even with several folders.
              const first = !failed.has(target.operation)
              failed.add(target.operation)
              this.health.observe(
                accountId,
                target.operation,
                error.code,
                error.retryAt,
                first && attempted,
                error.rule
              )
              if (['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)) {
                this.healthAfterAuth.add(accountId)
                attention = true
                this.engine.requireAttention(
                  accountId,
                  error.code === 'AUTH_REQUIRED' ? 'login' : 'verification',
                  target
                )
                break
              }
            }
          }
          // A healthy folder cannot erase the failure of another checked folder.
          for (const operation of failed) {
            const entry = this.health.snapshot(accountId).entries.find((e) => e.operation === operation)
            if (entry?.status === 'normal') this.health.observe(accountId, operation, 'INVALID_RESPONSE')
          }
          if ((favorites?.issues?.length ?? 0) > 5)
            this.health.observe(accountId, 'folderItems', 'MORE_CHECKS')
          if (!attention && !this.authentication.hasPendingCollection(accountId)) {
            this.engine.hide(accountId)
            this.authentication.stop()
          }
        })
        completed = true
        return this.health.snapshot(accountId)
      } catch (error) {
        if (
          error instanceof AppError &&
          ['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING', 'BUSY', 'TASK_CHANGED'].includes(error.code)
        )
          throw error
        const failure =
          error instanceof AppError ? error : new AppError('STORAGE_ERROR', '暂时无法完成本地检查。')
        this.health.observe(accountId, 'self', failure.code, failure.retryAt, true, failure.rule)
        completed = true
        this.record(accountId, {
          kind: 'task',
          operation: 'self',
          code: failure.code,
          message: '状态核验未完成，请查看诊断详情。'
        })
        return this.health.snapshot(accountId)
      } finally {
        this.health.finish(accountId, completed)
        this.changed()
      }
    })()
    const result = run.then(() => this.health.snapshot(accountId))
    this.healthRuns.set(accountId, result)
    try {
      return await result
    } finally {
      if (this.healthRuns.get(accountId) === result) this.healthRuns.delete(accountId)
    }
  }
  private async collectionAction(
    accountId: string,
    source: 'likes' | 'favorites',
    action: 'top' | 'down' | 'stop'
  ) {
    await this.active(accountId)
    if (source === 'favorites') {
      if (action === 'stop') {
        const normal = await this.database.call('favoritesTask', { accountId }),
          top = await this.database.call('favoritesTask', { accountId, mode: 'update' })
        for (const task of [normal, top])
          if (task && task.status !== 'completed' && task.status !== 'stopped')
            await this.execute('favoritesControl', {
              accountId,
              taskId: task.id,
              mode: task.mode,
              action: 'stop'
            })
      } else await this.execute('favoritesStart', { accountId, mode: action === 'top' ? 'update' : 'sync' })
      return
    }
    const task = await this.database.call('collection', { accountId })
    if (action === 'stop') {
      if (task && task.status !== 'completed' && task.status !== 'stopped')
        await this.execute('collectionControl', { accountId, taskId: task.id, action: 'stop' })
      return
    }
    if (action === 'top') {
      await this.execute('collectionStart', { accountId, mode: 'incremental' })
      return
    }
    if (task && task.status !== 'completed') {
      // Finish an interrupted head before continuing its preserved historical cursor.
      this.assertAvailable(accountId, ['likes'])
      if (task.mode === 'incremental') {
        await this.exclusive(async () => {
          await this.active(accountId)
          if (this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先停止当前任务。')
          this.assertAvailable(accountId, ['likes'])
          await this.database.call('updateCollection', {
            accountId,
            taskId: task.id,
            status: task.status,
            reason: task.reason,
            mode: 'update'
          })
          await this.collection.control(accountId, task.id, 'resume')
        })
      } else await this.execute('collectionControl', { accountId, taskId: task.id, action: 'resume' })
    } else {
      const checkpoint = await this.database.call('checkpoint', { accountId })
      const mode = task?.tailCursor != null && !checkpoint?.hasMore ? 'recheck' : 'update'
      await this.execute('collectionStart', { accountId, mode })
    }
  }
  private clearAccessChecks(accountId: string): void {
    for (const [key, item] of this.accessChecks)
      if (item.accountId === accountId) this.accessChecks.delete(key)
  }
  private assertAvailable(accountId: string, operations: Operation[]): void {
    for (const operation of new Set<Operation>(['self', ...operations]))
      this.engine.assertAvailable(accountId, operation)
  }
  private async favoriteReadOperation(
    accountId: string,
    mode: 'sync' | 'update' = 'sync'
  ): Promise<Operation> {
    const task = await this.database.call('favoritesTask', { accountId, mode })
    return favoriteReadOperation(task)
  }
  private async quiesce(): Promise<void> {
    await this.unlike.stop()
    await this.favoriteActions.idle(true)
    const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
    this.epoch++
    this.engine.release()

    await paused
    await this.lane.idle()
  }
  private async exportMobileLibrary(accountId: string, source: MobileLibrarySource = 'likes') {
    if (this.exportingMobileLibrary) throw new AppError('BUSY', '请先完成当前清单导出。')
    this.exportingMobileLibrary = true
    const epoch = this.epoch
    try {
      await this.active(accountId)
      const count = await this.database.call('mobileLibraryCount', { accountId, source })
      const label = source === 'favorites' ? '收藏' : '喜欢'
      if (!count) throw new AppError('EXPORT_EMPTY', `当前账号没有可导出的${label}作品。`)
      const owner = this.parent()
      if (this.closing || !owner || owner.isDestroyed())
        throw new AppError('CLOSING', '窗口已关闭，未导出清单。')
      const selected = await dialog.showSaveDialog(owner, {
        title: `导出 ${count} 条${label}作品`,
        defaultPath: join(
          app.getPath('documents'),
          `MyLike-${label}-${new Date().toISOString().slice(0, 10)}.mylike.json`
        ),
        filters: [{ name: 'MyLike 手机清单', extensions: ['json'] }]
      })
      if (selected.canceled || !selected.filePath) return null
      const filePath = selected.filePath
      const guard = () => {
        if (this.closing || epoch !== this.epoch)
          throw new AppError('CANCELLED', '账号或应用状态已变化，未导出清单。')
      }
      guard()
      const job = saveMobileLibrary(
        filePath,
        app.getPath('userData'),
        (fd) => runExport(this.database.file, accountId, source, fd),
        (publish) =>
          this.exclusive(async () => {
            guard()
            await this.active(accountId)
            guard()
            await publish()
          })
      )
      this.exportJob = job
      const result = await job
      return { ...result, filePath }
    } finally {
      this.exportJob = undefined
      this.exportingMobileLibrary = false
    }
  }
  async execute(command: Command, input: any): Promise<unknown> {
    if (this.closing) throw new AppError('CLOSING', '应用正在退出。')
    if (
      [
        'login',
        'probe',
        'collectionStart',
        'favoritesStart',
        'unlikeStart',
        'likeCurrent',
        'favoriteEditor',
        'favoriteSave',
        'favoriteCreateFolder'
      ].includes(command) ||
      (['collectionControl', 'favoritesControl', 'unlikeControl'].includes(command) &&
        input.action === 'resume')
    )
      this.engine.allowAttention()
    if (
      ['collectionControl', 'favoritesControl', 'unlikeControl'].includes(command) &&
      input.action === 'stop' &&
      this.authentication.snapshot()?.accountId === input.accountId
    )
      this.engine.dismissAttention(input.accountId)
    if (
      this.accountAction &&
      ![
        'snapshot',
        'query',
        'runtimeEvents',
        'diagnostics',
        'dataInfo',
        'theme',
        'windowPresentation'
      ].includes(command)
    )
      throw new AppError('BUSY', '账号操作正在收口，请稍候。')
    if (
      this.unlike.running &&
      [
        'createAccount',
        'switchAccount',
        'collectionStart',
        'favoriteEditor',
        'favoriteSave',
        'favoriteCreateFolder',
        'likeCurrent',
        'unlikeVerify'
      ].includes(command)
    )
      throw new AppError('BUSY', '请先停止取消点赞或收藏任务，等待当前请求结果保存。')
    switch (command) {
      case 'exportMobileLibrary':
        return this.exportMobileLibrary(input.accountId, input.source)
      case 'appPreferences': {
        const value = await this.database.call('appPreferences', input)
        if (this.small) this.small.setZoom(value.zoom)
        else this.parent()?.webContents.setZoomFactor(value.zoom)
        this.changed()
        return value
      }
      case 'copyDiagnostics': {
        const diagnostic = await this.execute('diagnostics', {})
        await clipboard.writeText(
          JSON.stringify(
            {
              application: 'MyLike',
              version,
              platform: process.platform,
              arch: process.arch,
              runtime: diagnostic
            },
            null,
            2
          )
        )
        return null
      }
      case 'openWorkLink':
        try {
          await shell.openExternal(douyinWorkLink(input.workId))
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开默认浏览器，请复制链接后手动打开。')
        }
        return null
      case 'copyWorkLink':
        await clipboard.writeText(douyinWorkLink(input.workId))
        return null
      case 'openReleases':
        try {
          await shell.openExternal('https://github.com/Hannah2227/douyin-favorite-MyLike/releases')
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开系统默认浏览器，请稍后重试。')
        }
        return null
      case 'snapshot':
        return this.snapshot()
      case 'runtimeEvents':
        await this.active(input.accountId)
        return this.database.call('runtimeEvents', { accountId: input.accountId })
      case 'createAccount':
        return this.exclusive(async () => {
          if (this.lane.pending || this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停采集并等待当前请求结束。')
          const account = await this.database.call('createAccount', { id: randomUUID(), name: input.name })
          this.epoch++
          this.engine.release()

          await this.database.call('setting', { key: 'activeAccount', value: account.id })
          this.changed()
          return account
        })
      case 'switchAccount':
        return this.exclusive(async () => {
          if (this.lane.pending || this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停采集，等待请求收口后再切换账号。')
          if (!(await this.database.call('accounts', undefined)).some((a) => a.id === input.accountId))
            throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在。')
          if (this.busy) throw new AppError('BUSY', '请先停止当前请求。')
          this.epoch++
          this.engine.release()

          await this.database.call('setting', { key: 'activeAccount', value: input.accountId })
          this.changed()
          return null
        })
      case 'login':
        return this.run(input.accountId, async (check) => {
          const target = this.engine.recoveryTarget(input.accountId)
          // A temporarily unavailable business API is not a captcha. Opening
          // the page must not put otherwise healthy media requests behind a
          // fabricated verification requirement or clear the API's wait.
          if (
            target &&
            target.operation !== 'self' &&
            this.engine.recovery(input.accountId).some((state) => state.operation === target.operation)
          ) {
            await this.engine.show(input.accountId)
            return null
          }
          const interaction = this.authentication.snapshot()
          const kind =
            interaction && interaction.accountId === input.accountId
              ? interaction.kind
              : (await this.engine.pageState(input.accountId)).captcha
                ? 'verification'
                : 'login'
          check()
          await this.active(input.accountId)
          check()
          await this.authentication.open(input.accountId, kind, target)
          return null
        })
      case 'renameAccount':
        return this.accounts.rename(input.accountId, input.name)
      case 'logoutAccount':
      case 'removeAccount': {
        this.health.clear(input.accountId)
        this.healthAfterAuth.delete(input.accountId)
        this.clearAccessChecks(input.accountId)
        const action =
          command === 'logoutAccount'
            ? this.accounts.logout(input.accountId)
            : this.accounts.remove(input.accountId)
        this.accountAction = action
        try {
          return await action
        } finally {
          if (this.accountAction === action) this.accountAction = null
        }
      }
      case 'checkHealth':
        return this.checkHealth(input.accountId)
      case 'collectionAction': {
        try {
          await this.collectionAction(input.accountId, input.source, input.action)
          return null
        } catch (error) {
          if (error instanceof AppError)
            this.health.observe(
              input.accountId,
              input.source === 'likes' ? 'likes' : 'favorites',
              error.code,
              error.retryAt
            )
          this.changed()
          throw error
        }
      }
      case 'probe':
        return this.run(input.accountId, async (check) => {
          const account = await this.verifyAccess(
            input.accountId,
            this.authentication.target(input.accountId) ?? this.engine.recoveryTarget(input.accountId),
            check
          )
          check()
          this.engine.hide(input.accountId)
          this.authentication.stop()
          this.record(input.accountId, { kind: 'auth', message: '手动身份核验成功，窗口已收起。' })
          return account
        })
      case 'stopRequest': {
        const accountId = this.engine.snapshot().accountId
        if (accountId) this.engine.dismissAttention(accountId)
        await this.unlike.stop()
        await this.favoriteActions.idle(true)
        const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
        this.epoch++
        this.engine.cancel()
        await paused
        return null
      }
      case 'favoriteFolders':
        await this.active(input.accountId)
        return this.database.call('favoriteFolders', input)
      case 'favoriteStatus':
        await this.active(input.accountId)
        return this.database.call('favoriteStatus', input)
      case 'likeCurrent':
        return this.likeCurrent(input)
      case 'favoriteEditor':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['detail', 'folders'])
        return this.favoriteActions.open(input)
      case 'favoriteSave':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['detail', 'folders'])
        await this.favorites.pause()
        return this.favoriteActions.save(input.accountId, input.token, input.folderIds)
      case 'favoriteCreateFolder':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['favoriteFolderCreate'])
        await this.favorites.pause()
        return this.favoriteActions.createFolder(input.accountId, input.token, input.name, input.private)
      case 'favoritesStart':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          this.assertAvailable(input.accountId, [
            await this.favoriteReadOperation(input.accountId, input.mode)
          ])
          if (this.collection.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停喜欢采集或取消点赞 / 收藏任务。')
          return this.favorites.start(input.accountId, input.mode)
        })
      case 'favoritesControl':
        await this.active(input.accountId)
        if (input.action === 'resume' && (this.collection.running || this.unlike.running))
          throw new AppError('BUSY', '请先暂停喜欢采集或取消点赞 / 收藏任务。')
        return input.action === 'resume'
          ? this.exclusive(async () => {
              this.assertAvailable(input.accountId, [
                await this.favoriteReadOperation(input.accountId, input.mode)
              ])
              if (this.collection.running || this.unlike.running)
                throw new AppError('BUSY', '其他任务正在运行。')
              return this.favorites.control(input.accountId, input.taskId, input.action, input.mode)
            })
          : this.favorites.control(input.accountId, input.taskId, input.action, input.mode)
      case 'collectionStart':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          this.assertAvailable(input.accountId, ['likes'])
          if (this.unlike.running || this.favorites.running)
            throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务。')
          return this.collection.start(input.accountId, input.mode === 'like-order' ? 'full' : input.mode)
        })
      case 'collectionControl':
        await this.active(input.accountId)
        if (input.action === 'resume' && (this.unlike.running || this.favorites.running))
          throw new AppError('BUSY', '请先停止取消点赞 / 收藏任务。')
        if (input.action === 'resume')
          return this.exclusive(() => {
            this.assertAvailable(input.accountId, ['likes'])
            if (this.unlike.running || this.favorites.running)
              throw new AppError('BUSY', '请先停止收藏同步或取消点赞 / 收藏任务。')
            return this.collection.control(input.accountId, input.taskId, input.action)
          })
        return this.collection.control(input.accountId, input.taskId, input.action)
      case 'unlikeStart':
        await this.active(input.accountId)
        this.assertAvailable(
          input.accountId,
          input.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
        )
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        return this.exclusive(async () => {
          await this.active(input.accountId)
          if (this.lane.pending || this.collection.running || this.favorites.running)
            throw new AppError('BUSY', '请等待当前页面请求结束。')
          this.assertAvailable(
            input.accountId,
            input.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
          )
          const playback =
            input.mode === 'single' && input.playback
              ? await this.currentPlaybackWork({
                  ...input.playback,
                  accountId: input.accountId,
                  workId: input.workIds[0]
                })
              : null
          if (playback?.source === 'local') throw new AppError('INVALID_INPUT', '本地库的抖音状态仅供查看。')
          return this.unlike.start(
            input.accountId,
            input.workIds,
            input.mode,
            input.source,
            playback?.source === 'favorites'
          )
        })
      case 'unlikeControl': {
        // Do not queue the stop signal behind the very reservation it must prevent.
        if (input.action === 'stop') await this.unlike.stop(input)
        await this.active(input.accountId)
        if (input.action === 'resume') {
          const task = await this.database.call('unlikeTask', input)
          this.assertAvailable(
            input.accountId,
            task?.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
          )
          await Promise.all([this.collection.pause(), this.favorites.pause()])
          await this.favoriteActions.idle()
          await this.lane.idle()
          return this.exclusive(async () => {
            await this.active(input.accountId)
            if (this.lane.pending || this.collection.running || this.favorites.running)
              throw new AppError('BUSY', '请等待当前页面请求结束。')
            this.assertAvailable(
              input.accountId,
              task?.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
            )
            return this.unlike.resume(input.accountId, input.taskId)
          })
        }
        const task = await this.database.call('unlikeTask', input)
        if (task?.status === 'running') await this.unlike.stop(input)
        if ((await this.database.call('unlikeTask', input))?.status !== 'stopped')
          await this.database.call('unlikeUpdate', {
            ...input,
            status: 'stopped',
            reason: '已停止后续未发送项。'
          })
        this.changed()
        return this.database.call('unlikeTask', input)
      }
      case 'unlikeVerify':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['detail'])
        return this.unlike.verify(input.accountId, input.taskId, input.workId)
      case 'unlikeItems':
      case 'unlikeHistory':
        await this.active(input.accountId)
        return this.database.call(command, input)
      case 'query':
        return this.database.call('query', input as Query)
      case 'libraryOverview':
        await this.active(input.accountId)
        return {
          ...(await this.database.call('libraryOverview', input)),
          metadataBytes: await metadataBytes(app.getPath('userData'))
        }
      case 'selectionStart':
      case 'selectionEnd':
        await this.active(input.accountId)
        return this.database.call(command, input)
      case 'matchingIds':
        await this.active(input.accountId)
        return this.database.call(
          'matchingIds',
          input.selection ? input : { ...input, selectedIds: input.workIds }
        )
      case 'queueMonths':
        await this.active(input.accountId)
        return this.database.call('queueMonths', input)
      case 'localFolders':
      case 'localStatus':
        await this.active(input.accountId)
        return this.database.call(command, input)
      case 'localFolderChange':
      case 'localAdd':
      case 'localTransfer':
      case 'localRemove':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const result = await this.database.call(command, input)
          this.libraryRevision++
          this.changed()
          return result
        })
      case 'queueWatched':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const changed = await this.database.call('queueWatched', input)
          if (changed) {
            this.watchedRevision++
            this.changed()
          }
          return changed
        })
      case 'queueCreate':
      case 'queueResume':
      case 'queueMove':
      case 'queueProgress':
      case 'queueEnd':
      case 'queueReplay':
      case 'queueDismiss':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const result = await this.database.call(command, input)
          if (command !== 'queueProgress') {
            if (command === 'queueCreate' && input.excludeWatched) this.watchedRevision++
            this.playbackRequests.queueChanged(command, result)
            this.changed()
          }
          return result
        })
      case 'queueItems':
        await this.active(input.accountId)
        return this.database.call('queueItems', input)
      case 'cancelMedia':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const queue = await this.database.call('queueState', { accountId: input.accountId })
          if (!queue || queue.queueId !== input.queueId || queue.revision !== input.revision)
            throw new AppError('QUEUE_CHANGED', '播放会话已变化。')
          this.playbackRequests.cancel()
          return null
        })
      case 'playbackPreferences': {
        const preferences = await this.database.call('playbackPreferences', input)
        this.changed()
        return preferences
      }
      case 'dataInfo':
        if (input.accountId) await this.active(input.accountId)
        return this.maintenance.info()
      case 'clearCache':
        return this.exclusive(async () => {
          if (
            this.playerVisible ||
            this.authentication.snapshot() ||
            this.lane.pending ||
            this.collection.running ||
            this.favorites.running ||
            this.unlike.running
          )
            throw new AppError('BUSY', '请先结束播放、登录或当前任务，再清理缓存。')
          const accounts = await this.database.call('accounts', undefined)
          await this.engine.clearCaches(accounts.map(({ id }) => id))
          this.changed()
          return null
        })
      case 'media':
        return this.playbackRequests.media(input)
      case 'comments':
        return this.playbackRequests.comments(input)
      case 'theme':
        await this.database.call('setting', { key: 'theme', value: input.theme })
        await this.applyAppearance(input.theme)
        this.changed()
        return null
      case 'openProject':
        try {
          await shell.openExternal('https://github.com/Hannah2227/douyin-favorite-MyLike')
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开系统默认浏览器，请检查默认浏览器设置后重试。')
        }
        return null
      case 'windowPresentation':
        if (this.playerVisible === input.player) return null
        this.playerVisible = input.player
        if (
          !input.player &&
          !this.authentication.snapshot() &&
          !this.lane.pending &&
          !this.collection.running &&
          !this.favorites.running &&
          !this.unlike.running
        )
          this.engine.afterPlayback()
        await this.applyAppearance()
        return null
      case 'diagnostics':
        return {
          electron: process.versions.electron,
          chromium: process.versions.chrome,
          node: process.versions.node,
          sqlite: await this.database.call('sqliteVersion', undefined),
          packaged: app.isPackaged,
          processes: app.getAppMetrics().map((metric) => ({
            type: metric.type,
            memoryMB: Math.round(metric.memory.workingSetSize / 1000)
          }))
        } satisfies Diagnostics
    }
  }
  async close(): Promise<void> {
    this.closing = true
    this.engine.setObserver(null)
    this.authentication.stop()
    await this.accountAction?.catch(() => {})
    await this.unlike.stop()
    await this.favoriteActions.idle(true)
    const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
    this.epoch++
    this.engine.release()

    await paused
    await this.lane.idle()
    // Window preferences must never prevent inflight business results from being saved.
    const win = this.parent()
    if (win && !win.isDestroyed()) {
      try {
        const preferences = await this.database.call('appPreferences', {})
        if (preferences.rememberWindow)
          await this.database.call('windowState', {
            state: { ...rememberedBounds(win), maximized: win.isMaximized() }
          })
      } catch {
        console.error('[MyLike] Window preferences could not be saved; task shutdown completed.')
      }
    }
    await this.exportJob?.catch(() => {})
    await this.database.close()
  }
}
