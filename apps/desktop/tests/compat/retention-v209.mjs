// Keep the synthetic upstream unchanged. Inject a false end only on the second pass.
// Compare the library, directory and folder membership after collection and after retry.
import { old, current, out } from './v209-runtime.mjs'
import { session, simulate, items, folders, reply } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const results = []
const directory = [80, 81, 82]
const ids = Array.from({ length: 60 }, (_, i) => i + 1)
const byFolder = (folder) => ids.slice((Number(folder) - 80) * 20, (Number(folder) - 79) * 20)
const healthy = (e) =>
  e.operation === 'favorites'
    ? items(
        ids.slice(Number(e.cursor), Number(e.cursor) + 20),
        Number(e.cursor) < 40 ? String(Number(e.cursor) + 20) : null
      )
    : e.operation === 'folders'
      ? folders(directory, null, 20)
      : items(byFolder(e.folder))
const seed = async (v, db) => {
  const s = await session(v, db, 'favorites', 'sync', healthy).run()
  assert.equal(s.status, 'completed')
  assert.equal(s.ids.length, 60)
  assert.equal(Object.keys(s.members).length, 3)
  for (const key of directory) assert.equal(s.members[key].length, 20)
}
for (const op of ['folders', 'folderItems'])
  for (const mode of ['sync', 'update'])
    for (const mid of [false, true]) {
      for (const type of ['null', 'empty', 'missing', 'short', 'emptyMore', 'nullMore', 'bad', 'withheld'])
        for (const times of [1, 2]) {
          const row = {
            group: 'retention',
            op,
            mode,
            name: (mid ? 'mid' : 'head') + '-' + type + '-' + times
          }
          const target = op === 'folders' ? directory : byFolder(80)
          const pivot = op === 'folders' ? 1 : 10
          const handler = (e) => {
            if (e.operation !== op || (op === 'folderItems' && e.folder !== '80')) return healthy(e)
            if (mid && e.cursor === '0') return reply(op, target.slice(0, pivot), '777')
            const page = target.slice(mid ? pivot : 0)
            if (e.hit > times || e.cursor === '888') return reply(op, page)
            if (type === 'bad') return reply(op, [{}])
            if (type === 'withheld') return { status_code: 0 }
            const faulty =
              type === 'missing'
                ? undefined
                : type === 'short'
                  ? page.slice(0, 1)
                  : type.startsWith('null')
                    ? null
                    : []
            return reply(op, faulty, type.endsWith('More') ? '888' : null)
          }
          for (const [name, v] of [
            ['old', old],
            ['current', current]
          ]) {
            const { auto, retry } = await simulate(v, { op, mode, handler, seed })
            const keys = (s) =>
              Object.entries(s.members).flatMap(([id, members]) => members.map((x) => id + '/' + x))
            const missing = (s) => {
              assert.notEqual(s.status, 'guard')
              assert.equal(s.ids.length, 60)
              const kept = new Set(keys(s))
              return directory
                .flatMap((k) => byFolder(k).map((id) => k + '/' + id))
                .filter((id) => !kept.has(id))
            }
            row[name] = {
              status: auto.status,
              code: auto.error,
              count: auto.ids.length,
              folders: Object.keys(auto.members).length,
              missing: missing(auto),
              after: retry.status,
              afterMissing: missing(retry)
            }
            if (mode === 'update') assert.equal(row[name].missing.length, 0)
          }
          results.push(row)
        }
    }
writeFileSync(join(out, 'retention.json'), JSON.stringify(results))
console.log(
  results.length,
  'cases',
  results.filter((r) => r.current.missing.length).map((r) => [r.op, r.name, r.current.missing.length])
)
