import { useEffect, useRef, useState } from 'react'
import type { DataInfo } from '../../shared/contracts'
import { call, type Perform } from './api'
import { formatBytes as size } from './format'

export function DataPanel({
  accountId,
  perform,
  cacheBusy,
  notice
}: {
  accountId: string | null
  perform: Perform
  cacheBusy: boolean
  notice: (message: string) => void
}) {
  const [info, setInfo] = useState<DataInfo | null>(null),
    [error, setError] = useState('')
  const sequence = useRef(0)
  const refresh = async () => {
    const current = ++sequence.current
    try {
      const next = await call(window.mylike.invoke('dataInfo', { accountId }))
      if (current === sequence.current) {
        setInfo(next)
        setError('')
      }
    } catch (e) {
      if (current === sequence.current) setError(e instanceof Error ? e.message : '数据占用读取失败。')
    }
  }
  useEffect(() => {
    setInfo(null)
    void refresh()
    return () => {
      sequence.current++
    }
  }, [accountId])
  return (
    <section className="panel">
      <h2>数据与存储</h2>
      {info && (
        <dl className="diagnostics">
          <dt>数据目录</dt>
          <dd className="data-path">{info.folder}</dd>
          <dt>元数据文件</dt>
          <dd>{size(info.metadataBytes)}</dd>
        </dl>
      )}
      {info?.warning && <p role="status">{info.warning}</p>}
      {error && (
        <p role="alert" className="task-error">
          {error}
        </p>
      )}
      <div className="panel-actions">
        <button
          disabled={!info}
          onClick={() => void perform('更改目录', () => call(window.mylike.invoke('moveDataFolder', {})))}
        >
          更改目录
        </button>
        <button
          disabled={cacheBusy}
          onClick={() =>
            void perform('清理缓存', async () => {
              await call(window.mylike.invoke('clearCache', {}))
              notice('缓存已清理，重新浏览时会按需加载。')
            })
          }
        >
          清理缓存
        </button>
      </div>
      <p className="muted">
        {cacheBusy
          ? '请等待当前任务结束后再清理缓存。'
          : '清理所有账号的网页缓存和应用共享缓存，保留登录信息和本地数据。缓存会按需重新生成，无需定期清理。'}
      </p>
    </section>
  )
}
