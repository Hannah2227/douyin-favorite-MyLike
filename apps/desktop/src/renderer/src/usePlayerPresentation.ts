import { useEffect, useRef, useState } from 'react'
import type { Playback } from './usePlayback'

/** The fullscreen node outlives individual tracks; only opacity/transform animate. */
export function usePlayerPresentation(playback: Playback) {
  const frame = useRef<HTMLDivElement>(null)
  const latest = useRef(playback)
  latest.current = playback
  const [leaving, setLeaving] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [small, setSmall] = useState({ active: false, pinned: false })
  useEffect(() => window.mylike.onSmallChanged(setSmall), [])
  useEffect(() => {
    if (small.active && !playback.view) void window.mylike.smallWindow('leave')
  }, [small.active, !!playback.view])
  const extendControls = useRef<(() => void) | null>(null)
  // Keep the idle timer on the shell so a new track cannot wake the controls.
  useEffect(() => {
    const shell = frame.current
    if (!small.active || !shell) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let x: number | undefined, y: number | undefined
    const hide = () => {
      clearTimeout(timer)
      if (!shell.hasAttribute('data-controls')) return
      shell.removeAttribute('data-controls')
      void window.mylike.smallWindow('hideControls')
    }
    const restartTimer = () => {
      if (!shell.hasAttribute('data-controls')) return
      clearTimeout(timer)
      timer = setTimeout(hide, 2000)
    }
    extendControls.current = restartTimer
    const wake = (event: PointerEvent) => {
      if (event.type === 'pointermove' && event.screenX === x && event.screenY === y) return
      x = event.screenX
      y = event.screenY
      // Only the bottom edge reveals the controls. Clicks can prolong an open bar.
      if (event.clientY < window.innerHeight - 72) {
        if (event.target instanceof Element && event.target.closest('.gallery-arrow')) restartTimer()
        return
      }
      if (!shell.hasAttribute('data-controls')) {
        if (event.type !== 'pointermove' || event.buttons) return
        shell.setAttribute('data-controls', '')
        void window.mylike.smallWindow('showControls')
      }
      restartTimer()
    }
    shell.addEventListener('pointermove', wake)
    shell.addEventListener('pointerdown', wake)
    shell.addEventListener('pointerup', wake)
    shell.addEventListener('pointerleave', hide)
    return () => {
      extendControls.current = null
      shell.removeEventListener('pointermove', wake)
      shell.removeEventListener('pointerdown', wake)
      shell.removeEventListener('pointerup', wake)
      shell.removeEventListener('pointerleave', hide)
      hide()
    }
  }, [small.active])
  const changeSmall = async () => {
    if (document.fullscreenElement) await document.exitFullscreen()
    await window.mylike.smallWindow(small.active ? 'leave' : 'enter')
  }
  const [clean, setClean] = useState(false)
  const pending = useRef<Promise<void> | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    setClean(false)
  }, [playback.view?.queue.queueId])
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === frame.current)
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])
  useEffect(() => {
    if (!playback.view && document.fullscreenElement === frame.current)
      void document.exitFullscreen().catch(() => {})
  }, [!!playback.view])
  const exit = (): Promise<void> => {
    if (pending.current) return pending.current
    if (!latest.current.view) return Promise.resolve()
    const scope = latest.current.key
    latest.current.suspend()
    const request = (async () => {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {})
      setLeaving(true)
      if (
        document.documentElement.dataset.motion !== 'reduce' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      )
        await new Promise((resolve) => setTimeout(resolve, 180))
      if (latest.current.key === scope) await latest.current.exit()
    })().finally(() => {
      pending.current = null
      setLeaving(false)
      requestAnimationFrame(() => {
        if (!latest.current.view) {
          const target = returnFocus.current?.isConnected
            ? returnFocus.current
            : document.querySelector<HTMLElement>('[aria-label="搜索内容"]')
          target?.focus({ preventScroll: true })
        }
      })
    })
    pending.current = request
    return request
  }
  return {
    small,
    changeSmall,
    onManualSlide: () => extendControls.current?.(),
    frame,
    leaving,
    fullscreen,
    clean,
    setClean,
    exit,
    rememberFocus: () => {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
  }
}
