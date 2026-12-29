import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { call } from './api'

const zoomStep = 5
function stepZoom(value: number, direction: number) {
  const round = direction > 0 ? Math.floor : Math.ceil
  return (round(value / zoomStep) + direction) * zoomStep
}
export function useWindowZoom(zoom: number, small: boolean, fail: (message: string) => void) {
  const current = useRef(100)
  useEffect(() => {
    current.current = Math.round(zoom * 100)
  }, [zoom])
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const commit = async () => {
      if (!timer) return
      clearTimeout(timer)
      timer = undefined
      try {
        await call(window.mylike.invoke('appPreferences', { preferences: { zoom: current.current / 100 } }))
      } catch (e) {
        fail(e instanceof Error ? e.message : '缩放失败')
      }
    }
    const update = (percent: number) => {
      if (small) return
      const next = Math.max(70, Math.min(150, percent))
      if (current.current === next) return
      current.current = next
      clearTimeout(timer)
      timer = setTimeout(commit, 120)
    }
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !e.deltaY) return
      e.preventDefault()
      e.stopPropagation()
      update(stepZoom(current.current, -Math.sign(e.deltaY)))
    }
    const key = (e: KeyboardEvent) => {
      if (
        !e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        !['Digit0', 'Numpad0', 'Equal', 'Minus', 'NumpadAdd', 'NumpadSubtract'].includes(e.code)
      )
        return
      e.preventDefault()
      update(
        e.key === '0' ? 100 : stepZoom(current.current, ['Equal', 'NumpadAdd'].includes(e.code) ? 1 : -1)
      )
    }
    window.addEventListener('wheel', wheel, { capture: true, passive: false })
    window.addEventListener('keydown', key, true)
    const remove = window.mylike.onBeforeQuit(commit)
    return () => {
      remove()
      window.removeEventListener('wheel', wheel, true)
      window.removeEventListener('keydown', key, true)
      void commit()
    }
  }, [small, fail])
}

export function ZoomSlider({ zoom, save }: { zoom: number; save: (zoom: number) => void }) {
  const [value, set] = useState(Math.round(zoom * 100))
  useEffect(() => set(Math.round(zoom * 100)), [zoom])
  const dragging = useRef(false)
  const commit = (percent: number) => {
    if (percent !== Math.round(zoom * 100)) save(percent / 100)
  }
  return (
    <label className="zoom-slider">
      <input
        aria-label="界面缩放"
        type="range"
        min="70"
        max="150"
        step={zoomStep}
        value={value}
        aria-valuetext={value + '%'}
        onPointerDown={(e) => {
          dragging.current = true
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onLostPointerCapture={() => {
          dragging.current = false
          commit(value)
        }}
        onChange={(e) => {
          const v = Number(e.target.value)
          set(v)
          if (!dragging.current) commit(v)
        }}
      />
      <output>{value}%</output>
    </label>
  )
}
