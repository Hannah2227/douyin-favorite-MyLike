import {
  Film,
  Heart,
  ImageIcon,
  Database,
  Plus,
  CalendarDays,
  TrendingUp,
  Users,
  ChevronLeft,
  ChevronRight
} from 'lucide-react'
import { useState } from 'react'
import type { Account, LibraryOverview } from '../../shared/contracts'
import './dashboard.css'
import './dashboard-extra.css'
import { BrandMark } from './BrandMark'
import { CoverArtwork } from './CoverArtwork'
import { WorkTypeBadge } from './WorkTypeBadge'
import { formatBytes } from './format'
import type { DashboardFilter } from './useLibrary'
import { useBrand } from './brand'

type Props = {
  account: Account | undefined
  overview: { data: LibraryOverview | null; error: string; retry: () => void }
  add: () => void
  openLikes: (target: DashboardFilter) => void
}
const number = (value: number | undefined) => (value === undefined ? '—' : String(value))
const AUTHOR_PAGE_SIZE = 6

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
    <div className={`collection-chart${monthly ? ' collection-chart-months' : ''}`}>
      {items.map(({ label, count, open }) => (
        <button
          type="button"
          className="chart-column"
          key={label}
          onClick={open}
          aria-label={`查看 ${label} · ${count} 条喜欢`}
          title={`查看 ${label} · ${count} 条喜欢`}
        >
          <strong>{count}</strong>
          <span className="chart-track" aria-hidden="true">
            <i style={{ height: (count ? Math.max(4, (100 * count) / max) : 0) + '%' }} />
          </span>
          <span className="chart-label">{label}</span>
        </button>
      ))}
    </div>
  )
}

function ActivityChart({ data, openLikes }: { data: LibraryOverview | null; openLikes: Props['openLikes'] }) {
  const [requestedPage, setPage] = useState(0)
  const now = new Date()
  const currentYear = now.getFullYear()
  const earliestYear = data?.years.reduce((oldest, { year }) => Math.min(oldest, year ?? oldest), currentYear)
  const pages = earliestYear === undefined ? 1 : currentYear - earliestYear + 2
  const page = Math.min(requestedPage, pages - 1)
  const year = page > 0 ? currentYear + 1 - page : null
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
    <section className="dashboard-chart-card dashboard-bar-card" aria-label="作品年份分布">
      <div className="dashboard-section-title">
        <TrendingUp size={16} />
        <h2>收录足迹</h2>
        <span>{year === null ? '喜欢 · 按发布年份' : `喜欢 · ${year} 年`}</span>
        <ChartPagination label="收录足迹" page={page} pages={pages} goTo={setPage} />
      </div>
      <DashboardBars items={items} empty="暂无喜欢作品" monthly={year !== null} />
    </section>
  )
}

function AuthorChart({ data, openLikes }: { data: LibraryOverview | null; openLikes: Props['openLikes'] }) {
  const [requestedPage, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil((data?.authors.length ?? 0) / AUTHOR_PAGE_SIZE))
  const page = Math.min(requestedPage, pages - 1)
  const start = page * AUTHOR_PAGE_SIZE
  return (
    <section className="dashboard-chart-card dashboard-bar-card" aria-label="作者收录排行">
      <div className="dashboard-section-title">
        <Users size={16} />
        <h2>作者榜</h2>
        <span>喜欢 · 按作者昵称</span>
        <ChartPagination label="作者榜" page={page} pages={pages} goTo={setPage} />
      </div>
      <DashboardBars
        items={data?.authors.slice(start, start + AUTHOR_PAGE_SIZE).map(({ nickname, count }) => ({
          label: nickname,
          count,
          open: () => openLikes({ author: nickname })
        }))}
        empty="暂无作者统计"
      />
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
  return (
    <section className="dashboard-chart-card" aria-label="往年今日">
      <div className="dashboard-section-title">
        <CalendarDays size={16} />
        <h2>往年今日</h2>
        <span>喜欢 · 按发布时间</span>
      </div>
      <div className="dashboard-anniversary">
        {items.map(({ id, title, coverUrl, publishedAt, mediaType, isLive }) => {
          const year = new Date(publishedAt * 1000).getFullYear()
          return (
            <button className="anniversary-work" key={id} type="button" onClick={open} title={title}>
              <div className="anniversary-cover">
                <CoverArtwork url={coverUrl} />
                <WorkTypeBadge mediaType={mediaType} isLive={isLive} />
              </div>
              <strong>{title || '未命名作品'}</strong>
              <span>{year} 年</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function Dashboard({ account, overview, add, openLikes }: Props) {
  const { t } = useBrand()
  const data = overview.data
  if (!account)
    return (
      <div className="dashboard-scroll">
        <section className="dashboard-welcome">
          <div className="welcome-mark">
            <Heart size={30} fill="currentColor" />
          </div>
          <h2>开始整理你的喜欢</h2>
          <p>{t('连接抖音账号，收录后随时回看。')}</p>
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
          <h2 title={account.name}>你好，{account.name}</h2>
          <div className="dashboard-hero-date">
            <CalendarDays size={14} />
            <span>
              {new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })}
            </span>
          </div>
        </div>
        <div className="dashboard-metrics" role="group" aria-label="内容与数据统计">
          {[
            { label: '本地内容', value: data?.total, icon: Heart },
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
        <div className="dashboard-hero-art" aria-hidden="true">
          <i />
          <i />
          <BrandMark size={74} />
        </div>
      </section>
      {overview.error && (
        <div className="overview-error" role="alert">
          <span>概览读取失败：{overview.error}</span>
          <button onClick={overview.retry}>重新读取</button>
        </div>
      )}
      <ActivityChart data={data} openLikes={openLikes} />
      <AuthorChart data={data} openLikes={openLikes} />
      {!!data?.anniversary.items.length && <Anniversary data={data.anniversary} openLikes={openLikes} />}
    </div>
  )
}
