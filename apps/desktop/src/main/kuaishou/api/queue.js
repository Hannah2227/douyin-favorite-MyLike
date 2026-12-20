// 播放队列：复刻统一版的 QueueState 状态机（顺序 / 随机、按月范围、进度、推进、重播、关闭）
const { randomUUID } = require('node:crypto')
const { toWork, selectItems, publicationMonthKey } = require('./shapes')

const EMPTY_POSITION = { seconds: 0, slide: 0, musicSeconds: 0 }

function shuffle(list) {
  const out = list.slice()
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

class Player {
  constructor(store, prefs) {
    this.store = store
    this.prefs = prefs
    this.queue = prefs.playback || null
  }

  persist() {
    this.prefs.setPlayback(this.queue)
  }

  state() {
    if (!this.queue) return null
    const { ids, index } = this.queue
    const work = this.store.byId.get(ids[index])
    if (!work) {
      this.queue = null
      this.persist()
      return null
    }
    return {
      accountId: this.queue.accountId,
      queueId: this.queue.queueId,
      revision: this.queue.revision,
      source: this.queue.source,
      mode: this.queue.mode,
      index,
      total: ids.length,
      position: { ...this.queue.position },
      completed: !!this.queue.completed,
      work: toWork(work),
      next: ids[index + 1] ? toWork(this.store.byId.get(ids[index + 1])) : null
    }
  }

  /** 把队列来源（筛选或勾选）解析成条目数组，可附带发布年月范围 */
  sourceRows(source, monthRange) {
    let rows = []
    if (source && source.type === 'ids') {
      rows = (source.ids || []).map((id) => this.store.byId.get(id)).filter(Boolean)
      const sort = source.sort || 'published'
      rows.sort((a, b) =>
        sort === 'collected'
          ? (b.collectedAt || 0) - (a.collectedAt || 0)
          : sort === 'liked'
            ? (b.likedAt || 0) - (a.likedAt || 0)
            : (b.publishedAt || 0) - (a.publishedAt || 0)
      )
    } else if (source && source.type === 'filter') {
      rows = selectItems(this.store.items, source.filter || {})
    }
    if (monthRange && monthRange.from <= monthRange.to) {
      rows = rows.filter((row) => {
        const key = publicationMonthKey(row.publishedAt)
        return key !== null && key >= monthRange.from && key <= monthRange.to
      })
    }
    return rows
  }

  months(input) {
    const rows = this.sourceRows(input.source)
    const counts = new Map()
    for (const row of rows) {
      const key = publicationMonthKey(row.publishedAt)
      if (key !== null) counts.set(key, (counts.get(key) || 0) + 1)
    }
    return {
      total: rows.length,
      months: [...counts.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => a.key - b.key)
    }
  }

  create(input) {
    const rows = this.sourceRows(input.source, input.monthRange)
    if (!rows.length) throw new Error('当前范围没有可播放的内容')
    let ids = rows.map((row) => row.id)
    if (input.mode === 'shuffle') ids = shuffle(ids)
    if (input.startWorkId) {
      const at = ids.indexOf(input.startWorkId)
      if (at > 0) ids = ids.slice(at).concat(ids.slice(0, at))
    }
    const source = input.source && input.source.type === 'ids' ? input.source.source : undefined
    this.queue = {
      accountId: input.accountId,
      queueId: randomUUID(),
      revision: 1,
      ids,
      mode: input.mode === 'shuffle' ? 'shuffle' : 'sequence',
      index: 0,
      position: { ...EMPTY_POSITION },
      completed: false,
      source
    }
    this.persist()
    return this.state()
  }

  resume(scope) {
    if (!this.queue) throw new Error('没有可恢复的播放')
    return this.state()
  }

  touch() {
    if (this.queue) this.queue.revision += 1
    this.persist()
    return this.state()
  }

  move(target) {
    if (!this.queue) throw new Error('播放队列不存在')
    const { ids, index } = this.queue
    let next = index
    if (target === 'next') next = Math.min(index + 1, ids.length - 1)
    else if (target === 'previous') next = Math.max(index - 1, 0)
    else if (typeof target === 'number') next = Math.min(Math.max(target, 0), ids.length - 1)
    if (next !== index) {
      this.queue.index = next
      this.queue.position = { ...EMPTY_POSITION }
      this.queue.completed = false
    }
    return this.touch()
  }

  progress(input) {
    if (!this.queue) throw new Error('播放队列不存在')
    this.queue.position = {
      seconds: input.position.seconds || 0,
      slide: input.position.slide || 0,
      musicSeconds: input.position.musicSeconds || 0
    }
    // 进度只改变位置，不必把 revision 顶得很高，但渲染层要靠它判断新鲜度
    return this.touch()
  }

  end(input) {
    if (!this.queue) throw new Error('播放队列不存在')
    this.queue.position = {
      seconds: input.position.seconds || 0,
      slide: input.position.slide || 0,
      musicSeconds: input.position.musicSeconds || 0
    }
    if (input.advance) {
      const at = this.queue.index + 1
      if (at >= this.queue.ids.length) {
        this.queue.completed = true
      } else {
        this.queue.index = at
        this.queue.position = { ...EMPTY_POSITION }
        this.queue.completed = false
      }
    } else {
      this.queue.completed = true
    }
    return this.touch()
  }

  replay() {
    if (!this.queue) throw new Error('播放队列不存在')
    this.queue.index = 0
    this.queue.position = { ...EMPTY_POSITION }
    this.queue.completed = false
    return this.touch()
  }

  dismiss() {
    this.queue = null
    this.persist()
    return null
  }

  items(offset = 0, limit = 50) {
    if (!this.queue) return { items: [], total: 0 }
    const slice = this.queue.ids.slice(offset, offset + limit)
    return {
      items: slice
        .map((id, i) => ({ index: offset + i, work: toWork(this.store.byId.get(id)) }))
        .filter((x) => x.work),
      total: this.queue.ids.length
    }
  }
}

module.exports = { Player }
