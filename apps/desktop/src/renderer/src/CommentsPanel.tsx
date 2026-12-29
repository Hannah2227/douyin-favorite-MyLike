import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Heart, MessageCircle, X } from 'lucide-react'
import type { CommentMediaSource, WorkComment } from '../../shared/contracts'
import { call, CommandError } from './api'
import './comments.css'

type Scope = { accountId: string; queueId: string; revision: number; workId: string }
type FeedProps = {
  scope: Scope
  isCurrent: () => boolean
  login: () => void
  scroll: RefObject<HTMLDivElement | null>
}
type Failure = { cursor: string; message: string; login: boolean }

function CommentAttachment({ sources }: { sources: CommentMediaSource[] }) {
  const [index, setIndex] = useState(0)
  const frame = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => setVisible(!!entries.at(-1)?.isIntersecting))
    observer.observe(frame.current!)
    return () => observer.disconnect()
  }, [])
  const source = sources[index]
  const fallback = () => setIndex((current) => (current === index ? current + 1 : current))
  if (!source) return <span className="comment-attachment comment-attachment-failed">图片暂不可用</span>
  return (
    <span className="comment-attachment" ref={frame}>
      {visible &&
        (source.type === 'video' ? (
          <video
            className="comment-attachment"
            key={source.url}
            src={source.url}
            muted
            loop
            playsInline
            autoPlay
            preload="metadata"
            aria-label="动态表情"
            onError={fallback}
          />
        ) : (
          <img
            className="comment-attachment"
            key={source.url}
            src={source.url}
            alt="评论图片"
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={fallback}
          />
        ))}
    </span>
  )
}

type Feed = {
  items: WorkComment[]
  next: string | null
  loading: boolean
  failure?: Failure
}
type Row = { key: string; parent: string; item?: WorkComment }
const main = ''

function CommentFeed({ scope, isCurrent, login, scroll }: FeedProps) {
  // Data and pagination belong to the panel. Recycling a row must never
  // restart its reply request, reset the cursor or discard its children.
  const [feeds, setFeeds] = useState(() => new Map<string, Feed>())
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const active = useRef(false)
  const indexes = useRef(new Map<string, { seen: Set<string>; consumed: Set<string> }>())
  const pending = useRef(new Set<string>())
  const sentinel = useRef<HTMLDivElement>(null)
  const rootFeed = feeds.get(main)
  const load = async (parent: string, cursor: string) => {
    if (!active.current || pending.current.has(parent) || !isCurrent()) return
    const previous: Feed = feeds.get(parent) ?? {
      items: [],
      next: null,
      loading: true
    }
    let index = indexes.current.get(parent)
    if (!index) {
      index = { seen: new Set(), consumed: new Set() }
      indexes.current.set(parent, index)
    }
    const { seen, consumed } = index
    if (consumed.has(cursor)) return
    pending.current.add(parent)
    const update = (patch: Partial<Feed>) =>
      setFeeds((old) => new Map(old).set(parent, { ...previous, loading: false, ...patch }))
    update({ loading: true, failure: undefined })
    try {
      const page = await call(
        window.mylike.invoke('comments', { ...scope, commentId: parent || undefined, cursor })
      )
      if (!active.current || !isCurrent()) return
      if (page.nextCursor && (page.nextCursor === cursor || consumed.has(page.nextCursor)))
        throw new Error('评论分页重复，请重试。')
      const fresh = page.items.filter((item) => {
        if (seen.has(item.id)) return false
        seen.add(item.id)
        return true
      })
      if (page.nextCursor && !fresh.length) throw new Error('这页评论重复，请重试。')
      consumed.add(cursor)
      update({
        items: previous.items.concat(fresh),
        failure: undefined,
        next: page.nextCursor
      })
    } catch (error) {
      if (active.current && isCurrent())
        update({
          failure: {
            cursor,
            message: error instanceof Error ? error.message : '评论暂时无法加载。',
            login:
              error instanceof CommandError &&
              ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED', 'IDENTITY_MISMATCH'].includes(error.code)
          }
        })
    } finally {
      pending.current.delete(parent)
    }
  }
  useEffect(() => {
    active.current = true
    const timer = setTimeout(() => void load(main, '0'), 0)
    return () => {
      active.current = false
      clearTimeout(timer)
    }
  }, [])
  useEffect(() => {
    const root = scroll.current,
      target = sentinel.current,
      next = rootFeed?.next
    if (!root || !target || rootFeed?.loading || rootFeed?.failure || !next) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void load(main, next)
      },
      { root }
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [rootFeed, scroll])

  const rows = useMemo(() => {
    const list: Row[] = []
    for (const item of rootFeed?.items ?? []) {
      list.push({ key: item.id, parent: main, item })
      if (!expanded.has(item.id)) continue
      for (const reply of feeds.get(item.id)?.items ?? [])
        list.push({ key: item.id + ':' + reply.id, parent: item.id, item: reply })
      list.push({ key: item.id + ':status', parent: item.id })
    }
    return list
  }, [feeds, expanded, rootFeed])
  const rowKey = useCallback((index: number) => rows[index]!.key, [rows])
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: (index) => (rows[index]?.item ? 96 : 40),
    getItemKey: rowKey,
    overscan: 4
  })
  const toggle = (id: string) => {
    const next = new Set(expanded)
    if (next.has(id)) next.delete(id)
    else {
      next.add(id)
      if (!feeds.has(id)) void load(id, '0')
    }
    setExpanded(next)
  }
  const footer = (parent: string) => {
    const feed = feeds.get(parent)
    if (!feed || feed.loading)
      return (
        <p className="comment-status" role="status">
          {parent ? '正在加载回复…' : '正在加载评论…'}
        </p>
      )
    const { failure, next } = feed
    if (failure)
      return (
        <div className="comment-status" role="alert">
          <p>{failure.message}</p>
          <div className="comment-actions">
            {failure.login && <button onClick={login}>登录 / 验证</button>}
            <button onClick={() => void load(parent, failure.cursor)}>重试</button>
          </div>
        </div>
      )
    if (!next)
      return (
        <p className="comment-status">
          {feed.items.length ? '已加载全部' : parent ? '暂无可显示的回复' : '暂无可显示的评论'}
        </p>
      )
    return parent ? (
      <button className="comment-more" onClick={() => void load(parent, next)}>
        加载更多回复
      </button>
    ) : (
      <div className="comment-sentinel" ref={sentinel} aria-hidden="true" />
    )
  }
  return (
    <>
      <ul className="comment-list" aria-label="评论列表" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((row) => {
          const { parent, item } = rows[row.index]!
          return (
            <li
              key={row.key}
              data-index={row.index}
              ref={virtual.measureElement}
              className={parent ? 'comment-thread' : undefined}
              aria-label={parent ? '回复' : undefined}
              style={{ transform: 'translateY(' + row.start + 'px)' }}
            >
              {item ? (
                <div className="comment-item">
                  <span className="comment-avatar" aria-hidden="true">
                    {item.avatarUrl ? (
                      <img src={item.avatarUrl} alt="" loading="lazy" />
                    ) : (
                      item.author.slice(0, 1)
                    )}
                  </span>
                  <div className="comment-content">
                    <strong>{item.author}</strong>
                    {item.text && <p>{item.text}</p>}
                    {!!item.attachments.length && (
                      <div className="comment-images">
                        {item.attachments.map((sources) => (
                          <CommentAttachment key={sources[0]!.url} sources={sources} />
                        ))}
                      </div>
                    )}
                    {!item.text && !item.attachments.length && (
                      <p className="comment-meta">此评论没有可显示的文字或图片</p>
                    )}
                    <div className="comment-meta">
                      {item.publishedAt && (
                        <time dateTime={new Date(item.publishedAt * 1000).toISOString()}>
                          {new Date(item.publishedAt * 1000).toLocaleDateString('zh-CN')}
                        </time>
                      )}
                      {!!item.likes && (
                        <span aria-label={'获赞 ' + item.likes}>
                          <Heart size={12} /> {item.likes}
                        </span>
                      )}
                    </div>

                    {!parent && !!item.replies && (
                      <button
                        className="comment-replies-toggle"
                        aria-expanded={expanded.has(item.id)}
                        onClick={() => toggle(item.id)}
                      >
                        {expanded.has(item.id) ? '收起回复' : '查看回复 · ' + item.replies}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                footer(parent)
              )}
            </li>
          )
        })}
      </ul>
      {footer(main)}
    </>
  )
}

export function CommentsPanel({ close, ...feed }: Omit<FeedProps, 'scroll'> & { close: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  useEffect(() => closeButton.current?.focus(), [])
  return (
    <aside className="comments-panel" aria-label="作品评论">
      <header className="comments-heading">
        <MessageCircle size={16} aria-hidden="true" />
        <h2>评论</h2>
        <button ref={closeButton} onClick={close} aria-label="关闭评论">
          <X size={16} />
        </button>
      </header>
      <div className="comments-scroll" ref={scroll}>
        <CommentFeed key={feed.scope.queueId + ':' + feed.scope.revision} {...feed} scroll={scroll} />
      </div>
    </aside>
  )
}
