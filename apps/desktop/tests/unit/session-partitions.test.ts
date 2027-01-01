import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { finishPartitionRemovals, schedulePartitionRemoval } from '../../src/main/session-partitions'

const roots: string[] = []
function fixture(profile?: string) {
  const root = profile ?? mkdtempSync(join(tmpdir(), 'mylike-partitions-'))
  if (profile) mkdirSync(root)
  else roots.push(root)
  const folder = join(root, 'Partitions')
  mkdirSync(folder)
  const partition = (id: string) => join(folder, 'mylike-' + id)
  const marker = (id: string) => join(folder, '.mylike-purge-' + id)
  return { root, partition, marker }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('removes only marked profiles after committed deletion and cancels a rolled back deletion', async () => {
  const { root, partition, marker } = fixture()
  const removed = randomUUID(),
    live = randomUUID(),
    unknown = randomUUID()
  for (const id of [removed, live, unknown, 'ui']) {
    mkdirSync(join(partition(id), 'Network'), { recursive: true })
    writeFileSync(join(partition(id), 'Network', 'test'), 'data')
  }
  writeFileSync(marker('ui'), '')
  const accounts = vi.fn(async () => [{ id: live }])
  expect(await finishPartitionRemovals(root, accounts)).toBe(true)
  expect(accounts).not.toHaveBeenCalled()
  for (const id of [removed, live, live]) await schedulePartitionRemoval(root, id)
  expect(await finishPartitionRemovals(root, accounts)).toBe(true)
  expect(existsSync(partition(removed))).toBe(false)
  for (const id of [live, unknown, 'ui'])
    expect(existsSync(join(partition(id), 'Network', 'test'))).toBe(true)
  for (const id of [live, removed]) expect(existsSync(marker(id))).toBe(false)
})

it('rejects a redirected ancestor even when the profile and partition are ordinary directories', async () => {
  const { root: other } = fixture()
  const { root: parent } = fixture()
  const { root, partition, marker } = fixture(join(parent, 'profile'))
  const id = randomUUID()
  mkdirSync(partition(id))
  const link = join(other, 'redirect')
  symlinkSync(parent, link, 'junction')
  try {
    const redirected = join(link, 'profile')
    await expect(schedulePartitionRemoval(redirected, id)).rejects.toThrow('Unexpected session directory')
    expect(existsSync(marker(id))).toBe(false)
    await schedulePartitionRemoval(root, id)
    expect(await finishPartitionRemovals(redirected, async () => [])).toBe(false)
    expect(existsSync(partition(id))).toBe(true)
    expect(existsSync(marker(id))).toBe(true)
  } finally {
    unlinkSync(link)
  }
})

it('defers cleanup when ownership cannot be checked and refuses redirected partitions', async () => {
  const { root, partition, marker } = fixture()
  const id = randomUUID()
  mkdirSync(partition(id))
  await schedulePartitionRemoval(root, id)
  expect(
    await finishPartitionRemovals(root, async () => {
      throw new Error('unavailable')
    })
  ).toBe(false)
  expect(existsSync(partition(id))).toBe(true)
  rmSync(partition(id), { recursive: true })
  mkdirSync(partition('ui'))
  symlinkSync(partition('ui'), partition(id), 'junction')
  expect(await finishPartitionRemovals(root, async () => [])).toBe(false)
  expect(existsSync(partition('ui'))).toBe(true)
  expect(existsSync(marker(id))).toBe(true)
  unlinkSync(partition(id))
  expect(await finishPartitionRemovals(root, async () => [])).toBe(true)
  expect(existsSync(marker(id))).toBe(false)
})
