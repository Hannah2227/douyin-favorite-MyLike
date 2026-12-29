import { migrationBackup } from '../../src/main/storage/migration-backup'
import { historicalBackup, removeLikes } from '../helpers/storage-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../../src/main/storage/database'
import { writeMobileLibrary } from '../../src/main/storage/mobile-library'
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
function readExport(store: Store, accountId: string, source: 'favorites' | 'likes' = 'likes') {
  let text = ''
  const result = writeMobileLibrary(store['db'], accountId, source, (chunk) => {
    text += chunk
  })
  expect(result.bytes).toBe(Buffer.byteLength(text))
  return { ...result, text }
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
    const { text, count } = readExport(store, 'a')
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
    await expect(saveMobileLibrary(target, dirname(file), vi.fn(), vi.fn())).rejects.toMatchObject({
      code: 'EXPORT_LOCATION'
    })
    expect(readdirSync(dirname(file))).not.toContain('export.json')
  })

  it('streams chunks without truncating or publishing an interrupted file', async () => {
    const { store, file } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: Array.from({ length: 1300 }, (_, i) => ({ ...item(String(i)), title: '内容 " 😀'.repeat(20) })),
      cursor: '0',
      hasMore: false
    })
    const chunks: string[] = []
    const result = writeMobileLibrary(store['db'], 'a', 'likes', (chunk) => chunks.push(chunk))
    expect(result.count).toBe(1300)
    expect(chunks.length).toBeGreaterThan(2)
    expect(JSON.parse(chunks.join('')).items).toHaveLength(1300)
    const target = join(dirname(file), 'existing.json')
    writeFileSync(target, 'old')
    await expect(
      saveMobileLibrary(
        target,
        mkdtempSync(join(dirname(file), 'data-')),
        async (fd) => {
          writeFileSync(fd, chunks[0]!)
          throw new Error('write interrupted')
        },
        (fn) => fn()
      )
    ).rejects.toMatchObject({ code: 'EXPORT_WRITE_FAILED' })
    expect(readFileSync(target, 'utf8')).toBe('old')
    expect(readdirSync(dirname(file)).some((f) => f.endsWith('.tmp'))).toBe(false)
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

    const { text, count } = readExport(store, 'a', 'favorites')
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
    const other = JSON.parse(readExport(store, 'b', 'favorites').text)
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
    removeLikes(store, ['1', '3'])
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
  it('reuses aggregates but refreshes daily previews, covers, folder counts and external edits', () => {
    const { store, file } = setup()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2024, 1, 28, 12))
    const a = { accountId: 'a' }
    const bound = { ...a, remoteId: 'remote-a' }
    const overview = () => store.call('libraryOverview', a)
    store.call('savePage', {
      ...bound,
      cursor: '0',
      hasMore: false,
      items: [
        { ...item('1'), publishedAt: new Date(2020, 1, 29, 23, 59).getTime() / 1000 },
        { ...item('2'), publishedAt: new Date(2021, 2, 1).getTime() / 1000 },
        { ...item('3'), publishedAt: 0 }
      ]
    })
    const spy = vi.spyOn(store['db'], 'prepare')
    const aggregates = () => spy.mock.calls.filter(([sql]) => sql.includes('GROUP BY nickname')).length
    expect(overview().anniversary.items).toEqual([])
    vi.setSystemTime(new Date(2024, 1, 29, 12))
    expect(overview().anniversary.items.map((w) => w.id)).toEqual(['1'])
    const coverUrl = 'https://fixture.douyinpic.com/new.jpg'
    store.call('workCover', { ...a, workId: '1', coverUrl })
    expect(overview().anniversary.items[0]?.coverUrl).toBe(coverUrl)
    expect(overview().years.at(-1)).toEqual({ year: null, count: 1 })
    expect(aggregates()).toBe(1)
    store.call('favoriteRememberFolder', {
      ...bound,
      folder: { id: '4', title: 'test', remoteCount: 0, localCount: 0 }
    })
    expect(overview().folders).toBe(1)
    const db = new DatabaseSync(file)
    try {
      db.exec("UPDATE works SET author='changed'")
    } finally {
      db.close()
    }
    expect(overview().authors).toEqual([{ nickname: 'changed', count: 3 }])
    expect(aggregates()).toBe(3)
  })
  it('groups activity by local publication month and opens exact dates without matching titles', () => {
    const { store } = setup()
    const date = new Date(2024, 1, 29).getTime() / 1000
    const midnight = new Date(2024, 2, 1).getTime() / 1000
    const save = (items: ReturnType<typeof item>[]) =>
      store.call('savePage', { accountId: 'a', remoteId: 'remote-a', cursor: '0', hasMore: false, items })
    save([
      { ...item('1'), publishedAt: date },
      { ...item('2'), publishedAt: midnight - 1 },
      { ...item('3'), publishedAt: midnight, title: '2024/02/29' }
    ])
    const overview = () => store.call('libraryOverview', { accountId: 'a' })
    const february = () => overview().months.find((m) => m.month === 2)?.count
    expect(february()).toBe(2)
    expect(overview().months.find((m) => m.month === 3)?.count).toBe(1)
    const search = '2024/02/29'
    expect(store.call('query', { ...query, search }).total).toBe(3)
    expect(store.call('matchingIds', { ...query, search, publicationOnly: true }).sort()).toEqual(['1', '2'])
    save([{ ...item('1'), publishedAt: midnight }])
    expect(february()).toBe(1)
    removeLikes(store, ['2'])
    expect(february()).toBeUndefined()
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
    expect(ids('2024/11/*')).toEqual(['1'])
    expect(ids('*/*/29')).toEqual(['2'])
    expect(ids('*/2/29')).toEqual(['2'])
    expect(ids('2023/2/29')).toEqual([])
    expect(ids('2024/2/30')).toEqual(['3'])
    expect(ids('2024/11')).toEqual(['3'])
    expect(ids('2024年11月30日')).toEqual([])
    expect(ids('文案')).toEqual(['3'])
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
  it('rotates only validated automatic migration snapshots and keeps historical files', () => {
    const { store, file } = setup()
    const folder = join(dirname(file), 'backups')
    const history = historicalBackup(store)
    const original = readFileSync(join(folder, history.fileName))
    migrationBackup(store['db'], file, 'before-v6')
    const previous = readdirSync(folder)
    expect(previous).toHaveLength(2)
    const broken = new DatabaseSync(':memory:')
    broken.close()
    expect(() => migrationBackup(broken, file, 'before-v7')).toThrow()
    expect(readdirSync(folder)).toEqual(previous)
    migrationBackup(store['db'], file, 'before-v7')
    expect(readdirSync(folder)).toHaveLength(2)
    expect(readdirSync(folder)).toContainEqual(expect.stringMatching(/^before-v7-.*\.auto\.sqlite$/))
    expect(readFileSync(join(folder, history.fileName)).equals(original)).toBe(true)
  })
  it('selects the full filtered set and preserves that snapshot while new content arrives without exporting IDs', () => {
    const { store, file } = setup(),
      items = Array.from({ length: 250 }, (_, i) => item(String(i + 1000)))
    const base = { accountId: 'a', remoteId: 'remote-a', cursor: '1', hasMore: true }
    store.call('savePage', { ...base, items })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', { ...base, accountId: 'b', remoteId: 'remote-b', items: [items[0]!] })
    expect(store.call('query', query).items).toHaveLength(60)
    const initial = store.call('query', query)
    const token = store.call('selectionStart', { ...query, total: 250 })
    const selection = { token, count: 249, excludeIds: ['1000'] }
    store.call('savePage', { ...base, items: [item('9999')] })
    store.call('savePage', { ...base, items: [{ ...items[1]!, publishedAt: 2000000000 }] })
    const frozen = store.call('query', { ...query, selectionToken: token })
    expect(frozen.total).toBe(250)
    expect(frozen.items.map((w) => w.id)).toEqual(initial.items.map((w) => w.id))
    const ids = store.call('matchingIds', { ...query, selection })
    expect(ids).toHaveLength(100)
    expect(ids).not.toContain('9999')
    expect(ids).not.toContain('1000')
    expect(() => store.call('matchingIds', { ...query, accountId: 'b', selection })).toThrow()
    expect(
      store.call('localAdd', { accountId: 'a', selection, workIds: [], folderIds: [], newFolder: '测试' })
    ).toEqual({ count: 249 })
    expect(store.call('localStatus', { accountId: 'a', workId: '9999' }).inLibrary).toBe(false)
    const source = { type: 'selection' as const, source: 'likes' as const, selection }
    expect(store.call('queueMonths', { accountId: 'a', source }).total).toBe(249)
    expect(store.call('queueCreate', { accountId: 'a', source, mode: 'shuffle' }).total).toBe(249)
    store.call('selectionEnd', { accountId: 'a', token })
    expect(() => store.call('matchingIds', { ...query, selection })).toThrow()
    expect(store['db'].prepare('SELECT count(*) AS n FROM temp.batch_snapshot').get()?.n).toBe(0)
    expect(readdirSync(dirname(file))).not.toContain('backups')
  })
  it.each(['likes', 'favorites'] as const)(
    'never substitutes a later %s target for a missing selected work',
    (source) => {
      const { store } = setup()
      const items = Array.from({ length: 104 }, (_, i) => item(String(i + 1000)))
      const owner = { accountId: 'a', remoteId: 'remote-a' }
      store.call('savePage', { ...owner, items, cursor: '0', hasMore: false })
      if (source === 'favorites') {
        for (const work of items) store.call('favoriteConfirm', { ...owner, work })
      }
      const filter = { ...query, source }
      const token = store.call('selectionStart', { ...filter, total: 104 })
      const selection = { token, excludeIds: ['1103'], count: 103 }
      const ids = store.call('matchingIds', { ...filter, selection })
      expect(ids).toHaveLength(100)
      expect(ids[0]).toBe('1102')
      const scope = { accountId: 'a', taskId: 'remove', workId: ids[0]! }
      store.call('unlikeCreate', {
        accountId: 'a',
        id: scope.taskId,
        mode: 'single',
        source,
        workIds: [scope.workId]
      })
      store.call('unlikeReserve', scope)
      store.call('unlikeFinish', { ...scope, status: 'success', reason: null, errorCode: null })
      expect(() => store.call('matchingIds', { ...filter, selection })).toThrow(/重新选择/)
      expect(() => store.call('matchingIds', { ...filter, selectedIds: items.map((w) => w.id) })).toThrow(
        /重新选择/
      )
    }
  )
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
    removeLikes(
      store,
      ids.filter((id) => id !== chosen[0])
    )
    expect(store.call('query', query).total).toBe(0)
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
    store.call('localAdd', { accountId: 'a', workIds: ['1', '2'], folderIds: [], newFolder: 'fixture' })
    const raw = new DatabaseSync(file)
    raw.exec(
      "CREATE TRIGGER fail_local_delete BEFORE DELETE ON local_items WHEN OLD.workId='2' BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END;"
    )
    raw.close()
    expect(() => store.call('localRemove', { accountId: 'a', workIds: ['1', '2'] })).toThrow(
      /fixture storage failure/
    )
    expect(store.call('query', query).total).toBe(2)
    expect(store.call('query', { ...query, source: 'local' }).total).toBe(2)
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
