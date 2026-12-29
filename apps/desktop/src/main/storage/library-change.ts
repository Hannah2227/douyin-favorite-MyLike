import type { DatabaseSync } from 'node:sqlite'
import type { Filter, Work } from '../../shared/contracts'
import type { Inputs } from './protocol'
import { libraryFilter, workConditions } from './library-filter'

// A saved filter can be reopened without completing the index on shutdown.
// Freeze the old order only when its source or shared sort/filter keys may change.
export function beforeLibraryWrite(
  db: DatabaseSync,
  freeze: (affected: (filter: Filter) => boolean) => void,
  method: keyof Inputs,
  input: Inputs[keyof Inputs]
) {
  if (method === 'removeAccount') return // purged with its account
  const change = input as {
    accountId: string
    items?: Work[]
    work?: Work
    workId?: string
    taskId?: string
    status?: string
    liked?: boolean
    folderId?: string
    action?: string
    stage?: string
    folder?: { id: string }
  }
  if (
    (method === 'unlikeFinish' && change.status !== 'success') ||
    (method === 'unlikeResolve' && change.liked)
  )
    return
  if (method === 'localFolderChange' && change.action !== 'delete') return
  const items = change.items ?? (change.work ? [change.work] : [])
  freeze((filter) => {
    const source = filter.source ?? 'likes'
    const folder = filter.folderId
    if (method.startsWith('local')) {
      if (source !== 'local') return false
      if (method === 'localRemove' && folder) {
        const remove = input as Inputs['localRemove']
        if (remove.folderIds) return remove.folderIds.includes(folder)
      }
      if (method === 'localTransfer') {
        const transfer = input as Inputs['localTransfer']
        return (
          folder === transfer.toFolderId || (transfer.mode === 'move' && folder === transfer.fromFolderId)
        )
      }
      if (method === 'localAdd') {
        const add = input as Inputs['localAdd']
        return (
          !folder ||
          !!add.editFolders ||
          add.folderIds.includes(folder) ||
          (!!add.newFolder &&
            !!db.prepare('SELECT 1 FROM local_folders WHERE id=? AND title=?').get(folder, add.newFolder))
        )
      }
      return !folder || !change.folderId || folder === change.folderId
    }
    if (filter.accountId === change.accountId && source !== 'local') {
      if (method === 'unlikeFinish' || method === 'unlikeResolve') {
        const task = db
          .prepare('SELECT source FROM unlike_tasks WHERE accountId=? AND id=?')
          .get(change.accountId, change.taskId!)
        if (source !== 'all' && source !== task?.source) return false
        const { from, params } = libraryFilter(filter)
        return !!db.prepare(`SELECT 1 ${from} AND w.id=?`).get(...params, change.workId!)
      }
      const favorites = method === 'favoritesSave' || method === 'favoriteConfirm'
      if (
        favorites &&
        folder &&
        (change.stage === 'folders' || folder === (change.folderId ?? change.folder?.id))
      )
        return true
      if (items.length && !folder && (source === 'all' || source === (favorites ? 'favorites' : 'likes'))) {
        const { clauses, params } = workConditions(filter)
        const incoming = JSON.stringify(
          items.map(({ id, title, author, publishedAt, mediaType }) => ({
            id,
            title,
            author,
            publishedAt,
            mediaType
          }))
        )
        const ranked = method === 'saveCollectionPage' && filter.sort === 'liked'
        const membership = ranked
          ? '1'
          : `NOT EXISTS (SELECT 1 FROM ${favorites ? 'saved_items' : 'account_items'} a WHERE a.accountId=? AND a.workId=w.id)`
        if (
          db
            .prepare(
              `WITH incoming AS (
            SELECT value->>'id' id, value->>'title' title, value->>'author' author,
              value->>'publishedAt' publishedAt, value->>'mediaType' mediaType FROM json_each(?)
          ) SELECT 1 FROM incoming w WHERE ${membership} AND ${clauses.join(' AND ') || '1'} LIMIT 1`
            )
            .get(incoming, ...(ranked ? [] : [change.accountId]), ...params)
        )
          return true
      }
    }
    if (!items.length) return false
    // Works are shared, including by other accounts and the local library.
    const scope = libraryFilter({
      ...filter,
      search: '',
      author: undefined,
      year: null,
      month: null,
      mediaType: 'all',
      sort: 'published'
    })
    const lookup = db.prepare(`SELECT w.publishedAt,w.title,w.author,w.mediaType ${scope.from} AND w.id=?`)
    return items.some((w) => {
      const old = lookup.get(...scope.params, w.id)
      return (
        !!old &&
        ((old.publishedAt !== w.publishedAt &&
          (filter.sort !== 'collected' || !!filter.year || !!filter.month || !!filter.search)) ||
          (!!filter.search && old.title !== w.title) ||
          (!!(filter.author || filter.search) && old.author !== w.author) ||
          (filter.mediaType !== 'all' && old.mediaType !== w.mediaType))
      )
    })
  })
}
