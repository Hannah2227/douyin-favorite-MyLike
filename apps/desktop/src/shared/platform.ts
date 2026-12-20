/** 双平台共享定义：抖音 / 快手 */
export const platformIds = ['douyin', 'kuaishou'] as const
export type PlatformId = (typeof platformIds)[number]

export interface PlatformMeta {
  id: PlatformId
  /** 平台简称：抖音 / 快手 */
  name: string
  /** 侧栏品牌名：MyLike / 快手收藏夹 */
  appName: string
  /** 完整称呼：抖音收藏夹 / 快手收藏夹 */
  collectionName: string
  /** 窗口标题 */
  windowTitle: string
}

export const platformMeta: Record<PlatformId, PlatformMeta> = {
  douyin: {
    id: 'douyin',
    name: '抖音',
    appName: 'MyLike',
    collectionName: '抖音收藏夹',
    windowTitle: 'MyLike'
  },
  kuaishou: {
    id: 'kuaishou',
    name: '快手',
    appName: '快手收藏夹',
    collectionName: '快手收藏夹',
    windowTitle: '快手收藏夹 · MyLike'
  }
}

export function isPlatformId(value: unknown): value is PlatformId {
  return value === 'douyin' || value === 'kuaishou'
}

/**
 * 把原本面向抖音版编写的界面文案转换成当前平台文案。
 * 抖音模式下原样返回；快手模式下沿用旧版独立工程的替换规则：抖音→快手、MyLike→快手收藏夹。
 */
export function brandText(text: string, platform: PlatformId): string {
  if (platform === 'douyin') return text
  return text.split('抖音').join('快手').split('MyLike').join('快手收藏夹')
}
