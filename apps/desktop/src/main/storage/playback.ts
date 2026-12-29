import type { DatabaseSync } from 'node:sqlite'
import type { BatchSelections } from './batch-selections'
import { libraryFilter, monthBounds, publicationYearMonth, publishedWindow } from './library-filter'
import { createHash, randomUUID } from 'node:crypto'
import {
  filterSchema,
  MAX_LIBRARY_YEAR,
  MIN_LIBRARY_YEAR,
  playbackPreferencesSchema,
  type Filter,
  type QueueCreate,
  type QueueMonths,
  type QueueState,
  type ResumePoints,
  type ResumePoint,
  type Work
} from '../../shared/contracts'
import { readPlaybackPreferences } from '../../shared/preferences'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'
import { enableWatched, watchedFolder } from './local-library'
import { migrationBackup } from './migration-backup'

// Keep the v7 columns and IDs. Only the parent uniqueness changes, so existing
// item positions and partially loaded windows can stay in place.
export const queueTable = (name: 'playback_queues' | 'new_playback_queues') =>
  `CREATE TABLE ${name}(id TEXT PRIMARY KEY,accountId TEXT NOT NULL REFERENCES accounts(id),mode TEXT NOT NULL,currentIndex INTEGER NOT NULL,total INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,seconds REAL NOT NULL DEFAULT 0,slide INTEGER NOT NULL DEFAULT 0,musicSeconds REAL NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,progressSequence INTEGER NOT NULL DEFAULT 0,updatedAt INTEGER NOT NULL)`
export function migratePlaybackSources(db: DatabaseSync, file: string, backup: boolean) {
  // Keep the old name column for file compatibility. Store only a fixed slot number.
  // Legacy queues have no slots. Number them once in creation order, including reusable rows.
  const index = `CREATE UNIQUE INDEX IF NOT EXISTS playback_sequence ON playback_queues(accountId,source) WHERE mode='sequence';
    CREATE TABLE IF NOT EXISTS playback_details(queueId TEXT PRIMARY KEY REFERENCES playback_queues(id) ON DELETE CASCADE, name TEXT NOT NULL, condition TEXT NOT NULL) WITHOUT ROWID;
    WITH numbered AS (
      SELECT id, row_number() OVER (PARTITION BY accountId,source ORDER BY rowid) AS slot
      FROM playback_queues WHERE mode='shuffle'
    )
    INSERT INTO playback_details(queueId,name,condition)
    SELECT n.id,CAST(n.slot AS TEXT),'' FROM numbered n LEFT JOIN playback_details d ON d.queueId=n.id
    WHERE d.name IS NULL OR d.name NOT IN ('1','2','3')
    ON CONFLICT(queueId) DO UPDATE SET name=excluded.name`
  const single = db.prepare("SELECT 1 FROM pragma_index_list('playback_queues') WHERE origin='u'").get()
  if (!single) {
    const legacy = db
      .prepare("SELECT 1 FROM pragma_index_list('playback_queues') WHERE name='playback_by_source'")
      .get()
    if (legacy && backup && db.prepare('SELECT 1 FROM playback_queues LIMIT 1').get())
      migrationBackup(db, file, 'before-playback-sources')
    db.exec(`BEGIN IMMEDIATE; DROP INDEX IF EXISTS playback_by_source; ${index}; COMMIT;`)
    return
  }
  if (backup && db.prepare('SELECT 1 FROM playback_queues LIMIT 1').get())
    migrationBackup(db, file, 'before-playback-sources')
  db.exec('PRAGMA foreign_keys=OFF')
  try {
    db.exec(`BEGIN IMMEDIATE;
      ${queueTable('new_playback_queues')};
      ALTER TABLE new_playback_queues ADD COLUMN source TEXT NOT NULL DEFAULT 'likes';
      INSERT INTO new_playback_queues SELECT * FROM playback_queues;
      DROP TABLE playback_queues;
      ALTER TABLE new_playback_queues RENAME TO playback_queues;
      ${index};`)
    if (
      db.prepare('PRAGMA foreign_key_check(playback_items)').get() ||
      db.prepare('PRAGMA foreign_key_check(playback_queues)').get()
    )
      throw new Error('Invalid playback references')
    db.exec('COMMIT')
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  } finally {
    db.exec('PRAGMA foreign_keys=ON')
  }
}

type Method =
  | 'queueState'
  | 'queueMonths'
  | 'queueCreate'
  | 'queueResume'
  | 'queueMove'
  | 'queueProgress'
  | 'queueEnd'
  | 'queueReplay'
  | 'queueDismiss'
  | 'queueItems'
  | 'playbackPreferences'
type Row = {
  id: string
  accountId: string
  source: QueueState['source']
  mode: QueueState['mode']
  currentIndex: number
  total: number
  revision: number
  seconds: number
  slide: number
  musicSeconds: number
  completed: number
  progressSequence: number
  updatedAt: number
}
const windowSize = 200
const savedFilter = filterSchema.omit({ accountId: true })

export class PlaybackStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly selections: BatchSelections,
    private readonly transaction: <T>(action: () => T) => T
  ) {}
  // Only explicit resume/dismiss can address a background queue. Delayed
  // player, media and progress events must still target the active queue.
  private current(accountId: string) {
    return this.db
      .prepare('SELECT * FROM playback_queues WHERE accountId=? ORDER BY updatedAt DESC,rowid DESC LIMIT 1')
      .get(accountId) as unknown as Row | undefined
  }
  private timestamp(accountId: string) {
    const last = this.db
      .prepare('SELECT max(updatedAt) AS last FROM playback_queues WHERE accountId=?')
      .get(accountId)
    return Math.max(Date.now(), Number(last?.last ?? 0) + 1)
  }
  // Only the small summary of each queue crosses IPC. Never join all its positions.
  resumePoints(accountId: string): ResumePoints {
    const rows = this.db
      .prepare(
        `SELECT q.source,q.id AS queueId,q.accountId,q.revision,q.mode,q.updatedAt,
      q.currentIndex AS "index",q.total,q.seconds,q.slide,w.mediaType,w.title,w.author,w.coverUrl,
      CAST(d.name AS INTEGER) AS slot, nullif(d.condition,'') AS condition
      FROM playback_queues q
      JOIN playback_items p ON p.queueId=q.id AND p.position=q.currentIndex
      JOIN works w ON w.id=p.workId LEFT JOIN playback_details d ON d.queueId=q.id
      WHERE q.accountId=? AND q.completed=0 ORDER BY q.updatedAt DESC,q.rowid DESC`
      )
      .all(accountId) as unknown as (ResumePoint & { source: keyof ResumePoints })[]
    const result: ResumePoints = {}
    for (const { source, ...point } of rows) (result[source] ??= []).push(point)
    return result
  }
  private describe(input: Inputs['queueMonths']) {
    const s = input.source
    const f =
      s.type === 'filter'
        ? s.filter
        : s.type === 'selection'
          ? this.selections.filterFor(input.accountId, s.selection.token)
          : undefined
    // A batch token is temporary. Compare the underlying filters and exceptions,
    // not the token or the current number of matching works.
    const ids = s.type === 'ids' ? s.ids : s.type === 'selection' ? s.selection.excludeIds : []
    const hash = createHash('sha256').update(
      JSON.stringify([
        f?.folderId ?? null,
        f?.search.trim() || '',
        f?.mediaType ?? 'all',
        f?.year ?? null,
        f?.month ?? null,
        f?.author ?? null,
        !!f?.publicationOnly,
        f?.pastPublicationBeforeYear ?? null,
        !!input.excludeWatched,
        s.type === 'ids'
      ])
    )
    for (const id of [...ids].sort()) hash.update('|' + id)
    return { condition: hash.digest('hex') }
  }
  private previousQueue(request: QueueCreate, source: string) {
    const rows = this.db
      .prepare(
        `SELECT q.id,q.revision,q.updatedAt,q.completed,CAST(d.name AS INTEGER) AS slot FROM playback_queues q LEFT JOIN playback_details d ON d.queueId=q.id WHERE q.accountId=? AND q.source=? AND q.mode=? ORDER BY slot`
      )
      .all(request.accountId, source, request.mode)
    const replace = request.replace
    if (replace) {
      const row = rows.find((r) => r.id === replace.queueId)
      if (
        request.mode !== 'shuffle' ||
        !row ||
        row.completed ||
        row.revision !== replace.revision ||
        row.updatedAt !== replace.updatedAt ||
        rows.filter((r) => !r.completed).length !== 3
      )
        throw new AppError('QUEUE_CHANGED', '队列已变化，请重新选择要替换的队列。')
      return { previous: row, slot: Number(row.slot) }
    }
    if (request.mode === 'sequence') return { previous: rows[0], slot: null }
    const finished = rows.find((r) => r.completed)
    if (!finished && rows.length >= 3)
      throw new AppError('QUEUE_CHANGED', '随机队列已满，请选择要替换的队列。')
    const slot = finished ? Number(finished.slot) : [1, 2, 3].find((n) => !rows.some((r) => r.slot === n))!
    return { previous: finished, slot }
  }
  private row(accountId: string, queueId?: string, revision?: number, byId = false): Row {
    const row =
      byId && queueId
        ? (this.db
            .prepare('SELECT * FROM playback_queues WHERE accountId=? AND id=?')
            .get(accountId, queueId) as unknown as Row | undefined)
        : this.current(accountId)
    if (!row || (queueId && row.id !== queueId) || (revision !== undefined && row.revision !== revision))
      throw new AppError('QUEUE_CHANGED', '播放队列已变化，旧操作已忽略。')
    return row
  }
  // Only save a filter, never executable SQL. The current and next work are
  // always pinned, including when the process is interrupted between pages.
  private fill(row: Row, value: string, start: number, limit: number) {
    const scope = libraryFilter({
      ...savedFilter.parse(JSON.parse(value)),
      accountId: row.accountId
    })
    const { scan, sort, take, backwards, skip } = publishedWindow(this.db, scope, row.total, start, limit)
    this.insertRange(row.id, scan, scope.params, sort, start, take, skip, backwards)
  }
  private insertRange(
    id: string,
    from: string,
    params: (string | number)[],
    order: string,
    start: number,
    limit: number,
    skip = start,
    backwards = false
  ) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO playback_items(queueId,position,workId)
      SELECT ?, ? ${backwards ? '-' : '+'} (row_number() OVER () - 1),id FROM
        (SELECT w.id ${from} ${order} LIMIT ? OFFSET ?)`
      )
      .run(id, backwards ? start + limit - 1 : start, ...params, limit, skip)
  }
  private ensure(row: Row, offset: number, limit: number) {
    const end = Math.min(row.total, offset + limit)
    if (offset >= end) return
    const found = this.db
      .prepare('SELECT count(*) AS n FROM playback_items WHERE queueId=? AND position>=? AND position<?')
      .get(row.id, offset, end)!.n
    if (found === end - offset) return
    const saved = this.db.prepare('SELECT value FROM settings WHERE key=?').get('playbackWindow:' + row.id)
    if (!saved) throw new AppError('STORAGE_ERROR', '队列内容无法读取，原数据已保留。')
    const start = Math.floor(offset / windowSize) * windowSize
    this.fill(row, String(saved.value), start, Math.ceil(end / windowSize) * windowSize - start)
  }
  freeze(affected: (filter: Filter) => boolean) {
    const windows = this.db
      .prepare(
        `SELECT q.*,s.value FROM playback_queues q
      JOIN settings s ON s.key='playbackWindow:'||q.id`
      )
      .all() as unknown as (Row & { value: string })[]
    const changed = windows.filter((row) =>
      affected({ ...savedFilter.parse(JSON.parse(row.value)), accountId: row.accountId })
    )
    if (!changed.length) return
    this.transaction(() => {
      for (const row of changed) {
        this.fill(row, row.value, 0, row.total)
        this.db.prepare('DELETE FROM settings WHERE key=?').run('playbackWindow:' + row.id)
      }
    })
  }
  private work(queueId: string, index: number): Work | null {
    const row = this.db
      .prepare(
        'SELECT w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? AND q.position=?'
      )
      .get(queueId, index)
    return row ? ({ ...row, isLive: !!row.isLive } as unknown as Work) : null
  }
  private state(row: Row): QueueState {
    const work = this.work(row.id, row.currentIndex)
    if (!work) throw new AppError('STORAGE_ERROR', '队列内容无法读取，原数据已保留。')
    return {
      queueId: row.id,
      accountId: row.accountId,
      revision: row.revision,
      mode: row.mode,
      source: row.source,
      trackWatched: watchedFolder(this.db) !== null,
      index: row.currentIndex,
      total: row.total,
      completed: !!row.completed,
      position: { seconds: row.seconds, slide: row.slide, musicSeconds: row.musicSeconds },
      work,
      next: this.work(row.id, row.currentIndex + 1)
    }
  }
  private scope(accountId: string, source: QueueCreate['source']) {
    if (source.type === 'selection') return this.selections.scope(accountId, source.selection, source.source)
    if (source.type === 'filter') return libraryFilter({ ...source.filter, accountId })
    const scope = libraryFilter({
      accountId,
      source: source.source,
      sort: source.sort,
      search: '',
      mediaType: 'all',
      year: null,
      month: null
    })
    const ids = [...new Set(source.ids)]
    const from = `${scope.from} AND w.id IN (SELECT value FROM json_each(?))`
    const params = [...scope.params, JSON.stringify(ids)]
    const count = this.db.prepare(`SELECT count(*) AS n ${from}`).get(...params)
    if (Number(count?.n) !== ids.length)
      throw new AppError('WORK_NOT_FOUND', '部分条目已不在当前账号列表，请刷新选择。')
    return { from, params, order: scope.order }
  }
  private unseen(exclude?: boolean) {
    return exclude && watchedFolder(this.db)
      ? 'NOT EXISTS (SELECT 1 FROM local_members seen WHERE seen.folderId=(SELECT folderId FROM local_watched_folder WHERE singleton=1) AND seen.workId=w.id)'
      : ''
  }
  private months(input: Inputs['queueMonths']): QueueMonths {
    const unseen = this.unseen(input.excludeWatched)
    const { from, params } = this.scope(input.accountId, input.source)
    const rows = this.db
      .prepare(
        `SELECT ${publicationYearMonth} AS key,count(*) ${unseen ? 'FILTER (WHERE ' + unseen + ')' : ''} AS count ${from} GROUP BY key`
      )
      .all(...params) as unknown as { key: number | null; count: number }[]
    return {
      condition: this.describe(input).condition,
      total: rows.reduce((sum, row) => sum + row.count, 0),
      months: rows.flatMap(({ key, count }) =>
        key !== null && key >= MIN_LIBRARY_YEAR * 100 + 1 && key <= MAX_LIBRARY_YEAR * 100 + 12
          ? [{ key, count }]
          : []
      )
    }
  }
  call<K extends Method>(method: K, input: Inputs[K]): Replies[K] {
    return this.dispatch(method, input) as Replies[K]
  }
  // Random inserts touch the workId index out of order. Keep hot pages through
  // COMMIT, then restore this connection's budget even if the queue rolled back.
  private createTransaction<T>(action: (reserve: (count: number) => void) => T): T {
    let previous: number | undefined
    const reserve = (count: number) => {
      if (count < 50000) return
      const current = Number(this.db.prepare('PRAGMA main.cache_size').get()!.cache_size)
      const kib = Math.min(32768, Math.ceil(count / 8))
      if (current >= 0 || -current >= kib) return
      previous = current
      this.db.exec('PRAGMA main.cache_size=-' + kib)
    }
    try {
      return this.transaction(() => action(reserve))
    } finally {
      if (previous !== undefined) this.db.exec('PRAGMA main.cache_size=' + previous)
    }
  }
  private dispatch(method: Method, input: any): unknown {
    if (method === 'playbackPreferences') {
      if (input.preferences) {
        const value = playbackPreferencesSchema.parse(input.preferences)
        this.db
          .prepare(
            "INSERT INTO settings(key,value) VALUES('playback',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
          )
          .run(JSON.stringify(value))
        return value
      }
      const row = this.db.prepare("SELECT value FROM settings WHERE key='playback'").get()
      try {
        return readPlaybackPreferences(row ? JSON.parse(String(row.value)) : {})
      } catch {
        throw new AppError('SETTINGS_ERROR', '播放设置无法读取，原设置已保留。')
      }
    }
    if (method === 'queueState') {
      const row = this.current(input.accountId)
      return row ? this.state(row) : null
    }
    if (method === 'queueMonths') return this.months(input)
    if (method === 'queueCreate')
      return this.createTransaction((reserve) => {
        const request: QueueCreate = input
        const source =
          request.source.type === 'filter'
            ? (request.source.filter.source ?? 'likes')
            : (request.source.source ?? 'likes')
        const { previous, slot } = this.previousQueue(request, source)
        const scope = this.scope(request.accountId, request.source)
        const { from, params, order } = scope
        const range = request.monthRange
        const dates = range ? 'AND w.publishedAt>=? AND w.publishedAt<?' : ''
        if (range) params.push(...monthBounds(range.from, range.to))
        const exclude = request.mode === 'shuffle' && request.excludeWatched
        const unseen = this.unseen(exclude)
        const selection = from + ' ' + dates + (unseen ? ' AND ' + unseen : '')
        const countFrom =
          !range && !unseen && request.source.type === 'filter' && 'countFrom' in scope
            ? scope.countFrom
            : selection
        const total = Number(this.db.prepare(`SELECT count(*) AS n ${countFrom}`).get(...params)!.n)
        if (!total) throw new AppError('EMPTY_QUEUE', '当前范围没有可播放的条目。')
        if (request.mode === 'shuffle') reserve(total)
        if (exclude) enableWatched(this.db)
        if (request.mode === 'shuffle' && request.excludeWatched !== undefined)
          this.db
            .prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('excludeWatched',?)")
            .run(exclude ? '1' : '0')
        const { startWorkId, mode } = request
        // A card's index is a hint. Verify its ID in the transaction in
        // case a concurrent collection changed the order since rendering.
        const lazy = mode === 'sequence' && request.source.type === 'filter' && !range && total > windowSize
        const index =
          lazy && startWorkId && request.startIndex !== undefined && request.startIndex < total
            ? request.startIndex
            : 0
        const id = randomUUID()
        let cleanOrphans = false
        if (previous) {
          // A still-lazy queue cannot own any orphans: its source is unchanged.
          cleanOrphans = !this.db
            .prepare('DELETE FROM settings WHERE key=?')
            .run('playbackWindow:' + previous.id).changes
          this.db.prepare('DELETE FROM playback_queues WHERE id=?').run(String(previous.id))
        }
        this.db
          .prepare(
            'INSERT INTO playback_queues(id,accountId,mode,currentIndex,total,updatedAt,source) VALUES(?,?,?,?,?,?,?)'
          )
          .run(id, input.accountId, input.mode, index, total, this.timestamp(input.accountId), source)
        if (mode === 'shuffle') {
          const { condition } = this.describe(request)
          this.db
            .prepare('INSERT INTO playback_details(queueId,name,condition) VALUES(?,?,?)')
            .run(id, String(slot), JSON.stringify([condition, range?.from, range?.to]))
        }
        if (lazy && request.source.type === 'filter') {
          this.db
            .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
            .run('playbackWindow:' + id, JSON.stringify(request.source.filter))
          this.ensure(this.row(request.accountId, id), index, 2)
        } else {
          const sorted =
            mode === 'shuffle'
              ? startWorkId
                ? 'ORDER BY (w.id=?) DESC, random()'
                : 'ORDER BY random()'
              : order
          if (mode === 'shuffle' && startWorkId) params.push(startWorkId)
          this.insertRange(id, selection, params, sorted, 0, total)
        }
        if (startWorkId && this.work(id, index)?.id !== startWorkId) {
          const target = lazy
            ? this.db
                .prepare(
                  `SELECT position FROM
                (SELECT w.id,row_number() OVER (${order}) - 1 AS position ${selection}) WHERE id=?`
                )
                .get(...params, startWorkId)
            : this.db
                .prepare('SELECT position FROM playback_items WHERE queueId=? AND workId=?')
                .get(id, startWorkId)
          if (!target) throw new AppError('WORK_NOT_FOUND', '点播作品已不在当前筛选范围，请刷新后重试。')
          const position = Number(target.position)
          this.db.prepare('UPDATE playback_queues SET currentIndex=? WHERE id=?').run(position, id)
          if (lazy) this.ensure(this.row(request.accountId, id), position, 2)
        }
        if (cleanOrphans)
          this.db.exec(
            'DELETE FROM works WHERE NOT EXISTS(SELECT 1 FROM account_items a WHERE a.workId=works.id) AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id) AND NOT EXISTS(SELECT 1 FROM saved_items s WHERE s.workId=works.id) AND NOT EXISTS(SELECT 1 FROM local_items l WHERE l.workId=works.id)'
          )
        return this.state(this.row(input.accountId, id))
      })
    if (method === 'queueItems') {
      const row = this.row(input.accountId, input.queueId)
      this.ensure(row, input.offset, input.limit)
      const items = this.db
        .prepare(
          'SELECT q.position,w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? AND q.position>=? ORDER BY q.position LIMIT ?'
        )
        .all(row.id, input.offset, input.limit)
        .map(({ position, ...work }) => ({
          index: Number(position),
          work: { ...work, isLive: !!work.isLive }
        }))
      return { items, total: row.total }
    }
    return this.transaction(() => {
      const row = this.row(
        input.accountId,
        input.queueId,
        ['queueResume', 'queueMove'].includes(method) ? undefined : input.revision,
        method === 'queueResume' || method === 'queueDismiss'
      )
      let index = row.currentIndex,
        seconds = row.seconds,
        slide = row.slide,
        musicSeconds = row.musicSeconds,
        completed = row.completed,
        revision = row.revision,
        sequence = row.progressSequence
      if (method === 'queueProgress') {
        if (input.sequence <= sequence || completed) return this.state(row)
        ;({ seconds, slide, musicSeconds } = input.position)
        sequence = input.sequence
      } else if (method === 'queueResume') {
        if (completed) throw new AppError('QUEUE_FINISHED', '本轮已播放完毕，可以重新创建队列。')
        revision++
        sequence = 0
      } else if (method === 'queueMove') {
        index = input.target === 'next' ? index + 1 : input.target === 'previous' ? index - 1 : input.target
        if (index < 0 || index >= row.total) throw new AppError('QUEUE_BOUNDARY', '已经到达队列边界。')
        seconds = slide = musicSeconds = sequence = completed = 0
        revision++
      } else if (method === 'queueReplay') {
        seconds = slide = musicSeconds = sequence = completed = 0
        revision++
      } else if (method === 'queueDismiss') {
        completed = 1
        revision++
      } else if (method === 'queueEnd') {
        if (input.advance && index + 1 < row.total) {
          index++
          seconds = slide = musicSeconds = completed = 0
        } else {
          completed = 1
          ;({ seconds, slide, musicSeconds } = input.position)
        }
        revision++
        sequence = 0
      }
      if (index !== row.currentIndex) this.ensure(row, index, 2)
      this.db
        .prepare(
          'UPDATE playback_queues SET currentIndex=?,seconds=?,slide=?,musicSeconds=?,completed=?,revision=?,progressSequence=?,updatedAt=? WHERE id=? AND accountId=?'
        )
        .run(
          index,
          seconds,
          slide,
          musicSeconds,
          completed,
          revision,
          sequence,
          method === 'queueDismiss' ? row.updatedAt : this.timestamp(row.accountId),
          row.id,
          row.accountId
        )
      return this.state(this.row(row.accountId, row.id, undefined, method === 'queueDismiss'))
    })
  }
}
