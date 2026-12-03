import { useLayoutEffect, useRef, useState } from 'react'
import type { PreparedPhoto } from './gallery-warmup'

type PhotoState = 'loading' | 'ready' | 'error'

export function GalleryPhoto({
  url,
  prepared,
  label,
  visible,
  live,
  report,
  toggle,
  fullscreen
}: {
  url: string
  prepared?: PreparedPhoto
  label: string
  visible: boolean
  live: boolean
  report?: (state: PhotoState) => void
  toggle: () => void
  fullscreen: () => void
}) {
  const [state, setState] = useState<PhotoState>('loading')
  const [retryForeground, setRetryForeground] = useState(false)
  const adopted = retryForeground ? undefined : prepared
  const host = useRef<HTMLSpanElement>(null)
  const reportRef = useRef(report)
  reportRef.current = report
  const className = `gallery-photo${visible ? ' gallery-image' : ''}${live ? ' live-poster' : ''}${visible ? ' is-visible' : ''}`
  const alt = visible || report ? label : ''
  const priority = report ? 'high' : visible ? 'auto' : 'low'
  useLayoutEffect(() => {
    if (!adopted) return
    host.current!.append(adopted.element)
    let mounted = true
    void adopted.decoded.then((ready) => {
      if (!mounted) return
      if (ready) setState('ready')
      else setRetryForeground(true)
    })
    return () => {
      mounted = false
      adopted.element.remove()
    }
  }, [adopted])
  useLayoutEffect(() => {
    if (!adopted) return
    const { element } = adopted
    element.className = className
    element.alt = alt
    element.setAttribute('aria-hidden', String(!visible))
    element.fetchPriority = priority
  }, [adopted, className, alt, visible, priority])
  useLayoutEffect(() => reportRef.current?.(state), [state, !!report])
  if (adopted) {
    return <span ref={host} style={{ display: 'contents' }} onClick={toggle} onDoubleClick={fullscreen} />
  }
  return (
    <img
      className={className}
      src={url}
      alt={alt}
      aria-hidden={!visible}
      fetchPriority={priority}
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
