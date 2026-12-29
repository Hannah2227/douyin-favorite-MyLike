import { useRef, useEffect, type RefObject } from 'react'

export function usePlayerWheel(stage: RefObject<HTMLElement | null>, onWheel: (delta: number) => void) {
  const wheelAction = useRef<(delta: number) => void>(() => {})
  wheelAction.current = onWheel
  useEffect(() => {
    let delta = 0,
      at = 0
    const node = stage.current
    const wheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
        !(event.target instanceof Element) ||
        !event.target.closest('.stage') ||
        !!event.target.closest('.media-caption')
      )
        return
      event.preventDefault()
      if (Date.now() - at > 250 || Math.sign(delta) !== Math.sign(event.deltaY)) delta = 0
      at = Date.now()
      delta += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1)
      if (Math.abs(delta) >= 80) {
        wheelAction.current(delta)
        delta = 0
      }
    }
    node?.addEventListener('wheel', wheel, { passive: false })
    return () => node?.removeEventListener('wheel', wheel)
  }, [stage])
}
