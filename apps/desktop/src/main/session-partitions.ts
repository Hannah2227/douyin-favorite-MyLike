import { lstat, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { idSchema } from '../shared/library-schema'

const pending = '.mylike-purge-'

// Windows can expand an 8.3 alias in TEMP or the profile path. Only allow
// that difference above Partitions, never a redirected ancestor or child.
async function matchesProfile(root: string, path: string): Promise<boolean> {
  const actual = await realpath(path)
  if (relative(path, actual) === '') return true
  if (process.platform !== 'win32') return false
  const canonical = await realpath(root)
  if (relative(join(canonical, relative(root, path)), actual) !== '') return false
  for (let parent = resolve(root); parent !== dirname(parent); parent = dirname(parent)) {
    const info = await lstat(parent)
    if (!info.isDirectory() || info.isSymbolicLink()) return false
  }
  return true
}

// Only operate on direct, ordinary directories in the selected profile.
async function directory(root: string, path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || !(await matchesProfile(root, path)))
      throw new Error('Unexpected session directory')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function partitionPath(root: string, id: string): string {
  return join(root, 'Partitions', 'mylike-' + idSchema.parse(id))
}

export async function hasAccountPartition(root: string, id: string): Promise<boolean> {
  return (await directory(root, join(root, 'Partitions'))) && directory(root, partitionPath(root, id))
}

// Electron can keep a persistent Session open until process exit. Record intent
// before the account transaction so a crash after commit cannot lose the cleanup.
export async function schedulePartitionRemoval(root: string, id: string): Promise<void> {
  if (!(await hasAccountPartition(root, id))) return
  const marker = join(root, 'Partitions', pending + id)
  try {
    await writeFile(marker, '', { flag: 'wx', flush: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(marker)).isFile()) throw error
  }
}

export async function finishPartitionRemovals(
  root: string,
  accounts: () => Promise<readonly { id: string }[]>
): Promise<boolean> {
  const folder = join(root, 'Partitions')
  try {
    if (!(await directory(root, folder))) return true
    const ids = (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.startsWith(pending))
      .map((entry) => entry.name.slice(pending.length))
      .filter((id) => idSchema.safeParse(id).success)
    if (!ids.length) return true
    const retained = new Set((await accounts()).map(({ id }) => id.toLowerCase()))
    let complete = true
    for (const id of ids) {
      try {
        // A failed database/backup purge leaves a live account. Cancel its marker.
        if (!retained.has(id.toLowerCase()) && (await hasAccountPartition(root, id)))
          await rm(partitionPath(root, id), { recursive: true })
        await unlink(join(folder, pending + id))
      } catch {
        // Keep the marker for the next launch, including after a partial removal.
        complete = false
      }
    }
    return complete
  } catch {
    return false
  }
}
