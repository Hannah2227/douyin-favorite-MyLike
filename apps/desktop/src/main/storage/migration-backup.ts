import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

type Migration =
  | 'before-playback-sources'
  | 'before-v6'
  | 'before-v7'
  | 'before-shared-local-library'
  | 'before-local-folder-cleanup'

// Only this generation of automatic snapshots is managed here. Keep user and legacy files.
export function migrationBackup(db: DatabaseSync, file: string, reason: Migration) {
  const folder = join(dirname(file), 'backups')
  mkdirSync(folder, { recursive: true })
  const managed =
    /^before-(?:v6|v7|playback-sources|shared-local-library|local-folder-cleanup)-\d+-[\da-f-]{36}\.auto\.sqlite$/
  const previous = readdirSync(folder, { withFileTypes: true }).filter(
    (f) => f.isFile() && managed.test(f.name)
  )
  const target = join(folder, `${reason}-${Date.now()}-${randomUUID()}.auto.sqlite`)
  const temporary = target + '.tmp'
  try {
    db.prepare('VACUUM INTO ?').run(temporary)
    const check = new DatabaseSync(temporary, { readOnly: true })
    try {
      if (check.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('Invalid migration backup')
    } finally {
      check.close()
    }
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      /* May not have been created. */
    }
    throw error
  }
  for (const entry of previous) {
    try {
      unlinkSync(join(folder, entry.name))
    } catch {
      console.warn('[MyLike] Previous upgrade backup retained.')
    }
  }
}
