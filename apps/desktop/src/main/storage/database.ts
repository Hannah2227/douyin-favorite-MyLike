import {
  hasAccountLocalLibrary,
  localLibrarySchema,
  LocalLibraryStore,
  shareLocalLibrary
} from './local-library'
import { configureTemporaryStorage, recoverableYearFailure, sqliteFailure } from './sqlite-policy'
import { FavoritesStore, favoritesMigration } from './favorites'
import { likedOrderJoin, likedOrderSchema, likedOrderSort, recordLikedOrder } from './liked-order'
import {
  encodeMobileLibrary,
  MAX_MOBILE_EXPORT_ITEMS,
  type MobileExportFolder,
  type MobileExportRow
} from './mobile-library'
import { FavoriteState, favoriteStateSchema } from './favorite-state'
import { RuntimeEventsStore } from './runtime-events'
import { purgeAccountRows, purgeAccountBackups } from './account-purge'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Account, CollectionTask, Filter, Query, Work } from '../../shared/contracts'
import { MAX_BATCH_SIZE, MAX_LIBRARY_YEAR, MIN_LIBRARY_YEAR } from '../../shared/contracts'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'
import { PlaybackStore } from './playback'
import { UnlikeStore } from './unlike'
import { appPreferencesSchema } from '../../shared/preferences'

const METRIC_COLUMNS = ['likeCount', 'commentCount', 'collectCount'] as const
const METRIC_SORT_COLUMNS = {
  likeCount: 'w.likeCount',
  commentCount: 'w.commentCount',
  collectCount: 'w.collectCount'
} as const

function metricParam(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** 行转 Work：旧数据没有互动计数列的值（NULL）时不输出对应键，保持已有接口形状 */
function workFromRow(row: Record<string, unknown>): Work {
  const work: Record<string, unknown> = { ...row, isLive: !!row.isLive }
  for (const key of METRIC_COLUMNS) {
    const value = work[key]
    if (value === null || value === undefined) delete work[key]
    else work[key] = Number(value)
  }
  return work as unknown as Work
}

const publicationYear = "CAST(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
const publicationMonth = "CAST(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
const publicationDay = "CAST(strftime('%d',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
const supportedPublicationYear = `${publicationYear} BETWEEN ${MIN_LIBRARY_YEAR} AND ${MAX_LIBRARY_YEAR}`

function publicationSearch(search: string, beforeYear: number | undefined) {
  const match = /^(\d{4}|\*)\/(\d{1,2}|\*)\/(\d{1,2}|\*)$/.exec(search.trim())
  if (!match) return null
  const [year, month, day] = match.slice(1).map((part) => (part === '*' ? null : Number(part))) as [
    number | null,
    number | null,
    number | null
  ]
  if (year !== null && (year < MIN_LIBRARY_YEAR || year > MAX_LIBRARY_YEAR)) return null
  if (month !== null && (month < 1 || month > 12)) return null
  const lastDay = month === null ? 31 : new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate()
  if (day !== null && (day < 1 || day > lastDay)) return null

  const clauses = [supportedPublicationYear]
  const params: number[] = []
  for (const [column, value] of [
    [publicationYear, year],
    [publicationMonth, month],
    [publicationDay, day]
  ] as const) {
    if (value === null) continue
    clauses.push(`${column}=?`)
    params.push(value)
  }
  if (beforeYear !== undefined) {
    clauses.push('w.publishedAt<?')
    params.push(new Date(beforeYear, 0, 1).getTime() / 1000)
  }
  return { clause: `(${clauses.join(' AND ')})`, params }
}

export class Store {
  private readonly db: DatabaseSync
  private readonly events: RuntimeEventsStore
  private readonly favorites: FavoritesStore
  private readonly playback: PlaybackStore
  private readonly local: LocalLibraryStore
  private readonly unlike: UnlikeStore
  constructor(private readonly file: string) {
    this.db = new DatabaseSync(file)
    this.events = new RuntimeEventsStore(this.db)
    try {
      configureTemporaryStorage(this.db)
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
      const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (version.user_version > 8) throw new Error('Database version is newer than this application')
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
      if (version.user_version > 0 && version.user_version < 6) {
        this.backup('before-v6')
      }
      if (version.user_version === 6) this.backup('before-v7')
      if (!version.user_version)
        this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, remoteId TEXT UNIQUE, nickname TEXT, avatarUrl TEXT, createdAt INTEGER NOT NULL);
      CREATE TABLE works (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, publishedAt INTEGER NOT NULL, coverUrl TEXT, mediaType TEXT NOT NULL, isLive INTEGER NOT NULL);
      CREATE TABLE account_items (accountId TEXT NOT NULL REFERENCES accounts(id), workId TEXT NOT NULL REFERENCES works(id), firstSeen INTEGER NOT NULL, PRIMARY KEY(accountId, workId));
      CREATE INDEX works_published ON works(publishedAt DESC, id);
      CREATE TABLE checkpoints (accountId TEXT PRIMARY KEY REFERENCES accounts(id), cursor TEXT NOT NULL, hasMore INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version=1;
      COMMIT;
    `)
      if (version.user_version < 2)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE collection_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id), id TEXT NOT NULL UNIQUE,
            mode TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
            cursor TEXT NOT NULL, backfillCursor TEXT,
            pages INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL DEFAULT 0,
            reason TEXT, errorCode TEXT, updatedAt INTEGER NOT NULL
          );
          CREATE TABLE collection_cursors (taskId TEXT NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE, phase TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(taskId,phase,cursor));
          PRAGMA user_version=2;
          COMMIT;
        `)
      if (version.user_version < 3)
        this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE INDEX IF NOT EXISTS account_items_work ON account_items(workId);
        CREATE INDEX IF NOT EXISTS account_items_collected ON account_items(accountId,firstSeen DESC,workId DESC);
        PRAGMA user_version=3;
        COMMIT;
      `)
      if (version.user_version < 4)
        this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE playback_queues(id TEXT PRIMARY KEY,accountId TEXT NOT NULL UNIQUE REFERENCES accounts(id),mode TEXT NOT NULL,currentIndex INTEGER NOT NULL,total INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,seconds REAL NOT NULL DEFAULT 0,slide INTEGER NOT NULL DEFAULT 0,musicSeconds REAL NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,progressSequence INTEGER NOT NULL DEFAULT 0,updatedAt INTEGER NOT NULL);
        CREATE TABLE playback_items(queueId TEXT NOT NULL REFERENCES playback_queues(id) ON DELETE CASCADE,position INTEGER NOT NULL,workId TEXT NOT NULL REFERENCES works(id),PRIMARY KEY(queueId,position));
        CREATE INDEX playback_items_work ON playback_items(workId);
        PRAGMA user_version=4;
        COMMIT;
      `)
      if (version.user_version < 5)
        this.db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE accounts ADD COLUMN lastVerifiedAt INTEGER;
        ALTER TABLE account_items ADD COLUMN platformSeen INTEGER NOT NULL DEFAULT 1;
        CREATE TABLE unlike_tasks(id TEXT PRIMARY KEY,accountId TEXT NOT NULL REFERENCES accounts(id),mode TEXT NOT NULL,remoteId TEXT NOT NULL,status TEXT NOT NULL,reason TEXT,errorCode TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
        CREATE INDEX unlike_tasks_account ON unlike_tasks(accountId,createdAt DESC,id);
        CREATE TABLE unlike_items(taskId TEXT NOT NULL REFERENCES unlike_tasks(id) ON DELETE CASCADE,position INTEGER NOT NULL,workId TEXT NOT NULL,title TEXT NOT NULL,status TEXT NOT NULL,errorCode TEXT,reason TEXT,updatedAt INTEGER NOT NULL,PRIMARY KEY(taskId,workId),UNIQUE(taskId,position));
        CREATE INDEX unlike_items_status ON unlike_items(taskId,status,position);
        CREATE INDEX unlike_items_work ON unlike_items(workId,status);
        PRAGMA user_version=5;
        COMMIT;
      `)
      if (version.user_version < 6) this.db.exec('BEGIN IMMEDIATE; ' + favoritesMigration + ' COMMIT;')
      if (version.user_version < 7)
        this.db.exec(
          "BEGIN IMMEDIATE; ALTER TABLE unlike_tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'likes' CHECK(source IN ('likes','favorites')); PRAGMA user_version=7; COMMIT;"
        )
      if (version.user_version < 8)
        this.db.exec(
          'BEGIN IMMEDIATE; ALTER TABLE works ADD COLUMN likeCount INTEGER; ALTER TABLE works ADD COLUMN commentCount INTEGER; ALTER TABLE works ADD COLUMN collectCount INTEGER; PRAGMA user_version=8; COMMIT;'
        )
      const legacyLocal = hasAccountLocalLibrary(this.db)
      if (
        legacyLocal &&
        (this.db.prepare('SELECT 1 FROM local_folders LIMIT 1').get() ||
          this.db.prepare('SELECT 1 FROM local_items LIMIT 1').get())
      )
        this.backup('before-shared-local-library')
      this.transaction(() => {
        this.db.exec(favoriteStateSchema + likedOrderSchema)
        if (legacyLocal) shareLocalLibrary(this.db)
        else this.db.exec(localLibrarySchema)
      })
      const favoriteState = new FavoriteState(this.db)
      const favoriteTasks = this.db.prepare('SELECT id FROM saved_tasks').all()
      for (const task of favoriteTasks) favoriteState.ensure(String(task.id))
      const interrupted = this.db
        .prepare(
          "SELECT accountId,'喜欢采集' AS label FROM collection_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏同步' FROM saved_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏更新' FROM saved_updates WHERE status='running' UNION ALL SELECT accountId,CASE source WHEN 'favorites' THEN '取消收藏' ELSE '取消点赞' END FROM unlike_tasks WHERE status='running'"
        )
        .all()
      this.db
        .prepare(
          "UPDATE saved_tasks SET status='paused',reason='应用已中断，可继续已保存的收藏断点。',errorCode='INTERRUPTED' WHERE status='running'"
        )
        .run()
      for (const task of favoriteTasks) favoriteState.touch(String(task.id))
      this.favorites = new FavoritesStore(this.db, this.transaction.bind(this))
      this.db.exec(
        "UPDATE saved_updates SET status='paused',reason='应用已中断，可继续收藏更新。',errorCode='INTERRUPTED' WHERE status='running'"
      )
      this.db.exec(
        "BEGIN IMMEDIATE; UPDATE unlike_items SET status='unknown',errorCode='INTERRUPTED',reason='应用退出前请求结果未确认，未自动重发。' WHERE status='inflight'; UPDATE unlike_tasks SET status='paused',errorCode='INTERRUPTED',reason='任务已中断；仅可继续未发送项。' WHERE status='running'; COMMIT;"
      )
      this.db
        .prepare(
          "UPDATE collection_tasks SET status='paused',reason='应用退出或中断；可继续已保存进度。',errorCode='INTERRUPTED',updatedAt=? WHERE status='running'"
        )
        .run(Date.now())
      this.playback = new PlaybackStore(this.db, this.filter.bind(this), this.transaction.bind(this))
      this.local = new LocalLibraryStore(this.db)
      if (this.local.hasUnfiled()) {
        try {
          this.backup('before-local-folder-cleanup')
          this.transaction(() => this.local.clearUnfiled())
        } catch {
          // Keep the previous records if a consistent backup or cleanup cannot be written.
          console.error('[MyLike] Old works without local folders could not be cleaned up.')
        }
      }
      this.unlike = new UnlikeStore(this.db, this.transaction.bind(this))
      for (const row of interrupted) {
        try {
          this.events.append(String(row.accountId), {
            kind: 'task',
            message: `${row.label}因上次应用中断而暂停，已恢复已保存进度；未确认写入不会自动重发。`,
            code: 'INTERRUPTED'
          })
        } catch {
          console.error('[MyLike] Interrupted task retained; runtime record could not be saved.')
        }
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  private backup(reason: string): string {
    const backups = join(dirname(this.file), 'backups')
    mkdirSync(backups, { recursive: true })
    // Includes committed WAL contents, unlike copying only the DB file.
    const fileName = `${reason}-${Date.now()}-${randomUUID()}.sqlite`
    const temporary = join(backups, `${fileName}.tmp`)
    try {
      this.db.prepare('VACUUM INTO ?').run(temporary)
      renameSync(temporary, join(backups, fileName))
    } finally {
      try {
        unlinkSync(temporary)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return fileName
  }
  private account(id: string): Account {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined
    if (!row) throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在，请重新选择。')
    return row
  }
  private scanProgressKey(mode: string, accountId: string): string | null {
    // 点赞顺序与互动数据刷新使用各自的游标/代次：顺序任务的 position 必须连续，不能混用游标
    if (mode === 'order' || mode === 'full') return `orderScanProgress:${accountId}`
    if (mode === 'refresh') return `metricsRefreshProgress:${accountId}`
    return null
  }
  private readScanProgress(
    accountId: string,
    mode: string
  ): {
    cursor: string
    pages: number
    received: number
    generation?: number
    nextPosition?: number
    skipped?: string[]
  } | null {
    const key = this.scanProgressKey(mode, accountId)
    if (!key) return null
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
      { value?: string } | undefined
    if (!row?.value) return null
    try {
      const value = JSON.parse(row.value)
      if (
        value &&
        typeof value.cursor === 'string' &&
        /^\d{1,30}$/.test(value.cursor) &&
        Number.isSafeInteger(value.pages) &&
        value.pages >= 0 &&
        Number.isSafeInteger(value.received) &&
        value.received >= 0
      )
        return {
          cursor: value.cursor,
          pages: value.pages,
          received: value.received,
          ...(Number.isSafeInteger(value.generation) && Number.isSafeInteger(value.nextPosition)
            ? { generation: value.generation, nextPosition: value.nextPosition }
            : {}),
          ...(Array.isArray(value.skipped) && value.skipped.every((id: unknown) => typeof id === 'string')
            ? { skipped: value.skipped as string[] }
            : {})
        }
    } catch {}
    return null
  }
  private writeScanProgress(accountId: string, mode: string, value: unknown | null): void {
    const key = this.scanProgressKey(mode, accountId)
    if (!key) return
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key=?').run(key)
    else
      this.db
        .prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, JSON.stringify(value))
  }
  private ensureOrderScan(
    accountId: string,
    progress: {
      cursor: string
      pages: number
      received: number
      generation?: number
      nextPosition?: number
    } | null
  ): { cursor: string; pages: number; received: number; generation: number; nextPosition: number } {
    // 没有 generation/nextPosition 的旧状态不可拼接（会 position 从 0 重开），必须从 0 开始一轮新代次
    if (progress?.generation !== undefined && progress?.nextPosition !== undefined)
      return {
        cursor: progress.cursor,
        pages: progress.pages,
        received: progress.received,
        generation: progress.generation,
        nextPosition: progress.nextPosition
      }
    const row = this.db
      .prepare('SELECT max(generation) AS g FROM liked_order WHERE accountId=?')
      .get(accountId) as { g?: number } | undefined
    const fresh = {
      cursor: '0',
      pages: 0,
      received: 0,
      generation: Number(row?.g ?? 0) + 1,
      nextPosition: 0
    }
    this.writeScanProgress(accountId, 'order', fresh)
    return fresh
  }
  private collection(accountId: string): CollectionTask | null {
    const row = this.db
      .prepare('SELECT * FROM collection_tasks WHERE accountId=?')
      .get(accountId) as unknown as CollectionTask | undefined
    if (!row) return null
    const base = { ...row, tailCursor: this.tailCursor(accountId) }
    if (row.mode === 'order' || row.mode === 'full') {
      const count = this.db
        .prepare(
          'SELECT count(*) AS n FROM account_items a LEFT JOIN liked_order l ON l.accountId=a.accountId AND l.workId=a.workId WHERE a.accountId=? AND l.workId IS NULL'
        )
        .get(accountId) as { n?: number } | undefined
      return { ...base, unrankedLikes: Number(count?.n ?? 0) }
    }
    if (row.mode === 'refresh' && row.status !== 'completed') {
      const progress = this.readScanProgress(accountId, 'refresh')
      const skipped = progress?.skipped ?? []
      const remaining = this.refreshMissingCount(accountId, skipped)
      return {
        ...base,
        refreshTotal: Number(row.received) + remaining,
        refreshRemaining: remaining,
        refreshSkipped: skipped.length
      }
    }
    return base
  }
  private refreshMissingCount(accountId: string, skipped: string[]): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM account_items a JOIN works w ON w.id=a.workId
         WHERE a.accountId=? AND (w.likeCount IS NULL OR w.commentCount IS NULL OR w.collectCount IS NULL)
           AND w.id NOT IN (SELECT value FROM json_each(?))`
      )
      .get(accountId, JSON.stringify(skipped)) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }
  private tailCursor(accountId: string): string | null {
    const value = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(`collectionTail:${accountId}`)?.value
    return typeof value === 'string' && /^\d{1,30}$/.test(value) ? value : null
  }
  private task(accountId: string, taskId: string): CollectionTask {
    const task = this.collection(accountId)
    if (!task || task.id !== taskId) throw new AppError('TASK_CHANGED', '任务已变化，请刷新后重试。')
    return task
  }
  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  private savePage(input: Inputs['savePage']): Replies['savePage'] {
    if (this.account(input.accountId).remoteId !== input.remoteId)
      throw new AppError('IDENTITY_MISMATCH', '账号身份发生变化，本页未保存。')
    const work = this.db.prepare(
      `INSERT INTO works (id,title,author,publishedAt,coverUrl,mediaType,isLive,likeCount,commentCount,collectCount)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=excluded.coverUrl,mediaType=excluded.mediaType,isLive=excluded.isLive,
         likeCount=COALESCE(excluded.likeCount,works.likeCount),commentCount=COALESCE(excluded.commentCount,works.commentCount),collectCount=COALESCE(excluded.collectCount,works.collectCount)`
    )
    const member = this.db.prepare(
      'INSERT OR IGNORE INTO account_items(accountId,workId,firstSeen,platformSeen) VALUES(?,?,?,1)'
    )
    const proof = this.db.prepare('SELECT platformSeen FROM account_items WHERE accountId=? AND workId=?')
    const mark = this.db.prepare(
      'UPDATE account_items SET platformSeen=1 WHERE accountId=? AND workId=? AND platformSeen=0'
    )
    const previous = new Map<string, boolean>()
    let added = 0
    for (const item of input.items) {
      if (!previous.has(item.id))
        previous.set(item.id, proof.get(input.accountId, item.id)?.platformSeen === 1)
      work.run(
        item.id,
        item.title,
        item.author,
        item.publishedAt,
        item.coverUrl,
        item.mediaType,
        +item.isLive,
        metricParam(item.likeCount),
        metricParam(item.commentCount),
        metricParam(item.collectCount)
      )
      added += Number(member.run(input.accountId, item.id, Date.now()).changes)
      mark.run(input.accountId, item.id)
    }
    if (!input.preserveCheckpoint)
      this.db
        .prepare(
          'INSERT INTO checkpoints VALUES(?,?,?) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=excluded.hasMore'
        )
        .run(input.accountId, input.cursor, +input.hasMore)
    return {
      received: input.items.length,
      added,
      cursor: input.cursor,
      hasMore: input.hasMore,
      previouslyCollected: [...previous.values()].filter(Boolean).length
    }
  }
  call<K extends keyof Inputs>(method: K, input: Inputs[K]): Replies[K] {
    const kind = ['startCollection', 'updateCollection', 'saveCollectionPage'].includes(method)
      ? '喜欢采集'
      : ['favoritesStart', 'favoritesUpdate', 'favoritesSave', 'favoritesDefer'].includes(method)
        ? '收藏同步'
        : ['unlikeCreate', 'unlikeUpdate'].includes(method)
          ? '取消点赞'
          : null
    const accountId = (input as { accountId?: string } | undefined)?.accountId
    const task = () =>
      kind === '喜欢采集'
        ? this.collection(accountId!)
        : kind === '收藏同步'
          ? this.favorites.task(accountId!, (input as { mode?: 'sync' | 'update' }).mode)
          : this.unlike.call('unlikeTask', { accountId: accountId! })
    const before = kind ? task() : null
    const result = this.dispatch(method, input) as Replies[K]
    if (kind && accountId) {
      try {
        const after = task()
        const end =
          ['saveCollectionPage', 'favoritesSave'].includes(method) &&
          (input as { hasMore?: boolean }).hasMore === false
        const collectionInput = input as Inputs['favoritesSave']
        const uncertainScope =
          method === 'favoritesSave' &&
          ((collectionInput.stage === 'folder' &&
            !!this.db
              .prepare('SELECT deferred FROM saved_job_meta WHERE taskId=? AND folderId=?')
              .get(collectionInput.taskId, collectionInput.folderId)?.deferred) ||
            (collectionInput.stage === 'all' && !!((after as { incomplete?: number })?.incomplete! & 1)) ||
            (collectionInput.stage === 'folders' && !!((after as { incomplete?: number })?.incomplete! & 2)))
        if (
          end &&
          after?.status === 'completed' &&
          !(input as { incomplete?: boolean }).incomplete &&
          !(input as { skipped?: unknown[] }).skipped?.length &&
          !uncertainScope
        ) {
          const favorites = kind === '收藏同步'
          const label = favorites
            ? (input as { mode?: string }).mode === 'update'
              ? '收藏更新'
              : '收藏同步'
            : '喜欢采集'
          this.events.append(accountId, {
            kind: 'task',
            code: 'END_CONFIRMED',
            operation: favorites ? 'favorites' : 'likes',
            message: `${label}已确认触底，本轮新增 ${'added' in after ? after.added : 0} 条。`
          })
        } else if (
          after?.errorCode &&
          (after.id !== before?.id ||
            after.status !== before?.status ||
            after.errorCode !== before?.errorCode)
        ) {
          this.events.append(accountId, {
            kind: 'task',
            message:
              `${'source' in after && after.source === 'favorites' ? '取消收藏' : kind === '收藏同步' && (input as { mode?: string }).mode === 'update' ? '收藏更新' : kind}${after.status === 'partial' ? '部分完成' : '异常中断'}${after.reason ? `：${after.reason}` : ''}`.slice(
                0,
                600
              ),
            code: after.errorCode,
            operation:
              kind === '喜欢采集'
                ? 'likes'
                : kind === '收藏同步'
                  ? before && 'stage' in before && before.stage === 'folder'
                    ? 'folderItems'
                    : before && 'stage' in before && before.stage === 'folders'
                      ? 'folders'
                      : 'favorites'
                  : 'source' in after && after.source === 'favorites'
                    ? 'favoriteRemove'
                    : 'unlike'
          })
        }
      } catch {
        console.error('[MyLike] Task outcome saved; runtime record could not be saved.')
      }
    }
    return result
  }
  private dispatch(method: keyof Inputs, input: any): unknown {
    switch (method) {
      case 'runtimeEvents':
        return this.events.read(input.accountId)
      case 'appendRuntimeEvent':
        return this.events.append(input.accountId, input.event)
      case 'appPreferences': {
        if (input.preferences) {
          const current = this.call('appPreferences', {})
          const preferences = appPreferencesSchema.parse({ ...current, ...input.preferences })
          this.db
            .prepare(
              "INSERT INTO settings VALUES('application',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            )
            .run(JSON.stringify(preferences))
          return preferences
        }
        const value = this.db.prepare("SELECT value FROM settings WHERE key='application'").get()?.value
        try {
          return appPreferencesSchema.parse(value ? JSON.parse(String(value)) : {})
        } catch {
          throw new AppError('SETTINGS_ERROR', '通用设置无法读取，原设置已保留。')
        }
      }
      case 'windowState': {
        if (input.state) {
          this.db
            .prepare(
              "INSERT INTO settings VALUES('window',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            )
            .run(JSON.stringify(input.state))
          return input.state
        }
        const value = this.db.prepare("SELECT value FROM settings WHERE key='window'").get()?.value
        try {
          return value ? JSON.parse(String(value)) : null
        } catch {
          return null
        }
      }
      case 'checkDatabase': {
        const integrity = this.db.prepare('PRAGMA quick_check').all()
        const references = this.db.prepare('PRAGMA foreign_key_check').all()
        const issues = integrity.filter((row) => row.quick_check !== 'ok').length + references.length
        return { ok: issues === 0, issues, checkedAt: Date.now() }
      }
      case 'favoritesTask':
        return this.favorites.task(input.accountId, input.mode)
      case 'favoriteFolders':
        return this.favorites.folders(input.accountId)
      case 'favoriteStatus':
        this.account(input.accountId)
        return this.favorites.status(input.accountId, input.workId)
      case 'favoriteRememberFolder':
        return this.favorites.rememberFolder(input.accountId, input.remoteId, input.folder)
      case 'favoriteConfirm':
        return this.favorites.confirm(input)
      case 'favoritesStart':
        this.account(input.accountId)
        return this.favorites.start(input.accountId, input.id, input.mode)
      case 'favoritesDefer':
        return this.favorites.defer(input)
      case 'favoritesUpdate':
        return this.favorites.update(
          input.accountId,
          input.taskId,
          input.status,
          input.reason,
          input.errorCode,
          input.mode
        )
      case 'favoritesSave':
        return this.favorites.save(input)
      case 'accounts':
        return this.db.prepare('SELECT * FROM accounts ORDER BY createdAt, id').all()
      case 'createAccount': {
        this.db
          .prepare('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)')
          .run(input.id, input.name, Date.now())
        return this.account(input.id)
      }
      case 'bindAccount': {
        const old = this.account(input.accountId)
        if (old.remoteId && old.remoteId !== input.remoteId)
          throw new AppError(
            'IDENTITY_MISMATCH',
            '窗口登录的身份与这个账号不一致，请重新登录或添加正确的账号。'
          )
        const other = this.db
          .prepare('SELECT id FROM accounts WHERE remoteId=? AND id<>?')
          .get(input.remoteId, input.accountId)
        if (other)
          throw new AppError('DUPLICATE_ACCOUNT', '这个抖音身份已经绑定其他本地账号，请切换到已有账号。')
        this.db
          .prepare('UPDATE accounts SET remoteId=?,nickname=?,avatarUrl=?,lastVerifiedAt=? WHERE id=?')
          .run(input.remoteId, input.nickname, input.avatarUrl, Date.now(), input.accountId)
        return this.account(input.accountId)
      }
      case 'renameAccount':
        this.account(input.accountId)
        this.db.prepare('UPDATE accounts SET name=? WHERE id=?').run(input.name, input.accountId)
        return this.account(input.accountId)
      case 'clearAccountAuth':
        this.account(input.accountId)
        this.db.prepare('UPDATE accounts SET lastVerifiedAt=NULL WHERE id=?').run(input.accountId)
        return null
      case 'backup':
        return { fileName: this.backup(input.reason) }
      case 'removeAccount': {
        this.account(input.accountId)
        purgeAccountBackups(dirname(this.file), input.accountId)
        this.db.exec('PRAGMA secure_delete=ON')
        this.transaction(() => purgeAccountRows(this.db, input.accountId))
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return null
      }
      case 'setting': {
        if (input.value !== undefined)
          this.db
            .prepare(
              'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
            )
            .run(input.key, input.value)
        return (
          (
            this.db.prepare('SELECT value FROM settings WHERE key=?').get(input.key) as
              { value: string } | undefined
          )?.value ?? null
        )
      }
      case 'checkpoint': {
        const row = this.db
          .prepare('SELECT cursor,hasMore FROM checkpoints WHERE accountId=?')
          .get(input.accountId) as { cursor: string; hasMore: number } | undefined
        return row ? { cursor: row.cursor, hasMore: !!row.hasMore } : null
      }
      case 'savePage':
        return this.transaction(() => this.savePage(input))
      case 'collection':
        return this.collection(input.accountId)
      case 'fillUnrankedLikedOrder':
        return this.transaction(() => {
          this.account(input.accountId)
          const missing = this.db
            .prepare(
              'SELECT count(*) AS n FROM account_items a LEFT JOIN liked_order l ON l.accountId=a.accountId AND l.workId=a.workId WHERE a.accountId=? AND l.workId IS NULL'
            )
            .get(input.accountId) as { n?: number }
          const filled = Number(missing?.n ?? 0)
          if (!filled) return { filled: 0 }
          // 本地入库顺序（rowid）与初始整批喜欢列表顺序一致：把缺失项插回对应本地顺序槽位，
          // 用一次本地事务写同一 generation 的连续位置，不需要逐页扫 4 万条接口。
          const rows = this.db
            .prepare('SELECT workId FROM account_items WHERE accountId=? ORDER BY rowid ASC')
            .all(input.accountId) as { workId: string }[]
          const maxG = this.db
            .prepare('SELECT max(generation) AS g FROM liked_order WHERE accountId=?')
            .get(input.accountId) as { g?: number } | undefined
          const generation = Number(maxG?.g ?? 0) + 1
          const upsert = this.db.prepare(
            'INSERT INTO liked_order VALUES(?,?,?,?) ON CONFLICT(accountId,workId) DO UPDATE SET generation=excluded.generation,position=excluded.position'
          )
          rows.forEach((row, index) => upsert.run(input.accountId, row.workId, generation, index))
          this.writeScanProgress(input.accountId, 'order', null)
          this.db
            .prepare("DELETE FROM collection_tasks WHERE accountId=? AND (mode='order' OR mode='full')")
            .run(input.accountId)
          // 补齐完成后落一条可追溯的已完成任务记录，供任务中心/快照展示。
          const taskId = input.id ?? randomUUID()
          this.db.prepare('DELETE FROM collection_tasks WHERE accountId=?').run(input.accountId)
          this.db
            .prepare(
              "INSERT INTO collection_tasks(accountId,id,mode,phase,status,cursor,backfillCursor,pages,received,added,reason,errorCode,updatedAt) VALUES(?,?,'order','backfill','completed','0',NULL,0,?,?,?,NULL,?)"
            )
            .run(
              input.accountId,
              taskId,
              filled,
              filled,
              `已按本地入库顺序补齐 ${filled} 条作品顺序。`,
              Date.now()
            )
          return { filled }
        })
      case 'refreshMetricsNext': {
        const task = this.task(input.accountId, input.taskId)
        if (task.mode !== 'refresh' || task.status !== 'running')
          throw new AppError('CANCELLED', '任务已暂停或停止，未继续刷新。')
        const skipped = this.readScanProgress(input.accountId, 'refresh')?.skipped ?? []
        const row = this.db
          .prepare(
            `SELECT w.id FROM account_items a JOIN works w ON w.id=a.workId
             WHERE a.accountId=? AND (w.likeCount IS NULL OR w.commentCount IS NULL OR w.collectCount IS NULL)
               AND w.id NOT IN (SELECT value FROM json_each(?))
             ORDER BY w.publishedAt DESC, w.id DESC LIMIT 1`
          )
          .get(input.accountId, JSON.stringify(skipped)) as { id?: string } | undefined
        return { workId: row?.id ?? null }
      }
      case 'refreshMetricsSave':
        return this.transaction(() => {
          const task = this.task(input.accountId, input.taskId)
          if (task.mode !== 'refresh' || task.status !== 'running')
            throw new AppError('CANCELLED', '任务已暂停或停止，本条结果未保存。')
          const progress =
            this.readScanProgress(input.accountId, 'refresh') ??
            ({ cursor: '0', pages: task.pages, received: task.received, skipped: [] } as const)
          const skipped = new Set(progress.skipped ?? [])
          if (input.skipped) skipped.add(input.workId)
          else {
            const row = this.db
              .prepare('SELECT likeCount,commentCount,collectCount FROM works WHERE id=?')
              .get(input.workId) as
              | { likeCount: number | null; commentCount: number | null; collectCount: number | null }
              | undefined
            if (row) {
              const next = {
                likeCount: metricParam(input.likeCount) ?? row.likeCount,
                commentCount: metricParam(input.commentCount) ?? row.commentCount,
                collectCount: metricParam(input.collectCount) ?? row.collectCount
              }
              if (
                next.likeCount !== row.likeCount ||
                next.commentCount !== row.commentCount ||
                next.collectCount !== row.collectCount
              ) {
                this.db
                  .prepare('UPDATE works SET likeCount=?,commentCount=?,collectCount=? WHERE id=?')
                  .run(next.likeCount, next.commentCount, next.collectCount, input.workId)
              }
            } else skipped.add(input.workId)
          }
          const now = Date.now()
          this.db
            .prepare(
              "UPDATE collection_tasks SET cursor='0',pages=pages+1,received=received+1,reason=NULL,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?"
            )
            .run(now, input.accountId, input.taskId)
          this.writeScanProgress(input.accountId, 'refresh', {
            cursor: '0',
            pages: task.pages + 1,
            received: task.received + 1,
            skipped: [...skipped]
          })
          return this.collection(input.accountId)!
        })
      case 'refreshMetricsFinish':
        return this.transaction(() => {
          const task = this.task(input.accountId, input.taskId)
          if (task.mode !== 'refresh' || task.status !== 'running') return task
          const progress = this.readScanProgress(input.accountId, 'refresh')
          const skipped = progress?.skipped ?? []
          const remaining = this.refreshMissingCount(input.accountId, skipped)
          if (remaining > 0) throw new AppError('BUSY', '仍有待刷新的作品，刷新任务尚未结束。')
          const updatedCount = Math.max(0, task.received - skipped.length)
          const reason =
            skipped.length > 0
              ? `互动数据刷新完成：更新 ${updatedCount} 条，${skipped.length} 条暂未取得数据。`
              : `互动数据刷新完成：更新 ${updatedCount} 条。`
          this.db
            .prepare(
              "UPDATE collection_tasks SET status='completed',reason=?,errorCode=NULL,cursor='0',updatedAt=? WHERE accountId=? AND id=?"
            )
            .run(reason, Date.now(), input.accountId, input.taskId)
          this.writeScanProgress(input.accountId, 'refresh', null)
          return this.collection(input.accountId)!
        })
      case 'startCollection':
        return this.transaction(() => {
          this.account(input.accountId)
          const previous = this.collection(input.accountId)
          if (previous?.status === 'running') throw new AppError('BUSY', '采集任务正在运行。')
          const tail = input.mode === 'recheck' ? this.tailCursor(input.accountId) : null
          if (input.mode === 'recheck') {
            if (previous && previous.status !== 'completed')
              throw new AppError('TASK_INCOMPLETE', '请先完成当前任务，再复查末尾。')
            if (this.call('checkpoint', { accountId: input.accountId })?.hasMore)
              throw new AppError('TASK_INCOMPLETE', '请先继续历史采集，再复查末尾。')
            if (tail === null) throw new AppError('NO_CHECKPOINT', '当前没有可复查的末尾记录。')
          }
          // An interrupted head already contains this run's new works. Keep
          // its cursor, otherwise restarting at zero could stop on those rows.
          if (
            !input.headOnly &&
            input.mode === 'incremental' &&
            previous?.phase === 'head' &&
            previous.status !== 'completed'
          ) {
            this.db
              .prepare(
                "UPDATE collection_tasks SET mode='incremental',status='running',reason=NULL,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?"
              )
              .run(Date.now(), input.accountId, previous.id)
            return this.collection(input.accountId)!
          }
          if (input.mode === 'update' && previous && previous.status !== 'completed')
            throw new AppError('TASK_INCOMPLETE', '请继续未完成任务，或使用更新检查新增。')
          let saved = this.call('checkpoint', { accountId: input.accountId })
          if (
            !input.headOnly &&
            input.mode === 'incremental' &&
            previous?.phase === 'backfill' &&
            previous.mode !== 'full' &&
            previous.mode !== 'order' &&
            previous.mode !== 'refresh' &&
            previous.mode !== 'history' &&
            previous.status !== 'completed'
          ) {
            // Preserve even a full traversal paused before its first page.
            this.db
              .prepare(
                'INSERT INTO checkpoints VALUES(?,?,1) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=1'
              )
              .run(input.accountId, previous.cursor)
            saved = { cursor: previous.cursor, hasMore: true }
          }
          const resumeBackfill = input.mode === 'update' && previous?.mode === 'incremental' && saved?.hasMore
          const head = input.mode === 'incremental' || (input.mode === 'update' && saved && !resumeBackfill)
          // 全量扫描类任务（刷新互动数据 / 补齐点赞顺序）把各自的进度单独存到 settings：
          // 即使中途被普通更新任务替换，下一次再点也会从自己的游标续扫，而不是重新从 0 开始。
          let progress = this.readScanProgress(input.accountId, input.mode)
          if (input.mode === 'refresh') {
            // 新版「刷新互动数据」只按缺失作品逐个补数，不沿用旧版整表翻页进度。
            if (!progress || !Array.isArray(progress.skipped)) {
              progress = { cursor: '0', pages: 0, received: 0, skipped: [] }
              this.writeScanProgress(input.accountId, 'refresh', progress)
            } else if (progress.cursor !== '0') {
              progress = { ...progress, cursor: '0' }
              this.writeScanProgress(input.accountId, 'refresh', progress)
            }
          }
          if (input.mode === 'order' || input.mode === 'full')
            progress = this.ensureOrderScan(input.accountId, progress)
          this.db.prepare('DELETE FROM collection_tasks WHERE accountId=?').run(input.accountId)
          this.db
            .prepare(
              'INSERT INTO collection_tasks(accountId,id,mode,phase,status,cursor,backfillCursor,pages,received,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)'
            )
            .run(
              input.accountId,
              input.id,
              input.mode,
              head ? 'head' : 'backfill',
              'running',
              progress?.cursor ??
                (input.mode === 'history'
                  ? (saved?.cursor ?? '0')
                  : (tail ?? (resumeBackfill ? saved!.cursor : '0'))),
              input.headOnly ||
                input.mode === 'history' ||
                input.mode === 'full' ||
                input.mode === 'order' ||
                input.mode === 'refresh'
                ? null
                : saved?.hasMore
                  ? saved.cursor
                  : null,
              progress?.pages ?? 0,
              progress?.received ?? 0,
              Date.now()
            )
          return this.collection(input.accountId)!
        })
      case 'updateCollection': {
        const task = this.task(input.accountId, input.taskId)
        if (input.status === 'paused' && task.status !== 'running') return task
        if (input.status === 'running' && task.status === 'completed')
          throw new AppError('NO_MORE', '本轮任务已经结束，可使用更新检查新增。')
        if (task.status !== 'completed')
          this.db
            .prepare(
              'UPDATE collection_tasks SET status=?,reason=?,errorCode=?,updatedAt=?,mode=coalesce(?,mode) WHERE accountId=? AND id=?'
            )
            .run(
              input.status,
              input.reason,
              input.errorCode ?? null,
              Date.now(),
              input.mode ?? null,
              input.accountId,
              input.taskId
            )
        return this.collection(input.accountId)!
      }
      case 'saveCollectionPage':
        return this.transaction(() => {
          const task = this.task(input.accountId, input.taskId)
          const anchor = input.checkpointCursor ?? input.requestCursor
          const cursors: string[] = input.traversedCursors ?? [input.requestCursor]
          if (task.status !== 'running' || task.cursor !== anchor)
            throw new AppError('CANCELLED', '任务已暂停或断点已变化，本页未保存。')
          if (
            !cursors.length ||
            cursors.length > 6 ||
            cursors[0] !== anchor ||
            cursors.at(-1) !== input.requestCursor ||
            new Set(cursors).size !== cursors.length ||
            cursors.some(
              (cursor) =>
                typeof cursor !== 'string' ||
                !/^\d{1,30}$/.test(cursor) ||
                this.db
                  .prepare('SELECT 1 FROM collection_cursors WHERE taskId=? AND phase=? AND cursor=?')
                  .get(task.id, task.phase, cursor)
            )
          )
            throw new AppError('CURSOR_STALLED', '分页探查路径无效或出现循环，原断点未推进。')
          if (
            input.hasMore &&
            (!input.items.length ||
              cursors.includes(input.cursor) ||
              this.db
                .prepare('SELECT 1 FROM collection_cursors WHERE taskId=? AND phase=? AND cursor=?')
                .get(task.id, task.phase, input.cursor))
          )
            throw new AppError('CURSOR_STALLED', '出现重复游标或异常空页，已暂停且未推进断点。')
          for (const cursor of cursors)
            this.db.prepare('INSERT INTO collection_cursors VALUES(?,?,?)').run(task.id, task.phase, cursor)
          const result = this.savePage({
            ...input,
            // 「刷新互动数据」(refresh) 只更新作品数据，不覆盖常规历史采集断点，也不改写点赞顺序；
            // 否则中途暂停后，下次「更新顶部 / 向下采集」会误以为历史没采完而从旧游标回补整库。
            preserveCheckpoint:
              task.mode === 'full' ||
              task.mode === 'order' ||
              task.mode === 'refresh' ||
              (task.phase === 'head' && (input.hasMore || task.backfillCursor !== null))
          })
          let orderRun: { generation: number; nextPosition: number } | null = null
          if (task.mode !== 'refresh') {
            const orderState =
              task.mode === 'order' || task.mode === 'full'
                ? this.ensureOrderScan(task.accountId, this.readScanProgress(task.accountId, task.mode))
                : undefined
            orderRun = recordLikedOrder(this.db, task, input.items, orderState)
          }
          let phase = task.phase,
            cursor = input.cursor,
            status: CollectionTask['status'] = 'running',
            reason: string | null = null
          const incrementalReason =
            task.backfillCursor !== null
              ? '新增更新已完成；历史采集断点已保留，可继续历史采集。'
              : '新增更新已完成。'
          if (!input.hasMore && task.phase === 'head' && task.mode === 'update' && task.backfillCursor) {
            phase = 'backfill'
            cursor = task.backfillCursor
          } else if (!input.hasMore) {
            status = 'completed'
            reason = task.mode === 'incremental' ? incrementalReason : '平台已返回列表末尾。'
            if (task.phase === 'backfill' && !['full', 'order', 'refresh'].includes(task.mode))
              this.db
                .prepare(
                  'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
                )
                .run(`collectionTail:${task.accountId}`, input.requestCursor)
          } else if (
            phase === 'head' &&
            input.items.length &&
            result.previouslyCollected === new Set(input.items.map((item: { id: string }) => item.id)).size
          ) {
            if (task.mode === 'incremental') {
              status = 'completed'
              reason = incrementalReason
            } else if (task.backfillCursor) {
              phase = 'backfill'
              cursor = task.backfillCursor
            } else {
              status = 'completed'
              reason = '本页均已收录，本轮新增检查结束。'
            }
          }
          this.db
            .prepare(
              'UPDATE collection_tasks SET phase=?,cursor=?,status=?,pages=pages+1,received=received+?,added=added+?,reason=?,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?'
            )
            .run(
              phase,
              cursor,
              status,
              result.received,
              result.added,
              reason,
              Date.now(),
              task.accountId,
              task.id
            )
          let updatedTask = this.collection(input.accountId)!
          // 完整跑完一轮仍未出现在接口页里的本地作品（多为已隐藏/删除而本地未清理的收藏）：
          // 排到本轮顺序末尾并标记完成，避免「补齐点赞顺序」按钮和待补数永远卡在同一批条目。
          if (updatedTask.status === 'completed' && task.mode === 'order' && orderRun) {
            const missing = this.db
              .prepare(
                `SELECT a.workId FROM account_items a
                 LEFT JOIN liked_order l ON l.accountId=a.accountId AND l.workId=a.workId
                 WHERE a.accountId=? AND l.workId IS NULL
                 ORDER BY (SELECT publishedAt FROM works w WHERE w.id=a.workId) DESC, a.workId DESC`
              )
              .all(input.accountId) as { workId: string }[]
            if (missing.length) {
              const insert = this.db.prepare('INSERT INTO liked_order VALUES(?,?,?,?)')
              let next = orderRun.nextPosition
              for (const row of missing) insert.run(input.accountId, row.workId, orderRun.generation, next++)
              updatedTask = this.collection(input.accountId)!
            }
          }
          const progressKey = this.scanProgressKey(task.mode, input.accountId)
          if (progressKey) {
            if (updatedTask.status === 'completed') this.writeScanProgress(input.accountId, task.mode, null)
            else
              this.writeScanProgress(
                input.accountId,
                task.mode,
                orderRun && (task.mode === 'order' || task.mode === 'full')
                  ? {
                      cursor: updatedTask.cursor,
                      pages: updatedTask.pages,
                      received: updatedTask.received,
                      generation: orderRun.generation,
                      nextPosition: orderRun.nextPosition
                    }
                  : {
                      cursor: updatedTask.cursor,
                      pages: updatedTask.pages,
                      received: updatedTask.received,
                      ...(task.mode === 'refresh'
                        ? {
                            skipped: this.readScanProgress(input.accountId, 'refresh')?.skipped ?? []
                          }
                        : {})
                    }
              )
          }
          return updatedTask
        })
      case 'workCover': {
        const { accountId, workId } = input
        this.account(accountId)
        const row = this.db
          .prepare(
            `SELECT coverUrl FROM works WHERE id=? AND (
            EXISTS(SELECT 1 FROM account_items WHERE accountId=? AND workId=works.id) OR
            EXISTS(SELECT 1 FROM saved_items WHERE accountId=? AND workId=works.id) OR
            EXISTS(SELECT 1 FROM playback_items p JOIN playback_queues q ON q.id=p.queueId
              WHERE q.accountId=? AND p.workId=works.id))`
          )
          .get(workId, accountId, accountId, accountId) as { coverUrl: string | null } | undefined
        if (!row) return { url: null, updated: false }
        const updated = input.coverUrl !== row.coverUrl
        if (updated) this.db.prepare('UPDATE works SET coverUrl=? WHERE id=?').run(input.coverUrl, workId)
        return { url: updated ? input.coverUrl : row.coverUrl, updated }
      }
      case 'workMetrics': {
        const { accountId, workId } = input
        this.account(accountId)
        const row = this.db
          .prepare(
            `SELECT likeCount,commentCount,collectCount FROM works WHERE id=? AND (
            EXISTS(SELECT 1 FROM account_items WHERE accountId=? AND workId=works.id) OR
            EXISTS(SELECT 1 FROM saved_items WHERE accountId=? AND workId=works.id) OR
            EXISTS(SELECT 1 FROM playback_items p JOIN playback_queues q ON q.id=p.queueId
              WHERE q.accountId=? AND p.workId=works.id))`
          )
          .get(workId, accountId, accountId, accountId) as
          { likeCount: number | null; commentCount: number | null; collectCount: number | null } | undefined
        if (!row) return { updated: false }
        const next = {
          likeCount: metricParam(input.likeCount) ?? row.likeCount,
          commentCount: metricParam(input.commentCount) ?? row.commentCount,
          collectCount: metricParam(input.collectCount) ?? row.collectCount
        }
        const updated =
          next.likeCount !== row.likeCount ||
          next.commentCount !== row.commentCount ||
          next.collectCount !== row.collectCount
        if (updated)
          this.db
            .prepare('UPDATE works SET likeCount=?,commentCount=?,collectCount=? WHERE id=?')
            .run(next.likeCount, next.commentCount, next.collectCount, workId)
        return { updated }
      }
      case 'query':
        return this.query(input)
      case 'mobileLibraryExport': {
        const account = this.account(input.accountId)
        if (input.source === 'favorites') {
          const rows = this.db
            .prepare(
              `SELECT w.id,w.title,w.author,w.publishedAt,w.mediaType,w.isLive,w.coverUrl
               FROM saved_items a JOIN works w ON w.id=a.workId
               WHERE a.accountId=? ORDER BY w.publishedAt DESC,w.id DESC LIMIT ?`
            )
            .all(input.accountId, MAX_MOBILE_EXPORT_ITEMS + 1) as unknown as MobileExportRow[]
          return {
            text: encodeMobileLibrary(rows, account.name, this.mobileFavoriteFolders(input.accountId)),
            count: rows.length
          }
        }
        const rows = this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.publishedAt,w.mediaType,w.isLive,w.coverUrl
             FROM account_items a JOIN works w ON w.id=a.workId ${likedOrderJoin}
             WHERE a.accountId=? ${likedOrderSort} LIMIT ?`
          )
          .all(input.accountId, MAX_MOBILE_EXPORT_ITEMS + 1) as unknown as MobileExportRow[]
        return { text: encodeMobileLibrary(rows, account.name), count: rows.length }
      }
      case 'libraryOverview': {
        this.account(input.accountId)
        const scope = this.filter({
          accountId: input.accountId,
          search: '',
          mediaType: 'all',
          year: null,
          month: null,
          sort: 'published',
          source: 'all'
        })
        const counts = this.db
          .prepare(
            `SELECT count(*) AS total,coalesce(sum(w.mediaType='video'),0) AS videos,coalesce(sum(w.mediaType='gallery'),0) AS galleries,coalesce(sum(w.mediaType='gallery' AND w.isLive=1),0) AS live ${scope.from}`
          )
          .get(...scope.params)!
        const sources = this.db
          .prepare(
            `SELECT
          (SELECT count(*) FROM account_items WHERE accountId=?) AS likes,
          (SELECT count(*) FROM saved_items WHERE accountId=?) AS favorites,
          (SELECT count(*) FROM account_items a JOIN saved_items s ON a.accountId=s.accountId AND a.workId=s.workId WHERE a.accountId=?) AS overlap,
          (SELECT count(*) FROM saved_folders WHERE accountId=?) AS folders`
          )
          .get(input.accountId, input.accountId, input.accountId, input.accountId)!
        const likes = 'FROM account_items a JOIN works w ON w.id=a.workId WHERE a.accountId=?'
        const datedCounts = this.db
          .prepare(
            `SELECT CASE WHEN ${supportedPublicationYear} THEN ${publicationYear} END AS year,
            CASE WHEN ${supportedPublicationYear} THEN ${publicationMonth} END AS month,
            count(*) AS count ${likes} GROUP BY year,month ORDER BY year DESC,month`
          )
          .all(input.accountId)
        const yearCounts = new Map<number | null, number>()
        const months = []
        for (const row of datedCounts) {
          const year = row.year === null ? null : Number(row.year)
          const count = Number(row.count)
          yearCounts.set(year, (yearCounts.get(year) ?? 0) + count)
          if (year !== null) months.push({ year, month: Number(row.month), count })
        }
        const years = Array.from(yearCounts, ([year, count]) => ({ year, count }))
        const authors = this.db
          .prepare(
            `SELECT trim(w.author) AS nickname,count(*) AS count ${likes}
             AND trim(w.author)<>'' GROUP BY nickname ORDER BY count DESC,nickname ASC LIMIT 60`
          )
          .all(input.accountId)
        return {
          accountId: input.accountId,
          ...counts,
          ...sources,
          years,
          months,
          authors,
          anniversary: this.anniversary(input.accountId)
        }
      }
      case 'localFolders':
        return this.local.folders(input)
      case 'localStatus':
        return this.local.status(input)
      case 'localFolderChange':
        return this.transaction(() => this.local.changeFolder(input))
      case 'localAdd':
        return this.transaction(() => this.local.add(input))
      case 'localTransfer':
        return this.transaction(() => this.local.transfer(input))
      case 'localRemove':
        return this.transaction(() => this.local.remove(input))
      case 'matchingIds': {
        this.account(input.accountId)
        const { from, params, order } = this.filter(input)
        let selection = ''
        if (input.selectedIds || input.excludeIds?.length) {
          selection = input.selectedIds ? ' AND w.id IN' : ' AND w.id NOT IN'
          selection += ' (SELECT value FROM json_each(?))'
          params.push(JSON.stringify(input.selectedIds ?? input.excludeIds))
        }
        const limit = input.selectedIds ? ' LIMIT ' + MAX_BATCH_SIZE : ''
        const rows = this.db.prepare(`SELECT w.id ${from}${selection} ${order}${limit}`).all(...params)
        return rows.map((row) => String(row.id))
      }
      case 'deleteLocal': {
        this.account(input.accountId)
        const ids = [...new Set<string>(input.workIds)]
        if (ids.length >= 20) this.backup('before-local-delete')
        return this.transaction(() => {
          const remove = this.db.prepare('DELETE FROM account_items WHERE accountId=? AND workId=?')
          const orphan = this.db.prepare(
            'DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM local_items WHERE workId=works.id)'
          )
          let removed = 0
          for (const id of ids) {
            removed += Number(remove.run(input.accountId, id).changes)
            orphan.run(id, id, id, id)
          }
          return { removed }
        })
      }
      case 'sqliteVersion':
        return (this.db.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version
      case 'close':
        this.db.close()
        return null
      case 'queueState':
      case 'queueMonths':
      case 'queueCreate':
      case 'queueResume':
      case 'queueMove':
      case 'queueProgress':
      case 'queueEnd':
      case 'queueReplay':
      case 'queueDismiss':
      case 'queueItems':
      case 'playbackPreferences':
        return this.playback.call(method, input)
      case 'unlikeTask':
      case 'favoriteWriteGuard':
      case 'likeWriteGuard':
      case 'unlikeHistory':
      case 'unlikeItems':
      case 'unlikeCreate':
      case 'unlikeUpdate':
      case 'unlikeNext':
      case 'unlikeReserve':
      case 'unlikeFinish':
      case 'unlikeSkip':
      case 'unlikeResolve':
        return this.unlike.call(method, input)
    }
  }
  private filter(query: Filter): {
    from: string
    params: (string | number)[]
    order: string
    liked: boolean
  } {
    const local = query.source === 'local'
    const clauses = local ? [] : ['a.accountId=?']
    const params: (string | number)[] = local ? [] : [query.accountId]
    if (query.search) {
      const date = publicationSearch(query.search, query.pastPublicationBeforeYear)
      if (date && query.pastPublicationBeforeYear !== undefined) {
        clauses.push(date.clause)
        params.push(...date.params)
      } else {
        const text = 'instr(lower(w.title),lower(?))>0 OR instr(lower(w.author),lower(?))>0'
        clauses.push(date ? `(${text} OR ${date.clause})` : `(${text})`)
        params.push(query.search, query.search, ...(date?.params ?? []))
      }
    }
    if (query.author) {
      clauses.push('trim(w.author)=?')
      params.push(query.author)
    }
    if (query.mediaType !== 'all') {
      clauses.push('w.mediaType=?')
      params.push(query.mediaType)
    }
    if (query.year === 'unknown') {
      clauses.push(`(${supportedPublicationYear}) IS NOT TRUE`)
    } else if (query.year !== null) {
      clauses.push('w.publishedAt>=? AND w.publishedAt<?')
      params.push(
        new Date(query.year, query.month ? query.month - 1 : 0, 1).getTime() / 1000,
        new Date(query.year + (query.month ? 0 : 1), query.month ?? 0, 1).getTime() / 1000
      )
    } else if (query.month) {
      clauses.push(`${publicationMonth}=?`)
      params.push(query.month)
    }
    if (query.folderId) {
      if (query.source !== 'favorites' && query.source !== 'local')
        throw new AppError('INVALID_INPUT', '收藏夹筛选需要收藏来源。')
      clauses.push(
        `EXISTS(SELECT 1 FROM ${local ? 'local_members' : 'saved_members'} m WHERE m.workId=w.id AND m.folderId=?${local ? '' : ' AND m.accountId=a.accountId'})`
      )
      params.push(query.folderId)
    }
    const table =
      query.source === 'favorites'
        ? 'saved_items'
        : query.source === 'local'
          ? 'local_items'
          : query.source === 'all'
            ? '(SELECT accountId,workId,max(firstSeen) AS firstSeen FROM (SELECT accountId,workId,firstSeen FROM account_items UNION ALL SELECT accountId,workId,firstSeen FROM saved_items) GROUP BY accountId,workId)'
            : 'account_items'
    const liked = query.sort === 'liked' && (!query.source || query.source === 'likes')
    const metricColumn =
      query.sort in METRIC_SORT_COLUMNS
        ? METRIC_SORT_COLUMNS[query.sort as keyof typeof METRIC_SORT_COLUMNS]
        : undefined
    const direction = query.order === 'asc' ? 'ASC' : 'DESC'
    const from = `FROM works w JOIN ${table} a ON a.workId=w.id ${liked ? likedOrderJoin : ''} WHERE ${clauses.join(' AND ') || '1=1'}`
    const order =
      metricColumn !== undefined
        ? `ORDER BY (${metricColumn} IS NULL), ${metricColumn} ${direction}, w.publishedAt ${direction}, w.id ${direction}`
        : liked
          ? query.order === 'asc'
            ? 'ORDER BY (l.generation IS NULL), l.generation ASC, l.position DESC, w.publishedAt ASC, w.id ASC'
            : likedOrderSort
          : query.sort === 'collected'
            ? `ORDER BY a.firstSeen ${direction}, w.id ${direction}`
            : `ORDER BY w.publishedAt ${direction}, w.id ${direction}`
    return { from, params, liked, order }
  }
  private anniversary(accountId: string): Replies['libraryOverview']['anniversary'] {
    const now = new Date()
    const beforeYear = now.getFullYear()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    const search = `*/${month}/${day}`
    const { from, params } = this.filter({
      accountId,
      search,
      pastPublicationBeforeYear: beforeYear,
      source: 'likes',
      mediaType: 'all',
      year: null,
      month: null,
      sort: 'published'
    })
    const items = this.db
      .prepare(
        `SELECT id,title,publishedAt,coverUrl,mediaType,isLive FROM (
          SELECT w.id,w.title,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,
            row_number() OVER (PARTITION BY ${publicationYear} ORDER BY w.publishedAt DESC,w.id DESC) AS yearRank
          ${from}
        ) ORDER BY yearRank,publishedAt DESC,id DESC LIMIT 5`
      )
      .all(...params) as (Omit<Replies['libraryOverview']['anniversary']['items'][number], 'isLive'> & {
      isLive: number
    })[]
    return { search, beforeYear, items: items.map((item) => ({ ...item, isLive: !!item.isLive })) }
  }
  private mobileFavoriteFolders(accountId: string): MobileExportFolder[] {
    const folders = new Map<string, MobileExportFolder>()
    const rows = this.db
      .prepare(
        `SELECT f.id,f.title,m.workId
       FROM saved_folders f LEFT JOIN saved_members m ON m.accountId=f.accountId AND m.folderId=f.id
       WHERE f.accountId=? ORDER BY f.title,f.id,m.workId`
      )
      .iterate(accountId) as Iterable<{ id: string; title: string; workId: string | null }>
    for (const { id, title, workId } of rows) {
      let folder = folders.get(id)
      if (!folder) {
        const key = createHash('sha256').update(accountId).update('\0').update(id).digest('hex')
        folder = { id: key, title, workIds: [] }
        folders.set(id, folder)
      }
      if (workId !== null) folder.workIds.push(workId)
    }
    return [...folders.values()]
  }
  recordStorageFailure(accountId: unknown, method: string, error: unknown): void {
    const failure = sqliteFailure(error)
    if (!failure) return
    const diagnostic = { operation: method, code: failure.code, sqliteCode: failure.sqliteCode }
    console.error('[MyLike:database] Operation failed.', diagnostic)
    if (typeof accountId !== 'string') return
    try {
      this.events.append(accountId, {
        kind: 'task',
        operation: 'storage',
        code: failure.code,
        responseType: 'sqlite-error',
        message: failure.message,
        shape: '操作：' + method + '；SQLite 扩展码：' + failure.sqliteCode
      })
    } catch {
      // A full or unwritable database must not replace the original failure with a logging failure.
      console.error('[MyLike:database] Diagnostic could not be saved.', diagnostic)
    }
  }
  private query(query: Query): Replies['query'] {
    const { from, params, order, liked } = this.filter(query)
    const counts = this.db
      .prepare(`SELECT count(*) AS n${liked ? ',count(l.workId) AS ranked' : ''} ${from}`)
      .get(...params) as { n: number; ranked?: number }
    const total = counts.n
    const orderInfo = counts.ranked === undefined ? {} : { unrankedLikes: total - counts.ranked }
    const metricColumn =
      query.sort in METRIC_SORT_COLUMNS
        ? METRIC_SORT_COLUMNS[query.sort as keyof typeof METRIC_SORT_COLUMNS]
        : undefined
    const missingMetrics =
      metricColumn === undefined
        ? undefined
        : Number(
            (
              this.db.prepare(`SELECT count(*) AS n ${from} AND ${metricColumn} IS NULL`).get(...params) as {
                n: number
              }
            ).n
          )
    const metricInfo = missingMetrics === undefined ? {} : { missingMetrics }
    const items = this.db
      .prepare(`SELECT w.* ${from} ${order} LIMIT ? OFFSET ?`)
      .all(...params, query.limit, query.offset)
      .map((row) => workFromRow(row as Record<string, unknown>))
    try {
      return { items, total, ...orderInfo, ...metricInfo, years: this.years(query) } as Replies['query']
    } catch (error) {
      if (!recoverableYearFailure(error)) throw error
      this.recordStorageFailure(query.accountId, 'query-years', error)
      return {
        items,
        total,
        ...orderInfo,
        ...metricInfo,
        years: typeof query.year === 'number' ? [query.year] : [],
        yearsUnavailable: true
      } as Replies['query']
    }
  }
  private years(query: Query): number[] {
    const yearScope = this.filter({
      ...query,
      search: '',
      pastPublicationBeforeYear: undefined,
      author: undefined,
      mediaType: 'all',
      year: null,
      month: null,
      sort: 'published'
    })
    // Only the small set of distinct years is sorted; sorting every matching row
    // inside SQLite can spill to the system temp directory even for a 60-row page.
    return this.db
      .prepare(`SELECT DISTINCT ${publicationYear} AS year ${yearScope.from}`)
      .all(...yearScope.params)
      .map((row) => Number(row.year))
      .filter((year) => year >= MIN_LIBRARY_YEAR && year <= MAX_LIBRARY_YEAR)
      .sort((a, b) => b - a)
  }
}
