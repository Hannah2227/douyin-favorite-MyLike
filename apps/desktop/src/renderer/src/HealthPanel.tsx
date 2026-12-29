import { useEffect, useState } from 'react'
import { LogIn, ShieldCheck, RefreshCw } from 'lucide-react'
import type { Snapshot } from '../../shared/contracts'
import { healthLabels, healthStatus } from '../../shared/health'
import { rateLimitMessage, taskRecovery } from '../../shared/task-recovery'
import { accountLabel } from '../../shared/account-label'
export function HealthPanel({
  snapshot,
  accountId,
  login,
  probe
}: {
  snapshot: Snapshot | null
  accountId: string | null
  login: () => void
  probe: () => void
}) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(t)
  }, [])
  const account = snapshot?.accounts.find((a) => a.id === accountId),
    health = snapshot?.health
  const entries = health?.accountId === accountId ? health.entries : []
  const status = health?.checking ? 'uncertain' : healthStatus(entries, now)
  const bad = entries.filter((e) => e.status !== 'normal')
  const describe = (ops: string[]) => {
    const group = entries.filter((e) => ops.includes(e.operation))
    return group.some((e) => e.status === 'abnormal')
      ? '异常'
      : (ops[0] === 'likes' ? ['likes'] : ['favorites', 'folders']).some(
            (op) => !group.some((e) => e.operation === op)
          ) ||
          group.some((e) => e.status !== 'normal' || (e.operation !== 'folderItems' && now - e.at >= 600000))
        ? '不明确'
        : '正常'
  }
  const attention = snapshot?.authentication
  const limited =
    bad.some((e) => e.code === 'RATE_LIMITED') ||
    snapshot?.recovery?.some((r) => r.accountId === accountId && r.code === 'RATE_LIMITED' && r.retryAt > now)
  const reasons = attention
    ? [
        attention.code === 'RATE_LIMITED'
          ? rateLimitMessage
          : attention.kind === 'verification'
            ? '请在抖音窗口完成验证。'
            : '请在抖音窗口完成登录。'
      ]
    : bad.length
      ? [...new Set(bad.map((e) => taskRecovery(e.code)?.message ?? '暂时无法完成核验，请稍后再试。'))].slice(
          0,
          3
        )
      : [status === 'normal' ? '本次核验通过，采集进度未变。' : '尚未取得完整结果，请点击核验状态。']
  const remaining = Math.max(
    0,
    Math.ceil((Math.max(0, ...(snapshot?.recovery ?? []).map((r) => r.retryAt)) - now) / 1000)
  )
  const uncertain = snapshot?.activeAccountId === accountId ? snapshot.unlikeUnknown : 0
  return (
    <section className="connection-strip" aria-label="账号状态">
      <span className={'connection-avatar health-' + status}>
        <ShieldCheck size={21} />
      </span>
      <div className="connection-copy">
        <strong>
          {account ? accountLabel(account) : '尚未添加账号'}{' '}
          <span className={'health-label health-' + status} role="status">
            {healthLabels[status]}
          </span>
        </strong>
        {account && (
          <p>
            {health?.checking
              ? '正在核验登录、喜欢与收藏，请稍候…'
              : '喜欢：' +
                describe(['likes']) +
                ' · 收藏：' +
                describe(['favorites', 'folders', 'folderItems'])}
          </p>
        )}
        {(account ? reasons : ['在左侧添加账号后即可开始。']).map((reason, i) => (
          <p key={i}>{reason}</p>
        ))}
        {!!remaining && !limited && <p>部分操作暂不可用，请约 {remaining} 秒后再核验。</p>}
        {!!uncertain && (
          <p>
            有 {uncertain} 条取消操作结果待确认，请在下方任务记录中检查结果。核验正常不会重复发送取消操作。
          </p>
        )}
      </div>
      <div className="connection-tools">
        <div className="connection-actions">
          {account &&
            (attention ||
              !account.lastVerifiedAt ||
              bad.some((entry) => ['login', 'verify'].includes(taskRecovery(entry.code)?.action ?? ''))) && (
              <button disabled={health?.checking} onClick={login}>
                <LogIn size={15} />
                {attention?.kind === 'verification' ? '去验证' : '去登录'}
              </button>
            )}
          <button
            className="primary"
            disabled={!accountId || health?.checking || attention?.kind === 'verification'}
            onClick={probe}
          >
            <RefreshCw size={15} />
            {health?.checking ? '核验中…' : '核验状态'}
          </button>
        </div>
        {health?.checkedAt && <small>最近核验：{new Date(health.checkedAt).toLocaleString('zh-CN')}</small>}
      </div>
    </section>
  )
}
