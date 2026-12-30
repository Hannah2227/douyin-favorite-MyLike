import { HealthMonitor } from './health'
import { favoriteReadOperation } from '../shared/task-presentation'
import { douyinWorkLink } from '../shared/work-link'
import { healthStatus, type HealthSnapshot } from '../shared/health'
import { blockedFavoriteTask, favoriteOperation, FavoritesService } from './favorites'
import { FavoriteActions } from './favorite-actions'
import { app, shell, clipboard, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  Account,
  CollectionTask,
  Command,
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
  parseMedia,
  parseWork,
  parseWriteResult,
  parseFavoriteFolders,
  parseFavoritesPage,
  parseCommentPage
} from './douyin/parse'
import { Authentication } from './authentication'
import type { AccessTarget } from './douyin/page-state'
import type { Operation } from './douyin/page-request'
import { AppError } from './errors'
import { version } from '../../package.json'
import { RequestLane } from './request-lane'
import { CollectionService } from './collection'
import { AccountService } from './accounts'
import { DataMaintenance } from './data-maintenance'
import { UnlikeService } from './unlike'
import { metadataBytes } from './storage/usage'
import { runtimeEventCategory, type RuntimeEventInput } from '../shared/runtime-events'
import { saveMobileLibrary } from './mobile-export'
import { themeSchema, type Theme } from '../shared/preferences'

const storedTheme = themeSchema.catch('dark')
export const themeColors = {
  light: { color: '#f7f8fb', symbolColor: '#202436' },
  classic: { color: '#101014', symbolColor: '#ececf2' },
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
  private mediaEpoch = 0
  private activeComments: { queueId: string; revision: number; cancelled: boolean } | null = null
  private activeMedia: {
    accountId: string
    workId: string
    queueId: string | null
    cancelled: boolean
  } | null = null
  private closing = false
  private exportingMobileLibrary = false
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
    storageWarning: () => string | undefined = () => undefined
  ) {
    engine.setObserver((accountId, event) => this.record(accountId, event))
    this.authentication = new Authentication(
      engine,
      this.run.bind(this),
      async (accountId, target, check, kind) => {
        await this.verifyAccess(accountId, target, check, kind === 'login')
        if (this.healthAfterAuth.delete(accountId))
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
      this.record.bind(this)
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
      this.record.bind(this)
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
    const accounts = await this.database.call('accounts', undefined)
    const active = await this.database.call('setting', { key: 'activeAccount' })
    const theme = await this.database.call('setting', { key: 'theme' })
    const activeAccountId = accounts.some((a) => a.id === active) ? active : (accounts[0]?.id ?? null)
    const favorites = activeAccountId
      ? await this.database.call('favoritesTask', { accountId: activeAccountId })
      : null
    const favoritesUpdate = activeAccountId
      ? await this.database.call('favoritesTask', { accountId: activeAccountId, mode: 'update' })
      : null
    return {
      platform: 'douyin',
      accounts,
      activeAccountId,
      theme: storedTheme.parse(theme),
      engine: this.engine.snapshot(),
      authentication: this.authentication.snapshot(),
      health: activeAccountId
        ? this.healthWithFavoriteCheckpoint(activeAccountId, favorites, favoritesUpdate)
        : null,
      busy: this.busy,
      collection: activeAccountId
        ? await this.database.call('collection', { accountId: activeAccountId })
        : null,
      recovery: activeAccountId ? this.engine.recovery(activeAccountId) : [],
      accessChecks: [...this.accessChecks.values()].filter((item) => item.accountId === activeAccountId),
      collectionActivity: this.collection.activity,
      unlike: activeAccountId ? await this.database.call('unlikeTask', { accountId: activeAccountId }) : null,
      favorites,
      favoritesActivity: this.favorites.activity,
      favoritesUpdate,
      libraryRevision: this.libraryRevision,
      playback: activeAccountId
        ? await this.database.call('queueState', { accountId: activeAccountId })
        : null,
      playbackPreferences: await this.database.call('playbackPreferences', {}),
      appPreferences: await this.database.call('appPreferences', {}),
      version
    }
  }
  async applyAppearance(theme?: Theme): Promise<void> {
    const value = theme ?? storedTheme.parse(await this.database.call('setting', { key: 'theme' }))
    const colors =
      this.playerVisible && value !== 'dark'
        ? { color: '#111113', symbolColor: '#ececf2' }
        : themeColors[value]
    const win = this.parent()
    if (!win || win.isDestroyed()) return
    win.setBackgroundColor(colors.color)
    if (process.platform === 'win32') win.setTitleBarOverlay({ ...colors, height: 30 })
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
    const snapshot = await this.snapshot()
    const account = snapshot.accounts.find((a) => a.id === accountId)
    if (!account || snapshot.activeAccountId !== accountId)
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
      if (target.operation === 'likes') parseLikedPage(data)
      else if (target.operation === 'folders') parseFavoriteFolders(data)
      else if (['favorites', 'folderItems'].includes(target.operation)) parseFavoritesPage(data)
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
  private healthWithFavoriteCheckpoint(
    accountId: string,
    sync: FavoritesTask | null,
    update: FavoritesTask | null
  ) {
    const state = this.health.snapshot(accountId)
    const task = blockedFavoriteTask(sync, update)
    if (!task) return state
    const operation = favoriteOperation(task)
    const checkpoint = this.favorites.checkpointHealth(
      task,
      state.entries.find((entry) => entry.operation === operation)
    )
    const entries = [...state.entries.filter((entry) => entry.operation !== operation), checkpoint]
    return { ...state, entries, status: healthStatus(entries) }
  }
  private async verifyFavoriteCheckpoint(accountId: string): Promise<boolean> {
    const pending = await this.exclusive(async () => {
      if (
        this.closing ||
        this.accountAction ||
        this.collection.running ||
        this.unlike.running ||
        this.favorites.running
      )
        return null
      const sync = await this.database.call('favoritesTask', { accountId })
      const update = await this.database.call('favoritesTask', { accountId, mode: 'update' })
      const task = blockedFavoriteTask(sync, update)
      if (!task) return null
      const result = this.favorites.verifyCheckpoint(
        task,
        (check) => this.verifyAccess(accountId, null, check, true),
        () => {
          this.healthAfterAuth.delete(accountId)
          this.engine.hide(accountId)
          this.authentication.stop()
        }
      )
      return { task, result }
    })
    if (!pending) return false
    const { task, result } = pending
    const operation = favoriteOperation(task)
    try {
      await result
      this.health.observe(accountId, operation)
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        ['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING', 'BUSY', 'TASK_CHANGED'].includes(error.code)
      )
        throw error
      const checkpoint = this.favorites.checkpointHealth(task)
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
          {
            operation,
            parameters: {
              cursor: task.cursor,
              count: '20',
              ...(task.folderId ? { collects_id: task.folderId } : {})
            }
          }
        )
      }
      if (checkpoint.code !== error.code && !error.retryAt) throw error
    }
    return true
  }
  private async checkHealth(accountId: string, recoverFavorites = false): Promise<HealthSnapshot> {
    const existing = this.healthRuns.get(accountId)
    if (existing) return existing
    const run = (async () => {
      await this.active(accountId)
      this.engine.allowAttention()
      this.health.begin(accountId)
      this.changed()
      let completed = false
      try {
        if (recoverFavorites && (await this.verifyFavoriteCheckpoint(accountId))) {
          completed = true
          return
        }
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
          const likes = await this.database.call('collection', { accountId })
          const favorites = await this.database.call('favoritesTask', { accountId })
          const targets: AccessTarget[] = [
            {
              operation: 'likes',
              parameters: { sec_user_id: identity.remoteId!, max_cursor: '0', count: '18' }
            },
            { operation: 'favorites', parameters: { cursor: '0', count: '20' } },
            { operation: 'folders', parameters: { cursor: '0', count: '20' } }
          ]
          if (likes?.errorCode && likes.cursor !== '0')
            targets.push({
              operation: 'likes',
              parameters: { sec_user_id: identity.remoteId!, max_cursor: likes.cursor, count: '18' }
            })
          if (favorites?.stage === 'folder' && favorites.folderId)
            targets.push({
              operation: 'folderItems',
              parameters: { collects_id: favorites.folderId, cursor: favorites.cursor, count: '20' }
            })
          for (const issue of (favorites?.issues ?? []).slice(0, 5))
            targets.push({
              operation: 'folderItems',
              parameters: { collects_id: issue.folderId, cursor: '0', count: '20' }
            })
          const original = this.engine.recoveryTarget(accountId)
          if (original && ['likes', 'favorites', 'folders', 'folderItems'].includes(original.operation))
            targets.push(original)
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
                  parameters: { collects_id: page.folders[0]!.id, cursor: '0', count: '20' }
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
          if (!attention) {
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
    const result = run.then(async () =>
      this.healthWithFavoriteCheckpoint(
        accountId,
        await this.database.call('favoritesTask', { accountId }),
        await this.database.call('favoritesTask', { accountId, mode: 'update' })
      )
    )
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
    // 向下采集：只从历史断点往下翻。上一张卡若是 head（更新顶部）不恢复它，直接从 checkpoint 开 backfill。
    if (
      task &&
      task.phase === 'backfill' &&
      (task.mode === 'history' || task.mode === 'update') &&
      task.status !== 'completed'
    ) {
      await this.execute('collectionControl', { accountId, taskId: task.id, action: 'resume' })
    } else {
      await this.execute('collectionStart', { accountId, mode: 'history' })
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
    mode: 'sync' | 'update' = 'sync',
    probe = false
  ): Promise<Operation> {
    const task = await this.database.call('favoritesTask', { accountId, mode })
    return probe && task?.status === 'partial' ? 'favorites' : favoriteReadOperation(task)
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
      const prepared = await this.database.call('mobileLibraryExport', { accountId, source })
      const label = source === 'favorites' ? '收藏' : '喜欢'
      const owner = this.parent()
      if (this.closing || !owner || owner.isDestroyed())
        throw new AppError('CLOSING', '窗口已关闭，未导出清单。')
      const selected = await dialog.showSaveDialog(owner, {
        title: `导出 ${prepared.count} 条${label}作品`,
        defaultPath: join(
          app.getPath('documents'),
          `MyLike-${label}-${new Date().toISOString().slice(0, 10)}.mylike.json`
        ),
        filters: [{ name: 'MyLike 手机清单', extensions: ['json'] }]
      })
      if (selected.canceled || !selected.filePath) return null
      const filePath = selected.filePath
      return await this.exclusive(async () => {
        if (this.closing || epoch !== this.epoch)
          throw new AppError('CANCELLED', '账号或应用状态已变化，未导出清单。')
        await this.active(accountId)
        await saveMobileLibrary(filePath, prepared.text, app.getPath('userData'))
        return { count: prepared.count, filePath }
      })
    } finally {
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
        'favoritesProbe',
        'unlikeStart',
        'likeCurrent',
        'collectPage',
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
        'collectPage',
        'collectionStart',
        'deleteLocal',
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
        this.parent()?.webContents.setZoomFactor(value.zoom)
        this.changed()
        return value
      }
      case 'checkDatabase':
        return this.database.call('checkDatabase', {})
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
        return this.checkHealth(input.accountId, true)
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
      case 'releaseEngine': {
        await this.unlike.stop()
        await this.favoriteActions.idle(true)
        const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
        this.epoch++
        this.engine.release()
        await paused
        return null
      }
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
      case 'collectPage':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['likes'])
        if (this.collection.running || this.favorites.running)
          throw new AppError('BUSY', '请先暂停自动采集，再进行单页检查。')
        return this.run(input.accountId, async (check) => {
          const account = await this.identity(input.accountId, check)
          check()
          const saved = await this.database.call('checkpoint', { accountId: input.accountId })
          const checkpoint = input.continue ? saved : null
          if (checkpoint && !checkpoint.hasMore)
            throw new AppError('NO_MORE', '当前断点已到列表末尾；可从头采集检查新增。')
          const cursor = checkpoint?.cursor ?? '0'
          const page = parseLikedPage(
            await this.engine.request(input.accountId, 'likes', {
              sec_user_id: account.remoteId!,
              max_cursor: cursor,
              min_cursor: '0',
              count: '18',
              publish_video_strategy_type: '2',
              pc_client_type: '1'
            })
          )
          check()
          if (page.hasMore && page.cursor === cursor)
            throw new AppError('CURSOR_STALLED', '分页游标没有前进，已停止以避免重复空转。')
          const result = await this.database.call('savePage', {
            accountId: input.accountId,
            remoteId: account.remoteId!,
            preserveCheckpoint: !input.continue && !!saved?.hasMore,
            ...page
          })
          this.libraryRevision++
          this.record(input.accountId, {
            kind: 'task',
            message: `单页检查完成：接收 ${result.received} 条，新增 ${result.added} 条。`
          })
          this.changed()
          return result
        })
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
      case 'favoritesProbe':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, [
          await this.favoriteReadOperation(input.accountId, 'sync', true)
        ])
        if (this.collection.running || this.unlike.running || this.favorites.running)
          throw new AppError('BUSY', '请先暂停自动任务，再进行收藏检查。')
        return this.favorites.probe(input.accountId)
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
          // 「补齐点赞顺序」优先用本地入库顺序只补缺失记录（一次本地事务、不扫接口）：
          // 实测本机入库顺序与原点赞顺序重合度约 99.4%，能把 3902 条缺失瞬间补齐。
          if (input.mode === 'like-order') {
            if (this.collection.running || this.favorites.running || this.unlike.running)
              throw new AppError('BUSY', '请先停止当前采集任务。')
            const taskId = randomUUID()
            const { filled } = await this.database.call('fillUnrankedLikedOrder', {
              accountId: input.accountId,
              id: taskId
            })
            this.libraryRevision++
            this.changed()
            const persisted = await this.database.call('collection', {
              accountId: input.accountId
            })
            if (filled > 0 && persisted) return persisted
            const task: CollectionTask = {
              id: taskId,
              accountId: input.accountId,
              mode: 'order',
              phase: 'backfill',
              status: 'completed',
              cursor: '0',
              backfillCursor: null,
              pages: 0,
              received: filled,
              added: filled,
              reason: `已按本地入库顺序补齐 ${filled} 条作品顺序。`,
              errorCode: null,
              updatedAt: Date.now()
            }
            return task
          }
          this.assertAvailable(input.accountId, input.mode === 'refresh' ? ['likes', 'detail'] : ['likes'])
          if (this.unlike.running || this.favorites.running)
            throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务。')
          return this.collection.start(input.accountId, input.mode, {
            headOnly: input.mode === 'incremental'
          })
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
        if (task?.status === 'running') await this.unlike.stop()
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
      case 'matchingIds':
        return this.database.call('matchingIds', input)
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
      case 'deleteLocal': {
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const result = await this.database.call('deleteLocal', input)
          this.libraryRevision++
          this.changed()
          return result
        })
      }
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
            if (['queueCreate', 'queueDismiss'].includes(command)) this.mediaEpoch++
            const comments = this.activeComments
            if (
              comments &&
              (comments.queueId !== result.queueId ||
                comments.revision !== result.revision ||
                command === 'queueDismiss')
            ) {
              comments.cancelled = true
              this.engine.cancel()
            }
            const active = this.activeMedia
            // A prefetched next item becomes the current item when advancing.
            // Keep that read alive; unrelated targets still cancel immediately.
            if (
              active &&
              !(
                active.accountId === result.accountId &&
                active.queueId === result.queueId &&
                active.workId === result.work.id &&
                !result.completed
              )
            ) {
              active.cancelled = true
              this.engine.cancel()
            }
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
          this.mediaEpoch++
          if (this.activeComments) this.activeComments.cancelled = true
          if (this.activeMedia || this.activeComments) this.engine.cancel()
          return null
        })
      case 'playbackPreferences': {
        const preferences = await this.database.call('playbackPreferences', input)
        this.changed()
        return preferences
      }
      case 'backup':
        return this.database.call('backup', { reason: 'manual' })
      case 'dataInfo':
        if (input.accountId) await this.active(input.accountId)
        return this.maintenance.info()
      case 'openDataFolder':
        return this.maintenance.open(input.target)
      case 'clearCache':
        await this.active(input.accountId)
        await this.quiesce()
        return this.exclusive(async () => {
          await this.active(input.accountId)
          await this.engine.clearCaches(input.accountId)
          this.changed()
          return null
        })
      case 'media': {
        const epoch = this.mediaEpoch
        const request = {
          accountId: input.accountId,
          workId: input.workId,
          queueId: input.playback?.queueId ?? null,
          cancelled: false
        }
        return this.run(input.accountId, async (check) => {
          const guard = () => {
            check()
            if (epoch !== this.mediaEpoch || request.cancelled)
              throw new AppError('CANCELLED', '已切换播放目标，旧取链已取消。')
          }
          guard()
          const validateQueue = async () => {
            if (!input.playback) return
            const queue = await this.database.call('queueState', { accountId: input.accountId })
            if (
              !queue ||
              queue.queueId !== input.playback.queueId ||
              !(
                (queue.revision === input.playback.revision &&
                  [queue.work.id, queue.next?.id].includes(input.workId)) ||
                (queue.revision > input.playback.revision &&
                  queue.work.id === input.workId &&
                  !queue.completed)
              )
            )
              throw new AppError('QUEUE_CHANGED', '播放目标已变化，旧取链已丢弃。')
          }
          await validateQueue()
          guard()
          this.activeMedia = request
          try {
            await this.identity(input.accountId, guard)
            guard()
            const media = parseMedia(
              await this.engine.request(input.accountId, 'detail', {
                aweme_id: input.workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            guard()
            if (media.work.id !== input.workId)
              throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
            await validateQueue()
            guard()
            if (media.work.coverUrl) {
              try {
                const cover = await this.database.call('workCover', {
                  accountId: input.accountId,
                  workId: input.workId,
                  coverUrl: media.work.coverUrl
                })
                if (cover.updated) this.libraryRevision++
              } catch {
                console.error('[MyLike] Cover metadata could not be updated.')
              }
              guard()
            }
            if (
              media.work.likeCount !== undefined ||
              media.work.commentCount !== undefined ||
              media.work.collectCount !== undefined
            ) {
              try {
                const metrics = await this.database.call('workMetrics', {
                  accountId: input.accountId,
                  workId: input.workId,
                  likeCount: media.work.likeCount,
                  commentCount: media.work.commentCount,
                  collectCount: media.work.collectCount
                })
                if (metrics.updated) this.libraryRevision++
              } catch {
                console.error('[MyLike] Engagement metrics could not be updated.')
              }
              guard()
            }
            return media
          } finally {
            this.activeMedia = null
          }
        })
      }
      case 'comments': {
        const { accountId, workId, queueId, revision, commentId, cursor } = input
        const operation = commentId ? 'commentReplies' : 'comments'
        return this.run(accountId, async (check) => {
          const request = { queueId, revision, cancelled: false }
          const assertScope = async () => {
            const queue = await this.database.call('queueState', { accountId })
            check()
            if (
              request.cancelled ||
              !queue ||
              queue.queueId !== queueId ||
              queue.revision !== revision ||
              queue.work.id !== workId
            )
              throw new AppError('QUEUE_CHANGED', '作品已切换，请重新打开评论。')
          }
          await assertScope()
          this.engine.assertAvailable(accountId, operation)
          this.activeComments = request
          try {
            await this.identity(accountId, check)
            await assertScope()
            const parameters: Record<string, string> = { cursor, count: '20', item_type: '0' }
            if (commentId) {
              parameters.item_id = workId
              parameters.comment_id = commentId
            } else
              Object.assign(parameters, {
                aweme_id: workId,
                insert_ids: '',
                whale_cut_token: '',
                cut_version: '1',
                rcFT: ''
              })
            const data = await this.engine.request(accountId, operation, parameters)
            await assertScope()
            return parseCommentPage(data, workId, cursor)
          } finally {
            this.activeComments = null
          }
        })
      }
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
        this.playerVisible = input.player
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
            state: { ...win.getNormalBounds(), maximized: win.isMaximized() }
          })
      } catch {
        console.error('[MyLike] Window preferences could not be saved; task shutdown completed.')
      }
    }
    await this.database.close()
  }
}
