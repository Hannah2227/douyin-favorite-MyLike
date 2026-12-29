import { old, dbFor } from './v209-runtime.mjs'
import assert from 'node:assert/strict'
const accountId = 'a'
const query = {
  accountId,
  search: '',
  mediaType: 'all',
  year: null,
  month: null,
  sort: 'published',
  offset: 0,
  limit: 60
}

export const items = (ids, next = null, extra = {}) => ({
  status_code: 0,
  has_more: next == null ? 0 : 1,
  cursor: next ?? '0',
  max_cursor: next ?? '0',
  aweme_list: ids?.map((id) => (typeof id === 'object' ? id : { aweme_id: String(id) })) ?? ids,
  ...extra
})
export const folders = (ids, next = null, count = 1) => ({
  ...items(undefined, next),
  collects_list:
    ids?.map((id) =>
      typeof id === 'object' ? id : { collects_id: String(id), collects_name: '夹' + id, aweme_count: count }
    ) ?? ids
})
export const reply = (op, ids, next) => (op === 'folders' ? folders(ids, next) : items(ids, next))
export function library(db, likes) {
  const list = (folderId) => {
    if (db.db.prepare('SELECT COUNT(*) AS n FROM works').get().n > 10000 && !folderId) {
      const sql = likes
        ? 'SELECT workId FROM account_items WHERE accountId=?'
        : 'SELECT workId FROM saved_items WHERE accountId=?'
      return db.db
        .prepare(sql)
        .all(accountId)
        .map((r) => r.workId)
        .sort()
    }
    const ids = []
    for (;;) {
      const page = db.call('query', {
        ...query,
        source: likes ? 'likes' : 'favorites',
        folderId,
        offset: ids.length
      })
      ids.push(...page.items.map((i) => i.id))
      if (ids.length >= page.total) break
      assert(page.items.length)
    }
    assert.equal(new Set(ids).size, ids.length)
    return ids.sort()
  }
  const members = {}
  if (!likes)
    for (const f of db.call('favoriteFolders', { accountId })) {
      members[f.id] = list(f.id)
      assert.equal(f.localCount, members[f.id].length)
    }
  return { ids: list(), members }
}
export const modes = {
  likes: ['update', 'incremental', 'full'],
  favorites: ['sync', 'update'],
  folders: ['sync', 'update'],
  folderItems: ['sync', 'update']
}
export function session(v, db, op, mode, handler, cap = 120) {
  const likes = op === 'likes'
  const Service = likes ? v.CollectionService : v.FavoritesService
  const task = () =>
    likes ? db.call('collection', { accountId }) : db.call('favoritesTask', { accountId, mode })
  const account = db.call('accounts')[0]
  const trace = [],
    visits = new Map()
  let clock = 0,
    overflow = false,
    unexpected = null
  const gate = new v.RecoveryGate(() => clock)
  const engine = {
    cancel() {},
    release() {},
    snapshot: () => ({ status: 'hidden' }),
    assertAvailable: (id, operation) => gate.assertReady(id, operation),
    async request(id, operation, params, options = {}) {
      try {
        assert.equal(id, accountId)
        assert(['likes', 'favorites', 'folders', 'folderItems'].includes(operation))
        const cursor = params.max_cursor ?? params.cursor
        const key = [operation, params.collects_id, cursor].join('/')
        const hit = (visits.get(key) ?? 0) + 1
        visits.set(key, hit)
        const entry = {
          operation,
          cursor,
          folder: params.collects_id,
          hit,
          count: Number(params.count),
          ms: clock
        }
        trace.push(entry)
        if (trace.length > cap) {
          overflow = true
          throw new v.AppError('CANCELLED', 'test guard')
        }
        gate.assertReady(id, operation)
        const fixture = await handler(entry)
        assert(fixture, 'missing fixture ' + key)
        if (fixture.error) throw new v.AppError(fixture.error, 'injected')
        const data = v.parseResponse(fixture.body ?? JSON.stringify(fixture), fixture.http ?? 200, {
          operation
        })
        const parser =
          operation === 'likes'
            ? v.parseLikedPage
            : operation === 'folders'
              ? v.parseFavoriteFolders
              : v.parseFavoritesPage
        parser(data, { allowEmpty: true, allowNullPage: options.allowNullFavoritePage })
        gate.success(id, operation)
        return data
      } catch (e) {
        if (!(e instanceof v.AppError)) {
          unexpected = e
          throw e
        }
        gate.failure(id, operation, e.code)
        throw e
      }
    }
  }
  const service = new Service(
    { call: async (...args) => db.call(...args) },
    engine,
    async (_id, fn) => fn(() => {}),
    async () => account,
    () => {}
  )
  // Keep real retry policies and page budgets. Elapse delays on the test clock.
  service.wait = async (ms) => {
    clock += ms
  }
  const result = () => {
    const t = task()
    assert(t && t.status !== 'running')
    return {
      status: overflow ? 'guard' : t.status,
      error: t.errorCode,
      stage: t.stage ?? t.phase,
      folder: t.folderId,
      cursor: t.cursor,
      pages: t.pages,
      added: t.added,
      issues: t.issues?.map((i) => i.folderId),
      checkpoint: likes ? db.call('checkpoint', { accountId }) : undefined,
      requests: trace.length,
      ...library(db, likes)
    }
  }
  async function run(action = 'start') {
    clock += 86400000
    try {
      if (action === 'verify')
        await service.verifyCheckpoint(
          task(),
          async () => account,
          () => {}
        )
      else if (action === 'resume') await service.control(accountId, task().id, 'resume', mode)
      else await service.start(accountId, mode)
    } catch (e) {
      if (action !== 'verify' || !(e instanceof v.AppError)) throw e
    }
    await service.loop
    if (unexpected) throw unexpected
    return result()
  }
  return { run, task, trace, service, result }
}
export async function simulate(v, spec) {
  const { op, mode, handler, seed, cap } = spec
  const db = dbFor(v)
  try {
    if (seed) await seed(v, db)
    const s = session(v, db, op, mode, handler, cap)
    const auto = await s.run()
    let retry = auto,
      action = null
    if (['paused', 'partial'].includes(auto.status)) {
      action = v === old && op !== 'likes' && v.blockedFavoriteTask(s.task()) ? 'verify' : 'start'
      retry = await s.run(action)
    }
    return { auto, retry, action, trace: s.trace }
  } finally {
    db.call('close')
  }
}
