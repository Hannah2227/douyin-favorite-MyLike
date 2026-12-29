import { removeLikes } from '../helpers/storage-fixtures'
import { dropFavoriteExtensions } from '../helpers/legacy-schema'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/main/storage/database'
import { commands, type QueueState, type Work } from '../../src/shared/contracts'

const directories: string[] = [],
  stores: Store[] = []
const filter = { search: '', mediaType: 'all' as const, year: null, month: null, sort: 'published' as const }
const item = (n: number): Work => ({
  id: String(n),
  title: `作品${n}`,
  author: 'A',
  publishedAt: 1700000000 + n,
  coverUrl: null,
  mediaType: 'video',
  isLive: false
})
function setup(count = 10) {
  const folder = mkdtempSync(join(tmpdir(), 'mylike-queue-test-'))
  directories.push(folder)
  const file = join(folder, 'db.sqlite'),
    store = new Store(file)
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'A', avatarUrl: null })
  store.call('savePage', {
    accountId: 'a',
    remoteId: 'remote-a',
    items: Array.from({ length: count }, (_, i) => item(i + 1)),
    cursor: '0',
    hasMore: false
  })
  return { store, file, folder }
}
const scope = (queue: QueueState) => ({
  accountId: queue.accountId,
  queueId: queue.queueId,
  revision: queue.revision
})
const create = (store: Store) =>
  store.call('queueCreate', { accountId: 'a', source: { type: 'filter', filter }, mode: 'sequence' })
afterEach(() => {
  for (const store of stores.splice(0))
    try {
      store.call('close', undefined)
    } catch {
      /* explicitly reopened */
    }
  for (const folder of directories.splice(0)) {
    if (dirname(resolve(folder)) !== resolve(tmpdir()) || !basename(folder).startsWith('mylike-queue-test-'))
      throw new Error('Unsafe temporary cleanup')
    rmSync(folder, { recursive: true, force: true })
  }
})
describe('persistent playback queues', () => {
  it('restores the SQLite cache limit after a large shuffle commits or rolls back', () => {
    const { store } = setup(1)
    const db = store['db']
    db.exec(`PRAGMA cache_size=-1024;
      WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO works SELECT cast(i as text),'test','A',1700000000+i,NULL,'video',0 FROM n;
      INSERT INTO account_items SELECT 'a',id,1,1 FROM works WHERE id<>'1'`)
    const input = { accountId: 'a', source: { type: 'filter' as const, filter }, mode: 'shuffle' as const }
    const budget = () => db.prepare('PRAGMA cache_size').get()!.cache_size
    expect(() => store.call('queueCreate', { ...input, startWorkId: 'missing' })).toThrow(/已不在/)
    expect(budget()).toBe(-1024)
    expect(store.call('queueCreate', input).total).toBe(50000)
    expect(budget()).toBe(-1024)
  })
  it('moves replays to the front of watched without changing the current queue or duplicating items', () => {
    const { store, file } = setup(5)
    store.call('queueCreate', {
      accountId: 'a',
      mode: 'shuffle',
      source: { type: 'filter', filter },
      excludeWatched: true
    })
    const folderId = store.call('appSnapshot', undefined).watchedFolderId!
    const watched = { ...filter, source: 'local' as const, folderId, sort: 'watched' as const }
    const list = (db: Store) =>
      db.call('query', { ...watched, accountId: 'a', limit: 100, offset: 0 }).items.map((w) => w.id)
    const mark = (q: QueueState) => store.call('queueWatched', { ...scope(q), workId: q.work.id })
    const a = create(store)
    const b = store.call('queueMove', { ...scope(a), target: 1 })
    mark(b)
    const c = store.call('queueMove', { ...scope(b), target: 2 })
    mark(c)
    expect(list(store)).toEqual(['3', '4'])
    const local = store.call('queueCreate', {
      accountId: 'a',
      mode: 'sequence',
      source: { type: 'filter', filter: watched }
    })
    expect(local.work.id).toBe('3')
    const second = store.call('queueMove', { ...scope(local), target: 1 })
    expect(mark(second)).toBe(true)
    expect(mark(second)).toBe(false)
    expect(list(store)).toEqual(['4', '3'])
    expect(store.call('queueMove', { ...scope(second), target: 0 }).work.id).toBe('3')
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(list(reopened)).toEqual(['4', '3'])
  })
  it('keeps a frozen selection and lazy queue stable when replaying across watched pages', () => {
    const { store } = setup(405)
    const accountId = 'a'
    store.call('queueCreate', {
      accountId,
      mode: 'shuffle',
      source: { type: 'filter', filter },
      excludeWatched: true
    })
    const folderId = store.call('appSnapshot', undefined).watchedFolderId!
    store.call('localAdd', {
      accountId,
      workIds: Array.from({ length: 405 }, (_, i) => String(i + 1)),
      folderIds: [folderId]
    })
    const watched = { ...filter, source: 'local' as const, folderId, sort: 'watched' as const }
    const token = store.call('selectionStart', { ...watched, accountId, total: 405 })
    const queue = store.call('queueCreate', {
      accountId,
      mode: 'sequence',
      source: { type: 'filter', filter: watched }
    })
    const deep = store.call('queueMove', { ...scope(queue), target: 401 })
    expect(deep.work.id).toBe('4')
    store.call('queueWatched', { ...scope(deep), workId: deep.work.id })
    const query = { ...watched, accountId, limit: 2, offset: 0 }
    expect(store.call('query', query).items.map((w) => w.id)).toEqual(['4', '405'])
    expect(store.call('query', { ...query, selectionToken: token }).items.map((w) => w.id)).toEqual([
      '405',
      '404'
    ])
    expect(store.call('queueMove', { ...scope(deep), target: 205 }).work.id).toBe('200')
  })
  it('keeps three independent shuffles and one sequence, guards replacements and rolls back a failed shuffle', () => {
    const { store, file } = setup(456)
    const input = { accountId: 'a', source: { type: 'filter' as const, filter }, mode: 'shuffle' as const }
    const shuffle = () => store.call('queueCreate', input)
    const list = () => store.call('appSnapshot', undefined).resumePoints.likes!
    const a = shuffle()
    const order = store.call('queueItems', { ...scope(a), offset: 0, limit: 12 })
    const moved = store.call('queueMove', { ...scope(a), target: 7 })
    const position = { seconds: 22, slide: 0, musicSeconds: 0 }
    store.call('queueProgress', { ...scope(moved), position, sequence: 1 })
    const b = shuffle(),
      c = shuffle()
    const old = create(store),
      point = create(store)
    expect(list().map((p) => p.queueId)).toEqual([point.queueId, c.queueId, b.queueId, a.queueId])
    expect(() => store.call('queueResume', scope(old))).toThrow(/队列已变化/)
    expect(() => shuffle()).toThrow(/已满/)
    const replace = list()[2]!
    expect(() => store.call('queueCreate', { ...input, replace: list()[0]! })).toThrow(/队列已变化/)
    expect(() => store.call('queueCreate', { ...input, replace, startWorkId: '99999' })).toThrow(
      /不在当前筛选/
    )
    expect(list()[2]).toEqual(replace)
    store.call('queueResume', scope(b))
    expect(() => store.call('queueCreate', { ...input, replace })).toThrow(/队列已变化/)
    const d = store.call('queueCreate', { ...input, replace: list()[0]! })
    expect(list().map((p) => p.queueId)).toEqual([d.queueId, point.queueId, c.queueId, a.queueId])
    expect(list().map((p) => p.slot)).toEqual([2, null, 3, 1])
    store.call('close', undefined)
    const again = new Store(file)
    stores.push(again)
    const restored = again.call('queueResume', scope(a))
    expect(restored).toMatchObject({ position, index: 7 })
    expect(again.call('appSnapshot', undefined).resumePoints.likes!.map((p) => p.slot)).toEqual([
      1,
      2,
      null,
      3
    ])
    expect(again.call('queueItems', { ...scope(restored), offset: 0, limit: 12 })).toEqual(order)
    expect(again['db'].prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(again['db'].prepare('SELECT count(*) AS n FROM playback_details').get()?.n).toBe(3)
  })
  it('numbers legacy queues once without changing order, progress or duplicate matching', () => {
    const { store, file } = setup(7)
    const input = { accountId: 'a', source: { type: 'filter' as const, filter }, mode: 'shuffle' as const }
    const a = store.call('queueCreate', input)
    store.call('queueCreate', input)
    store.call('queueMove', { ...scope(store.call('queueResume', scope(a))), target: 2 })
    const before = store.call('appSnapshot', undefined).resumePoints.likes!
    store['db'].exec("UPDATE playback_details SET name='旧条件'")
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('appSnapshot', undefined).resumePoints.likes).toEqual(before)
    expect(before.map((q) => q.slot)).toEqual([1, 2])
  })
  it('recycles only finished or dismissed slots and compares conditions independently of shuffled order', () => {
    const { store } = setup(7)
    const source = { type: 'filter' as const, filter }
    const input = { accountId: 'a', mode: 'shuffle' as const, source }
    const list = () => store.call('appSnapshot', undefined).resumePoints.likes!
    const a = store.call('queueCreate', {
      ...input,
      monthRange: { from: 202311, to: 202311 },
      excludeWatched: true
    })
    const details = store.call('queueMonths', { ...input, excludeWatched: true })
    expect(list()[0]).toMatchObject({
      slot: 1,
      condition: JSON.stringify([details.condition, 202311, 202311])
    })
    expect(store.call('queueMonths', input).condition).not.toBe(details.condition)
    const b = store.call('queueCreate', input),
      c = store.call('queueCreate', input)
    store.call('queueDismiss', scope(a))
    const d = store.call('queueCreate', input)
    expect(list().map((p) => p.queueId)).toEqual([d.queueId, c.queueId, b.queueId])
    expect(list().map((p) => p.slot)).toEqual([1, 3, 2])
    store.call('queueEnd', {
      ...scope(d),
      advance: false,
      position: { seconds: 1, slide: 0, musicSeconds: 0 }
    })
    const e = store.call('queueCreate', input)
    expect(list().map((p) => p.queueId)).toEqual([e.queueId, c.queueId, b.queueId])
    const batch = (ids: string[]) =>
      store.call('queueMonths', { accountId: 'a', source: { type: 'ids', ids, sort: 'published' } }).condition
    expect(batch(['1', '2'])).toBe(batch(['2', '1']))
    expect(batch(['1', '2'])).not.toBe(batch(['1', '3']))
  })
  it('upgrades the single queue layout and preserves independent active and dormant queues across restarts', () => {
    const { store, file, folder } = setup(401)
    const likes = create(store)
    store.call('queueProgress', {
      ...scope(likes),
      sequence: 1,
      position: { seconds: 13, slide: 0, musicSeconds: 0 }
    })
    store.call('close', undefined)
    const legacy = new DatabaseSync(file)
    legacy.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE single_queue(id TEXT PRIMARY KEY,accountId TEXT NOT NULL UNIQUE REFERENCES accounts(id),mode TEXT NOT NULL,currentIndex INTEGER NOT NULL,total INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,seconds REAL NOT NULL DEFAULT 0,slide INTEGER NOT NULL DEFAULT 0,musicSeconds REAL NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,progressSequence INTEGER NOT NULL DEFAULT 0,updatedAt INTEGER NOT NULL,source TEXT NOT NULL DEFAULT 'likes');
      INSERT INTO single_queue SELECT * FROM playback_queues;DROP TABLE playback_queues;ALTER TABLE single_queue RENAME TO playback_queues;`)
    legacy.close()
    const db = new Store(file)
    stores.push(db)
    expect(
      readdirSync(join(folder, 'backups')).some((name) => name.startsWith('before-playback-sources'))
    ).toBe(true)
    db.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: item(2) })
    db.call('localAdd', { accountId: 'a', workIds: ['3'], folderIds: [], newFolder: 'F' })
    const bySource = (source: 'favorites' | 'local') =>
      db.call('queueCreate', {
        accountId: 'a',
        source: { type: 'filter', filter: { ...filter, source } },
        mode: 'sequence'
      })
    const favorite = bySource('favorites')
    const local = bySource('local')
    expect(() => db.call('queueMove', { ...scope(likes), target: 1 })).toThrow(/队列已变化/)
    db.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('appSnapshot', undefined).resumePoints).toMatchObject({
      likes: [{ seconds: 13, queueId: likes.queueId }],
      favorites: [{ queueId: favorite.queueId }],
      local: [{ queueId: local.queueId }]
    })
    reopened.call('queueDismiss', scope(favorite))
    expect(reopened.call('queueState', { accountId: 'a' })?.queueId).toBe(local.queueId)
    expect(reopened.call('queueResume', scope(likes)).position.seconds).toBe(13)
    expect(reopened.call('queueMove', { ...scope(likes), target: 400 }).work.id).toBe('1')
    expect(reopened.call('appSnapshot', undefined).resumePoints.favorites).toBeUndefined()
    expect(reopened['db'].prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
  it('excludes watched works at shuffle creation and leaves other saved queues intact', () => {
    const { store } = setup(5)
    const input = {
      accountId: 'a',
      mode: 'shuffle' as const,
      source: { type: 'filter' as const, filter },
      excludeWatched: true
    }
    const ids = (q: QueueState) =>
      store.call('queueItems', { ...scope(q), offset: 0, limit: 5 }).items.map((item) => item.work.id)
    const first = store.call('queueCreate', input)
    const before = ids(first)
    expect(new Set(before).size).toBe(5)
    store.call('queueWatched', { ...scope(first), workId: first.work.id })
    const second = store.call('queueCreate', input)
    expect(ids(second)).not.toContain(first.work.id)
    store.call('queueWatched', { ...scope(second), workId: second.work.id })
    const resumed = store.call('queueResume', scope(first))
    expect(ids(resumed)).toEqual(before)
    expect(ids(resumed)).toContain(second.work.id)
    const third = store.call('queueCreate', input)
    expect(ids(third).sort()).toEqual(
      before.filter((id) => id !== first.work.id && id !== second.work.id).sort()
    )
    const folderId = store.call('appSnapshot', undefined).watchedFolderId!
    const source = { type: 'filter' as const, filter: { ...filter, source: 'local' as const, folderId } }
    expect(store.call('queueMonths', { ...input, source }).total).toBe(0)
    expect(store.call('queueMonths', { ...input, source, excludeWatched: false }).total).toBe(2)
  })
  it('shares watched works, respects selection and month limits, and releases only chosen folders', () => {
    const { store, file } = setup(4)
    const accountId = 'a'
    const input = {
      accountId,
      mode: 'shuffle' as const,
      source: { type: 'filter' as const, filter },
      excludeWatched: true
    }
    expect(store.call('queueMonths', input).total).toBe(4)
    expect(store.call('localFolders', { accountId })).toEqual([])
    expect(() => store.call('queueCreate', { ...input, monthRange: { from: 200101, to: 200101 } })).toThrow(
      /没有可播放/
    )
    expect(store.call('appSnapshot', undefined).watchedTitle).toBeNull()
    const first = store.call('queueCreate', input)
    const watched = store.call('localFolders', { accountId })[0]!
    expect(watched).toMatchObject({ title: '已看', count: 0, watched: true })
    for (const action of ['delete', 'rename'] as const)
      expect(() =>
        store.call('localFolderChange', { accountId, action, folderId: watched.id, name: 'x' })
      ).toThrow(/系统文件夹/)
    expect(() => store.call('queueWatched', { ...scope(first), workId: first.next!.id })).toThrow(/播放目标/)
    const mark = { ...scope(first), workId: first.work.id }
    expect(store.call('queueWatched', mark)).toBe(true)
    expect(store.call('queueWatched', mark)).toBe(false)
    expect(store.call('queueMonths', input).total).toBe(3)
    expect(store.call('queueMonths', { ...input, excludeWatched: false }).total).toBe(4)
    const token = store.call('selectionStart', { accountId, ...filter, total: 4 })
    const selected = {
      ...input,
      source: {
        type: 'selection' as const,
        source: 'likes' as const,
        selection: { token, count: 3, excludeIds: [first.next!.id] }
      }
    }
    expect(store.call('queueMonths', selected).total).toBe(2)
    const next = store.call('queueCreate', { ...selected, monthRange: { from: 202311, to: 202311 } })
    expect(next.total).toBe(2)
    expect([next.work.id, next.next!.id]).not.toContain(first.work.id)
    expect(() => store.call('queueWatched', mark)).toThrow(/播放目标/)
    const status = { accountId, workId: first.work.id }
    expect(store.call('localStatus', status).inLibrary).toBe(false)
    store.call('localAdd', { accountId, workIds: [first.work.id], newFolder: 'other', folderIds: [] })
    expect(store.call('localStatus', status).inLibrary).toBe(true)
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'r', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'r',
      items: [first.work],
      cursor: '0',
      hasMore: false
    })
    store.call('close', undefined)
    const db = new Store(file)
    stores.push(db)
    const b = { ...input, accountId: 'b' }
    expect(db.call('queueMonths', b).total).toBe(0)
    expect(() => db.call('queueCreate', b)).toThrow(/没有可播放/)
    const remove = { accountId: 'b', workIds: [first.work.id], folderIds: [watched.id] }
    expect(() => db.call('localRemove', { ...remove, folderIds: [watched.id, '9999'] })).toThrow(/归属/)
    expect(db.call('queueMonths', b).total).toBe(0)
    expect(db.call('localRemove', remove).inLibrary).toBe(true)
    expect(db.call('queueMonths', input).total).toBe(4)
    expect(db.call('queueCreate', b).work.id).toBe(first.work.id)
    expect(db.call('appSnapshot', undefined).watchedTitle).toBe('已看')
  })
  it('keeps a same-name custom folder and tracks sequence playback after opting in', () => {
    const { store } = setup(3)
    const accountId = 'a'
    store.call('localAdd', { accountId, workIds: ['1'], folderIds: [], newFolder: '已看' })
    const input = {
      accountId,
      mode: 'shuffle' as const,
      source: { type: 'filter' as const, filter },
      excludeWatched: true
    }
    expect(store.call('queueCreate', input).total).toBe(3)
    const q = create(store)
    expect(q.trackWatched).toBe(true)
    expect(store.call('queueWatched', { ...scope(q), workId: q.work.id })).toBe(true)
    const folders = store.call('localFolders', { accountId, workId: q.work.id })
    const system = folders.find((f) => f.watched)!
    expect(system.title).not.toBe('已看')
    expect(folders.find((f) => f.title === '已看')?.included).toBe(false)
    expect(
      store.call('localRemove', { accountId, folderIds: [system.id], workIds: [q.work.id] })
    ).toMatchObject({ inLibrary: false })
    expect(store.call('queueMonths', input).total).toBe(3)
  })

  it('agrees with the list for ties, reverse scans, window crossings and the short last window', () => {
    const { store } = setup(1213)
    store['db'].exec('UPDATE works SET publishedAt=publishedAt/7')
    const query = { accountId: 'a', ...filter }
    const expected = store.call('matchingIds', query)
    const queue = create(store)
    for (const offset of [1200, 1170, 783, 599, 0]) {
      const range = { offset, limit: 60 }
      const ids = expected.slice(offset, offset + range.limit)
      expect(store.call('query', { ...query, ...range }).items.map((w) => w.id)).toEqual(ids)
      expect(store.call('queueItems', { ...scope(queue), ...range }).items.map((i) => i.work.id)).toEqual(ids)
    }
  })
  it('retains exclusions in a live selection and uses inclusive local months across years', () => {
    const { store } = setup(0)
    const dates = [
      new Date(2024, 10, 30, 23, 59, 59),
      new Date(2024, 11, 1),
      new Date(2025, 0, 31, 23, 59, 59),
      new Date(2025, 1, 1)
    ]
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: dates.map((d, i) => ({ ...item(i + 1), publishedAt: d.getTime() / 1000 }))
    })
    const token = store.call('selectionStart', { accountId: 'a', ...filter, total: 4 })
    const selected = store.call('queueCreate', {
      accountId: 'a',
      mode: 'shuffle',
      source: { type: 'selection', source: 'likes', selection: { token, excludeIds: ['1'], count: 3 } }
    })
    expect(selected.total).toBe(3)
    const queue = store.call('queueCreate', {
      accountId: 'a',
      mode: 'shuffle',
      source: { type: 'filter', filter },
      monthRange: { from: 202412, to: 202501 }
    })
    expect(
      store
        .call('queueItems', { ...scope(queue), offset: 0, limit: 10 })
        .items.map((i) => i.work.id)
        .sort()
    ).toEqual(['2', '3'])
  })
  it('allows IPC jumps and tail reads beyond the former limit', () => {
    const id = '5ac213ff-996d-41bb-9aae-b907faff8103'
    const request = { accountId: id, queueId: id }
    expect(commands.queueMove.safeParse({ ...request, target: 100199 }).success).toBe(true)
    expect(commands.queueItems.safeParse({ ...request, offset: 100150 }).success).toBe(true)
    expect(commands.queueMove.safeParse({ ...request, target: -1 }).success).toBe(false)
  })
  it('loads large queues by window, verifies stale click indices and freezes before library writes', () => {
    const { store, file } = setup(1250)
    const source = { type: 'filter' as const, filter }
    const queue = store.call('queueCreate', {
      accountId: 'a',
      mode: 'sequence',
      source,
      startWorkId: '451',
      startIndex: 799
    })
    expect(queue).toMatchObject({ total: 1250, index: 799, work: { id: '451' }, next: { id: '450' } })
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS n FROM playback_items').get()?.n).toBe(400)
      expect(
        store.call('queueItems', { ...scope(queue), offset: 1198, limit: 5 }).items.map((i) => i.work.id)
      ).toEqual(['52', '51', '50', '49', '48'])
      const moved = store.call('queueMove', { ...scope(queue), target: 1234 })
      expect(moved).toMatchObject({ index: 1234, work: { id: '16' }, next: { id: '15' } })
      const replacement = store.call('queueCreate', {
        accountId: 'a',
        mode: 'sequence',
        source,
        startWorkId: '1234',
        startIndex: 666
      })
      expect(replacement).toMatchObject({ index: 16, work: { id: '1234' }, next: { id: '1233' } })
      expect(() =>
        store.call('queueCreate', {
          accountId: 'a',
          mode: 'sequence',
          source,
          startWorkId: '99999',
          startIndex: 10
        })
      ).toThrow(/不在当前筛选/)
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-a',
        items: [item(1251)],
        cursor: '0',
        hasMore: false
      })
      removeLikes(store, ['366'])
      expect(db.prepare('SELECT count(*) AS n FROM playback_items').get()?.n).toBe(1250)
      expect(store.call('queueMove', { ...scope(replacement), target: 884 }).work.id).toBe('366')
    } finally {
      db.close()
    }
  })
  it('keeps sparse queues across shutdown, skips unrelated writes and protects shared order', () => {
    const { store, file } = setup(1250)
    const queue = store.call('queueCreate', {
      accountId: 'a',
      mode: 'sequence',
      source: { type: 'filter', filter: { ...filter, mediaType: 'video' } }
    })
    const size = () => {
      const raw = new DatabaseSync(file, { readOnly: true })
      try {
        return raw.prepare('SELECT count(*) AS n FROM playback_items WHERE queueId=?').get(queue.queueId)?.n
      } finally {
        raw.close()
      }
    }
    store.call('localAdd', { accountId: 'a', workIds: ['1'], folderIds: [], newFolder: 'local' })
    store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: item(1) })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [{ ...item(1251), mediaType: 'gallery' }],
      cursor: '0',
      hasMore: false
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    const page = { accountId: 'b', remoteId: 'remote-b', cursor: '0', hasMore: false }
    store.call('savePage', {
      ...page,
      items: [item(1252), { ...item(2), coverUrl: 'https://example.org/new' }]
    })
    store.call('close', undefined)
    expect(size()).toBe(200)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('queueMove', { ...scope(queue), target: 799 }).work.id).toBe('451')
    expect(size()).toBe(600)
    reopened.call('savePage', { ...page, items: [{ ...item(2), publishedAt: item(1500).publishedAt }] })
    expect(size()).toBe(1250)
    expect(reopened.call('queueMove', { ...scope(queue), target: 1248 }).work.id).toBe('2')
  })
  it('keeps a fixed ordered scope as collection and local deletion change the library', () => {
    const { store } = setup(),
      queue = create(store)
    expect(queue).toMatchObject({ total: 10, index: 0, work: { id: '10' }, next: { id: '9' } })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item(11)],
      cursor: '0',
      hasMore: false
    })
    removeLikes(store, ['9'])
    expect(
      store
        .call('queueItems', { accountId: 'a', queueId: queue.queueId, offset: 0, limit: 50 })
        .items.map((row) => row.work.id)
    ).toEqual(['10', '9', '8', '7', '6', '5', '4', '3', '2', '1'])
    expect(store.call('queueMove', { accountId: 'a', queueId: queue.queueId, target: 'next' }).work.id).toBe(
      '9'
    )
    expect(store.call('query', { ...filter, accountId: 'a', offset: 0, limit: 60 }).total).toBe(10)
  })
  it('shuffles the full scope without duplicates and keeps the clicked item first', () => {
    const { store } = setup(100)
    const queue = store.call('queueCreate', {
      accountId: 'a',
      source: { type: 'filter', filter },
      mode: 'shuffle',
      startWorkId: '42'
    })
    const ids = store
      .call('queueItems', { accountId: 'a', queueId: queue.queueId, offset: 0, limit: 100 })
      .items.map((row) => row.work.id)
    expect(queue.work.id).toBe('42')
    expect(ids[0]).toBe('42')
    expect(new Set(ids)).toEqual(new Set(Array.from({ length: 100 }, (_, i) => String(i + 1))))
    expect(queue.total).toBe(100)
  })
  it('orders selected IDs and refuses a foreign or empty scope without replacing the old queue', () => {
    const { store } = setup(),
      previous = create(store)
    store.call('createAccount', { id: 'b', name: 'B' })
    expect(() =>
      store.call('queueCreate', {
        accountId: 'b',
        source: { type: 'ids', ids: ['1'], sort: 'published' },
        mode: 'sequence'
      })
    ).toThrow(/不在当前账号/)
    expect(() =>
      store.call('queueCreate', {
        accountId: 'a',
        source: { type: 'filter', filter: { ...filter, search: 'no such work' } },
        mode: 'sequence'
      })
    ).toThrow(/没有可播放/)
    expect(store.call('queueState', { accountId: 'a' })?.queueId).toBe(previous.queueId)
    const selected = store.call('queueCreate', {
      accountId: 'a',
      source: { type: 'ids', ids: ['2', '8', '2', '4'], sort: 'published' },
      mode: 'sequence'
    })
    expect(selected).toMatchObject({ total: 3, work: { id: '8' } })
    expect(() =>
      store.call('queueProgress', {
        ...scope(previous),
        sequence: 1,
        position: { seconds: 88, slide: 0, musicSeconds: 0 }
      })
    ).toThrow(/队列已变化/)
    expect(store.call('queueState', { accountId: 'b' })).toBeNull()
  })
  it('counts scoped publication months and shuffles an inclusive range without duplicating works', () => {
    const { store } = setup(1)
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [
        { ...item(2), publishedAt: +new Date(2024, 0, 1) / 1000 },
        { ...item(3), publishedAt: +new Date(2024, 3, 1) / 1000 },
        { ...item(4), publishedAt: +new Date(2025, 0, 1) / 1000 },
        { ...item(5), publishedAt: 0 }
      ],
      cursor: '0',
      hasMore: false
    })
    const source = { type: 'ids' as const, ids: ['2', '3', '4', '5', '2'], sort: 'published' as const }
    const details = store.call('queueMonths', { accountId: 'a', source })
    expect(details.total).toBe(4)
    expect(details.months).toEqual(
      expect.arrayContaining([
        { key: 202401, count: 1 },
        { key: 202404, count: 1 },
        { key: 202501, count: 1 }
      ])
    )
    expect(details.months).toHaveLength(3)
    const queue = store.call('queueCreate', {
      accountId: 'a',
      source,
      mode: 'shuffle',
      monthRange: { from: 202404, to: 202501 }
    })
    expect(queue).toMatchObject({ total: 2, mode: 'shuffle' })
    const items = store.call('queueItems', { accountId: 'a', queueId: queue.queueId, offset: 0, limit: 10 })
    expect(items.items.map((entry) => entry.work.id).sort()).toEqual(['3', '4'])
    const single = store.call('queueCreate', {
      accountId: 'a',
      source,
      mode: 'shuffle',
      monthRange: { from: 202404, to: 202404 }
    })
    expect(single).toMatchObject({ total: 1, work: { id: '3' } })
    const all = store.call('queueCreate', { accountId: 'a', source, mode: 'shuffle' })
    expect(all.total).toBe(4)
  })
  it('rejects old positions after a move and does not regress on an out-of-order progress update', () => {
    const { store } = setup(),
      queue = create(store)
    store.call('queueProgress', {
      ...scope(queue),
      sequence: 2,
      position: { seconds: 12.5, slide: 0, musicSeconds: 0 }
    })
    const ignored = store.call('queueProgress', {
      ...scope(queue),
      sequence: 1,
      position: { seconds: 2, slide: 0, musicSeconds: 0 }
    })
    expect(ignored.position.seconds).toBe(12.5)
    const next = store.call('queueMove', { accountId: 'a', queueId: queue.queueId, target: 'next' })
    expect(next).toMatchObject({ index: 1, revision: 1, position: { seconds: 0 } })
    expect(() =>
      store.call('queueProgress', {
        ...scope(queue),
        sequence: 3,
        position: { seconds: 99, slide: 0, musicSeconds: 0 }
      })
    ).toThrow(/队列已变化/)
    expect(() =>
      store.call('queueEnd', {
        ...scope(queue),
        position: { seconds: 100, slide: 0, musicSeconds: 0 },
        advance: true
      })
    ).toThrow(/队列已变化/)
  })
  it('advances once on natural completion and marks the last item finished so it is not resumable', () => {
    const { store } = setup(2),
      queue = create(store),
      position = { seconds: 11, slide: 0, musicSeconds: 0 }
    const next = store.call('queueEnd', { ...scope(queue), position, advance: true })
    expect(next).toMatchObject({ index: 1, completed: false, work: { id: '1' } })
    expect(() => store.call('queueEnd', { ...scope(queue), position, advance: true })).toThrow(/队列已变化/)
    const end = store.call('queueEnd', { ...scope(next), position, advance: true })
    expect(end.completed).toBe(true)
    expect(() => store.call('queueResume', { accountId: 'a', queueId: end.queueId })).toThrow(/播放完毕/)
    expect(store.call('queueReplay', scope(end))).toMatchObject({
      completed: false,
      index: 1,
      position: { seconds: 0 }
    })
  })
  it('persists queue, gallery position and global preferences across reopening; resuming invalidates old events', () => {
    const { store, file } = setup(),
      queue = create(store)
    store.call('queueProgress', {
      ...scope(queue),
      sequence: 1,
      position: { seconds: 3, slide: 2, musicSeconds: 8 }
    })
    const prefs = store.call('playbackPreferences', {})
    store.call('playbackPreferences', {
      preferences: { ...prefs, volume: 0.3, speed: 1.5, continuous: false }
    })
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('queueState', { accountId: 'a' })).toMatchObject({
      queueId: queue.queueId,
      position: { seconds: 3, slide: 2, musicSeconds: 8 }
    })
    expect(reopened.call('playbackPreferences', {})).toMatchObject({
      volume: 0.3,
      speed: 1.5,
      continuous: false
    })
    expect(reopened.call('queueResume', { accountId: 'a', queueId: queue.queueId }).revision).toBe(
      queue.revision + 1
    )
    expect(() =>
      reopened.call('queueProgress', {
        ...scope(queue),
        sequence: 99,
        position: { seconds: 100, slide: 0, musicSeconds: 0 }
      })
    ).toThrow(/队列已变化/)
  })
  it('backs up a real v3 schema before adding queues without losing library records', () => {
    const { store, file, folder } = setup()
    store.call('close', undefined)
    const old = new DatabaseSync(file)
    dropFavoriteExtensions(old)
    old.exec(
      'DROP TABLE saved_cursors; DROP TABLE saved_jobs; DROP TABLE saved_tasks; DROP TABLE saved_members; DROP TABLE saved_folders; DROP TABLE saved_items; DROP TABLE unlike_items; DROP TABLE unlike_tasks; DROP TABLE playback_items; DROP TABLE playback_queues; ALTER TABLE accounts DROP COLUMN lastVerifiedAt; ALTER TABLE account_items DROP COLUMN platformSeen; PRAGMA user_version=3;'
    )
    old.close()
    const upgraded = new Store(file)
    stores.push(upgraded)
    expect(upgraded.call('query', { ...filter, accountId: 'a', offset: 0, limit: 60 }).total).toBe(10)
    expect(upgraded.call('queueState', { accountId: 'a' })).toBeNull()
    const backups = readdirSync(join(folder, 'backups'))
    expect(backups).toHaveLength(1)
    const backup = new DatabaseSync(join(folder, 'backups', backups[0]!))
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
    backup.close()
  })
})
