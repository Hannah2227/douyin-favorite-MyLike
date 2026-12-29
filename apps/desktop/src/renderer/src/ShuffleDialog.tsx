import { AnimatedCheck } from './AnimatedCheck'
import { ActionLabel } from './ActionLabel'
import { useEffect, useRef, useState } from 'react'
import { Shuffle } from 'lucide-react'
import type { QueueCreate, QueueMonths, ResumePoint } from '../../shared/contracts'
import { call } from './api'
import { progressText } from './ResumeBanner'
import { CoverArtwork } from './CoverArtwork'
import { Select } from './Select'
import './shuffle-dialog.css'

type MonthRange = NonNullable<QueueCreate['monthRange']>
const monthOptions = Array.from({ length: 12 }, (_, index) => {
  const month = index + 1
  return { value: String(month), label: `${month} 月` }
})

export function ShuffleDialog({
  accountId,
  source,
  close,
  initiallyExcluded,
  tracking,
  queues,
  resume,
  start
}: Pick<QueueCreate, 'accountId' | 'source'> & {
  close: () => void
  initiallyExcluded: boolean
  tracking: string | null
  queues: ResumePoint[]
  resume: (point: ResumePoint) => void
  start: (range: MonthRange | undefined, excludeWatched: boolean, replace?: QueueCreate['replace']) => void
}) {
  const [step, show] = useState<'range' | 'duplicate' | 'replace'>('range')
  const [selected, select] = useState<ResumePoint>()
  const dialog = useRef<HTMLDialogElement>(null)
  const [scope, setScope] = useState<QueueMonths>()
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [excludeWatched, setExcludeWatched] = useState(initiallyExcluded)
  const [allTime, setAllTime] = useState(false)
  const [picked, setPicked] = useState<MonthRange>()

  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    let current = true
    void call(window.mylike.invoke('queueMonths', { accountId, source, excludeWatched }))
      .then((result) => {
        if (current) {
          setScope(result)
          setUpdating(false)
        }
      })
      .catch((failure: Error) => {
        if (current) setError(failure.message)
      })
    return () => {
      current = false
    }
  }, [accountId, source, attempt, excludeWatched])

  const months = scope?.months ?? []
  const keys = months.map(({ key }) => key)
  const yearOptions = [...new Set(keys.map((key) => Math.floor(key / 100)))]
    .sort((a, b) => b - a)
    .map((year) => ({ value: String(year), label: `${year} 年` }))
  const range = keys.length ? (picked ?? { from: Math.min(...keys), to: Math.max(...keys) }) : undefined
  const dates = allTime ? undefined : range
  const matches = queues.filter(
    (p) => p.condition === JSON.stringify([scope?.condition, dates?.from, dates?.to])
  )
  const create = () => {
    if (queues.length >= 3) {
      select(undefined)
      show('replace')
    } else start(dates, excludeWatched)
  }
  const reversed = range && range.from > range.to
  const total = allTime
    ? (scope?.total ?? 0)
    : range
      ? months.reduce((sum, { key, count }) => (key >= range.from && key <= range.to ? sum + count : sum), 0)
      : 0
  const pickBoundary = (end: keyof MonthRange, value: number) => {
    if (!range) return
    setPicked({ ...range, [end]: value })
    setAllTime(false)
  }

  return (
    <dialog
      ref={dialog}
      className="modal confirm-dialog shuffle-dialog"
      aria-label="随机播放"
      onClose={close}
    >
      {step !== 'range' ? (
        <>
          <header className="shuffle-heading">
            <div>
              <h2>{step === 'duplicate' ? '已有相同条件的随机队列' : '随机播放队列已满'}</h2>
              <p>
                {step === 'duplicate'
                  ? '继续原来的顺序和进度，或重新随机排列。'
                  : '请选择要替换的队列。仅该队列的顺序和进度会丢失。'}
              </p>
            </div>
          </header>
          <div className="queue-choices">
            {(step === 'duplicate' ? matches : queues)
              .slice()
              .sort((a, b) => Number(a.slot) - Number(b.slot))
              .map((point) => (
                <button
                  key={point.queueId}
                  type="button"
                  className="queue-choice"
                  aria-pressed={point.queueId === selected?.queueId}
                  onClick={() => select(point)}
                >
                  <CoverArtwork url={point.coverUrl} />
                  <span>
                    <b>随机 {point.slot}</b>
                    <small>{point.title}</small>
                    <progress max={point.total} value={point.index + 1} />
                    <small>
                      {progressText(point)} ·{' '}
                      {new Date(point.updatedAt).toLocaleString('zh-CN', {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                    </small>
                  </span>
                </button>
              ))}
            <div className="panel-actions">
              <button type="button" onClick={() => dialog.current?.close()}>
                取消
              </button>
              {step === 'duplicate' ? (
                <>
                  <button type="button" onClick={create}>
                    新建队列
                  </button>
                  <button
                    className="primary"
                    disabled={!selected}
                    onClick={() => selected && resume(selected)}
                  >
                    <ActionLabel>继续原队列</ActionLabel>
                  </button>
                </>
              ) : (
                <button
                  className="danger-button"
                  disabled={!selected}
                  onClick={() => {
                    if (selected) {
                      const { queueId, revision, updatedAt } = selected
                      start(dates, excludeWatched, { queueId, revision, updatedAt })
                    }
                  }}
                >
                  <ActionLabel>确认替换</ActionLabel>
                </button>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <header className="shuffle-heading">
            <span className="shuffle-icon">
              <Shuffle size={20} aria-hidden="true" />
            </span>
            <div>
              <h2>随机播放</h2>
              <p>按作品发布时间选取范围</p>
            </div>
            <button
              className="shuffle-mode"
              type="button"
              aria-pressed={allTime}
              disabled={!scope}
              onClick={() => {
                setPicked(undefined)
                setAllTime(true)
              }}
            >
              全部时间
            </button>
          </header>
          <div className="shuffle-body">
            {error ? (
              <div className="shuffle-read-state">
                <p role="alert">{error}</p>
                <button
                  type="button"
                  onClick={() => {
                    setError('')
                    setAttempt((n) => n + 1)
                  }}
                >
                  重试
                </button>
              </div>
            ) : !scope ? (
              <p role="status">正在读取作品年月…</p>
            ) : !keys.length ? (
              <p>当前列表没有可按年月筛选的作品。</p>
            ) : range ? (
              <div className="shuffle-dates">
                {(['from', 'to'] as const).map((end) => {
                  const label = end === 'from' ? '开始' : '结束'
                  const year = Math.floor(range[end] / 100)
                  const month = range[end] % 100
                  return (
                    <div className="shuffle-date-row" key={end}>
                      <span>{label}年月</span>
                      <Select
                        label={`${label}年份`}
                        value={String(year)}
                        options={yearOptions}
                        onChange={(value) => pickBoundary(end, Number(value) * 100 + month)}
                      />
                      <Select
                        label={`${label}月份`}
                        value={String(month)}
                        options={monthOptions}
                        onChange={(value) => pickBoundary(end, year * 100 + Number(value))}
                      />
                    </div>
                  )
                })}
              </div>
            ) : null}
            <div className="shuffle-watched">
              <label>
                <AnimatedCheck
                  checked={excludeWatched}
                  onChange={(e) => {
                    setUpdating(true)
                    setError('')
                    setExcludeWatched(e.target.checked)
                  }}
                />
                剔除已看
              </label>
              <small>
                {tracking
                  ? `各账号播放后都会记入「${tracking}」。移出后可再次随机到。`
                  : '首次勾选并开播后，所有账号的点播和随机播放都会记入本地库「已看」。'}
              </small>
            </div>
          </div>
          <footer className="shuffle-footer">
            <output aria-live="polite" className={reversed ? 'is-invalid' : undefined}>
              {!error &&
                (updating
                  ? '正在统计…'
                  : scope &&
                    (reversed
                      ? '结束年月不能早于开始年月'
                      : excludeWatched && !total
                        ? '范围内没有未看作品'
                        : `范围内 ${total} 条作品`))}
            </output>
            <div className="panel-actions">
              <button type="button" autoFocus onClick={() => dialog.current?.close()}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={!total || updating || !!error}
                onClick={() => {
                  if (matches.length) {
                    select(matches[0])
                    show('duplicate')
                  } else create()
                }}
              >
                <ActionLabel>开始播放</ActionLabel>
              </button>
            </div>
          </footer>
        </>
      )}
    </dialog>
  )
}
