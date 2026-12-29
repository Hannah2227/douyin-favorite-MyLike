import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { BatchSelection, Filter } from '../../shared/contracts'
import { MAX_BATCH_SIZE } from '../../shared/library-schema'
import { AppError } from '../errors'
import { libraryFilter } from './library-filter'

type Snapshot = { filter: Filter; slot: number; frozen?: boolean }
const changed = () => new AppError('WORK_NOT_FOUND', '内容已变化，请退出选择后重新选择。')

// Only a filter is retained until a concurrent write needs the original membership.
// At most one snapshot per library tab. IDs never travel to the renderer.
export class BatchSelections {
  private readonly active = new Map<string, Snapshot>()
  private nextSlot = 0
  constructor(private readonly db: DatabaseSync) {}
  start({ total, ...filter }: Filter & { total: number }) {
    const { countFrom, params } = libraryFilter(filter)
    if (this.db.prepare(`SELECT count(*) AS n ${countFrom}`).get(...params)?.n !== total) throw changed()
    for (const [token, s] of this.active)
      if ((s.filter.source ?? 'likes') === (filter.source ?? 'likes')) this.end(s.filter.accountId, token)
    const token = randomUUID()
    // Keep the UUID at the IPC boundary, not on every row of a large snapshot.
    this.active.set(token, { filter, slot: ++this.nextSlot })
    return token
  }
  end(accountId: string, token?: string) {
    for (const [key, s] of this.active)
      if ((!token || token === key) && s.filter.accountId === accountId) {
        if (s.frozen) this.db.prepare('DELETE FROM temp.batch_snapshot WHERE slot=?').run(s.slot)
        this.active.delete(key)
      }
    return null
  }
  freeze(affected: (filter: Filter) => boolean) {
    for (const s of this.active.values()) {
      if (s.frozen || !affected(s.filter)) continue
      const { from, params, order } = libraryFilter(s.filter)
      // Memory-only, connection-scoped and ordered. A concurrent collection must
      // not move a later work into the first 100 selected cancellation targets.
      this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS batch_snapshot(
        slot INTEGER NOT NULL,position INTEGER NOT NULL,workId TEXT NOT NULL,
        PRIMARY KEY(slot,position)) WITHOUT ROWID`)
      this.db
        .prepare(
          `INSERT INTO temp.batch_snapshot
        SELECT ?,row_number() OVER (),id FROM (SELECT w.id ${from} ${order})`
        )
        .run(s.slot, ...params)
      s.frozen = true
    }
  }
  filterFor(accountId: string, token: string) {
    const snapshot = this.active.get(token)
    if (!snapshot || snapshot.filter.accountId !== accountId) throw changed()
    return snapshot.filter
  }
  page(accountId: string, token: string, source?: Filter['source']) {
    const s = this.active.get(token)
    if (!s || s.filter.accountId !== accountId || (source && source !== (s.filter.source ?? 'likes')))
      throw changed()
    return s.frozen
      ? libraryFilter(
          { ...s.filter, search: '', author: undefined, mediaType: 'all', year: null, month: null },
          s.slot
        )
      : libraryFilter(s.filter)
  }
  scope(accountId: string, selection: BatchSelection, source?: Filter['source'], firstRound = false) {
    const scope = this.page(accountId, selection.token, source)
    const snapshot = this.active.get(selection.token)!
    if (firstRound && snapshot.frozen) {
      // Apply exclusions and the cap to the original positions before joining
      // live membership. Losing an item must never promote the next position.
      scope.from += ` AND b.position IN (
        SELECT position FROM temp.batch_snapshot
        WHERE slot=? AND workId NOT IN (SELECT value FROM json_each(?))
        ORDER BY position LIMIT ?)`
      scope.params.push(snapshot.slot, JSON.stringify(selection.excludeIds), MAX_BATCH_SIZE)
    } else if (selection.excludeIds.length) {
      scope.from += ' AND w.id NOT IN (SELECT value FROM json_each(?))'
      scope.params.push(JSON.stringify(selection.excludeIds))
    }
    return scope
  }
  local(
    input: { accountId: string; workIds: string[]; selection?: BatchSelection },
    source?: Filter['source']
  ) {
    if (!input.selection) {
      if (!input.workIds.length) throw changed()
      const ids = [...new Set(input.workIds)]
      return { selected: JSON.stringify(ids), count: ids.length }
    }
    const { from, params } = this.scope(input.accountId, input.selection, source)
    const row = this.db.prepare(`SELECT json_group_array(w.id) AS ids,count(*) AS n ${from}`).get(...params)!
    if (row.n !== input.selection.count) throw changed()
    return { selected: String(row.ids), count: input.selection.count }
  }
}
