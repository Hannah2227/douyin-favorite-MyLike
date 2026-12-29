import { AppError } from '../errors'

import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import type { MobileLibrarySource } from '../../shared/contracts'
import { likedOrderJoin, likedOrderSort } from './liked-order'

const coverDomains = [
  'douyinpic.com',
  'douyincdn.com',
  'douyinstatic.com',
  'byteimg.com',
  'ibytedtos.com',
  'bytecdn.cn',
  'pstatp.com'
]

type MobileExportRow = {
  id: string
  title: string
  author: string
  publishedAt: number
  mediaType: 'video' | 'gallery'
  isLive: number
  coverUrl: string | null
}

function cover(value: string | null): string | undefined {
  if (!value || value.length > 16_384) return
  try {
    const url = new URL(value)
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      coverDomains.some((domain) => url.hostname === domain || url.hostname.endsWith('.' + domain))
    )
      return value
  } catch {
    // A stale or malformed cover is optional metadata.
  }
}

function encodeWork(row: MobileExportRow) {
  if (
    typeof row.id !== 'string' ||
    !/^\d{1,30}$/.test(row.id) ||
    typeof row.title !== 'string' ||
    typeof row.author !== 'string' ||
    !['video', 'gallery'].includes(row.mediaType)
  )
    throw new AppError('EXPORT_INVALID', '本地作品元数据有误，未导出。')
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    publishedAt:
      Number.isSafeInteger(row.publishedAt) && row.publishedAt > 0 && row.publishedAt < 253402300800
        ? new Date(row.publishedAt * 1000).toISOString()
        : null,
    kind: row.mediaType === 'video' ? 'video' : row.isLive ? 'live-gallery' : 'gallery',
    coverUrl: cover(row.coverUrl)
  }
}

// Keep only sort keys and IDs in SQLite's sorter. Fetch wide fields, including
// signed cover URLs, after ordering. CROSS JOIN keeps the ordered scan outermost.
export function writeMobileLibrary(
  db: DatabaseSync,
  accountId: string,
  source: MobileLibrarySource,
  write: (text: string) => void
) {
  const favorites = source === 'favorites'
  const account = db.prepare('SELECT name FROM accounts WHERE id=?').get(accountId)
  if (!account) throw new AppError('ACCOUNT_CHANGED', '账号已变化，请重新导出。')
  let count = 0,
    bytes = 0,
    buffer = ''
  const flush = () => {
    if (!buffer) return
    bytes += Buffer.byteLength(buffer)
    write(buffer)
    buffer = ''
  }
  const append = (part: string) => {
    buffer += part
    if (buffer.length >= 65536) flush()
  }
  const header = JSON.stringify({
    format: 'mylike.library',
    version: favorites ? 3 : 2,
    exportedAt: new Date().toISOString(),
    source: { kind: favorites ? 'douyin.favorites' : 'douyin.likes', label: account.name },
    order: favorites ? 'desktop-favorites' : 'desktop-liked'
  })
  append(header.slice(0, -1) + ',"items":[')
  const ordered = favorites
    ? 'FROM saved_items a JOIN works w ON w.id=a.workId WHERE a.accountId=? ORDER BY w.publishedAt DESC,w.id DESC'
    : `FROM account_items a JOIN works w ON w.id=a.workId ${likedOrderJoin} WHERE a.accountId=? ${likedOrderSort}`
  const rows = db
    .prepare(
      `SELECT w.id,w.title,w.author,w.publishedAt,w.mediaType,w.isLive,w.coverUrl
      FROM (SELECT w.id ${ordered} LIMIT -1 OFFSET 0) ids CROSS JOIN works w ON w.id=ids.id`
    )
    .iterate(accountId)
  for (const row of rows) {
    append((count ? ',' : '') + JSON.stringify(encodeWork(row as unknown as MobileExportRow)))
    count++
  }
  if (!count) throw new AppError('EXPORT_EMPTY', `当前账号没有可导出的${favorites ? '收藏' : '喜欢'}作品。`)
  append(']')
  if (favorites) {
    append(',"folders":[')
    const folders = db.prepare('SELECT id,title FROM saved_folders WHERE accountId=? ORDER BY title,id')
    const members = db.prepare(
      'SELECT workId FROM saved_members WHERE accountId=? AND folderId=? ORDER BY workId'
    )
    let firstFolder = true
    for (const folder of folders.iterate(accountId)) {
      const id = createHash('sha256').update(accountId).update('\0').update(String(folder.id)).digest('hex')
      append(
        (firstFolder ? '' : ',') + JSON.stringify({ id, title: folder.title }).slice(0, -1) + ',"workIds":['
      )
      firstFolder = false
      let first = true
      for (const { workId } of members.iterate(accountId, folder.id!)) {
        append((first ? '' : ',') + JSON.stringify(workId))
        first = false
      }
      append(']}')
    }
    append(']')
  }
  append('}\n')
  flush()
  return { count, bytes }
}
