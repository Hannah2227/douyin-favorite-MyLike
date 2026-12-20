// 本地数据存储：JSON 全量文件 + 原子写入 + 内存索引
// 同时承载「喜欢」与「收藏」两个来源，条目用 liked / collected 两个布尔位区分。
const fs = require('node:fs')
const path = require('node:path')

const EMPTY_META = {
  profileUrl: '',
  userId: '',
  accountName: '',
  lastCollectAt: null,
  lastFavCollectAt: null,
  resumeCursor: '',
  favResumeCursor: ''
}

class Store {
  constructor(dir) {
    this.dir = dir
    this.file = path.join(dir, 'items.json')
    this.metaFile = path.join(dir, 'meta.json')
    fs.mkdirSync(dir, { recursive: true })
    this.items = []
    this.byId = new Map()
    this.meta = { ...EMPTY_META }
    this.load()
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
        this.items = Array.isArray(raw) ? raw : []
      }
    } catch (e) {
      try {
        fs.renameSync(this.file, this.file + '.broken-' + Date.now())
      } catch {}
      this.items = []
    }
    this.byId = new Map(this.items.map((it) => [it.id, it]))
    try {
      if (fs.existsSync(this.metaFile))
        this.meta = { ...EMPTY_META, ...JSON.parse(fs.readFileSync(this.metaFile, 'utf8')) }
    } catch {}
  }

  save() {
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.items))
    fs.renameSync(tmp, this.file)
  }

  saveMeta() {
    fs.writeFileSync(this.metaFile, JSON.stringify(this.meta, null, 2))
  }

  /**
   * 写入一批条目。
   * source: 'likes' | 'favorites'，决定点亮哪个标志位。
   */
  upsertMany(list, source = 'likes') {
    let added = 0
    let updated = 0
    for (const it of list) {
      if (!it || !it.id) continue
      const prev = this.byId.get(it.id)
      const flags =
        source === 'favorites'
          ? { collected: true, collectedAt: it.collectedAt || Date.now() }
          : { liked: it.liked !== false, likedAt: Date.now() }
      if (prev) {
        // 采集到的字段覆盖旧值，但不要把已取消的标志位重新点亮
        const keep = { liked: prev.liked, collected: prev.collected }
        Object.assign(prev, it, flags, {
          liked: source === 'favorites' ? prev.liked !== false : keep.liked !== false,
          collected: source === 'favorites' ? true : !!prev.collected
        })
        updated += 1
      } else {
        const row = { ...it, ...flags }
        if (source === 'favorites') row.liked = false
        if (source === 'likes') row.collected = false
        this.items.push(row)
        this.byId.set(row.id, row)
        added += 1
      }
    }
    if (added || updated) this.save()
    return { added, updated, total: this.items.length }
  }

  remove(ids) {
    const set = new Set(ids)
    const before = this.items.length
    this.items = this.items.filter((it) => !set.has(it.id))
    for (const id of set) this.byId.delete(id)
    if (this.items.length !== before) this.save()
    return before - this.items.length
  }

  markUnliked(ids) {
    const set = new Set(ids)
    let n = 0
    for (const id of set) {
      const it = this.byId.get(id)
      if (it) {
        it.liked = false
        it.unlikedAt = Date.now()
        n += 1
      }
    }
    if (n) this.save()
    return n
  }

  markUncollected(ids) {
    const set = new Set(ids)
    let n = 0
    for (const id of set) {
      const it = this.byId.get(id)
      if (it) {
        it.collected = false
        it.uncollectedAt = Date.now()
        n += 1
      }
    }
    if (n) this.save()
    return n
  }

  setCollected(id, collected) {
    const it = this.byId.get(id)
    if (!it) return false
    it.collected = !!collected
    it.collectedAt = collected ? Date.now() : null
    this.save()
    return true
  }

  stats() {
    const total = this.items.length
    const videos = this.items.filter((i) => i.kind === 'video').length
    const albums = total - videos
    const authors = new Set(this.items.map((i) => i.authorId).filter(Boolean)).size
    const totalMs = this.items.reduce((s, i) => s + (i.durationMs || 0), 0)
    return { total, videos, albums, authors, totalHours: Math.round((totalMs / 3600000) * 10) / 10 }
  }

  // 收藏只有一个虚拟文件夹（快手没有收藏夹概念）
  folders() {
    const rows = this.items.filter((i) => i.collected)
    return [
      {
        id: 'all',
        title: '全部收藏',
        remoteCount: rows.length,
        localCount: rows.length,
        private: false,
        coverUrl: rows[0] ? rows[0].coverUrl || null : null
      }
    ]
  }
}

module.exports = { Store, EMPTY_META }
