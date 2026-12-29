import { Shuffle } from 'lucide-react'
import { AnimatedCheck } from './AnimatedCheck'
import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ArrowDownToLine,
  Heart,
  LoaderCircle,
  LogIn,
  Play,
  Plus,
  X,
  CheckSquare,
  FolderOpen,
  Trash2,
  Copy,
  FolderInput
} from 'lucide-react'
import type { Account, LocalTransfer, Work, ResumePoint } from '../../shared/contracts'
import type { Library } from './useLibrary'
import { Select } from './Select'
import { useDragSelection } from './useDragSelection'
import { ResumeBanner } from './ResumeBanner'
import { CoverArtwork } from './CoverArtwork'
import { WorkTypeBadge } from './WorkTypeBadge'

type Props = {
  header: ReactNode
  rebuildLikedOrder?: () => void
  rebuildBusy: boolean
  readOnly?: boolean
  local?: boolean
  addToLocal?: () => void
  transferLocal?: (mode: LocalTransfer['mode']) => void
  exportMobileLibrary?: () => void
  library: Library
  account: Account | undefined
  busy: boolean
  mutationBusy: boolean
  collection: { start: () => void; running: boolean; busy: boolean }
  play: (work: Work) => void
  login: () => void
  setAdding: Dispatch<SetStateAction<boolean>>
  selectAll: () => void
  invertSelection: () => void
  remove?: () => void
  unlike?: () => void
  shuffle: () => void
  resume: ResumePoint[]
  continuePlayback: (point: ResumePoint) => void
  dismissPlayback: (point: ResumePoint) => void
}
export function LibraryView({
  library,
  header,
  rebuildLikedOrder,
  rebuildBusy,
  local = false,
  addToLocal,
  transferLocal,
  readOnly = false,
  exportMobileLibrary,
  account,
  busy,
  mutationBusy,
  collection,
  play,
  login,
  setAdding,
  selectAll,
  invertSelection,
  remove,
  unlike,
  shuffle,
  resume,
  continuePlayback,
  dismissPlayback
}: Props) {
  const {
    search,
    type,
    setType,
    year,
    setYear,
    setMonth,
    sort,
    setSort,
    page,
    querying,
    scroll,
    virtual,
    columns,
    selection,
    pendingChanges
  } = library
  // Retain the grid, focus target and scroll anchor. Drop only the hidden images
  // after the transition, then restore them as soon as the return animation starts.
  const [suspendCovers, setSuspendCovers] = useState(false)
  useEffect(() => {
    if (library.visible) {
      setSuspendCovers(false)
      return
    }
    const timer = setTimeout(() => setSuspendCovers(true), 1000)
    return () => clearTimeout(timer)
  }, [library.visible])
  const { year: activeYear, month } = library.filter
  const years =
    typeof activeYear === 'number' && !page.years.includes(activeYear)
      ? [activeYear, ...page.years]
      : page.years
  const hasScope = !local || !!library.folderId
  const filtered = hasScope && !!(search || type !== 'all' || activeYear || month)
  const connected = !!account?.lastVerifiedAt
  const dragSelection = useDragSelection(
    selection.enabled && !busy && !querying,
    selection.add,
    scroll,
    library.toolbar
  )
  return (
    <>
      <div className="library-scroll" ref={scroll}>
        <div ref={library.controls}>
          {header}
          {resume.length > 0 && (
            <ResumeBanner
              points={resume}
              busy={busy}
              covers={!suspendCovers || library.visible}
              play={continuePlayback}
              dismiss={dismissPlayback}
            />
          )}
        </div>
        {hasScope && (
          <div className="library-list-toolbar" ref={library.toolbar}>
            <div className="list-caption filter-bar">
              <div className="segmented sliding-tabs">
                {(['all', 'video', 'gallery'] as const).map((value, i) => (
                  <button
                    key={value}
                    aria-pressed={type === value}
                    className={type === value ? 'selected' : ''}
                    onClick={() => setType(value)}
                  >
                    <span>{['全部', '视频', '图集'][i]}</span>
                  </button>
                ))}
              </div>
              <span className="result-total" aria-busy={querying}>
                {querying && !library.previewing
                  ? '正在查询…'
                  : library.loadError && !page.items.length
                    ? '读取失败'
                    : `${page.total} 条内容`}
              </span>

              {exportMobileLibrary && (
                <button
                  className="export-list"
                  aria-label="导出清单"
                  title="导出清单"
                  disabled={busy}
                  onClick={exportMobileLibrary}
                >
                  <ArrowDownToLine size={15} />
                </button>
              )}
              <div className="date-filters">
                <Select
                  label="年份筛选"
                  disabled={library.ignoreDate || (!!page.yearsUnavailable && year === null)}
                  value={String(activeYear ?? '')}
                  options={[
                    { value: '', label: '全部年份' },
                    ...years.map((y) => ({ value: String(y), label: `${y} 年` })),
                    ...(!readOnly ? [{ value: 'unknown', label: '未知年份' }] : [])
                  ]}
                  onChange={(value) => setYear(value === 'unknown' ? value : value ? Number(value) : null)}
                />
                <Select
                  label="月份筛选"
                  disabled={library.ignoreDate || activeYear === 'unknown'}
                  value={String(month ?? '')}
                  options={[
                    { value: '', label: '全部月份' },
                    ...Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 月` }))
                  ]}
                  onChange={(value) => setMonth(value ? Number(value) : null)}
                />
                {(!readOnly || library.watched) && (
                  <Select
                    label="排序方式"
                    value={sort}
                    options={[
                      { value: 'published', label: '按发布时间' },
                      library.watched
                        ? { value: 'watched', label: '按观看顺序' }
                        : { value: 'liked', label: '按点赞时间' }
                    ]}
                    onChange={(value) =>
                      setSort(value === 'watched' ? 'watched' : value === 'liked' ? 'liked' : 'published')
                    }
                  />
                )}
              </div>
              <div className="list-actions">
                <button
                  aria-label={selection.enabled ? '退出选择' : '批量选择'}
                  title={selection.enabled ? '退出选择' : '批量选择'}
                  disabled={library.previewing || !page.total || busy}
                  onClick={selection.enabled ? selection.clear : selection.enable}
                >
                  <CheckSquare size={15} />
                  <span>{selection.enabled ? '退出选择' : '批量选择'}</span>
                </button>
              </div>

              <div className="range-play-actions">
                <button className="primary" disabled={!page.total || querying || busy} onClick={shuffle}>
                  {selection.ids.size ? '随机播放所选' : '随机播放'}
                  <Shuffle size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
            {selection.enabled && (
              <div className="batch-bar" aria-label="批量操作">
                <strong aria-live="polite">已选 {selection.ids.size} 条</strong>
                <button title="选中所有页的筛选结果" disabled={busy || querying} onClick={selectAll}>
                  全选
                </button>
                <button
                  disabled={busy || querying || !page.total}
                  title="选中当前筛选结果中未选的作品"
                  onClick={invertSelection}
                >
                  反选
                </button>
                {addToLocal && (
                  <button disabled={!selection.ids.size || busy} onClick={addToLocal}>
                    <FolderOpen size={15} />
                    加入本地库
                  </button>
                )}
                {transferLocal && (
                  <>
                    <button disabled={!selection.ids.size || busy} onClick={() => transferLocal('move')}>
                      <FolderInput size={15} />
                      移动到
                    </button>
                    <button disabled={!selection.ids.size || busy} onClick={() => transferLocal('copy')}>
                      <Copy size={15} />
                      复制到
                    </button>
                  </>
                )}
                {remove && (
                  <button disabled={!selection.ids.size || busy} onClick={remove}>
                    <Trash2 size={14} />
                    {library.folderId ? '移出此文件夹' : '从本地库移除'}
                  </button>
                )}
                {pendingChanges && <span>内容有更新，退出选择后刷新。</span>}
                {unlike && (
                  <button
                    className="danger-button"
                    disabled={!selection.ids.size || mutationBusy}
                    onClick={unlike}
                  >
                    {readOnly ? '取消抖音收藏' : '取消抖音点赞'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <div
          className="library-grid-area"
          ref={library.gridArea}
          inert={library.previewing}
          aria-busy={querying}
        >
          {sort !== 'liked' && page.yearsUnavailable && !library.loadError && (
            <div className="library-load-error" role="status" aria-label="年份筛选提示">
              <span>年份筛选暂时不可用，作品仍可浏览。</span>
              <button disabled={querying} onClick={library.retry}>
                重试
              </button>
            </div>
          )}
          {sort === 'liked' && !!page.unrankedLikes && (
            <div className="library-load-error" role="status">
              <span>有 {page.unrankedLikes} 条作品的点赞顺序待补齐，暂列在最后。</span>
              <button
                title="从头读取抖音喜欢列表，保留已有作品"
                onClick={rebuildLikedOrder}
                disabled={!rebuildLikedOrder || rebuildBusy || selection.enabled}
              >
                补齐点赞顺序
              </button>
            </div>
          )}
          {library.loadError && !page.items.length ? (
            <div className="empty-state" role="alert">
              <h2>内容读取失败</h2>
              <p>{library.loadError}</p>
              <button onClick={library.retry}>重新读取</button>
            </div>
          ) : querying && !page.items.length ? (
            <div className="empty-state">
              <h2>正在查询…</h2>
            </div>
          ) : !page.items.length ? (
            <div className="empty-state">
              {collection.running && !filtered ? (
                <LoaderCircle className="empty-icon spin" size={32} strokeWidth={1.5} />
              ) : (
                <Heart className="empty-icon" size={32} strokeWidth={1.5} />
              )}
              <h2>
                {filtered
                  ? '没有匹配内容'
                  : local && account
                    ? library.folderId
                      ? '这个文件夹还没有作品'
                      : '还没有本地文件夹'
                    : collection.running
                      ? '正在收录内容'
                      : connected
                        ? readOnly
                          ? '开始收录收藏'
                          : '开始收录喜欢'
                        : account
                          ? '暂无内容'
                          : '添加账号'}
              </h2>
              <p>
                {account
                  ? filtered
                    ? '试试其他关键词或筛选条件。'
                    : local
                      ? library.folderId
                        ? '可从喜欢或收藏中选择作品加入这个文件夹。'
                        : '新建文件夹后即可添加作品。'
                      : collection.running
                        ? '作品将陆续出现在这里，采集途中也可以观看已收录的视频。'
                        : connected
                          ? `${readOnly ? '点击“向下采集”，收录收藏作品和收藏夹。' : '点击上方“向下采集”，收录喜欢的作品。'}\n采集途中也可以观看已收录的视频。`
                          : '登录抖音后开始采集。'
                  : '添加抖音账号后开始采集。'}
              </p>
              {(!local || !account || filtered) && (!collection.running || filtered) && (
                <button
                  className="primary"
                  disabled={filtered ? busy : busy || collection.busy}
                  onClick={() =>
                    filtered
                      ? library.resetFilters()
                      : connected
                        ? collection.start()
                        : account
                          ? login()
                          : setAdding(true)
                  }
                >
                  {filtered ? (
                    <X size={17} />
                  ) : connected ? (
                    <ArrowDownToLine size={17} />
                  ) : account ? (
                    <LogIn size={17} />
                  ) : (
                    <Plus size={17} />
                  )}
                  {filtered
                    ? '清空筛选'
                    : connected
                      ? readOnly
                        ? '开始同步'
                        : '开始采集'
                      : account
                        ? '打开抖音登录'
                        : '添加抖音账号'}
                  <ArrowRight size={16} />
                </button>
              )}
            </div>
          ) : (
            <>
              {library.loadError && (
                <div className="library-load-error" role="alert">
                  <span>列表刷新失败：{library.loadError}</span>
                  <button onClick={library.retry}>重新读取</button>
                </div>
              )}
              <div
                className={selection.enabled ? 'virtual-grid is-selecting' : 'virtual-grid'}
                ref={library.grid}
                style={{ height: virtual.getTotalSize() }}
                {...dragSelection}
              >
                {virtual.getVirtualItems().map((row) => (
                  <div
                    className="grid-row"
                    key={`${row.index}-${columns}`}
                    style={{
                      transform: `translateY(${row.start - virtual.options.scrollMargin}px)`,
                      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`
                    }}
                  >
                    {library.rowItems(row.index).map((work, column) =>
                      work ? (
                        <div
                          key={work.id}
                          data-work-id={work.id}
                          className={`work-item ${selection.ids.has(work.id) ? 'is-selected' : ''}`}
                        >
                          <button
                            className="work-card"
                            disabled={busy || (querying && selection.enabled)}
                            onClick={() => (selection.enabled ? selection.toggle(work.id) : play(work))}
                            title={work.title}
                          >
                            <div className="cover">
                              <CoverArtwork url={library.visible || !suspendCovers ? work.coverUrl : null} />
                              <WorkTypeBadge mediaType={work.mediaType} isLive={work.isLive} />
                              <span className="play-hover">
                                <Play size={24} fill="currentColor" />
                              </span>
                            </div>
                            <h3>{work.title || '未命名作品'}</h3>
                            <p>
                              <span>@{work.author || '未知作者'}</span>
                              <time>
                                {work.publishedAt
                                  ? new Date(work.publishedAt * 1000).toLocaleDateString('zh-CN')
                                  : ''}
                              </time>
                            </p>
                          </button>
                          {selection.enabled && (
                            <AnimatedCheck
                              className="work-select"
                              type="checkbox"
                              aria-label={`选择 ${work.title || work.id}`}
                              checked={selection.ids.has(work.id)}
                              disabled={busy || querying}
                              onChange={() => selection.toggle(work.id)}
                            />
                          )}
                        </div>
                      ) : (
                        <div key={column} aria-hidden="true" />
                      )
                    )}
                  </div>
                ))}
              </div>
              {library.hasMore && (
                <div ref={library.sentinel} className="library-more">
                  {library.loadingMore && <span role="status">正在加载更多…</span>}
                  {library.moreError && (
                    <div className="library-load-error" role="alert">
                      <span>加载更多失败：{library.moreError}</span>
                      <button onClick={library.retry}>重试</button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {library.paginated && page.total > 0 && (
        <form
          className="library-pagination"
          inert={library.previewing}
          aria-label="内容分页"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            const field = event.currentTarget.elements.namedItem('page')
            if (!(field instanceof HTMLInputElement)) return
            const value = field.valueAsNumber
            const number = Number.isFinite(value)
              ? Math.max(1, Math.min(Math.trunc(value), library.pageCount))
              : library.pageNumber
            field.value = String(number)
            library.goToPage(number)
          }}
        >
          <button
            type="button"
            aria-label="上一页"
            disabled={library.pageNumber <= 1}
            onClick={() => library.goToPage(library.pageNumber - 1)}
          >
            <ChevronLeft size={14} />
          </button>
          <label>
            <input
              key={JSON.stringify(library.filter) + library.pageNumber}
              name="page"
              title="输入页码，按回车跳转"
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => {
                e.currentTarget.value = String(library.pageNumber)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') e.currentTarget.blur()
              }}
              aria-label="页码"
              type="number"
              min={1}
              max={library.pageCount}
              defaultValue={library.pageNumber}
              onInput={({ currentTarget: field }) => {
                const value = field.valueAsNumber
                if (value < 1 || value > library.pageCount) {
                  field.value = String(Math.max(1, Math.min(value, library.pageCount)))
                }
              }}
            />{' '}
            / {library.pageCount}
          </label>
          <button
            type="button"
            aria-label="下一页"
            disabled={library.pageNumber >= library.pageCount}
            onClick={() => library.goToPage(library.pageNumber + 1)}
          >
            <ChevronRight size={14} />
          </button>
        </form>
      )}
    </>
  )
}
