import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../../src/main/storage/database'
import { saveMobileLibrary } from '../../src/main/mobile-export'
import type { Work } from '../../src/shared/contracts'

const directories: string[] = [],
  stores: Store[] = []
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'mylike-db-test-'))
  directories.push(directory)
  const file = join(directory, 'test.sqlite')
  const store = new Store(file)
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'A', avatarUrl: null })
  return { file, store }
}
const item = (id = '123'): Work => ({
  id,
  title: '100%_喜欢的内容',
  author: '作者',
  publishedAt: 1_700_000_000,
  coverUrl: null,
  mediaType: 'video',
  isLive: false
})
const query = {
  accountId: 'a',
  search: '',
  mediaType: 'all' as const,
  year: null,
  month: null,
  sort: 'published' as const,
  offset: 0,
  limit: 60
}
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const store of stores.splice(0))
    try {
      store.call('close', undefined)
    } catch {
      /* already closed by persistence test */
    }
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('mylike-db-test-')
    )
      throw new Error('Unsafe temporary cleanup path')
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('SQLite transactions and account ownership', () => {
  it('exports only the selected account likes in observed order, with safe mobile metadata', () => {
    const { store } = setup()
    const earlier = item('7637322941528689935')
    const recent = {
      ...item('7637322941528689936'),
      coverUrl: 'https://p3-pc.douyinpic.com/cover.jpg?x=a%2Fb',
      mediaType: 'gallery' as const,
      isLive: true
    }
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        {
          ...item('8'),
          publishedAt: recent.publishedAt + 1,
          coverUrl: 'https://douyinpic.com.example.test/cover.jpg'
        }
      ]
    })
    store.call('startCollection', { accountId: 'a', id: 'run-a', mode: 'full' })
    store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: 'run-a',
      remoteId: 'remote-a',
      requestCursor: '0',
      items: [earlier, recent],
      cursor: '0',
      hasMore: false
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      items: [item('9')],
      cursor: '0',
      hasMore: false
    })
    store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: item('10') })
    const { text, count } = store.call('mobileLibraryExport', { accountId: 'a' })
    const exportFile = JSON.parse(text)
    expect(count).toBe(3)
    expect(exportFile).toMatchObject({
      format: 'mylike.library',
      version: 2,
      order: 'desktop-liked',
      source: { kind: 'douyin.likes', label: 'A' }
    })
    expect(exportFile.items.map((work: Work) => work.id)).toEqual([earlier.id, recent.id, '8'])
    expect(exportFile.items[1]).toEqual({
      id: recent.id,
      title: recent.title,
      author: recent.author,
      publishedAt: new Date(recent.publishedAt * 1000).toISOString(),
      kind: 'live-gallery',
      coverUrl: recent.coverUrl
    })
    expect(exportFile.items[2]).not.toHaveProperty('coverUrl')
    expect(text).not.toContain('remote-a')
  })

  it('updates only the cover of an owned work and skips unchanged URLs', () => {
    const { store } = setup()
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('1')],
      cursor: '0',
      hasMore: false
    })
    expect(store.call('workCover', { accountId: 'b', workId: '1', coverUrl: 'forbidden' })).toEqual({
      url: null,
      updated: false
    })
    expect(store.call('workCover', { accountId: 'a', workId: '1', coverUrl: 'first' })).toEqual({
      url: 'first',
      updated: true
    })
    expect(store.call('workCover', { accountId: 'a', workId: '1', coverUrl: 'first' })).toEqual({
      url: 'first',
      updated: false
    })
    expect(store.call('query', { ...query }).items[0]).toEqual({ ...item('1'), coverUrl: 'first' })
    expect(store.call('query', { ...query }).total).toBe(1)
  })

  it('keeps the MyLike data directory out of bounds for exported files', async () => {
    const { file } = setup()
    const target = join(dirname(file), 'export.json')
    await expect(saveMobileLibrary(target, '{}', dirname(file))).rejects.toMatchObject({
      code: 'EXPORT_LOCATION'
    })
    expect(readdirSync(dirname(file))).not.toContain('export.json')
  })

  it('exports only the current account favorites and keeps all their folder memberships', () => {
    const { store } = setup()
    const work = item('7637322941528689935')
    const folder = { id: '101', title: '摄影', remoteCount: 1, localCount: 0 }
    const second = { ...folder, id: '102', title: '旅行' }
    const empty = { ...folder, id: '103', title: '空夹' }
    for (const selected of [folder, second]) {
      store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work, folder: selected })
    }
    store.call('favoriteRememberFolder', { accountId: 'a', remoteId: 'remote-a', folder: empty })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('8')]
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('favoriteConfirm', { accountId: 'b', remoteId: 'remote-b', work: item('9'), folder })

    const { text, count } = store.call('mobileLibraryExport', { accountId: 'a', source: 'favorites' })
    const result = JSON.parse(text)
    expect(count).toBe(1)
    expect(result).toMatchObject({
      format: 'mylike.library',
      version: 3,
      order: 'desktop-favorites',
      source: { kind: 'douyin.favorites', label: 'A' }
    })
    expect(result.items.map(({ id }: Work) => id)).toEqual([work.id])
    expect(result.folders).toEqual(
      expect.arrayContaining([
        { id: expect.stringMatching(/^[0-9a-f]{64}$/), title: '摄影', workIds: [work.id] },
        { id: expect.stringMatching(/^[0-9a-f]{64}$/), title: '旅行', workIds: [work.id] },
        { id: expect.stringMatching(/^[0-9a-f]{64}$/), title: '空夹', workIds: [] }
      ])
    )
    expect(result.folders).toHaveLength(3)
    const other = JSON.parse(store.call('mobileLibraryExport', { accountId: 'b', source: 'favorites' }).text)
    expect(other.folders[0].id).not.toBe(
      result.folders.find(({ title }: { title: string }) => title === '摄影').id
    )
    expect(text).not.toContain('remote-a')
  })

  it('aggregates account-wide dashboard counts without cross-account rows', () => {
    const { store } = setup()
    vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
    expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
      total: 0,
      videos: 0,
      galleries: 0,
      live: 0
    })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        item('1'),
        { ...item('2'), mediaType: 'gallery' },
        { ...item('3'), mediaType: 'gallery', isLive: true },
        item('4'),
        item('5')
      ]
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      items: [item('1')],
      cursor: '0',
      hasMore: false
    })
    const summary = store.call('libraryOverview', { accountId: 'a' })
    expect(summary).toMatchObject({ accountId: 'a', total: 5, videos: 3, galleries: 2, live: 1 })
    store.call('deleteLocal', { accountId: 'a', workIds: ['1', '3'] })
    expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
      total: 3,
      videos: 2,
      galleries: 1,
      live: 0
    })
    expect(store.call('libraryOverview', { accountId: 'b' })).toMatchObject({
      total: 1,
      videos: 1,
      galleries: 0,
      live: 0
    })
  })
  it('adds publication date to keyword matches only for valid slash queries', () => {
    const { store } = setup()
    const november = { ...item('1'), publishedAt: new Date(2024, 10, 30, 23, 59).getTime() / 1000 }
    const leapDay = { ...item('2'), publishedAt: new Date(2024, 1, 29).getTime() / 1000 }
    const dateInTitle = { ...item('3'), title: '文案 */11/30、2024/2/30 和 2024/11', publishedAt: 0 }
    const dateInAuthor = { ...item('4'), author: '作者 */11/30', publishedAt: 0 }
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [november, leapDay, dateInTitle, dateInAuthor]
    })
    const ids = (search: string) => store.call('matchingIds', { ...query, search }).sort()
    expect(ids('2024/11/30')).toEqual(['1'])
    expect(ids('*/11/30')).toEqual(['1', '3', '4'])
    expect(ids('2024/*/*')).toEqual(['1', '2'])
    expect(ids('*/*/29')).toEqual(['2'])
    expect(ids('*/2/29')).toEqual(['2'])
    expect(ids('2023/2/29')).toEqual([])
    expect(ids('2024/2/30')).toEqual(['3'])
    expect(ids('2024/11')).toEqual(['3'])
    expect(ids('2024年11月30日')).toEqual([])
    expect(ids('*/*/*')).toEqual(['1', '2'])
    store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: november })
    expect(store.call('query', { ...query, search: '*/11/30', source: 'favorites' }).total).toBe(1)
  })
  it('previews up to five past years first and opens the full past date across liked media types', () => {
    const { store } = setup()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 30, 12))
    const beforeYear = 2026
    const pastYears = [2025, 2024, 2023, 2022, 2021]
    const published = (year: number) => new Date(year, 10, 30).getTime() / 1000
    const dated = pastYears.map((year, index) => ({
      ...item(String(index + 1)),
      publishedAt: published(year)
    }))
    const otherVideoThatDay = { ...dated[0]!, id: '6', publishedAt: dated[0]!.publishedAt + 60 }
    const search = '*/11/30'
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        ...dated,
        otherVideoThatDay,
        { ...item('7'), publishedAt: published(beforeYear) },
        { ...dated[0]!, id: '8', mediaType: 'gallery' },
        {
          ...dated[1]!,
          id: '11',
          mediaType: 'gallery',
          isLive: true,
          publishedAt: dated[1]!.publishedAt + 60
        },
        { ...item('9'), title: search, publishedAt: 0 }
      ]
    })
    store.call('favoriteConfirm', { accountId: 'a', remoteId: 'remote-a', work: { ...dated[1]!, id: '10' } })
    store.call('createAccount', { id: 'b', name: 'B' })
    const summary = store.call('libraryOverview', { accountId: 'a' }).anniversary
    expect(summary).toMatchObject({ search, beforeYear })
    expect(summary.items.map(({ id }) => id)).toEqual(['6', '11', '3', '4', '5'])
    expect(summary.items[1]).toMatchObject({ mediaType: 'gallery', isLive: true })
    expect(store.call('libraryOverview', { accountId: 'b' }).anniversary.items).toEqual([])
    const results = store.call('query', {
      ...query,
      search,
      pastPublicationBeforeYear: beforeYear
    })
    expect(results.items.map(({ id }) => id)).toEqual(['6', '8', '1', '11', '2', '3', '4', '5'])
  })
  it('ranks the top 60 stored author names by work count and excludes missing names', () => {
    const { store } = setup()
    const names = Array.from({ length: 62 }, (_, i) => `作者 ${String(i + 1).padStart(2, '0')}`)
    const first = names.at(-1)!
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [...names.toReversed(), first, '', '   '].map((author, index) => ({
        ...item(String(index + 1)),
        author
      }))
    })
    expect(store.call('libraryOverview', { accountId: 'a' }).authors).toEqual([
      { nickname: first, count: 2 },
      ...names.slice(0, 59).map((nickname) => ({ nickname, count: 1 }))
    ])
  })
  it('persists page and cursor together, is idempotent, and survives reopening', () => {
    const { store, file } = setup()
    const page = {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '7381234567890123456',
      hasMore: true
    }
    expect(store.call('savePage', page).added).toBe(1)
    expect(store.call('savePage', page).added).toBe(0)
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('checkpoint', { accountId: 'a' })?.cursor).toBe(page.cursor)
    expect(reopened.call('query', query).total).toBe(1)
  })
  it('rolls back inserted rows and leaves the checkpoint unchanged when a page fails midway', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '1',
      hasMore: true
    })
    expect(() =>
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-a',
        items: [item('456'), { ...item('789'), title: undefined as unknown as string }],
        cursor: '2',
        hasMore: true
      })
    ).toThrow()
    expect(store.call('query', query).total).toBe(1)
    expect(store.call('checkpoint', { accountId: 'a' })?.cursor).toBe('1')
  })
  it('does not expose another account records or rebind a different remote identity', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '1',
      hasMore: false
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    expect(store.call('query', { ...query, accountId: 'b' }).total).toBe(0)
    expect(() =>
      store.call('bindAccount', { accountId: 'a', remoteId: 'remote-b', nickname: 'Wrong', avatarUrl: null })
    ).toThrow(/不一致/)
    expect(() =>
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-b',
        items: [item('456')],
        cursor: '2',
        hasMore: false
      })
    ).toThrow()
    expect(store.call('query', { ...query, search: '%_' }).total).toBe(1)
    expect(store.call('query', { ...query, search: "' OR 1=1 --" }).total).toBe(0)
  })
  it('does not replace a corrupt database with an empty one', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mylike-db-test-'))
    directories.push(directory)
    const file = join(directory, 'broken.sqlite'),
      bytes = Buffer.from('not a SQLite database\noriginal contents')
    writeFileSync(file, bytes)
    expect(() => new Store(file)).toThrow()
    expect(readFileSync(file)).toEqual(bytes)
  })
  it('separates pure head-only top updates from pure historical downward collection', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('601')],
      cursor: '9000',
      hasMore: true
    })
    // 先造一个历史 backfill 到一半的状态
    const backfill = store.call('startCollection', { accountId: 'a', id: 'h1', mode: 'history' })
    expect(backfill).toMatchObject({ phase: 'backfill', cursor: '9000', backfillCursor: null })
    store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: backfill.id,
      remoteId: 'remote-a',
      requestCursor: '9000',
      items: [item('602')],
      cursor: '8500',
      hasMore: true
    })
    store.call('updateCollection', { accountId: 'a', taskId: backfill.id, status: 'paused', reason: 'p' })
    // 「更新顶部」(headOnly) 不接管历史任务、不设 backfillCursor，撞到已收录页就停
    const top = store.call('startCollection', {
      accountId: 'a',
      id: 'top',
      mode: 'incremental',
      headOnly: true
    })
    expect(top).toMatchObject({ phase: 'head', cursor: '0', backfillCursor: null })
    const topDone = store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: top.id,
      remoteId: 'remote-a',
      requestCursor: '0',
      items: [item('601')],
      cursor: '9100',
      hasMore: true
    })
    expect(topDone).toMatchObject({ status: 'completed', phase: 'head' })
    expect(store.call('checkpoint', { accountId: 'a' })).toEqual({ cursor: '8500', hasMore: true })
    // 「向下采集」直接从 8500 历史游标往下走，不做顶部 head
    const down = store.call('startCollection', { accountId: 'a', id: 'down', mode: 'history' })
    expect(down).toMatchObject({ phase: 'backfill', cursor: '8500', backfillCursor: null })
    const page1 = store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: down.id,
      remoteId: 'remote-a',
      requestCursor: '8500',
      items: [item('603')],
      cursor: '8000',
      hasMore: true
    })
    expect(page1).toMatchObject({ phase: 'backfill', cursor: '8000', status: 'running' })
    expect(store.call('checkpoint', { accountId: 'a' })).toEqual({ cursor: '8000', hasMore: true })
    const done = store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: down.id,
      remoteId: 'remote-a',
      requestCursor: '8000',
      items: [item('604')],
      cursor: '0',
      hasMore: false
    })
    expect(done).toMatchObject({ status: 'completed', phase: 'backfill' })
    expect(store.call('checkpoint', { accountId: 'a' })).toEqual({ cursor: '0', hasMore: false })
  })
  it('fills only unranked local likes in one local pass without scanning the API list', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('501'), item('502'), item('503')],
      cursor: '0',
      hasMore: false
    })
    const order = store.call('startCollection', { accountId: 'a', id: 'partial', mode: 'order' })
    store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: order.id,
      remoteId: 'remote-a',
      requestCursor: '0',
      items: [item('501')],
      cursor: '501',
      hasMore: true
    })
    store.call('updateCollection', { accountId: 'a', taskId: order.id, status: 'paused', reason: 'p' })
    expect(store.call('query', { ...query, sort: 'liked' }).unrankedLikes).toBe(2)
    expect(store.call('fillUnrankedLikedOrder', { accountId: 'a' })).toEqual({ filled: 2 })
    const sorted = store.call('query', { ...query, sort: 'liked' })
    expect(sorted.unrankedLikes).toBe(0)
    expect(sorted.items.map((work) => work.id)).toEqual(['501', '502', '503'])
    expect(store.call('fillUnrankedLikedOrder', { accountId: 'a' })).toEqual({ filled: 0 })
    expect(store.call('collection', { accountId: 'a' })).toMatchObject({
      mode: 'order',
      status: 'completed',
      received: 2,
      added: 2,
      unrankedLikes: 0,
      reason: '已按本地入库顺序补齐 2 条作品顺序。'
    })
  })
  it('continues the same liked-order generation and positions after task replacement', () => {
    const { store } = setup()
    const order1 = store.call('startCollection', { accountId: 'a', id: 'o1', mode: 'order' })
    store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: order1.id,
      remoteId: 'remote-a',
      requestCursor: '0',
      items: [item('301'), item('302')],
      cursor: '1001',
      hasMore: true
    })
    store.call('updateCollection', { accountId: 'a', taskId: order1.id, status: 'paused', reason: 'p' })
    const other = store.call('startCollection', { accountId: 'a', id: 'other', mode: 'incremental' })
    store.call('updateCollection', { accountId: 'a', taskId: other.id, status: 'paused', reason: 'p' })
    const order2 = store.call('startCollection', { accountId: 'a', id: 'o2', mode: 'order' })
    expect(order2).toMatchObject({ cursor: '1001', pages: 1, received: 2, unrankedLikes: 0 })
    store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: order2.id,
      remoteId: 'remote-a',
      requestCursor: '1001',
      items: [item('303')],
      cursor: 'c2',
      hasMore: true
    })
    const after = store.call('collection', { accountId: 'a' })
    expect(after).toMatchObject({ unrankedLikes: 0 })
    expect(
      store
        .call('query', { ...query, sort: 'liked' })
        .items.map((work) => work.id)
        .slice(0, 3)
    ).toEqual(['301', '302', '303'])
  })
  it('places locally unreturned tail works at the end on a completed order pass', () => {
    const { store } = setup()
    // 本地先有 2 条，接口完整一轮只返回 1 条（另一条可能是隐藏/不可见）
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('401'), item('402')],
      cursor: '0',
      hasMore: false
    })
    const task = store.call('startCollection', { accountId: 'a', id: 'ord', mode: 'order' })
    const done = store.call('saveCollectionPage', {
      accountId: 'a',
      taskId: task.id,
      remoteId: 'remote-a',
      requestCursor: '0',
      items: [item('401')],
      cursor: '0',
      hasMore: false
    })
    expect(done).toMatchObject({ status: 'completed', unrankedLikes: 0 })
    expect(
      store
        .call('query', { ...query, sort: 'liked' })
        .items.map((work) => work.id)
        .slice(0, 2)
    ).toEqual(['401', '402'])
  })
  it('refreshes only works missing engagement metrics and preserves the history checkpoint', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '1575990652000',
      hasMore: false,
      items: [
        { ...item('201'), likeCount: 10, commentCount: 2, collectCount: 1 },
        item('202'),
        { ...item('203'), likeCount: 5 }
      ]
    })
    const refresh = store.call('startCollection', { accountId: 'a', id: 'refresh', mode: 'refresh' })
    expect(refresh).toMatchObject({ status: 'running', cursor: '0', refreshTotal: 2, refreshRemaining: 2 })
    // 已完整的 201 不在目标中，只挑缺失计数的作品
    expect(store.call('refreshMetricsNext', { accountId: 'a', taskId: refresh.id })).toEqual({
      workId: '203'
    })
    const afterOne = store.call('refreshMetricsSave', {
      accountId: 'a',
      taskId: refresh.id,
      workId: '203',
      likeCount: 7,
      commentCount: 3,
      collectCount: 2
    })
    expect(afterOne).toMatchObject({
      received: 1,
      added: 0,
      refreshTotal: 2,
      refreshRemaining: 1,
      refreshSkipped: 0
    })
    const updated = store
      .call('query', { ...query, sort: 'published', limit: 100 })
      .items.find((work) => work.id === '203')
    expect(updated).toMatchObject({ likeCount: 7, commentCount: 3, collectCount: 2 })
    expect(store.call('checkpoint', { accountId: 'a' })).toMatchObject({
      cursor: '1575990652000',
      hasMore: false
    })
    expect(store.call('refreshMetricsNext', { accountId: 'a', taskId: refresh.id })).toEqual({
      workId: '202'
    })
    const afterSkip = store.call('refreshMetricsSave', {
      accountId: 'a',
      taskId: refresh.id,
      workId: '202',
      skipped: true
    })
    expect(afterSkip).toMatchObject({ received: 2, refreshRemaining: 0, refreshSkipped: 1 })
    const done = store.call('refreshMetricsFinish', { accountId: 'a', taskId: refresh.id })
    expect(done).toMatchObject({
      status: 'completed',
      added: 0,
      reason: '互动数据刷新完成：更新 1 条，1 条暂未取得数据。'
    })
    // 未取得数据的作品保持缺失，且完成后可重新开始下一轮
    const missing = store
      .call('query', { ...query, sort: 'likeCount', limit: 100 })
      .items.find((work) => work.id === '202')
    expect(missing?.likeCount).toBeUndefined()
    expect(store.call('query', { ...query, sort: 'likeCount' }).missingMetrics).toBe(1)
  })
  it('resumes targeted refresh progress after another task replaces it without rescanning complete works', () => {
    const { store } = setup()
    const items = Array.from({ length: 4 }, (_, index) => item(String(301 + index)))
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '1575990652000',
      hasMore: false,
      items
    })
    const first = store.call('startCollection', { accountId: 'a', id: 'refresh-1', mode: 'refresh' })
    expect(first).toMatchObject({ refreshTotal: 4, refreshRemaining: 4 })
    const target = store.call('refreshMetricsNext', { accountId: 'a', taskId: first.id }).workId
    expect(target).toBe('304')
    store.call('refreshMetricsSave', {
      accountId: 'a',
      taskId: first.id,
      workId: target!,
      likeCount: 11,
      commentCount: 2,
      collectCount: 1
    })
    store.call('updateCollection', { accountId: 'a', taskId: first.id, status: 'paused', reason: 'p' })
    const other = store.call('startCollection', { accountId: 'a', id: 'other', mode: 'incremental' })
    store.call('updateCollection', { accountId: 'a', taskId: other.id, status: 'paused', reason: 'p' })
    expect(store.call('checkpoint', { accountId: 'a' })).toMatchObject({ cursor: '1575990652000' })
    const resumed = store.call('startCollection', { accountId: 'a', id: 'refresh-2', mode: 'refresh' })
    expect(resumed).toMatchObject({
      refreshTotal: 4,
      refreshRemaining: 3,
      received: 1,
      added: 0
    })
    // 已补齐的 304 不会再被选中
    expect(store.call('refreshMetricsNext', { accountId: 'a', taskId: resumed.id })).toEqual({
      workId: '303'
    })
  })
  it('stores engagement metrics and orders by counts with missing values after known values', () => {
    const { store } = setup()
    const metric = (id: string, likeCount?: number, commentCount?: number, collectCount?: number) => ({
      ...item(id),
      ...(likeCount === undefined ? {} : { likeCount }),
      ...(commentCount === undefined ? {} : { commentCount }),
      ...(collectCount === undefined ? {} : { collectCount })
    })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [metric('101', 10, 2, 5), metric('102', 100, 0, 1), metric('103'), metric('104', 50, 3, 9)]
    })
    const sorted = (
      sort: 'likeCount' | 'commentCount' | 'collectCount' | 'published',
      order?: 'asc' | 'desc'
    ) => store.call('query', { ...query, sort, ...(order ? { order } : {}) }).items.map((work) => work.id)
    expect(sorted('likeCount')).toEqual(['102', '104', '101', '103'])
    expect(sorted('commentCount')).toEqual(['104', '101', '102', '103'])
    expect(sorted('collectCount')).toEqual(['104', '101', '102', '103'])
    // 正序：已知计数从小到大，缺失值仍排在最后
    expect(sorted('likeCount', 'asc')).toEqual(['101', '104', '102', '103'])
    expect(sorted('commentCount', 'asc')).toEqual(['102', '101', '104', '103'])
    expect(sorted('collectCount', 'asc')).toEqual(['102', '101', '104', '103'])
    expect(sorted('published', 'asc')).toEqual(['101', '102', '103', '104'])
    expect(sorted('published', 'desc')).toEqual(['104', '103', '102', '101'])
    const page = store.call('query', { ...query, sort: 'likeCount' })
    expect(page.missingMetrics).toBe(1)
    expect(store.call('query', { ...query, sort: 'commentCount' }).missingMetrics).toBe(1)
    expect(store.call('query', { ...query, sort: 'collectCount' }).missingMetrics).toBe(1)
    expect(store.call('query', { ...query, sort: 'published' }).missingMetrics).toBeUndefined()
    expect(page.items[0]).toMatchObject({ id: '102', likeCount: 100, commentCount: 0, collectCount: 1 })
    expect('likeCount' in page.items[3]!).toBe(false)
    // 没带互动数据的新页面不能把已保存的计数清空；带数据时覆盖
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('102')]
    })
    expect(store.call('query', { ...query, sort: 'likeCount' }).items[0]).toMatchObject({
      id: '102',
      likeCount: 100,
      commentCount: 0,
      collectCount: 1
    })
    expect(
      store.call('workMetrics', {
        accountId: 'a',
        workId: '102',
        likeCount: 250,
        commentCount: 8,
        collectCount: 4
      })
    ).toEqual({ updated: true })
    expect(store.call('query', { ...query, sort: 'likeCount' }).items[0]).toMatchObject({
      id: '102',
      likeCount: 250,
      commentCount: 8,
      collectCount: 4
    })
    // 没有归属关系的作品不应更新
    expect(store.call('workMetrics', { accountId: 'a', workId: '999', likeCount: 1 })).toEqual({
      updated: false
    })
  })
  it('filters local month boundaries and orders by the requested publication or collection time', () => {
    const { store } = setup(),
      now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const base = { accountId: 'a', remoteId: 'remote-a', cursor: '0', hasMore: false }
    store.call('savePage', { ...base, items: [{ ...item('1'), publishedAt: +new Date(2024, 1, 1) / 1000 }] })
    now.mockReturnValue(2000)
    store.call('savePage', {
      ...base,
      items: [
        { ...item('2'), publishedAt: +new Date(2024, 0, 31, 23, 59, 59) / 1000 },
        { ...item('3'), publishedAt: +new Date(2024, 2, 1) / 1000 }
      ]
    })
    expect(store.call('query', { ...query, year: 2024, month: 2 }).items.map((w) => w.id)).toEqual(['1'])
    expect(store.call('query', { ...query, month: 1 }).items.map((w) => w.id)).toEqual(['2'])
    expect(store.call('query', query).items.map((w) => w.id)).toEqual(['3', '1', '2'])
    expect(store.call('query', { ...query, sort: 'collected' }).items.map((w) => w.id)).toEqual([
      '3',
      '2',
      '1'
    ])
    expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
      years: [{ year: 2024, count: 3 }],
      months: [1, 2, 3].map((month) => ({ year: 2024, month, count: 1 }))
    })
  })
  it('selects the full filtered set and preserves that snapshot while new content arrives; local deletion stays account-scoped', () => {
    const { store, file } = setup(),
      items = Array.from({ length: 250 }, (_, i) => item(String(i + 1000)))
    const base = { accountId: 'a', remoteId: 'remote-a', cursor: '1', hasMore: true }
    store.call('savePage', { ...base, items })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', { ...base, accountId: 'b', remoteId: 'remote-b', items: [items[0]!] })
    expect(store.call('query', query).items).toHaveLength(60)
    const ids = store.call('matchingIds', query)
    expect(ids).toHaveLength(250)
    store.call('savePage', { ...base, items: [item('9999')] })
    expect(ids).not.toContain('9999')
    expect(store.call('deleteLocal', { accountId: 'a', workIds: ids })).toEqual({ removed: 250 })
    expect(store.call('query', query).items.map((w) => w.id)).toEqual(['9999'])
    expect(store.call('query', { ...query, accountId: 'b' }).total).toBe(1)
    const backup = new DatabaseSync(
      join(dirname(file), 'backups', readdirSync(join(dirname(file), 'backups'))[0]!)
    )
    expect(backup.prepare('SELECT count(*) AS n FROM account_items WHERE accountId=?').get('a')?.n).toBe(251)
    backup.close()
  })
  it('selects all favorite matches and caps the cancellation targets in list order', () => {
    const { store, file } = setup()
    const items = Array.from({ length: 1305 }, (_, i) => ({
      ...item(String(8000000 + i)),
      publishedAt: 1700000000 + i,
      title: i % 10 === 0 ? '旅行' : '日常'
    }))
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
      for (const [id, count] of [
        ['8', 1205],
        ['9', 100]
      ] as const)
        db.prepare('INSERT INTO saved_folders VALUES(?,?,?,?,?)').run(
          'a',
          id,
          'Folder ' + id,
          count,
          'fixture'
        )
      const saved = db.prepare('INSERT INTO saved_items VALUES(?,?,?)'),
        member = db.prepare('INSERT INTO saved_members VALUES(?,?,?,?)')
      items.forEach((work, i) => {
        saved.run('a', work.id, i)
        member.run('a', i < 1205 ? '8' : '9', work.id, 'fixture')
      })
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    const filter = { ...query, source: 'favorites' as const, folderId: '8' }
    expect(store.call('query', filter).total).toBe(1205)
    const expected = items
      .slice(0, 1205)
      .reverse()
      .map((work) => work.id)
    for (const sort of ['published', 'collected'] as const)
      expect(store.call('matchingIds', { ...filter, sort })).toEqual(expected)
    expect(store.call('matchingIds', { ...filter, selectedIds: [...expected].reverse() })).toEqual(
      expected.slice(0, 100)
    )
    expect(store.call('matchingIds', { ...filter, search: '旅行' })).toEqual(
      items
        .slice(0, 1205)
        .filter((work) => work.title === '旅行')
        .reverse()
        .map((work) => work.id)
    )
    expect(store.call('matchingIds', { ...filter, folderId: '9' })).toHaveLength(100)
    expect(store.call('matchingIds', { ...filter, excludeIds: expected })).toEqual([])
    expect(store.call('matchingIds', { ...filter, folderId: '9', excludeIds: expected })).toHaveLength(100)
  })
  it('inverts the whole filtered likes set across pages', () => {
    const { store } = setup()
    const items = Array.from({ length: 2205 }, (_, i) => ({
      ...item(String(9000000 + i)),
      title: i % 2 ? '旅行' : '日常',
      publishedAt: 1700000000 + i
    }))
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      items: [item('9999999')],
      cursor: '0',
      hasMore: false
    })
    const ordered = [...items].reverse().map((work) => work.id)
    const selected = ordered.slice(0, 1000)
    expect(store.call('matchingIds', { ...query, excludeIds: selected })).toEqual(ordered.slice(1000))
    const filtered = items
      .filter((work) => work.title === '旅行')
      .reverse()
      .map((work) => work.id)
    const excluded = filtered.slice(0, 1000)
    const inverse = store.call('matchingIds', { ...query, search: '旅行', excludeIds: excluded })
    expect(inverse).toEqual(filtered.slice(1000))
    expect(store.call('matchingIds', { ...query, search: '旅行', excludeIds: inverse })).toEqual(excluded)
    expect(store.call('matchingIds', { ...query, accountId: 'b', excludeIds: selected })).toEqual(['9999999'])
    expect(store.call('matchingIds', { ...query, excludeIds: ordered })).toEqual([])
  })
  it('shares local folders across accounts and retains works removed from likes', () => {
    const { store } = setup()
    const items = Array.from({ length: 105 }, (_, index) => item(String(index + 1)))
    const ids = items.map(({ id }) => id)
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    store.call('createAccount', { id: 'b', name: 'B' })

    expect(store.call('localFolders', { accountId: 'a' })).toEqual([])
    expect(() => store.call('localAdd', { accountId: 'a', workIds: ['1'], folderIds: [] })).toThrow(/请选择/)
    expect(
      store.call('localAdd', { accountId: 'a', workIds: ids, folderIds: [], newFolder: '回看' })
    ).toEqual({ count: 105 })
    const [folder] = store.call('localFolders', { accountId: 'a', workId: '1' })
    expect(folder).toMatchObject({ title: '回看', included: true })
    expect(store.call('localStatus', { accountId: 'a', workId: '1' })).toEqual({ inLibrary: true })
    expect(store.call('localStatus', { accountId: 'b', workId: '1' })).toEqual({ inLibrary: true })
    store.call('localFolderChange', { accountId: 'a', action: 'create', name: '稍后看' })
    store.call('localFolderChange', {
      accountId: 'a',
      action: 'rename',
      folderId: folder!.id,
      name: '已改名'
    })
    expect(store.call('localFolders', { accountId: 'b', workId: '1' })).toEqual(
      expect.arrayContaining([
        { id: folder!.id, title: '已改名', count: 105, included: true },
        { id: expect.any(String), title: '稍后看', count: 0, included: false }
      ])
    )
    expect(() =>
      store.call('localFolderChange', { accountId: 'b', action: 'create', name: '稍后看' })
    ).toThrow(/同名/)

    const local = { ...query, source: 'local' as const }
    expect(store.call('query', { ...local, folderId: folder!.id }).total).toBe(105)
    const later = store.call('localFolders', { accountId: 'a' }).find(({ title }) => title === '稍后看')!
    expect(() => store.call('localAdd', { accountId: 'b', workIds: ['999'], folderIds: [later.id] })).toThrow(
      /不在当前账号/
    )
    store.call('localAdd', { accountId: 'b', workIds: ['1'], folderIds: [later.id] })
    expect(store.call('query', { ...local, folderId: later.id }).total).toBe(1)
    expect(store.call('query', { ...local, folderId: folder!.id }).total).toBe(105)

    expect(() =>
      store.call('unlikeCreate', { accountId: 'a', id: 'oversize', workIds: ids, mode: 'batch' })
    ).toThrow(/100 条/)
    const chosen = store.call('matchingIds', { ...query, selectedIds: ids })
    expect(chosen).toHaveLength(100)
    const task = store.call('unlikeCreate', { accountId: 'a', id: 'round1', workIds: chosen, mode: 'batch' })
    expect(task.total).toBe(100)
    const scope = { accountId: 'a', taskId: task.id }
    store.call('unlikeReserve', { ...scope, workId: chosen[0]! })
    store.call('unlikeFinish', {
      ...scope,
      workId: chosen[0]!,
      status: 'success',
      reason: null,
      errorCode: null
    })
    store.call('unlikeUpdate', { ...scope, status: 'stopped', reason: null })
    expect(store.call('query', query).total).toBe(104)
    expect(store.call('deleteLocal', { accountId: 'a', workIds: ids }).removed).toBe(104)
    expect(store.call('query', local).total).toBe(105)
    const queue = store.call('queueCreate', {
      accountId: 'a',
      source: { type: 'filter', filter: local },
      mode: 'sequence'
    })
    expect(queue).toMatchObject({ source: 'local', total: 105 })
    expect(store.call('localRemove', { accountId: 'a', workIds: ['1'], folderId: folder!.id })).toEqual({
      removed: 1
    })
    expect(store.call('query', { ...local, folderId: folder!.id }).total).toBe(104)
    expect(store.call('localStatus', { accountId: 'a', workId: '1' })).toEqual({ inLibrary: true })
    expect(store.call('localRemove', { accountId: 'a', workIds: ['2'], folderId: folder!.id })).toEqual({
      removed: 1
    })
    expect(store.call('localStatus', { accountId: 'a', workId: '2' })).toEqual({ inLibrary: false })
    expect(store.call('query', local).total).toBe(104)
    store.call('localFolderChange', { accountId: 'b', action: 'delete', folderId: folder!.id })
    expect(store.call('query', { ...local, folderId: folder!.id }).total).toBe(0)
    expect(store.call('query', { ...local, folderId: later.id }).items.map(({ id }) => id)).toEqual(['1'])
    expect(store.call('query', local).total).toBe(1)
    expect(store.call('queueState', { accountId: 'a' })?.total).toBe(105)
    store.call('localRemove', { accountId: 'a', workIds: ['1'] })
    expect(store.call('localStatus', { accountId: 'a', workId: '1' })).toEqual({ inLibrary: false })
    expect(store.call('query', local).total).toBe(0)
  })

  it('copies and moves shared folder memberships without duplicating or orphaning works', () => {
    const { store, file } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: ['1', '2', '3'].map(item),
      cursor: '0',
      hasMore: false
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    for (const [newFolder, workIds] of [
      ['A', ['1', '2', '3']],
      ['B', ['1']],
      ['C', ['2']]
    ] as const) {
      store.call('localAdd', { accountId: 'a', workIds: [...workIds], folderIds: [], newFolder })
    }
    const folders = () => store.call('localFolders', { accountId: 'b' })
    const [from, to, other] = folders()
    const counts = () => folders().map(({ count }) => count)
    const transfer = { accountId: 'b', fromFolderId: from!.id, toFolderId: to!.id }
    expect(counts()).toEqual([3, 1, 1])
    expect(store.call('localTransfer', { ...transfer, mode: 'copy', workIds: ['1', '2', '2'] })).toEqual({
      count: 2,
      added: 1
    })
    expect(counts()).toEqual([3, 2, 1])
    expect(() => store.call('localTransfer', { ...transfer, mode: 'move', workIds: ['3', '9'] })).toThrow(
      /重新选择/
    )
    expect(() =>
      store.call('localTransfer', { ...transfer, mode: 'move', toFolderId: from!.id, workIds: ['3'] })
    ).toThrow(/其他文件夹/)

    const raw = new DatabaseSync(file)
    try {
      raw.exec(
        "CREATE TRIGGER fail_move BEFORE DELETE ON local_members WHEN OLD.workId='3' BEGIN SELECT RAISE(ABORT,'fixture move failure'); END;"
      )
      expect(() => store.call('localTransfer', { ...transfer, mode: 'move', workIds: ['2', '3'] })).toThrow(
        /fixture move failure/
      )
      expect(counts()).toEqual([3, 2, 1])
      raw.exec('DROP TRIGGER fail_move')
    } finally {
      raw.close()
    }

    expect(store.call('localTransfer', { ...transfer, mode: 'move', workIds: ['2', '3'] })).toEqual({
      count: 2,
      added: 1
    })
    expect(counts()).toEqual([1, 3, 1])
    expect(store.call('query', { ...query, source: 'local', folderId: other!.id }).items[0]?.id).toBe('2')
    expect(store.call('query', { ...query, source: 'local' }).total).toBe(3)
    expect(store.call('query', query).total).toBe(3)
  })

  it('backs up and merges earlier account libraries without keeping unfiled works', () => {
    const { store, file } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: ['1', '2', '3', '4'].map(item)
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('close', undefined)

    const previous = new DatabaseSync(file)
    try {
      previous.exec(`
        DROP TABLE local_members;
        DROP TABLE local_items;
        DROP TABLE local_folders;
        CREATE TABLE local_items (
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          workId TEXT NOT NULL REFERENCES works(id), firstSeen INTEGER NOT NULL,
          PRIMARY KEY(accountId,workId)
        );
        CREATE INDEX local_items_work ON local_items(workId);
        CREATE TABLE local_folders (
          id INTEGER PRIMARY KEY, accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          title TEXT NOT NULL, UNIQUE(accountId,title), UNIQUE(accountId,id)
        );
        CREATE TABLE local_members (
          accountId TEXT NOT NULL, folderId INTEGER NOT NULL, workId TEXT NOT NULL,
          PRIMARY KEY(accountId,folderId,workId),
          FOREIGN KEY(accountId,folderId) REFERENCES local_folders(accountId,id) ON DELETE CASCADE,
          FOREIGN KEY(accountId,workId) REFERENCES local_items(accountId,workId) ON DELETE CASCADE
        );
        CREATE INDEX local_members_work ON local_members(accountId,workId);
        INSERT INTO local_folders VALUES(1,'a','回看'),(2,'b','回看'),(3,'b','另一个夹'),(4,'a','空夹');
        INSERT INTO local_items VALUES('a','1',100),('a','2',200),('b','2',300),('b','3',400),('a','4',500);
        INSERT INTO local_members VALUES('a',1,'1'),('a',1,'2'),('b',2,'2'),('b',2,'3'),('b',3,'2');
        DELETE FROM account_items WHERE workId='4';
      `)
    } finally {
      previous.close()
    }

    const reopened = new Store(file)
    stores.push(reopened)
    const local = { ...query, accountId: 'b', source: 'local' as const }
    const ids = (folderId: string) =>
      reopened
        .call('query', { ...local, folderId })
        .items.map(({ id }) => id)
        .sort()
    expect(ids('1')).toEqual(['1', '2', '3'])
    expect(ids('3')).toEqual(['2'])
    expect(ids('4')).toEqual([])
    expect(reopened.call('localFolders', { accountId: 'b' })).toHaveLength(3)
    expect(reopened.call('query', local).total).toBe(3)

    const folder = join(dirname(file), 'backups')
    const files = readdirSync(folder)
    expect(files).toEqual([expect.stringMatching(/^before-shared-local-library-/)])
    const snapshot = new DatabaseSync(join(folder, files[0]!), { readOnly: true })
    try {
      expect(snapshot.prepare('SELECT * FROM local_items WHERE workId=?').all('2')).toEqual([
        { accountId: 'a', workId: '2', firstSeen: 200 },
        { accountId: 'b', workId: '2', firstSeen: 300 }
      ])
      expect(snapshot.prepare("SELECT 1 FROM local_items WHERE workId='4'").get()).toBeDefined()
    } finally {
      snapshot.close()
    }
    const migrated = new DatabaseSync(file, { readOnly: true })
    try {
      expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(migrated.prepare("SELECT firstSeen FROM local_items WHERE workId='2'").get()?.firstSeen).toBe(
        200
      )
      expect(migrated.prepare("SELECT 1 FROM works WHERE id='4'").get()).toBeUndefined()
    } finally {
      migrated.close()
    }

    reopened.call('removeAccount', { accountId: 'a' })
    expect(ids('1')).toEqual(['1', '2', '3'])
    expect(ids('3')).toEqual(['2'])
    expect(reopened.call('query', { ...query, accountId: 'b' }).total).toBe(0)
    reopened.call('close', undefined)
    const restarted = new Store(file)
    stores.push(restarted)
    expect(restarted.call('query', local).total).toBe(3)
    expect(readdirSync(folder)).toEqual(files)
  })
  it('rolls back a partially failing local deletion without removing another account data', () => {
    const { store, file } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('1'), item('2')],
      cursor: '20',
      hasMore: true
    })
    const raw = new DatabaseSync(file)
    raw.exec(
      "CREATE TRIGGER fail_local_delete BEFORE DELETE ON account_items WHEN OLD.workId='2' BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END;"
    )
    raw.close()
    expect(() => store.call('deleteLocal', { accountId: 'a', workIds: ['1', '2'] })).toThrow(
      /fixture storage failure/
    )
    expect(store.call('query', query).total).toBe(2)
    expect(store.call('checkpoint', { accountId: 'a' })?.cursor).toBe('20')
  })
  it('queries and selects a 50,000-row library with bounded result pages', () => {
    const { store } = setup(),
      items = Array.from({ length: 50000 }, (_, i) => ({
        ...item(String(100000 + i)),
        title: `第${i}条${i % 10 === 0 ? '旅行' : '日常'}`,
        publishedAt: +new Date(2020 + (i % 6), i % 12, 1) / 1000,
        mediaType: i % 2 ? ('gallery' as const) : ('video' as const)
      }))
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    const times: number[] = []
    let first = 0
    for (let i = 0; i < 30; i++) {
      const begin = performance.now()
      const page = store.call('query', {
        ...query,
        search: i % 3 === 0 ? '旅行' : '',
        year: i % 3 === 1 ? 2024 : null,
        month: i % 3 === 1 ? 5 : null,
        sort: i % 2 ? 'collected' : 'published'
      })
      const elapsed = performance.now() - begin
      if (i === 0) first = elapsed
      times.push(elapsed)
      expect(page.items.length).toBeLessThanOrEqual(60)
    }
    for (const sort of ['published', 'collected'] as const) {
      const filter = { ...query, search: '旅行', sort }
      const expected = Array.from({ length: 50 }, (_, i) =>
        store.call('query', { ...filter, offset: i * 100, limit: 100 }).items.map((w) => w.id)
      ).flat()
      expect(store.call('matchingIds', filter)).toEqual(expected)
      expect(expected).toHaveLength(5000)
    }
    console.log(
      '50k SQLite benchmark:',
      JSON.stringify({
        firstQueryMs: Math.round(first),
        p95Ms: Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!),
        samples: times.length
      })
    )
  }, 20000)
})

it('preserves an interrupted head and deep cursor when switching to downward collection without a schema upgrade', () => {
  const { store } = setup()
  store.call('savePage', {
    accountId: 'a',
    remoteId: 'remote-a',
    items: [item()],
    cursor: '999',
    hasMore: true
  })
  let task = store.call('startCollection', { accountId: 'a', id: 'head-direction', mode: 'incremental' })
  store.call('saveCollectionPage', {
    accountId: 'a',
    taskId: task.id,
    remoteId: 'remote-a',
    requestCursor: '0',
    items: [item('456')],
    cursor: '5',
    hasMore: true
  })
  store.call('updateCollection', { accountId: 'a', taskId: task.id, status: 'stopped', reason: 'stop' })
  task = store.call('updateCollection', {
    accountId: 'a',
    taskId: task.id,
    status: 'running',
    reason: null,
    mode: 'update'
  })
  expect(task).toMatchObject({ phase: 'head', cursor: '5', backfillCursor: '999', mode: 'update' })
  task = store.call('saveCollectionPage', {
    accountId: 'a',
    taskId: task.id,
    remoteId: 'remote-a',
    requestCursor: '5',
    items: [],
    cursor: '0',
    hasMore: false
  })
  expect(task).toMatchObject({ phase: 'backfill', cursor: '999', status: 'running' })
  expect(store.call('checkpoint', { accountId: 'a' })).toMatchObject({ cursor: '999', hasMore: true })
  expect(store.call('query', query).total).toBe(2)
})

it('backfills platform like order in page order, resumes after restart and moves newer likes to the front', () => {
  const { file, store } = setup()
  const account = { accountId: 'a', remoteId: 'remote-a' }
  const liked = { ...query, sort: 'liked' as const }
  store.call('savePage', {
    ...account,
    items: [item('99'), item('7'), item('2'), item('8')],
    cursor: '0',
    hasMore: false
  })
  expect(store.call('query', liked).unrankedLikes).toBe(4)
  const task = store.call('startCollection', { accountId: 'a', id: 'rank', mode: 'full' })
  store.call('saveCollectionPage', {
    ...account,
    taskId: task.id,
    requestCursor: '0',
    items: [item('7'), item('2')],
    cursor: '10',
    hasMore: true
  })
  store.call('close', undefined)
  const resumed = new Store(file)
  stores.push(resumed)
  resumed.call('updateCollection', { accountId: 'a', taskId: task.id, status: 'running', reason: null })
  resumed.call('saveCollectionPage', {
    ...account,
    taskId: task.id,
    requestCursor: '10',
    items: [item('8'), item('2')],
    cursor: '0',
    hasMore: false
  })
  expect(resumed.call('query', liked).items.map((work) => work.id)).toEqual(['7', '2', '8', '99'])
  expect(resumed.call('query', liked).unrankedLikes).toBe(1)
  expect(resumed.call('query', { ...liked, offset: 1, limit: 2 }).items.map((work) => work.id)).toEqual([
    '2',
    '8'
  ])
  const head = resumed.call('startCollection', { accountId: 'a', id: 'head', mode: 'incremental' })
  resumed.call('saveCollectionPage', {
    ...account,
    taskId: head.id,
    requestCursor: '0',
    items: [item('8'), item('7')],
    cursor: '0',
    hasMore: false
  })
  expect(resumed.call('matchingIds', liked)).toEqual(['8', '7', '2', '99'])
  expect(resumed.call('matchingIds', { ...liked, excludeIds: ['8', '2'] })).toEqual(['7', '99'])
  const queue = resumed.call('queueCreate', {
    accountId: 'a',
    mode: 'sequence',
    source: { type: 'ids', ids: ['99', '2', '7', '8'], sort: 'liked' }
  })
  expect(queue.work.id).toBe('8')
  expect(queue.next?.id).toBe('7')
})
