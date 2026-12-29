import { historicalBackup } from '../helpers/storage-fixtures'
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/main/storage/database'
import { FavoritesService } from '../../src/main/favorites'
import { RecoveryGate } from '../../src/main/recovery'
import { parseFavoriteFolders, parseFavoritesPage } from '../../src/main/douyin/parse'
import { responseSummary } from '../../src/main/douyin/response-summary'
import { AppError } from '../../src/main/errors'
import type { Database } from '../../src/main/storage/client'
import type { FavoritesTask, Work } from '../../src/shared/contracts'
import type { FavoritesPage } from '../../src/main/storage/favorites'
import { dropFavoriteExtensions } from '../helpers/legacy-schema'

const roots: string[] = [],
  stores: Store[] = [],
  services: FavoritesService[] = []
const work = (id: string): Work => ({
  id,
  title: `作品 ${id}`,
  author: '作者',
  publishedAt: 1,
  coverUrl: null,
  mediaType: 'video',
  isLive: false
})
const query = {
  accountId: 'a',
  source: 'favorites' as const,
  search: '',
  mediaType: 'all' as const,
  year: null,
  month: null,
  sort: 'published' as const,
  offset: 0,
  limit: 60
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mylike-favorite-recovery-'))
  roots.push(root)
  const file = join(root, 'db.sqlite'),
    store = new Store(file)
  stores.push(store)
  for (const id of ['a', 'b']) {
    store.call('createAccount', { id, name: id })
    store.call('bindAccount', { accountId: id, remoteId: `remote-${id}`, nickname: id, avatarUrl: null })
  }
  return { store, file, root }
}
function save(store: Store, task: FavoritesTask, page: Partial<FavoritesPage> = {}) {
  return store.call('favoritesSave', {
    accountId: task.accountId,
    taskId: task.id,
    remoteId: `remote-${task.accountId}`,
    mode: task.mode,
    stage: task.stage,
    folderId: task.folderId,
    requestCursor: task.cursor,
    cursor: '0',
    hasMore: false,
    items: [],
    ...page
  })
}
function folders(store: Store, id = 'sync', count = 2) {
  let task = store.call('favoritesStart', { accountId: 'a', id })
  task = save(store, task)
  return save(store, task, {
    folders: Array.from({ length: count }, (_, i) => ({
      id: String(i + 8),
      title: `夹 ${i + 8}`,
      remoteCount: 1
    }))
  })
}
function service(
  store: Store,
  request: (...args: any[]) => Promise<any>,
  timing: { retry?: number } = {},
  changed: (committed?: boolean) => void = () => {}
) {
  const instance = new FavoritesService(
    { call: async (method: any, input: any) => store.call(method, input) } as Pick<Database, 'call'>,
    { request, cancel: () => {}, release: () => {}, snapshot: () => ({ status: 'hidden' }) } as any,
    async (_id, action) => action(() => {}),
    async (id) => store.call('accounts', undefined).find((a) => a.id === id)!,
    changed,
    { interval: 0, retry: 0, pagesPerSegment: 100, segmentMs: 100000, cooldown: 0, ...timing }
  )
  services.push(instance)
  return instance
}
async function settled(instance: FavoritesService) {
  for (let i = 0; i < 500 && instance.running; i++) await new Promise((r) => setTimeout(r, 2))
  expect(instance.running).toBe(false)
}
afterEach(async () => {
  for (const instance of services.splice(0)) await instance.pause()
  for (const store of stores.splice(0))
    try {
      store.call('close', undefined)
    } catch {}
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('mylike-favorite-recovery-')
    )
      throw Error('Unsafe cleanup')
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

it('isolates malformed works without accepting a malformed list or weakening likes', () => {
  const page = parseFavoritesPage({
    status_code: 0,
    has_more: 1,
    cursor: '9',
    aweme_list: [{ aweme_id: '1' }, null, { aweme_id: 'broken' }, { aweme_id: '2' }]
  })
  expect(page.items.map((w) => w.id)).toEqual(['1', '2'])
  expect(page).toMatchObject({
    received: 4,
    skipped: [{ position: 2 }, { position: 3 }],
    cursor: '9',
    hasMore: true
  })
  expect(() => parseFavoritesPage({ status_code: 0, has_more: 1, cursor: '9' })).toThrow(/缺少有效/)
  expect(() => parseFavoritesPage({ status_code: 0, has_more: 0, aweme_list: {} })).toThrow(/缺少有效/)
  expect(() =>
    parseFavoritesPage({ has_more: 1, cursor: '0', aweme_list: [] }, { allowEmpty: true })
  ).toThrow(/游标/)
})
it('resumes a top update at its saved folder cursor without changing the full-sync checkpoint', () => {
  const { store, file } = setup()
  let full = folders(store)
  full = save(store, full, { items: [work('1')], hasMore: true, cursor: '9' })
  full = store.call('favoritesUpdate', {
    accountId: 'a',
    taskId: full.id,
    status: 'paused',
    reason: null
  })

  let top = store.call('favoritesStart', { accountId: 'a', id: 'head', mode: 'update' })
  top = save(store, top, { items: [work('1')], cursor: '9', hasMore: true })
  expect(top).toMatchObject({ stage: 'folders', cursor: '0', status: 'running' })
  top = save(store, top, {
    folders: [
      { id: '8', title: '夹 8', remoteCount: 2 },
      { id: '10', title: '新夹', remoteCount: 1 }
    ]
  })
  expect(top).toMatchObject({ stage: 'folder', folderId: '8', cursor: '0', foldersTotal: 2 })
  top = save(store, top, { items: [work('2')], cursor: '9', hasMore: true })
  expect(top).toMatchObject({ folderId: '8', cursor: '9', status: 'running' })
  store.call('close', undefined)

  const reopened = new Store(file)
  stores.push(reopened)
  expect(reopened.call('favoritesTask', { accountId: 'a', mode: 'update' })).toMatchObject({
    id: 'head',
    folderId: '8',
    cursor: '9',
    status: 'paused'
  })
  top = reopened.call('favoritesStart', { accountId: 'a', id: 'replacement', mode: 'update' })
  expect(top).toMatchObject({ id: 'head', folderId: '8', cursor: '9', status: 'running' })
  expect(() => save(reopened, top, { folderId: '10', items: [work('3')] })).toThrow(/范围/)
  top = save(reopened, top, { items: [work('1')] })
  expect(top).toMatchObject({ folderId: '10', cursor: '0', foldersDone: 1 })
  top = save(reopened, top, { items: [work('1')] })
  expect(top).toMatchObject({ status: 'completed', foldersDone: 2, added: 1 })
  expect(reopened.call('favoritesTask', { accountId: 'a' })).toEqual(full)

  // The running full scan started before the update learned about this member.
  const older = reopened.call('favoritesUpdate', {
    accountId: 'a',
    taskId: full.id,
    status: 'running',
    reason: null
  })
  save(reopened, older, { items: [work('1')] })
  expect(
    reopened
      .call('query', { ...query, folderId: '8' })
      .items.map((item) => item.id)
      .sort()
  ).toEqual(['1', '2'])
  expect(reopened.call('query', { ...query, folderId: '10' }).items.map((item) => item.id)).toEqual(['1'])
  expect(reopened.call('favoriteFolders', { accountId: 'b' })).toEqual([])
})

it('records response shape without storing response fields or credential contents', () => {
  const result = responseSummary(
    JSON.stringify({ status_code: 0, has_more: 1, aweme_list: 'SECRET', cookie: 'TOKEN', cursor: 'PRIVATE' }),
    200,
    'favorites'
  )
  expect(result.shape).toBe('aweme_list=string；has_more=1；status_code=0')
  expect(JSON.stringify(result)).not.toMatch(/SECRET|TOKEN|PRIVATE/)
})
it('defers one broken folder, continues the next and preserves old memberships until a clean retry', () => {
  const { store } = setup()
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('1'),
    folder: { id: '8', title: '夹 8', remoteCount: 1, localCount: 0 }
  })
  let task = folders(store)
  task = save(store, task, { items: [work('2')], skipped: [{ position: 2 }], received: 2 })
  expect(task).toMatchObject({ folderId: '9', status: 'running', foldersDone: 0, foldersDeferred: 1 })
  expect(store.call('query', { ...query, folderId: '8' }).total).toBe(2)
  task = save(store, task, { items: [work('3')] })
  expect(task).toMatchObject({
    status: 'partial',
    foldersDone: 1,
    foldersDeferred: 1,
    issues: [{ folderId: '8' }]
  })
  task = store.call('favoritesUpdate', { accountId: 'a', taskId: task.id, status: 'running', reason: null })
  expect(task.folderId).toBe('8')
  task = save(store, task, { items: [work('3')] })
  expect(task.status).toBe('completed')
  expect(store.call('query', { ...query, folderId: '8' }).items.map((w) => w.id)).toEqual(['3'])
  expect(store.call('query', { ...query, folderId: '9' }).total).toBe(1)
})
it('preserves a failed folder checkpoint and rejects stale defer requests', () => {
  const { store } = setup()
  let task = folders(store)
  task = save(store, task, { items: [work('1')], cursor: '5', hasMore: true })
  const first = task
  task = store.call('favoritesDefer', {
    accountId: 'a',
    taskId: task.id,
    folderId: '8',
    requestCursor: '5',
    reason: '空页',
    errorCode: 'EMPTY_PAGE'
  })
  expect(task.folderId).toBe('9')
  expect(() =>
    store.call('favoritesDefer', {
      accountId: 'b',
      taskId: first.id,
      folderId: '8',
      requestCursor: '5',
      reason: 'stale',
      errorCode: 'EMPTY_PAGE'
    })
  ).toThrow(/已变化/)
  expect(store.call('query', { ...query, folderId: '8' }).total).toBe(1)
})
it('preserves explicit folder additions across partial retries and keeps a finished partial task resumable after stop', () => {
  const { store } = setup()
  let task = folders(store, 'sync', 1)
  task = save(store, task, { items: [work('1')], skipped: [{ position: 2 }], received: 2 })
  expect(task.status).toBe('partial')
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('2'),
    folder: { id: '8', title: '夹 8', remoteCount: 2, localCount: 1 }
  })
  task = store.call('favoritesUpdate', { accountId: 'a', taskId: task.id, status: 'stopped', reason: '停止' })
  expect(task.status).toBe('partial')
  task = store.call('favoritesUpdate', { accountId: 'a', taskId: task.id, status: 'running', reason: null })
  task = save(store, task, { items: [work('3')] })
  expect(task.status).toBe('completed')
  expect(store.call('query', { ...query, folderId: '8' }).items.map((w) => w.id)).toEqual(['3', '2'])
})
it('does not record a confirmed end for a folder containing skipped entries from an earlier page', () => {
  const { store } = setup()
  let task = folders(store, 'sync', 2)
  task = save(store, task, {
    items: [work('1')],
    skipped: [{ position: 2 }],
    received: 2,
    cursor: '5',
    hasMore: true
  })
  save(store, task, { items: [work('2')] })
  const events = store.call('runtimeEvents', { accountId: 'a' })
  expect(events.filter((e) => e.code === 'END_CONFIRMED' && e.operation === 'folderItems')).toHaveLength(0)
})
it('only commits bounded empty traversal with content and preserves old folder classifications', () => {
  const { store } = setup()
  let task = folders(store, 'sync', 1)
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('1'),
    folder: { id: '8', title: '夹 8', remoteCount: 1, localCount: 0 }
  })
  expect(() =>
    save(store, task, {
      requestCursor: '5',
      checkpointCursor: '0',
      traversedCursors: ['0', '4'],
      items: [work('2')]
    })
  ).toThrow(/范围无效/)
  expect(store.call('favoritesTask', { accountId: 'a' })?.cursor).toBe('0')
  task = save(store, task, {
    requestCursor: '5',
    checkpointCursor: '0',
    traversedCursors: ['0', '5'],
    items: [work('2')],
    incomplete: true
  })
  expect(task.status).toBe('partial')
  expect(store.call('query', { ...query, folderId: '8' }).total).toBe(2)
})
it('stops each folder after two consecutive known pages, paginates the directory and keeps full sync exhaustive', () => {
  const { store } = setup()
  let scan = folders(store)
  scan = save(store, scan, { items: [work('1'), work('2'), work('4')] })
  scan = save(store, scan, { items: [work('3')] })
  expect(scan.status).toBe('completed')
  let task = store.call('favoritesStart', { accountId: 'a', id: 'head', mode: 'update' })
  task = save(store, task, { items: [work('1')], hasMore: true, cursor: '10' })
  task = save(store, task, {
    folders: [{ id: '8', title: 'A', remoteCount: 4 }],
    hasMore: true,
    cursor: '11'
  })
  expect(task).toMatchObject({ stage: 'folders', cursor: '11' })
  task = save(store, task, { folders: [{ id: '9', title: 'B', remoteCount: 1 }] })
  expect(task.folderId).toBe('8')
  task = save(store, task, { items: [work('3'), work('1')], hasMore: true, cursor: '12' })
  expect(task).toMatchObject({ folderId: '8', cursor: '12', added: 0 })
  task = save(store, task, { items: [work('2')], hasMore: true, cursor: '13' })
  expect(task).toMatchObject({ folderId: '8', cursor: '13' })
  task = save(store, task, { items: [work('4')], hasMore: true, cursor: '14' })
  expect(task).toMatchObject({ folderId: '9', cursor: '0', foldersDone: 1 })
  task = save(store, task, { items: [work('3')], hasMore: true, cursor: '15' })
  expect(task).toMatchObject({ folderId: '9', cursor: '15' })
  task = save(store, task, { items: [work('3')], hasMore: true, cursor: '16' })
  expect(task).toMatchObject({ status: 'completed', foldersDone: 2 })
  expect(store.call('query', { ...query, folderId: '8' }).total).toBe(4)
  scan = folders(store, 'full-again')
  scan = save(store, scan, { items: [work('1')], hasMore: true, cursor: '15' })
  expect(scan).toMatchObject({ folderId: '8', cursor: '15', status: 'running' })
})
it.each([false, true])(
  'revisits all head gaps across restart before accepting overlap (legacy: %s)',
  (legacy) => {
    const { store, file } = setup()
    const start = { accountId: 'a', id: 'head', mode: 'update' as const }
    let t = store.call('favoritesStart', start)
    for (const id of ['1', '2', '3', '4']) {
      t = save(store, t, {
        items: [work(id)],
        cursor: id,
        hasMore: true,
        ...(id === '2' || id === '4' ? { skipped: [{ position: 1 }] } : {})
      })
    }
    t = save(store, t, { items: [work('5')] })
    t = save(store, t, { folders: [] })
    expect(t.status).toBe('partial')
    store.call('close', undefined)
    if (legacy) {
      const raw = new DatabaseSync(file)
      raw.exec('DROP TABLE saved_update_reviews')
      raw.close()
    }
    const reopened = new Store(file)
    stores.push(reopened)
    t = reopened.call('favoritesStart', start)
    t = save(reopened, t, { items: [work('1')], cursor: '1', hasMore: true })
    expect(t).toMatchObject({ stage: 'all', cursor: '1' })
    reopened.call('close', undefined)
    const resumed = new Store(file)
    stores.push(resumed)
    t = resumed.call('favoritesStart', start)
    for (const id of ['2', '3', '4']) {
      t = save(resumed, t, {
        items: [work(id), ...(id === '3' ? [] : [work(id + '0')])],
        cursor: id,
        hasMore: true
      })
      expect(t).toMatchObject({ stage: 'all', cursor: id })
    }
    t = save(resumed, t, { items: [work('5')] })
    t = save(resumed, t, { folders: [] })
    expect(t.status).toBe('completed')
    expect(resumed.call('query', query).total).toBe(7)
  }
)
it.each(['empty', 'defer'] as const)(
  'rechecks a deep %s folder despite two known pages without making unaffected folders exhaustive',
  (reason) => {
    const { store } = setup()
    const start = { accountId: 'a', id: 'head', mode: 'update' as const }
    const directory = [
      { id: '8', title: 'A', remoteCount: 5 },
      { id: '9', title: 'B', remoteCount: 3 }
    ]
    const begin = () => {
      let t = store.call('favoritesStart', start)
      t = save(store, t, { items: [work('1')] })
      t = save(store, t, { folders: directory })
      return t
    }
    const prefix = (t: FavoritesTask) => {
      t = save(store, t, { items: [work('1')], cursor: '10', hasMore: true })
      return save(store, t, { items: [work('2')], cursor: '20', hasMore: true })
    }
    let t = prefix(begin())
    if (reason === 'empty') {
      t = save(store, t, {
        items: [work('5')],
        checkpointCursor: '20',
        requestCursor: '40',
        traversedCursors: ['20', '30', '40'],
        incomplete: true
      })
    } else {
      t = store.call('favoritesDefer', {
        accountId: 'a',
        mode: 'update',
        taskId: t.id,
        folderId: '8',
        requestCursor: '20',
        errorCode: 'EMPTY_PAGE_LIMIT',
        reason: '待复查'
      })
    }
    expect(t.folderId).toBe('9')
    t = save(store, t, { items: [work('1'), work('2')] })
    expect(t.status).toBe('partial')
    t = prefix(begin())
    expect(t).toMatchObject({ folderId: '8', cursor: '20' })
    t = save(store, t, { items: [work('3')], cursor: '30', hasMore: true })
    t = save(store, t, { items: [work('4')], cursor: '40', hasMore: true })
    t = save(store, t, { items: [work('5')] })
    expect(t.folderId).toBe('9')
    t = prefix(t)
    expect(t.status).toBe('completed')
    expect(store.call('query', { ...query, folderId: '8' }).total).toBe(5)
  }
)
it('continues past incomplete known folder pages in top updates', () => {
  const { store } = setup()
  save(store, folders(store, 'sync', 1), { items: [work('1')] })
  let task = store.call('favoritesStart', { accountId: 'a', id: 'head', mode: 'update' })
  task = save(store, task)
  task = save(store, task, { folders: [{ id: '8', title: 'A', remoteCount: 2 }] })
  task = save(store, task, { items: [work('1')], hasMore: true, cursor: '5' })
  task = save(store, task, { items: [work('1')], skipped: [{ position: 1 }], hasMore: true, cursor: '10' })
  task = save(store, task, { items: [work('1')], hasMore: true, cursor: '15' })
  expect(task).toMatchObject({ folderId: '8', cursor: '15' })
  task = save(store, task, { items: [work('1')], incomplete: true, hasMore: true, cursor: '20' })
  expect(task).toMatchObject({ folderId: '8', cursor: '20' })
  task = save(store, task, { items: [work('2')] })
  expect(task.status).toBe('partial')
  expect(store.call('query', { ...query, folderId: '8' }).total).toBe(2)
})
it('ends the all-favorites phase on a known page and refreshes folders independently of a paused full sync', () => {
  const { store } = setup()
  const sync = folders(store, 'sync', 1)
  store.call('favoritesUpdate', { accountId: 'a', taskId: sync.id, status: 'paused', reason: '保持断点' })
  store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: work('1') })
  let task = store.call('favoritesStart', { accountId: 'a', id: 'update', mode: 'update' })
  task = save(store, task, { items: [work('2'), work('1')], cursor: '5', hasMore: true })
  expect(task).toMatchObject({ mode: 'update', status: 'running', added: 1 })
  task = save(store, task, { items: [work('1')], cursor: '6', hasMore: true })
  expect(task).toMatchObject({ status: 'running', stage: 'folders', cursor: '0', added: 1 })
  task = save(store, task, { folders: [{ id: '8', title: '夹 8', remoteCount: 1 }] })
  task = save(store, task, { items: [work('2')] })
  expect(task).toMatchObject({ status: 'completed', added: 1, foldersDone: 1 })
  expect(store.call('query', { ...query, folderId: '8' }).items.map((item) => item.id)).toEqual(['2'])
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    id: sync.id,
    status: 'paused',
    folderId: '8',
    cursor: '0'
  })
  expect(store.call('query', query).total).toBe(2)
  expect(store.call('favoriteFolders', { accountId: 'a' })).toHaveLength(1)
})
it(
  'preserves independent update checkpoints across restart and removes them from historical backups on account deletion',
  () => {
    const { store, file, root } = setup()
    let task = store.call('favoritesStart', { accountId: 'a', id: 'update', mode: 'update' })
    task = save(store, task, { items: [work('1')], cursor: '9', hasMore: true })
    historicalBackup(store)
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('favoritesTask', { accountId: 'a', mode: 'update' })).toMatchObject({
      cursor: '9',
      status: 'paused'
    })
    reopened.call('removeAccount', { accountId: 'a' })
    for (const f of [file, ...readdirSync(join(root, 'backups')).map((f) => join(root, 'backups', f))]) {
      const db = new DatabaseSync(f, { readOnly: true })
      expect(db.prepare('SELECT count(*) AS n FROM saved_updates').get()?.n).toBe(0)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0)
      db.close()
    }
  },
  process.env.CI ? 30_000 : 5_000
)

it('keeps the v7 core layout and preserves current folder progress without an incompatible version bump', () => {
  const { store, file, root } = setup()
  let task = folders(store, 'sync', 1)
  task = save(store, task, { items: [work('1')], cursor: '5', hasMore: true })
  store.call('close', undefined)
  const old = new DatabaseSync(file)
  dropFavoriteExtensions(old)
  old.close()
  const reopened = new Store(file)
  stores.push(reopened)
  expect(reopened.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    cursor: '5',
    folderId: '8',
    status: 'paused'
  })
  expect(reopened.call('query', { ...query, folderId: '8' }).items.map((w) => w.id)).toEqual(['1'])
  expect(readdirSync(root).includes('backups')).toBe(false)
  const db = new DatabaseSync(file, { readOnly: true })
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(7)
  expect(
    db
      .prepare('PRAGMA table_info(saved_tasks)')
      .all()
      .map((row) => row.name)
  ).not.toContain('incomplete')
  expect(
    db
      .prepare('PRAGMA table_info(saved_jobs)')
      .all()
      .map((row) => row.name)
  ).not.toContain('scanId')
  expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
  db.close()
})
it.each(['sync', 'update'] as const)(
  'defers an empty folder after five further pages and continues during %s',
  async (mode) => {
    const { store } = setup()
    store.call('favoriteConfirm', {
      accountId: 'a',
      remoteId: 'remote-a',
      work: work('1'),
      folder: { id: '8', title: 'A', remoteCount: 1, localCount: 0 }
    })
    const calls: string[] = []
    let recovered = false
    const path = ['0', '20', '40', '60', '80', '100', '120']
    const instance = service(store, async (_id, op, params) => {
      if (op === 'favorites')
        return { status_code: 0, has_more: 0, cursor: '0', aweme_list: [{ aweme_id: '1' }] }
      if (op === 'folders')
        return {
          status_code: 0,
          has_more: 0,
          cursor: '0',
          collects_list: [
            { collects_id: '8', collects_name: 'A', aweme_count: 1 },
            { collects_id: '9', collects_name: 'B', aweme_count: 1 }
          ]
        }
      calls.push(params.collects_id + '-' + params.cursor)
      if (params.collects_id === '9')
        return { status_code: 0, has_more: 0, cursor: '0', aweme_list: [{ aweme_id: '2' }] }
      if (recovered) return { status_code: 0, has_more: 0, cursor: '0', aweme_list: [{ aweme_id: '1' }] }
      return { status_code: 0, has_more: 1, cursor: path[path.indexOf(params.cursor) + 1], aweme_list: null }
    })
    await instance.start('a', mode)
    await settled(instance)
    expect(calls).toEqual([...path.slice(0, 6).flatMap((v) => ['8-' + v, '8-' + v]), '9-0', '9-0'])
    expect(store.call('favoritesTask', { accountId: 'a', mode })).toMatchObject({
      status: 'partial',
      foldersDone: 1,
      foldersDeferred: 1,
      issues: [{ folderId: '8', errorCode: 'EMPTY_PAGE_LIMIT' }]
    })
    expect(store.call('query', { ...query, folderId: '8' }).total).toBe(1)
    expect(store.call('query', { ...query, folderId: '9' }).total).toBe(1)
    recovered = true
    await instance.start('a', mode)
    await settled(instance)
    expect(store.call('favoritesTask', { accountId: 'a', mode })).toMatchObject({
      status: 'completed',
      foldersDone: 2,
      foldersDeferred: 0,
      issues: []
    })
  }
)
it('continues good folders after a contradictory empty folder, without reporting full success', async () => {
  const { store } = setup()
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('2'),
    folder: { id: '8', title: '夹 8', remoteCount: 1, localCount: 0 }
  })
  folders(store, 'sync', 2)
  store.call('favoritesUpdate', { accountId: 'a', taskId: 'sync', status: 'paused', reason: null })
  const calls: string[] = []
  const instance = service(store, async (_id, _operation, params) => {
    calls.push(params.collects_id)
    return {
      status_code: 0,
      has_more: 0,
      cursor: '0',
      aweme_list: params.collects_id === '8' ? [] : [{ aweme_id: '1' }]
    }
  })
  await instance.start('a')
  await settled(instance)
  expect(calls).toContain('9')
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'partial',
    foldersDone: 1,
    foldersDeferred: 1
  })
  expect(store.call('query', { ...query, folderId: '8' }).items.map((w) => w.id)).toEqual(['2'])
})
it('accepts a confirmed empty folder despite a stale remote count when no local members would be discarded', () => {
  const { store } = setup()
  const task = save(store, folders(store, 'sync', 1))
  expect(task).toMatchObject({ status: 'completed', foldersDone: 1, foldersDeferred: 0 })
  expect(store.call('favoriteFolders', { accountId: 'a' })).toMatchObject([
    { id: '8', remoteCount: 1, localCount: 0 }
  ])
})
it('stops for systemic auth failures instead of skipping more folders', async () => {
  const { store } = setup()
  folders(store, 'sync', 4)
  store.call('favoritesUpdate', { accountId: 'a', taskId: 'sync', status: 'paused', reason: null })
  let calls = 0
  const instance = service(store, async () => {
    calls++
    throw new AppError('RATE_LIMITED', '限流')
  })
  await instance.start('a')
  await settled(instance)
  expect(calls).toBe(1)
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'paused',
    folderId: '8',
    foldersDeferred: 0,
    errorCode: 'RATE_LIMITED'
  })
})
it('bounds consecutive malformed folder failures', async () => {
  const { store } = setup()
  folders(store, 'sync', 4)
  store.call('favoritesUpdate', { accountId: 'a', taskId: 'sync', status: 'paused', reason: null })
  const instance = service(store, async () => ({ status_code: 0, has_more: 1, cursor: '8' }))
  await instance.start('a')
  await settled(instance)
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'paused',
    folderId: '10',
    foldersDeferred: 2,
    errorCode: 'UPSTREAM_CHANGED'
  })
})
it('retries a temporary network failure only once and does not repeat schema or risk failures', async () => {
  for (const errorCode of ['NETWORK_ERROR', 'TIMEOUT', 'UPSTREAM_CHANGED', 'UPSTREAM_RISK_CONTROL']) {
    const { store } = setup()
    let calls = 0
    const instance = service(store, async (_account, _operation, params) => {
      expect(params.count).toBe('20')
      expect(params.version_code).toBeUndefined()
      calls++
      throw new AppError(errorCode, 'fixture failure')
    })
    await instance.start('a')
    await settled(instance)
    expect(calls).toBe(['NETWORK_ERROR', 'TIMEOUT'].includes(errorCode) ? 2 : 1)
    expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
      status: 'paused',
      cursor: '0',
      pages: 0,
      errorCode
    })
  }
})
it('allows one SDK page recovery but bounds persistent page failures', async () => {
  const { store } = setup()
  let calls = 0
  const instance = service(store, async () => {
    calls++
    throw new AppError('BROWSER_NOT_READY', 'page not ready')
  })
  await instance.start('a')
  await settled(instance)
  expect(calls).toBe(2)
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'paused',
    cursor: '0',
    pages: 0,
    errorCode: 'BROWSER_NOT_READY'
  })
})
it('requires an explicit null directory, business success and a usable cursor', () => {
  const data = { status_code: 0, has_more: 1, cursor: '9', collects_list: null }
  const parse = (patch: Record<string, unknown>) =>
    parseFavoriteFolders({ ...data, ...patch }, { allowEmpty: true })
  expect(parse({})).toEqual({ folders: [], cursor: '9', hasMore: true })
  for (const invalid of [
    { status_code: 1 },
    { status_code: undefined },
    { cursor: '0' },
    { cursor: undefined },
    { collects_list: undefined },
    { collects_list: {} },
    { has_more: undefined }
  ])
    expect(() => parse(invalid)).toThrow()
  expect(() => parseFavoriteFolders(data)).toThrow()
})
it('requires explicit success, list and cursor to traverse null favorite pages', () => {
  const data = { status_code: 0, has_more: 1, cursor: '9', aweme_list: null }
  const parse = (value: Record<string, unknown>) => parseFavoritesPage(value, { allowEmpty: true })
  expect(parse(data)).toMatchObject({ received: 0, cursor: '9', hasMore: true })
  for (const invalid of [
    { status_code: 1 },
    { status_code: undefined },
    { cursor: '0' },
    { aweme_list: undefined },
    { aweme_list: {} },
    { has_more: undefined }
  ])
    expect(() => parse({ ...data, ...invalid })).toThrow()
})

it.each([
  ['sync', []],
  ['update', []],
  ['sync', null],
  ['update', null]
] as const)(
  'reads each nonterminal empty page twice in every favorite stage during %s with %j',
  async (mode, empty) => {
    const { store } = setup()
    const calls: string[] = []
    const instance = service(store, async (_id, operation, params) => {
      calls.push(operation + '-' + params.cursor)
      const first = params.cursor === '0'
      return {
        status_code: 0,
        has_more: first ? 1 : 0,
        cursor: first ? '42' : '0',
        ...(operation === 'folders'
          ? { collects_list: first ? empty : [{ collects_id: '8', collects_name: '夹', aweme_count: 1 }] }
          : { aweme_list: first ? empty : [{ aweme_id: '1' }] })
      }
    })
    await instance.start('a', mode)
    await settled(instance)
    expect(calls).toEqual(
      ['favorites', 'folders', 'folderItems'].flatMap((op) => [op + '-0', op + '-0', op + '-42', op + '-42'])
    )
    expect(store.call('query', { ...query, folderId: '8' }).total).toBe(1)
  }
)
it.each([{ empty: null }, { empty: [] }])(
  'keeps timestamp-shaped favorite cursors within the five-hop limit for %j',
  async ({ empty }) => {
    const { store } = setup()
    const calls: string[] = []
    const instance = service(store, async (_id, _op, params) => {
      calls.push(params.cursor)
      return {
        status_code: 0,
        has_more: 1,
        cursor: String(1750000000000 - Math.ceil(calls.length / 2) * 1000),
        aweme_list: empty
      }
    })
    await instance.start('a')
    await settled(instance)
    expect(calls).toEqual(
      ['0', ...Array.from({ length: 5 }, (_, i) => String(1750000000000 - (i + 1) * 1000))].flatMap((v) => [
        v,
        v
      ])
    )
    expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
      status: 'paused',
      cursor: '0',
      pages: 0
    })
  }
)
it('keeps favorite works that reappear on the confirmation read', async () => {
  const { store } = setup()
  const cursors: string[] = []
  const instance = service(store, async (_id, op, params) => {
    if (op === 'folders') return { status_code: 0, has_more: 0, collects_list: [] }
    cursors.push(params.cursor)
    if (cursors.length === 1) return { status_code: 0, has_more: 1, cursor: '5', aweme_list: null }
    return params.cursor === '0'
      ? { status_code: 0, has_more: 1, cursor: '5', aweme_list: [{ aweme_id: '1' }] }
      : { status_code: 0, has_more: 0, cursor: '0', aweme_list: [{ aweme_id: '2' }] }
  })
  await instance.start('a')
  await settled(instance)
  expect(cursors).toEqual(['0', '0', '5', '5'])
  expect(store.call('query', query).total).toBe(2)
  expect(store.call('favoritesTask', { accountId: 'a' })?.status).toBe('completed')
})
it('reads an empty favorite page twice and confirms the terminal page before committing', async () => {
  const { store } = setup()
  const cursors: string[] = []
  const instance = service(store, async (_id, operation, params) => {
    if (operation === 'folders') return { status_code: 0, has_more: 0, collects_list: [] }
    cursors.push(params.cursor)
    return params.cursor === '0'
      ? { status_code: 0, has_more: 1, cursor: '5', aweme_list: [] }
      : { status_code: 0, has_more: 0, cursor: '0', aweme_list: [{ aweme_id: '1' }] }
  })
  await instance.start('a')
  await settled(instance)
  expect(cursors).toEqual(['0', '0', '5', '5'])
  expect(store.call('query', query).total).toBe(1)
  expect(store.call('favoritesTask', { accountId: 'a' })?.status).toBe('partial')
})

it('allows a user pause to cancel a light network retry immediately without moving the checkpoint', async () => {
  const { store } = setup()
  let calls = 0
  const instance = service(
    store,
    async () => {
      calls++
      throw new AppError('NETWORK_ERROR', 'fixture network failure')
    },
    { retry: 60_000 }
  )
  const task = await instance.start('a')
  await expect.poll(() => calls).toBe(1)
  await new Promise((resolve) => setTimeout(resolve, 10))
  await instance.control('a', task.id, 'pause')
  expect(instance.running).toBe(false)
  expect(calls).toBe(1)
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'paused',
    cursor: '0',
    pages: 0
  })
})

it('checks the deferred-folder wait before restarting a partial task or changing its persisted state', async () => {
  const { store } = setup()
  const partial = save(store, folders(store, 'sync', 1), {
    items: [work('1')],
    skipped: [{ position: 2 }],
    received: 2
  })
  expect(partial).toMatchObject({ status: 'partial', incomplete: 0, foldersDeferred: 1 })
  const gate = new RecoveryGate()
  gate.failure('a', 'folderItems', 'RATE_LIMITED')
  let calls = 0
  const instance = new FavoritesService(
    { call: async (method: any, input: any) => store.call(method, input) } as Pick<Database, 'call'>,
    {
      assertAvailable: (accountId: string, operation: string) => gate.assertReady(accountId, operation),
      request: async () => {
        calls++
        return {}
      },
      cancel: () => {},
      release: () => {},
      snapshot: () => ({ status: 'ready' })
    } as any,
    async (_id, action) => action(() => {}),
    async () => store.call('accounts', undefined)[0]!,
    () => {},
    { interval: 0, retry: 0, pagesPerSegment: 100, segmentMs: 100000, cooldown: 0 }
  )
  services.push(instance)
  await expect(instance.start('a')).rejects.toMatchObject({ code: 'RATE_LIMITED' })
  await expect(instance.control('a', partial.id, 'resume')).rejects.toMatchObject({ code: 'RATE_LIMITED' })
  expect(calls).toBe(0)
  expect(instance.running).toBe(false)
  expect(store.call('favoritesTask', { accountId: 'a' })).toEqual(partial)
})

it('announces committed folder pages after restart so readers see every restored member', async () => {
  const { store, file } = setup()
  let task = folders(store)
  task = save(store, task, { items: [work('1')], cursor: '5', hasMore: true })
  store.call('favoritesUpdate', { accountId: 'a', taskId: task.id, status: 'paused', reason: '暂停' })
  store.call('close', undefined)
  const reopened = new Store(file)
  stores.push(reopened)
  const snapshots: { id: string; localCount: number }[][] = []
  let reads = 0
  const instance = service(
    reopened,
    async (_account, operation, parameters) => {
      expect(operation).toBe('folderItems')
      reads++
      return {
        status_code: 0,
        has_more: 0,
        cursor: '0',
        aweme_list: [{ aweme_id: parameters.collects_id === '8' ? '2' : '3' }]
      }
    },
    {},
    (committed) => {
      if (committed) snapshots.push(reopened.call('favoriteFolders', { accountId: 'a' }))
    }
  )
  await instance.start('a')
  await settled(instance)
  expect(reads).toBe(4) // Two reads confirm each folder's final page; only committed pages notify.
  expect(snapshots).toHaveLength(2)
  expect(snapshots[0]).toEqual([
    expect.objectContaining({ id: '8', localCount: 2 }),
    expect.objectContaining({ id: '9', localCount: 0 })
  ])
  expect(snapshots[1]).toEqual([
    expect.objectContaining({ id: '8', localCount: 2 }),
    expect.objectContaining({ id: '9', localCount: 1 })
  ])
  expect(reopened.call('favoritesTask', { accountId: 'a' })?.status).toBe('completed')
})

it('does not announce a committed page when the folder transaction rolls back', async () => {
  const { store, file } = setup()
  const before = folders(store)
  const raw = new DatabaseSync(file)
  try {
    raw.exec(
      "CREATE TRIGGER reject_favorite_member BEFORE INSERT ON saved_members BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END"
    )
  } finally {
    raw.close()
  }
  const notifications: (boolean | undefined)[] = []
  const instance = service(
    store,
    async () => ({
      status_code: 0,
      has_more: 0,
      cursor: '0',
      aweme_list: [{ aweme_id: '1' }]
    }),
    {},
    (committed) => notifications.push(committed)
  )
  await instance.start('a')
  await settled(instance)
  expect(notifications).not.toContain(true)
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({
    status: 'paused',
    folderId: '8',
    cursor: before.cursor,
    pages: before.pages
  })
  expect(store.call('query', query).total).toBe(0)
  expect(store.call('favoriteFolders', { accountId: 'a' }).map((folder) => folder.localCount)).toEqual([0, 0])
})

it.each(['sync', 'update'] as const)('resumes %s only from its own saved cursor', async (mode) => {
  const { store } = setup()
  const calls: string[] = []
  let fail = true
  const instance = service(store, async (_id, operation, params) => {
    if (operation === 'folders') return { status_code: 0, has_more: 0, collects_list: [] }
    calls.push(params.cursor)
    if (params.cursor === '0')
      return { status_code: 0, aweme_list: [{ aweme_id: '1' }], cursor: '5', has_more: 1 }
    if (fail) return { status_code: 0, aweme_list: null, cursor: '5', has_more: 1 }
    return { status_code: 0, aweme_list: [{ aweme_id: '2' }], cursor: '0', has_more: 0 }
  })
  await instance.start('a', mode)
  await settled(instance)
  const task = store.call('favoritesTask', { accountId: 'a', mode })!
  expect(task).toMatchObject({ status: 'paused', cursor: '5' })
  fail = false
  await instance.start('a', mode)
  await settled(instance)
  expect(calls).toEqual(['0', '5', '5', '5'])
  expect(store.call('favoritesTask', { accountId: 'a', mode })).toMatchObject({
    id: task.id,
    status: 'completed'
  })
  expect(store.call('query', query).total).toBe(2)
})

it('stops a resumed task before a late page can commit', async () => {
  const { store } = setup()
  let task = store.call('favoritesStart', { accountId: 'a', id: 'sync' })
  task = save(store, task, { items: [work('1')], cursor: '5', hasMore: true })
  task = store.call('favoritesUpdate', {
    accountId: 'a',
    taskId: task.id,
    status: 'paused',
    reason: 'fixture',
    errorCode: 'FAVORITE_EMPTY_PAGE'
  })
  let started!: () => void, release!: () => void
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const instance = service(store, async () => {
    started()
    await blocked
    return { status_code: 0, has_more: 1, cursor: '6', aweme_list: [{ aweme_id: '2' }] }
  })
  await instance.start('a')
  await requestStarted
  const stopping = instance.control('a', task.id, 'stop')
  release()
  await stopping
  expect(store.call('favoritesTask', { accountId: 'a' })).toMatchObject({ status: 'stopped', cursor: '5' })
  expect(store.call('query', query).total).toBe(1)
})
