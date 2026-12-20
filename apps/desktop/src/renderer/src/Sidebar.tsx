import { useState, type Dispatch, type SetStateAction } from 'react'

import {
  Activity,
  LibraryBig,
  LayoutDashboard,
  Heart,
  Star,
  Plus,
  Settings2,
  Sun,
  Moon,
  Palette,
  CircleHelp,
  Pencil,
  Trash2
} from 'lucide-react'
import type { Account, Snapshot } from '../../shared/contracts'
import { platformIds, platformMeta, type PlatformId } from '../../shared/platform'
import { call, type Tab, type Perform } from './api'
import { Select } from './Select'
import { accountLabel } from '../../shared/account-label'
import { AccountManagementDialog } from './AccountManagementDialog'
import { BrandMark, GitHubMark } from './BrandMark'
import { themeOptions } from '../../shared/preferences'
import { useBrand } from './brand'

const themeIcons = { light: Sun, classic: Palette, dark: Moon }

type Props = {
  snapshot: Snapshot | null
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  back: () => Promise<void>
  busy: boolean
  account: Account | undefined
  setAdding: Dispatch<SetStateAction<boolean>>
  perform: Perform
  switching: boolean
  onSwitchPlatform: (platform: PlatformId) => void
}
export function Sidebar({
  snapshot,
  tab,
  setTab,
  back,
  busy,
  account,
  setAdding,
  perform,
  switching,
  onSwitchPlatform
}: Props) {
  const [manage, setManage] = useState<'rename' | 'remove' | null>(null)
  const { meta, t, isKuaishou, platform } = useBrand()
  const themeIndex = themeOptions.findIndex(({ value }) => value === snapshot?.theme)
  const nextTheme = themeOptions[(themeIndex + 1) % themeOptions.length]!
  const ThemeIcon = themeIcons[nextTheme.value]
  const taskRunning =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    !!snapshot?.favoritesActivity ||
    snapshot?.unlike?.status === 'running'
  return (
    <aside className="sidebar">
      <div className="brand">
        <BrandMark />
        <span className={isKuaishou ? 'brand-name-long' : undefined}>{meta.appName}</span>
      </div>
      <div className="platform-switch" role="group" aria-label="切换平台">
        {platformIds.map((id) => (
          <button
            key={id}
            type="button"
            className={platform === id ? 'active' : ''}
            aria-pressed={platform === id}
            disabled={switching}
            title={`切换到${platformMeta[id].collectionName}`}
            onClick={() => {
              if (platform !== id) onSwitchPlatform(id)
            }}
          >
            <span className={`platform-dot ${id}`} aria-hidden="true" />
            {platformMeta[id].name}
          </button>
        ))}
      </div>
      <nav>
        {(
          [
            { id: 'dashboard', icon: LayoutDashboard, text: '仪表盘' },
            { id: 'local', icon: LibraryBig, text: '本地库' },
            { id: 'library', icon: Heart, text: '喜欢' },
            { id: 'favorites', icon: Star, text: '收藏' },
            { id: 'tasks', icon: Activity, text: '任务' },
            { id: 'settings', icon: Settings2, text: '设置' }
          ] as const
        )
          .filter((item) => !(isKuaishou && item.id === 'local'))
          .map((item) => (
            <button
              key={item.id}
              className={tab === item.id ? 'nav-item active' : 'nav-item'}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => {
                void back().then(() => setTab(item.id))
              }}
            >
              <item.icon size={18} />
              {item.text}
              {item.id === 'tasks' && taskRunning && (
                <span className="activity-dot" title="任务进行中" aria-hidden="true" />
              )}
            </button>
          ))}
      </nav>
      <div className="sidebar-account-area">
        <button
          className="sidebar-utility sidebar-theme"
          aria-label="切换主题"
          disabled={!snapshot}
          onClick={() =>
            void perform('切换主题', () => call(window.mylike.invoke('theme', { theme: nextTheme.value })))
          }
        >
          <ThemeIcon size={17} />
          {nextTheme.label}
        </button>
        <button
          className={`sidebar-utility${tab === 'faq' ? ' active' : ''}`}
          onClick={() => void back().then(() => setTab('faq'))}
        >
          <CircleHelp size={17} />
          常见问题
        </button>
        <button
          className="sidebar-utility"
          onClick={() => void perform('打开项目地址', () => call(window.mylike.invoke('openProject', {})))}
        >
          <GitHubMark />
          项目地址
        </button>
        <div className="account-section">
          <div className="section-label">
            {t('抖音账号')}
            <span className="account-actions">
              {account && (
                <>
                  <button
                    aria-label="修改账号名称"
                    title="修改账号名称"
                    disabled={busy}
                    onClick={() => setManage('rename')}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    aria-label="删除账号及本地数据"
                    title="删除当前账号"
                    disabled={busy}
                    onClick={() => setManage('remove')}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              )}
              <button aria-label="添加账号" title="添加账号" onClick={() => setAdding(true)} disabled={busy}>
                <Plus size={16} />
              </button>
            </span>
          </div>
          {account ? (
            <>
              <div className="account-avatar">{account.name.slice(0, 1)}</div>
              <Select
                label="当前账号"
                disabled={busy}
                value={account.id}
                options={
                  snapshot?.accounts.map((a) => ({
                    value: a.id,
                    label: accountLabel(a)
                  })) ?? []
                }
                onChange={(nextId) => {
                  void perform('切换账号', async () => {
                    await back()
                    return call(window.mylike.invoke('switchAccount', { accountId: nextId }))
                  })
                }}
              />
            </>
          ) : (
            <button className="account-empty" onClick={() => setAdding(true)}>
              <Plus size={17} />
              添加第一个账号
            </button>
          )}
        </div>
      </div>
      {manage && account && (
        <AccountManagementDialog
          key={account.id + manage}
          account={account}
          mode={manage}
          busy={busy}
          perform={perform}
          close={() => setManage(null)}
          beforeRemove={back}
        />
      )}
    </aside>
  )
}
