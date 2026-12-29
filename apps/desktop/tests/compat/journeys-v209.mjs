// Differential tests with a known remote library, durable upgrades and deliberate interruptions.
import { old, current, out } from './v209-runtime.mjs'
import { simulate, session, items, folders, reply, modes } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const accountId = 'a'
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i)
const results = []
const run = async (group, name, spec, truth) => {
  const row = { group, name, op: spec.op, mode: spec.mode }
  for (const [key, v] of [
    ['old', old],
    ['current', current]
  ]) {
    const { auto: a, retry: b, trace } = await simulate(v, spec)
    assert.notEqual(a.status, 'guard')
    assert.notEqual(b.status, 'guard')
    const missing = (r) => {
      const actual = new Set(
        truth.directory ? Object.keys(r.members) : truth.folder ? r.members[truth.folder] : r.ids
      )
      return truth.ids.map(String).filter((id) => !actual.has(id))
    }
    row[key] = {
      status: a.status,
      code: a.error,
      calls: a.requests,
      count: a.ids.length,
      folder: a.members[80]?.length,
      missing: missing(a),
      after: b.status,
      afterMissing: missing(b),
      cursor: a.cursor,
      issued: [...new Set(trace.map((t) => t.count))]
    }
  }
  results.push(row)
  return row
}
// Backend model uses the requested count. Offsets here belong solely to the synthetic backend.
const stream =
  (rows, forcedSize) =>
  ({ count, cursor }) => {
    const i = cursor === '0' ? 0 : 1000000 - Number(cursor)
    const batch = rows.slice(i, i + (forcedSize ?? count))
    const after = i + batch.length
    return items(batch.filter(Boolean), after < rows.length ? String(1000000 - after) : null)
  }
const seedLikes = (ids) => async (v, db) => {
  const r = await session(v, db, 'likes', 'full', stream(ids), 1000).run()
  assert.equal(r.status, 'completed')
}
for (const n of [0, 1, 17, 18, 19, 20, 21, 35, 36, 37, 39, 40, 41, 100, 6687]) {
  const ids = range(n)
  for (const size of [undefined, 18, 20]) {
    const row = await run(
      'count',
      n + '-' + (size ?? 'requested'),
      { op: 'likes', mode: 'update', handler: stream(ids, size), cap: 900 },
      { ids }
    )
    assert.equal(row.old.count, n)
    assert.equal(row.current.count, n)
  }
}
for (const offset of [0, 1, 17, 18, 19, 20, 21, 36])
  for (const size of [
    1, 17, 18, 19, 20, 35, 36, 37, 89, 90, 91, 99, 100, 101, 107, 108, 109, 117, 119, 120, 121, 140
  ]) {
    const ids = range(offset + 4)
    const data = [...ids.slice(0, offset), ...Array(size).fill(null), ...ids.slice(offset)]
    await run(
      'invalid-slots',
      offset + '+' + size,
      { op: 'likes', mode: 'update', handler: stream(data) },
      { ids }
    )
  }
for (const first of [0, 1, 5, 18, 19, 20, 21, 22, 35, 36, 37, 39, 40, 41, 57, 60, 61])
  for (const hole of [0, 19, 21, 37, 39, 41, 53, 55, 59, 61, 78, 82]) {
    const ids = range(90),
      seen = ids.filter((i) => i > first && i !== hole)
    await run(
      'like-head',
      first + '-new-gap-' + hole,
      { op: 'likes', mode: 'incremental', seed: seedLikes(seen), handler: stream(ids) },
      { ids }
    )
  }
for (const gap of [
  [1, 19, 41],
  [1, 19, 40],
  [1, 37],
  [1, 38],
  [1, 39],
  [1, 40],
  [1, 41],
  [19, 39],
  [20, 40],
  [18, 36, 54, 72]
]) {
  const ids = range(90)
  await run(
    'like-head',
    gap.join(','),
    {
      op: 'likes',
      mode: 'incremental',
      seed: seedLikes(ids.filter((i) => !gap.includes(i))),
      handler: stream(ids)
    },
    { ids }
  )
}
console.log('count and gaps', results.length)
const whole = range(100)
const folderStream =
  (members, all = whole) =>
  (e) =>
    e.operation === 'favorites'
      ? stream(all)(e)
      : e.operation === 'folders'
        ? folders([80], null, members.length)
        : stream(members)(e)
const seedFolder =
  (members, all = whole) =>
  async (v, db) => {
    const r = await session(v, db, 'folderItems', 'sync', folderStream(members, all)).run()
    assert.equal(r.status, 'completed')
  }
for (const mode of ['sync', 'update'])
  for (const kind of ['member', 'newWork', 'sameTotal'])
    for (const at of [1, 19, 20, 21, 22, 39, 40, 41, 42, 59, 60, 61, 79, 80, 81, 100]) {
      const seed = whole.filter((x) => x !== at)
      if (kind === 'sameTotal') seed.push(111)
      const row = await run(
        'folder-gap',
        kind + '-' + at,
        {
          op: 'folderItems',
          mode,
          seed: seedFolder(seed, kind === 'newWork' ? seed : whole),
          handler: folderStream(whole)
        },
        { ids: whole, folder: 80 }
      )
      assert.equal(row.old.missing.length, 0)
      if (mode === 'sync' || at <= 40) assert.equal(row.current.missing.length, 0)
    }
for (const mode of ['sync', 'update'])
  for (const gaps of [
    [21, 61],
    [21, 81],
    [1, 41],
    [1, 61],
    [1, 21, 41, 61, 81],
    [40, 80],
    [1, 80],
    [41, 61, 81]
  ]) {
    await run(
      'folder-gaps',
      gaps.join(','),
      {
        op: 'folderItems',
        mode,
        seed: seedFolder(whole.filter((i) => !gaps.includes(i))),
        handler: folderStream(whole)
      },
      { ids: whole, folder: 80 }
    )
  }
for (const mode of ['sync', 'update'])
  for (const failed of [[80], [80, 81], [80, 81, 82], [80, 82, 84], [80, 81, 83, 84]])
    for (const error of ['empty', 'null', 'invalid', 'auth', 'captcha', '429', 'timeout', 'repeat']) {
      const spec = {
        op: 'folderItems',
        mode,
        handler: (e) => {
          if (e.operation === 'favorites') return items([99])
          if (e.operation === 'folders') return folders(range(6, 80))
          if (!failed.includes(Number(e.folder))) return items([e.folder])
          if (error === 'empty' || error === 'null')
            return items(error === 'null' ? null : [], String(Number(e.cursor) + 20))
          if (error === 'invalid') return { status_code: 0, has_more: 1, cursor: '10', aweme_list: {} }
          if (error === 'repeat') return items([1001], String(Number(e.cursor) + 20))
          return {
            error: {
              auth: 'AUTH_REQUIRED',
              captcha: 'VERIFICATION_REQUIRED',
              429: 'RATE_LIMITED',
              timeout: 'TIMEOUT'
            }[error]
          }
        }
      }
      const row = await run('folder-isolation', error + '-' + failed.join(','), spec, {
        ids: range(6, 80).filter((n) => !failed.includes(n))
      })
      if (
        ['429', 'auth', 'captcha', 'timeout'].includes(error) ||
        (failed.includes(81) && failed.includes(82))
      )
        assert.equal(row.current.status, 'paused')
    }
for (const [op, variants] of Object.entries(modes))
  for (const mode of variants) {
    for (const kind of ['null', 'empty', 'unstable', 'error', 'terminal']) {
      for (const duration of [1000, 2999, 3000, 3001, 4000, 5000, 5999, 6000, 6001, 9000, 12000, 13000]) {
        let firstRequest
        const handler = (e) => {
          if (e.operation !== op) return e.operation === 'folders' ? folders([80]) : items([99])
          if (e.cursor !== '0') return reply(op, [14])
          if (e.hit === 1) firstRequest = e.ms
          if (e.ms - firstRequest >= duration) return reply(op, [11], '800')
          if (kind === 'unstable') return reply(op, [], String(820 - e.hit))
          if (kind === 'error') return { http: 503 }
          if (kind === 'terminal') return reply(op, [])
          return reply(op, kind === 'null' ? null : [], '800')
        }
        const truth =
          op === 'folders'
            ? { directory: true, ids: [11, 14] }
            : op === 'folderItems'
              ? { folder: 80, ids: [11, 14] }
              : { ids: [11, 14] }
        await run('latency', kind + '-' + duration, { op, mode, handler }, truth)
      }
    }
  }
writeFileSync(join(out, 'journeys.json'), JSON.stringify(results))
console.log('journeys', results.length)
