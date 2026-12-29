import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, fstatSync, readSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const script = fileURLToPath(import.meta.url)
const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)

function openWorker(file, workerFile) {
  const worker = new Worker(workerFile, { workerData: { file } })
  const pending = new Map()
  let sequence = 0,
    readyResolve,
    readyReject
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  worker.on('message', (message) => {
    if ('ready' in message) {
      message.ready ? readyResolve() : readyReject(Error(message.error))
      return
    }
    const next = pending.get(message.id)
    if (!next) return
    pending.delete(message.id)
    message.ok ? next.resolve(message.data) : next.reject(Error(message.error.message))
  })
  const failed = (error) => {
    readyReject(error)
    for (const next of pending.values()) next.reject(error)
    pending.clear()
  }
  worker.on('error', failed)
  worker.on('exit', (code) => {
    if (pending.size) failed(Error('Worker exited: ' + code))
  })
  const call = (method, input) =>
    new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      worker.postMessage({ id, method, input })
    })
  return { worker, ready, call }
}

async function largeExport(file, workerFile, rows) {
  const fd = openSync(file + '.json', 'wx+')
  try {
    const worker = new Worker(join(dirname(workerFile), 'export-worker.cjs'), {
      workerData: { file, fd, accountId: 'a', source: 'likes' }
    })
    let result
    await new Promise((resolve, reject) => {
      worker.once('message', (msg) => {
        if (msg.error) reject(Error(msg.error.message))
        else result = msg.data
      })
      worker.once('error', reject)
      worker.once('exit', (code) => (code === 0 ? resolve() : reject(Error('Export failed: ' + code))))
    })
    const bytes = fstatSync(fd).size
    assert.deepEqual(result, { count: rows, bytes })
    if (rows >= 100000) assert.ok(bytes > 64 * 1024 * 1024)
    // Count item boundaries in the synthetic ASCII payload without loading the whole JSON.
    const block = Buffer.alloc(65536)
    let count = 0,
      suffix = ''
    for (let offset = 0; offset < bytes;) {
      const n = readSync(fd, block, 0, block.length, offset)
      assert(n > 0)
      const data = suffix + block.toString('utf8', 0, n)
      count += data.match(/\{"id":/g)?.length ?? 0
      suffix = data.slice(-5)
      offset += n
    }
    assert.equal(count, rows)
    assert.ok(suffix.endsWith(']}\n'))
    return { count, bytes }
  } finally {
    closeSync(fd)
  }
}

async function probe(file, workerFile, rows) {
  const { worker, ready, call } = openWorker(file, workerFile)
  let peakRss = process.memoryUsage().rss
  const sample = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss)
  }, 25)
  try {
    await ready
    for (const id of ['a', 'b']) {
      await call('createAccount', { id, name: id })
      await call('bindAccount', { accountId: id, remoteId: 'synthetic-' + id, nickname: id, avatarUrl: null })
    }
    for (let start = 0; start < rows; start += 2000) {
      const items = Array.from({ length: Math.min(2000, rows - start) }, (_, offset) => {
        const i = start + offset
        return {
          id: String(7381234567890000000n + BigInt(i)),
          title: (i % 1000 === 0 ? 'marker ' : '') + 'synthetic ' + i,
          author: 'synthetic author',
          publishedAt: Date.UTC(2020 + (i % 6), 5, 1) / 1000 + i,
          coverUrl: null,
          mediaType: i % 2 ? 'video' : 'gallery',
          isLive: i % 10 === 0
        }
      })
      await call('savePage', {
        accountId: 'a',
        remoteId: 'synthetic-a',
        items,
        cursor: 'checkpoint-' + start,
        hasMore: true
      })
    }
    // Populate overlapping favorites and another account without calling any platform.
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file)
    try {
      // Fixture setup is separate from the production worker under test.
      db.exec('PRAGMA temp_store=MEMORY')
      db.exec(
        "PRAGMA foreign_keys=ON; BEGIN; INSERT INTO saved_items SELECT accountId,workId,firstSeen FROM account_items WHERE CAST(substr(workId,-1) AS INTEGER)%2=0; INSERT INTO account_items SELECT 'b',workId,firstSeen,platformSeen FROM account_items WHERE accountId='a' AND CAST(substr(workId,-3) AS INTEGER)=0; INSERT INTO saved_folders VALUES('a','folder','Synthetic folder',0,'test'); INSERT INTO saved_members SELECT accountId,'folder',workId,'test' FROM saved_items WHERE accountId='a'; COMMIT;"
      )
    } finally {
      db.close()
    }
    const filter = {
      accountId: 'a',
      search: '',
      mediaType: 'all',
      year: null,
      month: null,
      sort: 'published',
      source: 'likes'
    }
    const results = {}
    for (const [name, input] of [
      ['likes-first', {}],
      ['likes-deep', { offset: rows - 60 }],
      ['likes-search', { search: 'marker' }],
      ['likes-year', { year: 2024 }],
      ['favorites', { source: 'favorites' }],
      ['folder', { source: 'favorites', folderId: 'folder' }],
      ['all', { source: 'all' }],
      ['other-account', { accountId: 'b', source: 'all' }]
    ]) {
      const page = await call('query', { ...filter, offset: 0, limit: 60, ...input })
      assert.equal(page.yearsUnavailable, undefined, name + ' must read its years too')
      assert(page.items.length <= 60)
      results[name] = page
    }
    assert.equal(results['likes-first'].total, rows)
    assert.equal(results.all.total, rows)
    assert.equal(results.favorites.total, rows / 2)
    assert.equal(results.folder.total, rows / 2)
    assert.equal(results['other-account'].total, Math.ceil(rows / 1000))
    assert.equal(new Set(results['likes-deep'].items.map((item) => item.id)).size, 60)
    assert.deepEqual(results['likes-first'].years, [2025, 2024, 2023, 2022, 2021, 2020])
    const last = await call('query', { ...filter, offset: rows - 7, limit: 60 })
    assert.deepEqual(last.items, results['likes-deep'].items.slice(-7))
    const past = await call('query', { ...filter, offset: rows, limit: 60 })
    assert.deepEqual(past.items, [])
    results.overview = await call('libraryOverview', { accountId: 'a' })
    assert.equal(results.overview.total, rows)
    assert.equal(results.overview.overlap, rows / 2)
    const token = await call('selectionStart', { ...filter, total: rows })
    const selection = { token, count: rows - 1, excludeIds: [results['likes-first'].items[0].id] }
    results.selection = await call('matchingIds', { ...filter, selection })
    assert.equal(results.selection.length, 100)
    assert.equal(results.selection[0], results['likes-first'].items[1].id)
    await call('selectionEnd', { accountId: 'a', token })
    const queue = await call('queueCreate', {
      accountId: 'a',
      source: { type: 'filter', filter: { ...filter, source: 'all' } },
      mode: 'sequence'
    })
    assert.equal(queue.total, rows)
    results.queue = { total: queue.total, first: queue.work.id }
    const deep = await call('queueMove', { accountId: 'a', queueId: queue.queueId, target: rows - 1 })
    assert.equal(deep.work.id, results['likes-deep'].items.at(-1).id)
    const tail = await call('queueItems', {
      accountId: 'a',
      queueId: queue.queueId,
      offset: rows - 2,
      limit: 50
    })
    assert.equal(tail.items.length, 2)
    assert.equal(tail.items[1].work.id, deep.work.id)
    const shuffled = await call('queueCreate', {
      accountId: 'a',
      source: { type: 'filter', filter },
      mode: 'shuffle',
      startWorkId: deep.work.id
    })
    assert.equal(shuffled.total, rows)
    assert.equal(shuffled.work.id, deep.work.id)
    const indexCheck = new DatabaseSync(file, { readOnly: true })
    try {
      indexCheck.exec('PRAGMA temp_store=MEMORY')
      assert.equal(
        indexCheck
          .prepare('SELECT count(DISTINCT workId) AS n FROM playback_items WHERE queueId=?')
          .get(shuffled.queueId).n,
        rows
      )
    } finally {
      indexCheck.close()
    }
    const randomInput = { accountId: 'a', source: { type: 'filter', filter }, mode: 'shuffle' }
    const second = await call('queueCreate', randomInput)
    const third = await call('queueCreate', randomInput)
    const clicked = await call('queueCreate', {
      accountId: 'a',
      source: { type: 'filter', filter },
      mode: 'sequence',
      startWorkId: deep.work.id,
      startIndex: rows - 1
    })
    assert.equal(clicked.index, rows - 1)
    assert.equal(clicked.work.id, deep.work.id)
    const summaries = (await call('appSnapshot', undefined)).resumePoints.likes
    assert.deepEqual(
      summaries.map((p) => p.queueId),
      [clicked.queueId, third.queueId, second.queueId, shuffled.queueId]
    )
    const fourth = await call('queueCreate', { ...randomInput, replace: summaries[2] })
    await call('queueResume', { accountId: 'a', queueId: clicked.queueId })
    assert.deepEqual(await call('runtimeEvents', { accountId: 'a' }), [])
    await call('close', undefined)
    const check = new DatabaseSync(file, { readOnly: true })
    try {
      check.exec('PRAGMA temp_store=MEMORY')
      // The combined-source queue retains its first and last windows. The
      // likes click retains all three shuffles and uses just its tail window.
      const stored = check.prepare('SELECT count(*) AS n FROM playback_items WHERE queueId=?')
      assert.equal(stored.get(clicked.queueId).n, rows % 200 || 200)
      assert.equal(stored.get(queue.queueId).n, 200 + (rows % 200 || 200))
      assert.equal(stored.get(shuffled.queueId).n, rows)
      assert.equal(stored.get(second.queueId).n, 0)
      assert.equal(stored.get(third.queueId).n, rows)
      assert.equal(stored.get(fourth.queueId).n, rows)
      assert.equal(check.prepare('SELECT count(*) AS n FROM playback_queues').get().n, 5)
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 7)
      assert.equal(check.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      assert.equal(check.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    } finally {
      check.close()
    }
    const reopened = openWorker(file, workerFile)
    try {
      await reopened.ready
      const restored = await reopened.call('queueState', { accountId: 'a' })
      assert.equal(restored.index, rows - 1)
      assert.equal(restored.work.id, clicked.work.id)
      const first = await reopened.call('queueMove', { accountId: 'a', queueId: restored.queueId, target: 0 })
      assert.equal(first.work.id, results['likes-first'].items[0].id)
      assert.equal(first.next.id, results['likes-first'].items[1].id)
      results.reopened = { total: first.total, first: first.work.id }
      const combined = await reopened.call('queueResume', { accountId: 'a', queueId: queue.queueId })
      assert.equal(combined.index, rows - 1)
      assert.equal(combined.work.id, deep.work.id)
      await reopened.call('close', undefined)
    } finally {
      await reopened.worker.terminate()
    }
    const wide = new DatabaseSync(file)
    try {
      wide.exec('UPDATE works SET title=title||hex(zeroblob(300))')
    } finally {
      wide.close()
    }
    results.exported = await largeExport(file, workerFile, rows)
    return { results, peakRssMB: Math.round(peakRss / 1048576) }
  } finally {
    clearInterval(sample)
    await worker.terminate()
  }
}

if (args[0] === '--child') {
  const result = await probe(args[1], args[2], Number(args[3]))
  console.log(JSON.stringify(result))
} else {
  const worker = resolve(option('--worker', 'out/main/database-worker.cjs'))
  const rows = Number(option('--rows', '100200'))
  assert(Number.isSafeInteger(rows) && rows >= 1000 && rows <= 400000 && rows % 2 === 0)
  const root = mkdtempSync(join(tmpdir(), 'mylike-sqlite-smoke-'))
  try {
    const good = join(root, 'working-temp')
    mkdirSync(good)
    const runs = []
    for (const [name, temp] of [
      ['normal', good],
      ['missing-temp', join(root, 'missing-temp')]
    ]) {
      const run = spawnSync(
        require('electron'),
        [script, '--child', join(root, name + '.sqlite'), worker, String(rows)],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TEMP: temp, TMP: temp },
          encoding: 'utf8',
          windowsHide: true,
          timeout: rows > 200000 ? 600000 : 120000,
          maxBuffer: 4 * 1024 * 1024
        }
      )
      if (run.status !== 0) throw Error(name + ' failed: ' + (run.stderr || run.stdout || run.error?.message))
      runs.push(JSON.parse(run.stdout.trim()))
    }
    assert.deepEqual(
      runs[1].results,
      runs[0].results,
      'Missing system temp directory must not change query or queue results'
    )
    console.log(
      JSON.stringify({
        passed: true,
        rows,
        worker,
        exported: runs[0].results.exported,
        checks: Object.keys(runs[0].results),
        peakRssMB: runs.map((run) => run.peakRssMB)
      })
    )
  } finally {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('mylike-sqlite-smoke-'))
      throw Error('Unsafe cleanup')
    rmSync(root, { recursive: true, force: true })
  }
}
