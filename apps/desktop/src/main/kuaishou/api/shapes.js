// 数据形状转换：把快手条目映射成统一渲染层使用的 Work / Media / LibraryPage / LibraryOverview
// 渲染层只认 contracts.ts 里的字段形状，月份、作者、往年今日等统计都在这里从本地条目实时计算。

const PAGE_LIMIT = 60
const MIN_LIBRARY_YEAR = 2000
const MAX_LIBRARY_YEAR = 2200

const pad = (value) => String(value).padStart(2, '0')

function localParts(ms) {
  const date = new Date(ms || 0)
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }
}

function supportedYear(ms) {
  const { year } = localParts(ms)
  return year >= MIN_LIBRARY_YEAR && year <= MAX_LIBRARY_YEAR ? year : null
}

/** 作品发布年月键：YYYYMM；发布年份不在支持范围时返回 null */
function publicationMonthKey(ms) {
  const { year, month } = localParts(ms)
  if (year < MIN_LIBRARY_YEAR || year > MAX_LIBRARY_YEAR) return null
  return year * 100 + month
}

function toWork(it) {
  if (!it) return null
  const work = {
    id: it.id,
    title: it.caption || '',
    author: it.authorName || '',
    publishedAt: Math.floor((it.publishedAt || 0) / 1000),
    coverUrl: it.coverUrl || null,
    mediaType: it.kind === 'album' ? 'gallery' : 'video',
    isLive: false
  }
  // 快手列表直接带点赞数 / 收藏数（老数据里已有）；评论数字段列表接口暂不返回，未采集时不输出
  for (const key of ['likeCount', 'commentCount', 'collectCount'])
    if (typeof it[key] === 'number' && Number.isFinite(it[key]) && it[key] >= 0)
      work[key] = Math.trunc(it[key])
  return work
}

function toMedia(it, extraVideos = []) {
  const work = toWork(it)
  if (!work) return null
  // 先用刚刷新的地址（可多个码率），最后保留旧地址兜底；播放器出错会自动换下一个候选
  const videos = []
  for (const url of [...(extraVideos || []), it.videoUrl])
    if (typeof url === 'string' && url && !videos.includes(url)) videos.push(url)
  const images = (it.images || []).map((url) => ({ url, liveUrl: null }))
  return {
    work,
    liked: it.liked !== false,
    collected: !!it.collected,
    videos,
    images,
    music: null
  }
}

function inSource(it, source) {
  if (source === 'favorites') return !!it.collected
  if (source === 'likes') return it.liked !== false
  if (source === 'local') return false
  return it.liked !== false || !!it.collected
}

// 「来源 + 收藏夹」这一层范围，和年份/月份/类型/关键词等其它筛选无关。
function inScope(it, filter = {}) {
  if (!inSource(it, filter.source || 'all')) return false
  if (filter.folderId && filter.folderId !== 'all' && !it.collected) return false
  return true
}

/** 解析 * / MM / DD 形式的日期搜索（与抖音版 publicationSearch 同口径） */
function parseDateSearch(search, beforeYear) {
  const match = /^(\d{4}|\*)\/(\d{1,2}|\*)\/(\d{1,2}|\*)$/.exec(String(search || '').trim())
  if (!match) return null
  const [year, month, day] = match.slice(1).map((part) => (part === '*' ? null : Number(part)))
  if (year !== null && (year < MIN_LIBRARY_YEAR || year > MAX_LIBRARY_YEAR)) return null
  if (month !== null && (month < 1 || month > 12)) return null
  const lastDay = month === null ? 31 : new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate()
  if (day !== null && (day < 1 || day > lastDay)) return null
  const limit = beforeYear !== undefined && beforeYear !== null ? new Date(beforeYear, 0, 1).getTime() : null
  return (it) => {
    if (supportedYear(it.publishedAt) === null) return false
    const parts = localParts(it.publishedAt)
    if (year !== null && parts.year !== year) return false
    if (month !== null && parts.month !== month) return false
    if (day !== null && parts.day !== day) return false
    if (limit !== null && !((it.publishedAt || 0) < limit)) return false
    return true
  }
}

function matches(it, filter = {}) {
  if (!inScope(it, filter)) return false
  const type = filter.mediaType || 'all'
  if (type === 'video' && it.kind === 'album') return false
  if (type === 'gallery' && it.kind !== 'album') return false
  if (filter.author) {
    if (String(it.authorName || '').trim() !== String(filter.author).trim()) return false
  }
  if (filter.year === 'unknown') {
    if (supportedYear(it.publishedAt) !== null) return false
  } else if (filter.year !== null && filter.year !== undefined && filter.year !== '') {
    const parts = localParts(it.publishedAt)
    if (supportedYear(it.publishedAt) !== Number(filter.year)) return false
    if (filter.month && parts.month !== Number(filter.month)) return false
  } else if (filter.month) {
    if (localParts(it.publishedAt).month !== Number(filter.month)) return false
  }
  const rawSearch = String(filter.search || '').trim()
  if (rawSearch) {
    const dateTest = parseDateSearch(rawSearch, filter.pastPublicationBeforeYear)
    if (dateTest && filter.pastPublicationBeforeYear !== undefined) {
      if (!dateTest(it)) return false
    } else {
      let ok = !!(dateTest && dateTest(it))
      if (!ok) {
        const hay = `${it.caption || ''} ${it.authorName || ''} ${(it.tags || []).join(' ')}`.toLowerCase()
        const words = rawSearch.toLowerCase().split(/\s+/).filter(Boolean)
        ok = words.every((word) => hay.includes(word))
      }
      if (!ok) return false
    }
  }
  return true
}

function sortItems(list, sort, order = 'desc') {
  const out = list.slice()
  const dir = order === 'asc' ? 1 : -1
  const metric = sort === 'likeCount' || sort === 'commentCount' || sort === 'collectCount' ? sort : null
  if (metric) {
    const value = (row) =>
      typeof row[metric] === 'number' && Number.isFinite(row[metric]) ? row[metric] : null
    out.sort((a, b) => {
      const av = value(a),
        bv = value(b)
      // 无计数的条目无论正序倒序都排在最后
      if (av === null && bv === null) return dir * ((a.publishedAt || 0) - (b.publishedAt || 0))
      if (av === null) return 1
      if (bv === null) return -1
      return (
        dir * (av - bv) ||
        dir * ((a.publishedAt || 0) - (b.publishedAt || 0)) ||
        dir * String(a.id).localeCompare(String(b.id))
      )
    })
  } else if (sort === 'collected') {
    out.sort(
      (a, b) =>
        dir * ((a.collectedAt || 0) - (b.collectedAt || 0)) ||
        dir * ((a.publishedAt || 0) - (b.publishedAt || 0))
    )
  } else if (sort === 'liked') {
    out.sort(
      (a, b) =>
        dir * ((a.likedAt || 0) - (b.likedAt || 0)) || dir * ((a.publishedAt || 0) - (b.publishedAt || 0))
    )
  } else {
    out.sort((a, b) => dir * ((a.publishedAt || 0) - (b.publishedAt || 0)))
  }
  return out
}

function selectItems(items, filter = {}) {
  return sortItems(
    items.filter((it) => matches(it, filter)),
    filter.sort,
    filter.order
  )
}

function queryPage(items, filter = {}, offset = 0, limit = PAGE_LIMIT) {
  const list = selectItems(items, filter)
  // 年份候选项只受「来源 / 收藏夹」约束，不受年份、月份、类型、关键词或作者影响。
  const scope = { source: filter.source || 'likes', folderId: filter.folderId || null }
  const years = [
    ...new Set(
      items
        .filter((it) => inScope(it, scope))
        .map((it) => supportedYear(it.publishedAt))
        .filter((year) => year !== null)
    )
  ].sort((a, b) => b - a)
  const safeOffset = Math.max(0, Number(offset) || 0)
  const safeLimit = Math.min(Math.max(Number(limit) || PAGE_LIMIT, 1), 120)
  const metricSort =
    filter.sort === 'likeCount' || filter.sort === 'commentCount' || filter.sort === 'collectCount'
  const missingMetrics = metricSort
    ? list.filter((it) => typeof it[filter.sort] !== 'number').length
    : undefined
  return {
    items: list.slice(safeOffset, safeOffset + safeLimit).map(toWork),
    total: list.length,
    years,
    ...(missingMetrics === undefined ? {} : { missingMetrics })
  }
}

function monthlyCounts(likesItems) {
  const months = new Map()
  const yearCounts = new Map()
  for (const it of likesItems) {
    const year = supportedYear(it.publishedAt)
    yearCounts.set(year, (yearCounts.get(year) || 0) + 1)
    if (year === null) continue
    const { month } = localParts(it.publishedAt)
    const key = year * 100 + month
    months.set(key, (months.get(key) || 0) + 1)
  }
  return {
    years: [...yearCounts.entries()]
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => (b.year ?? -1) - (a.year ?? -1)),
    months: [...months.entries()]
      .map(([key, count]) => ({ year: Math.floor(key / 100), month: key % 100, count }))
      .sort((a, b) => b.year - a.year || a.month - b.month)
  }
}

function buildAuthors(likesItems) {
  const counts = new Map()
  for (const it of likesItems) {
    const nickname = String(it.authorName || '').trim()
    if (!nickname) continue
    counts.set(nickname, (counts.get(nickname) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([nickname, count]) => ({ nickname, count }))
    .sort((a, b) => b.count - a.count || a.nickname.localeCompare(b.nickname))
    .slice(0, 60)
}

/** 往年今日：每个年份取当天发布时间最晚的一条，最多 5 条，与抖音版 anniversary 口径一致 */
function buildAnniversary(likesItems, now = new Date()) {
  const beforeYear = now.getFullYear()
  const search = `*/${pad(now.getMonth() + 1)}/${pad(now.getDate())}`
  const dateTest = parseDateSearch(search, beforeYear)
  const byYear = new Map()
  for (const it of likesItems) {
    if (!dateTest || !dateTest(it)) continue
    const year = supportedYear(it.publishedAt)
    if (year === null || year >= beforeYear) continue
    const prev = byYear.get(year)
    if (
      !prev ||
      (it.publishedAt || 0) > (prev.publishedAt || 0) ||
      ((it.publishedAt || 0) === (prev.publishedAt || 0) && String(it.id) > String(prev.id))
    )
      byYear.set(year, it)
  }
  const items = [...byYear.values()]
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0) || String(b.id).localeCompare(String(a.id)))
    .slice(0, 5)
    .map(toWork)
  return { search, beforeYear, items }
}

function buildOverview(items, accountId, folderCount) {
  const likesItems = items.filter((i) => i.liked !== false)
  const favoriteItems = items.filter((i) => i.collected)
  const allItems = items.filter((i) => i.liked !== false || i.collected)
  const overlap = items.filter((i) => i.liked !== false && i.collected).length
  const videos = allItems.filter((i) => i.kind === 'video').length
  const galleries = allItems.length - videos
  const { years, months } = monthlyCounts(likesItems)
  return {
    metadataBytes: 0,
    accountId,
    total: allItems.length,
    videos,
    galleries,
    live: 0,
    likes: likesItems.length,
    favorites: favoriteItems.length,
    overlap,
    folders: folderCount,
    years,
    months,
    authors: buildAuthors(likesItems),
    anniversary: buildAnniversary(likesItems)
  }
}

function queueMonthsFor(rows) {
  const counts = new Map()
  for (const it of rows) {
    const key = publicationMonthKey(it.publishedAt)
    if (key !== null) counts.set(key, (counts.get(key) || 0) + 1)
  }
  return {
    total: rows.length,
    months: [...counts.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => a.key - b.key)
  }
}

module.exports = {
  PAGE_LIMIT,
  MIN_LIBRARY_YEAR,
  MAX_LIBRARY_YEAR,
  toWork,
  toMedia,
  sortItems,
  matches,
  selectItems,
  queryPage,
  buildOverview,
  buildAnniversary,
  queueMonthsFor,
  publicationMonthKey,
  supportedYear
}
