// 快手平台宿主：把快手存储、偏好、播放队列、采集引擎与命令路由接入统一主进程。
// 数据仍读写 %APPDATA%\KuaishouFav（与抖音数据完全隔离），
// 只有 Chromium 登录分区随统一应用迁到 MyLikeElectron\Partitions\ksfav。
import type { BrowserWindow } from 'electron'
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PlatformId } from '../../shared/platform'
import type { Theme } from '../../shared/preferences'
import { Store } from './store'
import { KuaishouEngine } from './engine'
import { Preferences } from './api/prefs'
import { Player } from './api/queue'
import { createRouter } from './api/router'

const PARTITION = 'ksfav'
const ACCOUNT_ID = 'ks-local'

export interface KuaishouOptions {
  /** 快手数据根目录（默认 %APPDATA%\KuaishouFav），items/preferences/backups 都在这里 */
  dataRoot: string
  /** 统一应用的 userData（%APPDATA%\MyLikeElectron），登录分区迁到这里 */
  userDataDir: string
  getWindow: () => BrowserWindow | null
  notify: () => void
  onThemeChange?: (theme: Theme) => void
}

export type PlatformResult =
  { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }

/** 首次启动统一应用时，把旧快手数据的登录态分区复制过来（只复制一次，原目录保留） */
function migratePartition(dataRoot: string, userDataDir: string): void {
  const source = join(dataRoot, 'Partitions', PARTITION)
  const target = join(userDataDir, 'Partitions', PARTITION)
  if (existsSync(target) || !existsSync(source)) return
  try {
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target, { recursive: true })
  } catch (error) {
    console.error(
      '[MyLike] 快手登录态迁移失败，下次启动会重试：',
      error instanceof Error ? error.message : error
    )
  }
}

export class KuaishouPlatform {
  // 快手模块沿用原 JS 实现，这里按 any 持有，避免把内部状态机强行公开成类型
  private readonly store: any
  private readonly prefs: any
  private readonly player: any
  private readonly engine: any
  private readonly router: any
  private closed = false

  constructor(private readonly options: KuaishouOptions) {
    migratePartition(options.dataRoot, options.userDataDir)
    this.store = new Store(join(options.dataRoot, 'data')) as any
    const meta = this.store.meta as Record<string, any>
    // 旧数据修补：从主页地址里补 userId/createdAt，账号区才不会显示未登录
    if (meta.profileUrl) {
      const uid = (String(meta.profileUrl).match(/profile\/([\w-]+)/) || [])[1] || ''
      if (uid && !meta.userId) meta.userId = uid
      if (!meta.createdAt) meta.createdAt = Date.now()
      this.store.saveMeta()
    }
    this.prefs = new Preferences(options.dataRoot) as any
    this.player = new Player(this.store, this.prefs) as any
    let routerRef: any = null
    this.engine = new KuaishouEngine({
      userDataPartition: `persist:${PARTITION}`,
      onEvent: (evt: any) => {
        if (!routerRef) return
        // 原始引擎事件要先翻译成渲染层认识的 RuntimeEvent 形状
        routerRef.recordEvent(evt)
        if (evt.type === 'login-required')
          routerRef.state.authentication = {
            accountId: ACCOUNT_ID,
            kind: 'login',
            status: 'waiting',
            message: '请在弹出的快手窗口完成登录'
          }
        if (evt.type === 'login-ok') routerRef.state.authentication = null
        options.notify()
      }
    }) as any
    routerRef = createRouter({
      store: this.store,
      prefs: this.prefs,
      player: this.player,
      engine: this.engine,
      getWindow: options.getWindow,
      notify: options.notify,
      dataDir: options.dataRoot
    }) as any
    this.router = routerRef
  }

  get theme(): Theme {
    return this.prefs.theme as Theme
  }

  get zoom(): number {
    const zoom = this.prefs.appPreferences?.zoom
    return typeof zoom === 'number' && zoom > 0 ? zoom : 1
  }

  snapshot(): Record<string, unknown> {
    return { ...this.router.snapshot(), platform: 'kuaishou' as PlatformId }
  }

  async invoke(command: string, input: unknown): Promise<PlatformResult> {
    if (this.closed) return { ok: false, error: { code: 'CLOSING', message: '应用正在退出。' } }
    const result = (await this.router.invoke(command, input ?? {})) as PlatformResult
    if (result?.ok && command === 'theme') this.options.onThemeChange?.(this.theme)
    return result
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      await this.engine.destroy()
    } catch {
      // 退出阶段忽略采集窗口销毁失败
    }
  }
}
