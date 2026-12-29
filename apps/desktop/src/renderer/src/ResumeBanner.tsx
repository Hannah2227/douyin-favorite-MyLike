import { useState } from 'react'
import { ChevronUp, ChevronDown, ListVideo, Play, Shuffle, X } from 'lucide-react'
import type { ResumePoint } from '../../shared/contracts'
import { ConfirmDialog } from './ConfirmDialog'
import { CoverArtwork } from './CoverArtwork'

export function progressText(point: ResumePoint) {
  return (
    '第 ' +
    (point.index + 1) +
    ' / ' +
    point.total +
    ' 条 · ' +
    (point.mediaType === 'gallery' ? '第 ' + (point.slide + 1) + ' 张' : Math.floor(point.seconds) + ' 秒')
  )
}

export function ResumeBanner({
  points,
  busy,
  covers,
  play,
  dismiss
}: {
  points: ResumePoint[]
  busy: boolean
  covers: boolean
  play: (p: ResumePoint) => void
  dismiss: (p: ResumePoint) => void
}) {
  const [selection, select] = useState<{ latest: number; id: string }>()
  const [removing, remove] = useState<ResumePoint>()
  const [folded, fold] = useState(() => localStorage.getItem('mylike.resume.folded') === '1')
  const first = points[0]
  if (!first) return null
  const latest = first.updatedAt
  const index =
    selection?.latest === latest
      ? Math.max(
          0,
          points.findIndex((p) => p.queueId === selection.id)
        )
      : 0
  const point = points[index] ?? first
  const direct = points.find((p) => p.mode === 'sequence')
  const shuffle = points.find((p) => p.mode === 'shuffle')
  const random = point.mode === 'shuffle'
  const choose = (target?: ResumePoint) => {
    if (target) select({ latest, id: target.queueId })
  }
  const title = point.title || '未命名作品'
  return (
    <>
      <section
        data-mode={point.mode}
        className={'resume-banner' + (folded ? ' folded' : '')}
        aria-label="上次看到"
      >
        {!folded && covers && point.coverUrl && <CoverArtwork key={point.queueId} url={point.coverUrl} />}
        {!folded && (
          <button
            className="resume-emblem"
            disabled={busy}
            aria-label="播放当前队列"
            onClick={() => play(point)}
          >
            <svg viewBox="0 0 80 80" aria-hidden="true">
              <circle
                cx="40"
                cy="40"
                r="37"
                pathLength="100"
                strokeDasharray={((point.index + 1) / point.total) * 100 + ' 100'}
              />
            </svg>
            <Play size={28} fill="currentColor" />
          </button>
        )}
        <div className="resume-copy" aria-live="polite">
          <div className="resume-line">
            <span className="resume-caption">上次看到</span>
            <div className="resume-switch">
              <div className="resume-modes" role="group" aria-label="播放模式">
                <button
                  aria-pressed={random}
                  disabled={!shuffle}
                  onClick={() => choose(random ? point : shuffle)}
                >
                  <Shuffle size={17} />
                  随机
                </button>
                <button aria-pressed={!random} disabled={!direct} onClick={() => choose(direct)}>
                  <ListVideo size={17} />
                  点播
                </button>
              </div>
              {random && (
                <div className="resume-picker" role="group" aria-label="随机队列">
                  {[1, 2, 3].map((slot) => {
                    const queue = points.find((p) => p.slot === slot)
                    return (
                      <button
                        key={slot}
                        aria-label={'随机队列 ' + slot}
                        title={queue?.title || '空队列'}
                        disabled={!queue}
                        aria-pressed={point.slot === slot}
                        onClick={() => choose(queue)}
                      >
                        {slot}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            {folded && <span className="folded-title">{title}</span>}
          </div>
          {!folded && (
            <>
              <h2 title={title}>{title}</h2>
              <small>
                {progressText(point)}
                {point.author ? ' · @' + point.author : ''}
              </small>
            </>
          )}
          <button disabled={busy} onClick={() => play(point)}>
            <Play size={15} fill="currentColor" />
            继续回看
          </button>
        </div>
        <button
          className="resume-close resume-fold"
          aria-label={folded ? '展开续播卡片' : '折叠续播卡片'}
          aria-expanded={!folded}
          onClick={() => {
            fold(!folded)
            localStorage.setItem('mylike.resume.folded', folded ? '0' : '1')
          }}
        >
          {folded ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
        <button
          className="resume-close"
          disabled={busy}
          aria-label="不再提示上次播放"
          title="移除当前队列"
          onClick={() => remove(point)}
        >
          <X size={15} />
        </button>
      </section>
      {removing && (
        <ConfirmDialog
          title="移除当前队列？"
          busy={busy}
          confirmLabel="移除队列"
          cancel={() => remove(undefined)}
          confirm={() => {
            remove(undefined)
            dismiss(removing)
          }}
        >
          <p>
            {removing.mode === 'shuffle' ? '随机 ' + removing.slot : '点播'} · {removing.title}
          </p>
          <p>此队列的顺序和进度将不再保留。其他队列和作品不受影响。</p>
        </ConfirmDialog>
      )}
    </>
  )
}
