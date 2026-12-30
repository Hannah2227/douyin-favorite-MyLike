import type { Dispatch, ReactNode, SetStateAction } from 'react'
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
  FolderInput,
  Shuffle,
  MessageCircle,
  Star
} from 'lucide-react'
import type { Account, Filter, LocalTransfer, Work, QueueState } from '../../shared/contracts'
import type { Library } from './useLibrary'
import { Select } from './Select'
import { useDragSelection } from './useDragSelection'
import { CoverArtwork } from './CoverArtwork'
import { WorkTypeBadge } from './WorkTypeBadge'
import { useBrand } from './brand'

type Props = {
  header: ReactNode
  rebuildLikedOrder?: () => void
  rebuildBusy: boolean
  readOnly?: boolean
  local?: boolean
  addToLocal?: () => void
  transferLocal?: (mode: LocalTransfer['mode']) => void
  exportMobileLibrary?: () => void
  /** 抖音版：重新扫描喜欢列表以补齐点赞/评论/收藏数 */
  refreshMetrics?: () => void
  refreshMetricsError?: string | null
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
  resume: QueueState | null
  continuePlayback: () => void
  dismissPlayback: () => void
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
  refreshMetrics,
  refreshMetricsError,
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
  const { t, isKuaishou } = useBrand()
  const {
    search,
    type,
    setType,
    year,
    setYear,
    setMonth,
    sort,
    setSort,
    order,
    setOrder,
    page,
    querying,
    scroll,
    virtual,
    columns,
    selection,
    pendingChanges
  } = library
  const { year: activeYear, month } = library.filter
  const years =
    typeof activeYear === 'number' && !page.years.includes(activeYear)
      ? [activeYear, ...page.years]
      : page.years
  const hasScope = !local || !!library.folderId
  const filtered = hasScope && !!(search || type !== 'all' || activeYear || month)
  const baseSortOptions: Filter['sort'][] = readOnly
    ? ['published', 'collected', 'likeCount', 'commentCount', 'collectCount']
    : ['published', 'liked', 'likeCount', 'commentCount', 'collectCount']
  const sortLabel: Record<Filter['sort'], string> = {
    published: '按发布时间',
    collected: '按收藏时间',
    liked: '按点赞时间',
    likeCount: '按点赞数',
    commentCount: '按评论数',
    collectCount: isKuaishou && !readOnly ? '按收藏数（快手喜欢列表不返回）' : '按收藏数'
  }
  const sortOptions: { value: string; label: string; disabled?: boolean }[] = baseSortOptions.map(
    (value) => ({
      value,
      label: sortLabel[value],
      ...(isKuaishou && value === 'collectCount' && !readOnly ? { disabled: true } : {})
    })
  )
  const compactCount = (value: number) =>
    value >= 10000 ? `${(value / 10000).toFixed(1).replace(/\.0$/, '')}万` : String(value)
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
          {resume && (
            <div className="resume-banner">
              <span>
                上次看到：{resume.work.title || '未命名作品'}
                <small>
                  第 {resume.index + 1} / {resume.total} 条 · {Math.floor(resume.position.seconds)} 秒
                </small>
              </span>
              <button disabled={busy} onClick={continuePlayback}>
                <Play size={14} />
                继续回看
              </button>
              <button disabled={busy} aria-label="不再提示上次播放" onClick={dismissPlayback}>
                <X size={14} />
              </button>
            </div>
          )}
          {hasScope && (
            <div className="filter-bar">
              <div className="segmented">
                {(['all', 'video', 'gallery'] as const).map((value, i) => (
                  <button
                    key={value}
                    aria-pressed={type === value}
                    className={type === value ? 'selected' : ''}
                    onClick={() => setType(value)}
                  >
                    {['全部内容', '视频', '图集'][i]}
                  </button>
                ))}
              </div>
              <div className="range-play-actions">
                <button className="primary" disabled={!page.total || querying || busy} onClick={shuffle}>
                  <Shuffle size={14} />
                  {selection.ids.size ? '随机播放所选' : '随机播放'}
                </button>
              </div>
              <Select
                label="年份筛选"
                disabled={sort === 'liked' || (!!page.yearsUnavailable && year === null)}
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
                disabled={sort === 'liked' || activeYear === 'unknown'}
                value={String(month ?? '')}
                options={[
                  { value: '', label: '全部月份' },
                  ...Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 月` }))
                ]}
                onChange={(value) => setMonth(value ? Number(value) : null)}
              />
              {!local && (
                <>
                  <span className="sort-label" aria-hidden="true">
                    排序
                  </span>
                  <Select
                    label="排序方式"
                    value={sort}
                    options={sortOptions}
                    onChange={(value) => setSort(value as Filter['sort'])}
                  />
                  <Select
                    label="排序方向"
                    value={order}
                    options={[
                      // 产品口径：正序 = 大到小 / 新到旧（desc）；倒序 = 小到大 / 旧到新（asc）
                      { value: 'desc', label: '正序' },
                      { value: 'asc', label: '倒序' }
                    ]}
                    onChange={(value) => setOrder(value === 'asc' ? 'asc' : 'desc')}
                  />
                </>
              )}
              {isKuaishou && refreshMetrics && (
                <button
                  type="button"
                  className="metric-fetch"
                  disabled={busy}
                  title="通过 GraphQL 分批获取真实评论数（可停止、可续补）"
                  onClick={refreshMetrics}
                >
                  获取评论数
                </button>
              )}
            </div>
          )}
        </div>
        {hasScope && (
          <div className="library-list-toolbar" ref={library.toolbar}>
            <div className="list-caption">
              <span>
                {querying
                  ? '正在查询…'
                  : library.loadError && !page.items.length
                    ? '读取失败'
                    : `${page.total} 条内容`}
              </span>
              <div className="list-actions">
                {exportMobileLibrary && (
                  <button disabled={busy} onClick={exportMobileLibrary}>
                    <ArrowDownToLine size={15} />
                    导出清单
                  </button>
                )}
                <button
                  disabled={!page.total || busy}
                  onClick={selection.enabled ? selection.clear : selection.enable}
                >
                  <CheckSquare size={15} />
                  {selection.enabled ? '退出选择' : '批量选择'}
                </button>
              </div>
            </div>
            {selection.enabled && (
              <div className="batch-bar" aria-label="批量操作">
                <strong aria-live="polite">已选 {selection.ids.size} 条</strong>
                <button disabled={busy || querying} onClick={selectAll}>
                  选择全部筛选结果
                </button>
                <button
                  disabled={busy || querying || !page.total}
                  title="选中当前筛选结果中未选的作品"
                  onClick={invertSelection}
                >
                  反选
                </button>
                <button disabled={!selection.ids.size || busy} onClick={selection.clear}>
                  清空选择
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
                {pendingChanges && <span>内容有更新，清空选择后刷新。</span>}
                {unlike && (
                  <button
                    className="danger-button"
                    disabled={!selection.ids.size || mutationBusy}
                    onClick={unlike}
                  >
                    {readOnly ? t('取消抖音收藏') : t('取消抖音点赞')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <div className="library-grid-area" ref={library.gridArea}>
          {!querying &&
            refreshMetrics &&
            (refreshMetricsError ||
              ((sort === 'likeCount' || sort === 'commentCount' || sort === 'collectCount') &&
                ((page.missingMetrics ?? 0) > 0 || page.items.some((work) => work[sort] === undefined)))) && (
              <div
                className="library-load-error"
                role={refreshMetricsError ? 'alert' : 'status'}
                aria-label="互动数据提示"
              >
                <span>
                  {refreshMetricsError ||
                    (isKuaishou
                      ? '部分作品还没有获取评论数，暂无数据的作品排在后面。'
                      : '部分作品还没有采集互动数据，暂无数据的作品排在后面。')}
                </span>
                <button onClick={refreshMetrics}>
                  {refreshMetricsError ? '重试获取评论数' : isKuaishou ? '获取评论数' : '刷新互动数据'}
                </button>
              </div>
            )}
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
                title={t('从头读取抖音喜欢列表，保留已有作品')}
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
                          : t('登录抖音后开始采集。')
                  : t('添加抖音账号后开始采集。')}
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
                        ? t('打开抖音登录')
                        : t('添加抖音账号')}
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
                              <CoverArtwork url={work.coverUrl} />
                              <WorkTypeBadge mediaType={work.mediaType} isLive={work.isLive} />
                              {(work.likeCount !== undefined ||
                                work.commentCount !== undefined ||
                                work.collectCount !== undefined) && (
                                <div className="work-metrics" aria-label="互动数据">
                                  {work.likeCount !== undefined && (
                                    <span title={`点赞 ${work.likeCount}`}>
                                      <Heart size={11} aria-hidden="true" />
                                      {compactCount(work.likeCount)}
                                    </span>
                                  )}
                                  {work.commentCount !== undefined && (
                                    <span title={`评论 ${work.commentCount}`}>
                                      <MessageCircle size={11} aria-hidden="true" />
                                      {compactCount(work.commentCount)}
                                    </span>
                                  )}
                                  {work.collectCount !== undefined && (
                                    <span title={`收藏 ${work.collectCount}`}>
                                      <Star size={11} aria-hidden="true" />
                                      {compactCount(work.collectCount)}
                                    </span>
                                  )}
                                </div>
                              )}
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
                            <input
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
            第{' '}
            <input
              key={JSON.stringify(library.filter) + library.pageNumber}
              name="page"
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
            / {library.pageCount} 页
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
