import { Play } from 'lucide-react'
import type { Work } from '../../shared/contracts'

export function WorkTypeBadge({ mediaType, isLive }: Pick<Work, 'mediaType' | 'isLive'>) {
  const label = isLive ? '实况' : mediaType === 'gallery' ? '图集' : '视频'
  return (
    <span className="type-badge" role="img" aria-label={label} title={label}>
      {isLive ? (
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor">
          <circle cx="12" cy="12" r="8" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="2.8" fill="currentColor" stroke="none" />
        </svg>
      ) : mediaType === 'gallery' ? (
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none">
          <path d="M21 8v10a3 3 0 0 1-3 3H8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <rect x="3" y="3" width="14" height="14" rx="3" fill="currentColor" />
        </svg>
      ) : (
        <Play aria-hidden="true" size={13} fill="currentColor" />
      )}
    </span>
  )
}
