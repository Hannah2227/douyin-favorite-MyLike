import { CollectionActions } from './CollectionActions'
import { FavoritesPanel, useFavoriteFolders } from './FavoritesPanel'
import { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { LocalTransfer, PlaybackScope, QueueCreate, Snapshot, Work } from '../../shared/contracts'
import { MAX_BATCH_SIZE } from '../../shared/contracts'
import { brandText, platformMeta, type PlatformId } from '../../shared/platform'
import { BrandProvider } from './brand'
import { LocalLibraryDialog } from './LocalLibraryDialog'
import { LocalFolderFilter } from './LocalFolderFilter'
import { Player } from './Player'

import { call, type Tab } from './api'
import { Sidebar } from './Sidebar'
import { LibraryView } from './LibraryView'
import { SearchField } from './SearchField'
import { ConnectionPanel } from './ConnectionPanel'
import { SettingsPanel } from './SettingsPanel'
import { AccountDialog } from './AccountDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { ShuffleDialog } from './ShuffleDialog'
import { useLibrary } from './useLibrary'
import { usePlayback } from './usePlayback'
import { usePlayerPresentation } from './usePlayerPresentation'
import { usePlaybackPreferences } from './usePlaybackPreferences'
import { Dashboard } from './Dashboard'
import { useOverview } from './useOverview'
import { HelpPage } from './HelpPage'

type UnlikeTarget = {
  accountId: string
  ids: string[]
  source: 'likes' | 'favorites'
  mode: 'single' | 'batch'
  selectedCount?: number
  playback?: Omit<PlaybackScope, 'accountId'>
}
type ShuffleTarget = Pick<QueueCreate, 'accountId' | 'source'> & { tab: 'library' | 'favorites' | 'local' }

/**
 * 应用外壳：持有当前平台会话。切换平台后整棵主界面按 key 重新挂载，
 * 所有列表、筛选、播放状态都会从新平台的 snapshot 重新开始，避免串数据。
 */
export function App() {
  const [session, setSession] = useState(0)
  const [switching, setSwitching] = useState(false)
  const switchPlatform = useCallback(
    (target: PlatformId) => {
      if (switching) return
      setSwitching(true)
      void (async () => {
        try {
          await call(window.mylike.invoke('platformSwitch', { platform: target }))
          setSession((n) => n + 1)
        } catch (error) {
          console.error('[MyLike] 切换平台失败', error)
        } finally {
          setSwitching(false)
        }
      })()
    },
    [switching]
  )
  return <MainApp key={session} switching={switching} onSwitchPlatform={switchPlatform} />
}

function MainApp({
  switching,
  onSwitchPlatform
}: {
  switching: boolean
  onSwitchPlatform: (platform: PlatformId) => void
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const platform: PlatformId = snapshot?.platform ?? 'douyin'
  const meta = platformMeta[platform]
  const t = (text: string) => brandText(text, platform)
  const isKuaishou = platform === 'kuaishou'
  useEffect(() => {
    document.title = meta.windowTitle
  }, [meta.windowTitle])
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
    ids: string[]
    transfer?: Pick<LocalTransfer, 'mode' | 'fromFolderId'>
  } | null>(null)
  const [localRemoveTarget, setLocalRemoveTarget] = useState<{
    accountId: string
    ids: string[]
    folderId?: string | null
  } | null>(null)
  const [unlikeTarget, setUnlikeTarget] = useState<UnlikeTarget | null>(null)
  const [playerUnlike, setPlayerUnlike] = useState<{ taskId: string; target: UnlikeTarget } | null>(null)
  const [skipUnlikeConfirmation, setSkipUnlikeConfirmation] = useState(false)
  const [shuffleTarget, setShuffleTarget] = useState<ShuffleTarget | null>(null)
  const snapshotSequence = useRef(0)
  const dataKey = useRef('')
  const startupApplied = useRef(false)
  const accountId = snapshot?.activeAccountId ?? null
  const account = snapshot?.accounts.find((a) => a.id === accountId)
  const playback = usePlayback(accountId, setError, () => void refresh().catch((e) => setError(e.message)))
  const presentation = usePlayerPresentation(playback)
  const overview = useOverview(
    accountId,
    revision,
    tab === 'dashboard' && (!playback.view || presentation.leaving)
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
  const localLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'local',
    revision,
    libraryMode,
    'local'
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
  const collecting =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    snapshot?.favoritesUpdate?.status === 'running' ||
    !!snapshot?.favoritesActivity
  const unliking = snapshot?.unlike?.status === 'running'
  const busy = !!operation || !!snapshot?.busy || collecting || unliking
  const refresh = useCallback(async () => {
    const seq = ++snapshotSequence.current
    const next = await call(window.mylike.invoke('snapshot', {}))
    if (seq === snapshotSequence.current) {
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
    if (snapshot && !startupApplied.current) {
      startupApplied.current = true
      setTab(snapshot.appPreferences.startupPage)
    }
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
  const startUnlike = (target: UnlikeTarget, remember = false) =>
    void perform(target.source === 'favorites' ? '启动取消收藏任务' : '启动取消点赞任务', async () => {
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
        preferences.update({ confirmUnlike: false })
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
    void perform(t('打开抖音窗口'), async () => {
      await call(window.mylike.invoke('login', { accountId }))
      setNotice(t('完成登录后，抖音窗口会自动收起。'))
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
      playback.start({ type: 'filter', filter: library.filter }, 'sequence', { startWorkId: work.id })
    )
  }
  const openShuffle = () => {
    if (!accountId || (tab !== 'library' && tab !== 'favorites' && tab !== 'local')) return
    presentation.rememberFocus()
    setShuffleTarget({
      accountId,
      tab,
      source: library.selection.ids.size
        ? {
            type: 'ids',
            ids: [...library.selection.ids],
            sort: library.sort,
            source: tab === 'favorites' ? 'favorites' : tab === 'local' ? 'local' : 'likes'
          }
        : { type: 'filter', filter: library.filter }
    })
  }
  useEffect(() => {
    setShuffleTarget((target) => (target?.accountId === accountId && target.tab === tab ? target : null))
  }, [accountId, tab])
  const resumePlayback = () => {
    presentation.rememberFocus()
    if (snapshot?.playback) void perform('恢复播放', () => playback.resume(snapshot.playback!))
  }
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
        {libraryTab && (tab !== 'local' || !!localLibrary.folderId) && (
          <SearchField
            key={accountId}
            className="search-field"
            label="搜索内容"
            placeholder="搜索文案、作者或日期（如 */11/30）"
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
  return (
    <BrandProvider platform={platform}>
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
            switching={switching}
            onSwitchPlatform={onSwitchPlatform}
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
          {libraryTab && (
            <LibraryView
              key={tab}
              header={
                <>
                  {heading}
                  {tab === 'local' && accountId && (
                    <LocalFolderFilter
                      key={accountId}
                      accountId={accountId}
                      revision={revision}
                      folderId={localLibrary.folderId}
                      select={localLibrary.setFolderId}
                    />
                  )}
                  {favoriteControls}
                </>
              }
              rebuildLikedOrder={
                accountId && tab === 'library' && !isKuaishou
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
                accountId && tab !== 'local' && !isKuaishou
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
              resume={
                snapshot?.playback &&
                !snapshot.playback.completed &&
                (tab === 'local') === (snapshot.playback.source === 'local')
                  ? snapshot.playback
                  : null
              }
              continuePlayback={resumePlayback}
              dismissPlayback={() =>
                snapshot?.playback &&
                void perform('结束上次播放', () =>
                  call(
                    window.mylike.invoke('queueDismiss', {
                      accountId: snapshot.playback!.accountId,
                      queueId: snapshot.playback!.queueId,
                      revision: snapshot.playback!.revision
                    })
                  )
                )
              }
              login={login}
              setAdding={setAdding}
              selectAll={() => void perform('选择筛选结果', library.selection.all)}
              invertSelection={() => void perform('反选筛选结果', library.selection.invert)}
              addToLocal={
                tab !== 'local' && accountId && !isKuaishou
                  ? () => setLocalTarget({ accountId, ids: [...library.selection.ids] })
                  : undefined
              }
              transferLocal={
                tab === 'local' && accountId && localFolderId && !isKuaishou
                  ? (mode) =>
                      setLocalTarget({
                        accountId,
                        ids: [...library.selection.ids],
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
                        setUnlikeTarget({
                          accountId,
                          ids,
                          selectedCount: library.selection.ids.size,
                          mode: 'batch',
                          source: tab === 'favorites' ? 'favorites' : 'likes'
                        })
                      })
                    }
                  : undefined
              }
              remove={
                tab === 'local' && accountId
                  ? () => {
                      setError('')
                      setLocalRemoveTarget({
                        accountId,
                        ids: [...library.selection.ids],
                        folderId: library.folderId
                      })
                    }
                  : undefined
              }
            />
          )}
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
              notice={setNotice}
            />
          )}
        </main>
        <div
          ref={presentation.frame}
          className={`player-shell${playback.view && !presentation.leaving ? ' is-active' : ''}`}
          inert={!playback.view || presentation.leaving}
          aria-hidden={!playback.view || presentation.leaving}
        >
          {playback.view && (
            <Player
              key={playback.key}
              playback={playback}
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
                if (target.source === 'likes' && !preferences.value.confirmUnlike) startUnlike(target)
                else {
                  setSkipUnlikeConfirmation(false)
                  setUnlikeTarget(target)
                }
              }}
              queueOpen={queueOpen}
              setQueueOpen={setQueueOpen}
            />
          )}
        </div>
        {shuffleTarget && shuffleTarget.accountId === accountId && shuffleTarget.tab === tab && (
          <ShuffleDialog
            accountId={shuffleTarget.accountId}
            source={shuffleTarget.source}
            close={() => setShuffleTarget(null)}
            start={(monthRange) => {
              setShuffleTarget(null)
              void perform('准备播放队列', () =>
                playback.start(shuffleTarget.source, 'shuffle', { monthRange })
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
            title={unlikeTarget.source === 'favorites' ? t('取消抖音收藏') : t('取消抖音点赞')}
            busy={!!operation}
            cancel={() => setUnlikeTarget(null)}
            confirmLabel={unlikeTarget.source === 'favorites' ? t('确认取消抖音收藏') : t('确认取消抖音点赞')}
            confirm={() =>
              startUnlike(
                unlikeTarget,
                unlikeTarget.mode === 'single' && unlikeTarget.source === 'likes' && skipUnlikeConfirmation
              )
            }
          >
            <p>
              {t('将以')}“{account?.name}”（{t('抖音昵称')}：{account?.nickname || '尚未核验'}）{t('取消')}{' '}
              {unlikeTarget.ids.length} 条作品的{t('抖音')}
              {unlikeTarget.source === 'favorites' ? '收藏' : '点赞'}。
            </p>
            {unlikeTarget.source === 'favorites' && (
              <p>取消后会从默认收藏及所有收藏夹中移除，喜欢列表保留。</p>
            )}
            <p>
              {t('这会修改抖音账号。每条成功后会从当前列表移除。采集将先暂停，可在任务详情停止后续操作。')}
            </p>
            {(unlikeTarget.selectedCount ?? 0) > MAX_BATCH_SIZE && (
              <p role="note">
                <strong className="cancel-limit-warning">
                  单轮最多只取消前{MAX_BATCH_SIZE}条，超出部分请稍后开启下轮
                </strong>
                <br />
                共选 {unlikeTarget.selectedCount} 条，本轮处理 {unlikeTarget.ids.length} 条。
              </p>
            )}
            {unlikeTarget.mode === 'single' && unlikeTarget.source === 'likes' && (
              <label className="confirmation-option">
                <input
                  type="checkbox"
                  checked={skipUnlikeConfirmation}
                  disabled={!!operation}
                  onChange={(event) => setSkipUnlikeConfirmation(event.target.checked)}
                />
                下次不再提示
              </label>
            )}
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
            workIds={localTarget.ids}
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
            confirm={() =>
              void perform('移除本地库作品', async () => {
                const { ids, ...scope } = localRemoveTarget
                const { removed } = await call(
                  window.mylike.invoke('localRemove', { ...scope, workIds: ids })
                )
                library.selection.clear()
                setLocalRemoveTarget(null)
                setNotice(`已移除 ${removed} 条作品。`)
              })
            }
          >
            <p>
              将移除 {localRemoveTarget.ids.length} 条作品。
              {localRemoveTarget.folderId ? '只在此夹的作品会从本地库移除。' : '此操作仅在本地生效。'}
            </p>
            {error && (
              <p className="task-error" role="alert">
                {error}
              </p>
            )}
          </ConfirmDialog>
        )}
      </div>
    </BrandProvider>
  )
}
