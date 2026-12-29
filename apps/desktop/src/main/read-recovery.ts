import { MAX_PAGE_REQUESTS } from './collection-policy'
import { AppError } from './errors'

// Shared policy for read-only collection. No remote write uses these retries.
export const retryableRead = (code: string) =>
  [
    'NETWORK_ERROR',
    'TIMEOUT',
    'BROWSER_NOT_READY',
    'PAGE_CHANGED',
    'INVALID_RESPONSE',
    'EMPTY_RESPONSE',
    'EMPTY_PAGE'
  ].includes(code)
export const rebuildReadPage = (code: string, retries: number, visible: boolean) =>
  retries === 1 &&
  !visible &&
  [
    'TIMEOUT',
    'BROWSER_NOT_READY',
    'PAGE_CHANGED',
    'INVALID_RESPONSE',
    'EMPTY_PAGE',
    'EMPTY_RESPONSE'
  ].includes(code)

export const readRetryDelay = (code: string, retry: number, base: number) =>
  base * (['EMPTY_PAGE', 'EMPTY_RESPONSE'].includes(code) ? 5 : 1) * 3 ** retry

/** All probes stay in memory until a page can be committed with its path. */
export class EmptyPageTraversal {
  private cursors: string[]
  private candidate: string | null = null
  private changes = 0
  private sawNull = false
  private extraRead = false
  constructor(anchor: string) {
    this.cursors = [anchor]
  }
  get cursor() {
    return this.cursors.at(-1)!
  }
  get requests() {
    return [...this.cursors]
  }
  resetConfirmation() {
    this.candidate = null
    this.changes = 0
    this.sawNull = false
    this.extraRead = false
  }
  // A terminal candidate can alternate with a nonterminal empty page.
  // Both must share the same retry budget at this cursor.
  pendingEnd() {
    this.candidate = null
    if (++this.changes >= 3) throw new AppError('END_UNCONFIRMED', '平台结束标记反复变化，已保留原断点。')
  }
  check(next: string, source: 'likes' | 'favorites', nullList = false): 'confirm' | 'recheck' | 'advance' {
    if (this.cursors.includes(next)) throw new AppError('EMPTY_PAGE', '空页返回重复或循环游标，断点未推进。')
    // Zero starts the likes feed. Subsequent time cursors must move toward older likes.
    if (source === 'likes' && this.cursor !== '0' && BigInt(next) >= BigInt(this.cursor))
      throw new AppError('CURSOR_STALLED', '喜欢空页游标未向历史方向推进，已保留原断点。')
    if (source === 'likes' && nullList) this.sawNull = true
    if (this.candidate !== next) {
      if (++this.changes >= 3) throw new AppError('CURSOR_STALLED', '空页返回的游标反复变化，已保留原断点。')
      this.candidate = next
      return 'confirm'
    }
    // A transient null used to get a second retry. Keep that opportunity
    // even if the other read was an empty array. Never count it as a new hop.
    if (this.sawNull && this.changes === 1 && !this.extraRead) {
      this.extraRead = true
      return 'recheck'
    }
    if (this.cursors.length >= MAX_PAGE_REQUESTS)
      throw new AppError('EMPTY_PAGE_LIMIT', '连续空页探查达到上限，尚未确认末尾，原断点保留。')
    this.resetConfirmation()
    this.cursors.push(next)
    return 'advance'
  }
}

/** A single successful-looking end marker can be a temporary platform reply.
 * Confirm the same cursor and item set twice before committing it as an end. */
export class EndConfirmation {
  private scope = ''
  private previous = ''
  private attempts = 0
  reset() {
    this.scope = ''
    this.previous = ''
    this.attempts = 0
  }
  check(scope: string, ids: string[], hasMore: boolean): boolean {
    if (hasMore) {
      this.reset()
      return true
    }
    if (this.scope !== scope) {
      this.reset()
      this.scope = scope
    }
    const fingerprint = JSON.stringify([...new Set(ids)].sort())
    if (this.attempts && this.previous === fingerprint) return true
    this.previous = fingerprint
    if (++this.attempts >= 3)
      throw new AppError('END_UNCONFIRMED', '平台结束标记反复变化，未确认列表末尾，已暂停并保留断点。')
    return false
  }
}

/** Advancing cursors can still replay the same page forever. This is distinct
 * from legitimate full scans of already-known, but different, pages. */
export class PageProgress {
  private previous = ''
  private repeats = 0
  check(scope: string, ids: string[], hasMore: boolean) {
    const fingerprint = JSON.stringify([scope, [...new Set(ids)].sort()])
    this.repeats = fingerprint === this.previous ? this.repeats + 1 : 1
    this.previous = fingerprint
    if (hasMore && ids.length && this.repeats >= 3)
      throw new AppError('CURSOR_STALLED', '平台连续返回相同内容，已暂停并保留断点，请稍后继续。')
  }
}
