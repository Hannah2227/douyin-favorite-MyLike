// 纯逻辑自测：解析、导出、存储、筛选（不需要 electron）
// 用法: node tools/selftest.js
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')
const { parseFeed } = require('../../src/main/kuaishou/parse')
const { buildCsv, buildJson } = require('../../src/main/kuaishou/export')
const { Store } = require('../../src/main/kuaishou/store')
const { RuntimeLog, translate, MESSAGE_MAX, DEFAULT_LIMIT } = require('../../src/main/kuaishou/api/events')
const {
  queryPage,
  buildOverview,
  buildAnniversary,
  queueMonthsFor
} = require('../../src/main/kuaishou/api/shapes')

const results = []
const ok = (name, fn) => {
  try {
    fn()
    results.push(['PASS', name])
  } catch (e) {
    results.push(['FAIL', name + ' :: ' + e.message])
  }
}

const liveFeed = {
  type: 1,
  tags: [{ name: '美食' }, { name: '爆炒' }],
  author: { id: 'auth1', name: '测试作者', headerUrl: 'https://x/a.jpg' },
  photo: {
    id: 'photo1',
    caption: '  换行\n测试  标题 ',
    duration: 17333,
    timestamp: 1791986980896,
    coverUrl: 'https://x/c.jpg',
    expTag: 'exp123',
    likeCount: 100,
    viewCount: 2000,
    collectCount: 3,
    manifest: { adaptationSet: [{ representation: [{ id: 1, url: 'https://x/h264.mp4' }] }] },
    manifestH265: { adaptationSet: [{ representation: [{ id: 9, url: 'https://x/h265.mp4' }] }] },
    photoUrls: [{ url: 'https://x/p1.jpg' }]
  }
}

const albumFeed = {
  type: 2,
  tags: [],
  author: { id: 'auth2', name: '图集作者' },
  photo: {
    id: 'album1',
    caption: '三张图',
    duration: 0,
    timestamp: 1791000000000,
    coverUrl: '',
    manifest: null,
    manifestH265: null,
    photoUrls: [{ url: 'https://x/1.jpg' }, { url: 'https://x/2.jpg' }, { url: 'https://x/3.jpg' }]
  }
}

ok('解析视频：优先 H.264 而非 H.265', () => {
  const it = parseFeed(liveFeed)
  assert.strictEqual(it.videoUrl, 'https://x/h264.mp4')
  assert.strictEqual(it.kind, 'video')
  assert.strictEqual(it.id, 'photo1')
  assert.strictEqual(it.authorName, '测试作者')
  assert.strictEqual(it.caption, '换行 测试 标题')
  assert.deepStrictEqual(it.tags, ['美食', '爆炒'])
  assert.strictEqual(it.expTag, 'exp123')
})

ok('解析图集：无视频流时归为 album 并保留图片', () => {
  const it = parseFeed(albumFeed)
  assert.strictEqual(it.kind, 'album')
  assert.strictEqual(it.videoUrl, '')
  assert.strictEqual(it.images.length, 3)
  assert.strictEqual(it.coverUrl, 'https://x/1.jpg')
})

ok('CSV：表头、BOM、逗号与引号转义', () => {
  const csv = buildCsv([{ ...parseFeed(liveFeed), caption: 'a,b"c' }])
  assert.ok(csv.startsWith('\ufeff'))
  const lines = csv.split('\r\n')
  assert.strictEqual(lines.length, 2)
  assert.ok(lines[0].includes('作品ID'))
  assert.ok(lines[1].includes('"a,b""c"'))
})

ok('JSON 导出：包含 count 与 items', () => {
  const j = JSON.parse(buildJson([parseFeed(liveFeed)]))
  assert.strictEqual(j.count, 1)
  assert.strictEqual(j.items[0].id, 'photo1')
})

ok('存储：去重合并、按 ID 更新、取消点赞标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksfav-'))
  const s = new Store(path.join(dir, 'data'))
  const r1 = s.upsertMany([parseFeed(liveFeed), parseFeed(albumFeed)])
  assert.deepStrictEqual([r1.added, r1.updated], [2, 0])
  const r2 = s.upsertMany([parseFeed(liveFeed)])
  assert.deepStrictEqual([r2.added, r2.updated], [0, 1])
  assert.strictEqual(s.items.length, 2)
  assert.strictEqual(s.stats().total, 2)
  assert.strictEqual(s.stats().videos, 1)
  assert.strictEqual(s.stats().albums, 1)
  assert.strictEqual(s.markUnliked(['photo1']), 1)
  assert.strictEqual(s.byId.get('photo1').liked, false)
  // 重新加载，验证落盘
  const s2 = new Store(path.join(dir, 'data'))
  assert.strictEqual(s2.items.length, 2)
  assert.strictEqual(s2.byId.get('photo1').liked, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

ok('存储：喜欢列表不写入/覆盖收藏数，旧数据里的假 0 会被清理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksfav-'))
  const s = new Store(path.join(dir, 'data'))
  s.upsertMany([parseFeed(liveFeed)], 'likes')
  const liked = s.byId.get('photo1')
  assert.strictEqual('collectCount' in liked, false, '喜欢列表的 collectCount 不应落盘')
  assert.strictEqual(liked.likeCount, 100, '点赞数仍正常保留')
  const favFeed = { ...liveFeed, photo: { ...liveFeed.photo, collectCount: 260, likeCount: 120 } }
  s.upsertMany([parseFeed(favFeed)], 'favorites')
  assert.strictEqual(s.byId.get('photo1').collectCount, 260)
  // 再次从喜欢列表刷到同一条（collectCount 会回到 0），不能覆盖收藏列表拿到的真实收藏数
  s.upsertMany([parseFeed(liveFeed)], 'likes')
  assert.strictEqual(s.byId.get('photo1').collectCount, 260)
  assert.strictEqual(s.byId.get('photo1').collected, true)
  s.save()
  // 旧数据：非收藏条目带 collectCount:0，加载时自动清理并落盘；收藏条目保留
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'items.json'), 'utf8'))
  const old = raw.filter((it) => it.id === 'photo1')
  old.push({
    id: 'old1',
    caption: 'c',
    authorName: 'a',
    kind: 'video',
    publishedAt: 1,
    liked: true,
    collected: false,
    collectCount: 0
  })
  old.push({
    id: 'oldfav',
    caption: 'c',
    authorName: 'a',
    kind: 'video',
    publishedAt: 1,
    collected: true,
    collectCount: 7
  })
  fs.writeFileSync(path.join(dir, 'data', 'items.json'), JSON.stringify(old))
  const s2 = new Store(path.join(dir, 'data'))
  assert.strictEqual('collectCount' in s2.byId.get('old1'), false)
  assert.strictEqual(s2.byId.get('oldfav').collectCount, 7)
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'items.json'), 'utf8'))
  assert.strictEqual('collectCount' in persisted.find((it) => it.id === 'old1'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

ok('存储：批量写入评论数并落盘（只更新已有条目）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksfav-'))
  const s = new Store(path.join(dir, 'data'))
  s.upsertMany([parseFeed(liveFeed)], 'likes')
  assert.strictEqual(s.setCommentCounts({ photo1: 10879, unknown: 9, bad: -1 }), 1)
  assert.strictEqual(s.byId.get('photo1').commentCount, 10879)
  assert.strictEqual(s.byId.has('unknown'), false)
  assert.strictEqual(s.markCommentUnavailable(['photo1', 'photo2']), 0)
  const s2 = new Store(path.join(dir, 'data'))
  assert.strictEqual(s2.byId.get('photo1').commentCount, 10879)
  // 没有评论数的条目可标记为已查询且不覆盖已有计数
  s2.upsertMany([parseFeed(albumFeed)], 'likes')
  assert.strictEqual(s2.markCommentUnavailable(['album1', 'album1']), 1)
  assert.strictEqual(s2.byId.get('album1').commentUnavailable, true)
  const s3 = new Store(path.join(dir, 'data'))
  assert.strictEqual(s3.byId.get('album1').commentUnavailable, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

ok('存储：损坏文件不致命，会自动备份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksfav-'))
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'items.json'), '{broken json')
  const s = new Store(path.join(dir, 'data'))
  assert.strictEqual(s.items.length, 0)
  const files = fs.readdirSync(path.join(dir, 'data'))
  assert.ok(files.some((f) => f.includes('.broken-')))
  fs.rmSync(dir, { recursive: true, force: true })
})

ok('查询：年份候选不随年份筛选收缩（否则选中后切不回去）', () => {
  const at = (y, m) => new Date(y, (m || 1) - 1, 15).getTime()
  const items = [
    { id: 'a', caption: 'a', authorName: 'x', kind: 'video', publishedAt: at(2026), liked: true },
    { id: 'b', caption: 'b', authorName: 'y', kind: 'video', publishedAt: at(2021, 6), liked: true },
    { id: 'c', caption: 'c', authorName: 'z', kind: 'album', publishedAt: at(2019, 3), liked: true },
    {
      id: 'd',
      caption: 'd',
      authorName: 'w',
      kind: 'video',
      publishedAt: at(2019, 4),
      liked: false,
      collected: true
    }
  ]
  const all = queryPage(items, { source: 'likes' }, 0, 60)
  assert.deepStrictEqual(all.years, [2026, 2021, 2019])
  assert.strictEqual(all.total, 3)

  // 选中 2019 后，候选年份必须还是三个
  const y2019 = queryPage(items, { source: 'likes', year: 2019 }, 0, 60)
  assert.deepStrictEqual(y2019.years, [2026, 2021, 2019], '选中某一年后其他年份不能消失')
  assert.strictEqual(y2019.total, 1)

  // 月份、类型、关键词都不该影响年份候选
  const narrowed = queryPage(
    items,
    { source: 'likes', year: 2019, month: 3, mediaType: 'gallery', search: 'c' },
    0,
    60
  )
  assert.deepStrictEqual(narrowed.years, [2026, 2021, 2019])
  assert.strictEqual(narrowed.total, 1)

  // 收藏来源只看收藏过的作品
  const favs = queryPage(items, { source: 'favorites' }, 0, 60)
  assert.deepStrictEqual(favs.years, [2019])
  assert.strictEqual(favs.total, 1)
})

// 运行记录：形状不对会让「连接与任务」页整窗空白，必须逐字段卡住
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

ok('运行记录：每条都能被 new Date(time).toISOString() 安全处理', () => {
  const log = new RuntimeLog()
  const samples = [
    { type: 'login-required', at: 1791986980896 },
    { type: 'signature-ready', apiPath: '/rest/v/feed/liked', at: 1791986981000 },
    { type: 'collect-start', feed: 'likes', profile: 'https://x/profile/abc', at: 1791986982000 },
    {
      type: 'collect-progress',
      feed: 'likes',
      pageNo: 3,
      got: 20,
      total: 40,
      elapsedSec: 12,
      at: 1791986983000
    },
    { type: 'risk-control', pageNo: 9, at: 1791986984000 },
    {
      type: 'collect-done',
      feed: 'likes',
      pageNo: 5,
      total: 98,
      added: 98,
      reason: 'end-of-list',
      at: 1791986985000
    }
  ]
  for (const evt of samples) {
    const record = log.push(evt)
    assert.ok(record, `事件未写入：${evt.type}`)
    assert.match(record.id, UUID_RE)
    assert.strictEqual(typeof record.time, 'number')
    assert.ok(Number.isInteger(record.time) && record.time > 0)
    assert.ok(typeof record.kind === 'string' && record.kind.length > 0)
    assert.ok(typeof record.message === 'string' && record.message.length > 0)
    assert.ok(record.message.length <= MESSAGE_MAX)
    // 渲染层真的会这么干：time 不是数字就直接抛 RangeError
    assert.strictEqual(new Date(record.time).toISOString().length > 0, true)
  }
  assert.strictEqual(log.list().length, samples.length)
})

ok('运行记录：空/未知事件不写入，超长消息被截断', () => {
  const log = new RuntimeLog()
  assert.strictEqual(log.push(null), null)
  assert.strictEqual(log.push({}), null)
  assert.strictEqual(translate({ type: 'something-new' }), null)
  const long = log.push({ type: 'collect-error', reason: 'parse-failed', raw: 'x'.repeat(2000) })
  assert.ok(long.message.length <= MESSAGE_MAX)
})

ok('运行记录：10 秒内相同异常合并，容量上限生效', () => {
  const log = new RuntimeLog()
  const t0 = 1791986980000
  assert.ok(log.push({ type: 'risk-control', pageNo: 1, at: t0 }))
  assert.strictEqual(log.push({ type: 'risk-control', pageNo: 1, at: t0 + 3000 }), null)
  assert.ok(log.push({ type: 'risk-control', pageNo: 1, at: t0 + 20000 }))
  assert.strictEqual(log.list().length, 2)
  for (let i = 0; i < DEFAULT_LIMIT + 20; i += 1) {
    log.push({
      type: 'collect-progress',
      feed: 'likes',
      pageNo: i + 1,
      got: 1,
      total: i + 1,
      at: t0 + 60000 + i * 20000
    })
  }
  assert.strictEqual(log.list().length, DEFAULT_LIMIT)
  assert.ok(log.list().every((r) => new Date(r.time).toISOString()))
})

ok('运行记录：确认触底标记为 end，取消不进入异常', () => {
  const log = new RuntimeLog()
  const done = log.push({
    type: 'collect-done',
    feed: 'likes',
    pageNo: 2,
    total: 40,
    added: 40,
    reason: 'end-of-list',
    at: 1791986980000
  })
  assert.strictEqual(done.code, 'END_CONFIRMED')
  assert.ok(done.message.includes('正常完成') && done.message.includes('末尾'))
  const stopped = log.push({
    type: 'collect-stopped',
    feed: 'favorites',
    pageNo: 2,
    total: 40,
    at: 1791986990000
  })
  assert.strictEqual(stopped.code, 'CANCELLED')
  assert.strictEqual(translate({ type: 'collect-stopped' }).kind, 'task')
})

ok('查询（新版契约）：作者精确匹配、往年日期搜索、未知年份与点赞排序', () => {
  const at = (y, m, d) => new Date(y, m - 1, d).getTime()
  const items = [
    {
      id: 'a',
      caption: '海边',
      authorName: '作者甲',
      kind: 'video',
      publishedAt: at(2025, 12, 20),
      liked: true,
      likedAt: 10
    },
    {
      id: 'b',
      caption: '山',
      authorName: '作者甲 ',
      kind: 'video',
      publishedAt: at(2024, 12, 20),
      liked: true,
      likedAt: 30
    },
    {
      id: 'c',
      caption: '旧',
      authorName: '作者乙',
      kind: 'album',
      publishedAt: at(1999, 5, 1),
      liked: true,
      likedAt: 20
    },
    {
      id: 'd',
      caption: '收藏',
      authorName: '作者丙',
      kind: 'video',
      publishedAt: at(2023, 1, 1),
      liked: false,
      collected: true,
      collectedAt: 50
    }
  ]
  assert.strictEqual(queryPage(items, { source: 'likes', author: '作者甲' }, 0, 60).total, 2)
  assert.strictEqual(queryPage(items, { source: 'likes', year: 'unknown' }, 0, 60).total, 1)
  const date = queryPage(
    items,
    { source: 'likes', search: '*/12/20', pastPublicationBeforeYear: 2026 },
    0,
    60
  )
  assert.deepStrictEqual(
    date.items.map((i) => i.id),
    ['a', 'b']
  )
  const liked = queryPage(items, { source: 'likes', sort: 'liked' }, 0, 60)
  assert.deepStrictEqual(
    liked.items.map((i) => i.id),
    ['b', 'c', 'a']
  )
})

ok('总览（新版契约）：月份、作者榜、往年今日与随机播放年月统计', () => {
  const now = new Date(2026, 11, 20)
  const at = (y, m, d) => new Date(y, m - 1, d).getTime()
  const items = [
    { id: 'a', caption: 'a', authorName: '甲', kind: 'video', publishedAt: at(2025, 12, 20), liked: true },
    { id: 'b', caption: 'b', authorName: '甲', kind: 'video', publishedAt: at(2024, 12, 20), liked: true },
    { id: 'c', caption: 'c', authorName: '乙', kind: 'album', publishedAt: at(2026, 11, 30), liked: true },
    { id: 'd', caption: 'd', authorName: '丙', kind: 'video', publishedAt: at(2026, 12, 20), liked: true },
    {
      id: 'e',
      caption: 'e',
      authorName: '丙',
      kind: 'video',
      publishedAt: at(2023, 1, 1),
      liked: false,
      collected: true
    }
  ]
  const overview = buildOverview(items, 'ks-local', 1)
  assert.strictEqual(overview.total, 5)
  assert.strictEqual(overview.likes, 4)
  assert.strictEqual(overview.favorites, 1)
  assert.strictEqual(overview.overlap, 0)
  assert.strictEqual(overview.authors[0].nickname, '甲')
  assert.strictEqual(overview.authors[0].count, 2)
  assert.strictEqual(overview.months.length, 4)
  assert.ok(overview.months.some((m) => m.year === 2025 && m.month === 12 && m.count === 1))
  const anniversary = buildAnniversary(items, now)
  assert.strictEqual(anniversary.search, '*/12/20')
  assert.strictEqual(anniversary.beforeYear, 2026)
  assert.deepStrictEqual(
    anniversary.items.map((i) => i.id),
    ['a', 'b']
  )
  const queueMonths = queueMonthsFor(items)
  assert.strictEqual(queueMonths.total, 5)
  assert.strictEqual(queueMonths.months.length, 5)
  assert.deepStrictEqual(queueMonths.months[0], { key: 202301, count: 1 })
})

ok('查询（互动数据）：按点赞数 / 评论数 / 收藏数排序，缺失值排最后', () => {
  const at = (y, m, d) => new Date(y, m - 1, d).getTime()
  const items = [
    {
      id: 'a',
      caption: 'a',
      authorName: '甲',
      kind: 'video',
      publishedAt: at(2024, 1, 1),
      liked: true,
      likeCount: 12,
      commentCount: 2,
      collectCount: 5
    },
    {
      id: 'b',
      caption: 'b',
      authorName: '乙',
      kind: 'video',
      publishedAt: at(2024, 2, 1),
      liked: true,
      likeCount: 300,
      commentCount: 0,
      collectCount: 1
    },
    {
      id: 'c',
      caption: 'c',
      authorName: '丙',
      kind: 'album',
      publishedAt: at(2024, 3, 1),
      liked: true,
      collectCount: 0
    },
    {
      id: 'd',
      caption: 'd',
      authorName: '丁',
      kind: 'video',
      publishedAt: at(2024, 4, 1),
      liked: true,
      likeCount: 80,
      commentCount: 9,
      collectCount: 30
    }
  ]
  const ids = (sort, order) =>
    queryPage(items, { source: 'likes', sort, ...(order ? { order } : {}) }, 0, 60).items.map((w) => w.id)
  assert.deepStrictEqual(ids('likeCount'), ['b', 'd', 'a', 'c'])
  assert.deepStrictEqual(ids('commentCount'), ['d', 'a', 'b', 'c'])
  assert.deepStrictEqual(ids('collectCount'), ['d', 'a', 'b', 'c'])
  // 正序：从小到大，缺失值仍排最后
  assert.deepStrictEqual(ids('likeCount', 'asc'), ['a', 'd', 'b', 'c'])
  assert.deepStrictEqual(ids('commentCount', 'asc'), ['b', 'a', 'd', 'c'])
  assert.deepStrictEqual(ids('collectCount', 'asc'), ['c', 'b', 'a', 'd'])
  assert.deepStrictEqual(ids('published', 'asc'), ['a', 'b', 'c', 'd'])
  assert.deepStrictEqual(ids('published', 'desc'), ['d', 'c', 'b', 'a'])
  const first = queryPage(items, { source: 'likes', sort: 'likeCount' }, 0, 60).items[0]
  assert.strictEqual(first.likeCount, 300)
  assert.strictEqual(first.commentCount, 0)
  assert.strictEqual(first.collectCount, 1)
  const missing = queryPage(items, { source: 'likes' }, 0, 60).items.find((w) => w.id === 'c')
  assert.strictEqual('likeCount' in missing, false)
  assert.strictEqual('commentCount' in missing, false)
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const [st, name] of results) console.log(st.padEnd(5), name)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
