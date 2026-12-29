import type { BatchSelections } from './batch-selections'
import type { DatabaseSync } from 'node:sqlite'
import { AppError } from '../errors'
import type { Inputs } from './protocol'

export const localLibrarySchema = `
CREATE TABLE IF NOT EXISTS local_items (
  workId TEXT PRIMARY KEY NOT NULL REFERENCES works(id), firstSeen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_folders (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS local_members (
  folderId INTEGER NOT NULL REFERENCES local_folders(id) ON DELETE CASCADE,
  workId TEXT NOT NULL REFERENCES local_items(workId) ON DELETE CASCADE,
  PRIMARY KEY(folderId,workId)
);
CREATE INDEX IF NOT EXISTS local_members_by_work ON local_members(workId);
CREATE TABLE IF NOT EXISTS local_watched_folder (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  folderId INTEGER NOT NULL REFERENCES local_folders(id) ON DELETE CASCADE
);
`

export function watchedFolder(db: DatabaseSync): string | null {
  const id = db.prepare('SELECT folderId FROM local_watched_folder WHERE singleton=1').get()?.folderId
  return id == null ? null : String(id)
}

// A pre-existing custom folder named 已看 remains a normal, editable folder.
export function enableWatched(db: DatabaseSync) {
  if (watchedFolder(db)) return
  const exists = db.prepare('SELECT 1 FROM local_folders WHERE title=?')
  let title = '已看'
  for (let n = 1; exists.get(title); n++) title = n === 1 ? '已看（系统）' : `已看（系统 ${n}）`
  const { lastInsertRowid } = db.prepare('INSERT INTO local_folders(title) VALUES(?)').run(title)
  db.prepare('INSERT INTO local_watched_folder VALUES(1,?)').run(lastInsertRowid)
}

export function hasAccountLocalLibrary(db: DatabaseSync): boolean {
  return db
    .prepare('PRAGMA table_info(local_items)')
    .all()
    .some(({ name }) => name === 'accountId')
}

export function shareLocalLibrary(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE local_members RENAME TO previous_local_members;
    ALTER TABLE local_items RENAME TO previous_local_items;
    ALTER TABLE local_folders RENAME TO previous_local_folders;
    ${localLibrarySchema}
    INSERT INTO local_folders(id,title)
      SELECT MIN(id),title FROM previous_local_folders GROUP BY title;
    INSERT INTO local_items(workId,firstSeen)
      SELECT i.workId,MIN(i.firstSeen) FROM previous_local_items i
      WHERE EXISTS(SELECT 1 FROM previous_local_members m WHERE m.accountId=i.accountId AND m.workId=i.workId)
      GROUP BY i.workId;
    INSERT OR IGNORE INTO local_members(folderId,workId)
      SELECT f.id,m.workId FROM previous_local_members m
      JOIN previous_local_folders old ON old.id=m.folderId AND old.accountId=m.accountId
      JOIN local_folders f ON f.title=old.title;
    CREATE TEMP TABLE unfiled_local_works AS
      SELECT workId FROM previous_local_items EXCEPT SELECT workId FROM local_items;
    DROP TABLE previous_local_members;
    DROP TABLE previous_local_items;
    DROP TABLE previous_local_folders;
    DELETE FROM works WHERE id IN (SELECT workId FROM unfiled_local_works)
      AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=works.id)
      AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=works.id)
      AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=works.id);
    DROP TABLE unfiled_local_works;
  `)
}

const withoutFolder = 'NOT EXISTS(SELECT 1 FROM local_members m WHERE m.workId=local_items.workId)'

export class LocalLibraryStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly selections: BatchSelections
  ) {}

  folders({ workId }: Inputs['localFolders']) {
    const watched = watchedFolder(this.db)
    return this.db
      .prepare(
        `SELECT f.id,f.title,
      (SELECT count(*) FROM local_members m WHERE m.folderId=f.id) AS count,
      EXISTS(SELECT 1 FROM local_members m WHERE m.folderId=f.id AND m.workId=?) AS included
      FROM local_folders f ORDER BY f.title,f.id`
      )
      .all(workId ?? '')
      .map((row) => ({
        id: String(row.id),
        title: String(row.title),
        count: Number(row.count),
        included: !!row.included,
        ...(String(row.id) === watched ? { watched: true } : {})
      }))
  }

  hasUnfiled(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM local_items WHERE ${withoutFolder} LIMIT 1`).get()
  }

  clearUnfiled(): void {
    const rows = this.db.prepare(`DELETE FROM local_items WHERE ${withoutFolder} RETURNING workId`).all()
    this.pruneWorks(JSON.stringify(rows.map(({ workId }) => workId)))
  }

  status({ workId }: Inputs['localStatus']) {
    const row = this.db
      .prepare(
        `SELECT 1 FROM local_members m WHERE m.workId=? AND NOT EXISTS (SELECT 1 FROM local_watched_folder w WHERE w.folderId=m.folderId) LIMIT 1`
      )
      .get(workId)
    return { inLibrary: !!row }
  }

  changeFolder(input: Inputs['localFolderChange']): null {
    const { action } = input
    if (input.action !== 'create' && Number(input.folderId) === Number(watchedFolder(this.db) ?? -1))
      throw new AppError('INVALID_INPUT', '已看是系统文件夹，不能改名或删除。')
    if (action === 'delete') {
      this.removeMemberships(input.folderId)
      this.db.prepare('DELETE FROM local_folders WHERE id=?').run(input.folderId)
      return null
    }
    const existing = this.db.prepare('SELECT id FROM local_folders WHERE title=?').get(input.name)
    if (existing && (action === 'create' || String(existing.id) !== input.folderId))
      throw new AppError('INVALID_INPUT', '已有同名文件夹。')
    if (action === 'create') {
      this.db.prepare('INSERT INTO local_folders(title) VALUES(?)').run(input.name)
    } else {
      const result = this.db
        .prepare('UPDATE local_folders SET title=? WHERE id=?')
        .run(input.name, input.folderId)
      if (!result.changes) throw new AppError('INVALID_INPUT', '文件夹已删除，请重新打开管理窗口。')
    }
    return null
  }

  add(input: Inputs['localAdd']) {
    const { accountId, workIds, newFolder } = input
    const { selected, count } = this.selections.local(input)
    const missing = this.db
      .prepare(
        `SELECT 1 FROM json_each(?) j WHERE
      NOT EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=j.value)
      AND NOT EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=j.value)
      AND NOT EXISTS(SELECT 1 FROM local_items l WHERE l.workId=j.value)
      AND NOT EXISTS(SELECT 1 FROM playback_queues q JOIN playback_items p ON p.queueId=q.id
        WHERE q.accountId=? AND p.workId=j.value) LIMIT 1`
      )
      .get(selected, accountId, accountId, accountId)
    if (missing) throw new AppError('WORK_NOT_FOUND', '部分作品已不在当前账号中，请重新选择。')
    const folderIds = new Set(input.folderIds)
    if (newFolder) {
      this.db
        .prepare('INSERT INTO local_folders(title) VALUES(?) ON CONFLICT(title) DO NOTHING')
        .run(newFolder)
      const row = this.db.prepare('SELECT id FROM local_folders WHERE title=?').get(newFolder)!
      folderIds.add(String(row.id))
    }
    if (!folderIds.size) throw new AppError('INVALID_INPUT', '请选择或新建一个本地文件夹。')
    const folders = JSON.stringify([...folderIds])
    const found = this.db
      .prepare('SELECT count(*) AS n FROM local_folders WHERE id IN (SELECT value FROM json_each(?))')
      .get(folders)
    if (Number(found?.n) !== folderIds.size)
      throw new AppError('INVALID_INPUT', '本地文件夹已变化，请重新选择。')
    this.db
      .prepare(
        `INSERT OR IGNORE INTO local_items(workId,firstSeen)
      SELECT value,? FROM json_each(?)`
      )
      .run(Date.now(), selected)
    if (input.editFolders && !input.selection && count === 1)
      this.db
        .prepare(
          'DELETE FROM local_members WHERE workId=? AND folderId NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))'
        )
        .run(workIds[0]!, folders)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO local_members(folderId,workId)
      SELECT f.value,w.value FROM json_each(?) f CROSS JOIN json_each(?) w`
      )
      .run(folders, selected)
    return { count }
  }

  transfer(input: Inputs['localTransfer']) {
    const { mode, fromFolderId, toFolderId } = input
    const { selected, count } = this.selections.local(input, 'local')
    const folders = this.db
      .prepare('SELECT id FROM local_folders WHERE id IN (?,?)')
      .all(fromFolderId, toFolderId)
    if (folders.length !== 2) throw new AppError('INVALID_INPUT', '请选择仍存在的其他文件夹。')

    const sourceMembers = this.db
      .prepare(
        `SELECT count(*) AS count FROM local_members
         WHERE folderId=? AND workId IN (SELECT value FROM json_each(?))`
      )
      .get(fromFolderId, selected)
    if (Number(sourceMembers?.count) !== count)
      throw new AppError('WORK_NOT_FOUND', '部分作品已移出当前文件夹，请重新选择。')

    const added = this.db
      .prepare(
        `INSERT OR IGNORE INTO local_members(folderId,workId)
         SELECT ?,value FROM json_each(?)`
      )
      .run(toFolderId, selected)
    if (mode === 'move')
      this.db
        .prepare('DELETE FROM local_members WHERE folderId=? AND workId IN (SELECT value FROM json_each(?))')
        .run(fromFolderId, selected)
    return { count: count, added: Number(added.changes) }
  }

  remove(input: Inputs['localRemove']) {
    const { folderId } = input
    const { selected } = this.selections.local(input, 'local')
    if (input.folderIds) {
      const ids = [...new Set(input.folderIds)]
      if (!ids.length || input.selection || input.workIds.length !== 1)
        throw new AppError('INVALID_INPUT', '请选择要移出的文件夹。')
      for (const id of ids)
        if (this.removeMemberships(id, selected) !== 1)
          throw new AppError('WORK_NOT_FOUND', '归属已变化，请重新打开本地归类。')
      return {
        removed: 1,
        inLibrary: !!this.db.prepare('SELECT 1 FROM local_items WHERE workId=?').get(input.workIds[0]!)
      }
    }
    if (folderId) return { removed: this.removeMemberships(folderId, selected) }
    const result = this.db
      .prepare('DELETE FROM local_items WHERE workId IN (SELECT value FROM json_each(?))')
      .run(selected)
    this.pruneWorks(selected)
    return { removed: Number(result.changes) }
  }

  private removeMemberships(folderId: string, selected?: string): number {
    const clause = selected ? 'AND workId IN (SELECT value FROM json_each(?))' : ''
    const rows = this.db
      .prepare(`DELETE FROM local_members WHERE folderId=? ${clause} RETURNING workId`)
      .all(folderId, ...(selected ? [selected] : []))
    if (!rows.length) return 0
    const affected = JSON.stringify(rows.map(({ workId }) => workId))
    this.db
      .prepare(
        `DELETE FROM local_items WHERE workId IN (SELECT value FROM json_each(?))
         AND ${withoutFolder}`
      )
      .run(affected)
    this.pruneWorks(affected)
    return rows.length
  }

  private pruneWorks(selected: string): void {
    this.db
      .prepare(
        `DELETE FROM works WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM local_items WHERE workId=works.id)
      AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=works.id)
      AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=works.id)
      AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=works.id)`
      )
      .run(selected)
  }
}
