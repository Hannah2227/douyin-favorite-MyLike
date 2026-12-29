import { useRef, type HTMLAttributes } from 'react'

// Native draggable regions swallow wheel events on Windows.
export function useSmallDrag(active: boolean): HTMLAttributes<HTMLDivElement> {
  const start = useRef<{ id: number; x: number; y: number } | undefined>(undefined)
  const moved = useRef(false)
  const frame = useRef(0)
  function end() {
    if (!start.current) return
    start.current = undefined
    cancelAnimationFrame(frame.current)
    frame.current = 0
    void window.mylike.smallWindow('dragEnd')
  }
  return active
    ? {
        onDragStart: (e) => e.preventDefault(),
        onPointerDown(e) {
          moved.current = false
          if (
            e.button !== 0 ||
            !e.isPrimary ||
            !(e.target instanceof Element) ||
            e.target.closest('button,input,.stage-message,.gallery-status')
          )
            return
          e.target.setPointerCapture(e.pointerId)
          start.current = { id: e.pointerId, x: e.screenX, y: e.screenY }
          void window.mylike.smallWindow('dragStart')
        },
        onPointerMove(e) {
          const p = start.current
          if (!p || p.id !== e.pointerId || frame.current) return
          if (!moved.current && Math.hypot(e.screenX - p.x, e.screenY - p.y) < 4) return
          moved.current = true
          frame.current = requestAnimationFrame(() => {
            frame.current = 0
            void window.mylike.smallWindow('dragMove')
          })
        },
        onPointerUp: end,
        onPointerCancel: end,
        onLostPointerCapture: end,
        onClickCapture(e) {
          if (moved.current && e.detail) {
            e.stopPropagation()
            moved.current = false
          }
        }
      }
    : {}
}
