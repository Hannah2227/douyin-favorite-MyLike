import { old, current, out, dbFor } from './v209-runtime.mjs'
import { session, items, folders, reply } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const records = []
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => i + start)
const page = (op, ids, i, more = true) => reply(op, ids, more ? String(900 - i) : null)
for (const op of ['likes', 'favorites', 'folders', 'folderItems']) {
  for (const mode of op === 'likes' ? ['incremental', 'update'] : ['update', 'sync']) {
    for (const prior of [0, 1, 2, 3, 8])
      for (const fault of ['null', 'empty', 'missing', 'badItem', 'timeout', 'invalid', 'end']) {
        const row = { op, mode, prior, fault }
        for (const [name, v] of [
          ['old', old],
          ['current', current]
        ]) {
          const db = dbFor(v)
          let reads = 0,
            restored = false
          const handler = (e) => {
            if (e.operation !== op)
              return e.operation === 'folders' ? folders([80]) : items([e.folder ?? '9999'])
            const i = e.cursor === '0' ? 0 : 901 - Number(e.cursor)
            if (i === prior && !restored && ++reads <= 2) {
              if (fault === 'timeout') return { error: 'TIMEOUT' }
              if (fault === 'invalid') return { body: '{' }
              if (fault === 'end') return reply(op, [])
              return page(
                op,
                fault === 'badItem' ? [{}] : fault === 'null' ? null : fault === 'empty' ? [] : undefined,
                i
              )
            }
            return page(op, range(20, i * 20 + 1), i, i <= prior)
          }
          const s = session(v, db, op, mode, handler, 2500)
          const save = (r) => {
            assert.notEqual(r.status, 'guard')
            const found = new Set(
              op === 'folderItems' ? r.members[80] : op === 'folders' ? Object.keys(r.members) : r.ids
            )
            return {
              status: r.status,
              error: r.error,
              missing: range((prior + 2) * 20).filter((i) => !found.has(String(i))).length
            }
          }
          const first = save(await s.run())
          const manual = v === old && op !== 'likes' && v.blockedFavoriteTask(s.task())
          const retry = ['partial', 'paused'].includes(first.status)
            ? save(await s.run(manual ? 'verify' : 'start'))
            : first
          restored = true
          const button = op === 'likes' ? 'incremental' : 'update'
          const second = save(await session(v, db, op, button, handler, 2500).run())
          const down =
            op === 'likes'
              ? db.call('collection', { accountId: 'a' }).tailCursor != null &&
                !db.call('checkpoint', { accountId: 'a' })?.hasMore
                ? 'recheck'
                : 'update'
              : 'sync'
          const full = save(await session(v, db, op, down, handler, 2500).run())
          row[name] = { first, retry, second, full }
          db.call('close')
        }
        records.push(row)
      }
  }
  console.log('followup', op, records.length)
}
writeFileSync(join(out, 'followup.json'), JSON.stringify(records))
