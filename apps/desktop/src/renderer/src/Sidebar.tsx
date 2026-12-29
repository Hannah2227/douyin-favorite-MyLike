import { useState, type Dispatch, type SetStateAction } from 'react'

import { Plus, Eclipse, Sun, Moon, CircleHelp } from 'lucide-react'
import type { Account, Snapshot } from '../../shared/contracts'
import { call, type Tab, type Perform } from './api'
import { Select } from './Select'
import { accountLabel } from '../../shared/account-label'
import { AccountManagementDialog } from './AccountManagementDialog'
import { BrandMark, GitHubMark } from './BrandMark'

import { themeOptions } from '../../shared/preferences'

const navigation = [
  {
    id: 'dashboard',
    text: '仪表盘',
    path: 'M2 3Q2 2 3 2H10V13H2ZM14 2H21Q22 2 22 3V9H14ZM2 16H10V22H3Q2 22 2 21ZM14 12H22V21Q22 22 21 22H14Z'
  },
  { id: 'local', text: '本地库', path: 'M2 3H7V21H2ZM9 3H13V21H9ZM14 4L18.5 3L23 20L18.5 21Z' },
  {
    id: 'library',
    text: '喜欢',
    path: 'M12 22C10 20 1 14 1 8A6 6 0 0 1 12 5A6 6 0 0 1 23 8C23 14 14 20 12 22Z'
  },
  {
    id: 'favorites',
    text: '收藏',
    path: 'M12 1L15.4 8L23 9L17.5 14.5L19 22L12 18.4L5 22L6.5 14.5L1 9L8.6 8Z'
  },
  { id: 'tasks', text: '任务', path: 'M1 11H5L8 2H10L14 17L16 11H23V14H18L15 22H13L9 8L7 14H1Z' },
  {
    id: 'settings',
    text: '设置',
    path: 'M2 5H5A4 4 0 0 1 12.5 5H22V8H12.5A4 4 0 0 1 5 8H2ZM2 16H11.5A4 4 0 0 1 19 16H22V19H19A4 4 0 0 1 11.5 19H2Z'
  }
] as const

const themeIcons = { light: Sun, classic: Eclipse, dark: Moon }

type Props = {
  snapshot: Snapshot | null
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  back: () => Promise<void>
  busy: boolean
  account: Account | undefined
  setAdding: Dispatch<SetStateAction<boolean>>
  perform: Perform
}
export function Sidebar({ snapshot, tab, setTab, back, busy, account, setAdding, perform }: Props) {
  const [manage, setManage] = useState<'rename' | 'remove' | null>(null)
  const current = themeOptions.findIndex(({ value }) => value === (snapshot?.theme ?? 'dark'))
  const { value: nextTheme, label } = themeOptions[(current + 1) % themeOptions.length]!
  const ThemeIcon = themeIcons[nextTheme]
  const taskRunning =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    !!snapshot?.favoritesActivity ||
    snapshot?.unlike?.status === 'running'
  return (
    <aside className="sidebar">
      <div className="brand" aria-label="MyLike">
        <BrandMark size={68} />
      </div>
      <nav aria-label="主导航">
        {navigation.map((item) => (
          <button
            key={item.id}
            aria-label={item.text}
            className={tab === item.id ? 'nav-item active' : 'nav-item'}
            aria-current={tab === item.id ? 'page' : undefined}
            onClick={() => {
              void back().then(() => setTab(item.id))
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d={item.path} />
            </svg>
            <span className="nav-label">{item.text}</span>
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
            void perform('切换主题', () => call(window.mylike.invoke('theme', { theme: nextTheme })))
          }
        >
          <ThemeIcon size={17} />
          <span className="rail-hint">{label}</span>
        </button>
        <button
          aria-label="常见问题"
          className={`sidebar-utility${tab === 'faq' ? ' active' : ''}`}
          onClick={() => void back().then(() => setTab('faq'))}
        >
          <CircleHelp size={17} />
          <span className="rail-hint">常见问题</span>
        </button>
        <button
          aria-label="项目地址"
          className="sidebar-utility"
          onClick={() => void perform('打开项目地址', () => call(window.mylike.invoke('openProject', {})))}
        >
          <GitHubMark />
          <span className="rail-hint">项目地址</span>
        </button>
        <div className="account-section">
          {account ? (
            <>
              <Select
                label="当前账号"
                avatar={Array.from(account.name)[0] || '我'}
                avatarUrl={account.avatarUrl}
                triggerLabel={
                  <>
                    <strong>{account.name}</strong>
                    <small>{account.nickname || '未核验'}</small>
                  </>
                }
                connected={!!account.lastVerifiedAt}
                disabled={busy}
                value={account.id}
                options={[
                  ...(snapshot?.accounts.map((a) => ({ value: a.id, label: accountLabel(a) })) ?? []),
                  { value: 'action:add', label: '添加账号' },
                  { value: 'action:rename', label: '修改账号名称' },
                  { value: 'action:remove', label: '删除账号及本地数据' }
                ]}
                onChange={(nextId) => {
                  if (nextId === 'action:add') return setAdding(true)
                  if (nextId === 'action:rename') return setManage('rename')
                  if (nextId === 'action:remove') return setManage('remove')
                  void perform('切换账号', async () => {
                    await back()
                    return call(window.mylike.invoke('switchAccount', { accountId: nextId }))
                  })
                }}
              />
            </>
          ) : (
            <button className="account-empty" aria-label="添加第一个账号" onClick={() => setAdding(true)}>
              <Plus size={17} />
              <span className="rail-hint">添加第一个账号</span>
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
