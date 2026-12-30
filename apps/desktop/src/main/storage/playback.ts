import type { DatabaseSync } from 'node:sqlite'
import { randomInt, randomUUID } from 'node:crypto'
import {
  MAX_LIBRARY_YEAR,
  MIN_LIBRARY_YEAR,
  playbackPreferencesSchema,
  type Filter,
  type QueueCreate,
  type QueueMonths,
  type QueueState,
  type Work
} from '../../shared/contracts'
import { readPlaybackPreferences } from '../../shared/preferences'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'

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
}
const publicationMonth = "CAST(strftime('%Y%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)"

export class PlaybackStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly filter: (filter: Filter) => { from: string; params: (string | number)[]; order: string },
    private readonly transaction: <T>(action: () => T) => T
  ) {}
  private row(accountId: string, queueId?: string, revision?: number): Row {
    const row = this.db
      .prepare('SELECT * FROM playback_queues WHERE accountId=?')
      .get(accountId) as unknown as Row | undefined
    if (!row || (queueId && row.id !== queueId) || (revision !== undefined && row.revision !== revision))
      throw new AppError('QUEUE_CHANGED', '播放队列已变化，旧操作已忽略。')
    return row
  }
  private work(queueId: string, index: number): Work | null {
    const row = this.db
      .prepare(
        'SELECT w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? AND q.position=?'
      )
      .get(queueId, index) as Record<string, unknown> | undefined
    if (!row) return null
    const work: Record<string, unknown> = { ...row, isLive: !!row.isLive }
    for (const key of ['likeCount', 'commentCount', 'collectCount'])
      if (work[key] === null || work[key] === undefined) delete work[key]
    return work as unknown as Work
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
      index: row.currentIndex,
      total: row.total,
      completed: !!row.completed,
      position: { seconds: row.seconds, slide: row.slide, musicSeconds: row.musicSeconds },
      work,
      next: this.work(row.id, row.currentIndex + 1)
    }
  }
  private scope(accountId: string, source: QueueCreate['source']) {
    if (source.type === 'filter') return this.filter({ ...source.filter, accountId })
    const scope = this.filter({
      accountId,
      source: source.source,
      sort: source.sort,
      order: source.order,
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
  private months(input: Inputs['queueMonths']): QueueMonths {
    const { from, params } = this.scope(input.accountId, input.source)
    const rows = this.db
      .prepare(`SELECT ${publicationMonth} AS key,count(*) AS count ${from} GROUP BY key`)
      .all(...params) as unknown as { key: number | null; count: number }[]
    return {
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
      const row = this.db
        .prepare('SELECT * FROM playback_queues WHERE accountId=?')
        .get(input.accountId) as unknown as Row | undefined
      return row ? this.state(row) : null
    }
    if (method === 'queueMonths') return this.months(input)
    if (method === 'queueCreate')
      return this.transaction(() => {
        const request: QueueCreate = input
        const { from, params, order } = this.scope(request.accountId, request.source)
        const range = request.monthRange
        const dates = range ? `AND ${publicationMonth} BETWEEN ? AND ?` : ''
        if (range) params.push(range.from, range.to)
        const ids = this.db
          .prepare(`SELECT w.id ${from} ${dates} ${request.mode === 'shuffle' ? '' : order} LIMIT 100001`)
          .all(...params)
          .map((row) => String(row.id))
        if (!ids.length) throw new AppError('EMPTY_QUEUE', '当前范围没有可播放的条目。')
        if (ids.length > 100000)
          throw new AppError('QUEUE_TOO_LARGE', '一次最多播放 10 万条，请缩小筛选范围。')
        if (input.startWorkId && !ids.includes(input.startWorkId))
          throw new AppError('WORK_NOT_FOUND', '点播作品已不在当前筛选范围，请刷新后重试。')
        if (input.mode === 'shuffle') {
          for (let i = ids.length - 1; i > 0; i--) {
            const j = randomInt(i + 1)
            ;[ids[i], ids[j]] = [ids[j]!, ids[i]!]
          }
          if (input.startWorkId) {
            ids.splice(ids.indexOf(input.startWorkId), 1)
            ids.unshift(input.startWorkId)
          }
        }
        const id = randomUUID(),
          index = input.startWorkId ? ids.indexOf(input.startWorkId) : 0
        this.db.prepare('DELETE FROM playback_queues WHERE accountId=?').run(input.accountId)
        this.db
          .prepare(
            'INSERT INTO playback_queues(id,accountId,mode,currentIndex,total,updatedAt,source) VALUES(?,?,?,?,?,?,?)'
          )
          .run(
            id,
            input.accountId,
            input.mode,
            index,
            ids.length,
            Date.now(),
            input.source.type === 'filter'
              ? (input.source.filter.source ?? 'likes')
              : (input.source.source ?? 'likes')
          )
        const insert = this.db.prepare('INSERT INTO playback_items VALUES(?,?,?)')
        ids.forEach((workId, index) => insert.run(id, index, workId))
        this.db.exec(
          'DELETE FROM works WHERE NOT EXISTS(SELECT 1 FROM account_items a WHERE a.workId=works.id) AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id) AND NOT EXISTS(SELECT 1 FROM saved_items s WHERE s.workId=works.id) AND NOT EXISTS(SELECT 1 FROM local_items l WHERE l.workId=works.id)'
        )
        return this.state(this.row(input.accountId, id))
      })
    if (method === 'queueItems') {
      const row = this.row(input.accountId, input.queueId)
      const items = this.db
        .prepare(
          'SELECT q.position,w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? ORDER BY q.position LIMIT ? OFFSET ?'
        )
        .all(row.id, input.limit, input.offset)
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
        ['queueResume', 'queueMove'].includes(method) ? undefined : input.revision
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
          Date.now(),
          row.id,
          row.accountId
        )
      return this.state(this.row(row.accountId, row.id))
    })
  }
}
