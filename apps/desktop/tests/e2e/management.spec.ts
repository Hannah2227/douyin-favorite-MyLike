import { testTimeout } from '../helpers/test-timeout'
import { randomUUID } from 'node:crypto'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { terminateApp } from '../helpers/terminate-app'

let app: ElectronApplication, page: Page, profile: string
async function launch() {
  app = await electron.launch({
    ...(process.env.MYLIKE_EXECUTABLE
      ? { executablePath: process.env.MYLIKE_EXECUTABLE, args: [] }
      : { args: [process.cwd()] }),
    env: { ...process.env, MYLIKE_HEADLESS: '1', MYLIKE_USER_DATA: profile },
    timeout: testTimeout(30000)
  })
  page = await app.firstWindow()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false)
  )
  await expect(page.getByRole('heading', { name: '喜欢的内容' })).toBeVisible()
}
async function invoke(command: string, input: unknown = {}): Promise<any> {
  return page.evaluate(async ({ command, input }) => (window.mylike.invoke as any)(command, input), {
    command,
    input
  })
}
async function platform(accountId: string) {
  await app.evaluate(async ({ session }, accountId) => {
    const globals = globalThis as any
    globals.__writeCalls = []
    globals.__unknownFirst = false
    globals.__likeFlag = 1
    await session.fromPartition(`persist:mylike-${accountId}`).protocol.handle('https', async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/user/self')
        return new Response(
          `<!doctype html><script>
        const original = fetch.bind(window); window.fetch = (input, options) => { const url = new URL(input); url.searchParams.set('_fixture_sdk', 'main-world'); return original(url, options); };
        </script>Controlled platform fixture`,
          { headers: { 'content-type': 'text/html' } }
        )
      if (url.pathname.includes('/profile/self/'))
        return Response.json({
          status_code: 0,
          user: { sec_uid: `fixture_remote_${accountId}`, nickname: '受控用户' }
        })
      if (url.pathname.includes('/aweme/favorite/'))
        return Response.json({
          status_code: 0,
          has_more: 0,
          max_cursor: '0',
          aweme_list: ['1', '2'].map((id) => ({
            aweme_id: id,
            desc: `受控作品 ${id}`,
            create_time: 1700000000,
            author: { nickname: '受控作者' }
          }))
        })
      if (url.pathname.includes('/aweme/detail/'))
        return Response.json({
          status_code: 0,
          aweme_detail: { aweme_id: url.searchParams.get('aweme_id'), user_digged: globals.__likeFlag }
        })
      if (url.pathname.includes('/commit/item/digg/')) {
        globals.__writeCalls.push({
          method: request.method,
          body: await request.text(),
          sdk: url.searchParams.get('_fixture_sdk')
        })
        if (globals.__holdWrite)
          await new Promise<void>((r) => {
            globals.__releaseWrite = r
          })
        if (globals.__unknownFirst && globals.__writeCalls.length === 1) return Response.json({})
        return Response.json({ status_code: 0 })
      }
      return new Response('fixture not found', { status: 404 })
    })
  }, accountId)
}
async function account(name = '受控账号') {
  const result = await invoke('createAccount', { name })
  expect(result.ok).toBe(true)
  const id = result.data.id as string
  await platform(id)
  expect((await invoke('collectionStart', { accountId: id, mode: 'update' })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
  return id
}
test.beforeEach(async () => {
  profile = mkdtempSync(join(tmpdir(), 'mylike-management-profile-'))
  await launch()
})
test.afterEach(async () => {
  await app?.close().catch(() => {})
  for (const folder of [profile]) {
    if (dirname(resolve(folder)) !== resolve(tmpdir()) || !basename(folder).startsWith('mylike-management-'))
      throw new Error('Unsafe cleanup')
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('keeps the old transfer controls and IPC commands retired without changing local content', async () => {
  const accountId = await account()
  for (const name of ['导出所选', '导出当前范围'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '数据与存储', exact: true }).click()
  for (const name of ['导入元数据', '导出全部本地内容'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  for (const command of [
    'collectPage',
    'releaseEngine',
    'favoritesProbe',
    'checkDatabase',
    'deleteLocal',
    'backup',
    'openDataFolder',
    'importLibrary',
    'importCommit',
    'importCancel',
    'exportLibrary'
  ])
    expect(await invoke(command, { accountId })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_COMMAND' }
    })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  await expect(page.getByRole('button', { name: '更改目录', exact: true })).toBeEnabled()
})

test('exports all local likes for mobile even while the desktop list is filtered', async ({}, testInfo) => {
  await account()
  const search = page.getByRole('searchbox', { name: '搜索内容', exact: true })
  await search.fill('受控作品 1')
  await search.press('Enter')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  const target = testInfo.outputPath('mobile-library.json')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: true, filePath })
  }, target)
  const button = page.getByRole('button', { name: '导出清单', exact: true })
  await button.click()
  await expect(button).toBeEnabled()
  expect(existsSync(target)).toBe(false)
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, target)
  await button.click()
  await expect(page.locator('.notice')).toContainText('已导出 2 条喜欢作品')
  const content = JSON.parse(readFileSync(target, 'utf8'))
  expect(content).toMatchObject({ format: 'mylike.library', version: 2, source: { kind: 'douyin.likes' } })
  expect(content.items.map((row: { id: string }) => row.id).sort()).toEqual(['1', '2'])
})

test('exports the full mobile favorites library from a filtered folder', async ({}, testInfo) => {
  const accountId = await account()
  const db = new DatabaseSync(join(profile, 'mylike.sqlite'))
  try {
    db.prepare('INSERT INTO saved_items VALUES (?, ?, ?), (?, ?, ?)').run(
      accountId,
      '1',
      1,
      accountId,
      '2',
      2
    )
    db.prepare('INSERT INTO saved_folders VALUES (?, ?, ?, ?, ?)').run(accountId, '101', '旅行', 1, 'fixture')
    db.prepare('INSERT INTO saved_members VALUES (?, ?, ?, ?)').run(accountId, '101', '1', 'fixture')
  } finally {
    db.close()
  }
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏的内容' })).toBeVisible()
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
  await page.getByRole('combobox', { name: '收藏夹筛选' }).click()
  await page.getByRole('option', { name: '旅行 · 1' }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  const target = testInfo.outputPath('mobile-favorites.json')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, target)
  await page.getByRole('button', { name: '导出清单', exact: true }).click()
  await expect(page.locator('.notice')).toContainText('已导出 2 条收藏作品')
  const content = JSON.parse(readFileSync(target, 'utf8'))
  expect(content).toMatchObject({
    format: 'mylike.library',
    version: 3,
    source: { kind: 'douyin.favorites' },
    folders: [{ title: '旅行', workIds: ['1'] }]
  })
  expect(content.items.map(({ id }: { id: string }) => id).sort()).toEqual(['1', '2'])
})

test('clears the shared cache without accounts and reports partial failures without skipping later sessions', async () => {
  await app.evaluate(({ session }) => {
    const ui = session.fromPartition('persist:mylike-ui')
    const clear = ui.clearCache.bind(ui)
    ;(globalThis as any).__uiClears = 0
    ui.clearCache = async () => {
      await clear()
      ;(globalThis as any).__uiClears++
    }
  })
  expect((await invoke('clearCache')).ok).toBe(true)
  const a = (await invoke('createAccount', { name: 'A' })).data.id
  const b = (await invoke('createAccount', { name: 'B' })).data.id
  await app.evaluate(async ({ session }, a) => {
    const first = session.fromPartition(`persist:mylike-${a}`)
    await first.getCacheSize()
    first.clearCache = async () => {
      throw new Error('fixture cache busy')
    }
  }, a)
  expect(await invoke('clearCache')).toMatchObject({ ok: false, error: { code: 'CACHE_CLEAR_FAILED' } })
  expect(await app.evaluate(() => (globalThis as any).__uiClears)).toBe(2)
  expect(existsSync(join(profile, 'Partitions', 'mylike-' + b))).toBe(false)
})

test('renames, clears cache without login loss, logs out only one session, and purges current data and backup records when deleting that account', async () => {
  const a = await account('账号 A'),
    b = await account('账号 B')
  await app.evaluate(
    async ({ session }, { a, b }) => {
      for (const id of [a, b])
        await session.fromPartition(`persist:mylike-${id}`).cookies.set({
          url: 'https://www.douyin.com',
          name: 'fixture_login',
          value: id,
          expirationDate: Date.now() / 1000 + 3600
        })
    },
    { a, b }
  )
  expect((await invoke('switchAccount', { accountId: a })).ok).toBe(true)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('textbox', { name: '本地账号名称' }).fill('新的本地名称')
  await page.getByRole('button', { name: '保存名称', exact: true }).click()
  await expect(page.getByLabel('当前账号')).toContainText('新的本地名称')
  await app.evaluate(
    ({ session }, ids) => {
      const cleared: string[] = []
      ;(globalThis as any).__cleared = cleared
      for (const id of ids) {
        const target = session.fromPartition(`persist:mylike-${id}`)
        const network = target.clearCache.bind(target)
        const code = target.clearCodeCaches.bind(target)
        target.clearCache = async () => {
          await network()
          cleared.push(id + ':network')
        }
        target.clearCodeCaches = async (options) => {
          await code(options)
          cleared.push(id + ':code')
        }
      }
    },
    [a, b, 'ui']
  )
  await page.getByRole('button', { name: '数据与存储', exact: true }).click()
  await expect(page.locator('#settings-storage')).toContainText('清理所有账号')
  await page.getByRole('button', { name: '清理缓存', exact: true }).click()
  await expect(page.getByText('缓存已清理，重新浏览时会按需加载。')).toBeVisible()
  expect(await app.evaluate(() => (globalThis as any).__cleared.sort())).toEqual(
    [a, b, 'ui'].flatMap((id) => [id + ':network', id + ':code']).sort()
  )
  expect(
    await app.evaluate(
      async ({ session }, ids) =>
        Promise.all(
          ids.map(
            async (id) =>
              (await session.fromPartition(`persist:mylike-${id}`).cookies.get({ name: 'fixture_login' }))[0]
                ?.value
          )
        ),
      [a, b]
    )
  ).toEqual([a, b])
  await page.getByRole('button', { name: '账号', exact: true }).click()
  await expect(page.getByRole('button', { name: '退出当前登录', exact: true })).toHaveCount(0)
  expect((await invoke('logoutAccount', { accountId: a })).ok).toBe(true)
  expect(
    await app.evaluate(
      async ({ session }, { a, b }) =>
        Promise.all(
          [a, b].map(
            async (id) =>
              (await session.fromPartition(`persist:mylike-${id}`).cookies.get({ name: 'fixture_login' }))
                .length
          )
        ),
      { a, b }
    )
  ).toEqual([0, 1])
  expect((await invoke('query', { accountId: a })).data.total).toBe(2)
  expect((await invoke('snapshot')).data.accounts.find((x: any) => x.id === a).lastVerifiedAt).toBeNull()
  mkdirSync(join(profile, 'backups'), { recursive: true })
  const fixtureDb = new DatabaseSync(join(profile, 'mylike.sqlite'))
  try {
    fixtureDb.prepare('VACUUM INTO ?').run(join(profile, 'backups', 'historical.sqlite'))
  } finally {
    fixtureDb.close()
  }
  await page.getByRole('button', { name: '删除当前账号', exact: true }).click()
  await page.getByRole('button', { name: '确认删除账号', exact: true }).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const state = (await invoke('snapshot')).data
  expect(state.accounts.map((x: any) => x.id)).toEqual([b])
  expect(state.activeAccountId).toBe(b)
  expect((await invoke('query', { accountId: b })).data.total).toBe(2)
  const backups = readdirSync(join(profile, 'backups')).filter((name) => name.endsWith('.sqlite'))
  expect(backups).toHaveLength(1)
  const db = new DatabaseSync(join(profile, 'backups', backups[0]!))
  try {
    expect(db.prepare('SELECT count(*) AS n FROM accounts').get()?.n).toBe(1)
    expect(db.prepare('SELECT id FROM accounts').get()?.id).toBe(b)
  } finally {
    db.close()
  }
  await app.close()
  const partitions = join(profile, 'Partitions')
  expect(existsSync(join(partitions, '.mylike-purge-' + a))).toBe(true)
  await launch()
  expect(existsSync(join(partitions, 'mylike-' + a))).toBe(false)
  expect(existsSync(join(partitions, '.mylike-purge-' + a))).toBe(false)
  expect(existsSync(join(partitions, 'mylike-' + b))).toBe(true)
  expect(existsSync(join(partitions, 'mylike-ui'))).toBe(true)
  expect((await invoke('snapshot')).data.activeAccountId).toBe(b)
  expect(
    await app.evaluate(
      async ({ session }, b) =>
        (await session.fromPartition(`persist:mylike-${b}`).cookies.get({ name: 'fixture_login' })).length,
      b
    )
  ).toBe(1)
})

test('pins older unknown writes beyond 50 records and checks them without sending another write', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__unknownFirst = true
  })
  const first = (await invoke('unlikeStart', { accountId, mode: 'single', workIds: ['1'] })).data
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.unknown).toBe(1)
  const db = new DatabaseSync(join(profile, 'mylike.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    const task =
      db.prepare(`INSERT INTO unlike_tasks(id,accountId,mode,remoteId,status,createdAt,updatedAt,source)
      VALUES(?,?,'single',?,'completed',?,?,'likes')`)
    const item = db.prepare(`INSERT INTO unlike_items(taskId,position,workId,title,status,updatedAt)
      VALUES(?,0,?,?,?,?)`)
    for (let i = 1; i <= 52; i++) {
      const id = randomUUID(),
        at = first.createdAt + i
      task.run(id, accountId, first.remoteId, at, at)
      item.run(id, String(i + 1), '历史作品 ' + i, i === 1 ? 'unknown' : 'success', at)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  await page.reload()
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const panel = page.getByRole('region', { name: '取消点赞任务', exact: true })
  const status = page.getByRole('region', { name: '账号状态', exact: true })
  const history = panel.getByRole('combobox', { name: '取消点赞历史任务' })
  const check = panel.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true })
  await expect(status).toContainText('有 2 条取消操作结果待确认')
  await expect(panel.locator('.write-results')).toContainText('历史作品 1')
  await history.click()
  const options = page.getByRole('option')
  await expect(options).toHaveCount(52)
  await expect(options.nth(0)).toContainText('待确认')
  await expect(options.nth(1)).toContainText('待确认')
  await options.nth(1).click()
  await expect(panel.locator('.write-results')).toContainText('受控作品 1')
  await check.click()
  await expect(status).toContainText('有 1 条取消操作结果待确认')
  await expect(panel.locator('.write-results')).toContainText('历史作品 1')
  await check.click()
  await expect(panel.locator('.write-results')).toContainText('历史作品 52')
  await expect(status).not.toContainText('取消操作结果待确认')
  await expect(check).toHaveCount(0)
  expect((await invoke('unlikeHistory', { accountId })).data).toHaveLength(50)
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
})

test('requires explicit batch confirmation, persists unknown results, verifies read-only and resumes only unsent items', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__unknownFirst = true
  })
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音点赞', exact: true }).click()
  const modal = page.getByRole('dialog', { name: '取消抖音点赞' })
  await expect(modal).toContainText('2 条作品')
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(0)
  await page.getByRole('button', { name: '取消抖音点赞', exact: true }).click()
  await modal.getByRole('button', { name: '确认取消抖音点赞', exact: true }).click()
  await expect(page.getByRole('heading', { name: '任务' })).toBeVisible()
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('paused')
  const task = (await invoke('snapshot')).data.unlike
  expect(task).toMatchObject({ unknown: 1, pending: 1, success: 0 })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  const sent = await app.evaluate(() => (globalThis as any).__writeCalls)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ method: 'POST', sdk: 'main-world' })
  expect(new URLSearchParams(sent[0].body).get('type')).toBe('0')
  expect(new URLSearchParams(sent[0].body).get('item_type')).toBe('0')
  const unknownId = new URLSearchParams(sent[0].body).get('aweme_id')!
  expect((await invoke('unlikeStart', { accountId, workIds: [unknownId], mode: 'single' })).error.code).toBe(
    'UNRESOLVED_WRITE'
  )
  await app.close()
  await launch()
  await platform(accountId)
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ unknown: 1, pending: 1 })
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(0)
  await app.evaluate(() => {
    ;(globalThis as any).__likeFlag = 0
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page
    .getByRole('region', { name: '取消点赞任务', exact: true })
    .locator('.simple-task-actions')
    .getByRole('button', { name: '检查结果', exact: true })
    .click()
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.unknown).toBe(0)
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(0)
  await page.getByRole('button', { name: '继续处理剩余内容', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('completed')
  expect((await invoke('snapshot')).data.unlike.success).toBe(2)
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
})

test('stops future writes while preserving the inflight success and blocking concurrent collection or account switch', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__holdWrite = true
  })
  const start = await invoke('unlikeStart', { accountId, workIds: ['1', '2'], mode: 'batch' })
  expect(start.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
  expect((await invoke('collectionStart', { accountId, mode: 'update' })).error.code).toBe('BUSY')
  expect((await invoke('createAccount', { name: 'blocked' })).error.code).toBe('BUSY')
  const stop = invoke('unlikeControl', { accountId, taskId: start.data.id, action: 'stop' })
  await app.evaluate(() => {
    ;(globalThis as any).__releaseWrite()
  })
  expect((await stop).ok).toBe(true)
  expect((await invoke('snapshot')).data.unlike).toMatchObject({
    status: 'stopped',
    success: 1,
    pending: 1,
    unknown: 0
  })
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
})

test('waits for an inflight write on clean app shutdown and never resumes unsent items after restart', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__holdWrite = true
  })
  expect((await invoke('unlikeStart', { accountId, workIds: ['1', '2'], mode: 'batch' })).ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
  await app.evaluate(() => {
    setTimeout(() => (globalThis as any).__releaseWrite(), 2000)
  })
  await app.close()
  await launch()
  await platform(accountId)
  expect((await invoke('snapshot')).data.unlike).toMatchObject({
    status: 'stopped',
    success: 1,
    pending: 1,
    unknown: 0
  })
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(0)
})

test('preserves unknown writes after a forced process exit and resumes only unsent items', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__holdWrite = true
  })
  const task = await invoke('unlikeStart', { accountId, workIds: ['1', '2'], mode: 'batch' })
  expect(task.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
  const sentId = await app.evaluate(() =>
    new URLSearchParams((globalThis as any).__writeCalls[0].body).get('aweme_id')
  )
  await terminateApp(app, profile)
  // Reopen through the real application so SQLite performs its normal WAL recovery
  // before a second read-only connection checks structural integrity on Windows.
  await launch()
  const db = new DatabaseSync(join(profile, 'mylike.sqlite'), { readOnly: true })
  try {
    expect(db.prepare('PRAGMA quick_check').get()).toMatchObject({ quick_check: 'ok' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0)
  } finally {
    db.close()
  }
  await platform(accountId)
  expect((await invoke('snapshot')).data.unlike).toMatchObject({
    id: task.data.id,
    status: 'paused',
    errorCode: 'INTERRUPTED',
    unknown: 1,
    pending: 1,
    success: 0
  })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(await app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(0)
  expect((await invoke('unlikeStart', { accountId, workIds: [sentId], mode: 'single' })).error.code).toBe(
    'UNRESOLVED_WRITE'
  )
  expect((await invoke('unlikeControl', { accountId, taskId: task.data.id, action: 'resume' })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('completed')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ unknown: 1, success: 1, pending: 0 })
  const calls = await app.evaluate(() => (globalThis as any).__writeCalls)
  expect(calls).toHaveLength(1)
  expect(new URLSearchParams(calls[0].body).get('aweme_id')).not.toBe(sentId)
  expect((await invoke('query', { accountId })).data.items.map((item: { id: string }) => item.id)).toEqual([
    sentId
  ])
})

test('records an engine crash during a write as unknown and never repeats that write', async () => {
  const accountId = await account()
  await app.evaluate(() => {
    ;(globalThis as any).__holdWrite = true
  })
  const task = await invoke('unlikeStart', { accountId, workIds: ['1', '2'], mode: 'batch' })
  await expect.poll(() => app.evaluate(() => (globalThis as any).__writeCalls.length)).toBe(1)
  const sentId = await app.evaluate(() =>
    new URLSearchParams((globalThis as any).__writeCalls[0].body).get('aweme_id')
  )
  await app.evaluate(async ({ BrowserWindow, session }, accountId) => {
    const partition = session.fromPartition(`persist:mylike-${accountId}`)
    const engine = BrowserWindow.getAllWindows().find((win) => win.webContents.session === partition)!
    await new Promise<void>((resolve) => {
      engine.webContents.once('render-process-gone', () => resolve())
      engine.webContents.forcefullyCrashRenderer()
    })
  }, accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('paused')
  expect((await invoke('snapshot')).data).toMatchObject({
    busy: false,
    unlike: { errorCode: 'BROWSER_CRASHED', unknown: 1, pending: 1, success: 0 }
  })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  await app.evaluate(() => {
    ;(globalThis as any).__holdWrite = false
    ;(globalThis as any).__releaseWrite()
  })
  expect((await invoke('unlikeControl', { accountId, taskId: task.data.id, action: 'resume' })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('completed')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ unknown: 1, success: 1, pending: 0 })
  const calls = await app.evaluate(() => (globalThis as any).__writeCalls)
  expect(calls).toHaveLength(2)
  expect(new URLSearchParams(calls[1].body).get('aweme_id')).not.toBe(sentId)
})
