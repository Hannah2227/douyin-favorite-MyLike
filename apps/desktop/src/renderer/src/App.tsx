import { useWindowZoom } from './useWindowZoom'
import { AnimatedCheck } from './AnimatedCheck'
import { CollectionActions } from './CollectionActions'
import { FavoritesPanel, useFavoriteFolders } from './FavoritesPanel'
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { CalendarDays, HeartOff, StarOff, X } from 'lucide-react'
import type {
  BatchSelection,
  LocalTransfer,
  PlaybackScope,
  QueueCreate,
  ResumePoint,
  Snapshot,
  Work
} from '../../shared/contracts'
import { MAX_BATCH_SIZE } from '../../shared/library-schema'
import './player.css'
import { LocalLibraryDialog } from './LocalLibraryDialog'
import { LocalFolderFilter } from './LocalFolderFilter'

import { call, type Tab } from './api'
import { Sidebar } from './Sidebar'
import { LibraryView } from './LibraryView'
import { SearchField } from './SearchField'
import { AccountDialog } from './AccountDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { ShuffleDialog } from './ShuffleDialog'
import { useLibrary } from './useLibrary'
import { usePlayback } from './usePlayback'
import { usePlayerPresentation } from './usePlayerPresentation'
import { usePlaybackPreferences } from './usePlaybackPreferences'
import { useOverview } from './useOverview'

const Player = lazy(() => import('./Player').then((module) => ({ default: module.Player })))
const SettingsPanel = lazy(() =>
  import('./SettingsPanel').then((module) => ({ default: module.SettingsPanel }))
)
const HelpPage = lazy(() => import('./HelpPage').then((module) => ({ default: module.HelpPage })))
const ConnectionPanel = lazy(() =>
  import('./ConnectionPanel').then((module) => ({ default: module.ConnectionPanel }))
)
const Dashboard = lazy(() => import('./Dashboard').then((module) => ({ default: module.Dashboard })))

type UnlikeTarget = {
  accountId: string
  ids: string[]
  source: 'likes' | 'favorites'
  mode: 'single' | 'batch'
  selectedCount?: number
  playback?: Omit<PlaybackScope, 'accountId'>
}
function confirmationKey(target: UnlikeTarget) {
  if (target.mode === 'batch')
    return target.source === 'likes' ? 'confirmBatchUnlike' : 'confirmBatchUnfavorite'
  return target.source === 'likes' ? 'confirmUnlike' : 'confirmUnfavorite'
}
type ShuffleTarget = Pick<QueueCreate, 'accountId' | 'source'> & { tab: 'library' | 'favorites' | 'local' }

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [tab, setTab] = useState<Tab>('library')
  const [revision, setRevision] = useState(0)
  const [operation, setOperation] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [name, setName] = useState('')
  const [localTarget, setLocalTarget] = useState<{
    accountId: string
    workIds: string[]
    selection?: BatchSelection
    transfer?: Pick<LocalTransfer, 'mode' | 'fromFolderId'>
  } | null>(null)
  const [localRemoveTarget, setLocalRemoveTarget] = useState<{
    accountId: string
    workIds: string[]
    selection?: BatchSelection
    folderId?: string | null
  } | null>(null)
  const [unlikeTarget, setUnlikeTarget] = useState<UnlikeTarget | null>(null)
  const [playerUnlike, setPlayerUnlike] = useState<{ taskId: string; target: UnlikeTarget } | null>(null)
  const [skipLocal, setSkipLocal] = useState(false)
  const [skipUnlikeConfirmation, setSkipUnlikeConfirmation] = useState(false)
  const [shuffleTarget, setShuffleTarget] = useState<ShuffleTarget | null>(null)
  const snapshotSequence = useRef(0)
  const dataKey = useRef('')
  const startupApplied = useRef(false)
  const accountId = snapshot?.activeAccountId ?? null
  const account = snapshot?.accounts.find((a) => a.id === accountId)
  const playback = usePlayback(accountId, setError, () => void refresh().catch((e) => setError(e.message)))
  const presentation = usePlayerPresentation(playback)
  useWindowZoom(snapshot?.appPreferences.zoom ?? 1, presentation.small.active, setError)
  const collecting =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    snapshot?.favoritesUpdate?.status === 'running' ||
    !!snapshot?.favoritesActivity
  const overview = useOverview(
    accountId,
    revision,
    tab === 'dashboard' && (!playback.view || presentation.leaving),
    collecting
  )
  const preferences = usePlaybackPreferences(snapshot?.playbackPreferences, setError)
  const libraryMode = snapshot?.appPreferences.libraryMode ?? 'paged'
  const likesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'library',
    revision,
    libraryMode
  )
  const favoritesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'favorites',
    revision,
    libraryMode,
    'favorites'
  )
  const favoriteFolders = useFavoriteFolders(tab === 'favorites' ? accountId : null, revision)
  const localRevision = revision + (snapshot?.watchedRevision ?? 0)
  const localLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'local',
    localRevision,
    libraryMode,
    'local',
    snapshot?.watchedFolderId
  )
  const library = tab === 'favorites' ? favoritesLibrary : tab === 'local' ? localLibrary : likesLibrary
  const libraryTab = tab === 'library' || tab === 'favorites' || tab === 'local'
  const { folderId, setFolderId } = favoritesLibrary
  const localFolderId = localLibrary.folderId
  useEffect(() => {
    if (
      favoriteFolders.loaded &&
      !favoriteFolders.error &&
      folderId &&
      !favoriteFolders.folders.some((folder) => folder.id === folderId)
    )
      setFolderId(null)
  }, [favoriteFolders.loaded, favoriteFolders.error, favoriteFolders.folders, folderId])
  const startFavorites = () =>
    accountId &&
    void perform('向下采集', () =>
      call(window.mylike.invoke('collectionAction', { accountId, source: 'favorites', action: 'down' }))
    )
  const unliking = snapshot?.unlike?.status === 'running'
  const busy = !!operation || !!snapshot?.busy || collecting || unliking
  const refresh = useCallback(async () => {
    const seq = ++snapshotSequence.current
    const next = await call(window.mylike.invoke('snapshot', {}))
    if (seq === snapshotSequence.current) {
      if (!startupApplied.current) {
        startupApplied.current = true
        setTab(next.appPreferences.startupPage)
      }
      setSnapshot(next)
      const key = `${next.activeAccountId}:${next.libraryRevision}`
      if (dataKey.current !== key) {
        dataKey.current = key
        setRevision((n) => n + 1)
      }
    }
  }, [])
  useEffect(() => {
    void refresh().catch((e) => setError(e.message))
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.mylike.onChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void refresh().catch((e) => setError(e.message)), 100)
    })
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [refresh])
  useEffect(() => {
    document.documentElement.dataset.theme = snapshot?.theme ?? 'dark'
  }, [snapshot?.theme])
  useEffect(() => {
    document.documentElement.dataset.motion = snapshot?.appPreferences.motion ?? 'system'
  }, [snapshot?.appPreferences])
  useEffect(() => {
    void call(
      window.mylike.invoke('windowPresentation', {
        player: !!playback.view && !presentation.leaving
      })
    ).catch((error) => setError(error.message))
  }, [!!playback.view, presentation.leaving])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 8000)
    return () => clearTimeout(timer)
  }, [notice])
  async function perform(label: string, fn: () => Promise<unknown>) {
    setOperation(label)
    setError('')
    setNotice('')
    try {
      await fn()
      await refresh()
    } catch (e) {
      const message = e instanceof Error ? e.message : '操作未完成'
      setError(message)
    } finally {
      setOperation('')
    }
  }
  const submitUnlike = async (target: UnlikeTarget, remember = false) => {
    const task = await call(
      window.mylike.invoke('unlikeStart', {
        accountId: target.accountId,
        workIds: target.ids,
        source: target.source,
        mode: target.mode,
        playback: target.playback
      })
    )
    if (target.playback) {
      playback.updateViewer(target.accountId, target.ids[0]!, {})
      setPlayerUnlike({ taskId: task.id, target })
    }
    library.selection.clear()
    setUnlikeTarget(null)
    if (!playback.view) setTab('tasks')
    if (remember) {
      preferences.update({ [confirmationKey(target)]: false })
      await preferences.flush()
    }
  }
  const startUnlike = (target: UnlikeTarget, remember = false) =>
    void perform(target.source === 'favorites' ? '启动取消收藏任务' : '启动取消点赞任务', () =>
      submitUnlike(target, remember)
    )
  const removeLocal = (target: NonNullable<typeof localRemoveTarget>, remember = false) =>
    void perform('移除本地库作品', async () => {
      const { removed } = await call(window.mylike.invoke('localRemove', target))
      library.selection.clear()
      setLocalRemoveTarget(null)
      setNotice('已移除 ' + removed + ' 条作品。')
      if (remember) {
        preferences.update({ confirmBatchLocalRemoval: false })
        await preferences.flush()
      }
    })
  useEffect(() => {
    const task = snapshot?.unlike
    if (!playerUnlike || task?.id !== playerUnlike.taskId || !task.success) return
    const { target } = playerUnlike
    playback.updateViewer(
      target.accountId,
      target.ids[0]!,
      target.source === 'favorites' ? { collected: false } : { liked: false }
    )
    setPlayerUnlike(null)
  }, [snapshot?.unlike, playerUnlike])
  const login = () =>
    accountId &&
    void perform('打开抖音窗口', async () => {
      await call(window.mylike.invoke('login', { accountId }))
      setNotice('完成登录后，抖音窗口会自动收起。')
    })
  const probe = () => {
    if (!accountId) return
    setTab('tasks')
    void perform('核验状态', async () => {
      await call(window.mylike.invoke('checkHealth', { accountId }))
    })
  }
  const startCollection = () =>
    accountId &&
    void perform('向下采集', () =>
      call(window.mylike.invoke('collectionAction', { accountId, source: 'likes', action: 'down' }))
    )
  const back = presentation.exit
  const playWork = (work: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () =>
      playback.start({ type: 'filter', filter: library.filter }, 'sequence', {
        startWorkId: work.id,
        startIndex: library.indexOf(work.id)
      })
    )
  }
  const openShuffle = () => {
    if (!accountId || (tab !== 'library' && tab !== 'favorites' && tab !== 'local')) return
    presentation.rememberFocus()
    const { selection, workIds } = library.selection.targets()
    const source = tab === 'favorites' ? 'favorites' : tab === 'local' ? 'local' : 'likes'
    setShuffleTarget({
      accountId,
      tab,
      source: library.selection.ids.size
        ? selection
          ? { type: 'selection', source, selection }
          : { type: 'ids', source, ids: workIds, sort: library.sort }
        : { type: 'filter', filter: library.filter }
    })
  }
  useEffect(() => {
    setShuffleTarget((target) => (target?.accountId === accountId && target.tab === tab ? target : null))
  }, [accountId, tab])
  const resumePoints =
    snapshot?.resumePoints[tab === 'local' ? 'local' : tab === 'favorites' ? 'favorites' : 'likes'] ?? []
  const resumePlayback = (resumePoint: ResumePoint) => {
    presentation.rememberFocus()
    void perform('恢复播放', () => playback.resume(resumePoint))
  }
  const favoriteControls =
    tab === 'favorites' ? (
      <FavoritesPanel
        snapshot={snapshot}
        compact
        accountId={accountId}
        task={snapshot?.favorites ?? null}
        recovery={snapshot?.recovery}
        accessChecks={snapshot?.accessChecks}
        login={login}
        updateTask={snapshot?.favoritesUpdate ?? null}
        busy={
          !!operation ||
          !!snapshot?.busy ||
          (collecting && snapshot?.favorites?.status !== 'running') ||
          !!unliking
        }
        perform={perform}
        start={startFavorites}
        folders={favoriteFolders.folders}
        error={favoriteFolders.error}
        folderId={folderId}
        setFolderId={setFolderId}
      />
    ) : null
  const heading = (
    <>
      <header className="page-header">
        <h1>
          {
            {
              dashboard: '仪表盘',
              library: '喜欢的内容',
              favorites: '收藏的内容',
              local: '本地库',
              tasks: '任务',
              settings: '应用设置',
              faq: '常见问题'
            }[tab]
          }
        </h1>
        {tab === 'dashboard' && (
          <time className="today">
            <CalendarDays size={15} />
            {new Date().toLocaleDateString('zh-CN', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              weekday: 'long'
            })}
          </time>
        )}
        {tab === 'local' && accountId && (
          <LocalFolderFilter
            key={`folders-${accountId}`}
            accountId={accountId}
            revision={localRevision}
            visible={!playback.view || presentation.leaving}
            folderId={localLibrary.folderId}
            select={localLibrary.setFolderId}
          />
        )}
        {favoriteControls}
        {libraryTab && (tab !== 'local' || !!localLibrary.folderId) && (
          <SearchField
            key={`search-${accountId}`}
            className="search-field"
            label="搜索内容"
            placeholder="搜索作品、作者或日期"
            clearLabel="清空搜索"
            value={library.search}
            submit={library.setSearch}
            maxLength={200}
          />
        )}
        {tab === 'library' && (
          <div className="header-actions">
            <CollectionActions
              snapshot={snapshot}
              accountId={accountId}
              source="likes"
              busy={busy}
              perform={perform}
            />
          </div>
        )}
      </header>
      {(error || notice) && (
        <div className={`notice ${error ? 'error' : 'success toast'}`} role={error ? 'alert' : 'status'}>
          <span>{error || notice}</span>
          <button
            aria-label="关闭提示"
            onClick={() => {
              setError('')
              setNotice('')
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
    </>
  )
  return (
    <div
      className={`app-shell${playback.view && !presentation.leaving ? ' player-mode sidebar-collapsed' : ''}`}
    >
      <div className="sidebar-region" inert={!!playback.view} aria-hidden={!!playback.view}>
        <Sidebar
          snapshot={snapshot}
          tab={tab}
          setTab={setTab}
          back={back}
          busy={busy}
          account={account}
          setAdding={setAdding}
          perform={perform}
        />
      </div>
      <main
        className={`main-area${playback.view && !presentation.leaving ? ' is-obscured' : ''}`}
        inert={!!playback.view}
        aria-hidden={!!playback.view}
      >
        <div className="window-bar">
          <span className="window-drag-space" />
        </div>
        {!libraryTab && heading}
        <Suspense fallback={null}>
          {tab === 'dashboard' && (
            <Dashboard
              key={accountId}
              account={account}
              overview={overview}
              add={() => setAdding(true)}
              openLikes={(target) => {
                likesLibrary.applyDashboardFilter(target)
                setTab('library')
              }}
            />
          )}
          {tab === 'faq' && <HelpPage />}
        </Suspense>
        {libraryTab && (
          <LibraryView
            key={tab}
            header={heading}
            rebuildLikedOrder={
              accountId && tab === 'library'
                ? () =>
                    void perform('补齐点赞顺序', () =>
                      call(window.mylike.invoke('collectionStart', { accountId, mode: 'like-order' }))
                    )
                : undefined
            }
            rebuildBusy={busy}
            local={tab === 'local'}
            readOnly={tab !== 'library'}
            exportMobileLibrary={
              accountId && tab !== 'local'
                ? () =>
                    void perform('导出清单', async () => {
                      const source = tab === 'favorites' ? 'favorites' : 'likes'
                      const result = await call(
                        window.mylike.invoke('exportMobileLibrary', { accountId, source })
                      )
                      if (result)
                        setNotice(
                          `已导出 ${result.count} 条${source === 'favorites' ? '收藏' : '喜欢'}作品：${result.filePath}`
                        )
                    })
                : undefined
            }
            library={library}
            account={account}
            busy={!!operation}
            mutationBusy={!!operation || unliking}
            collection={{
              start: tab === 'favorites' ? startFavorites : () => startCollection(),
              running:
                tab === 'favorites'
                  ? snapshot?.favorites?.status === 'running' || !!snapshot?.favoritesActivity
                  : snapshot?.collection?.status === 'running' || !!snapshot?.collectionActivity,
              busy: busy || !!snapshot?.authentication
            }}
            play={playWork}
            shuffle={openShuffle}
            resume={resumePoints}
            continuePlayback={resumePlayback}
            dismissPlayback={(resumePoint) =>
              void perform('结束上次播放', () =>
                call(
                  window.mylike.invoke('queueDismiss', {
                    accountId: resumePoint.accountId,
                    queueId: resumePoint.queueId,
                    revision: resumePoint.revision
                  })
                )
              )
            }
            login={login}
            setAdding={setAdding}
            selectAll={() => void perform('选择筛选结果', library.selection.all)}
            invertSelection={() => void perform('反选筛选结果', library.selection.invert)}
            addToLocal={
              tab !== 'local' && accountId
                ? () => setLocalTarget({ accountId, ...library.selection.targets() })
                : undefined
            }
            transferLocal={
              tab === 'local' && accountId && localFolderId
                ? (mode) =>
                    setLocalTarget({
                      accountId,
                      ...library.selection.targets(),
                      transfer: { mode, fromFolderId: localFolderId }
                    })
                : undefined
            }
            unlike={
              tab !== 'local' && accountId
                ? () => {
                    setSkipUnlikeConfirmation(false)
                    void perform('准备取消任务', async () => {
                      const ids = await library.selection.firstForRemote()
                      if (!ids.length) throw new Error('所选作品已变化，请重新选择。')
                      const target: UnlikeTarget = {
                        accountId,
                        ids,
                        selectedCount: library.selection.ids.size,
                        mode: 'batch',
                        source: tab === 'favorites' ? 'favorites' : 'likes'
                      }
                      if (preferences.value[confirmationKey(target)]) setUnlikeTarget(target)
                      else await submitUnlike(target)
                    })
                  }
                : undefined
            }
            remove={
              tab === 'local' && accountId
                ? () => {
                    setError('')
                    const target = {
                      accountId,
                      ...library.selection.targets(),
                      folderId: library.folderId
                    }
                    setSkipLocal(false)
                    if (preferences.value.confirmBatchLocalRemoval) setLocalRemoveTarget(target)
                    else removeLocal(target)
                  }
                : undefined
            }
          />
        )}
        <Suspense fallback={null}>
          {tab === 'tasks' && (
            <ConnectionPanel
              operationBusy={!!operation}
              snapshot={snapshot}
              accountId={accountId}
              busy={busy}
              login={login}
              probe={probe}
              perform={perform}
            />
          )}
          {tab === 'settings' && (
            <SettingsPanel
              snapshot={snapshot}
              perform={perform}
              preferences={preferences.value}
              updatePreferences={preferences.update}
              account={account}
              busy={!!operation}
              cacheBusy={busy || !!snapshot?.authentication}
              notice={setNotice}
            />
          )}
        </Suspense>
      </main>
      <div
        ref={presentation.frame}
        className={`player-shell${playback.view && !presentation.leaving ? ' is-active' : ''}`}
        inert={!playback.view || presentation.leaving}
        aria-hidden={!playback.view || presentation.leaving}
      >
        {playback.view && (
          <Suspense fallback={null}>
            <Player
              key={playback.key}
              playback={playback}
              small={presentation.small}
              changeSmall={presentation.changeSmall}
              onManualSlide={presentation.onManualSlide}
              fullscreenRoot={presentation.frame}
              fullscreenActive={presentation.fullscreen}
              clean={presentation.clean}
              setClean={presentation.setClean}
              exit={back}
              preferences={preferences.value}
              updatePreferences={preferences.update}
              operationError={error}
              clearError={() => setError('')}
              login={login}
              unlikeBusy={!!operation || unliking}
              libraryRevision={snapshot?.libraryRevision ?? 0}
              like={() => {
                if (!playback.view) return
                const { accountId, queueId, revision, work } = playback.view.queue
                void perform('点赞作品', async () => {
                  const result = await call(
                    window.mylike.invoke('likeCurrent', { accountId, queueId, revision, workId: work.id })
                  )
                  playback.updateViewer(accountId, work.id, result)
                })
              }}
              unlike={(source) => {
                setError('')
                if (!playback.view) return
                const { accountId, queueId, revision, work } = playback.view.queue
                const target: UnlikeTarget = {
                  accountId,
                  ids: [work.id],
                  source,
                  mode: 'single',
                  playback: { queueId, revision }
                }
                if (!preferences.value[confirmationKey(target)]) startUnlike(target)
                else {
                  setSkipUnlikeConfirmation(false)
                  setUnlikeTarget(target)
                }
              }}
              queueOpen={queueOpen}
              setQueueOpen={setQueueOpen}
            />
          </Suspense>
        )}
      </div>
      {shuffleTarget && shuffleTarget.accountId === accountId && shuffleTarget.tab === tab && (
        <ShuffleDialog
          accountId={shuffleTarget.accountId}
          source={shuffleTarget.source}
          close={() => setShuffleTarget(null)}
          initiallyExcluded={snapshot?.excludeWatched ?? false}
          tracking={snapshot?.watchedTitle ?? null}
          queues={resumePoints.filter((p) => p.mode === 'shuffle')}
          resume={(point) => {
            setShuffleTarget(null)
            resumePlayback(point)
          }}
          start={(monthRange, excludeWatched, replace) => {
            setShuffleTarget(null)
            void perform('准备播放队列', () =>
              playback.start(shuffleTarget.source, 'shuffle', { monthRange, excludeWatched, replace })
            )
          }}
        />
      )}
      {adding && (
        <AccountDialog
          busy={busy}
          name={name}
          setName={setName}
          setAdding={setAdding}
          setNotice={setNotice}
          perform={perform}
        />
      )}
      {unlikeTarget && unlikeTarget.accountId === accountId && (
        <ConfirmDialog
          title={unlikeTarget.source === 'favorites' ? '取消抖音收藏' : '取消抖音点赞'}
          busy={!!operation}
          cancel={() => setUnlikeTarget(null)}
          confirmLabel={unlikeTarget.source === 'favorites' ? '确认取消抖音收藏' : '确认取消抖音点赞'}
          confirm={() => startUnlike(unlikeTarget, skipUnlikeConfirmation)}
        >
          <div className="remote-summary">
            {unlikeTarget.source === 'favorites' ? <StarOff size={21} /> : <HeartOff size={21} />}
            <div>
              <strong>{account?.name}</strong>
              <small>抖音昵称：{account?.nickname || '尚未核验'}</small>
            </div>
            <b>取消 {unlikeTarget.ids.length} 条作品</b>
          </div>
          <p className="remote-note">
            {unlikeTarget.source === 'favorites'
              ? '将同步取消抖音收藏。作品会从默认收藏及所有收藏夹中移除，喜欢列表保留。'
              : '将同步取消抖音点赞。成功后，作品会从喜欢列表中移除。'}
          </p>
          <p className="remote-note">采集将先暂停。你可以在任务详情中停止后续操作。</p>
          {(unlikeTarget.selectedCount ?? 0) > MAX_BATCH_SIZE && (
            <p role="note" className="remote-limit">
              <strong className="cancel-limit-warning">
                单轮最多只取消前{MAX_BATCH_SIZE}条，超出部分请稍后开启下轮
              </strong>
              <br />
              共选 {unlikeTarget.selectedCount} 条，本轮处理 {unlikeTarget.ids.length} 条。
            </p>
          )}

          <label className="confirmation-option">
            <AnimatedCheck
              checked={skipUnlikeConfirmation}
              disabled={!!operation}
              onChange={(event) => setSkipUnlikeConfirmation(event.target.checked)}
            />
            下次不再提示
          </label>
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
      {localTarget && localTarget.accountId === accountId && (
        <LocalLibraryDialog
          accountId={localTarget.accountId}
          workIds={localTarget.workIds}
          selection={localTarget.selection}
          transfer={localTarget.transfer}
          close={() => setLocalTarget(null)}
          saved={(count, alreadyIncluded = 0) => {
            setLocalTarget(null)
            library.selection.clear()
            const mode = localTarget.transfer?.mode
            if (mode === 'move') setNotice(`已移动 ${count} 条作品。`)
            else if (mode === 'copy') {
              const detail = alreadyIncluded ? `${alreadyIncluded} 条原已在目标文件夹。` : ''
              setNotice(`已复制 ${count - alreadyIncluded} 条作品。${detail}`)
            } else setNotice(`已将 ${count} 条作品保存到本地库。`)
            void refresh().catch((error) => setError(error.message))
          }}
        />
      )}
      {localRemoveTarget && localRemoveTarget.accountId === accountId && (
        <ConfirmDialog
          title={localRemoveTarget.folderId ? '移出此文件夹' : '从本地库移除'}
          busy={!!operation}
          cancel={() => setLocalRemoveTarget(null)}
          confirmLabel="确认移除"
          confirm={() => removeLocal(localRemoveTarget, skipLocal)}
        >
          <p>
            将移除 {localRemoveTarget.selection?.count ?? localRemoveTarget.workIds.length} 条作品。
            {localRemoveTarget.folderId ? '只在此夹的作品会从本地库移除。' : '此操作仅在本地生效。'}
          </p>
          <label className="confirmation-option">
            <AnimatedCheck
              checked={skipLocal}
              disabled={!!operation}
              onChange={(e) => setSkipLocal(e.target.checked)}
            />
            下次不再提示
          </label>
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
