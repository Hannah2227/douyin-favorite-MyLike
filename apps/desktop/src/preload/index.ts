import { contextBridge, ipcRenderer } from 'electron'
import { SMALL_CHANGED, CHANNEL, COVER_CHANGED, CHANGED, BEFORE_QUIT, QUIT_READY } from '../shared/channels'
import type { DesktopAPI } from '../shared/contracts'

const closingCallbacks = new Set<() => Promise<void>>()
ipcRenderer.on(BEFORE_QUIT, async (_event, nonce: string) => {
  await Promise.allSettled([...closingCallbacks].map((callback) => Promise.resolve().then(callback)))
  ipcRenderer.send(QUIT_READY, nonce)
})

const api: DesktopAPI = {
  smallWindow: (action) => ipcRenderer.invoke(CHANNEL, 'smallWindow', action),
  onSmallChanged(callback) {
    const listener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof callback>[0]) =>
      callback(value)
    ipcRenderer.on(SMALL_CHANGED, listener)
    return () => ipcRenderer.removeListener(SMALL_CHANGED, listener)
  },
  invoke: (command, input) => ipcRenderer.invoke(CHANNEL, command, input),
  onCoverChanged(callback) {
    const listener = (_event: Electron.IpcRendererEvent, cover: Parameters<typeof callback>[0]) =>
      callback(cover)
    ipcRenderer.on(COVER_CHANGED, listener)
    return () => ipcRenderer.removeListener(COVER_CHANGED, listener)
  },
  onChanged(callback) {
    const listener = () => callback()
    ipcRenderer.on(CHANGED, listener)
    return () => ipcRenderer.removeListener(CHANGED, listener)
  },
  onBeforeQuit(callback) {
    closingCallbacks.add(callback)
    return () => {
      closingCallbacks.delete(callback)
    }
  }
}
contextBridge.exposeInMainWorld('mylike', api)
