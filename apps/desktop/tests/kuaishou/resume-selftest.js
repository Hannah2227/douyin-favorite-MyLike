// 断点续采 + 两段式采集的回归测试：不需要 electron，也不需要联网。
// 用桩替掉 electron 模块，桩引擎按真实 engine.collectLikes 的协议跑（onPage 可返回 end / jumpTo），
// 只验证 router 的游标账本和 head/backfill 阶段判定。
const Module = require('node:module')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')

const fakeElectron = {
  app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test', getAppPath: () => os.tmpdir() },
  shell: { openPath: async () => '' },
  dialog: { showSaveDialog: async () => ({ canceled: true }) },
  clipboard: { writeText: () => {} },
  BrowserWindow: class {},
  ipcMain: { handle: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {} },
  session: {}
}
const load = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron
  return load.call(this, request, parent, isMain)
}

const assert = require('node:assert')
const { createRouter } = require('../../src/main/kuaishou/api/router')
const { Store } = require('../../src/main/kuaishou/store')

const results = []
const pending = []
const ok = (name, fn) => {
  pending.push(
    Promise.resolve()
      .then(fn)
      .then(() => results.push(['PASS', name]))
      .catch((e) => results.push(['FAIL', name + ' :: ' + e.message]))
  )
}

const prefs = () => ({ bumpLibrary: () => {}, theme: 'dark', appPreferences: {}, playbackPreferences: {} })
const player = () => ({ state: () => ({}), items: () => ({ items: [], total: 0 }) })
const item = (id) => ({ id, caption: 'x', authorName: 'a', kind: 'video', publishedAt: 1, coverUrl: '' })

/**
 * 桩引擎：pages 是 { 游标: {items, next} }，游标 '' 表示第一页。
 * 按真实 collectLikes 的协议循环：取页 → onPage → end / jumpTo / next。
 */
function fakeEngine({ pages, seedIds = [] }) {
  const calls = []
  return {
    calls,
    async discoverProfile() {
      return 'https://www.kuaishou.com/profile/testuser'
    },
    async readProfileInfo() {
      return { userId: 'testuser', nickname: '测试号', avatarUrl: '' }
    },
    async collectLikes(options) {
      calls.push({ startCursor: options.startCursor })
      const round = calls.length
      let cursor = options.startCursor || ''
      let pageNo = 0
      let total = 0
      let added = 0
      const started = Date.now()
      while (pageNo < 50) {
        if (options.shouldStop && options.shouldStop()) break
        const page = pages[cursor]
        if (!page) {
          return { pageNo, total, added, profile: 'p', reason: 'end-of-list', nextCursor: '' }
        }
        // 每页让出一点时间，模拟真实采集的节奏，测试才能在中间插进「暂停」
        await new Promise((r) => setTimeout(r, 8))
        pageNo += 1
        total += page.items.length
        const res = await options.onPage(pageNo, page.items)
        if (res && res.added) added += res.added
        const next = page.next || ''
        if (!next) {
          return { pageNo, total, added, profile: 'p', reason: 'end-of-list', nextCursor: '' }
        }
        if (res && res.end) {
          return { pageNo, total, added, profile: 'p', reason: res.end, nextCursor: cursor }
        }
        if (res && res.jumpTo) {
          cursor = String(res.jumpTo)
          if (options.onCheckpoint) options.onCheckpoint(cursor)
          continue
        }
        if (options.onCheckpoint) options.onCheckpoint(next)
        cursor = next
      }
      return { pageNo, total, added, profile: 'p', nextCursor: cursor, elapsedMs: Date.now() - started }
    }
  }
}

async function boot(engine, seedIds = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksfav-resume-'))
  const store = new Store(path.join(dir, 'data'))
  store.meta.profileUrl = 'https://www.kuaishou.com/profile/testuser'
  store.saveMeta()
  if (seedIds.length) store.upsertMany(seedIds.map(item), 'likes')
  const router = createRouter({
    store,
    prefs: prefs(),
    player: player(),
    engine,
    getWindow: () => null,
    notify: () => {}
  })
  return { router, store, dir }
}

const settle = () => new Promise((r) => setTimeout(r, 24))

// 暂停是协作式的：正在飞的那一页会跑完再退出，所以状态和 busy 都要等落定
async function waitIdle(router) {
  for (let i = 0; i < 200; i += 1) {
    const snap = (await router.invoke('snapshot')).data
    if (!snap.busy && (!snap.collection || snap.collection.status !== 'running')) return snap.collection
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('采集一直没有停下来')
}

ok('断点：暂停后游标已落盘，继续时从同一游标发起', async () => {
  const pages = {}
  for (let i = 0; i < 8; i += 1) {
    const cursor = i === 0 ? '' : `c${i}`
    pages[cursor] = { items: [item(`a${i}`)], next: i === 7 ? '' : `c${i + 1}` }
  }
  const engine = fakeEngine({ pages })
  const { router, store } = await boot(engine)

  await router.invoke('collectionStart', { mode: 'update' })
  await settle()
  await router.invoke('collectionControl', { action: 'pause' })
  const paused = await waitIdle(router)
  // snapshot 交回的是活对象，续采会继续改它的 cursor/pages，
  // 所以要在暂停这一刻把要断言的值抄下来，否则断言的是「续采跑了几页之后」的状态。
  const atPause = { status: paused.status, phase: paused.phase, cursor: paused.cursor, pages: paused.pages }
  const savedCursor = store.meta.resumeCursor

  assert.strictEqual(engine.calls[0].startCursor, '', '首次采集从头部开始')
  assert.strictEqual(atPause.status, 'paused')
  assert.strictEqual(atPause.phase, 'backfill', '首次采集没有断点，直接走 backfill')
  assert.ok(atPause.pages > 0 && atPause.pages < 8, `暂停时应该只翻了部分页：${atPause.pages}`)
  assert.ok(savedCursor, '断点不能是空的')
  assert.strictEqual(savedCursor, atPause.cursor, '暂停时必须把最后一页游标落盘')

  await router.invoke('collectionControl', { action: 'resume' })
  assert.strictEqual(engine.calls.length, 2, '继续时应该真的再起一轮采集')
  assert.strictEqual(engine.calls[1].startCursor, savedCursor, '继续时必须从断点发起')

  const resumed = await waitIdle(router)
  assert.strictEqual(resumed.status, 'completed')
  assert.strictEqual(resumed.pages, 8, '页数应接着累加，整轮正好 8 页')
  assert.strictEqual(resumed.received, 8, '接收条数应接着累加')
  assert.strictEqual(store.meta.resumeCursor, '', '走到末尾后断点应清空')
  assert.ok(resumed.tailCursor, '末尾位置留给「复查末尾」')
})

ok('两段式：head 撞到整页已收录 → 转到 backfill 继续翻，不停', async () => {
  const engine = fakeEngine({
    pages: {
      '': { items: [item('old1'), item('old2')], next: 'h1' }, // 头部两页都是老内容
      h1: { items: [item('old3')], next: 'h2' },
      // 历史断点在这里，后面全是新内容
      deep1: { items: [item('new1')], next: 'deep2' },
      deep2: { items: [item('new2')], next: '' }
    }
  })
  const { router, store } = await boot(engine, ['old1', 'old2', 'old3'])
  store.meta.resumeCursor = 'deep1'
  store.saveMeta()

  await router.invoke('collectionStart', { mode: 'update' })
  const t = await waitIdle(router)
  assert.strictEqual(t.status, 'completed')
  assert.strictEqual(t.phase, 'backfill')
  assert.strictEqual(t.added, 2, '头部没有新增，历史里采到 2 条')
  assert.strictEqual(t.received, 4, '头部 1 页（2 条老内容）+ 历史断点后 2 页')
  assert.strictEqual(store.meta.resumeCursor, '', '一路 backfill 到末尾后断点清空')
})

ok('两段式：整轮采完后再点采集 → 头部整页已收录就立刻收工（抖音版那条规则）', async () => {
  const engine = fakeEngine({
    pages: {
      '': { items: [item('k1'), item('k2')], next: 'h1' },
      h1: { items: [item('k3')], next: 'h2' },
      h2: { items: [item('k4')], next: '' }
    }
  })
  const { router, store } = await boot(engine, ['k1', 'k2', 'k3', 'k4'])

  // 第一轮：没有任何历史 → 从头部一路 backfill 到底
  await router.invoke('collectionStart', { mode: 'update' })
  const first = await waitIdle(router)
  assert.strictEqual(first.status, 'completed')
  assert.strictEqual(first.pages, 3, '首次采集走完全程')
  assert.strictEqual(store.meta.resumeCursor, '', '采完不留断点')

  // 第二轮：之前采过，所以先 head 检查；第一页全是老内容 → 立刻结束，不再往后翻 2 页
  await router.invoke('collectionStart', { mode: 'update' })
  const second = await waitIdle(router)
  assert.strictEqual(second.status, 'completed')
  assert.strictEqual(second.phase, 'head')
  assert.strictEqual(second.reason, '本页均已收录，本轮新增检查结束。')
  assert.strictEqual(second.pages, 1, '只请求了头部这一页就收工，不再空转')
  assert.strictEqual(second.added, 0)
})

ok('两段式：head 检查绝不覆盖历史断点', async () => {
  const engine = fakeEngine({
    pages: {
      '': { items: [item('m1')], next: 'h1' },
      h1: { items: [item('m2')], next: 'h2' },
      h2: { items: [item('m3')], next: 'h3' }
    }
  })
  const { router, store } = await boot(engine, ['m1', 'm2', 'm3'])
  store.meta.resumeCursor = 'deep0'
  store.saveMeta()

  await router.invoke('collectionStart', { mode: 'incremental' })
  const t = await waitIdle(router)
  assert.strictEqual(t.status, 'completed')
  assert.strictEqual(t.reason, '新增更新已完成。')
  assert.strictEqual(store.meta.resumeCursor, 'deep0', '增量只查头部，历史断点必须原样保留')
  assert.strictEqual(t.backfillCursor, 'deep0', '任务卡上要留着，才能显示「继续历史采集」')
  assert.strictEqual(t.pages, 1, '整页已收录就停，不再试第 2 页')
})

ok('断点：重启应用后（任务对象为空）仍从落盘游标继续', async () => {
  const engine = fakeEngine({
    pages: {
      '': { items: [item('old1')], next: 'h1' },
      h1: { items: [item('old2')], next: 'h2' },
      k9: { items: [item('b1')], next: '' }
    }
  })
  const { router, store } = await boot(engine, ['old1', 'old2'])
  store.meta.resumeCursor = 'k9'
  store.saveMeta()

  await router.invoke('collectionStart', { mode: 'update' })
  const t = await waitIdle(router)
  assert.strictEqual(t.status, 'completed')
  assert.strictEqual(t.added, 1, '头部全是老内容，只在落盘断点后采到 1 条')
  assert.strictEqual(t.received, 2, '头部 1 页 + 断点 1 页，没有重头翻')
})

ok('两段式：update 遇到未完成任务等同继续（与抖音版一致）', async () => {
  const pages = {}
  for (let i = 0; i < 6; i += 1) {
    pages[i === 0 ? '' : `u${i}`] = { items: [item(`u${i}`)], next: i === 5 ? '' : `u${i + 1}` }
  }
  const engine = fakeEngine({ pages })
  const { router, store } = await boot(engine)

  await router.invoke('collectionStart', { mode: 'update' })
  await settle()
  await router.invoke('collectionControl', { action: 'pause' })
  const paused = await waitIdle(router)
  const atPause = { id: paused.id, cursor: paused.cursor, pages: paused.pages }
  const savedCursor = store.meta.resumeCursor
  assert.ok(atPause.pages < 6, '应该还没跑完')

  // 界面上的「采集喜欢」在任务没跑完时应该等同「继续」，而不是开一个新任务从 0 开始
  const again = (await router.invoke('collectionStart', { mode: 'update' })).data
  assert.strictEqual(again.id, atPause.id, 'update 不该开新任务')
  const done = await waitIdle(router)
  assert.strictEqual(done.status, 'completed')
  assert.strictEqual(engine.calls.length, 2, '应该只再起一轮采集')
  assert.strictEqual(engine.calls[1].startCursor, savedCursor, '这一轮从断点发起，不是从 0')
  assert.strictEqual(done.pages, 6, '页数接着累加，整轮正好 6 页')
})

ok('按钮分工：向下采集只走历史游标，更新顶部只查顶部、不动历史断点', async () => {
  const pages = {
    '': { items: [item('top-old')], next: 'h1' },
    deep1: { items: [item('deep-a')], next: 'deep2' },
    deep2: { items: [item('deep-b')], next: '' }
  }
  const engine = fakeEngine({ pages })
  const { router, store } = await boot(engine, ['top-old'])
  store.meta.resumeCursor = 'deep1'
  store.saveMeta()

  // 1. 向下采集：直接从 deep1 开始，不先访问顶部 ''
  await router.invoke('collectionAction', { source: 'likes', action: 'down' })
  const downDone = await waitIdle(router)
  assert.strictEqual(engine.calls[0].startCursor, 'deep1', '向下采集必须直接以历史游标发起')
  assert.strictEqual(downDone.status, 'completed')
  assert.strictEqual(downDone.added, 2, '向下采集只从断点往后采到 2 条')
  assert.strictEqual(store.meta.resumeCursor, '', '翻到底后清空历史游标')

  // 2. 已到末尾后再点向下采集：直接收工，不去更新顶部
  const callsBefore = engine.calls.length
  await router.invoke('collectionAction', { source: 'likes', action: 'down' })
  const noop = await waitIdle(router)
  assert.strictEqual(engine.calls.length, callsBefore, '历史到底后不应发起任何接口采集')
  assert.strictEqual(noop.status, 'completed')
  assert.ok(String(noop.reason).includes('历史已经采集到底'), JSON.stringify(noop))

  // 3. 更新顶部：从 '' 检查到整页已收录就停，绝不转入 deep1 历史游标
  store.meta.resumeCursor = 'deep1'
  store.saveMeta()
  const callsBeforeTop = engine.calls.length
  await router.invoke('collectionAction', { source: 'likes', action: 'top' })
  const topDone = await waitIdle(router)
  assert.strictEqual(engine.calls.length, callsBeforeTop + 1, '顶部一页已收录应只翻 1 页')
  assert.strictEqual(engine.calls[callsBeforeTop].startCursor, '')
  assert.strictEqual(topDone.status, 'completed')
  assert.strictEqual(topDone.phase, 'head')
  assert.strictEqual(store.meta.resumeCursor, 'deep1', '更新顶部不能改动历史断点')
})

;(async () => {
  await Promise.all(pending)
  const failed = results.filter((r) => r[0] === 'FAIL')
  for (const [st, name] of results) console.log(st.padEnd(5), name)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length ? 1 : 0)
})()
