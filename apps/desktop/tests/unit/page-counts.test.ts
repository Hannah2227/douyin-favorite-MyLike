import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PageCounts } from '../../src/main/page-counts'

it('writes only raw lengths in response order, splitting sources and tasks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mylike-page-counts-'))
  try {
    const monitor = new PageCounts(dir)
    for (const n of [18, 16, 0, 0, 9]) await monitor.record('private-task', 'likes', n)
    await monitor.record('private-task', 'comments', 23)
    await monitor.record('private-task', 'likes', -1)
    await monitor.record('private-task', 'favorites', 20)
    await monitor.record('private-task', 'folders', 3)
    await monitor.record('private-task', 'folderItems', 10)
    await monitor.record('next-task', 'likes', 2)
    const files = await readdir(dir)
    expect(files).toHaveLength(5)
    expect(files.join('')).not.toContain('task')
    const contents = await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')))
    expect(contents.sort()).toEqual(['18\n16\n0\n0\n9\n', '20\n', '3\n', '10\n', '2\n'].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
