// 命令路由：实现抖音版渲染层会调用的全部命令，把快手数据喂给它
// 返回值必须严格遵循 shared/contracts.ts 里定义的形状，否则渲染层会崩。
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { app, shell, dialog, clipboard, BrowserWindow } = require('electron')
const { queryPage, selectItems, buildOverview, toWork, toMedia } = require('./shapes')
const { RuntimeLog } = require('./events')

const ACCOUNT_ID = 'ks-local'
const MAX_BATCH_SIZE = 100

const now = () => Date.now()

function emptyCollection(accountId, mode) {
  return {
    id: randomUUID(),
    accountId,
    mode,
    phase: 'head',
    status: 'running',
    cursor: '',
    backfillCursor: null,
    tailCursor: null,
    pages: 0,
    received: 0,
    added: 0,
    reason: null,
    errorCode: null,
    updatedAt: now()
  }
}

function emptyFavorites(accountId) {
  return {
    id: randomUUID(),
    accountId,
    stage: 'all',
    folderId: null,
    cursor: '',
    status: 'running',
    pages: 0,
    received: 0,
    added: 0,
    foldersDone: 0,
    foldersTotal: 1,
    reason: null,
    errorCode: null,
    updatedAt: now()
  }
}

function createRouter(ctx) {
  // dataDir：快手自己的数据根目录（独立于抖音版 userData），由统一主进程注入
  const { store, prefs, player, engine, getWindow, notify, dataDir } = ctx
  const appDataDir = dataDir || app.getPath('userData')

  const state = {
    collection: null,
    collectionActivity: null,
    favorites: null,
    favoritesActivity: null,
    unlike: null,
    unlikeItems: [],
    authentication: null,
    health: null,
    metricsError: null,
    busy: false,
    // 运行记录：必须是统一版 RuntimeEvent 形状，否则「任务」页会整窗空白
    events: new RuntimeLog()
  }

  // ---------- 任务卡落盘 ----------
  // 断点续采不止要把游标写进 meta，任务卡本身也得留着：
  // 否则重启后界面显示「采集喜欢」、计数归零，用户会以为又从第 1 页开始了。
  const TASKS_FILE = path.join(store.dir, 'tasks.json')

  // 评论数刷新任务使用一个临时的 task 形状驱动全局进度条，不写入 tasks.json
  let metricsTaskId = null
  function saveTasks() {
    try {
      const tmp = TASKS_FILE + '.tmp'
      const collection = metricsTaskId && state.collection?.id === metricsTaskId ? null : state.collection
      fs.writeFileSync(tmp, JSON.stringify({ collection, favorites: state.favorites }))
      fs.renameSync(tmp, TASKS_FILE)
    } catch {}
  }

  function loadTasks() {
    let changed = false
    try {
      if (!fs.existsSync(TASKS_FILE)) return
      const raw = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'))
      for (const key of ['collection', 'favorites']) {
        const task = raw[key]
        if (!task || !task.accountId) continue
        // 上次是直接关掉/杀掉的，进程早没了，标成「已暂停」才符合实际，也才能点「继续」
        if (task.status === 'running') {
          task.status = 'paused'
          task.reason = '应用已关闭，进度已保存，点「继续采集」接着采。'
          changed = true
        }
        state[key] = task
      }
    } catch {}
    // 改判过的状态要写回去，否则文件里永远留着 running，看着像「还卡在采集」
    if (changed) saveTasks()
  }

  loadTasks()

  // ---------- 账号 ----------
  function account() {
    const userId = store.meta.userId || ''
    const nickname = store.meta.nickname || ''
    // name 是本地名称，nickname 是快手昵称；两者相同时渲染层会显示成「a(a)」，所以别用昵称兜底
    const name = store.meta.accountName || (userId ? '快手账号' : '未登录')
    return {
      id: ACCOUNT_ID,
      name,
      remoteId: userId || null,
      nickname: nickname || null,
      avatarUrl: store.meta.avatarUrl || null,
      createdAt: store.meta.createdAt || now(),
      lastVerifiedAt: store.meta.lastVerifiedAt || store.meta.lastCollectAt || null
    }
  }

  // ---------- 快照 ----------
  function snapshot() {
    const acc = account()
    const collectRunning = state.collection && state.collection.status === 'running'
    const favRunning = state.favorites && state.favorites.status === 'running'
    const unlikeRunning = state.unlike && state.unlike.status === 'running'
    return {
      health: state.health,
      recovery: [],
      accessChecks: [],
      favorites: state.favorites,
      favoritesUpdate: null,
      favoritesActivity: state.favoritesActivity,
      accounts: store.meta.userId || store.items.length ? [acc] : [acc],
      activeAccountId: ACCOUNT_ID,
      theme: prefs.theme,
      engine: {
        status: engine.win && !engine.win.isDestroyed() ? 'ready' : 'stopped',
        accountId: ACCOUNT_ID
      },
      authentication: state.authentication,
      busy: !!state.busy || !!(collectRunning || favRunning || unlikeRunning),
      collection: state.collection,
      collectionActivity: state.collectionActivity,
      unlike: state.unlike,
      metricsError: state.metricsError,
      metricsPending: store.items.reduce(
        (count, it) =>
          count +
          ((it.liked !== false || it.collected) &&
          typeof it.commentCount !== 'number' &&
          !it.commentUnavailable
            ? 1
            : 0),
        0
      ),
      libraryRevision: prefs.libraryRevision,
      playback: player.state(),
      playbackPreferences: prefs.playbackPreferences,
      appPreferences: prefs.appPreferences,
      version: app.getVersion ? app.getVersion() : '1.0.0'
    }
  }

  function bump() {
    notify()
  }

  function normalizeFilter(input = {}) {
    const rawYear = input.year
    return {
      search: input.search || '',
      author: input.author || undefined,
      pastPublicationBeforeYear:
        input.pastPublicationBeforeYear !== undefined && input.pastPublicationBeforeYear !== null
          ? Number(input.pastPublicationBeforeYear)
          : undefined,
      mediaType: input.mediaType || 'all',
      // 年份/月份一律转成数字：渲染层若哪天传成字符串 "2019"，
      // 比较会静默失效（筛选看着有值却不过滤）；'unknown' 表示未识别发布年份
      year: rawYear === 'unknown' ? 'unknown' : rawYear ? Number(rawYear) : null,
      month: input.month ? Number(input.month) : null,
      sort: input.sort || 'published',
      order: input.order === 'asc' ? 'asc' : 'desc',
      source: input.source || 'likes',
      folderId: input.folderId || null
    }
  }

  // ---------- 采集 ----------
  // 两段式，和抖音版 collection.ts / database.ts 的 startCollection 同口径：
  //   head     ：从列表头部逐页检查「有没有新内容」，遇到整页都已收录就收工；
  //   backfill ：从历史断点老老实实翻到末尾，不做「已收录就停」的判断。
  // 关键在于 backfillCursor 只由 backfill 阶段推进——head 阶段的游标绝不能写进历史断点，
  // 否则一次头部检查就会把「已经翻到第 600 页」的进度冲回到第 1 页。
  const END_REASONS = {
    'end-of-list': '平台已返回列表末尾。',
    'incremental-complete': '新增更新已完成。',
    'already-collected': '本页均已收录，本轮新增检查结束。'
  }

  async function runCollection(mode, feed, options = {}) {
    const isFav = feed === 'favorites'
    // 引擎同一时刻只能跑一个采集，别在忙的时候再启一个把它打崩
    if (state.busy) {
      const current = isFav ? state.favorites : state.collection
      if (current) return current
    }
    const cursorKey = isFav ? 'favResumeCursor' : 'resumeCursor'
    const savedBackfill = store.meta[cursorKey] || ''
    const previous = isFav ? state.favorites : state.collection
    // 从暂停/停止的同一个任务接着跑：阶段、游标、计数器都沿用
    const reuse = !!options.resume && previous && previous.status !== 'completed'
    // history = 只做「向下采集」的历史阶段；top = 界面「更新顶部」只做纯 head 检查
    const historyOnly = mode === 'history'
    const topOnly = mode === 'top'

    let task
    if (reuse) {
      task = previous
    } else {
      task = isFav ? emptyFavorites(ACCOUNT_ID) : emptyCollection(ACCOUNT_ID, mode)
      // incremental/top = 头部检查；history = 历史断点；旧 update 保留两段式兼容
      const hasPrior = !!previous || !!savedBackfill
      const head = topOnly || (!historyOnly && (mode === 'incremental' || (mode === 'update' && hasPrior)))
      task.phase = head ? 'head' : 'backfill'
      task.cursor = historyOnly
        ? savedBackfill
        : mode === 'recheck'
          ? previous?.tailCursor || savedBackfill || ''
          : head
            ? ''
            : savedBackfill
      task.backfillCursor =
        historyOnly || topOnly || mode === 'incremental'
          ? mode === 'incremental' && !topOnly
            ? head && savedBackfill
              ? savedBackfill
              : null
            : null
          : head && savedBackfill
            ? savedBackfill
            : null
      task.tailCursor = null
      task.pages = 0
      task.received = 0
      task.added = 0
    }

    const startCursor = task.cursor || ''
    // 页数是「这个任务累计翻了多少页」，续采时要在原有基础上加，不能归零
    const pagesBase = reuse ? Number(task.pages) || 0 : 0
    task.status = 'running'
    task.reason = null
    task.errorCode = null
    task.updatedAt = now()
    if (isFav) state.favorites = task
    else state.collection = task
    state.busy = true
    bump()
    saveTasks()

    let stopKind = null
    state.stop = (kind) => {
      stopKind = kind === 'pause' ? 'pause' : 'stop'
    }

    ;(async () => {
      try {
        const profileUrl = store.meta.profileUrl || (await engine.discoverProfile())
        store.meta.profileUrl = profileUrl
        const uid = (String(profileUrl).match(/profile\/([\w-]+)/) || [])[1] || ''
        if (uid) store.meta.userId = uid
        store.saveMeta()

        const res = await engine.collectLikes({
          profileUrl,
          feed,
          startCursor,
          shouldStop: () => !!stopKind,
          onCheckpoint: (cursor) => {
            // 每页写一次检查点：哪怕直接杀进程，下次也是从这一页继续
            task.cursor = cursor
            task.updatedAt = now()
            // 只有 backfill 阶段才推进历史断点，head 检查的游标只留在任务卡里
            if (task.phase === 'backfill') {
              store.meta[cursorKey] = cursor
              store.saveMeta()
            }
            saveTasks()
          },
          onPage: async (pageNo, items) => {
            const r = store.upsertMany(items, feed)
            task.pages = pagesBase + pageNo
            task.received += items.length
            task.added += r.added
            task.updatedAt = now()
            bump()

            // head 阶段：整页都是已经收录过的 → 本轮新增检查到此为止
            if (task.phase === 'head' && items.length > 0 && r.added === 0) {
              if (mode === 'incremental') return { added: r.added, end: 'incremental-complete' }
              const jump = task.backfillCursor
              if (jump) {
                // 头部已经确认没有新的了，转到历史断点接着往后翻
                task.phase = 'backfill'
                task.cursor = jump
                task.backfillCursor = null
                task.updatedAt = now()
                saveTasks()
                bump()
                return { added: r.added, jumpTo: jump }
              }
              return { added: r.added, end: 'already-collected' }
            }
            return { added: r.added }
          }
        })

        task.status = stopKind === 'pause' ? 'paused' : stopKind ? 'stopped' : 'completed'
        if (res.pageNo) task.pages = pagesBase + res.pageNo
        task.reason = stopKind
          ? stopKind === 'pause'
            ? '已暂停，进度已保存，点「继续采集」接着采。'
            : '已停止，进度已保存。'
          : END_REASONS[res.reason] || res.reason || null
        task.updatedAt = now()
        if (isFav) store.meta.lastFavCollectAt = now()
        else store.meta.lastCollectAt = now()

        if (res.reason === 'end-of-list') {
          // 真的触底了：历史断点清空并记 done 标记，末尾位置留作「复查末尾」的起点
          task.tailCursor = res.nextCursor || task.cursor || null
          task.phase = 'backfill'
          task.cursor = ''
          task.backfillCursor = null
          store.meta[cursorKey] = ''
          store.meta[isFav ? 'favHistoryDone' : 'historyDone'] = true
        } else if (task.phase === 'backfill') {
          // 中断（暂停/停止/出错）一律保留断点，下次接着采
          store.meta[cursorKey] = res.nextCursor || task.cursor || startCursor || ''
          task.cursor = store.meta[cursorKey]
        }
        // head 阶段没跳转就结束时（already-collected / incremental），历史断点原样保留
        store.saveMeta()
        prefs.bumpLibrary()
        saveTasks()

        // 采集结束时页面还停在主页上，顺手把昵称/头像补上，账号区就不用显示「未核验」
        try {
          const info = await engine.readProfileInfo(profileUrl)
          if (info.nickname) store.meta.nickname = info.nickname
          if (info.avatarUrl) store.meta.avatarUrl = info.avatarUrl
          if (info.userId) store.meta.userId = info.userId
          store.meta.lastVerifiedAt = now()
          store.meta.createdAt = store.meta.createdAt || now()
          store.saveMeta()
        } catch {}
      } catch (e) {
        task.status = 'stopped'
        task.errorCode = 'COLLECT_FAILED'
        task.reason = String((e && e.message) || e)
        task.updatedAt = now()
        // 出错也别丢断点：保留最后一次检查点（onCheckpoint 已经写过）
      } finally {
        state.busy = false
        state.stop = null
        bump()
        saveTasks()
      }
    })()

    return task
  }

  // 获取快手喜欢/收藏作品的真实评论数（GraphQL visionCommentList 批量查询）
  function startMetricsRefresh() {
    if (state.busy || (state.collection && state.collection.status === 'running'))
      throw new Error('已有任务在运行，请先停止当前任务。')
    if (engine.busy) throw new Error('采集窗口正忙，请稍后再试。')
    state.metricsError = null
    const all = store.items.filter((it) => it.liked !== false || it.collected)
    if (!all.length) throw new Error('本地还没有喜欢或收藏作品，请先采集。')
    // 只补没尝试过的缺失项；平台明确没有返回的条目记为不可用，不再反复从头请求
    const targets = all.filter((it) => typeof it.commentCount !== 'number' && !it.commentUnavailable)
    // 已获取过评论数的条目作为对照：批量全为 null 时用它区分「这些作品不可用」与「未登录/被限流」
    const controlId = store.items.find((it) => typeof it.commentCount === 'number')?.id || null
    const task = emptyCollection(ACCOUNT_ID, 'full')
    task.phase = 'backfill'
    task.cursor = ''
    task.added = 0
    if (!targets.length) {
      task.status = 'completed'
      task.reason = '所有作品的评论数都已处理。'
      state.collection = task
      bump()
      return task
    }
    state.collection = task
    metricsTaskId = task.id
    state.busy = true
    let cancelled = false
    state.stop = () => {
      cancelled = true
    }
    bump()
    const total = targets.length
    // 快手 GraphQL 单次最多 5 个根查询（超过会报 max root selections: 5）
    const BATCH = 5
    let processed = task.received,
      updated = 0
    ;(async () => {
      try {
        for (let offset = 0; offset < total; offset += BATCH) {
          if (cancelled || state.collection?.id !== task.id || state.collection.status !== 'running') break
          const batch = targets.slice(offset, offset + BATCH).map((it) => it.id)
          let counts = null
          for (let attempt = 1; attempt <= 3 && counts === null; attempt += 1) {
            try {
              counts = await engine.fetchCommentCounts(batch)
              if (Object.keys(counts).length === 0) {
                // 整批 null 可能是限流/登录失效；若对照条目能取到，则本批确实是平台不返回评论数的作品
                const probe =
                  controlId && !batch.includes(controlId)
                    ? await engine.fetchCommentCounts([controlId])
                    : null
                if (!probe || Object.keys(probe).length === 0)
                  throw new Error('快手没有返回评论数（可能需要重新登录快手，或请求已被限制，请稍后再试）')
              }
            } catch (error) {
              if (attempt === 3) throw error
              counts = null
              await new Promise((resolve) => setTimeout(resolve, 1500 * attempt))
            }
          }
          if (cancelled) break
          const fetched = counts || {}
          updated += store.setCommentCounts(fetched)
          // 平台对已删除/不可见/不支持评论的作品会返回 null：标记为已处理，避免每次点击都重复查这几十条
          store.markCommentUnavailable(batch.filter((id) => typeof fetched[id] !== 'number'))
          processed += batch.length
          task.pages += 1
          task.received = processed
          task.added = updated
          task.updatedAt = now()
          prefs.bumpLibrary()
          bump()
          if (offset + BATCH < total) await new Promise((resolve) => setTimeout(resolve, 400))
        }
        if (state.collection?.id === task.id) {
          task.updatedAt = now()
          if (task.status === 'running') task.status = 'completed'
        }
      } catch (error) {
        state.metricsError = '获取评论数中断：' + String((error && error.message) || error)
        // 失败/限流时不把它留成普通采集任务，避免误点「向下采集」触发喜欢采集
        if (state.collection?.id === task.id) state.collection = null
      } finally {
        if (state.collection?.id === task.id) state.collection = null
        if (metricsTaskId === task.id) metricsTaskId = null
        state.busy = false
        state.stop = null
        bump()
      }
    })()
    return task
  }

  // ---------- 命令表 ----------
  const handlers = {
    snapshot: () => snapshot(),

    theme: ({ theme }) => {
      prefs.setTheme(theme)
      bump()
      return null
    },

    appPreferences: ({ preferences }) => {
      const value = prefs.patchAppPreferences(preferences || {})
      const win = getWindow()
      if (win && value.zoom) win.webContents.setZoomFactor(value.zoom)
      bump()
      return value
    },

    playbackPreferences: ({ preferences }) => {
      const value = prefs.setPlaybackPreferences(preferences || {})
      bump()
      return value
    },

    windowPresentation: () => null,

    query: (input = {}) =>
      queryPage(store.items, normalizeFilter(input), input.offset || 0, input.limit || 60),

    libraryOverview: () => {
      const overview = buildOverview(store.items, ACCOUNT_ID, store.folders().length)
      overview.metadataBytes = fs.existsSync(store.file) ? fs.statSync(store.file).size : 0
      return overview
    },

    matchingIds: (input = {}) => {
      const ids = selectItems(store.items, normalizeFilter(input)).map((i) => i.id)
      if (Array.isArray(input.selectedIds)) {
        const picked = new Set(input.selectedIds)
        return ids.filter((id) => picked.has(id)).slice(0, MAX_BATCH_SIZE)
      }
      if (Array.isArray(input.excludeIds) && input.excludeIds.length) {
        const excluded = new Set(input.excludeIds)
        return ids.filter((id) => !excluded.has(id))
      }
      return ids
    },

    deleteLocal: ({ workIds }) => {
      const removed = store.remove(workIds || [])
      prefs.bumpLibrary()
      if (player.state()) bump()
      bump()
      return { removed }
    },

    media: async ({ workId }) => {
      const item = store.byId.get(workId)
      if (!item) throw new Error('本地没有这条记录')
      if (item.kind !== 'video') return toMedia(item)
      // 每次取播放地址都刷新 manifest：旧采集的 CDN 域名可能已无法解析；
      // 刷新失败或超时则回退到本地地址，保证离线/接口异常时仍有兜底
      try {
        const fresh = await engine.fetchVideoSources(workId)
        if (fresh.length) {
          if (item.videoUrl !== fresh[0]) {
            const hostOf = (url) => {
              try {
                return new URL(url).hostname
              } catch {
                return ''
              }
            }
            const oldHost = hostOf(item.videoUrl)
            item.videoUrl = fresh[0]
            // 节点域名变化时落盘一次即可；不要每次播放都重写 13MB 的 items.json
            if (hostOf(fresh[0]) !== oldHost) store.save()
          }
          return toMedia(item, fresh)
        }
      } catch {
        // fall through to stored URL
      }
      return toMedia(item)
    },

    original: ({ workId }) => {
      shell.openExternal(`https://www.kuaishou.com/short-video/${workId}`).catch(() => {})
      return null
    },

    copyWorkLink: ({ workId }) => {
      clipboard.writeText(`https://www.kuaishou.com/short-video/${workId}`)
      return null
    },

    // ---------- 播放队列 ----------
    queueMonths: (input) => player.months(input),
    queueCreate: (input) => {
      const value = player.create(input)
      bump()
      return value
    },
    queueResume: () => player.resume(),
    queueMove: ({ target }) => player.move(target),
    queueProgress: (input) => player.progress(input),
    queueEnd: (input) => player.end(input),
    queueReplay: () => player.replay(),
    queueDismiss: () => {
      const value = player.dismiss()
      bump()
      return value
    },
    queueItems: ({ offset, limit }) => player.items(offset || 0, limit || 50),
    cancelMedia: () => null,

    // ---------- 采集 ----------
    // update = 继续（有断点就接着采），incremental = 只查头部新增，recheck = 停在末尾时复查
    // 新版渲染层的「更新顶部 / 向下采集 / 停止」统一走 collectionAction，这里映射到同一套两段式采集
    collectionAction: ({ source = 'likes', action }) => {
      const feed = source === 'favorites' ? 'favorites' : 'likes'
      const previous = feed === 'favorites' ? state.favorites : state.collection
      if (action === 'stop') {
        if (state.stop) state.stop('stop')
        if (previous) {
          previous.status = 'stopped'
          previous.updatedAt = now()
        }
        bump()
        saveTasks()
        return null
      }
      const cursorKey = feed === 'favorites' ? 'favResumeCursor' : 'resumeCursor'
      const isFav = feed === 'favorites'
      if (action === 'top') {
        // 更新顶部：只从最新头部检查新增，撞到整页已收录就结束；绝不转入历史回补
        void runCollection('top', feed)
        return null
      }
      // 向下采集：只看历史游标。若上一张卡是「更新顶部」或已停止的 top，也不能拿它去 resume 顶部。
      const savedCursor = store.meta[cursorKey] || ''
      if (savedCursor) {
        void runCollection('history', feed)
        return null
      }
      if (store.meta[isFav ? 'favHistoryDone' : 'historyDone']) {
        // 历史已经确认翻过底：不做无意义的向下重扫，也不顺带更新顶部
        const task = isFav ? emptyFavorites(ACCOUNT_ID) : emptyCollection(ACCOUNT_ID, 'history')
        task.phase = 'backfill'
        task.status = 'completed'
        task.reason = '历史已经采集到底；如需新作品请点击「更新顶部」。'
        task.tailCursor = previous?.tailCursor || null
        task.updatedAt = now()
        if (isFav) state.favorites = task
        else state.collection = task
        saveTasks()
        bump()
        return null
      }
      // 从未建过历史游标（全新首次点向下采集）：从第一页开始一路往后翻
      void runCollection('history', feed)
      return null
    },

    collectionStart: ({ mode }) => {
      const wanted = mode || 'update'
      // 新版渲染层的「刷新互动数据」入口：快手用它批量补真实评论数（兼容旧 like-order 调用）
      if (wanted === 'like-order' || wanted === 'refresh') return startMetricsRefresh()
      const previous = state.collection
      // 与抖音版一致：update 遇到没跑完的任务等同「继续」
      if (wanted === 'update' && previous && previous.status !== 'completed') {
        return runCollection(previous.mode || 'update', 'likes', { resume: true })
      }
      return runCollection(wanted, 'likes')
    },

    collectionControl: ({ action }) => {
      if (action === 'stop' || action === 'pause') {
        if (state.stop) state.stop(action)
        if (state.collection) {
          state.collection.status = action === 'pause' ? 'paused' : 'stopped'
          state.collection.updatedAt = now()
        }
        bump()
        saveTasks()
        return state.collection
      }
      // resume：从已保存的断点继续，计数不清零
      return runCollection(state.collection?.mode || 'update', 'likes', { resume: true })
    },

    collectPage: async () => {
      const previous = state.collection
      const task = await runCollection('update', 'likes', {
        resume: !!previous && previous.status !== 'completed'
      })
      return {
        received: task.received,
        added: task.added,
        hasMore: task.status === 'running',
        cursor: task.cursor || ''
      }
    },

    stopRequest: () => {
      if (state.stop) state.stop()
      return null
    },

    login: async () => {
      state.authentication = {
        accountId: ACCOUNT_ID,
        kind: 'login',
        status: 'waiting',
        message: '请在弹出窗口完成快手登录'
      }
      bump()
      try {
        await engine.ensureWindow()
        engine.show()
        const win = engine.win
        if (!win.webContents.getURL()) await win.loadURL('https://www.kuaishou.com/new-reco')
        state.authentication = null
        bump()
        return null
      } catch (e) {
        state.authentication = {
          accountId: ACCOUNT_ID,
          kind: 'login',
          status: 'failed',
          message: String((e && e.message) || e)
        }
        bump()
        throw e
      }
    },

    // 新版任务页的「核验状态」：确认登录态与主页可访问，并刷新健康快照
    checkHealth: async () => {
      const at = now()
      const fail = (code, message) => {
        state.health = {
          accountId: ACCOUNT_ID,
          status: 'abnormal',
          checking: false,
          checkedAt: at,
          entries: [{ operation: 'self', status: 'abnormal', code, at, failures: 1 }]
        }
        bump()
        throw new Error(message)
      }
      try {
        const logged = await engine.isLoggedIn()
        if (!logged) {
          await engine.ensureWindow()
          engine.show()
          fail('LOGIN_PENDING', '请先在快手窗口完成登录，再点击“核验状态”。')
        }
        const profileUrl = store.meta.profileUrl
        if (!profileUrl) fail('INVALID_INPUT', '还没有快手主页地址，请先完成一次采集。')
        const info = await engine.readProfileInfo(profileUrl)
        store.meta.userId = info.userId || store.meta.userId
        store.meta.nickname = info.nickname || store.meta.nickname
        store.meta.avatarUrl = info.avatarUrl || store.meta.avatarUrl
        store.meta.lastVerifiedAt = at
        store.meta.createdAt = store.meta.createdAt || at
        store.saveMeta()
        const entries = ['self', 'likes', 'favorites', 'folders', 'folderItems'].map((operation) => ({
          operation,
          status: 'normal',
          code: null,
          at,
          failures: 0
        }))
        state.health = {
          accountId: ACCOUNT_ID,
          status: 'normal',
          checking: false,
          checkedAt: at,
          entries
        }
        prefs.bumpLibrary()
        bump()
        return state.health
      } catch (e) {
        if (state.health && state.health.checkedAt === at) throw e
        const message = String((e && e.message) || e)
        return fail(/登录/.test(message) ? 'LOGIN_PENDING' : 'API_REJECTED', message)
      }
    },

    probe: async () => {
      const profileUrl = store.meta.profileUrl
      if (!profileUrl) throw new Error('还没有主页地址，请先采集一次')
      const info = await engine.readProfileInfo(profileUrl)
      store.meta.userId = info.userId || store.meta.userId
      store.meta.nickname = info.nickname || store.meta.nickname
      store.meta.avatarUrl = info.avatarUrl || store.meta.avatarUrl
      store.meta.lastVerifiedAt = now()
      store.meta.createdAt = store.meta.createdAt || now()
      store.saveMeta()
      bump()
      return account()
    },

    releaseEngine: async () => {
      await engine.destroy()
      bump()
      return null
    },

    runtimeEvents: () => state.events.list(),

    // ---------- 收藏 ----------
    favoritesStart: () => {
      const previous = state.favorites
      if (previous && previous.status !== 'completed' && previous.status !== 'stopped') {
        return runCollection(previous.mode || 'update', 'favorites', { resume: true })
      }
      return runCollection('update', 'favorites')
    },

    favoritesProbe: () => {
      const count = store.items.filter((item) => item.collected).length
      return { stage: 'all', count, skipped: 0, hasMore: false }
    },

    favoritesControl: ({ action }) => {
      if (action === 'stop' || action === 'pause') {
        if (state.stop) state.stop(action)
        if (state.favorites) {
          state.favorites.status = action === 'pause' ? 'paused' : 'stopped'
          state.favorites.updatedAt = now()
        }
        bump()
        saveTasks()
        return state.favorites
      }
      return runCollection(state.favorites?.mode || 'update', 'favorites', { resume: true })
    },

    favoriteFolders: () => store.folders(),

    favoriteStatus: ({ workId }) => {
      const item = store.byId.get(workId)
      return { collected: !!(item && item.collected) }
    },

    favoriteEditor: ({ workId }) => {
      const folders = store.folders()
      return {
        token: randomUUID(),
        accountId: ACCOUNT_ID,
        workId,
        collected: !!(store.byId.get(workId) || {}).collected,
        localCount: folders[0] ? folders[0].localCount : 0,
        folders
      }
    },

    favoriteSave: ({ workId, folderIds }) => {
      // 快手没有多收藏夹，只能标记为已收藏
      const ok = store.setCollected(workId, true)
      prefs.bumpLibrary()
      bump()
      return { collected: true, foldersAdded: ok ? 1 : 0 }
    },

    favoriteCreateFolder: () => {
      throw new Error('快手没有自定义收藏夹，无需新建')
    },

    // ---------- 取消点赞 ----------
    unlikeStart: async ({ workIds, source, mode }) => {
      const ids = workIds || []
      const task = {
        id: randomUUID(),
        accountId: ACCOUNT_ID,
        source: source || 'likes',
        mode: mode || 'batch',
        remoteId: store.meta.userId || '',
        status: 'running',
        reason: null,
        errorCode: null,
        createdAt: now(),
        updatedAt: now(),
        total: ids.length,
        pending: ids.length,
        inflight: 0,
        success: 0,
        failed: 0,
        unknown: 0
      }
      state.unlike = task
      state.unlikeItems = ids.map((id, i) => ({
        position: i + 1,
        workId: id,
        title: (store.byId.get(id) || {}).caption || id,
        status: 'pending',
        reason: null,
        errorCode: null
      }))
      bump()

      ;(async () => {
        try {
          if (task.source === 'favorites') {
            // 快手取消收藏的接口尚未接入，明确失败而不是假装成功
            for (const it of state.unlikeItems) {
              it.status = 'failed'
              it.reason = '暂不支持取消快手收藏'
              it.errorCode = 'UNSUPPORTED'
            }
            task.failed = task.total
            task.pending = 0
          } else {
            const profileUrl = store.meta.profileUrl
            if (!profileUrl) throw new Error('请先采集一次，以确定主页地址')
            const sig = await engine.prefetchUnlikeSignature(profileUrl)
            if (!sig) throw new Error('未能获取取消点赞签名')
            for (const it of state.unlikeItems) {
              if (task.status !== 'running') break
              const item = store.byId.get(it.workId)
              it.status = 'inflight'
              task.inflight = 1
              task.pending = Math.max(0, task.pending - 1)
              bump()
              const r = item ? await engine.unlikeOne(sig.url, item) : { ok: false, result: null }
              it.status = r.ok ? 'success' : 'failed'
              if (r.ok) {
                task.success += 1
                store.markUnliked([it.workId])
              } else {
                task.failed += 1
                it.reason = r.errorMsg || '接口未返回成功'
              }
              task.inflight = 0
              task.updatedAt = now()
              bump()
              await new Promise((res) => setTimeout(res, 900))
            }
          }
          task.status = 'completed'
        } catch (e) {
          task.status = 'stopped'
          task.reason = String((e && e.message) || e)
          task.errorCode = 'UNLIKE_FAILED'
        } finally {
          task.updatedAt = now()
          prefs.bumpLibrary()
          bump()
        }
      })()

      return task
    },

    unlikeControl: ({ action }) => {
      if (state.unlike && (action === 'stop' || action === 'resume')) {
        if (action === 'stop') state.unlike.status = 'stopped'
        state.unlike.updatedAt = now()
        bump()
      }
      return state.unlike
    },

    unlikeItems: ({ offset = 0, limit = 50 }) => ({
      items: state.unlikeItems.slice(offset, offset + limit),
      total: state.unlikeItems.length
    }),

    unlikeHistory: () => (state.unlike ? [state.unlike] : []),
    unlikeVerify: () => state.unlike,

    // ---------- 统一版新增能力：快手暂未接入 ----------
    // 对应入口在快手模式的界面上已隐藏；这里保留明确提示，避免误调时出现内部命令名。
    likeCurrent: () => {
      throw new Error('快手版暂不支持在播放器中点赞，请在快手页面操作。')
    },
    comments: () => {
      throw new Error('快手版暂不支持在应用内查看评论，可复制作品链接到浏览器查看。')
    },
    exportMobileLibrary: () => {
      throw new Error('快手版暂不支持导出移动版清单。')
    },
    moveDataFolder: () => {
      throw new Error('快手版使用独立的数据目录，不支持在这里迁移。')
    },
    localFolders: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },
    localStatus: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },
    localFolderChange: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },
    localAdd: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },
    localTransfer: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },
    localRemove: () => {
      throw new Error('快手版暂不支持本地库功能。')
    },

    // ---------- 导入导出 ----------
    exportLibrary: async (input) => {
      const filter = normalizeFilter(input.filter || (input.source && input.source.filter) || {})
      let rows
      if (input.source && input.source.type === 'ids') {
        rows = (input.source.ids || []).map((id) => store.byId.get(id)).filter(Boolean)
      } else {
        rows = selectItems(store.items, filter)
      }
      if (!rows.length) throw new Error('当前范围没有可导出的内容')
      const stamp = new Date().toISOString().slice(0, 10)
      const { canceled, filePath } = await dialog.showSaveDialog(getWindow(), {
        title: '导出元数据',
        defaultPath: `kuaishou-library-${stamp}.json`,
        filters: [
          { name: 'JSON', extensions: ['json'] },
          { name: 'CSV', extensions: ['csv'] }
        ]
      })
      if (canceled || !filePath) return null
      if (/\.csv$/i.test(filePath)) {
        const { buildCsv } = require('../export')
        fs.writeFileSync(filePath, buildCsv(rows), 'utf8')
      } else {
        const payload = {
          version: 1,
          source: 'kuaishou',
          exportedAt: new Date().toISOString(),
          count: rows.length,
          items: rows
        }
        fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8')
      }
      return { fileName: path.basename(filePath), count: rows.length }
    },

    importLibrary: async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(getWindow(), {
        title: '选择要合并的元数据文件',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (canceled || !filePaths || !filePaths.length) return null
      const fileName = path.basename(filePaths[0])
      let raw = null
      try {
        raw = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'))
      } catch {
        throw new Error('文件不是合法的 JSON')
      }
      const items = Array.isArray(raw) ? raw : raw.items
      if (!Array.isArray(items)) throw new Error('文件里没有 items 数组')
      const seen = new Set()
      let duplicates = 0
      let newCount = 0
      let existing = 0
      for (const it of items) {
        if (!it || !it.id) continue
        if (seen.has(it.id)) {
          duplicates += 1
          continue
        }
        seen.add(it.id)
        if (store.byId.has(it.id)) existing += 1
        else newCount += 1
      }
      state.import = { token: randomUUID(), fileName, items }
      return {
        token: state.import.token,
        accountId: ACCOUNT_ID,
        accountName: account().name,
        fileName,
        sourceLabel: '快手收藏夹',
        total: items.length,
        newCount,
        existingCount: existing,
        duplicates
      }
    },

    importCommit: () => {
      if (!state.import) throw new Error('没有待合并的文件')
      const { items } = state.import
      const before = store.items.length
      const rows = items.filter((i) => i && i.id).map((i) => ({ ...i, collected: !!i.collected }))
      const r = store.upsertMany(rows, 'likes')
      state.import = null
      prefs.bumpLibrary()
      bump()
      return {
        received: items.length,
        added: Math.max(0, store.items.length - before),
        duplicates: r.updated
      }
    },

    importCancel: () => {
      state.import = null
      return null
    },

    // ---------- 数据与诊断 ----------
    dataInfo: () => {
      const backups = path.join(appDataDir, 'backups')
      let count = 0
      let bytes = 0
      try {
        for (const f of fs.readdirSync(backups)) {
          const p = path.join(backups, f)
          try {
            bytes += fs.statSync(p).size
            count += 1
          } catch {}
        }
      } catch {}
      return {
        folder: store.dir,
        metadataBytes: fs.existsSync(store.file) ? fs.statSync(store.file).size : 0,
        backupsBytes: bytes,
        backupsCount: count
      }
    },

    openDataFolder: ({ target }) => {
      const dir = target === 'backups' ? path.join(appDataDir, 'backups') : store.dir
      fs.mkdirSync(dir, { recursive: true })
      shell.openPath(dir)
      return null
    },

    diagnostics: () => {
      const m = process.getProcessMemoryInfo ? null : null
      return {
        electron: process.versions.electron || '',
        chromium: process.versions.chrome || '',
        node: process.versions.node || '',
        sqlite: 'JSON 存储（无原生模块）',
        packaged: app.isPackaged,
        processes: []
      }
    },

    copyDiagnostics: () => {
      const info = [
        `快手收藏夹 ${app.getVersion ? app.getVersion() : ''}`,
        `Electron ${process.versions.electron}`,
        `Chromium ${process.versions.chrome}`,
        `Node ${process.versions.node}`,
        `数据目录 ${store.dir}`,
        `条目 ${store.items.length}`
      ].join('\n')
      clipboard.writeText(info)
      return null
    },

    checkDatabase: () => {
      let issues = 0
      try {
        JSON.parse(fs.readFileSync(store.file, 'utf8'))
      } catch {
        issues += 1
      }
      return { ok: issues === 0, checkedAt: now(), issues }
    },

    backup: () => {
      const dir = path.join(appDataDir, 'backups')
      fs.mkdirSync(dir, { recursive: true })
      const name = `items-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
      fs.copyFileSync(store.file, path.join(dir, name))
      return { fileName: name }
    },

    clearCache: () => null,

    openReleases: () => {
      shell.openExternal('https://github.com/Hannah2227/douyin-favorite-MyLike/releases').catch(() => {})
      return null
    },

    openProject: () => {
      shell.openExternal('https://github.com/Hannah2227/douyin-favorite-MyLike').catch(() => {})
      return null
    },

    // ---------- 账号（快手只有单账号） ----------
    createAccount: () => account(),
    switchAccount: () => null,
    renameAccount: ({ name }) => {
      store.meta.accountName = String(name || '').slice(0, 40)
      store.saveMeta()
      bump()
      return account()
    },
    logoutAccount: async () => {
      try {
        const win = engine.win
        if (win && !win.isDestroyed()) {
          await win.webContents.session.clearStorageData({ storages: ['cookies'] })
        }
      } catch {}
      store.meta.userId = ''
      store.meta.nickname = ''
      store.meta.avatarUrl = ''
      store.meta.lastVerifiedAt = null
      store.saveMeta()
      bump()
      return null
    },
    removeAccount: () => {
      store.remove(store.items.map((i) => i.id))
      store.meta = {
        ...store.meta,
        userId: '',
        nickname: '',
        avatarUrl: '',
        lastVerifiedAt: null
      }
      store.saveMeta()
      prefs.bumpLibrary()
      bump()
      return null
    }
  }

  async function invoke(command, input) {
    const handler = handlers[command]
    if (!handler) {
      return {
        ok: false,
        error: { code: 'UNSUPPORTED', message: `快手版暂不支持该操作：${command}` }
      }
    }
    try {
      const data = await handler(input || {})
      return { ok: true, data: data === undefined ? null : data }
    } catch (e) {
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: String((e && e.message) || e) }
      }
    }
  }

  return {
    invoke,
    snapshot,
    state,
    ACCOUNT_ID,
    // 引擎事件入口：主进程 onEvent 调这里，别直接往 state 里塞原始事件
    recordEvent: (event) => state.events.push(event)
  }
}

module.exports = { createRouter, ACCOUNT_ID }
