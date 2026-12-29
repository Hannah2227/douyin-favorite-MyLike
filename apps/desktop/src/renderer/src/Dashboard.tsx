import {
  Film,
  Heart,
  ImageIcon,
  Database,
  Plus,
  CalendarDays,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight
} from 'lucide-react'
import { useState, useEffect, type CSSProperties } from 'react'
import type { Account, LibraryOverview } from '../../shared/contracts'
import './dashboard.css'
import './dashboard-extra.css'
import { CoverArtwork } from './CoverArtwork'
import { WorkTypeBadge } from './WorkTypeBadge'
import { formatBytes } from './format'
import type { DashboardFilter } from './useLibrary'

type Props = {
  account: Account | undefined
  overview: { data: LibraryOverview | null; error: string; retry: () => void }
  add: () => void
  openLikes: (target: DashboardFilter) => void
}
const number = (value: number | undefined) => (value === undefined ? '—' : String(value))
const AUTHOR_PAGE_SIZE = 10

function currentGreeting() {
  const hour = new Date().getHours()
  return hour < 5 || hour >= 18 ? '晚上好' : hour < 12 ? '早上好' : '下午好'
}

function Greeting() {
  const [text, setText] = useState(currentGreeting)
  useEffect(() => {
    const refresh = () => setText(currentGreeting())
    const timer = setInterval(refresh, 60000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  return text
}

function ChartPagination({
  label,
  page,
  pages,
  goTo
}: {
  label: string
  page: number
  pages: number
  goTo: (page: number) => void
}) {
  return (
    <div className="chart-pagination" role="group" aria-label={`${label}分页`}>
      <button type="button" aria-label="上一页" disabled={page === 0} onClick={() => goTo(page - 1)}>
        <ChevronLeft size={14} />
      </button>
      <span aria-live="polite">
        {page + 1} / {pages}
      </span>
      <button
        type="button"
        aria-label="下一页"
        disabled={pages <= 1}
        onClick={() => goTo((page + 1) % pages)}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  )
}

function DashboardBars({
  items,
  empty,
  monthly = false
}: {
  items: { label: string; count: number; open: () => void }[] | undefined
  empty: string
  monthly?: boolean
}) {
  if (!items) return <div className="dashboard-empty">正在读取收录记录…</div>
  if (!items.length) return <div className="dashboard-empty">{empty}</div>
  const max = Math.max(1, ...items.map((item) => item.count))
  return (
    <div
      style={{ '--month-width': Math.max(34, String(max).length * 8 + 4) + 'px' } as CSSProperties}
      className={`collection-chart${monthly ? ' collection-chart-months' : ''}`}
    >
      {items.map(({ label, count, open }, i) => (
        <button
          type="button"
          className="chart-column"
          data-peak={count === max || undefined}
          data-empty={count === 0 || undefined}
          style={
            {
              '--delay': Math.min(i, 12) * 24 + 'ms',
              '--ratio': count ? Math.max(0.025, count / max) : 0
            } as CSSProperties
          }
          key={label}
          onClick={open}
          aria-label={`查看 ${label} · ${count} 条喜欢`}
          title={`查看 ${label} · ${count} 条喜欢`}
        >
          <span className="chart-track" aria-hidden="true">
            <i />
            <strong>{count}</strong>
          </span>
          <span className="chart-label">{label}</span>
        </button>
      ))}
    </div>
  )
}

function ActivityChart({ data, openLikes }: { data: LibraryOverview | null; openLikes: Props['openLikes'] }) {
  const [mode, setMode] = useState<'years' | 'months'>('years')
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const now = new Date()
  const currentYear = now.getFullYear()
  const earliestYear = data?.years.reduce((oldest, { year }) => Math.min(oldest, year ?? oldest), currentYear)
  const firstYear = earliestYear ?? currentYear
  const calendarYear = Math.max(firstYear, Math.min(selectedYear ?? currentYear, currentYear))
  const year = mode === 'months' ? calendarYear : null
  let items
  if (year === null) {
    items = data?.years.map(({ year, count }) => ({
      label: year === null ? '未知年份' : `${year} 年`,
      count,
      open: () => openLikes({ year: year ?? 'unknown' })
    }))
  } else {
    const counts = new Map(
      data?.months.filter((row) => row.year === year).map(({ month, count }) => [month, count])
    )
    items = Array.from({ length: year === currentYear ? now.getMonth() + 1 : 12 }, (_, index) => {
      const month = index + 1
      return { label: `${month} 月`, count: counts.get(month) ?? 0, open: () => openLikes({ year, month }) }
    })
  }
  return (
    <section className="dashboard-chart-card dashboard-bar-card activity-card" aria-label="作品年份分布">
      <div className="dashboard-section-title">
        <h2>收录足迹</h2>
        <span>{year === null ? '喜欢 · 按发布年份' : '喜欢 · 按发布月份'}</span>
        <div className="activity-actions">
          <div role="group" aria-label="收录足迹视图" className="activity-switch sliding-tabs">
            {(['years', 'months'] as const).map((id, i) => (
              <button key={id} type="button" aria-pressed={mode === id} onClick={() => setMode(id)}>
                {['按年', '按月'][i]}
              </button>
            ))}
          </div>
          {mode !== 'years' ? (
            <div className="chart-pagination" role="group" aria-label="月份分布年份">
              <button
                type="button"
                aria-label="上一年"
                disabled={calendarYear <= firstYear}
                onClick={() => setSelectedYear(calendarYear - 1)}
              >
                <ChevronLeft size={14} />
              </button>
              <span aria-live="polite">{calendarYear} 年</span>
              <button
                type="button"
                aria-label="下一年"
                disabled={calendarYear >= currentYear}
                onClick={() => setSelectedYear(calendarYear + 1 === currentYear ? null : calendarYear + 1)}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          ) : (
            <span className="year-span">
              {firstYear} – {currentYear} 年
            </span>
          )}
        </div>
      </div>
      <DashboardBars key={year ?? 'years'} items={items} empty="暂无喜欢作品" monthly={year !== null} />
    </section>
  )
}

function AuthorChart({ data, openLikes }: { data: LibraryOverview | null; openLikes: Props['openLikes'] }) {
  const [requestedPage, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil((data?.authors.length ?? 0) / AUTHOR_PAGE_SIZE))
  const page = Math.min(requestedPage, pages - 1)
  const start = page * AUTHOR_PAGE_SIZE
  const authors = data?.authors.slice(start, start + AUTHOR_PAGE_SIZE)
  return (
    <section className="dashboard-chart-card dashboard-bar-card" aria-label="作者收录排行">
      <div className="dashboard-section-title">
        <h2>作者榜</h2>
        <span>喜欢 · 按作者昵称</span>
        <ChartPagination label="作者榜" page={page} pages={pages} goTo={setPage} />
      </div>
      {authors?.length ? (
        <div className="leaders">
          {authors.map(({ nickname, count }, i) => (
            <button
              className="leader"
              key={nickname}
              title={nickname}
              aria-label={`查看 ${nickname} · ${count} 条喜欢`}
              onClick={() => openLikes({ author: nickname })}
            >
              <span>{String(start + i + 1).padStart(2, '0')}</span>
              <strong>{nickname}</strong>
              <i>
                <b
                  style={{
                    animationDelay: i * 35 + 'ms',
                    width: Math.max(2, (100 * count) / Math.max(1, authors[0]!.count)) + '%'
                  }}
                />
              </i>
              <span>{count}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="dashboard-empty">{data ? '暂无作者统计' : '正在读取收录记录…'}</div>
      )}
    </section>
  )
}

function Anniversary({
  data,
  openLikes
}: {
  data: LibraryOverview['anniversary']
  openLikes: Props['openLikes']
}) {
  const { search, beforeYear, items } = data
  const open = () => openLikes({ search, pastPublicationBeforeYear: beforeYear })
  const [index, setIndex] = useState(0)
  const current = Math.min(index, items.length - 1)
  const work = items[current]
  if (!work) return null
  return (
    <section className="flashback" aria-label="往年今日">
      <CoverArtwork url={work.coverUrl} />
      <button onClick={open} className="anniversary-work" title={work.title}>
        <span role="heading" aria-level={2} className="memory-heading">
          <CalendarDays size={16} />
          往年今日
          <small>
            查看全部 <ArrowUpRight size={15} />
          </small>
        </span>
        <span className="memory-year">
          <WorkTypeBadge mediaType={work.mediaType} isLive={work.isLive} />
          {new Date(work.publishedAt * 1000).getFullYear()} 年
        </span>
        <strong>{work.title || '未命名作品'}</strong>
      </button>
      {items.length > 1 && (
        <div className="memory-tabs">
          {items.map(({ id, title }, i) => (
            <button
              key={id}
              aria-label={`预览第 ${i + 1} 条：${title}`}
              aria-pressed={i === current}
              onClick={() => setIndex(i)}
            />
          ))}
        </div>
      )}
    </section>
  )
}

export function Dashboard({ account, overview, add, openLikes }: Props) {
  const data = overview.data
  if (!account)
    return (
      <div className="dashboard-scroll">
        <section className="dashboard-welcome">
          <div className="welcome-mark">
            <Heart size={30} fill="currentColor" />
          </div>
          <h2>开始整理你的喜欢</h2>
          <p>连接抖音账号，收录后随时回看。</p>
          <button className="primary" onClick={add}>
            <Plus size={16} />
            添加账号
          </button>
        </section>
      </div>
    )
  return (
    <div className="dashboard-scroll" role="region" aria-label="仪表盘内容">
      <section className="dashboard-hero" aria-label="账号与本地概览">
        <div className="dashboard-hero-identity">
          <h2 title={account.name}>
            <Greeting />，{account.name}。
          </h2>
        </div>
        <div className="dashboard-metrics" role="group" aria-label="内容与数据统计">
          {[
            { label: '收录作品', value: data?.total, icon: Heart },
            { label: '视频', value: data?.videos, icon: Film },
            { label: '图集', value: data?.galleries, icon: ImageIcon },
            {
              label: '数据占用',
              value: data ? formatBytes(data.metadataBytes, 0) : '—',
              icon: Database
            }
          ].map((item) => (
            <div className="overview-metric" role="group" aria-label={item.label} key={item.label}>
              <span>
                <item.icon size={16} />
                {item.label}
              </span>
              <strong>{typeof item.value === 'string' ? item.value : number(item.value)}</strong>
            </div>
          ))}
        </div>
      </section>
      {overview.error && (
        <div className="overview-error" role="alert">
          <span>概览读取失败：{overview.error}</span>
          <button onClick={overview.retry}>重新读取</button>
        </div>
      )}
      <ActivityChart data={data} openLikes={openLikes} />
      <div className="dash-duo">
        <AuthorChart data={data} openLikes={openLikes} />
        {!!data?.anniversary.items.length && <Anniversary data={data.anniversary} openLikes={openLikes} />}
      </div>
    </div>
  )
}
