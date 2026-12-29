import { MAX_PAGE_REQUESTS } from '../collection-policy'
import {
  hasAccountLocalLibrary,
  localLibrarySchema,
  LocalLibraryStore,
  watchedFolder,
  shareLocalLibrary
} from './local-library'
import { configureTemporaryStorage, recoverableYearFailure, sqliteFailure } from './sqlite-policy'
import { FavoritesStore, favoritesMigration } from './favorites'
import { likedOrderSchema, recordLikedOrder } from './liked-order'
import { FavoriteState, favoriteStateSchema } from './favorite-state'
import { RuntimeEventsStore } from './runtime-events'
import { purgeAccountRows, purgeAccountBackups } from './account-purge'
import { DatabaseSync } from 'node:sqlite'
import { migrationBackup } from './migration-backup'
import { dirname } from 'node:path'
import type { Account, CollectionTask, Query, Filter } from '../../shared/contracts'
import { MAX_BATCH_SIZE, MAX_LIBRARY_YEAR, MIN_LIBRARY_YEAR } from '../../shared/contracts'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'
import { PlaybackStore, migratePlaybackSources, queueTable } from './playback'
import { UnlikeStore } from './unlike'
import { appPreferencesSchema } from '../../shared/preferences'

import { BatchSelections } from './batch-selections'
import { beforeLibraryWrite } from './library-change'
import { libraryFilter, publicationYear, publishedWindow } from './library-filter'
// These operations may change membership, sort keys or shared work metadata.
// Freeze any unfinished playback order before changing its source.
const libraryWrites = new Set<keyof Inputs>([
  'savePage',
  'saveCollectionPage',
  'favoriteConfirm',
  'favoritesSave',
  'localAdd',
  'localRemove',
  'localTransfer',
  'localFolderChange',
  'removeAccount',
  'unlikeFinish',
  'unlikeResolve'
])

export class Store {
  private pageStats?: { key: string; total: number; unrankedLikes?: number }
  private yearStats?: { key: string; years: number[] }
  private dataVersion?: number
  private overview?: Omit<Replies['libraryOverview'], 'anniversary'>
  private readonly db: DatabaseSync
  private readonly events: RuntimeEventsStore
  private readonly favorites: FavoritesStore
  private readonly selections: BatchSelections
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
      if (version.user_version > 7) throw new Error('Database version is newer than this application')
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
      if (version.user_version > 0 && version.user_version < 6) {
        migrationBackup(this.db, this.file, 'before-v6')
      }
      if (version.user_version === 6) migrationBackup(this.db, this.file, 'before-v7')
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
        ${queueTable('playback_queues')};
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
      migratePlaybackSources(this.db, this.file, version.user_version === 7)
      const legacyLocal = hasAccountLocalLibrary(this.db)
      if (
        legacyLocal &&
        (this.db.prepare('SELECT 1 FROM local_folders LIMIT 1').get() ||
          this.db.prepare('SELECT 1 FROM local_items LIMIT 1').get())
      )
        migrationBackup(this.db, this.file, 'before-shared-local-library')
      this.transaction(() => {
        this.db.exec(favoriteStateSchema + likedOrderSchema)
        if (legacyLocal) shareLocalLibrary(this.db)
        else this.db.exec(localLibrarySchema)
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('local_members') WHERE name='watchRank'").get())
          this.db.exec('ALTER TABLE local_members ADD COLUMN watchRank INTEGER')
        this.db.exec('CREATE INDEX IF NOT EXISTS local_members_recent ON local_members(folderId,watchRank)')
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
      this.selections = new BatchSelections(this.db)
      this.playback = new PlaybackStore(this.db, this.selections, this.transaction.bind(this))
      this.local = new LocalLibraryStore(this.db, this.selections)
      if (this.local.hasUnfiled()) {
        try {
          migrationBackup(this.db, this.file, 'before-local-folder-cleanup')
          this.playback.freeze((filter) => filter.source === 'local')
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
  private account(id: string): Account {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined
    if (!row) throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在，请重新选择。')
    return row
  }
  private collection(accountId: string): CollectionTask | null {
    const row = this.db
      .prepare('SELECT * FROM collection_tasks WHERE accountId=?')
      .get(accountId) as unknown as CollectionTask | undefined
    return row ? { ...row, tailCursor: this.tailCursor(accountId) } : null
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
      'INSERT INTO works VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=excluded.coverUrl,mediaType=excluded.mediaType,isLive=excluded.isLive'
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
        +item.isLive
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
    // Folder creation can change the dashboard without changing any list.
    if (method === 'favoriteRememberFolder' || (libraryWrites.has(method) && !method.startsWith('local')))
      this.overview = undefined
    if (libraryWrites.has(method)) {
      this.pageStats = this.yearStats = undefined
      if (method === 'removeAccount' && accountId) this.selections.end(accountId)
      beforeLibraryWrite(
        this.db,
        (affected) => {
          this.playback.freeze(affected)
          this.selections.freeze(affected)
        },
        method,
        input
      )
    }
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
        const key = input.small ? 'smallWindow' : 'window'
        if (input.state) {
          this.db
            .prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(key, JSON.stringify(input.state))
          return input.state
        }
        const value = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value
        try {
          return value ? JSON.parse(String(value)) : null
        } catch {
          return null
        }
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
      case 'activeAccount':
        return (
          this.db
            .prepare(
              "SELECT * FROM accounts ORDER BY (id=(SELECT value FROM settings WHERE key='activeAccount')) DESC,createdAt,id LIMIT 1"
            )
            .get() ?? null
        )
      case 'appSnapshot': {
        // One message to the worker, with no other worker writes between reads.
        const accounts = this.call('accounts', undefined)
        const active = this.call('setting', { key: 'activeAccount' })
        const activeAccountId = accounts.find((a) => a.id === active)?.id ?? accounts[0]?.id ?? null
        const scope = activeAccountId ? { accountId: activeAccountId } : null
        const watched = this.db
          .prepare('SELECT f.id,f.title FROM local_watched_folder s JOIN local_folders f ON f.id=s.folderId')
          .get()
        return {
          accounts,
          activeAccountId,
          theme: this.call('setting', { key: 'theme' }),
          favorites: scope ? this.call('favoritesTask', scope) : null,
          favoritesUpdate: scope ? this.call('favoritesTask', { ...scope, mode: 'update' }) : null,
          collection: scope ? this.call('collection', scope) : null,
          unlike: scope ? this.call('unlikeTask', scope) : null,
          unlikeUnknown: scope ? this.unlike.unknownCount(scope.accountId) : 0,
          playback: scope ? this.call('queueState', scope) : null,
          resumePoints: scope ? this.playback.resumePoints(scope.accountId) : {},
          excludeWatched: this.call('setting', { key: 'excludeWatched' }) === '1',
          watchedFolderId: watched ? String(watched.id) : null,
          watchedTitle: watched ? String(watched.title) : null,
          playbackPreferences: this.call('playbackPreferences', {}),
          appPreferences: this.call('appPreferences', {})
        } satisfies Replies['appSnapshot']
      }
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
          if (input.mode === 'incremental' && previous?.phase === 'head' && previous.status !== 'completed') {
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
            input.mode === 'incremental' &&
            previous?.phase === 'backfill' &&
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
          this.db.prepare('DELETE FROM collection_tasks WHERE accountId=?').run(input.accountId)
          this.db
            .prepare(
              'INSERT INTO collection_tasks(accountId,id,mode,phase,status,cursor,backfillCursor,updatedAt) VALUES(?,?,?,?,?,?,?,?)'
            )
            .run(
              input.accountId,
              input.id,
              input.mode,
              head ? 'head' : 'backfill',
              'running',
              tail ?? (resumeBackfill ? saved!.cursor : '0'),
              input.mode !== 'full' && saved?.hasMore ? saved.cursor : null,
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
            cursors.length > MAX_PAGE_REQUESTS ||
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
            preserveCheckpoint: task.phase === 'head' && (input.hasMore || task.backfillCursor !== null)
          })
          recordLikedOrder(this.db, task, input.items)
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
            if (task.phase === 'backfill')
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
          return this.collection(input.accountId)!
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
      case 'query':
        return this.query(input)
      case 'mobileLibraryCount':
        return this.db
          .prepare(
            `SELECT count(*) AS n FROM ${input.source === 'favorites' ? 'saved_items' : 'account_items'} WHERE accountId=?`
          )
          .get(input.accountId)!.n
      case 'favoriteCount':
        return this.db
          .prepare('SELECT count(*) AS n FROM saved_items WHERE accountId=?')
          .get(input.accountId)!.n
      case 'libraryOverview': {
        this.account(input.accountId)
        this.checkDataVersion()
        if (this.overview && this.overview.accountId === input.accountId)
          return { ...this.overview, anniversary: this.anniversary(this.overview) }
        // Count favorites only when not in likes. The daily grouping below also
        // supplies the liked part of the hero totals in the same scan.
        const extra = this.db
          .prepare(
            `SELECT count(*) AS total, count(*) FILTER (WHERE w.mediaType='gallery') AS galleries,
              count(*) FILTER (WHERE w.mediaType='gallery' AND w.isLive=1) AS live
             FROM saved_items s JOIN works w ON w.id=s.workId
             WHERE s.accountId=? AND NOT EXISTS(
               SELECT 1 FROM account_items a WHERE a.accountId=s.accountId AND a.workId=s.workId
             )`
          )
          .get(input.accountId)!
        const sources = this.db
          .prepare(
            `SELECT (SELECT count(*) FROM saved_items WHERE accountId=?) AS favorites,
                  (SELECT count(*) FROM saved_folders WHERE accountId=?) AS folders`
          )
          .get(input.accountId, input.accountId)!
        const likes = 'FROM account_items a JOIN works w ON w.id=a.workId WHERE a.accountId=?'
        const datedCounts = this.db
          .prepare(
            `SELECT CAST(strftime('%Y%m',w.publishedAt,'unixepoch','localtime') AS INTEGER) AS ym,
              count(*) AS count, count(*) FILTER (WHERE w.mediaType='gallery') AS galleries,
              count(*) FILTER (WHERE w.mediaType='gallery' AND w.isLive=1) AS live
             ${likes} GROUP BY ym`
          )
          .iterate(input.accountId)
        const yearCounts = new Map<number | null, number>()
        const months: Replies['libraryOverview']['months'] = []
        let liked = 0,
          galleries = Number(extra.galleries),
          live = Number(extra.live)
        for (const row of datedCounts) {
          const ym = Number(row.ym)
          const y = Math.floor(ym / 100)
          const year = y >= MIN_LIBRARY_YEAR && y <= MAX_LIBRARY_YEAR ? y : null
          const count = Number(row.count)
          liked += count
          galleries += Number(row.galleries)
          live += Number(row.live)
          yearCounts.set(year, (yearCounts.get(year) ?? 0) + count)
          if (year === null) continue
          months.push({ year, month: ym % 100, count })
        }
        const total = liked + Number(extra.total)
        const counts = {
          total,
          videos: total - galleries,
          galleries,
          live,
          likes: liked,
          overlap: Number(sources.favorites) - Number(extra.total)
        }
        const years = Array.from(yearCounts, ([year, count]) => ({ year, count })).sort(
          (a, b) => Number(b.year) - Number(a.year)
        )
        months.sort((a, b) => b.year - a.year || a.month - b.month)
        const authors = this.db
          .prepare(
            `SELECT trim(w.author) AS nickname,count(*) AS count ${likes}
             AND trim(w.author)<>'' GROUP BY nickname ORDER BY count DESC,nickname ASC LIMIT 60`
          )
          .all(input.accountId)
        const overview = {
          accountId: input.accountId,
          ...counts,
          ...sources,
          years,
          months,
          authors
        } as Omit<Replies['libraryOverview'], 'anniversary'>
        const anniversary = this.anniversary(overview)
        this.overview = overview
        return { ...overview, anniversary }
      }
      case 'localFolders':
        return this.local.folders(input)
      case 'localStatus':
        return this.local.status(input)
      case 'queueWatched': {
        const queue = this.playback.call('queueState', { accountId: input.accountId })
        if (
          !queue ||
          queue.completed ||
          queue.queueId !== input.queueId ||
          queue.revision !== input.revision ||
          queue.work.id !== input.workId
        )
          throw new AppError('QUEUE_CHANGED', '播放目标已改变。')
        const folderId = watchedFolder(this.db)
        if (!folderId) return false
        const latest = this.db
          .prepare(
            'SELECT workId,watchRank FROM local_members WHERE folderId=? ORDER BY watchRank DESC,rowid DESC LIMIT 1'
          )
          .get(folderId)
        if (latest && latest.workId === input.workId && latest.watchRank != null) return false
        const exists = !!this.db
          .prepare('SELECT 1 FROM local_members WHERE folderId=? AND workId=?')
          .get(folderId, input.workId)
        // A replay changes only the order of recent views, not membership.
        const affected = (f: Filter) =>
          f.source === 'local' &&
          (!f.folderId || f.folderId === folderId) &&
          (!exists || f.sort === 'watched')
        this.playback.freeze(affected)
        this.selections.freeze(affected)
        this.transaction(() => {
          if (!exists)
            this.local.add({ accountId: input.accountId, workIds: [input.workId], folderIds: [folderId] })
          this.db
            .prepare('UPDATE local_members SET watchRank=? WHERE folderId=? AND workId=?')
            .run(Number(latest?.watchRank ?? 0) + 1, folderId, input.workId)
        })
        if (!exists) this.pageStats = this.yearStats = undefined
        return true
      }
      case 'localFolderChange':
        return this.transaction(() => this.local.changeFolder(input))
      case 'localAdd':
        return this.transaction(() => this.local.add(input))
      case 'localTransfer':
        return this.transaction(() => this.local.transfer(input))
      case 'localRemove':
        return this.transaction(() => this.local.remove(input))
      case 'selectionStart':
        this.account(input.accountId)
        return this.selections.start(input)
      case 'selectionEnd':
        return this.selections.end(input.accountId, input.token)
      case 'matchingIds': {
        this.account(input.accountId)
        const { from, params, order } = input.selection
          ? this.selections.scope(input.accountId, input.selection, input.source ?? 'likes', true)
          : libraryFilter(input)
        let selection = ''
        if (input.selectedIds || input.excludeIds?.length) {
          selection = input.selectedIds ? ' AND w.id IN' : ' AND w.id NOT IN'
          selection += ' (SELECT value FROM json_each(?))'
          params.push(JSON.stringify(input.selectedIds ?? input.excludeIds))
        }
        const selected = input.selectedIds ? new Set(input.selectedIds).size : undefined
        const expected = input.selection?.count ?? selected
        const limit = expected !== undefined ? ' LIMIT ' + MAX_BATCH_SIZE : ''
        // Explicit picks have no snapshot. Validate all IDs before truncating.
        if (
          selected !== undefined &&
          selected > MAX_BATCH_SIZE &&
          this.db.prepare(`SELECT count(*) AS n ${from}${selection}`).get(...params)?.n !== selected
        )
          throw new AppError('WORK_NOT_FOUND', '内容已变化，请退出选择后重新选择。')
        const rows = this.db.prepare(`SELECT w.id ${from}${selection} ${order}${limit}`).all(...params)
        if (expected !== undefined && rows.length !== Math.min(expected, MAX_BATCH_SIZE))
          throw new AppError('WORK_NOT_FOUND', '内容已变化，请退出选择后重新选择。')
        return rows.map((row) => String(row.id))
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
  private anniversary({
    accountId,
    months
  }: Pick<Replies['libraryOverview'], 'accountId' | 'months'>): Replies['libraryOverview']['anniversary'] {
    const now = new Date()
    const beforeYear = now.getFullYear()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    const search = `*/${month}/${day}`
    // Re-read only this day's candidates, so midnight and refreshed covers need no aggregate rebuild.
    // Newest years first, then the second work in each year, etc.
    const dated = this.db.prepare(`SELECT w.id,w.title,w.publishedAt,w.coverUrl,w.mediaType,w.isLive
      FROM works w CROSS JOIN account_items a ON a.workId=w.id
      WHERE a.accountId=? AND w.publishedAt>=? AND w.publishedAt<?
      ORDER BY w.publishedAt DESC,w.id DESC LIMIT 5`)
    type Item = Replies['libraryOverview']['anniversary']['items'][number]
    const ranks: Item[][] = [[], [], [], [], []]
    for (const entry of months) {
      if (entry.year >= beforeYear || entry.month !== now.getMonth() + 1) continue
      const start = new Date(entry.year, now.getMonth(), now.getDate())
      if (start.getMonth() !== now.getMonth()) continue
      const end = new Date(entry.year, now.getMonth(), now.getDate() + 1)
      const rows = dated.all(accountId, start.getTime() / 1000, end.getTime() / 1000)
      rows.forEach((row, i) => ranks[i]!.push({ ...row, isLive: !!row.isLive } as Item))
      if (ranks[0]!.length === 5) break
    }
    const items = ranks.flat().slice(0, 5)
    return { search, beforeYear, items }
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
  private checkDataVersion() {
    // The worker owns writes. Also detect updates from a separate SQLite connection.
    const version = Number(this.db.prepare('PRAGMA data_version').get()!.data_version)
    if (version !== this.dataVersion) {
      this.pageStats = this.yearStats = undefined
      this.overview = undefined
      this.dataVersion = version
    }
  }
  private query(query: Query): Replies['query'] {
    this.checkDataVersion()
    const scope = query.selectionToken
      ? this.selections.page(query.accountId, query.selectionToken, query.source ?? 'likes')
      : libraryFilter(query)
    const { from, countFrom, params, liked } = scope
    const key = JSON.stringify([from, params])
    if (this.pageStats?.key !== key) {
      const counts = this.db
        .prepare(`SELECT count(*) AS n${liked ? ',count(l.workId) AS ranked' : ''} ${countFrom}`)
        .get(...params) as { n: number; ranked?: number }
      this.pageStats = {
        key,
        total: counts.n,
        ...(liked ? { unrankedLikes: counts.n - counts.ranked! } : {})
      }
    }
    const { total, unrankedLikes } = this.pageStats
    const orderInfo = unrankedLikes === undefined ? {} : { unrankedLikes }
    // On broad published lists scan the existing publication index from the
    // nearer end. Narrow scopes should start from account/folder membership.
    const { take, backwards, scan, sort, skip } = publishedWindow(
      this.db,
      scope,
      total,
      query.offset,
      query.limit
    )
    // Do not sort captions or CDN URLs for rows discarded by OFFSET.
    const items = take
      ? this.db
          .prepare(
            `SELECT w.* FROM (
      SELECT id,row_number() OVER () AS pos FROM (SELECT w.id ${scan} ${sort} LIMIT ? OFFSET ?)
    ) page CROSS JOIN works w ON w.id=page.id ORDER BY page.pos`
          )
          .all(...params, take, skip)
          .map((row) => ({ ...row, isLive: !!row.isLive }))
      : []
    if (backwards) items.reverse()
    try {
      return {
        items,
        total,
        ...orderInfo,
        years: query.sort === 'watched' ? [] : this.years(query)
      } as Replies['query']
    } catch (error) {
      if (!recoverableYearFailure(error)) throw error
      this.recordStorageFailure(query.accountId, 'query-years', error)
      return {
        items,
        total,
        ...orderInfo,
        years: typeof query.year === 'number' ? [query.year] : [],
        yearsUnavailable: true
      } as Replies['query']
    }
  }
  private years(query: Query): number[] {
    const yearScope = libraryFilter({
      ...query,
      search: '',
      pastPublicationBeforeYear: undefined,
      publicationOnly: undefined,
      author: undefined,
      mediaType: 'all',
      year: null,
      month: null,
      sort: 'published'
    })
    const key = JSON.stringify([yearScope.from, yearScope.params])
    if (this.yearStats?.key === key) return this.yearStats.years
    // Only the small set of distinct years is sorted; sorting every matching row
    // inside SQLite can spill to the system temp directory even for a 60-row page.
    const years = this.db
      .prepare(`SELECT DISTINCT ${publicationYear} AS year ${yearScope.from}`)
      .all(...yearScope.params)
      .map((row) => Number(row.year))
      .filter((year) => year >= MIN_LIBRARY_YEAR && year <= MAX_LIBRARY_YEAR)
      .sort((a, b) => b - a)
    this.yearStats = { key, years }
    return years
  }
}
