import { useEffect, useRef, useState } from 'react'
import type { LibraryOverview } from '../../shared/contracts'
import { call } from './api'

/** Aggregates belong to an account, independently of the library's current filters. */
export function useOverview(
  accountId: string | null,
  revision: number,
  visible: boolean,
  collecting: boolean
) {
  const [result, setResult] = useState<{ accountId: string; data?: LibraryOverview; error?: string } | null>(
    null
  )
  const [retry, setRetry] = useState(0)
  const [day, setDay] = useState(() => new Date().toDateString())
  useEffect(() => {
    if (!accountId || !visible) return
    let timer: ReturnType<typeof setTimeout>
    function checkDay() {
      clearTimeout(timer)
      const now = new Date()
      setDay(now.toDateString())
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
      timer = setTimeout(checkDay, tomorrow.getTime() - now.getTime())
    }
    checkDay()
    window.addEventListener('focus', checkDay)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', checkDay)
    }
  }, [accountId, visible])
  const latest = useRef(revision)
  useEffect(() => {
    latest.current = revision
  }, [revision])
  // Keep the sampling clock independent of page commits. Always refresh
  // immediately on entry, manual retry, midnight and collection stop.
  const immediateRevision = collecting ? null : revision
  useEffect(() => {
    if (!accountId || !visible) return
    let current = true
    let loading = false
    let requested: number | undefined
    const refresh = async () => {
      if (loading || requested === latest.current) return
      requested = latest.current
      loading = true
      try {
        const data = await call(window.mylike.invoke('libraryOverview', { accountId }))
        if (current) setResult({ accountId, data })
      } catch (error) {
        if (current)
          setResult({ accountId, error: error instanceof Error ? error.message : '统计暂时不可用。' })
      } finally {
        loading = false
      }
    }
    void refresh()
    const timer = collecting ? setInterval(refresh, 5000) : undefined
    return () => {
      current = false
      clearInterval(timer)
    }
  }, [accountId, immediateRevision, collecting, visible, retry, day])
  const scoped = result?.accountId === accountId ? result : null
  return {
    data: scoped?.data ?? null,
    error: scoped?.error ?? '',
    retry: () => setRetry((value) => value + 1)
  }
}
