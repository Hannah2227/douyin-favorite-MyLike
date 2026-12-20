import { createContext, useContext, type ReactNode } from 'react'
import { brandText, platformMeta, type PlatformId, type PlatformMeta } from '../../shared/platform'

export interface BrandValue {
  platform: PlatformId
  meta: PlatformMeta
  /** 把抖音版文案转换成当前平台文案（抖音→快手、MyLike→快手收藏夹） */
  t: (text: string) => string
  /** 当前平台是否为快手 */
  isKuaishou: boolean
}

const BrandContext = createContext<BrandValue>({
  platform: 'douyin',
  meta: platformMeta.douyin,
  t: (text) => brandText(text, 'douyin'),
  isKuaishou: false
})

export function BrandProvider({ platform, children }: { platform: PlatformId; children: ReactNode }) {
  const value: BrandValue = {
    platform,
    meta: platformMeta[platform],
    t: (text) => brandText(text, platform),
    isKuaishou: platform === 'kuaishou'
  }
  return <BrandContext.Provider value={value}>{children}</BrandContext.Provider>
}

export function useBrand(): BrandValue {
  return useContext(BrandContext)
}
