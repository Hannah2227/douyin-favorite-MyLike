import type { DatabaseSync } from 'node:sqlite'
import { MAX_LIBRARY_YEAR, MIN_LIBRARY_YEAR, type Filter } from '../../shared/contracts'
import { AppError } from '../errors'
import { likedOrderJoin, likedOrderSort } from './liked-order'

export const publicationYear = "CAST(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
export const publicationMonth = "CAST(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
const publicationDay = "CAST(strftime('%d',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
export const publicationYearMonth = "CAST(strftime('%Y%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)"
export function monthBounds(from: number, to: number) {
  return [
    new Date(Math.floor(from / 100), (from % 100) - 1, 1).getTime() / 1000,
    new Date(Math.floor(to / 100), to % 100, 1).getTime() / 1000
  ]
}
export const supportedPublicationYear = `${publicationYear} BETWEEN ${MIN_LIBRARY_YEAR} AND ${MAX_LIBRARY_YEAR}`

function publicationSearch(search: string, beforeYear: number | undefined) {
  const match = /^(\d{4}|\*)\/(\d{1,2}|\*)\/(\d{1,2}|\*)$/.exec(search.trim())
  if (!match) return null
  const [year, month, day] = match.slice(1).map((part) => (part === '*' ? null : Number(part))) as [
    number | null,
    number | null,
    number | null
  ]
  if (year !== null && (year < MIN_LIBRARY_YEAR || year > MAX_LIBRARY_YEAR)) return null
  if (month !== null && (month < 1 || month > 12)) return null
  const lastDay = month === null ? 31 : new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate()
  if (day !== null && (day < 1 || day > lastDay)) return null

  if (year !== null && month !== null && day !== null && beforeYear === undefined) {
    return {
      clause: '(w.publishedAt>=? AND w.publishedAt<?)',
      params: [
        new Date(year, month - 1, day).getTime() / 1000,
        new Date(year, month - 1, day + 1).getTime() / 1000
      ]
    }
  }
  const clauses = [supportedPublicationYear]
  const params: number[] = []
  for (const [column, value] of [
    [publicationYear, year],
    [publicationMonth, month],
    [publicationDay, day]
  ] as const) {
    if (value === null) continue
    clauses.push(`${column}=?`)
    params.push(value)
  }
  if (beforeYear !== undefined) {
    clauses.push('w.publishedAt<?')
    params.push(new Date(beforeYear, 0, 1).getTime() / 1000)
  }
  return { clause: `(${clauses.join(' AND ')})`, params }
}

export function workConditions(query: Filter) {
  const clauses: string[] = []
  const params: (string | number)[] = []
  if (query.search) {
    const date = publicationSearch(query.search, query.pastPublicationBeforeYear)
    if (date && (query.publicationOnly || query.pastPublicationBeforeYear !== undefined)) {
      clauses.push(date.clause)
      params.push(...date.params)
    } else {
      // SQLite's built-in lower() folds ASCII only. Most Chinese terms need no copies.
      const text = /[a-z]/i.test(query.search)
        ? 'instr(lower(w.title),lower(?))>0 OR instr(lower(w.author),lower(?))>0'
        : 'instr(w.title,?)>0 OR instr(w.author,?)>0'
      clauses.push(date ? `(${text} OR ${date.clause})` : `(${text})`)
      params.push(query.search, query.search, ...(date?.params ?? []))
    }
  }
  if (query.author) {
    clauses.push('trim(w.author)=?')
    params.push(query.author)
  }
  if (query.mediaType !== 'all') {
    clauses.push('w.mediaType=?')
    params.push(query.mediaType)
  }
  if (query.year === 'unknown') {
    clauses.push(`(${supportedPublicationYear}) IS NOT TRUE`)
  } else if (query.year !== null) {
    clauses.push('w.publishedAt>=? AND w.publishedAt<?')
    params.push(...monthBounds(query.year * 100 + (query.month ?? 1), query.year * 100 + (query.month ?? 12)))
  } else if (query.month) {
    clauses.push(`${publicationMonth}=?`)
    params.push(query.month)
  }
  return { clauses, params }
}

// Share the exact page boundaries between the grid and lazy playback. For dense
// scopes walk the publication index from the closer end, including partial tails.
export function publishedWindow(
  db: DatabaseSync,
  scope: ReturnType<typeof libraryFilter>,
  total: number,
  offset: number,
  limit: number
) {
  const take = Math.min(limit, Math.max(0, total - offset))
  const tail = total - offset - take
  const indexed =
    take > 0 &&
    total >= 1000 &&
    scope.publishedScan !== null &&
    Number(db.prepare('SELECT count(*) AS n FROM works').get()!.n) <= total * 4
  const backwards = indexed && tail < offset
  return {
    take,
    backwards,
    skip: backwards ? tail : offset,
    scan: indexed ? scope.publishedScan! : scope.from,
    sort: backwards ? 'ORDER BY w.publishedAt ASC,w.id ASC' : scope.order
  }
}
export function libraryFilter(query: Filter, frozenSlot?: number) {
  const local = query.source === 'local'
  const recent = local && query.sort === 'watched'
  const { clauses, params } = workConditions(recent ? { ...query, year: null, month: null } : query)
  if (!local) {
    clauses.unshift('a.accountId=?')
    params.unshift(query.accountId)
  }
  if (recent) {
    clauses.push('a.folderId=(SELECT folderId FROM local_watched_folder WHERE singleton=1)')
    if (query.folderId) {
      clauses.push('a.folderId=?')
      params.push(query.folderId)
    }
  } else if (query.folderId) {
    if (query.source !== 'favorites' && query.source !== 'local')
      throw new AppError('INVALID_INPUT', '收藏夹筛选需要收藏来源。')
    clauses.push(
      `a.workId IN (SELECT workId FROM ${local ? 'local_members' : 'saved_members'} WHERE folderId=?${local ? '' : ' AND accountId=?'})`
    )
    params.push(query.folderId)
    if (!local) params.push(query.accountId)
  }
  const table = recent
    ? 'local_members'
    : query.source === 'favorites'
      ? 'saved_items'
      : query.source === 'local'
        ? 'local_items'
        : query.source === 'all'
          ? '(SELECT accountId,workId,max(firstSeen) AS firstSeen FROM (SELECT accountId,workId,firstSeen FROM account_items UNION ALL SELECT accountId,workId,firstSeen FROM saved_items) GROUP BY accountId,workId)'
          : 'account_items'
  const liked = query.sort === 'liked' && (!query.source || query.source === 'likes')
  const snapshot = frozenSlot ? 'JOIN temp.batch_snapshot b ON b.slot=? AND b.workId=w.id' : ''
  if (frozenSlot) params.unshift(frozenSlot)
  const where = `WHERE ${clauses.join(' AND ') || '1=1'}`
  const joins = liked ? likedOrderJoin : ''
  const membership = `${table} a ON a.workId=w.id ${joins} ${snapshot} ${where}`
  const from = recent
    ? `FROM local_members a CROSS JOIN works w ON w.id=a.workId ${snapshot} ${where}`
    : `FROM works w JOIN ${membership}`
  const plain =
    !frozenSlot &&
    !query.search &&
    !query.author &&
    query.mediaType === 'all' &&
    query.year === null &&
    !query.month
  return {
    from,
    countFrom: plain ? `FROM ${table} a ${joins} ${where}` : from,
    publishedScan:
      plain && query.sort === 'published' && !query.folderId && query.source !== 'all'
        ? `FROM works w CROSS JOIN ${membership}`
        : null,
    params,
    liked,
    order: frozenSlot
      ? 'ORDER BY b.position'
      : recent
        ? 'ORDER BY a.watchRank DESC,a.rowid DESC'
        : liked
          ? likedOrderSort
          : query.sort === 'collected'
            ? 'ORDER BY a.firstSeen DESC,w.id DESC'
            : 'ORDER BY w.publishedAt DESC,w.id DESC'
  }
}
