import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Store } from '../../src/main/storage/database'
export function historicalBackup(store: Store) {
  const folder = join(dirname(store['file']), 'backups')
  mkdirSync(folder, { recursive: true })
  const fileName = randomUUID() + '.sqlite'
  store['db'].prepare('VACUUM INTO ?').run(join(folder, fileName))
  return { fileName }
}
export function integrity(store: Store) {
  const db = store['db']
  const issues =
    db
      .prepare('PRAGMA quick_check')
      .all()
      .filter((row) => row.quick_check !== 'ok').length + db.prepare('PRAGMA foreign_key_check').all().length
  return { ok: issues === 0, issues }
}
// Simulate confirmed writes entirely inside the test store.
export function removeLikes(store: Store, workIds: string[]) {
  for (let i = 0; i < workIds.length; i += 100) {
    const ids = workIds.slice(i, i + 100)
    const scope = { accountId: 'a', taskId: randomUUID() }
    store.call('unlikeCreate', { accountId: 'a', id: scope.taskId, mode: 'batch', workIds: ids })
    for (const workId of ids) {
      store.call('unlikeReserve', { ...scope, workId })
      store.call('unlikeFinish', { ...scope, workId, status: 'success', errorCode: null, reason: null })
    }
    store.call('unlikeUpdate', { ...scope, status: 'completed', reason: null })
  }
}
