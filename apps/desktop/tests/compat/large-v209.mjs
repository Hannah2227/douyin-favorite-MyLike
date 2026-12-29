import { old, current, out, dbFor } from './v209-runtime.mjs'
import { session, items, folders } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const rows = []
for (const [op, total, step] of [
  ['likes', 150000, 3],
  ['likes', 150000, 1],
  ['favorites', 100020, 1]
]) {
  const row = { op, total, step }
  for (const [name, v] of [
    ['old', old],
    ['current', current]
  ]) {
    const db = dbFor(v)
    const s = session(
      v,
      db,
      op,
      op === 'likes' ? 'update' : 'sync',
      (e) => {
        if (e.operation === 'folders') return folders([])
        const start = e.cursor === '0' ? 0 : 1000000 - Number(e.cursor)
        const stop = Math.min(total, start + e.count)
        const ids = [],
          invalid = []
        for (let i = start; i < stop; i++) (i % step === 0 ? ids : invalid).push(String(i + 1))
        return items(ids, stop < total ? String(1000000 - stop) : null, { invalid_item_id_list: invalid })
      },
      20000
    )
    const r = await s.run()
    assert.equal(r.status, 'completed')
    assert.equal(r.ids.length, total / step)
    const set = new Set(r.ids)
    for (let i = 0; i < total; i += step) assert(set.has(String(i + 1)))
    row[name] = { status: r.status, count: r.ids.length, pages: r.pages, requests: r.requests }
    console.log(op, total, step, name, row[name])
    db.call('close')
  }
  rows.push(row)
  writeFileSync(join(out, 'large.json'), JSON.stringify(rows))
}
