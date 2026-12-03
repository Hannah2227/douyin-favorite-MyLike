import { useLayoutEffect, useRef, useState } from 'react'

type PhotoState = 'loading' | 'ready' | 'error'

export function GalleryPhoto({
  url,
  label,
  visible,
  live,
  report,
  toggle,
  fullscreen
}: {
  url: string
  label: string
  visible: boolean
  live: boolean
  report?: (state: PhotoState) => void
  toggle: () => void
  fullscreen: () => void
}) {
  const [state, setState] = useState<PhotoState>('loading')
  const reportRef = useRef(report)
  reportRef.current = report
  useLayoutEffect(() => reportRef.current?.(state), [state, !!report])
  return (
    <img
      className={`gallery-photo${visible ? ' gallery-image' : ''}${live ? ' live-poster' : ''}${visible ? ' is-visible' : ''}`}
      src={url}
      alt={visible || report ? label : ''}
      aria-hidden={!visible}
      fetchPriority={report ? 'high' : visible ? 'auto' : 'low'}
      onClick={toggle}
      onDoubleClick={fullscreen}
      onLoad={async ({ currentTarget }) => {
        try {
          await currentTarget.decode()
          if (currentTarget.isConnected) setState('ready')
        } catch {
          if (currentTarget.isConnected) setState('error')
        }
      }}
      onError={() => setState('error')}
    />
  )
}
