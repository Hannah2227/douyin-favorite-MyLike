// 持久化偏好：主题、应用设置、播放偏好、播放队列、库版本号
const fs = require('node:fs')
const path = require('node:path')

// 与统一版 shared/preferences.ts 的默认值保持一致，否则设置页会显示错乱
const DEFAULT_SHORTCUTS = {
  playPause: 'Space',
  previous: 'ArrowUp',
  next: 'ArrowDown',
  seekBack: 'ArrowLeft',
  seekForward: 'ArrowRight',
  fullscreen: 'KeyF',
  mute: 'KeyN',
  continuous: 'KeyA',
  unlike: 'KeyZ',
  favorite: 'KeyS',
  rateCycle: 'None',
  original: 'None',
  queue: 'KeyQ',
  clean: 'KeyH'
}

const DEFAULTS = {
  theme: 'dark',
  appPreferences: {
    startupPage: 'library',
    zoom: 1,
    rememberWindow: true,
    motion: 'system',
    libraryMode: 'paged'
  },
  playbackPreferences: {
    shortcutVersion: 2,
    volume: 0.7,
    speed: 1,
    continuous: true,
    autoplay: true,
    wheelNavigation: true,
    pauseOnBlur: false,
    confirmUnlike: true,
    confirmLocalRemoval: true,
    seekStep: 10,
    shortcuts: { ...DEFAULT_SHORTCUTS }
  },
  playback: null,
  libraryRevision: 1
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

class Preferences {
  constructor(dir) {
    this.file = path.join(dir, 'preferences.json')
    this.data = clone(DEFAULTS)
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
        this.data = {
          ...clone(DEFAULTS),
          ...raw,
          appPreferences: { ...DEFAULTS.appPreferences, ...(raw.appPreferences || {}) },
          playbackPreferences: {
            ...DEFAULTS.playbackPreferences,
            ...(raw.playbackPreferences || {}),
            shortcuts: { ...DEFAULT_SHORTCUTS, ...((raw.playbackPreferences || {}).shortcuts || {}) }
          }
        }
      }
    } catch {}
  }

  save() {
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2))
    fs.renameSync(tmp, this.file)
  }

  get theme() {
    return this.data.theme === 'light' || this.data.theme === 'classic' ? this.data.theme : 'dark'
  }
  setTheme(theme) {
    this.data.theme = theme === 'light' || theme === 'classic' ? theme : 'dark'
    this.save()
    return null
  }

  get appPreferences() {
    return this.data.appPreferences
  }
  patchAppPreferences(patch) {
    this.data.appPreferences = { ...this.data.appPreferences, ...patch }
    this.save()
    return this.data.appPreferences
  }

  get playbackPreferences() {
    return this.data.playbackPreferences
  }
  setPlaybackPreferences(value) {
    this.data.playbackPreferences = {
      ...this.data.playbackPreferences,
      ...value,
      shortcuts: { ...DEFAULT_SHORTCUTS, ...((value && value.shortcuts) || {}) }
    }
    this.save()
    return this.data.playbackPreferences
  }

  get playback() {
    return this.data.playback
  }
  setPlayback(value) {
    this.data.playback = value
    this.save()
    return value
  }

  get libraryRevision() {
    return this.data.libraryRevision
  }
  bumpLibrary() {
    this.data.libraryRevision += 1
    this.save()
    return this.data.libraryRevision
  }
}

module.exports = { Preferences, DEFAULT_SHORTCUTS }
