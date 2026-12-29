// Seed actual v2.0.9 SQLite files, reopen twice, compare with a v2.0.9 control.
import { old, current, out, dbFor, tmp } from './v209-runtime.mjs'
import { session, items, folders, reply, modes, library } from './v209-runner.mjs'
import { writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
const rows = []
const accountId = 'a'
const fallback = (e) =>
  e.operation === 'favorites'
    ? items([99])
    : e.operation === 'folders'
      ? folders([80, 81])
      : items([Number(e.folder) + 100])
function fixture(op, cut) {
  return (e) => {
    if (e.operation !== op || e.folder === '81') return fallback(e)
    if (e.cursor === '0') return reply(op, [10], '900')
    if (e.cursor === '900') {
      if (cut) return cut(e)
      return reply(op, [11], '800')
    }
    return reply(op, [12])
  }
}
const key = (t) => [t.id, t.stage, t.folderId, t.phase, t.cursor, t.pages, t.added]
function reopen(v, file) {
  const db = dbFor(v, file, false)
  assert.deepEqual(
    db
      .call('accounts')
      .map((a) => a.id)
      .sort(),
    ['a', 'b']
  )
  assert.equal(db.call('favoriteStatus', { accountId: 'b', workId: '10' }).collected, true)
  return db
}
function checkDb(file) {
  const d = new DatabaseSync(file, { readOnly: true })
  assert.equal(d.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(d.prepare('PRAGMA foreign_key_check').all().length, 0)
  d.close()
}
for (const [op, variants] of Object.entries(modes))
  for (const mode of variants) {
    for (const fault of [
      'pause',
      'stop',
      'interrupted',
      'TIMEOUT',
      'RATE_LIMITED',
      'VERIFICATION_REQUIRED',
      'AUTH_REQUIRED',
      'null',
      'empty-limit',
      'mixed',
      'emptyEnd'
    ]) {
      const file = join(tmp, rows.length + '.db')
      const db = dbFor(old, file)
      db.call('createAccount', { id: 'b', name: 'b' })
      db.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'b', avatarUrl: null })
      db.call('favoriteConfirm', {
        accountId: 'b',
        remoteId: 'remote-b',
        work: old.parseLikedPage(items([10])).items[0]
      })
      const user = ['pause', 'stop', 'interrupted'].includes(fault)
      let release, notify
      const blocked = new Promise((r) => {
        release = r
      })
      const reached = new Promise((r) => {
        notify = r
      })
      const handler = fixture(op, async (e) => {
        if (user) {
          notify()
          await blocked
          return reply(op, [555])
        }
        if (fault === 'null') return reply(op, null, '800')
        if (fault === 'mixed') return reply(op, [11, {}], '800')
        if (fault === 'emptyEnd') return reply(op, [])
        return { error: fault }
      })
      const prior = session(old, db, op, mode, (e) =>
        fault === 'empty-limit' && e.operation === op && e.cursor !== '0' && e.folder !== '81'
          ? reply(op, [], String(Number(e.cursor) - 1))
          : handler(e)
      )
      const pending = prior.run()
      if (user) {
        await Promise.race([
          reached,
          pending.then(() => {
            throw Error('did not reach pending read')
          })
        ])
        const control = prior.service.control(
          accountId,
          prior.task().id,
          fault === 'stop' ? 'stop' : 'pause',
          mode
        )
        release()
        await control
      }
      const initial = await pending
      assert(!initial.ids.includes('555'))
      const task = prior.task()
      if (fault === 'interrupted') {
        db.call(op === 'likes' ? 'updateCollection' : 'favoritesUpdate', {
          accountId,
          taskId: task.id,
          mode,
          status: 'running',
          reason: null
        })
      }
      db.call('close')
      const row = { op, mode, fault, initial: initial.status }
      for (const [label, v] of [
        ['old', old],
        ['current', current]
      ]) {
        const target = file + '.' + label
        copyFileSync(file, target)
        const db = reopen(v, target)
        const s = session(v, db, op, mode, fixture(op))
        const loaded = s.task()
        assert.deepEqual(key(loaded), key(task))
        assert.deepEqual(library(db, op === 'likes'), { ids: initial.ids, members: initial.members })
        if (fault === 'interrupted') assert.equal(loaded.status, 'paused')
        const result = loaded.status === 'completed' ? s.result() : await s.run()
        assert(!result.ids.includes('555'))
        if (loaded.status === 'paused' || loaded.status === 'stopped')
          assert.equal(s.trace[0].cursor, task.cursor)
        db.call('close')
        const next = reopen(v, target)
        assert.deepEqual(library(next, op === 'likes'), { ids: result.ids, members: result.members })
        next.call('close')
        checkDb(target)
        row[label] = {
          status: result.status,
          code: result.error,
          ids: result.ids,
          members: result.members,
          cursor: result.cursor
        }
      }
      rows.push(row)
    }
    console.log(op, mode, rows.length)
  }
writeFileSync(join(out, 'upgrade.json'), JSON.stringify(rows))
console.log(
  'upgrade differences',
  rows.filter((r) => JSON.stringify(r.old) !== JSON.stringify(r.current))
)
