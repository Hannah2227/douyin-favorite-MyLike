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
`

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
  constructor(private readonly db: DatabaseSync) {}

  folders({ workId }: Inputs['localFolders']) {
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
        included: !!row.included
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
    const row = this.db.prepare('SELECT 1 FROM local_items WHERE workId=?').get(workId)
    return { inLibrary: !!row }
  }

  changeFolder(input: Inputs['localFolderChange']): null {
    const { action } = input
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
    const ids = [...new Set(workIds)]
    const selected = JSON.stringify(ids)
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
    if (input.editFolders && ids.length === 1)
      this.db
        .prepare(
          'DELETE FROM local_members WHERE workId=? AND folderId NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))'
        )
        .run(ids[0]!, folders)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO local_members(folderId,workId)
      SELECT f.value,w.value FROM json_each(?) f CROSS JOIN json_each(?) w`
      )
      .run(folders, selected)
    return { count: ids.length }
  }

  transfer({ mode, fromFolderId, toFolderId, workIds }: Inputs['localTransfer']) {
    const ids = new Set(workIds)
    const selected = JSON.stringify([...ids])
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
    if (Number(sourceMembers?.count) !== ids.size)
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
    return { count: ids.size, added: Number(added.changes) }
  }

  remove({ workIds, folderId }: Inputs['localRemove']) {
    const selected = JSON.stringify(workIds)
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
