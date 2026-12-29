import type { WindowState } from '../shared/preferences'
type Area = { x: number; y: number; width: number; height: number }

export const NORMAL_MIN = { width: 640, height: 450 } as const
export const SMALL_MIN = { width: 240, height: 180 } as const

type WindowBounds = Pick<import('electron').BrowserWindow, 'getNormalBounds' | 'setBounds'>
const restored = new WeakMap<WindowBounds, { target: Area; actual: Area }>()

// At fractional DPI, creating a window and setting its bounds can round differently.
// Measure setBounds itself before compensating, and never loop on an unrepresentable size.
export function applyWindowBounds(win: WindowBounds, target: Area, small = false) {
  const { x, y, width, height } = target
  const min = small ? SMALL_MIN : NORMAL_MIN
  const current = win.getNormalBounds()
  if (current.x !== x || current.y !== y || current.width !== width || current.height !== height) {
    const bounds = { x, y, width, height }
    win.setBounds(bounds)
    let actual = win.getNormalBounds()
    // A move near another monitor can change the window's DPI during the first resize.
    // Reapply once at the destination. Never compensate a large OS-imposed constraint.
    const rounding = () => Math.abs(width - actual.width) <= 4 && Math.abs(height - actual.height) <= 4
    if (current.x !== x || current.y !== y || !rounding()) {
      win.setBounds(bounds)
      actual = win.getNormalBounds()
    }
    if (rounding()) {
      const adjustedWidth = Math.max(min.width, width + (width - actual.width))
      const adjustedHeight = Math.max(min.height, height + (height - actual.height))
      if (adjustedWidth !== width || adjustedHeight !== height)
        win.setBounds({ x, y, width: adjustedWidth, height: adjustedHeight })
    }
  }
  restored.set(win, { target, actual: win.getNormalBounds() })
}

// Do not persist a rounding error as a user resize on the next launch or mode switch.
export function rememberedBounds(win: WindowBounds): Area {
  const bounds = win.getNormalBounds()
  const last = restored.get(win)
  if (!last) return bounds
  return {
    ...bounds,
    width: bounds.width === last.actual.width ? last.target.width : bounds.width,
    height: bounds.height === last.actual.height ? last.target.height : bounds.height
  }
}

/** Keep a remembered window visible after monitor removal, DPI changes or corrupt settings. */
export function restoreWindowState(
  raw: WindowState | null,
  areas: Area[],
  small = false
): WindowState | null {
  if (!raw || !areas.length || ![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return null
  const area =
    areas.find(
      (a) =>
        raw.x + 80 < a.x + a.width &&
        raw.x + raw.width - 80 > a.x &&
        raw.y + 40 < a.y + a.height &&
        raw.y + 40 >= a.y
    ) ?? areas[0]!
  const min = small ? SMALL_MIN : NORMAL_MIN
  const width = Math.min(Math.max(raw.width, min.width), area.width)
  const height = Math.min(Math.max(raw.height, min.height), area.height)
  return {
    x: Math.round(Math.min(Math.max(raw.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(raw.y, area.y), area.y + area.height - height)),
    width: Math.round(width),
    height: Math.round(height),
    maximized: raw.maximized === true
  }
}
