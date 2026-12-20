// 快手采集引擎
// 核心思路：不自造签名。让真实页面自己发一次带签名请求，捕获其 URL 后复用
// （实测签名只绑 path、不绑请求体），改 pcursor 即可翻页；失效则重新捕获。
const { BrowserWindow } = require('electron')
const { parseFeed } = require('./parse')

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class KuaishouEngine {
  constructor({ userDataPartition, onEvent }) {
    this.partition = userDataPartition || 'persist:ksfav'
    this.onEvent = onEvent || (() => {})
    this.win = null
    this.captured = []
    this.pending = new Map()
    this.attached = false
    this.busy = false
    this.userId = ''
  }

  // 读取主页上的昵称与头像，用于账号展示与「核验登录」
  async readProfileInfo(profileUrl) {
    const win = await this.ensureWindow()
    if (profileUrl && win.webContents.getURL().replace(/[?#].*$/, '') !== profileUrl) {
      await win.loadURL(profileUrl)
      await sleep(4000)
    }
    const info = await win.webContents.executeJavaScript(`(() => {
      // 快手主页的昵称在 h1 里，class 常见为 text-name；头像 img 的 src 含 uhead
      const pick = (sels) => {
        for (const s of sels) {
          const el = document.querySelector(s)
          if (el && el.textContent && el.textContent.trim()) return el.textContent.trim()
        }
        return ''
      }
      const nick = pick(['h1', '[class*="text-name"]', '[class*="user-name"]'])
      let avatar = ''
      const img = [...document.querySelectorAll('img')].find((i) => /uhead/.test(i.src || ''))
      if (img) avatar = img.src || ''
      return { nick, avatar }
    })()`)
    const cleanNick = String(info.nick || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 30)
    const userId = (String(profileUrl || '').match(/profile\/([\w-]+)/) || [])[1] || this.userId || ''
    if (userId) this.userId = userId
    return { userId, nickname: cleanNick, avatarUrl: info.avatar || '' }
  }

  emit(type, payload) {
    try {
      this.onEvent({ type, ...payload, at: Date.now() })
    } catch {}
  }

  async ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win
    this.win = new BrowserWindow({
      width: 1180,
      height: 860,
      show: false,
      title: '快手 - 登录与采集',
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })
    this.win.webContents.setUserAgent(UA)
    if (!this.attached) {
      this.attachDebugger(this.win)
      this.attached = true
    }
    this.win.on('closed', () => {
      this.win = null
      this.attached = false
    })
    return this.win
  }

  attachDebugger(win) {
    const dbg = win.webContents.debugger
    try {
      dbg.attach('1.3')
    } catch {
      return
    }
    dbg.sendCommand('Network.enable')
    dbg.on('message', async (_e, method, params) => {
      if (method === 'Network.requestWillBeSent') {
        const url = params.request.url
        if (!/kuaishou\.com\/rest\//.test(url)) return
        if (params.type !== 'XHR' && params.type !== 'Fetch') return
        this.pending.set(params.requestId, { url, method: params.request.method })
      } else if (method === 'Network.loadingFinished') {
        const info = this.pending.get(params.requestId)
        if (!info) return
        this.pending.delete(params.requestId)
        let body = null
        try {
          const res = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId })
          body = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body
        } catch {}
        this.captured.push({ ...info, body })
        if (this.captured.length > 300) this.captured.splice(0, 150)
      }
    })
  }

  show() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show()
      this.win.focus()
    }
  }

  async isLoggedIn() {
    const win = await this.ensureWindow()
    const cookies = await win.webContents.session.cookies.get({ url: 'https://www.kuaishou.com' })
    return cookies.some((c) => /passToken|kuaishou\.server\.web|userId/i.test(c.name) && c.value)
  }

  async ensureLogin() {
    const win = await this.ensureWindow()
    if (!win.webContents.getURL()) {
      await win.loadURL('https://www.kuaishou.com/new-reco')
      await sleep(2000)
    }
    if (await this.isLoggedIn()) return true
    this.show()
    this.emit('login-required')
    for (let i = 0; i < 180; i += 1) {
      await sleep(2000)
      if (await this.isLoggedIn()) {
        this.emit('login-ok')
        await sleep(1500)
        return true
      }
    }
    throw new Error('登录超时')
  }

  async discoverProfile() {
    const win = await this.ensureWindow()
    await win.loadURL('https://www.kuaishou.com/profile')
    await sleep(3500)
    let url = win.webContents.getURL()
    if (/\/profile\/[\w-]{6,}/.test(url) && !/\/404/.test(url)) return url.replace(/[?#].*$/, '')
    const found = await win.webContents.executeJavaScript(`(() => {
      const a = [...document.querySelectorAll('a[href*="/profile/"]')]
        .map((e) => e.href)
        .find((h) => /\\/profile\\/[\\w-]{6,}/.test(h) && !/\\/404/.test(h))
      if (a) return a
      return null
    })()`)
    if (found) return found.replace(/[?#].*$/, '')
    throw new Error('无法定位个人主页，请在登录窗口中手动打开「我」页面')
  }

  async clickTab(label, { fresh = false, profileUrl } = {}) {
    const win = await this.ensureWindow()
    if (fresh) {
      await win.loadURL(profileUrl)
      await sleep(4200)
    }
    return win.webContents.executeJavaScript(`(() => {
      const all = [...document.querySelectorAll('.tab-item, div, span')]
      const hit = all.filter((e) => (e.textContent || '').trim() === ${JSON.stringify(label)} && e.children.length <= 1).pop()
      if (hit) { hit.click(); return true }
      return false
    })()`)
  }

  async captureSigned(apiPath, tabLabel, profileUrl) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const base = this.captured.length
      await this.clickTab(tabLabel, { fresh: true, profileUrl })
      for (let i = 0; i < 20; i += 1) {
        await sleep(700)
        const hit = this.captured
          .slice(base)
          .reverse()
          .find((x) => x.url.includes(apiPath) && x.url.includes('hxfalcon'))
        if (hit) return hit.url
      }
      this.emit('signature-retry', { apiPath, attempt: attempt + 1 })
    }
    throw new Error(`未能捕获 ${apiPath} 的签名请求`)
  }

  async callApi(url, body) {
    const win = await this.ensureWindow()
    return win.webContents.executeJavaScript(`(async () => {
      try {
        const r = await fetch(${JSON.stringify(url)}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: ${JSON.stringify(JSON.stringify(body))},
          credentials: 'include'
        })
        const t = await r.text()
        return { status: r.status, text: t }
      } catch (e) { return { status: 0, text: '', error: String(e) } }
    })()`)
  }

  async collectLikes({ profileUrl, onPage, onCheckpoint, shouldStop, startCursor = '', feed = 'likes' }) {
    if (this.busy) throw new Error('已有采集任务在运行')
    this.busy = true
    const isFav = feed === 'favorites'
    const apiPath = isFav ? '/rest/v/collect/list' : '/rest/v/feed/liked'
    const tabLabel = isFav ? '收藏' : '点赞'
    const userId = (String(profileUrl || '').match(/profile\/([\w-]+)/) || [])[1] || this.userId || ''
    const bodyOf = (cursor) =>
      isFav ? { userId, pcursor: cursor, page: 'collect' } : { pcursor: cursor, page: 'profile' }
    try {
      await this.ensureLogin()
      const profile = profileUrl || (await this.discoverProfile())
      this.emit('collect-start', { profile, feed })

      let sig = await this.captureSigned(apiPath, tabLabel, profile)
      this.emit('signature-ready', { apiPath })

      let cursor = startCursor || ''
      let pageNo = 0
      let total = 0
      let added = 0
      let refreshes = 0
      const startedAt = Date.now()

      while (pageNo < 3000) {
        if (shouldStop && shouldStop()) {
          this.emit('collect-stopped', { pageNo, total, nextCursor: cursor })
          break
        }
        const r = await this.callApi(sig, bodyOf(cursor))
        if (r.status === 0) {
          await sleep(3000)
          continue
        }
        let j = null
        try {
          j = JSON.parse(r.text)
        } catch {}

        if (!j) {
          this.emit('collect-error', { reason: 'parse-failed', raw: (r.text || '').slice(0, 200) })
          break
        }
        if (j.result === 50) {
          refreshes += 1
          this.emit('signature-expired', { refresh: refreshes })
          if (refreshes > 10) throw new Error('签名反复失效，已中止')
          sig = await this.captureSigned(apiPath, tabLabel, profile)
          await sleep(1000)
          continue
        }
        if (j.result === 2) {
          this.emit('risk-control', { pageNo })
          await sleep(30000)
          continue
        }
        if (j.result === 109) {
          this.emit('session-expired', { pageNo })
          await this.ensureLogin()
          sig = await this.captureSigned(apiPath, tabLabel, profile)
          continue
        }
        if (j.result !== 1) {
          this.emit('collect-error', { reason: 'unexpected-result', result: j.result })
          break
        }

        const feeds = j.feeds || []
        pageNo += 1
        const parsed = feeds.map(parseFeed).filter((x) => x.id)
        total += parsed.length
        let pageResult = null
        if (onPage) {
          pageResult = await onPage(pageNo, parsed)
          if (pageResult && pageResult.added) added += pageResult.added
        }

        const next = j.pcursor ? String(j.pcursor) : ''
        const platformDone = !next || next === 'no_more' || feeds.length === 0 || next === cursor

        this.emit('collect-progress', {
          pageNo,
          got: parsed.length,
          total,
          added,
          nextCursor: next,
          elapsedSec: Math.round((Date.now() - startedAt) / 1000)
        })

        // 平台自己说没有下一页了，比任何启发式都准
        if (platformDone) {
          this.emit('collect-done', {
            pageNo,
            total,
            added,
            nextCursor: '',
            elapsedSec: Math.round((Date.now() - startedAt) / 1000),
            profile,
            reason: 'end-of-list'
          })
          return { pageNo, total, added, profile, reason: 'end-of-list', nextCursor: '' }
        }

        // 调用方就地结束本轮：例如整页都是已收录内容（抖音版 head 阶段的判定）
        if (pageResult && pageResult.end) {
          const reason = pageResult.end
          this.emit('collect-done', {
            pageNo,
            total,
            added,
            nextCursor: cursor,
            elapsedSec: Math.round((Date.now() - startedAt) / 1000),
            profile,
            reason
          })
          return { pageNo, total, added, profile, reason, nextCursor: cursor }
        }

        // 调用方要求换游标继续：head 阶段检查完新增后转到历史断点（backfill）
        if (pageResult && pageResult.jumpTo) {
          cursor = String(pageResult.jumpTo)
          if (onCheckpoint) onCheckpoint(cursor)
          await sleep(300)
          continue
        }

        // 每翻过一页就落一次检查点：App 被杀、暂停、停止都能从这里接着采
        if (onCheckpoint) onCheckpoint(next)
        cursor = next
        await sleep(650)
      }

      const out = {
        pageNo,
        total,
        added,
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        profile,
        // 没走完（停止/异常中断）时把游标带出去，调用方据此保存断点
        nextCursor: cursor
      }
      this.emit('collect-done', out)
      return out
    } finally {
      this.busy = false
    }
  }

  // 取消点赞签名预取：在详情页点一次爱心再点回，净效果为零，只为捕获 /rest/v/photo/like 的签名
  async prefetchUnlikeSignature(profileUrl) {
    const win = await this.ensureWindow()
    const base = this.captured.length
    await win.loadURL(profileUrl)
    await sleep(4500)
    await this.clickTab('点赞', { fresh: false, profileUrl })
    await sleep(3500)

    const opened = await win.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('a[href*="/short-video/"], a[href*="/photo/"], [class*="video-card"]')
      if (card) { card.click(); return true }
      return false
    })()`)
    this.emit('unlike-prefetch', { step: 'open-detail', opened })
    await sleep(4500)

    const likeBtn = `(() => {
      const btn = document.querySelector('[class*="like"] button, button[class*="like"], [class*="like-icon"]')
      if (btn) { btn.click(); return true }
      return false
    })()`
    const toggledOff = await win.webContents.executeJavaScript(likeBtn)
    await sleep(2500)
    const toggledBack = await win.webContents.executeJavaScript(likeBtn)
    await sleep(1500)

    const hit = this.captured
      .slice(base)
      .reverse()
      .find((x) => x.url.includes('/rest/v/photo/like') && x.url.includes('hxfalcon'))
    this.emit('unlike-prefetch', { step: 'toggle', toggledOff, toggledBack, captured: !!hit })
    if (!hit) return null
    return { url: hit.url }
  }

  async unlikeOne(sigUrl, item) {
    const body = { cancel: 1, exp_tag: item.expTag || '', user_id: item.authorId || '', photo_id: item.id }
    const r = await this.callApi(sigUrl, body)
    let j = null
    try {
      j = JSON.parse(r.text)
    } catch {}
    return { ok: !!(j && j.result === 1), result: j ? j.result : null, errorMsg: (j && j.error_msg) || null }
  }

  async destroy() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
  }
}

module.exports = { KuaishouEngine }
