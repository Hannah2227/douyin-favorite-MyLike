// 把采集器落盘的 pages 导入应用数据库（离线导入，方便复用到历史数据）
// 用法: node tools/import-pages.js <pagesDir> <appDataDir> [profileUrl]
const fs = require('node:fs')
const path = require('node:path')
const { parseFeed } = require('../../src/main/kuaishou/parse')

const pagesDir = process.argv[2]
const appDataDir = process.argv[3]
const profileUrl = process.argv[4] || ''

if (!pagesDir || !appDataDir) {
  console.error('usage: node tools/import-pages.js <pagesDir> <appDataDir> [profileUrl]')
  process.exit(1)
}

const files = fs.readdirSync(pagesDir).filter((f) => /^likes-page-\d+\.json$/.test(f))
files.sort()

const byId = new Map()
let raw = 0
for (const f of files) {
  let feeds = []
  try {
    feeds = JSON.parse(fs.readFileSync(path.join(pagesDir, f), 'utf8'))
  } catch {
    continue
  }
  for (const feed of feeds) {
    raw += 1
    const it = parseFeed(feed)
    if (it.id) byId.set(it.id, it)
  }
}

fs.mkdirSync(appDataDir, { recursive: true })
const itemsFile = path.join(appDataDir, 'items.json')

// 与已有数据合并，避免重复导入覆盖
const existing = new Map()
if (fs.existsSync(itemsFile)) {
  try {
    for (const it of JSON.parse(fs.readFileSync(itemsFile, 'utf8'))) existing.set(it.id, it)
  } catch {}
}
for (const [id, it] of existing) if (!byId.has(id)) byId.set(id, it)

const items = [...byId.values()]
fs.writeFileSync(itemsFile, JSON.stringify(items))

const metaFile = path.join(appDataDir, 'meta.json')
let meta = {}
if (fs.existsSync(metaFile)) {
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  } catch {}
}
meta.profileUrl = profileUrl || meta.profileUrl || ''
meta.lastCollectAt = meta.lastCollectAt || Date.now()
fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))

console.log(
  JSON.stringify(
    {
      pages: files.length,
      rawFeeds: raw,
      unique: items.length,
      videos: items.filter((i) => i.kind === 'video').length,
      albums: items.filter((i) => i.kind === 'album').length,
      noVideoUrl: items.filter((i) => !i.videoUrl).length,
      authors: new Set(items.map((i) => i.authorId)).size,
      out: itemsFile
    },
    null,
    2
  )
)
