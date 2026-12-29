// The upstream recovers only after multiple identical responses.
import { old, current, out } from './v209-runtime.mjs'
import { simulate, items, folders, reply, modes } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const rows = []
for (const [op, variants] of Object.entries(modes))
  for (const mode of variants)
    for (const shape of ['null', 'empty', 'falseEnd'])
      for (const reads of [1, 2, 3, 4, 5, 6]) {
        const row = { group: 'late', op, mode, name: shape + '-' + reads }
        const handler = (e) => {
          if (e.operation !== op) return e.operation === 'folders' ? folders([80]) : items([e.folder ?? 99])
          if (e.cursor === '0') return reply(op, [10], '900')
          if (e.cursor === '900') {
            if (e.hit <= reads)
              return reply(op, shape === 'null' ? null : [], shape === 'falseEnd' ? null : '800')
            return reply(op, [11], '800')
          }
          return reply(op, [12])
        }
        for (const [key, v] of [
          ['old', old],
          ['current', current]
        ]) {
          const { auto, retry, trace } = await simulate(v, { op, mode, handler })
          const missing = (r) => {
            assert.notEqual(r.status, 'guard')
            const known =
              op === 'folders' ? Object.keys(r.members) : op === 'folderItems' ? r.members[80] : r.ids
            return ['10', '11', '12'].filter((id) => !known.includes(id))
          }
          row[key] = {
            status: auto.status,
            code: auto.error,
            count: auto.ids.length,
            missing: missing(auto),
            after: retry.status,
            afterMissing: missing(retry),
            reads: trace.filter((t) => t.operation === op && t.cursor === '900').map((t) => t.ms - 86400000)
          }
          if (key === 'current' && shape === 'null' && reads <= 2) assert.deepEqual(row[key].afterMissing, [])
        }
        rows.push(row)
      }
writeFileSync(join(out, 'late.json'), JSON.stringify(rows))
console.log('late', rows.length)
