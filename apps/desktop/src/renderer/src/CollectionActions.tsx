import { ArrowUpToLine, ArrowDownToLine, Square } from 'lucide-react'
import { useState } from 'react'
import type { Snapshot } from '../../shared/contracts'
import { favoriteReadOperation, recoveryUntil } from '../../shared/task-presentation'
import { rateLimitMessage } from '../../shared/task-recovery'
import { useRecoveryClock } from './useRecoveryClock'
import type { Perform } from './api'
export function CollectionActions({
  snapshot,
  accountId,
  source,
  busy,
  perform
}: {
  snapshot: Snapshot | null
  accountId: string | null
  source: 'likes' | 'favorites'
  busy: boolean
  perform: Perform
}) {
  const [rejectedFor, setRejectedFor] = useState<{ accountId: string; at: number } | null>(null)
  const rejected = rejectedFor?.accountId === accountId
  const now = useRecoveryClock(snapshot?.recovery)
  const task = source === 'likes' ? snapshot?.collection : snapshot?.favorites
  const top = source === 'favorites' ? snapshot?.favoritesUpdate : null
  const running = task?.status === 'running' || top?.status === 'running'
  const pending = [task, top].some((t) => t && t.status !== 'completed' && t.status !== 'stopped')
  const recovered = (operation: string, at: number) =>
    ['self', operation].every((op) =>
      snapshot?.health?.entries.some(
        (e) => e.operation === op && e.status === 'normal' && e.at >= at && Date.now() - e.at < 600000
      )
    )
  const paused = [task, top].filter((t) => t?.status === 'paused' && t.errorCode)
  const blocked =
    paused.length > 0 ||
    (rejected && !recovered(source === 'likes' ? 'likes' : 'favorites', rejectedFor?.at ?? 0))
  const retry =
    paused.length === 1
      ? paused[0]?.mode === 'incremental' || paused[0] === top
        ? '「更新顶部」'
        : '「向下采集」'
      : '原采集按钮'
  const limited =
    [task, top].some(
      (t) =>
        t?.status === 'paused' &&
        t.errorCode === 'RATE_LIMITED' &&
        !recovered('stage' in t ? favoriteReadOperation(t) : 'likes', t.updatedAt)
    ) ||
    snapshot?.recovery?.some(
      (r) =>
        r.accountId === accountId &&
        r.code === 'RATE_LIMITED' &&
        r.retryAt > now &&
        (r.operation === 'self' ||
          (source === 'likes'
            ? r.operation === 'likes'
            : ['folders', 'favorites', 'folderItems'].includes(r.operation)))
    )
  const waiting = (operation: string) =>
    accountId ? recoveryUntil(accountId, ['self', operation], snapshot?.recovery) > now : false
  const execute = (action: 'top' | 'down' | 'stop') =>
    void perform(action === 'stop' ? '停止任务' : '启动采集', async () => {
      if (!accountId) return
      setRejectedFor(null)
      const result = await window.mylike.invoke('collectionAction', { accountId, source, action })
      if (!result.ok) setRejectedFor({ accountId, at: Date.now() })
    })
  return (
    <div className="collection-control-group">
      <div
        className="collection-controls"
        role="group"
        aria-label={source === 'likes' ? '喜欢采集操作' : '收藏采集操作'}
      >
        <button
          disabled={
            !accountId ||
            busy ||
            running ||
            waiting(source === 'likes' ? 'likes' : favoriteReadOperation(top))
          }
          onClick={() => execute('top')}
        >
          <ArrowUpToLine size={16} /> 更新顶部
        </button>
        <button
          disabled={
            !accountId ||
            busy ||
            running ||
            waiting(source === 'likes' ? 'likes' : favoriteReadOperation(snapshot?.favorites))
          }
          onClick={() => execute('down')}
        >
          <ArrowDownToLine size={16} /> 向下采集
        </button>
        {(running || pending) && (
          <button className="stop-job" disabled={!accountId} onClick={() => execute('stop')}>
            <Square size={13} />
            停止
          </button>
        )}
      </div>
      {blocked && !running && (
        <small className="collection-blocked" role="status">
          {limited
            ? rateLimitMessage
            : snapshot?.authentication?.kind === 'verification'
              ? '请在抖音窗口完成验证。'
              : paused.length
                ? '采集已暂停，进度已保存。稍后点击' + retry + '继续。'
                : '未能启动采集，请稍后重试。'}
        </small>
      )}
    </div>
  )
}
