import { screen, type BrowserWindow } from 'electron'
import { SMALL_CHANGED } from '../shared/channels'
import type { SmallAction } from '../shared/contracts'
import type { WindowState } from '../shared/preferences'
import {
  applyWindowBounds,
  NORMAL_MIN,
  rememberedBounds,
  restoreWindowState,
  SMALL_MIN
} from './window-state'
export class SmallWindow {
  private offset?: { x: number; y: number }
  private normal?: WindowState
  private previousPin = false
  private zoom = 1
  constructor(
    private win: BrowserWindow,
    private saved: WindowState | null,
    private save: (bounds: WindowState) => void
  ) {}
  get active() {
    return !!this.normal
  }
  setZoom(value: number) {
    if (this.active) this.zoom = value
    else this.win.webContents.setZoomFactor(value)
  }
  private overlay = { color: '#181818', symbolColor: '#f2f2f2' }
  setOverlay(colors: typeof this.overlay) {
    this.overlay = colors
    if (!this.active && process.platform === 'win32') this.win.setTitleBarOverlay({ ...colors, height: 30 })
  }
  private controls(visible: boolean) {
    if (process.platform === 'win32')
      this.win.setTitleBarOverlay({
        color: '#00000000',
        symbolColor: visible ? '#ffffff' : '#00000000',
        height: 30
      })
  }
  change(action: SmallAction) {
    const w = this.win
    if (action === 'dragStart' || action === 'dragMove' || action === 'dragEnd') {
      if (this.active && action === 'dragStart') {
        const cursor = screen.getCursorScreenPoint(),
          bounds = w.getBounds()
        this.offset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y }
      } else if (this.active && action === 'dragMove' && this.offset) {
        const cursor = screen.getCursorScreenPoint()
        w.setPosition(cursor.x - this.offset.x, cursor.y - this.offset.y)
      } else this.offset = undefined
      return { active: this.active, pinned: w.isAlwaysOnTop() }
    }
    if (action === 'enter' && !this.normal && !w.isFullScreen()) {
      const bounds = rememberedBounds(w)
      const area = screen.getDisplayMatching(w.getBounds()).workArea
      const target = restoreWindowState(
        this.saved,
        screen.getAllDisplays().map((d) => d.workArea),
        true
      ) ?? { x: area.x + area.width - 344, y: area.y + 24, width: 320, height: 480 }
      this.normal = { ...bounds, maximized: w.isMaximized() }
      this.previousPin = w.isAlwaysOnTop()
      this.zoom = w.webContents.getZoomFactor()
      if (w.isMaximized()) w.unmaximize()
      w.setMaximizable(false)
      w.setMinimumSize(SMALL_MIN.width, SMALL_MIN.height)
      w.webContents.setZoomFactor(1)
      applyWindowBounds(w, target, true)
      w.setAlwaysOnTop(true)
      this.controls(false)
    } else if (action === 'leave' && this.normal) {
      const normal =
        restoreWindowState(
          this.normal,
          screen.getAllDisplays().map((d) => d.workArea)
        ) ?? this.normal
      const current = { ...rememberedBounds(w), maximized: false }
      if (!this.saved || (['width', 'height', 'x', 'y'] as const).some((k) => current[k] !== this.saved![k]))
        this.save(current)
      this.saved = current
      this.offset = undefined
      this.normal = undefined
      this.setOverlay(this.overlay)
      w.setAlwaysOnTop(this.previousPin)
      w.setMinimumSize(NORMAL_MIN.width, NORMAL_MIN.height)
      w.setMaximizable(true)
      applyWindowBounds(w, normal)
      w.webContents.setZoomFactor(this.zoom)
      if (normal.maximized) w.maximize()
    } else if (this.normal && (action === 'pin' || action === 'unpin')) w.setAlwaysOnTop(action === 'pin')
    const state = { active: this.active, pinned: w.isAlwaysOnTop() }
    if (action === 'showControls' || action === 'hideControls') {
      if (this.active) this.controls(action === 'showControls')
      return state
    }
    if (!w.webContents.isDestroyed()) w.webContents.send(SMALL_CHANGED, state)
    return state
  }
}
