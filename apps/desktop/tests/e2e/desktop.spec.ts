import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { Command, QueueState } from '../../src/shared/contracts'
import { version } from '../../package.json'
import { CHANNEL, CHANGED } from '../../src/shared/channels'
import { terminateApp } from '../helpers/terminate-app'
import { testTimeout } from '../helpers/test-timeout'

// Use the image decoder already bundled with Playwright; no application dependency.
const { PNG } = require(
  require.resolve('playwright-core/lib/utilsBundle', {
    paths: [require.resolve('playwright', { paths: [require.resolve('@playwright/test')] })]
  })
) as { PNG: { sync: { read(value: Buffer): { width: number; height: number; data: Buffer } } } }
function changedPixels(before: Buffer, after: Buffer): number {
  const a = PNG.sync.read(before),
    b = PNG.sync.read(after)
  expect({ width: b.width, height: b.height }).toEqual({ width: a.width, height: a.height })
  let changed = 0
  for (let i = 0; i < a.data.length; i += 4)
    if (a.data.subarray(i, i + 4).some((value, channel) => Math.abs(value - b.data[i + channel]!) > 4))
      changed++
  return changed / (a.width * a.height)
}

let app: ElectronApplication, page: Page, profile: string
// flower.mp4: MDN CC0 media sample; https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4
// portrait.webm: project-generated Canvas/MediaRecorder geometry sample. Fixtures are not distributed.
const workId = '7381234567890123456'

async function launch(heading = '喜欢的内容') {
  app = await electron.launch({
    ...(process.env.MYLIKE_EXECUTABLE ? { executablePath: process.env.MYLIKE_EXECUTABLE } : {}),
    args: [
      ...(process.env.MYLIKE_EXECUTABLE ? [] : [process.cwd()]),
      ...(process.env.MYLIKE_TEST_DEVICE_SCALE_FACTOR
        ? ['--force-device-scale-factor=' + process.env.MYLIKE_TEST_DEVICE_SCALE_FACTOR]
        : [])
    ],
    env: { ...process.env, MYLIKE_HEADLESS: '1', MYLIKE_USER_DATA: profile },
    timeout: testTimeout(30_000)
  })
  page = await app.firstWindow()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false)
  )
  await expect(page.getByRole('heading', { name: heading })).toBeVisible()
}
async function invoke(command: Command, input: unknown = {}): Promise<any> {
  return page.evaluate(
    async ({ command, input }) => {
      const api = window.mylike as { invoke(command: string, input: unknown): Promise<any> }
      return api.invoke(command, input)
    },
    { command, input }
  )
}
/** Advance only this isolated main process to the application's own next-attempt time. */
async function advanceRecovery(accountId: string, operations?: string[]) {
  const waits = ((await invoke('snapshot')).data.recovery ?? []).filter(
    (state: any) => state.accountId === accountId && (!operations || operations.includes(state.operation))
  )
  expect(waits.length).toBeGreaterThan(0)
  const until = Math.max(...waits.map((state: any) => state.retryAt)) + 1
  await app.evaluate(
    ({ BrowserWindow }, { until, channel }) => {
      const globals = globalThis as any
      globals.__recoveryBaseNow ??= Date.now.bind(Date)
      const realNow = globals.__recoveryBaseNow as () => number
      const offset = until - realNow()
      Date.now = () => realNow() + offset
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))
        ?.webContents.send(channel)
    },
    { until, channel: CHANGED }
  )
  await expect
    .poll(
      async () =>
        ((await invoke('snapshot')).data.recovery ?? []).filter(
          (state: any) =>
            state.accountId === accountId && (!operations || operations.includes(state.operation))
        ).length
    )
    .toBe(0)
}

async function screenshot(path: string) {
  // A never-shown Windows window may have no compositor frame, or return an old one.
  const windowId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
  try {
    await page.screenshot({ path, animations: 'disabled', timeout: 10_000 })
    const native = await app.evaluate(async ({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)!
      return win.webContents.getZoomFactor() === 1
        ? null
        : (await win.webContents.capturePage()).toPNG().toString('base64')
    }, windowId)
    if (native) writeFileSync(path, Buffer.from(native, 'base64'))
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), windowId)
  }
}
async function chooseOption(label: string, option: string) {
  await page.getByRole('combobox', { name: label, exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}
function taskMessage(_card: Locator) {
  return page.getByRole('region', { name: '账号状态' }).locator('.connection-copy')
}
function taskButton(card: Locator, name: string | RegExp) {
  return card.getByRole('button', { name: typeof name === 'string' ? name : '向下采集', exact: true })
}
async function addAccount() {
  await page.getByRole('button', { name: '添加抖音账号', exact: true }).click()
  await page.getByRole('textbox', { name: '账号名称' }).fill('我的测试账号')
  await page.getByRole('button', { name: '创建账号' }).click()
  await expect(page.getByLabel('当前账号')).toBeVisible()
  return (await invoke('snapshot')).data.activeAccountId as string
}
async function remoteChallenge(accountId: string, mode: 'visible' | 'hidden' | 'none') {
  await app.evaluate(
    async ({ BrowserWindow, session }, { accountId, mode }) => {
      const win = BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${accountId}`)
      )!
      await win.webContents.executeJavaScript(`(() => {
      document.querySelector('#secsdk-Captcha-container')?.remove();
      if (${JSON.stringify(mode)} !== 'none') {
        const node = document.createElement('div'); node.id = 'secsdk-Captcha-container';
        node.textContent = '请拖动滑块完成安全验证';
        node.style.cssText = 'position:fixed;left:30px;top:30px;width:350px;height:200px;background:white;z-index:99999;' +
          (${JSON.stringify(mode)} === 'hidden' ? 'display:none' : '');
        document.body.append(node);
      }
      const caption = document.createElement('p'); caption.textContent = '用户文案：安全验证教学'; document.body.append(caption);
      history.replaceState(null, '', '/user/self?showTab=like&verifyFp=normal-fingerprint');
    })()`)
    },
    { accountId, mode }
  )
}
async function closeRemoteWindow(accountId: string) {
  await app.evaluate(({ BrowserWindow, session }, accountId) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === session.fromPartition(`persist:mylike-${accountId}`))!
      .close()
  }, accountId)
}
async function collectFixture(accountId: string, single = true) {
  await app.evaluate((_, single) => {
    ;(globalThis as any).__singleFixture = single
  }, single)
  try {
    const start = await invoke('collectionStart', { accountId, mode: 'update' })
    if (!start.ok) return start
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 30000 })
      .toBe('completed')
    return { ok: true, data: (await invoke('snapshot')).data.collection }
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__singleFixture = false
    })
  }
}

async function installPlatform(accountId: string, slow?: 'identity' | 'page') {
  await app.evaluate(
    async ({ session }, { accountId, slow, workId }) => {
      const calls: string[] = []
      ;(globalThis as any).__mylikeTestCalls = calls
      await session.fromPartition(`persist:mylike-${accountId}`).protocol.handle('https', async (request) => {
        const url = new URL(request.url)
        calls.push(request.url)
        if (['/aweme/v1/web/comment/list/', '/aweme/v1/web/comment/list/reply/'].includes(url.pathname)) {
          const reply = url.pathname.endsWith('/reply/')
          const id = url.searchParams.get(reply ? 'item_id' : 'aweme_id')
          const cursor = url.searchParams.get('cursor')
          const first = cursor === '0'
          if (!reply && !first && (globalThis as any).__commentPageFailed) return new Response('{bad json')
          if (!reply && (globalThis as any).__emptyCommentWork === id)
            return Response.json({ status_code: 0, has_more: 0, comments: [] })
          const row = (cid: string, text: string) => ({
            cid,
            text,
            aweme_id: id,
            user: { nickname: '测试评论者' },
            digg_count: 7,
            create_time: 1700000000
          })
          const main = {
            ...row('7381234567899999901', '测试评论 ' + id),
            reply_comment_total: 2,
            sticker: {
              animate_url: {
                url_list: [
                  'https://fixture.douyinpic.com/missing.svg',
                  'https://fixture.douyinpic.com/comment-sticker.gif'
                ]
              },
              static_url: { url_list: ['https://fixture.douyinpic.com/comment-thumbnail.svg'] }
            }
          }
          const filler = Array.from({ length: 14 }, (_, i) => ({
            ...row(
              '73812345678999998' + String(i).padStart(2, '0'),
              i === 3 ? '另一条有回复的评论' : '填充评论 ' + i
            ),
            reply_comment_total: i === 3 ? 2 : 0
          }))
          return Response.json({
            status_code: 0,
            cursor: first ? '9007199254740997' : '0',
            has_more: first ? 1 : 0,
            comments: reply
              ? [
                  row(
                    first ? '7381234567899999902' : '7381234567899999903',
                    first ? '楼中楼回复一' : '楼中楼回复二'
                  )
                ]
              : first
                ? [main, ...filler]
                : [main, row('7381234567899999904', '第二页评论')]
          })
        }
        if (url.pathname === '/fixture-delayed-resource') {
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseLoginResource = resolve
          })
          return new Response('image unavailable', { status: 404 })
        }
        const sdkWrapper =
          'const originalFetch = window.fetch.bind(window); window.fetch = (input, options) => { const url = new URL(input); url.searchParams.set("_fixture_sdk", "page-main-world"); return originalFetch(url, options); };'
        if (url.pathname === '/fixture-delayed-sdk.js') {
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releasePageSdk = resolve
          })
          return new Response(sdkWrapper, { headers: { 'content-type': 'application/javascript' } })
        }
        if (url.pathname === '/user/self' || url.pathname === '/fixture-login-redirect') {
          if ((globalThis as any).__mylikeNavigationFailure === 'network') return Response.error()
          if ((globalThis as any).__mylikeNavigationFailure === 'http')
            return new Response('<html><body>Unavailable</body></html>', {
              status: 503,
              headers: { 'content-type': 'text/html' }
            })
          if ((globalThis as any).__mylikeNavigationFailure === 'challenge')
            return new Response(
              '<html><body><div id="secsdk-Captcha-container" style="width:350px;height:200px">请拖动滑块完成安全验证</div></body></html>',
              { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } }
            )
          if (slow === 'page')
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleasePage = resolve
            })
          return new Response(
            `<!doctype html><html><head>${(globalThis as any).__mylikeSlowPageSdk ? '<script async src="/fixture-delayed-sdk.js"></script>' : `<script>${sdkWrapper}</script>`}</head><body>受控抖音测试页；不连接真实账号。
        ${(globalThis as any).__mylikeLoginMarkup ?? ''}
        ${(globalThis as any).__mylikeSlowLoginResource ? '<img src="/fixture-delayed-resource">' : ''}
        ${(globalThis as any).__mylikeRedirectLogin && url.pathname === '/user/self' ? '<script>location.replace("/fixture-login-redirect")</script>' : ''}
        </body></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } }
          )
        }
        let body: unknown
        if (url.pathname.startsWith('/video/'))
          return new Response('<html><body>受控作品原页；没有真实评论操作。</body></html>', {
            headers: { 'content-type': 'text/html; charset=utf-8' }
          })
        if (url.pathname.includes('/profile/self/')) {
          if (slow === 'identity') await new Promise((resolve) => setTimeout(resolve, 25_000))
          if ((globalThis as any).__mylikeSlowFirstIdentity) {
            ;(globalThis as any).__mylikeSlowFirstIdentity = false
            await new Promise((resolve) => setTimeout(resolve, (globalThis as any).__identityDelayMs ?? 1500))
          }
          body = {
            status_code: 0,
            user: {
              sec_uid: 'MS4wLjAB_fixture_identity_1',
              nickname: '测试用户'
            }
          }
          if ((globalThis as any).__mylikeOtherIdentity)
            body = { status_code: 0, user: { sec_uid: 'MS4wLjAB_fixture_identity_2', nickname: '其他用户' } }
          if ((globalThis as any).__mylikeAuthLost) body = { status_code: 0, user: {} }
          if ((globalThis as any).__mylikeIdentityRejected) body = { status_code: 8 }
        } else if (url.pathname.includes('/aweme/favorite/')) {
          if ((globalThis as any).__mylikeLikesBare)
            return Response.json({
              status_code: 0,
              extra: { logid: 'SECRET_TRACE' },
              log_pb: { impr_id: 'PRIVATE_TRACE' }
            })
          if (url.searchParams.get('max_cursor') === (globalThis as any).__mylikeHoldLikesAt)
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleaseLikes = resolve
            })
          const challenge = (globalThis as any).__mylikeChallengeResponse
          if (challenge === 'html')
            return new Response('<html>安全验证</html>', { headers: { 'content-type': 'text/html' } })
          if (challenge === 'json') return new Response('{"status_code":9,"status_msg":"请完成安全验证"}')
          if (challenge === 'empty') return new Response('')
          if ((globalThis as any).__mylikeRateLimited) return new Response('{}', { status: 429 })
          body =
            url.searchParams.get('max_cursor') !== '7381234567890123459'
              ? {
                  status_code: 0,
                  aweme_list: [
                    {
                      aweme_id: workId,
                      desc: '测试视频：喜欢的日常',
                      create_time: 1_700_000_000,
                      author: { nickname: '测试作者' }
                    }
                  ],
                  max_cursor:
                    url.searchParams.get('max_cursor') === '0'
                      ? '7381234567890123457'
                      : '7381234567890123459',
                  has_more: 1
                }
              : { status_code: 0, aweme_list: [], max_cursor: '0', has_more: 0 }
          if ((globalThis as any).__singleFixture) (body as any).has_more = 0
          if ((globalThis as any).__mylikeLongCollection || (globalThis as any).__mylikeReplayCollection)
            body = {
              status_code: 0,
              aweme_list: [
                {
                  aweme_id: (globalThis as any).__mylikeReplayCollection
                    ? workId
                    : String(BigInt(workId) + BigInt(url.searchParams.get('max_cursor')!)),
                  desc: url.searchParams.get('max_cursor') === '0' ? '测试视频：喜欢的日常' : '后续采集作品',
                  create_time: 1_700_000_000 - Number(BigInt(url.searchParams.get('max_cursor')!) % 100000n),
                  author: { nickname: '测试作者' }
                }
              ],
              max_cursor: String(BigInt(url.searchParams.get('max_cursor')!) + 1n),
              has_more: 1
            }
          if ((globalThis as any).__mylikeEndCollection)
            body = { status_code: 0, aweme_list: [], max_cursor: '0', has_more: 0 }
          if ((globalThis as any).__mylikeQueueWorks)
            body = {
              status_code: 0,
              aweme_list: ((globalThis as any).__mylikeQueueWorks as string[]).map((id, i) => ({
                aweme_id: id,
                desc: (globalThis as any).__mylikeLongCaption || `队列作品 ${i + 1}`,
                create_time: 1700000000 + i,
                author: { nickname: '测试作者' }
              })),
              max_cursor: '0',
              has_more: 0
            }
          if ((globalThis as any).__mylikeLikedPages) {
            const entry = (globalThis as any).__mylikeLikedPages[url.searchParams.get('max_cursor')!]
            body = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry
          }
        } else if (
          url.pathname.includes('/aweme/listcollection/') ||
          url.pathname.includes('/collects/list/') ||
          url.pathname.includes('/collects/video/list/')
        ) {
          const globals = globalThis as any
          const parameters =
            request.method === 'POST' ? new URLSearchParams(await request.text()) : url.searchParams
          const cursor = parameters.get('cursor') ?? '0'
          globals.__favoriteRequests ??= []
          globals.__favoriteRequests.push({
            path: url.pathname,
            method: request.method,
            cursor,
            folderId: parameters.get('collects_id'),
            count: parameters.get('count'),
            version: url.searchParams.get('version_code'),
            referrer: request.referrer,
            csrf: request.headers.get('x-secsdk-csrf-token'),
            sdk: url.searchParams.get('_fixture_sdk')
          })
          if (globals.__favoriteChallengeFolder && url.pathname.includes('/collects/list/'))
            return new Response('<html>安全验证</html>')
          const favoriteScope = url.pathname.includes('/aweme/listcollection/')
            ? 'favorites'
            : url.pathname.includes('/collects/video/list/')
              ? 'folderItems'
              : 'folders'
          if (globals.__favoriteRateLimited || globals.__favoriteRateLimitedScope === favoriteScope)
            return new Response('{}', { status: 429 })
          if (globals.__favoriteNetworkFailure) return Response.error()
          if (globals.__favoriteBareAt === favoriteScope)
            return Response.json({ status_code: 0, extra: { logid: 'SECRET_TRACE' } })
          if (globals.__favoriteRiskCode)
            return Response.json({ status_code: 8, status_msg: 'SECRET_MESSAGE' })
          if (globals.__favoriteMalformedList && url.pathname.includes('/aweme/listcollection/'))
            return Response.json({ status_code: 0, has_more: 1, cursor: '9' })
          if (
            globals.__favoriteCheckpointGap &&
            favoriteScope === 'favorites' &&
            cursor === '9007199254740993988'
          )
            return Response.json({
              status_code: 0,
              has_more: 1,
              aweme_list: null,
              cursor: globals.__favoriteCheckpointGap === 'skip' ? '9007199254740993989' : cursor
            })
          const ids = [workId, String(BigInt(workId) + 10n), String(BigInt(workId) + 11n)]
          const items = (indexes: number[]) =>
            indexes.map((index) => ({
              aweme_id: ids[index],
              desc: '收藏作品 ' + (index + 1),
              create_time: 1700000000 + index,
              author: { nickname: '收藏作者' }
            }))
          if (
            globals.__favoriteCheckpointGap === 'skip' &&
            favoriteScope === 'favorites' &&
            cursor === '9007199254740993989'
          )
            return Response.json({
              status_code: 0,
              has_more: 1,
              cursor: '9007199254740993990',
              aweme_list: [{ aweme_id: '7381234567890999999' }]
            })
          if (globals.__favoriteReplayPage && url.pathname.includes('/aweme/listcollection/'))
            body = {
              status_code: 0,
              aweme_list: items([0]),
              cursor: String(BigInt(cursor) + 1n),
              has_more: 1
            }
          else if (url.pathname.includes('/aweme/listcollection/'))
            body = {
              status_code: 0,
              aweme_list: [
                ...(globals.__favoriteHeadNew && cursor === '0'
                  ? [{ aweme_id: '7381234567890999999', desc: '新增收藏', create_time: 1800000000 }]
                  : []),
                ...items(cursor === '0' ? [0, 1] : [2])
              ],
              cursor: cursor === '0' ? '9007199254740993988' : '0',
              has_more: cursor === '0' ? 1 : 0
            }
          else if (url.pathname.includes('/collects/video/list/')) {
            if (globals.__favoriteHold && cursor === '9007199254740993977')
              await new Promise<void>((resolve) => {
                globals.__releaseFavorite = resolve
              })
            const first = parameters.get('collects_id') === '9007199254740993999'
            body = {
              status_code: 0,
              aweme_list: items(first ? (cursor === '0' ? [0] : [1]) : [2]),
              cursor: first && cursor === '0' ? '9007199254740993977' : '0',
              has_more: first && cursor === '0' ? 1 : 0
            }
            if (globals.__favoriteNestedNew) {
              if (first && cursor === '0')
                (body as any).aweme_list.unshift({ aweme_id: '7381234567890999999', desc: '新增收藏' })
              if (!first)
                // A work already in All Favorites was added to another folder from Douyin.
                (body as any).aweme_list = items([0])
            }
            if (globals.__favoriteBrokenFolder && first) body = { status_code: 0, cursor: '9', has_more: 1 }
            if (globals.__favoriteBadRows && first && cursor !== '0') (body as any).aweme_list.push(null)
            if (globals.__favoriteNullTerminals && !first)
              body = {
                status_code: 0,
                cursor: '0',
                has_more: 0,
                ...(parameters.get('collects_id') === '8' ? { aweme_list: null } : {})
              }
          } else if (globals.__favoriteNullTerminals)
            body = {
              status_code: 0,
              collects_list: [
                { collects_id: '9007199254740993999', collects_name: '旅行', aweme_count: 2 },
                { collects_id: '8', collects_name: '空收藏夹', aweme_count: 0 },
                { collects_id: '9', collects_name: '另一个空收藏夹', aweme_count: 0 }
              ],
              cursor: '0',
              has_more: 0
            }
          else if (globals.__favoriteWriteFixture)
            body = {
              status_code: 0,
              collects_list: [
                {
                  collects_id_str: '9007199254740993999',
                  collects_name: '旅行',
                  total_number: 12,
                  status: 0
                },
                { collects_id_str: '8', collects_name: '音乐', total_number: 0, status: 1 },
                ...(globals.__favoriteCreatedFolders ?? [])
              ],
              cursor: '0',
              has_more: 0
            }
          else
            body = {
              status_code: 0,
              collects_list:
                cursor === '0'
                  ? [{ collects_id: '9007199254740993999', collects_name: '旅行', aweme_count: 2 }]
                  : [{ collects_id: '8', collects_name: '音乐', aweme_count: 1 }],
              cursor: cursor === '0' ? '9' : '0',
              has_more: cursor === '0' ? 1 : 0
            }
        } else if (url.pathname.includes('/aweme/detail/')) {
          const detailId = url.searchParams.get('aweme_id') ?? workId
          const failure = (globalThis as any).__mylikeDetailFailures?.[detailId]
          if (failure === 'confirmed') return Response.json({ status_code: 2053 })
          if (failure === 'unknown') return Response.json({ status_code: 0, aweme_detail: null })
          if (failure === 'verify')
            return Response.json({ status_code: 8, status_msg: 'verification required' })
          if ((globalThis as any).__mylikeHoldDetailOnce === detailId) {
            ;(globalThis as any).__mylikeHoldDetailOnce = null
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__releaseHeldDetail = resolve
            })
          }
          if ((globalThis as any).__mylikeDelayDetail === detailId)
            await new Promise((resolve) =>
              setTimeout(resolve, (globalThis as any).__mylikeDetailDelayMs ?? 2000)
            )
          body = {
            status_code: 0,
            aweme_detail: {
              aweme_id: detailId,
              user_digged: (globalThis as any).__mylikeDiggState?.[detailId],
              collect_stat: (globalThis as any).__favoriteCollectedWorks?.includes(detailId) ? 1 : 0,
              desc: '测试视频：喜欢的日常',
              create_time: 1_700_000_000,
              author: { nickname: '测试作者' },
              video: {
                cover: { url_list: [(globalThis as any).__mylikeCoverUrls?.[detailId]].filter(Boolean) },
                play_addr_h264: { url_list: [`https://fixture.douyinvod.com/video-${detailId}.mp4`] }
              },
              ...((globalThis as any).__mylikeGallery
                ? {
                    images: (globalThis as any).__mylikeGalleryPhotoFiles?.[detailId]?.map(
                      (file: string) => ({
                        url_list: ['https://fixture.douyinpic.com/' + file]
                      })
                    ) ?? [
                      {
                        url_list: [
                          (globalThis as any).__mylikeMissingPhoto
                            ? 'https://fixture.douyinpic.com/missing.svg'
                            : 'https://fixture.douyinpic.com/1.svg'
                        ],
                        video: (globalThis as any).__mylikeStaticGallery
                          ? undefined
                          : { play_addr: { url_list: ['https://fixture.douyinvod.com/live.mp4'] } }
                      },
                      { url_list: ['https://fixture.douyinpic.com/2.svg'] }
                    ],
                    music: { play_url: { url_list: ['https://sf11-cdn-tos.douyinstatic.com/music.mp4'] } }
                  }
                : {})
            }
          }
          if ((globalThis as any).__favoriteUnavailableDetail === detailId)
            body = {
              status_code: 0,
              aweme_detail: null,
              filter_detail: { aweme_id: detailId, filter_reason: 'core_dep', detail_msg: '' }
            }
          if ((globalThis as any).__favoriteWithheldDetail === detailId)
            body = { status_code: 0, aweme_detail: null }
        } else if (
          ['/aweme/collect/', '/collects/video/move/', '/collects/maintain/'].some((path) =>
            url.pathname.includes(path)
          )
        ) {
          const globals = globalThis as any
          const form = new URLSearchParams(await request.text())
          const operation = url.pathname.includes('/aweme/collect/')
            ? form.get('action') === '0'
              ? 'favoriteRemove'
              : 'favoriteAdd'
            : url.pathname.includes('/video/move/')
              ? 'favoriteFolderAdd'
              : 'favoriteFolderCreate'
          ;(globals.__favoriteWrites ??= []).push({
            operation,
            method: request.method,
            params: Object.fromEntries(url.searchParams),
            body: Object.fromEntries(form)
          })
          if (globals.__favoriteWriteFailure === operation) return new Response('')
          if (globals.__favoriteWriteHold === operation)
            await new Promise<void>((resolve) => {
              globals.__releaseFavoriteWrite = resolve
            })
          if (operation === 'favoriteAdd')
            (globals.__favoriteCollectedWorks ??= []).push(form.get('aweme_id'))
          if (operation === 'favoriteRemove')
            globals.__favoriteCollectedWorks = (globals.__favoriteCollectedWorks ?? []).filter(
              (id: string) => id !== form.get('aweme_id')
            )
          body = { status_code: 0 }
          if (operation === 'favoriteFolderCreate') {
            const folder = {
              collects_id_str: '9',
              collects_name: url.searchParams.get('collects_name'),
              total_number: 0,
              status: url.searchParams.get('secret') === '1' ? 0 : 1
            }
            ;(globals.__favoriteCreatedFolders ??= []).push(folder)
            body = { status_code: 0, collects_info: folder }
          }
        } else if (url.pathname.includes('/commit/item/digg/')) {
          const globals = globalThis as any
          const form = new URLSearchParams(await request.text())
          if (globals.__mylikeDiggState) {
            ;(globals.__mylikeDiggWrites ??= []).push(Object.fromEntries(form))
            globals.__mylikeDiggState[form.get('aweme_id')!] = Number(form.get('type'))
            if (globals.__mylikeUncertainLike && form.get('type') === '1') return new Response('')
          }
          ;(globalThis as any).__mylikeUnlikeCount = ((globalThis as any).__mylikeUnlikeCount ?? 0) + 1
          ;(globalThis as any).__mylikeUnlikeBody = form.toString()
          if ((globalThis as any).__mylikeHoldUnlike)
            await new Promise<void>((resolve) => {
              ;(globalThis as any).__mylikeReleaseUnlike = resolve
            })
          body = { status_code: 0 }
        } else return new Response('not found', { status: 404 })
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
      })
    },
    { accountId, slow, workId }
  )
}

async function installMedia(portrait = false) {
  const video = Array.from(
    readFileSync(join(process.cwd(), 'tests/fixtures', portrait ? 'portrait.webm' : 'flower.mp4'))
  )
  await app.evaluate(
    async ({ session }, { bytes, portrait }) => {
      const data = new Uint8Array(bytes)
      await session.fromPartition('persist:mylike-ui').protocol.handle('https', async (request) => {
        ;((globalThis as any).__mediaRequests ??= []).push(request.url)
        const delay = (globalThis as any).__mediaResponseDelayMs ?? 0
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (request.url.endsWith('/comment-sticker.gif')) {
          // Two-frame red/blue GIF. The first CDN candidate returns 404.
          return new Response(
            new Uint8Array(
              Buffer.from(
                'R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQADAAAACwAAAAAAQABAAACAkQBACH5BAAMAAAALAAAAAABAAEAAAICTAEAOw==',
                'base64'
              )
            ),
            { headers: { 'content-type': 'image/gif' } }
          )
        }
        if (new URL(request.url).pathname.includes('/expired-cover-'))
          return new Response('', { status: 403 })
        if (request.url.endsWith('/missing.svg')) return new Response('', { status: 404 })
        if (
          (globalThis as any).__mylikeHeldImage &&
          request.url.endsWith((globalThis as any).__mylikeHeldImage)
        )
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__mylikeReleaseImage = resolve
          })
        if (request.url.endsWith('.svg'))
          return new Response(
            portrait
              ? '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><rect width="1080" height="1920" fill="#152035"/><rect x="20" y="20" width="1040" height="1880" fill="none" stroke="#ff6683" stroke-width="16"/><circle cx="540" cy="960" r="300" fill="none" stroke="#6fd9c7" stroke-width="16"/></svg>'
              : '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960"><rect width="640" height="960" fill="#d4b8b1"/></svg>',
            { headers: { 'content-type': 'image/svg+xml' } }
          )
        const range = request.headers.get('range'),
          match = range?.match(/^bytes=(\d*)-(\d*)$/)
        const headers: Record<string, string> = {
          'content-type': portrait ? 'video/webm' : 'video/mp4',
          'accept-ranges': 'bytes'
        }
        if (!match) {
          headers['content-length'] = String(data.length)
          return new Response(data, { headers })
        }
        const start = match[1] ? Number(match[1]) : Math.max(0, data.length - Number(match[2])),
          end = match[2] && match[1] ? Math.min(data.length - 1, Number(match[2])) : data.length - 1
        if (start > end || start >= data.length)
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${data.length}` } })
        headers['content-range'] = `bytes ${start}-${end}/${data.length}`
        headers['content-length'] = String(end - start + 1)
        return new Response(data.slice(start, end + 1), { status: 206, headers })
      })
    },
    { bytes: video, portrait }
  )
}

async function prepareQueue(count = 3, gallery = false, portrait = false, caption = '') {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia(portrait)
  const ids = Array.from({ length: count }, (_, i) => String(BigInt(workId) + BigInt(i)))
  await app.evaluate(
    (_electron, { ids, gallery, caption }) => {
      ;(globalThis as any).__mylikeQueueWorks = ids
      ;(globalThis as any).__mylikeGallery = gallery
      ;(globalThis as any).__mylikeLongCaption = caption
    },
    { ids, gallery, caption }
  )
  expect((await collectFixture(accountId)).ok).toBe(true)
  await expect(page.locator('.list-caption')).toContainText(`${count} 条内容`)
  return { accountId, ids }
}

async function startSelectedShuffle() {
  await page.getByRole('button', { name: '随机播放所选', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '随机播放', exact: true })
  await dialog.getByRole('button', { name: '开始播放', exact: true }).click()
}
async function readyVideo(expectedIndex?: number) {
  // A click can finish before queue IPC does. Match the intended track, rendered
  // queue position and decoded metadata together; an old ready video is insufficient.
  await expect
    .poll(
      async () => {
        const queue = (await invoke('snapshot')).data.playback as QueueState | null
        if (!queue || (expectedIndex !== undefined && queue.index !== expectedIndex)) return false
        return page.evaluate(({ index, total, work }) => {
          const videos = document.querySelectorAll('video'),
            video = videos[0]
          return (
            videos.length === 1 &&
            !!video &&
            document.querySelector('.player-queue-position')?.textContent === `${index + 1} / ${total}` &&
            (video.getAttribute('src') === `https://fixture.douyinvod.com/video-${work.id}.mp4` ||
              video.getAttribute('src') === 'https://fixture.douyinvod.com/live.mp4') &&
            video.readyState >= 2 &&
            Number.isFinite(video.duration) &&
            video.duration > 0 &&
            video.videoWidth > 0 &&
            video.videoHeight > 0
          )
        }, queue)
      },
      { message: `Expected decoded video for queue index ${expectedIndex ?? 'current'}` }
    )
    .toBe(true)
}
async function seekVideo(position: number | { fromEnd: number }, play = false) {
  // Recheck metadata and seek in one renderer operation, avoiding a remount
  // between the ready check and currentTime assignment (duration would be NaN).
  await expect
    .poll(() =>
      page.locator('video').evaluateAll(
        (nodes, { position, play }) => {
          const video = nodes[0] as HTMLVideoElement | undefined
          if (
            nodes.length !== 1 ||
            !video ||
            video.readyState < 2 ||
            !Number.isFinite(video.duration) ||
            video.duration <= 0
          )
            return false
          video.currentTime = typeof position === 'number' ? position : video.duration - position.fromEnd
          if (play) void video.play()
          return true
        },
        { position, play }
      )
    )
    .toBe(true)
}
async function changeVideo(action: () => Promise<unknown>, expectedIndex: number) {
  const previous = await page.locator('video').elementHandle()
  expect(previous).not.toBeNull()
  try {
    await action()
    await expect.poll(() => previous!.evaluate((node) => !node.isConnected)).toBe(true)
    await readyVideo(expectedIndex)
  } finally {
    await previous?.dispose()
  }
}
async function delayPlaybackTransitions() {
  // Exercise both gaps deterministically: backend queue committed while the UI
  // still shows the old clip, and the new clip mounted before metadata arrives.
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    if (!handler) throw new Error('Missing test IPC handler')
    ;(globalThis as any).__mediaResponseDelayMs = 250
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command, input) => {
      const result = await handler(event, command, input)
      if (['queueMove', 'queueEnd', 'queueReplay'].includes(command))
        await new Promise((resolve) => setTimeout(resolve, 750))
      return result
    })
  }, CHANNEL)
}

async function prepareScrollableLibrary(splitTypes = false) {
  const { accountId, ids } = await prepareQueue(145)
  await app.evaluate(
    ({ app }, { accountId, ids, splitTypes }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      try {
        db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;')
        db.prepare(
          'INSERT INTO saved_items SELECT accountId,workId,firstSeen FROM account_items WHERE accountId=?'
        ).run(accountId)
        const folder = db.prepare('INSERT INTO saved_folders VALUES(?,?,?,?,?)')
        folder.run(accountId, '9007199254740993999', '大收藏夹', 125, 'scroll-fixture')
        folder.run(accountId, '9007199254740993988', '小收藏夹', 7, 'scroll-fixture')
        const member = db.prepare('INSERT INTO saved_members VALUES(?,?,?,?)')
        for (const [index, id] of ids.entries()) {
          if (index < 125) member.run(accountId, '9007199254740993999', id, 'scroll-fixture')
          if (index < 7) member.run(accountId, '9007199254740993988', id, 'scroll-fixture')
          if (splitTypes && index % 2) db.prepare("UPDATE works SET mediaType='gallery' WHERE id=?").run(id)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        db.close()
      }
    },
    { accountId, ids, splitTypes }
  )
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      ;(globalThis as any).__libraryQueries = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (command !== 'query' || input?.accountId !== accountId) return handler(event, command, input)
        const row = { ...input, source: input.source ?? 'likes' }
        ;(globalThis as any).__libraryQueries.push(row)
        if (input.offset > 0 && (globalThis as any).__failLibraryMore)
          return { ok: false, error: { code: 'READ_FAILED', message: '受控下一页读取失败' } }
        const response = await handler(event, command, input)
        if (response.ok) row.ids = response.data.items.map((work: { id: string }) => work.id)
        if (input.mediaType === 'gallery' && (globalThis as any).__holdFilter)
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseFilter = resolve
          })
        if (
          input.offset === 100 &&
          row.source === 'likes' &&
          input.mediaType === 'all' &&
          (globalThis as any).__holdLibraryMore
        )
          await new Promise<void>((resolve) => {
            ;(globalThis as any).__releaseLibraryPage = resolve
          })
        return response
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await expect(page.locator('.work-card').first()).toBeVisible()
  return { accountId, ids }
}

async function scrollLibraryToEnd() {
  await page.locator('.library-scroll').evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
}

test.beforeEach(async () => {
  profile = mkdtempSync(join(tmpdir(), 'mylike-e2e-'))
  await launch()
})
test.afterEach(async () => {
  await app?.close().catch(() => {})
  if (dirname(resolve(profile)) !== resolve(tmpdir()) || !basename(profile).startsWith('mylike-e2e-'))
    throw new Error('Unsafe test profile cleanup')
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('creates an isolated SQLite profile, persists accounts and theme, and loads without Node in UI', async ({}, info) => {
  if (process.env.MYLIKE_EXECUTABLE) {
    const packaged = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      return {
        locales: fs.readdirSync(join(process.resourcesPath, '..', 'locales')).sort(),
        archive: fs.readdirSync(app.getAppPath()),
        notices: fs.readdirSync(join(process.resourcesPath, 'legal'))
      }
    })
    expect(packaged.locales).toEqual(['en-US.pak', 'zh-CN.pak', 'zh-TW.pak'])
    expect(packaged.archive).not.toContain('node_modules')
    expect(packaged.notices).toContain('THIRD-PARTY-NOTICES.txt')
  }
  const accountId = await addAccount()
  expect((await invoke('snapshot')).data.version).toBe(version)
  await screenshot(info.outputPath('library-dark.png'))
  expect(await page.evaluate(() => typeof (window as any).require)).toBe('undefined')
  expect(
    await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state)
  ).toBe('denied')
  expect((await invoke('diagnostics')).data.sqlite).toMatch(/^3\./)
  await page.getByRole('button', { name: '切换主题' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await screenshot(info.outputPath('library-light.png'))
  console.log('Initial runtime metrics:', JSON.stringify((await invoke('diagnostics')).data))
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toContainText('我的测试账号')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('executes main-world requests in a hidden account session, saves pages and continues with the exact cursor', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  await page.getByText('诊断与运行记录', { exact: true }).click()
  expect((await collectFixture(accountId, false)).ok).toBe(true)
  const calls = await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])
  const likes = calls.filter((value) => value.includes('/aweme/favorite/')).map((value) => new URL(value))
  expect(likes.map((url) => url.searchParams.get('max_cursor'))).toEqual([
    '0',
    '7381234567890123457',
    '7381234567890123459',
    '7381234567890123459' // confirm the empty tail before committing
  ])
  expect(likes.every((url) => url.searchParams.get('_fixture_sdk') === 'page-main-world')).toBe(true)
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .filter((win) => win.webContents.getURL().startsWith('https://www.douyin.com/'))
        .map((win) => win.isVisible())
    )
  ).toEqual([false])
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('button', { name: /测试视频：喜欢的日常/ })).toBeVisible()
  await screenshot(info.outputPath('library-with-content.png'))
  await installMedia()
  await page.getByRole('button', { name: /测试视频：喜欢的日常/ }).click()
  await expect(page.getByRole('region', { name: '播放器' })).toBeVisible()
  await expect
    .poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await screenshot(info.outputPath('player.png'))
  await page.getByRole('button', { name: '返回内容库' }).click()
  await expect(page.locator('video')).toHaveCount(0)
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  await app.close()
  await launch()
  expect((await invoke('query', { accountId })).data.items[0].id).toBe(workId)
})

test('rejects hostile command parameters and calls from another renderer', async () => {
  const accountId = await addAccount()
  const result = await invoke('media', { accountId, workId: "');process.exit();//" })
  expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  const preload = join(await app.evaluate(({ app }) => app.getAppPath()), 'out/preload/index.cjs')
  const foreign = await app.evaluate(async ({ BrowserWindow }, preload) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    try {
      await win.loadURL('data:text/html,<html><body>untrusted</body></html>')
      return await win.webContents.executeJavaScript("window.mylike.invoke('snapshot', {})")
    } finally {
      win.destroy()
    }
  }, preload)
  expect(foreign).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
})

test('automatically collects, pauses, restores its task after restart and plays during collection', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLongCollection = true
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.pages).toBeGreaterThanOrEqual(1)
  expect(await invoke('clearCache', {})).toMatchObject({ ok: false, error: { code: 'BUSY' } })
  expect((await invoke('snapshot')).data.collection.status).toBe('running')
  await page
    .getByRole('button', { name: /测试视频：喜欢的日常/ })
    .first()
    .click()
  await expect.poll(async () => page.locator('video').count()).toBe(1)
  await expect
    .poll(() => page.locator('video').evaluate((video) => (video as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: '返回内容库' }).click()
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务', exact: true })
    .getByRole('button', { name: '停止', exact: true })
    .click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('stopped')
  const paused = (await invoke('snapshot')).data.collection
  await screenshot(info.outputPath('collection-paused.png'))
  expect(paused.pages).toBeGreaterThanOrEqual(1)
  expect((await invoke('query', { accountId })).data.total).toBe(paused.added)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: paused.id,
    status: 'stopped',
    pages: paused.pages,
    cursor: paused.cursor
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeEndCollection = true
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务' })
    .getByRole('button', { name: '向下采集', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 20000 })
    .toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    pages: paused.pages + 1,
    added: paused.added,
    received: paused.received
  })
  await expect(page.getByRole('region', { name: '自动采集任务' })).toContainText('已完成')
})

test('recovers the committed collection cursor after a forced process exit and waits for explicit resume', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  const cursor = '7381234567890123457'
  await app.evaluate((_electron, cursor) => {
    ;(globalThis as any).__mylikeHoldLikesAt = cursor
  }, cursor)
  const start = await invoke('collectionStart', { accountId, mode: 'update' })
  expect(start.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseLikes)).toBe(true)
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 1, cursor, status: 'running' })
  await terminateApp(app, profile)
  await launch()
  await installPlatform(accountId)
  expect((await invoke('snapshot')).data).toMatchObject({
    busy: false,
    collection: { id: start.data.id, pages: 1, cursor, status: 'paused', errorCode: 'INTERRUPTED' },
    engine: { status: 'stopped' }
  })
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(await app.evaluate(() => (globalThis as any).__mylikeTestCalls.length)).toBe(0)
  expect((await invoke('collectionControl', { accountId, taskId: start.data.id, action: 'resume' })).ok).toBe(
    true
  )
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 3, received: 2, added: 1 })
  const firstCursor = await app.evaluate(() => {
    const likes = ((globalThis as any).__mylikeTestCalls as string[]).find((url) =>
      url.includes('/aweme/favorite/')
    )!
    return new URL(likes).searchParams.get('max_cursor')
  })
  expect(firstCursor).toBe(cursor)
})

test('pauses with an engine crash reason and resumes collection from its committed cursor', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  const cursor = '7381234567890123457'
  await app.evaluate((_electron, cursor) => {
    ;(globalThis as any).__mylikeHoldLikesAt = cursor
  }, cursor)
  const start = await invoke('collectionStart', { accountId, mode: 'update' })
  expect(start.ok).toBe(true)
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseLikes)).toBe(true)
  await app.evaluate(async ({ BrowserWindow, session }, accountId) => {
    const partition = session.fromPartition(`persist:mylike-${accountId}`)
    const engine = BrowserWindow.getAllWindows().find((win) => win.webContents.session === partition)!
    await new Promise<void>((resolve) => {
      engine.webContents.once('render-process-gone', () => resolve())
      engine.webContents.forcefullyCrashRenderer()
    })
  }, accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('paused')
  expect((await invoke('snapshot')).data).toMatchObject({
    busy: false,
    collection: { pages: 1, cursor, errorCode: 'BROWSER_CRASHED' },
    engine: { status: 'failed' }
  })
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  await app.evaluate(({ BrowserWindow, session }, accountId) => {
    const partition = session.fromPartition(`persist:mylike-${accountId}`)
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === partition)!
      .close()
  }, accountId)
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  await app.evaluate(() => {
    delete (globalThis as any).__mylikeHoldLikesAt
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await expect(card).not.toContainText(/BROWSER_CRASHED|SDK|ERR_|断点|游标/)
  await expect(card.getByRole('button', { name: '打开抖音窗口', exact: true })).toHaveCount(0)
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: start.data.id,
    pages: 3,
    received: 2,
    added: 1,
    errorCode: null
  })
  await expect(card.locator('.task-badge')).toHaveText('已完成')
})

test('stops an in-flight request without binding identity or advancing the cursor', async () => {
  const accountId = await addAccount()
  const other = (await invoke('createAccount', { name: '另一个测试账号' })).data.id
  expect((await invoke('switchAccount', { accountId })).ok).toBe(true)
  await installPlatform(accountId, 'identity')
  const request = invoke('probe', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(true)
  await expect
    .poll(async () =>
      (await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])).some((value) =>
        value.includes('/profile/self/')
      )
    )
    .toBe(true)
  expect(await invoke('switchAccount', { accountId: other })).toMatchObject({
    ok: false,
    error: { code: 'BUSY' }
  })
  await invoke('stopRequest')
  expect(await request).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  const state = (await invoke('snapshot')).data
  expect(state.busy).toBe(false)
  expect(state.accounts[0].remoteId).toBeNull()
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  expect((await invoke('switchAccount', { accountId: other })).ok).toBe(true)
  expect((await invoke('snapshot')).data.activeAccountId).toBe(other)
})

test('opens the login window when identity is missing and persists a rate-limit pause without retrying', async () => {
  test.setTimeout(testTimeout(120000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  // A cold engine may take 35s to initialize plus one bounded identity request.
  await expect
    .poll(
      async () => {
        const state = (await invoke('snapshot')).data
        return { error: state.collection?.errorCode, engine: state.engine.status }
      },
      { timeout: 50000 }
    )
    .toMatchObject({ error: 'AUTH_REQUIRED' })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBeNull()
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  expect((await invoke('snapshot')).data.accessChecks).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
    ;(globalThis as any).__mylikeRateLimited = true
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  expect((await invoke('snapshot')).data).toMatchObject({
    collection: { id: task.id, status: 'paused', errorCode: 'AUTH_REQUIRED' },
    accessChecks: expect.arrayContaining([expect.objectContaining({ accountId, operation: 'self' })])
  })
  await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeEnabled()
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.errorCode).toBe('RATE_LIMITED')
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBeNull()
  const calls = await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[])
  expect(calls.filter((url) => url.includes('/aweme/favorite/'))).toHaveLength(1)
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    id: task.id,
    status: 'paused',
    errorCode: 'RATE_LIMITED',
    pages: 0,
    cursor: '0'
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 20000 })
    .toBe('completed')
})

test('stops while the page is loading before issuing any identity request', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const request = invoke('probe', { accountId })
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage)).toBe('function')
  await invoke('stopRequest')
  expect(await request).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  expect((await invoke('snapshot')).data.busy).toBe(false)
  await app.evaluate(() => (globalThis as any).__mylikeReleasePage())
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  expect(await app.evaluate(() => (globalThis as any).__mylikeTestCalls)).toEqual([
    'https://www.douyin.com/user/self?showTab=like'
  ])
  expect((await invoke('snapshot')).data.accounts[0].remoteId).toBeNull()
})

test('keeps gallery music while changing slides and releases media when leaving playback', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeGallery = true
  })
  expect((await collectFixture(accountId)).ok).toBe(true)
  await page.getByRole('button', { name: /测试视频：喜欢的日常/ }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await expect
    .poll(() => page.locator('audio').evaluate((node) => (node as HTMLAudioElement).readyState))
    .toBeGreaterThanOrEqual(2)
  await page.evaluate(() => {
    ;(window as any).__mediaBeforeExit = [...document.querySelectorAll('video, audio')]
  })
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await expect(page.locator('video')).toHaveCount(0)
  await expect(page.locator('audio')).toHaveAttribute(
    'src',
    'https://sf11-cdn-tos.douyinstatic.com/music.mp4'
  )
  expect(
    await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).readyState)
  ).toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: '返回内容库' }).click()
  await expect(page.locator('video, audio')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__mediaBeforeExit.every(
          (node: HTMLMediaElement) => !node.isConnected && node.paused && !node.hasAttribute('src')
        )
      )
    )
    .toBe(true)
})

test('releases and recreates the engine while keeping account cookies across app restart', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(async ({ session }, accountId) => {
    await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
      url: 'https://www.douyin.com/',
      name: 'mylike_fixture_login',
      value: 'controlled-session-only',
      secure: true,
      httpOnly: true,
      expirationDate: Math.floor(Date.now() / 1000) + 3600
    })
  }, accountId)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  const engineId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith('https://www.douyin.com/')
      )!.id
  )
  expect((await invoke('clearCache', {})).ok).toBe(true)
  expect((await invoke('switchAccount', { accountId })).ok).toBe(true)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  expect(
    await app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) =>
          win.webContents.getURL().startsWith('https://www.douyin.com/')
        ).length
    )
  ).toBe(0)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  expect(
    await app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().find((win) =>
          win.webContents.getURL().startsWith('https://www.douyin.com/')
        )!.id
    )
  ).not.toBe(engineId)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
  expect(
    await app.evaluate(async ({ session }, accountId) => {
      const cookies = await session
        .fromPartition(`persist:mylike-${accountId}`)
        .cookies.get({ name: 'mylike_fixture_login' })
      return cookies.some((cookie) => cookie.value === 'controlled-session-only')
    }, accountId)
  ).toBe(true)
  await installPlatform(accountId)
  expect((await invoke('probe', { accountId })).ok).toBe(true)
})

test('retries a page navigation during collection without treating it as a user stop', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('https://www.douyin.com/'))!
      .webContents.reload()
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 25000 })
    .toBe('completed')
  expect((await invoke('snapshot')).data.collection).toMatchObject({ pages: 3, added: 1, errorCode: null })
})

test('keeps a 50k library virtualized and saves the complete selection to the local library', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const accountId = await addAccount(),
    other = (await invoke('createAccount', { name: '隔离测试账号' })).data.id
  await invoke('switchAccount', { accountId })
  await app.evaluate(
    async ({ app }, { accountId, other }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite'),
        { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;')
      try {
        const work = db.prepare('INSERT INTO works VALUES(?,?,?,?,?,?,?)'),
          member = db.prepare('INSERT INTO account_items(accountId,workId,firstSeen) VALUES(?,?,?)')
        for (let i = 0; i < 50000; i++) {
          const id = String(8000000000000000n + BigInt(i))
          work.run(
            id,
            `第 ${i} 条 · ${i % 10 === 0 ? '旅行' : '日常'}`,
            '示例作者',
            +new Date(2024, i % 12, 1) / 1000,
            null,
            i % 2 ? 'gallery' : 'video',
            0
          )
          member.run(accountId, id, i)
        }
        member.run(other, '8000000000000000', 0)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        db.close()
      }
    },
    { accountId, other }
  )
  const firstQueryStart = performance.now()
  expect((await invoke('query', { accountId })).data.total).toBe(50000)
  console.log('50k first worker + IPC query ms:', Math.round(performance.now() - firstQueryStart))
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  expect(await page.locator('.work-card').count()).toBeLessThan(100)
  const durations: number[] = []
  for (let i = 0; i < 20; i++) {
    const begin = performance.now()
    expect(
      (
        await invoke('query', {
          accountId,
          search: i % 2 ? '旅行' : '',
          sort: i % 2 ? 'collected' : 'published'
        })
      ).ok
    ).toBe(true)
    durations.push(performance.now() - begin)
  }
  console.log('50k worker + IPC query p95 ms:', Math.round(durations.sort((a, b) => a - b)[18]!))
  await chooseOption('月份筛选', '2 月')
  await expect(page.locator('.list-caption')).toContainText('4167 条内容')
  await chooseOption('月份筛选', '全部月份')
  await expect(page.getByLabel('内容排序')).toHaveCount(0)
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await expect(page.getByText('已选 50000 条', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '取消抖音点赞', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '取消抖音点赞', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '取消抖音点赞', exact: true })
  await expect(confirmation).toContainText('取消 100 条作品')
  const warning = confirmation.getByText('单轮最多只取消前100条，超出部分请稍后开启下轮')
  await expect(warning).toHaveCSS('font-size', '15px')
  await expect(warning).toHaveCSS('font-weight', '700')
  await expect(warning).toHaveCSS('color', 'rgb(255, 101, 101)')
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await installPlatform(accountId)
  expect((await collectFixture(accountId)).ok).toBe(true)
  await expect(page.getByText('内容有更新，退出选择后刷新。')).toBeVisible()
  await expect(page.getByText('已选 50000 条', { exact: true })).toBeVisible()
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  const frozenHeight = await page
    .locator('.virtual-grid')
    .evaluate((node) => node.getBoundingClientRect().height)
  await scrollLibraryToEnd()
  const pager = page.getByRole('form', { name: '内容分页' })
  await expect(pager).toBeInViewport()
  await expect(pager.getByRole('spinbutton', { name: '页码' })).toHaveValue('1')
  await expect(page.getByText('已选 50000 条', { exact: true })).toBeVisible()
  expect(await page.locator('.virtual-grid').evaluate((node) => node.getBoundingClientRect().height)).toBe(
    frozenHeight
  )
  await screenshot(info.outputPath('library-selection-50k.png'))
  await page.getByRole('button', { name: '加入本地库', exact: true }).click()
  const save = page.getByRole('dialog', { name: '加入本地库', exact: true })
  await save.getByRole('button', { name: '新建', exact: true }).click()
  await save.getByRole('textbox', { name: '本地文件夹名称' }).fill('整库抽样')
  await save.getByRole('button', { name: '保存', exact: true }).click()
  await expect(save).toHaveCount(0)
  await page.getByRole('button', { name: '本地库', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
  expect((await invoke('query', { accountId: other, source: 'local' })).data.total).toBe(50000)
  await invoke('switchAccount', { accountId: other })
  await expect(page.locator('.list-caption')).toContainText('50000 条内容')
})

test('persists playback position and preferences across restart and suppresses resume after natural completion', async () => {
  test.setTimeout(testTimeout(60000))
  const { accountId } = await prepareQueue(1)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('自动连播').uncheck()
  await chooseOption('播放 / 暂停快捷键', 'K')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('KeyK')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.keyboard.press('k')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  await page.getByLabel('音量').focus()
  await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: '倍速', exact: true }).click()
  await page.getByRole('menuitemradio', { name: '1.5x', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBeCloseTo(0.75)
  await seekVideo(2.25)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeCloseTo(2.25, 1)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toBeVisible()
  const saved = (await invoke('snapshot')).data.playback
  expect(saved.position.seconds).toBeCloseTo(2.25, 1)
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始回看', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '继续播放', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toBeVisible()
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data).toMatchObject({
    activeAccountId: accountId,
    playback: { queueId: saved.queueId, index: 0, completed: false },
    playbackPreferences: { volume: 0.75, speed: 1.5 }
  })
  expect((await invoke('snapshot')).data.playback.position.seconds).toBeCloseTo(2.25, 1)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await installPlatform(accountId)
  await installMedia()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(2)
  // Pause through the configured shortcut before the short fixture can finish
  // while navigation is animating; pause-button interaction is covered separately.
  await page.keyboard.press('k')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(true)
  await seekVideo(2.75)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).seeking))
    .toBe(false)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playback.position.seconds).toBeCloseTo(2.75, 1)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: true } })
  await installPlatform(accountId)
  await installMedia()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo()
  await seekVideo({ fromEnd: 0.1 }, true)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.completed).toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toHaveCount(0)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playback.completed).toBe(true)
  await expect(page.getByRole('button', { name: '继续回看', exact: true })).toHaveCount(0)
})

test('keeps ten recent media details including the next video without extending their two-minute lifetime', async () => {
  test.setTimeout(testTimeout(90000))
  const { ids } = await prepareQueue(11)
  const order = ids.toReversed()
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  const details = () =>
    app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/detail/'))
        .map((url) => new URL(url).searchParams.get('aweme_id'))
    )
  const fixedTime = Date.now()
  const clock = (elapsed: number) =>
    page.evaluate((now) => {
      Date.now = () => now
    }, fixedTime + elapsed)
  await clock(0)
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const jump = (index: number) =>
    changeVideo(
      () => page.getByRole('button', { name: `播放队列第 ${index + 1} 条`, exact: true }).click(),
      index
    )
  // Wait for each prefetch to reach the media loader before jumping away.
  for (const index of [0, 2, 4, 6, 8]) {
    if (index) await jump(index)
    await expect
      .poll(() =>
        app.evaluate(
          (_electron, id) =>
            ((globalThis as any).__mediaRequests ?? []).includes(
              `https://fixture.douyinvod.com/video-${id}.mp4`
            ),
          order[index + 1]!
        )
      )
      .toBe(true)
    expect(await details()).toEqual(order.slice(0, index + 2))
  }
  await clock(119_999)
  await jump(0)
  await jump(10)
  await jump(0)
  expect(await details()).toEqual(order)
  // The first two were just used, so admitting the eleventh evicted the third.
  await jump(1)
  await expect.poll(details).toEqual([...order, order[2]])
  await clock(120_000)
  await jump(0)
  await expect.poll(details).toEqual([...order, order[2], order[0], order[1]])
})

test('promotes the pending next-item prefetch without cancelling or repeating its detail request', async () => {
  const { ids } = await prepareQueue(3)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeHoldDetailOnce = id
  }, ids[1]!)
  await page.locator('.work-card').first().click()
  await readyVideo()
  const count = () =>
    app.evaluate(
      (_electron, id) =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter(
          (url) => url.includes('/aweme/detail/') && new URL(url).searchParams.get('aweme_id') === id
        ).length,
      ids[1]!
    )
  await expect.poll(count).toBe(1)
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await expect(page.locator('.player-queue-position')).toHaveText('2 / 3')
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldDetail?.()
  })
  await readyVideo(1)
  expect(await count()).toBe(1)
  await expect(page.getByRole('region', { name: '播放器' })).not.toContainText('暂时无法播放')
})

test('promotes a queued next-item read when advancing while a different media read owns the lane', async () => {
  const { accountId, ids } = await prepareQueue(3)
  const queue = (await invoke('queueCreate', { accountId, source: { type: 'ids', ids }, mode: 'sequence' }))
    .data
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeHoldDetailOnce = id
  }, queue.work.id)
  const first = invoke('media', {
    accountId,
    workId: queue.work.id,
    playback: { queueId: queue.queueId, revision: queue.revision }
  })
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseHeldDetail)).toBe('function')
  const pending = invoke('media', {
    accountId,
    workId: queue.next.id,
    playback: { queueId: queue.queueId, revision: queue.revision }
  })
  await invoke('queueMove', { accountId, queueId: queue.queueId, target: 'next' })
  await app.evaluate(() => {
    ;(globalThis as any).__releaseHeldDetail?.()
  })
  expect((await first).error.code).toBe('CANCELLED')
  expect((await pending).data.work.id).toBe(queue.next.id)
  expect((await invoke('snapshot')).data.playback.work.id).toBe(queue.next.id)
})

test('reuses the decoded next video without a second CDN request and releases detached warmups on exit', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { ids } = await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await app.evaluate(() => {
    ;(globalThis as any).__mediaResponseDelayMs = 900
  })
  await page.evaluate(() => {
    const create = document.createElement.bind(document)
    ;(window as any).__createdVideos = []
    ;(document as any).createElement = (tag: string, ...args: unknown[]) => {
      const node = (create as any)(tag, ...args)
      if (tag === 'video') (window as any).__createdVideos.push(node)
      return node
    }
  })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const source = `https://fixture.douyinvod.com/video-${ids[1]}.mp4`
  await expect
    .poll(() =>
      page.evaluate((source) => {
        const node = (window as any).__createdVideos.find((v: HTMLVideoElement) => v.src === source)
        if (node?.readyState >= 2) (window as any).__preparedNext = node
        return (
          !!node &&
          !node.isConnected &&
          node.paused &&
          node.muted &&
          node.volume === 0 &&
          node.readyState >= 2
        )
      }, source)
    )
    .toBe(true)
  const count = () =>
    app.evaluate(
      (_electron, source) =>
        ((globalThis as any).__mediaRequests as string[]).filter((url) => url === source).length,
      source
    )
  const before = await count()
  // Measure an actual visible compositor, not Chromium's hidden-window frame throttle.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .showInactive()
  })
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  )
  await page.evaluate(() => {
    const node = (window as any).__preparedNext as HTMLVideoElement
    const at = performance.now()
    const observer = new MutationObserver(() => {
      if (!node.isConnected) return
      ;(window as any).__nextFrame = { ready: node.readyState, mountedMs: performance.now() - at }
      node.requestVideoFrameCallback(() => {
        ;(window as any).__nextFrame.paintedMs = performance.now() - at
      })
      observer.disconnect()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    document.querySelector<HTMLButtonElement>('[aria-label="下一条"]')!.click()
  })
  await readyVideo(1)
  await expect.poll(() => page.evaluate(() => (window as any).__nextFrame?.paintedMs ?? 0)).toBeGreaterThan(0)
  const frame = await page.evaluate(() => (window as any).__nextFrame)
  console.log('Prepared next frame:', JSON.stringify(frame))
  expect(frame.ready).toBeGreaterThanOrEqual(2)
  expect(frame.mountedMs).toBeLessThan(process.env.CI ? 750 : 300)
  expect(frame.paintedMs).toBeLessThan(process.env.CI ? 1000 : 400)
  expect(await count()).toBe(before)
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__preparedNext)).toBe(
    true
  )
  expect(
    await page
      .locator('video')
      .evaluate((v) => ({ muted: (v as HTMLVideoElement).muted, volume: (v as HTMLVideoElement).volume }))
  ).toEqual({ muted: false, volume: preferences.volume })
  await screenshot(info.outputPath('prepared-next.png'))
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  // Leaving playback hides the accessible region before IPC flush and unmount.
  // Wait for disposal itself, rather than treating aria-hidden as completion.
  await expect(page.locator('.player-view')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__createdVideos
          .filter((v: HTMLVideoElement) => v.isConnected || !v.paused || v.getAttribute('src'))
          .map((v: HTMLVideoElement) => ({
            src: v.getAttribute('src'),
            paused: v.paused,
            connected: v.isConnected,
            label: v.getAttribute('aria-label'),
            ready: v.readyState
          }))
      )
    )
    .toEqual([])
})

test('keeps source resume banners separate and excludes only actually played works until released', async ({}, info) => {
  test.setTimeout(testTimeout(100000))
  const { accountId } = await prepareCollectedQueue(2)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: '随机播放', exact: true })
  const checkbox = dialog.getByRole('checkbox', { name: '剔除已看' })
  const folders = async () => (await invoke('localFolders', { accountId })).data
  const previous = (await invoke('snapshot')).data.playback
  await expect(button('继续回看')).toHaveCount(0)
  await button('随机播放').click()
  await checkbox.check()
  await expect(dialog.locator('output')).toHaveText('范围内 2 条作品')
  await dialog.getByRole('button', { name: '取消' }).click()
  expect(await folders()).toEqual([])
  await button('随机播放').click()
  await checkbox.check()
  await dialog.getByRole('button', { name: '开始播放' }).click()
  await readyVideo(0)
  await expect.poll(folders).toMatchObject([{ title: '已看', watched: true, count: 1 }])
  const playing = (await invoke('snapshot')).data.playback
  expect(playing.source).toBe('favorites')
  await button('加入本地库').click()
  const picker = page.getByRole('dialog', { name: '加入本地库', exact: true })
  await picker.getByRole('button', { name: '新建' }).click()
  await picker.getByRole('textbox').fill('保留')
  await picker.getByRole('button', { name: '保存', exact: true }).click()
  await expect(picker).toHaveCount(0)
  await button('返回内容库').click()
  await expect(button('继续回看')).toBeVisible()
  await button('喜欢').click()
  await button('随机播放').click()
  await expect(checkbox).toBeChecked()
  await expect(dialog.locator('output')).toHaveText('范围内 1 条作品')
  await expect(dialog.locator('.shuffle-watched label')).toHaveCSS('display', 'flex')
  await screenshot(info.outputPath('shuffle-exclude.png'))
  await dialog.getByRole('button', { name: '取消' }).click()
  await button('继续回看').click()
  await readyVideo(previous.index)
  expect((await invoke('snapshot')).data.playback.queueId).toBe(previous.queueId)
  await button('返回内容库').click()
  await button('收藏').click()
  await button('继续回看').click()
  await readyVideo(0)
  expect((await invoke('snapshot')).data.playback.queueId).toBe(playing.queueId)
  await button('管理本地归类').click()
  await expect(picker.getByText('已加入', { exact: true })).toHaveCount(2)
  await picker.getByRole('checkbox', { name: '已看', exact: true }).check()
  await screenshot(info.outputPath('pick-removed.png'))
  await button('移出所选夹').click()
  await button('确认移除').click()
  await expect(button('管理本地归类')).toBeVisible()
  const after = await invoke('localFolders', { accountId, workId: playing.work.id })
  expect(after.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: '保留', included: true }),
      expect.objectContaining({ title: '已看', included: false })
    ])
  )
  await button('返回内容库').click()
  await button('本地库').click()
  // The random favorite and the resumed like can be different works.
  const remaining = previous.work.id === playing.work.id ? 0 : 1
  await chooseOption('本地文件夹', '已看 · ' + remaining)
  await chooseOption('排序方式', '按观看顺序')
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toBeDisabled()
  await expect(page.getByRole('combobox', { name: '月份筛选' })).toBeDisabled()
  await chooseOption('排序方式', '按发布时间')
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toBeEnabled()
  await button('管理文件夹').click()
  await expect(page.getByText('系统文件夹', { exact: true })).toBeVisible()
  await expect(button('删除 已看')).toHaveCount(0)
  await expect(button('重命名 已看')).toHaveCount(0)
})

test('keeps three shuffle slots through card playback, folding, duplicate resume and explicit replacement', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  await prepareQueue(6)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: '随机播放', exact: true })
  const slots = async () =>
    (await invoke('snapshot')).data.resumePoints.likes as { queueId: string; mode: string }[]
  const start = async () => {
    await button('随机播放').click()
    await dialog.getByRole('button', { name: '开始播放' }).click()
  }
  const leave = async () => {
    await readyVideo(0)
    await button('返回内容库').click()
    await expect(button('继续回看')).toBeVisible()
  }
  await start()
  await leave()
  const original = (await slots())[0]!.queueId
  await page.locator('.work-card').first().click()
  await leave()
  await expect(page.locator('.resume-banner')).toContainText('点播')
  await screenshot(info.outputPath('direct.png'))
  await expect(button('点播')).toHaveAttribute('aria-pressed', 'true')
  await button('随机').click()
  await expect(button('随机队列 1')).toHaveAttribute('aria-pressed', 'true')
  await expect(button('随机队列 2')).toBeDisabled()
  await expect(page.locator('.resume-emblem circle')).toBeVisible()
  await expect(page.locator('.resume-banner')).toContainText('随机')
  await screenshot(info.outputPath('random.png'))
  await button('折叠续播卡片').click()
  await expect(page.locator('.resume-banner.folded')).toBeVisible()
  await button('展开续播卡片').click()
  await start()
  await button('继续原队列').click()
  await leave()
  expect((await slots())[0]!.queueId).toBe(original)
  for (let i = 0; i < 2; i++) {
    await start()
    await button('新建队列').click()
    await leave()
  }
  await expect(button('随机队列 3')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.resume-modes button')).toHaveText(['随机', '点播'])
  await button('随机队列 2').click()
  await expect(button('随机队列 2')).toHaveAttribute('aria-pressed', 'true')
  await button('点播').click()
  await expect(page.locator('.resume-picker')).toHaveCount(0)
  await button('随机').click()
  await screenshot(info.outputPath('four-queues.png'))
  const before = await slots()
  await start()
  await button('新建队列').click()
  await expect(button('确认替换')).toBeDisabled()
  await expect(dialog.locator('.queue-choice')).toHaveCount(3)
  await dialog.locator('.queue-choice').first().click()
  await screenshot(info.outputPath('replace.png'))
  await button('确认替换').click()
  await leave()
  const after = await slots()
  expect(after).toHaveLength(4)
  expect(after.map((q) => q.queueId)).not.toContain(original)
  expect(after.slice(1)).toEqual(before.filter((q) => q.queueId !== original))
  await button('不再提示上次播放').click()
  await button('移除队列').click()
  await expect(button('随机队列 1')).toBeDisabled()
  await expect(button('随机队列 3')).toHaveAttribute('aria-pressed', 'true')
})

test('shuffles an inclusive publication month range from the active library', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareQueue(27)
  await app.evaluate(({ app }, ids) => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
    try {
      const update = db.prepare('UPDATE works SET publishedAt=? WHERE id=?')
      const dates = [
        new Date(2000, 0, 10),
        new Date(2000, 3, 10),
        new Date(2024, 7, 10),
        new Date(2024, 11, 10),
        ...Array.from({ length: 22 }, (_, index) => new Date(2002 + index, 0, 10))
      ]
      for (const [index, id] of ids.entries()) update.run((dates[index]?.getTime() ?? 0) / 1000, id)
    } finally {
      db.close()
    }
  }, ids)
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('27 条内容')
  const trigger = page.getByRole('button', { name: '随机播放', exact: true })
  const dialog = page.getByRole('dialog', { name: '随机播放', exact: true })
  const start = dialog.getByRole('button', { name: '开始播放', exact: true })
  const button = (name: string) => dialog.getByRole('button', { name, exact: true })
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toHaveCount(0)
  await expect(trigger).toHaveCSS('background-color', 'rgb(255, 100, 136)')
  await trigger.click()
  const watched = dialog.getByRole('checkbox', { name: '剔除已看' })
  await watched.check()
  await expect(watched).toHaveCSS('box-shadow', 'none')
  const mark = dialog.locator('.shuffle-watched .animated-check')
  await expect(mark).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(mark.locator('polyline')).toHaveCSS('stroke-dashoffset', '42px')
  await expect(mark.locator('path')).toHaveCSS('stroke-dashoffset', '60px')
  await watched.uncheck()
  const total = dialog.locator('output')
  await expect(button('全部时间')).toHaveAttribute('aria-pressed', 'false')
  await expect(dialog.locator('header').getByRole('button', { name: '全部时间' })).toBeVisible()
  await expect(total).toHaveText('范围内 26 条作品')
  await expect(dialog.getByRole('combobox')).toHaveCount(4)
  const dialogHeight = (await dialog.boundingBox())!.height
  await button('全部时间').click()
  await expect(total).toHaveText('范围内 27 条作品')
  await expect(dialog.getByRole('combobox')).toHaveCount(4)
  expect((await dialog.boundingBox())!.height).toBe(dialogHeight)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect((await invoke('snapshot')).data.playback).toBeNull()

  await trigger.click()
  await expect(total).toHaveText('范围内 26 条作品')
  await dialog.getByRole('combobox', { name: '开始年份' }).click()
  const years = page.getByRole('listbox', { name: '开始年份' })
  await expect(years.getByRole('option')).toHaveCount(24)
  await expect(years.getByRole('option', { name: '2000 年', exact: true })).toHaveCount(1)
  await years.getByRole('option', { name: '2024 年', exact: true }).click()
  await chooseOption('开始月份', '9 月')
  await chooseOption('结束月份', '8 月')
  await expect(total).toHaveText('结束年月不能早于开始年月')
  await expect(start).toBeDisabled()
  await button('全部时间').click()
  await expect(total).toHaveText('范围内 27 条作品')
  await expect(dialog.getByRole('combobox', { name: '开始年份' })).toContainText('2000 年')
  await expect(dialog.getByRole('combobox', { name: '结束月份' })).toContainText('12 月')
  await chooseOption('开始年份', '2023 年')
  await chooseOption('开始月份', '1 月')
  await chooseOption('结束月份', '8 月')
  await expect(button('全部时间')).toHaveAttribute('aria-pressed', 'false')
  await expect(total).toHaveText('范围内 2 条作品')
  expect((await dialog.boundingBox())!.width).toBeLessThan(460)
  await screenshot(info.outputPath('shuffle-months.png'))
  await start.click()
  await readyVideo(0)
  const queue = (await invoke('snapshot')).data.playback as QueueState
  expect(queue).toMatchObject({ total: 2, source: 'likes', mode: 'shuffle' })
  const result = (await invoke('queueItems', { accountId, queueId: queue.queueId, offset: 0 })).data
  expect(result.items.map(({ work }: { work: { id: string } }) => work.id).sort()).toEqual(
    [ids[25], ids[2]].sort()
  )
  expect(
    await invoke('queueCreate', {
      accountId,
      source: { type: 'filter', filter: {} },
      mode: 'shuffle',
      monthRange: { from: 201401, to: 202412 }
    })
  ).toMatchObject({ ok: true, data: { total: 12 } })
})

test('shows and copies the current local work link from the player', async ({}, info) => {
  await prepareQueue(2)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, autoplay: false } })
  await app.evaluate(({ clipboard, shell }) => {
    shell.openExternal = async (url) => {
      ;(globalThis as any).__openedWork = url
    }
    clipboard.writeText = async (value) => {
      ;(globalThis as any).__copiedWorkLink = value
    }
  })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  const trigger = page.getByRole('button', { name: '抖音作品链接', exact: true })
  await expect(page.locator('.local-library-control + button + .favorite-control')).toHaveCount(1)
  await expect(page.locator('.local-library-control + button')).toHaveAccessibleName('抖音作品链接')
  const dialog = page.getByRole('dialog', { name: '抖音作品链接', exact: true })
  const field = dialog.getByRole('textbox', { name: '抖音链接', exact: true })
  const expectedLink = async () => {
    const current = (await invoke('snapshot')).data.playback.work.id
    return 'https://www.douyin.com/video/' + current
  }
  const firstLink = await expectedLink()
  await trigger.click()
  await expect(field).toHaveValue(firstLink)
  await screenshot(info.outputPath('work-link.png'))
  await dialog.getByRole('button', { name: '浏览器打开' }).click()
  await expect.poll(() => app.evaluate(() => (globalThis as any).__openedWork)).toBe(firstLink)
  await dialog.getByRole('button', { name: '复制链接', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  expect(await app.evaluate(() => (globalThis as any).__copiedWorkLink)).toBe(firstLink)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await readyVideo(1)
  const nextLink = await expectedLink()
  expect(nextLink).not.toBe(firstLink)
  await trigger.click()
  await expect(field).toHaveValue(nextLink)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toHaveCount(0)
})

test('extends visible small controls on manual gallery paging and hides them after idle', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await installMedia()
  await app.evaluate(({ BrowserWindow }) => {
    ;(globalThis as any).__mylikeGallery = true
    ;(globalThis as any).__mylikeStaticGallery = true
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .showInactive()
  })
  expect((await collectFixture(accountId)).ok).toBe(true)
  await page.getByRole('button', { name: /测试视频：喜欢的日常/ }).click()
  await expect(page.getByAltText('图集第 1 张')).toBeVisible()
  await page.getByRole('button', { name: '小窗播放' }).click()
  await expect(page.locator('.small-player')).toBeVisible()
  await page.mouse.move(110, 440)
  const shell = page.locator('.player-shell')
  await expect(shell).toHaveAttribute('data-controls', '')
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await page.waitForTimeout(1200)
  await page.getByRole('button', { name: '上一张', exact: true }).click()
  await page.waitForTimeout(1100)
  expect(await shell.getAttribute('data-controls')).toBe('')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await page.waitForTimeout(1100)
  expect(await shell.getAttribute('data-controls')).toBe('')
  await expect(shell).not.toHaveAttribute('data-controls', '', { timeout: 3500 })
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByAltText('图集第 1 张')).toBeVisible()
  expect(await shell.getAttribute('data-controls')).toBeNull()
})

test('keeps small playback independent of zoom and restores the same video on native close', async ({}, info) => {
  await prepareQueue(3)
  test.setTimeout(testTimeout(95000))
  const prefs = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...prefs, continuous: false, pauseOnBlur: true } })
  await invoke('appPreferences', { preferences: { zoom: 1.13 } })
  const state = () =>
    app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      return {
        size: w.getSize(),
        minimum: w.getMinimumSize(),
        pin: w.isAlwaysOnTop(),
        zoom: Math.round(w.webContents.getZoomFactor() * 100)
      }
    })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  await page
    .locator('video')
    .first()
    .evaluate((v) => (v.dataset.original = 'yes'))
  await page.locator('video').first().dispatchEvent('dblclick')
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  const original = await state()
  // Windows rounds DIP bounds to whole physical pixels at fractional display scaling.
  const checkSize = async (expected: number[]) => {
    const actual = (await state()).size
    expected.forEach((n, i) => expect(Math.abs(actual[i]! - n)).toBeLessThanOrEqual(1))
  }
  await page.getByRole('button', { name: '小窗播放' }).click()
  await expect(page.locator('.small-player')).toBeVisible()
  await checkSize([320, 480])
  await expect(page.locator('.player-footer .small-tools button')).toHaveCount(2)
  expect(
    await page
      .locator('.stage video')
      .first()
      .evaluate((v) => getComputedStyle(v).getPropertyValue('-webkit-app-region'))
  ).not.toBe('drag')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect
    .poll(() =>
      page
        .locator('video')
        .first()
        .evaluate((v) => (v as HTMLVideoElement).paused)
    )
    .toBe(false)
  expect(await state()).toMatchObject({ minimum: [240, 180], pin: true, zoom: 100 })
  // Windows throttles rendering of hidden windows. Exercise the idle timer with real compositor frames.
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .showInactive()
  )
  await page.mouse.move(110, 440)
  await expect(page.locator('.small-player .player-footer')).toHaveCSS('opacity', '1')
  await page.getByRole('button', { name: '取消置顶' }).click()
  await expect.poll(async () => (await state()).pin).toBe(false)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .setSize(240, 180)
  )
  const resizedSmall = (await state()).size
  expect(resizedSmall[0]).toBeLessThanOrEqual(244)
  expect(resizedSmall[1]).toBeLessThanOrEqual(184)
  await page.mouse.move(60, 160)
  await page.screenshot({ path: info.outputPath('small.png') })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .close()
  )
  await expect(page.locator('.small-player')).toHaveCount(0)
  await checkSize(original.size)
  expect(await state()).toMatchObject({ pin: original.pin, minimum: original.minimum, zoom: original.zoom })
  await expect(page.locator('video[data-original=yes]')).toHaveCount(1)
  await page.getByRole('button', { name: '小窗播放' }).click()
  await expect(page.locator('.small-player')).toBeVisible()
  await checkSize(resizedSmall)
  const restored = (await state()).size
  expect(await state()).toMatchObject({ pin: true, zoom: 100 })
  await page.mouse.move(100, 90)
  const footer = page.locator('.small-player .player-footer')
  await expect(footer).toHaveCSS('opacity', '0')
  await page.mouse.move(110, 155)
  await expect(footer).toHaveCSS('opacity', '1')
  await expect(footer).toHaveCSS('opacity', '0', { timeout: 4000 })
  await page.mouse.wheel(0, 120)
  await readyVideo(1)
  await expect(footer).toHaveCSS('opacity', '0')
  await page.mouse.move(110, 60)
  await expect(footer).toHaveCSS('opacity', '0')
  await page.mouse.move(110, 150)
  await expect(footer).toHaveCSS('opacity', '1')
  expect((await state()).size).toEqual(restored)
  await page.keyboard.press('Escape')
  await expect(page.locator('.small-player')).toHaveCount(0)
  await page.keyboard.press('Control+0')
  await expect.poll(async () => (await state()).zoom).toBe(100)
  await page.keyboard.press('Escape')
  await expect(page.locator('.player-view')).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .setSize(640, 450)
  )
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(650)
  await screenshot(info.outputPath('compact.png'))
  await invoke('appPreferences', { preferences: { zoom: 1.5 } })
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(435)
  await expect(page.locator('.range-play-actions').first()).toBeVisible()
  expect(
    await page
      .locator('.library-scroll')
      .first()
      .evaluate((n) => n.scrollWidth - n.clientWidth)
  ).toBeLessThanOrEqual(1)
  await expect(page.locator('.resume-emblem')).toBeVisible()
  await screenshot(info.outputPath('large.png'))
  await page.mouse.move(120, 100)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, 120)
  await page.keyboard.up('Control')
  await expect.poll(async () => (await state()).zoom).toBe(145)
  await page.keyboard.press('Control+=')
  await expect.poll(async () => (await state()).zoom).toBe(150)
})
test('keeps clean screen across tracks and restores the queue, layout and fullscreen without resizing controls', async ({}, info) => {
  await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, continuous: false, shortcuts: { ...preferences.shortcuts, clean: 'KeyB' } }
  })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const original = await page.locator('.player-footer').evaluate((node) => {
    const controls = document.querySelector('.playback-controls')!.getBoundingClientRect()
    const box = node.getBoundingClientRect()
    return {
      height: box.height,
      clearance: box.bottom - controls.bottom,
      buttonHeight: document.querySelector('[aria-label="下一条"]')!.getBoundingClientRect().height
    }
  })
  expect(original.clearance).toBeGreaterThanOrEqual(8)
  expect(original.buttonHeight).toBe(26)
  for (const name of ['连播', '清屏']) {
    const toggle = page.getByRole('checkbox', { name, exact: true })
    await expect(toggle).toHaveCSS('appearance', 'none')
    await expect(toggle).toHaveCSS('border-radius', '20px')
    await expect(toggle).toHaveCSS('width', '30px')
    await expect(toggle).toHaveCSS('height', '18px')
  }
  await page.getByRole('checkbox', { name: '清屏', exact: true }).check()
  for (const selector of ['.player-footer', '.player-heading', '.media-caption', '.queue-panel'])
    await expect(page.locator(selector)).toBeHidden()
  await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
  await page.keyboard.press('ArrowDown')
  await readyVideo(1)
  await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
  await expect(page.locator('.player-footer')).toBeHidden()
  await screenshot(info.outputPath('clean-screen.png'))
  await page.keyboard.press('Escape')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeVisible()
  expect(await page.locator('.player-footer').evaluate((node) => node.getBoundingClientRect().height)).toBe(
    original.height
  )
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('b')
  await expect(page.locator('.player-footer')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.locator('.player-footer')).toBeVisible()
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await page.keyboard.press('b')
  await page.keyboard.press('b')
  await expect(page.locator('.player-footer')).toBeVisible()
})

test('mixes live original audio with gallery music and controls both through pause, mute and speed', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  const sound = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('video,audio')).map((v) => ({
        volume: (v as HTMLMediaElement).volume,
        muted: (v as HTMLMediaElement).muted,
        paused: (v as HTMLMediaElement).paused,
        rate: (v as HTMLMediaElement).playbackRate
      }))
    )
  await expect.poll(sound).toEqual([
    { volume: preferences.volume, muted: false, paused: false, rate: 1 },
    { volume: preferences.volume, muted: false, paused: false, rate: 1 }
  ])
  await page.keyboard.press('n')
  await expect.poll(async () => (await sound()).map((v) => v.volume)).toEqual([0, 0])
  await page.keyboard.press('n')
  await page.getByRole('button', { name: '倍速', exact: true }).click()
  await page.getByRole('menuitemradio', { name: '1.5x', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.rate)).toEqual([1.5, 1.5])
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.paused)).toEqual([true, true])
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect.poll(async () => (await sound()).map((v) => v.paused)).toEqual([false, false])
})

test('keeps the latest track and reads comment pages and replies in-app without opening an external browser', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { accountId, ids } = await prepareQueue(5)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDelayDetail = id
  }, ids[3]!)
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(2)
  await readyVideo(2)
  await expect(page.locator('video')).toHaveAttribute(
    'src',
    `https://fixture.douyinvod.com/video-${ids[2]}.mp4`
  )
  await page.evaluate(() => {
    ;(window as any).__oldQueueMedia = [...document.querySelectorAll('video,audio')]
  })
  await app.evaluate(({ shell }) => {
    ;(globalThis as any).__externalUrls = []
    shell.openExternal = async (url) => {
      ;(globalThis as any).__externalUrls.push(url)
    }
  })
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  const comments = page.getByRole('complementary', { name: '作品评论', exact: true })
  await expect(comments.getByText('测试评论 ' + ids[2], { exact: true })).toBeVisible()
  const sticker = comments.getByAltText('评论图片', { exact: true })
  await expect(sticker).toHaveAttribute('src', 'https://fixture.douyinpic.com/comment-sticker.gif')
  await expect.poll(() => sticker.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(false)
  await comments.getByRole('button', { name: '查看回复 · 2' }).first().click()
  await expect(comments.getByText('楼中楼回复一')).toBeVisible()
  await comments.getByRole('button', { name: '加载更多回复' }).click()
  await expect(comments.getByText('楼中楼回复二')).toBeVisible()
  const second = comments.getByRole('listitem').filter({ hasText: '另一条有回复的评论' })
  const secondToggle = second.getByRole('button', { name: '查看回复 · 2' })
  await secondToggle.scrollIntoViewIfNeeded()
  const top = (await second.boundingBox())!.y
  await secondToggle.click()
  await expect(secondToggle).toHaveCount(0)
  await expect(second.locator('+ .comment-thread')).toContainText('楼中楼回复一')
  await expect.poll(async () => Math.abs((await second.boundingBox())!.y - top)).toBeLessThan(2)
  await app.evaluate(() => {
    ;(globalThis as any).__commentPageFailed = true
  })
  await expect(comments.getByRole('button', { name: '加载更多评论' })).toHaveCount(0)
  await expect(comments.getByText('第二页评论')).toHaveCount(0)
  await comments.locator('.comments-scroll').evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await expect(comments.getByRole('alert')).toBeVisible()
  // Recycling the parent must not discard the two pages of expanded replies.
  const firstComment = comments.getByText('测试评论 ' + ids[2], { exact: true })
  await expect(firstComment).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__commentPageFailed = false
  })
  await comments.getByRole('button', { name: '重试', exact: true }).click()
  await expect(comments.getByText('第二页评论')).toBeVisible()
  await comments.locator('.comments-scroll').evaluate((node) => {
    node.scrollTop = 0
  })
  await expect(firstComment).toBeVisible()
  await expect(comments.getByText('楼中楼回复二')).toBeVisible()
  await expect(sticker).toHaveAttribute('src', 'https://fixture.douyinpic.com/comment-sticker.gif')
  const calls = (await app.evaluate(() => (globalThis as any).__mylikeTestCalls as string[]))
    .map((url) => new URL(url))
    .filter((url) => url.pathname.includes('/comment/list/'))
  expect(calls).toHaveLength(6)
  expect(calls.every((url) => url.searchParams.get('_fixture_sdk') === 'page-main-world')).toBe(true)
  expect(
    calls.some(
      (url) =>
        url.searchParams.get('comment_id') === '7381234567899999901' &&
        url.searchParams.get('item_id') === ids[2] &&
        url.searchParams.get('cursor') === '9007199254740997'
    )
  ).toBe(true)
  expect(await app.evaluate(() => (globalThis as any).__externalUrls)).toEqual([])
  expect(
    await app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) => win.webContents.getURL().includes('/video/')).length
    )
  ).toBe(0)
  const oldQueue = (await invoke('snapshot')).data.playback
  await page.keyboard.press('Escape')
  await expect(comments).toHaveCount(0)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused))
    .toBe(false)
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await readyVideo(3)
  await expect(comments).toHaveCount(0)
  expect(
    (
      await invoke('comments', {
        accountId,
        workId: ids[2],
        queueId: oldQueue.queueId,
        revision: oldQueue.revision
      })
    ).error.code
  ).toBe('QUEUE_CHANGED')
  const currentWork = (await invoke('snapshot')).data.playback.work.id
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__emptyCommentWork = id
  }, currentWork)
  await page.getByRole('button', { name: '查看评论', exact: true }).click()
  await expect(comments.getByText('暂无可显示的评论')).toBeVisible()
  await comments.getByRole('button', { name: '关闭评论', exact: true }).click()
  await expect(page.locator('video')).toHaveAttribute(
    'src',
    'https://fixture.douyinvod.com/video-' + currentWork + '.mp4'
  )
  expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused)).toBe(false)
  expect(
    await page.evaluate(() =>
      (window as any).__oldQueueMedia.every(
        (node: HTMLMediaElement) => node.paused && !node.getAttribute('src')
      )
    )
  ).toBe(true)
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '播放队列', exact: true })).toBeVisible()
  await screenshot(info.outputPath('playback-queue.png'))
  const mainId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), mainId)
  try {
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), mainId)
  }
})

test('resumes a gallery slide and music position, then automatically advances without restarting music between slides', async () => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true)
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.evaluate(() => {
    ;(window as any).__galleryMusic = document.querySelector('audio')
  })
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect(await page.evaluate(() => (window as any).__galleryMusic === document.querySelector('audio'))).toBe(
    true
  )
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  const saved = (await invoke('snapshot')).data.playback
  expect(saved.position.slide).toBe(1)
  expect(saved.position.musicSeconds).toBeGreaterThan(0)
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await expect
    .poll(() => page.locator('audio').evaluate((node) => (node as HTMLAudioElement).currentTime))
    .toBeGreaterThanOrEqual(Math.max(0, saved.position.musicSeconds - 0.2))
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 20000 }).toBe(1)
  await readyVideo(1)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
})

test('loops the current video and keeps the queue open across next, jump, wheel and automatic advance', async () => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(6)
  await delayPlaybackTransitions()
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  await page.getByRole('checkbox', { name: '连播', exact: true }).uncheck()
  const before = (await invoke('snapshot')).data.playback
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '播放队列', exact: true })
  await page.locator('video').evaluate((node) => {
    ;(window as any).__loopVideo = node
  })
  await seekVideo({ fromEnd: 0.15 }, true)
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeLessThan(1.5)
  expect((await invoke('snapshot')).data.playback).toMatchObject({
    queueId: before.queueId,
    revision: before.revision,
    index: 0,
    completed: false
  })
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__loopVideo)).toBe(
    true
  )
  await expect(panel).toBeVisible()
  await changeVideo(() => page.getByRole('button', { name: '下一条', exact: true }).click(), 1)
  await expect(panel).toBeVisible()
  await changeVideo(() => panel.getByRole('button', { name: '播放队列第 3 条', exact: true }).click(), 2)
  await expect(panel).toBeVisible()
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await changeVideo(() => page.mouse.wheel(0, 240), 3)
  await expect(panel).toBeVisible()
  await page.getByRole('checkbox', { name: '连播', exact: true }).check()
  await changeVideo(() => seekVideo({ fromEnd: 0.1 }, true), 4)
  await expect(panel).toBeVisible()
  await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
  await expect(panel).toHaveCount(0)
})

test('keeps the same fullscreen container through buttons, queue jumps, wheel, automatic advance and replay', async () => {
  test.setTimeout(testTimeout(90000))
  await prepareQueue(6)
  await delayPlaybackTransitions()
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false } })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  const id = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
  try {
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => document.fullscreenElement?.className))
      .toContain('player-shell')
    await page.evaluate(() => {
      ;(window as any).__fullscreenNode = document.fullscreenElement
    })
    const stillFullscreen = async () => {
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              !!document.fullscreenElement && document.fullscreenElement === (window as any).__fullscreenNode
          )
        )
        .toBe(true)
      await expect(page.getByRole('button', { name: '退出全屏', exact: true })).toBeVisible()
    }
    await changeVideo(() => page.getByRole('button', { name: '下一条', exact: true }).click(), 1)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '上一条', exact: true }).click(), 0)
    await stillFullscreen()
    await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
    await changeVideo(() => page.getByRole('button', { name: '播放队列第 3 条', exact: true }).click(), 2)
    await stillFullscreen()
    await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
    await changeVideo(() => page.mouse.wheel(0, 240), 3)
    await stillFullscreen()
    await page.getByRole('checkbox', { name: '连播', exact: true }).check()
    await changeVideo(() => seekVideo({ fromEnd: 0.1 }, true), 4)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '播放队列第 6 条', exact: true }).click(), 5)
    await seekVideo({ fromEnd: 0.1 }, true)
    await expect.poll(async () => (await invoke('snapshot')).data.playback.completed).toBe(true)
    await expect(page.getByRole('button', { name: '重新播放当前作品', exact: true })).toBeVisible()
    await readyVideo(5)
    await stillFullscreen()
    await changeVideo(() => page.getByRole('button', { name: '重新播放当前作品', exact: true }).click(), 5)
    await stillFullscreen()
    await page.getByRole('button', { name: '返回内容库', exact: true }).click()
    await expect(page.getByRole('heading', { name: '喜欢的内容', exact: true })).toBeVisible()
    expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.locator('video,audio')).toHaveCount(0)
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), id)
  }
})

test('puts search above playback actions, removes decorative copy and returns smoothly without rebuilding or moving the library', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(80)
  await page.getByLabel('搜索内容', { exact: true }).fill('队列作品')
  await page.getByLabel('搜索内容', { exact: true }).press('Enter')
  await chooseOption('年份筛选', '2023 年')
  await chooseOption('月份筛选', '11 月')
  await expect(page.locator('.list-caption')).toContainText('80 条内容')
  await expect(page.getByRole('combobox', { name: '排序方式' })).toHaveText('按发布时间')
  expect(await page.getByLabel('搜索内容').evaluate((node) => !!node.closest('.page-header'))).toBe(true)
  await expect(page.getByRole('button', { name: '顺序播放', exact: true })).toHaveCount(0)
  await expect(
    page.locator('.filter-bar').getByRole('button', { name: '随机播放', exact: true })
  ).toBeVisible()
  await expect(page.locator('main')).not.toContainText(
    /YOUR COLLECTION|把喜欢整理好|重新遇见|个人喜欢内容管理|本地数据就绪/
  )
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const id = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
  try {
    await page.locator('.library-scroll').evaluate((node) => {
      node.scrollTop = 600
      ;(window as any).__libraryNode = node
    })
    await expect.poll(() => page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBe(600)
    await screenshot(info.outputPath('library-clean.png'))
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), id)
    const cards = page.locator('.work-card')
    const visible = await cards.evaluateAll((nodes) => {
      const viewport = document.querySelector('.library-scroll')!.getBoundingClientRect()
      return nodes.findIndex((node) => {
        const box = node.getBoundingClientRect()
        return box.top >= viewport.top && box.bottom <= viewport.bottom
      })
    })
    expect(visible).toBeGreaterThanOrEqual(0)
    await cards.nth(visible).click()
    await readyVideo()
    await expect
      .poll(() => page.locator('.player-shell').evaluate((node) => getComputedStyle(node).opacity))
      .toBe('1')
    await page.evaluate(() => {
      const samples: { width: number; opacity: number }[] = []
      ;(window as any).__returnFrames = samples
      const frame = document.querySelector('.player-shell')!
      const until = performance.now() + 650
      const sample = () => {
        samples.push({
          width: frame.getBoundingClientRect().width,
          opacity: Number(getComputedStyle(frame).opacity)
        })
        if (performance.now() < until) requestAnimationFrame(sample)
      }
      sample()
    })
    await page.getByRole('button', { name: '返回内容库', exact: true }).click()
    await expect(page.getByRole('heading', { name: '喜欢的内容', exact: true })).toBeVisible()
    const samples = await page.evaluate(
      () => (window as any).__returnFrames as { width: number; opacity: number }[]
    )
    expect(samples.some((sample) => sample.opacity > 0.05 && sample.opacity < 0.95)).toBe(true)
    expect(
      Math.max(...samples.map((sample) => sample.width)) - Math.min(...samples.map((sample) => sample.width))
    ).toBeLessThan(1)
    expect(
      await page.locator('.library-scroll').evaluate((node) => node === (window as any).__libraryNode)
    ).toBe(true)
    await expect.poll(() => page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBe(600)
    await expect(page.getByLabel('搜索内容')).toHaveValue('队列作品')
    await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toHaveText('2023 年')
    await expect(page.getByRole('combobox', { name: '月份筛选', exact: true })).toHaveText('11 月')
    await expect(page.locator('video,audio')).toHaveCount(0)
    await screenshot(info.outputPath('library-return.png'))
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), id)
  }
})

test('preloads up to three gallery photos and holds the previous photo until the current one is decoded', async () => {
  const { accountId, ids } = await prepareQueue(1, true)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeGalleryPhotoFiles = { [id]: ['1.svg', '2.svg', '3.svg', '4.svg', '5.svg'] }
    ;(globalThis as any).__mylikeHeldImage = '/2.svg'
  }, ids[0]!)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, autoplay: false } })
  await page.locator('.work-card').first().click()
  const first = page.getByAltText('图集第 1 张')
  const second = page.getByAltText('图集第 2 张')
  const imagesRequested = () =>
    app.evaluate(() =>
      (((globalThis as any).__mediaRequests ?? []) as string[])
        .filter((url) => /\/[1-5]\.svg$/.test(url))
        .map((url) => new URL(url).pathname)
        .sort()
    )
  await expect(first).toBeVisible()
  await expect.poll(imagesRequested).toEqual(['/1.svg', '/2.svg', '/3.svg', '/4.svg'])
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseImage)).toBe(true)
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(first).toBeVisible()
  await expect(second).toBeHidden()
  await app.evaluate(() => (globalThis as any).__mylikeReleaseImage())
  await expect(second).toBeVisible()
  await expect(first).toBeHidden()
  await expect.poll(imagesRequested).toEqual(['/1.svg', '/2.svg', '/3.svg', '/4.svg', '/5.svg'])
  expect((await invoke('snapshot')).data.playback.accountId).toBe(accountId)
})

test('decodes and reuses the next gallery opening photo within the shared three-photo budget', async () => {
  test.setTimeout(testTimeout(60000))
  const { accountId, ids } = await prepareQueue(3, true)
  await app.evaluate((_electron, ids) => {
    ;(globalThis as any).__mylikeGalleryPhotoFiles = Object.fromEntries(
      ids
        .toReversed()
        .map((id, index) => [id, Array.from({ length: 5 }, (_, slide) => `warm-${index}-${slide + 1}.svg`)])
    )
  }, ids)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, autoplay: false } })
  await page.evaluate(() => {
    const decode = HTMLImageElement.prototype.decode
    const prepared = new Map<string, HTMLImageElement>()
    ;(window as any).__preparedGalleryPhotos = prepared
    HTMLImageElement.prototype.decode = function () {
      const result = decode.call(this)
      if (!this.isConnected && this.src.includes('/warm-')) {
        const url = this.src
        void result.then(
          () => prepared.set(url, this),
          () => {}
        )
      }
      return result
    }
  })
  await page.locator('.work-card').first().click()
  const url = (file: string) => `https://fixture.douyinpic.com/${file}.svg`
  const requests = () =>
    app.evaluate(() =>
      (((globalThis as any).__mediaRequests ?? []) as string[]).filter((u) => u.includes('/warm-')).sort()
    )
  const prepared = (url: string) =>
    page.evaluate((url) => {
      const node = (window as any).__preparedGalleryPhotos.get(url) as HTMLImageElement | undefined
      return !!node && !node.isConnected && node.getAttribute('src') === url
    }, url)
  await expect(page.getByAltText('图集第 1 张')).toBeVisible()
  const openingPhoto = url('warm-1-1')
  await expect.poll(() => prepared(openingPhoto)).toBe(true)
  await expect.poll(requests).toEqual([url('warm-0-1'), url('warm-0-2'), url('warm-0-3'), openingPhoto])
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  const current = page.getByAltText('图集第 1 张')
  await expect(current).toHaveAttribute('src', openingPhoto)
  await expect(current).toBeVisible()
  expect(
    await current.evaluate(
      (node, url) => node === (window as any).__preparedGalleryPhotos.get(url),
      openingPhoto
    )
  ).toBe(true)
  expect((await requests()).filter((u) => u === openingPhoto)).toHaveLength(1)
  expect((await invoke('snapshot')).data.playback).toMatchObject({ accountId, index: 1 })
  const nextOpening = url('warm-2-1')
  await expect.poll(() => prepared(nextOpening)).toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(
        (url) => (window as any).__preparedGalleryPhotos.get(url)?.hasAttribute('src'),
        nextOpening
      )
    )
    .toBe(false)
})

test('cycles galleries with live holds and three-second static images, looping music and pinning manual changes', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const first = Date.now()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect(Date.now() - first).toBeGreaterThan(2000) // slideshow timing is independent of music speed
  await readyVideo() // wraps from second image to the first live image
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).loop)).toBe(true)
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  await page.getByRole('checkbox', { name: '连播', exact: true }).check()
  await page.waitForTimeout(6500) // longer than both image dwell and music duration
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
  const arrows = await page.evaluate(() => ({
    previous: document.querySelector('.previous-image')!.getBoundingClientRect().x,
    next: document.querySelector('.next-image')!.getBoundingClientRect().right,
    width: document.querySelector('.stage')!.getBoundingClientRect().width
  }))
  expect(arrows.previous).toBeLessThan(50)
  expect(arrows.next).toBeGreaterThan(arrows.width - 50)
  await screenshot(info.outputPath('gallery-pinned.png'))
  await page.getByRole('button', { name: '恢复轮播', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index, { timeout: 15000 }).toBe(1)
})

test('shows the matching still photo for two seconds after a live clip, pauses the rest and cancels it on manual navigation', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, true, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHeldImage = '/live.mp4'
  })
  await page.locator('.work-card').first().click()
  await expect(page.getByAltText('实况第 1 张静态照片')).toBeVisible()
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__mylikeReleaseImage)).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHeldImage = null
    ;(globalThis as any).__mylikeReleaseImage()
  })
  await readyVideo()
  await expect(page.locator('.live-poster')).toHaveCSS('opacity', '0')
  await page.locator('video').evaluate((node) => {
    const timing = { ended: 0, changed: 0 }
    ;(window as any).__autoLiveTiming = timing
    node.addEventListener(
      'ended',
      () => {
        timing.ended = performance.now()
      },
      { once: true }
    )
    const observer = new MutationObserver(() => {
      if (document.querySelector('.gallery-image[alt="图集第 2 张"]')) {
        timing.changed = performance.now()
        observer.disconnect()
      }
    })
    observer.observe(document.querySelector('.stage')!, { attributes: true, childList: true, subtree: true })
  })
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  const automaticHold = await page.evaluate(
    () => (window as any).__autoLiveTiming as { ended: number; changed: number }
  )
  expect(automaticHold.ended).toBeGreaterThan(0)
  expect(automaticHold.changed - automaticHold.ended).toBeGreaterThanOrEqual(1950)
  await page.getByRole('button', { name: '上一张', exact: true }).click()
  await readyVideo()
  await page.locator('video').evaluate((node) => {
    const v = node as HTMLVideoElement
    ;(window as any).__liveEvents = []
    ;(window as any).__liveMusic = document.querySelector('audio')
    v.addEventListener('ended', () =>
      (window as any).__liveEvents.push({ type: 'ended', at: performance.now() })
    )
    v.addEventListener('playing', () =>
      (window as any).__liveEvents.push({ type: 'playing', at: performance.now() })
    )
  })
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  await expect(page.locator('video')).toHaveClass('live-resting')
  await expect
    .poll(() => page.locator('.live-poster').evaluate((node) => getComputedStyle(node).opacity))
    .toBe('1')
  expect(await page.locator('.live-poster').getAttribute('src')).toBe('https://fixture.douyinpic.com/1.svg')
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).paused)).toBe(false)
  await expect
    .poll(() =>
      page.evaluate(() => {
        const events = (window as any).__liveEvents as { type: string; at: number }[]
        const ended = events.find((event) => event.type === 'ended')
        return !!ended && events.some((event) => event.type === 'playing' && event.at > ended.at)
      })
    )
    .toBe(true)
  const hold = await page.evaluate(() => {
    const events = (window as any).__liveEvents as { type: string; at: number }[]
    const ended = events.find((event) => event.type === 'ended')!
    return events.find((event) => event.type === 'playing' && event.at > ended.at)!.at - ended.at
  })
  expect(hold).toBeGreaterThanOrEqual(1950)
  expect(hold).toBeLessThan(3200)
  expect(await page.evaluate(() => document.querySelector('audio') === (window as any).__liveMusic)).toBe(
    true
  )
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.waitForTimeout(2200)
  expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended)).toBe(true)
  await expect(page.locator('video')).toHaveClass('live-resting')
  expect(await page.locator('audio').evaluate((node) => (node as HTMLAudioElement).paused)).toBe(true)
  await screenshot(info.outputPath('live-hold.png'))
  await page.getByRole('button', { name: '开始播放', exact: true }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(false)
  await seekVideo({ fromEnd: 0.1 })
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).ended))
    .toBe(true)
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await page.waitForTimeout(2300)
  await expect(page.getByAltText('图集第 2 张')).toBeVisible()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ index: 0, completed: false })
})

test('keeps the last motion frame when the still photo fails and resumes after a bounded rest', async () => {
  await prepareQueue(1, true, true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeMissingPhoto = true
  })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, continuous: false, speed: 2 } })
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '下一张', exact: true }).click()
  await page.getByRole('button', { name: '上一张', exact: true }).click()
  await readyVideo()
  await page.locator('video').evaluate((node) => {
    const v = node as HTMLVideoElement,
      timing = { ended: 0, resumed: 0 }
    ;(window as any).__fallbackTiming = timing
    v.addEventListener(
      'ended',
      () => {
        timing.ended = performance.now()
      },
      { once: true }
    )
    v.addEventListener('playing', () => {
      if (timing.ended && !timing.resumed) timing.resumed = performance.now()
    })
  })
  await seekVideo({ fromEnd: 0.1 })
  await expect.poll(() => page.evaluate(() => (window as any).__fallbackTiming.ended > 0)).toBe(true)
  await expect
    .poll(() =>
      page.locator('video').evaluate((node) => {
        const v = node as HTMLVideoElement
        return v.paused && v.ended && v.currentTime >= v.duration - 0.1 && getComputedStyle(v).opacity === '1'
      })
    )
    .toBe(true)
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).__fallbackTiming.resumed > 0)).toBe(true)
  const timing = await page.evaluate(
    () => (window as any).__fallbackTiming as { ended: number; resumed: number }
  )
  expect(timing.resumed - timing.ended).toBeGreaterThanOrEqual(1950)
  expect((await invoke('snapshot')).data.playback.completed).toBe(false)
})

test('overlays expandable captions, selects speeds with a popup and highlights the seek rail without moving the layout', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  await prepareQueue(2, false, false, '这是用于验证超长文案展开和滚动的测试内容。'.repeat(130))
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  const geometry = await page.evaluate(() => {
    const stage = document.querySelector('.stage')!.getBoundingClientRect(),
      caption = document.querySelector('.media-caption')!.getBoundingClientRect(),
      footer = document.querySelector('.player-footer')!.getBoundingClientRect()
    return { stageBottom: stage.bottom, captionBottom: caption.bottom, footerTop: footer.top }
  })
  expect(geometry.captionBottom).toBeLessThanOrEqual(geometry.stageBottom + 0.5)
  expect(geometry.footerTop).toBeGreaterThanOrEqual(geometry.captionBottom - 0.5)
  await expect(page.locator('.caption-author')).toContainText('@测试作者')
  await expect(page.locator('.caption-author time')).toHaveAttribute('datetime', /2023-/)
  await page.getByRole('button', { name: '展开', exact: true }).click()
  await expect(page.locator('.caption-text')).toHaveClass(/expanded/)
  await page.locator('.caption-text p').hover()
  await page.mouse.wheel(0, 240)
  await expect
    .poll(() => page.locator('.caption-text p').evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await expect.poll(() => page.locator('.caption-text p').evaluate((node) => node.scrollTop)).toBe(0)
  const speed = page.getByRole('button', { name: '倍速', exact: true })
  await speed.click()
  await expect(page.getByRole('menuitemradio')).toHaveText([
    '0.75x',
    '1.0x',
    '1.25x',
    '1.5x',
    '1.75x',
    '2.0x',
    '3.0x'
  ])
  await page.getByRole('menuitemradio', { name: '1.75x', exact: true }).click()
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).playbackRate))
    .toBe(1.75)
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.speed).toBe(1.75)
  await speed.click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(speed).toHaveText('2.0x')
  await speed.click()
  await screenshot(info.outputPath('speed-menu.png'))
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await expect
    .poll(() => page.locator('.seek-track').evaluate((node) => node.getBoundingClientRect().height))
    .toBe(2)
  await screenshot(info.outputPath('seek-idle.png'))
  const slider = page.getByRole('slider', { name: '视频进度', exact: true }),
    box = (await slider.boundingBox())!
  await slider.hover()
  await expect
    .poll(() => page.locator('.seek-track').evaluate((node) => node.getBoundingClientRect().height))
    .toBe(6)
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect
    .poll(() =>
      page
        .locator('video')
        .evaluate((node) => (node as HTMLVideoElement).currentTime / (node as HTMLVideoElement).duration)
    )
    .toBeGreaterThan(0.65)
  await screenshot(info.outputPath('seek-hover.png'))
  await page.locator('.stage').hover({ position: { x: 100, y: 100 } })
  await expect
    .poll(() => page.locator('.seek-track').evaluate((node) => node.getBoundingClientRect().height))
    .toBe(2)
  expect(await page.locator('.player-footer').evaluate((node) => node.getBoundingClientRect().top)).toBe(
    geometry.footerTop
  )
  await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().startsWith('mylike://ui/')
    )!
    main.setSize(920, 640)
    main.webContents.setZoomFactor(1.5)
  })
  await speed.click()
  const menu = await page.getByRole('menu', { name: '播放倍速' }).boundingBox()
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  expect(menu!.x).toBeGreaterThanOrEqual(0)
  expect(menu!.y).toBeGreaterThanOrEqual(0)
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(menu!.y + menu!.height).toBeLessThanOrEqual(viewport.height + 1)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(speed).toHaveText('0.75x')
})

test('confirms a single unlike from playback, pauses media and retains the fixed queue metadata', async ({}, info) => {
  const { accountId, ids } = await prepareQueue()
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDiggState = { [id]: 1 }
  }, ids.at(-1)!)
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '取消当前点赞', exact: true }).click()
  expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
  const before = (await invoke('snapshot')).data.playback
  const modal = page.getByRole('dialog', { name: '取消抖音点赞' })
  await expect(modal).toContainText('1 条作品')
  await expect(modal.getByRole('checkbox', { name: '下次不再提示', exact: true })).not.toBeChecked()
  await screenshot(info.outputPath('single-unlike-confirm.png'))
  await modal.getByRole('button', { name: '确认取消抖音点赞', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('completed')
  const after = (await invoke('snapshot')).data
  expect(after.unlike).toMatchObject({ success: 1, unknown: 0, mode: 'single' })
  expect(after.playback).toMatchObject({ queueId: before.queueId, total: 3 })
  expect(after.playback.work.id).toBe(before.work.id)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    new URLSearchParams(await app.evaluate(() => (globalThis as any).__mylikeUnlikeBody)).get('aweme_id')
  ).toBe(before.work.id)
  await expect(page.getByRole('button', { name: /点赞任务/ })).toHaveCount(0)
  await changeVideo(() => page.getByRole('button', { name: '下一条', exact: true }).click(), 1)
  await changeVideo(() => page.getByRole('button', { name: '上一条', exact: true }).click(), 0)
  await expect(page.locator('.like-control')).toHaveAccessibleName('点赞当前作品')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.getByRole('heading', { name: '任务', exact: true })).toBeVisible()
  await expect(page.getByLabel('取消点赞任务')).toContainText('已完成 1')
  expect(await page.locator('video,audio').count()).toBe(0)
})

test('remembers only confirmed single-unlike choices and restores confirmation from settings', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(4)
  await page.locator('.work-card').first().click()
  await readyVideo()
  let unlike = page.getByRole('button', { name: '取消当前点赞', exact: true })
  let modal = page.getByRole('dialog', { name: '取消抖音点赞', exact: true })
  await unlike.click()
  await modal.getByRole('checkbox', { name: '下次不再提示', exact: true }).check()
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  expect((await invoke('snapshot')).data.playbackPreferences.confirmUnlike).toBe(true)
  expect((await invoke('snapshot')).data.unlike).toBeNull()
  await unlike.click()
  await expect(modal.getByRole('checkbox', { name: '下次不再提示', exact: true })).not.toBeChecked()
  await modal.getByRole('checkbox', { name: '下次不再提示', exact: true }).check()
  await expect(modal.locator('.animated-check polyline')).toHaveCSS('stroke-dashoffset', '42px')
  const primary = modal.getByRole('button', { name: '确认取消抖音点赞', exact: true })
  await primary.hover()
  await expect(primary.locator('.action-label')).toBeVisible()
  await expect(primary).toHaveCSS('scale', 'none')
  await screenshot(info.outputPath('single-unlike-remember.png'))
  await modal.getByRole('button', { name: '确认取消抖音点赞', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.confirmUnlike).toBe(false)
  await expect.poll(async () => (await invoke('query', { accountId })).data.total).toBe(3)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('completed')
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await readyVideo(1)
  await unlike.click()
  await expect(modal).toHaveCount(0)
  await expect.poll(async () => (await invoke('query', { accountId })).data.total).toBe(2)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('completed')
  await terminateApp(app, profile)
  await launch()
  unlike = page.getByRole('button', { name: '取消当前点赞', exact: true })
  modal = page.getByRole('dialog', { name: '取消抖音点赞', exact: true })
  expect((await invoke('snapshot')).data.playbackPreferences.confirmUnlike).toBe(false)
  await installPlatform(accountId)
  await installMedia()
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音点赞', exact: true }).click()
  await expect(modal).toBeVisible()
  await expect(modal.getByRole('checkbox', { name: '下次不再提示', exact: true })).not.toBeChecked()
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('button', { name: '退出选择', exact: true }).click()
  await page.locator('.work-card').first().click()
  await readyVideo()
  await unlike.click()
  await expect(modal).toHaveCount(0)
  await expect.poll(async () => (await invoke('query', { accountId })).data.total).toBe(1)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('completed')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('checkbox', { name: '取消单条点赞前确认', exact: true }).check()
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.confirmUnlike).toBe(true)
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.locator('.work-card').first().click()
  await readyVideo()
  await unlike.click()
  await expect(modal).toBeVisible()
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  expect((await invoke('query', { accountId })).data.total).toBe(1)
})

test('fills the app with media, collapses navigation without reloading video, and keeps controls below it at small window sizes', async ({}, info) => {
  await prepareQueue(6)
  const prefs = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...prefs, continuous: false } })
  await page.locator('.work-card').first().click()
  await readyVideo()
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  await page.evaluate(() => {
    ;(window as any).__layoutVideo = document.querySelector('video')
  })
  for (const [width, height] of [
    [1280, 880],
    [920, 640]
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, size) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
          .setSize(size[0]!, size[1]!),
      [width, height]
    )
    await expect
      .poll(async () =>
        page.locator('.player-view').evaluate((node) => Math.round(node.getBoundingClientRect().width))
      )
      .toBeLessThanOrEqual(width!)
    const layout = await page.evaluate(() => {
      const player = document.querySelector('.player-view')!.getBoundingClientRect(),
        media = document.querySelector('.stage')!.getBoundingClientRect(),
        footer = document.querySelector('.player-footer')!.getBoundingClientRect()
      return {
        playerX: player.x,
        playerWidth: player.width,
        viewport: innerWidth,
        mediaRatio: media.height / player.height,
        stageTop: media.top,
        footerHeight: footer.height,
        headingHeight: document.querySelector('.player-heading')!.getBoundingClientRect().height,
        footerTop: footer.top,
        stageBottom: media.bottom,
        overflow: document.documentElement.scrollWidth > innerWidth
      }
    })
    expect(layout.playerX).toBeLessThan(1)
    expect(layout.playerWidth).toBeGreaterThanOrEqual(layout.viewport - 1)
    expect(layout.mediaRatio).toBeGreaterThan(0.93)
    expect(layout.stageTop).toBeLessThan(1)
    expect(layout.headingHeight).toBeLessThanOrEqual(30)
    expect(layout.footerHeight).toBeLessThanOrEqual(38)
    expect(layout.footerTop).toBeGreaterThanOrEqual(layout.stageBottom - 1)
    expect(layout.overflow).toBe(false)
    for (const label of ['显示播放队列', '查看评论', '取消当前点赞', '全屏'])
      expect(
        (await page.getByRole('button', { name: label, exact: true }).boundingBox())!.y
      ).toBeGreaterThanOrEqual(layout.footerTop)
  }
  await screenshot(info.outputPath('player-full-width-small.png'))
  await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  expect(await page.evaluate(() => document.querySelector('video') === (window as any).__layoutVideo)).toBe(
    true
  )
  await expect(page.locator('.sidebar-region')).toHaveAttribute('inert', '')
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  if (await page.getByRole('button', { name: '暂停播放', exact: true }).count())
    await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.getByLabel('视频进度', { exact: true }).focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await expect
    .poll(() => page.locator('video').evaluate((node) => (node as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0)
  await page.locator('.stage').hover()
  await page.mouse.wheel(0, 240)
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBe(156)
})

for (const kind of ['video', 'image', 'live'] as const) {
  test(`contains portrait ${kind} within the viewport while resizing, opening navigation and zooming`, async ({}, info) => {
    test.setTimeout(testTimeout(60000))
    await prepareQueue(1, kind !== 'video', true)
    await page.locator('.work-card').first().click()
    if (kind === 'image') {
      await readyVideo()
      await page.getByRole('button', { name: '下一张', exact: true }).click()
      await expect
        .poll(() =>
          page.locator('.gallery-image').evaluate((node) => (node as HTMLImageElement).naturalHeight)
        )
        .toBe(1920)
    } else {
      await readyVideo()
      expect(await page.locator('video').evaluate((node) => (node as HTMLVideoElement).videoHeight)).toBe(
        1920
      )
    }
    await page.evaluate(() => {
      const v = document.querySelector('video')
      if (v) {
        v.pause()
        v.loop = true
      }
    })
    const check = async () =>
      expect(async () => {
        const layout = await page.evaluate(() => {
          const selectors = [
            '.player-shell',
            '.player-view',
            '.player-body',
            '.stage',
            '.player-footer',
            'video,.gallery-image'
          ]
          return {
            width: innerWidth,
            height: innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            scrollHeight: document.documentElement.scrollHeight,
            boxes: selectors.map((selector) => {
              const node = document.querySelector(selector)!
              const r = node.getBoundingClientRect()
              return {
                selector,
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                right: r.right,
                bottom: r.bottom
              }
            }),
            fit: getComputedStyle(document.querySelector('video,.gallery-image')!).objectFit,
            controls: Array.from(
              document.querySelectorAll(
                '.playback-controls button,.playback-controls select,.playback-controls input'
              )
            )
              .filter((node) => !(node as HTMLInputElement).disabled)
              .map((node) => {
                const r = node.getBoundingClientRect()
                return { x: r.x, y: r.y, right: r.right, bottom: r.bottom }
              })
          }
        })
        expect(layout.scrollHeight, 'portrait content must not expand the app row').toBeLessThanOrEqual(
          layout.height + 1
        )
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1)
        for (const box of [...layout.boxes, ...layout.controls]) {
          expect(box.x).toBeGreaterThanOrEqual(-1)
          expect(box.y).toBeGreaterThanOrEqual(-1)
          expect(box.right).toBeLessThanOrEqual(layout.width + 1)
          expect(box.bottom, JSON.stringify(box)).toBeLessThanOrEqual(layout.height + 1)
        }
        const media = layout.boxes.at(-1)!,
          area = layout.boxes.find((box) => box.selector === '.stage')!
        expect(media.x).toBeCloseTo(area.x, 0)
        expect(media.y).toBeCloseTo(area.y, 0)
        expect(media.width).toBeCloseTo(area.width, 0)
        expect(media.height).toBeCloseTo(area.height, 0)
        expect(area.height).toBeGreaterThan(100)
        expect(layout.fit).toBe('contain')
      }).toPass({ timeout: testTimeout(5000) })
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(({ BrowserWindow }, zoom) => {
        const win = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().startsWith('mylike://ui/')
        )!
        win.setSize(920, 640)
        win.webContents.setZoomFactor(zoom)
      }, zoom)
      await check()
      await expect(page.getByRole('button', { name: '展开左栏', exact: true })).toHaveCount(0)
      await expect
        .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
        .toBeLessThan(1)
      await check()
      await expect(page.locator('.sidebar-region')).toHaveAttribute('inert', '')
      await expect
        .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
        .toBeLessThan(1)
    }
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().startsWith('mylike://ui/')
      )!
      win.webContents.setZoomFactor(1)
      win.setSize(1280, 880)
      win.showInactive()
    })
    await check()
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await check()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await screenshot(info.outputPath(`portrait-${kind}.png`))
  })
}

test('allows starting and changing playback during a background unlike without cancelling its pending write', async () => {
  const { accountId, ids } = await prepareQueue(6)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = true
  })
  expect((await invoke('unlikeStart', { accountId, workIds: ids.slice(0, 2), mode: 'batch' })).ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await expect(page.locator('.work-card').first()).toBeEnabled()
  await page.locator('.work-card').first().click()
  await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await readyVideo()
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(2)
  await page.getByRole('button', { name: '下一条', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = false
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await readyVideo(1)
  await expect.poll(async () => (await invoke('snapshot')).data.unlike.status).toBe('completed')
  const state = (await invoke('snapshot')).data
  expect(state.unlike).toMatchObject({ success: 2, unknown: 0 })
  expect(state.playback.total).toBe(6)
  expect(state.playback.index).toBeGreaterThanOrEqual(1)
  expect((await invoke('query', { accountId })).data.total).toBe(4)
  expect(
    await page.locator('video').evaluate((node) => (node as HTMLVideoElement).error?.code ?? null)
  ).toBeNull()
})

test('cancels an unfinished media request when leaving playback without waiting for the platform timeout', async () => {
  const { ids } = await prepareQueue()
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDelayDetail = id
    ;(globalThis as any).__mylikeDetailDelayMs = 25000
  }, ids[2]!)
  await page.locator('.work-card').first().click()
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/aweme/detail/'))
      )
    )
    .toBe(true)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.getByRole('heading', { name: '喜欢的内容' })).toBeVisible()
  await expect.poll(async () => (await invoke('snapshot')).data.busy, { timeout: 3000 }).toBe(false)
  await expect(page.locator('video,audio')).toHaveCount(0)
})

test('keeps dashboard totals independent of filters and clears data on account switch', async ({}, info) => {
  const { accountId } = await prepareQueue(6)
  await page.getByLabel('搜索内容').fill('队列作品 1')
  await chooseOption('年份筛选', '2023 年')
  await expect(page.locator('.list-caption')).toContainText('6 条内容')
  await page.getByLabel('搜索内容').press('Enter')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('heading', { name: '仪表盘', exact: true })).toBeVisible()
  const overview = page.getByRole('region', { name: '账号与本地概览' })
  await expect(overview.getByRole('heading', { name: /^(早上|下午|晚上)好，我的测试账号/ })).toBeVisible()
  await expect(overview.getByRole('group', { name: '收录作品', exact: true })).toContainText('6')
  await expect(overview.getByRole('group', { name: '视频', exact: true })).toContainText('6')
  await expect(overview).toHaveCSS('background-image', /horizon-.+\.svg/)
  await expect(page.getByRole('region', { name: '往年今日' })).toHaveCount(0)
  await screenshot(info.outputPath('dashboard-dark.png'))
  await expect(page.getByRole('button', { name: '洗牌回看', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '继续播放', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByLabel('搜索内容')).toHaveValue('队列作品 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByLabel('搜索内容').fill('')
  await page.getByLabel('搜索内容').press('Enter')
  await expect(page.locator('.list-caption')).toContainText('6 条内容')
  await screenshot(info.outputPath('library-refresh.png'))
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const second = await invoke('createAccount', { name: '空账号' })
  expect(second.ok).toBe(true)
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toHaveText('空账号未核验')
  await expect(page.getByRole('group', { name: '收录作品', exact: true })).toContainText('0')
  expect((await invoke('libraryOverview', { accountId })).error.code).toBe('ACCOUNT_CHANGED')
  await page.getByRole('button', { name: '切换主题', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(920, 640))
  await expect(overview).toHaveCSS('background-image', /\.svg#day/)
  await expect(overview.getByRole('group', { name: '数据占用', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await screenshot(info.outputPath('dashboard-light-small.png'))
})

test('shows a concise dashboard onboarding entry without starting a browser or task', async ({}, info) => {
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始整理你的喜欢', exact: true })).toBeVisible()
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
  await screenshot(info.outputPath('dashboard-empty.png'))
  await page.locator('.dashboard-welcome').getByRole('button', { name: '添加账号', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('matches native caption colors across themes and playback, scopes collection to the library and shows real metadata usage', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(3)
  const accountButton = page.getByRole('combobox', { name: '当前账号' })
  await expect(accountButton.locator('strong')).toHaveText('我的测试账号')
  await expect(accountButton.locator('small')).toHaveText('测试用户')
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(24, 24, 24)')
  await expect(page.locator('.sidebar')).toHaveCSS('border-right-color', 'rgb(54, 54, 54)')
  const activeNav = page.locator('.nav-item[aria-current="page"]')
  await expect(activeNav).toHaveCSS('color', 'rgb(255, 100, 136)')
  await expect(activeNav).toHaveCSS('background-color', /0\.09\)$/)
  await expect(page.locator('.sidebar nav')).toHaveCSS('row-gap', '7px')
  await expect(page.locator('.sidebar nav svg[fill="currentColor"]')).toHaveCount(6)
  await expect(page.locator('.sidebar')).toHaveCSS('background-color', 'rgb(28, 28, 27)')
  await expect(page.locator('.sidebar .brand-image')).toHaveCSS('width', '68px')
  await expect(page.locator('.nav-label')).toHaveText(['仪表盘', '本地库', '喜欢', '收藏', '任务', '设置'])
  await expect(page.locator('.nav-label').first()).toBeVisible()
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().startsWith('mylike://ui/')
    )!
    const original = win.setTitleBarOverlay.bind(win)
    ;(globalThis as any).__captionStyles = []
    win.setTitleBarOverlay = (options) => {
      ;(globalThis as any).__captionStyles.push(options)
      original(options)
    }
  })
  const caption = () => app.evaluate(() => (globalThis as any).__captionStyles.at(-1))
  const theme = page.getByRole('button', { name: '切换主题', exact: true })
  expect(await theme.evaluate((node) => !!node.closest('.sidebar-account-area'))).toBe(true)
  await theme.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await expect(activeNav).toHaveCSS('color', 'rgb(230, 59, 105)')
  await expect(page.locator('.sidebar')).toHaveCSS('background-color', 'rgb(243, 244, 248)')
  await expect(activeNav).toHaveCSS('background-color', /0\.09\)$/)
  await expect.poll(caption).toMatchObject({ color: '#f2f3f7', symbolColor: '#202436' })
  expect(
    await theme.evaluate(
      (node) =>
        node.getBoundingClientRect().bottom <=
        document.querySelector('.account-section')!.getBoundingClientRect().top
    )
  ).toBe(true)
  for (const tab of ['仪表盘', '任务', '设置']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.locator('.page-header .collection-controls')).toHaveCount(0)
  }
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const overview = (await invoke('libraryOverview', { accountId })).data
  expect(overview.metadataBytes).toBeGreaterThan(0)
  expect(overview.metadataBytes).toBe((await invoke('dataInfo', { accountId })).data.metadataBytes)
  const usage = page.getByRole('group', { name: '数据占用', exact: true })
  const usageOnDisk = await app.evaluate(({ app }) => {
    const { statSync, existsSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = join(app.getPath('userData'), 'mylike.sqlite')
    return [db, db + '-wal', db + '-shm'].reduce(
      (total, path) => total + (existsSync(path) ? statSync(path).size : 0),
      0
    )
  })
  expect(overview.metadataBytes).toBe(usageOnDisk)
  await expect(usage.locator('[title]')).toHaveCount(0)
  expect(await usage.getAttribute('title')).toBeNull()
  await expect(usage.locator('strong')).toHaveText(
    overview.metadataBytes < 1_000_000 ? '<1 MB' : `${Math.round(overview.metadataBytes / 1_000_000)} MB`
  )
  await expect(page.getByRole('group', { name: '其中实况', exact: true })).toHaveCount(0)
  await screenshot(info.outputPath('dashboard-usage-light.png'))
  await theme.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'classic')
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(19, 19, 26)')
  await expect(activeNav).toHaveCSS('background-color', /0\.09\)$/)
  await expect(page.locator('.sidebar')).toHaveCSS('border-right-color', 'rgb(43, 43, 49)')
  await expect(page.locator('.sidebar')).toHaveCSS('background-color', 'rgb(26, 26, 33)')
  await expect(page.getByRole('region', { name: '作品年份分布' })).toHaveCSS(
    'background-color',
    'rgb(43, 43, 49)'
  )
  await expect.poll(caption).toMatchObject({ color: '#13131a', symbolColor: '#ececf2' })
  await screenshot(info.outputPath('dashboard-classic.png'))
  await theme.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(24, 24, 24)')
  await expect(page.locator('.sidebar')).toHaveCSS('border-right-color', 'rgb(54, 54, 54)')
  await expect.poll(caption).toMatchObject({ color: '#181818', symbolColor: '#f2f2f2' })
  for (const name of ['作品年份分布', '作者收录排行']) {
    const chart = page.getByRole('region', { name })
    await expect(chart).toHaveCSS('background-color', 'rgb(54, 54, 54)')
    await expect(chart).toHaveCSS('border-top-color', 'rgb(54, 54, 54)')
  }
  await screenshot(info.outputPath('dashboard-dark.png'))
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.locator('.work-card').first().click()
  await readyVideo()
  await expect(page.locator('.player-footer')).toHaveCSS('background-color', 'rgb(24, 24, 24)')
  await expect(page.locator('.stage')).toHaveCSS('background-color', 'rgb(24, 24, 24)')
  await expect.poll(caption).toMatchObject({ color: '#181818', symbolColor: '#f2f2f2' })
  await screenshot(info.outputPath('player-dark.png'))
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await theme.click()
  await expect.poll(caption).toMatchObject({ color: '#f2f3f7', symbolColor: '#202436' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.page-header .collection-controls')).toBeVisible()
  await screenshot(info.outputPath('library-light-controls.png'))
  await page.locator('.work-card').first().click()
  await readyVideo()
  await expect.poll(caption).toMatchObject({ color: '#111113', symbolColor: '#ececf2' })
  await page.mouse.move(400, 150)
  expect(
    await page
      .getByRole('button', { name: '暂停播放', exact: true })
      .evaluate((node) => getComputedStyle(node).backgroundColor)
  ).toBe('rgba(0, 0, 0, 0)')
  await screenshot(info.outputPath('player-plain-controls.png'))
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect.poll(caption).toMatchObject({ color: '#f2f3f7', symbolColor: '#202436' })
  await theme.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'classic')
  await expect(page.locator('.library-scroll h1')).toHaveCSS('clip-path', 'inset(50%)')
  await expect(page.locator('.library-scroll .page-header')).toHaveCSS('padding-top', '12px')
  await screenshot(info.outputPath('library-classic.png'))
  await app.close()
  await launch()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'classic')
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .getBackgroundColor()
        .toLowerCase()
    )
  ).toBe('#13131a')
})

test('uses themed dropdowns with keyboard selection, disabled options and bounded popovers at small sizes', async ({}, info) => {
  await prepareQueue(4)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .setSize(920, 640)
  )
  const month = page.getByRole('combobox', { name: '月份筛选', exact: true })
  await month.focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('listbox', { name: '月份筛选', exact: true })).toBeVisible()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await expect(month).toHaveText('12 月')
  await chooseOption('月份筛选', '全部月份')
  await expect(page.locator('.list-caption')).toContainText('4 条内容')
  await month.click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Escape')
  await expect(month).toHaveText('全部月份')
  await expect(month).toBeFocused()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('combobox', { name: '播放 / 暂停快捷键', exact: true }).click()
  const disabled = page.getByRole('option', { name: '←', exact: true })
  await expect(disabled).toHaveAttribute('aria-disabled', 'true')
  await disabled.click({ force: true })
  expect((await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause).toBe('Space')
  await page.keyboard.press('Escape')
  const themes = page.getByRole('group', { name: '外观主题', exact: true }).getByRole('button')
  await expect(themes).toHaveText(['白天模式', '经典模式', '黑夜模式'])
  await themes.getByText('白天模式', { exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  const account = page.getByRole('combobox', { name: '当前账号', exact: true })
  for (const zoom of [1, 1.5]) {
    await app.evaluate(
      ({ BrowserWindow }, zoom) =>
        BrowserWindow.getAllWindows()
          .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
          .webContents.setZoomFactor(zoom),
      zoom
    )
    await account.click()
    const popup = page.getByRole('listbox', { name: '当前账号', exact: true })
    await expect(popup).toBeVisible()
    const bounds = await popup.evaluate((node) => {
      const box = node.getBoundingClientRect()
      return {
        top: box.top,
        bottom: box.bottom,
        left: box.left,
        right: box.right,
        width: innerWidth,
        height: innerHeight
      }
    })
    expect(bounds.top).toBeGreaterThanOrEqual(0)
    expect(bounds.left).toBeGreaterThanOrEqual(0)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height)
    await page.keyboard.press('Escape')
  }
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
      .webContents.setZoomFactor(1)
  )
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await month.click()
  await screenshot(info.outputPath('dropdown-light.png'))
  await page.getByRole('searchbox', { name: '搜索内容' }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await expect(page.locator('select')).toHaveCount(0)
})

test('keeps the playlist clear of native window controls while resizing, maximizing, zooming and fullscreen', async ({}, info) => {
  test.setTimeout(testTimeout(75000))
  await prepareQueue(6)
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '显示播放队列', exact: true }).click()
  const windowId = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!.id
  )
  const check = async () => {
    const bounds = await page.evaluate(() => {
      const native = (navigator as any).windowControlsOverlay
      const panel = document.querySelector('.queue-panel')!.getBoundingClientRect()
      const close = document.querySelector('[aria-label="收起播放队列"]')!.getBoundingClientRect()
      // Windows may retain WCO geometry while HTML fullscreen hides its caption controls.
      const nativeBottom =
        !document.fullscreenElement && native?.visible ? native.getTitlebarAreaRect().bottom : 0
      return {
        top: panel.top,
        right: panel.right,
        bottom: panel.bottom,
        closeTop: close.top,
        nativeBottom,
        width: innerWidth,
        height: innerHeight
      }
    })
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.nativeBottom + 6)
    expect(bounds.closeTop).toBeGreaterThan(bounds.nativeBottom)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height)
    await expect(page.getByRole('button', { name: '收起播放队列', exact: true })).toBeVisible()
  }
  try {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(
        ({ BrowserWindow }, { id, zoom }) => {
          const win = BrowserWindow.fromId(id)!
          win.setSize(920, 640)
          win.webContents.setZoomFactor(zoom)
        },
        { id: windowId, zoom }
      )
      await expect(check).toPass({ timeout: 3000 })
      if (zoom === 1) await screenshot(info.outputPath('playlist-window-safe.png'))
    }
    await app.evaluate(({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id)!
      win.webContents.setZoomFactor(1)
      win.maximize()
    }, windowId)
    await expect(check).toPass({ timeout: 3000 })
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windowId)
    await page.getByRole('button', { name: '全屏', exact: true }).click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await check()
    expect(
      await page.locator('.queue-panel').evaluate((node) => node.getBoundingClientRect().top)
    ).toBeLessThan(20)
    await page.getByRole('button', { name: '下一条', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '播放队列', exact: true })).toBeVisible()
    expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await page.getByRole('button', { name: '收起播放队列', exact: true }).click()
    await expect(page.locator('.queue-panel')).toHaveCount(0)
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.hide(), windowId)
  }
})

test('provides readable collection actions and resume banner, unified help links and direct account renaming', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  const collect = page.getByRole('group', { name: '喜欢采集操作' })
  const first = collect.getByRole('button', { name: '更新顶部' }),
    next = collect.getByRole('button', { name: '向下采集' })
  const icon = first.locator('svg')
  const before = await icon.boundingBox()
  await first.hover()
  expect(await icon.boundingBox()).toEqual(before)
  const firstBox = (await first.boundingBox())!
  expect((await next.boundingBox())!.x).toBeGreaterThan(firstBox.x + firstBox.width)
  const box = await collect.boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(160)
  expect(box!.height).toBeGreaterThanOrEqual(32)
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  expect(
    await page.locator('.resume-banner').evaluate((node) => node.getBoundingClientRect().height)
  ).toBeGreaterThanOrEqual(96)
  expect(
    await page.locator('.resume-banner').evaluate((node) => parseFloat(getComputedStyle(node).fontSize))
  ).toBeGreaterThanOrEqual(16)
  await expect(page.locator('.sidebar-bottom')).toHaveCount(0)
  await screenshot(info.outputPath('readable-library.png'))
  await page.getByRole('button', { name: '常见问题', exact: true }).click()
  await expect(page.getByRole('heading', { name: '常见问题', exact: true }).first()).toBeVisible()
  await expect(page.locator('.help-page summary')).toHaveCount(8)
  const searchHelp = page.getByText('怎么在搜索框里按时间找作品？', { exact: true })
  await searchHelp.click()
  await expect(page.locator('details[open]')).toContainText('*/11/30')
  await searchHelp.click()
  await page.getByText('「核验状态」有什么用？为什么核验通过后还有「待确认」？', { exact: true }).click()
  await expect(page.locator('details[open]')).toContainText('检查结果')
  await expect(page.locator('details[open]')).toContainText('不要重复提交')
  await screenshot(info.outputPath('help.png'))
  for (const question of [
    '怎样搜索和按时间回看？',
    '播放时怎么点赞或收藏？',
    '图集和实况怎么播放？',
    '怎么查看评论和回复？',
    '启动时提示“数据目录不可用”怎么办？'
  ])
    await expect(page.getByText(question, { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '使用教程', exact: true })).toHaveCount(0)
  await app.evaluate(({ shell }) => {
    ;(globalThis as any).__projectUrls = []
    shell.openExternal = async (url) => {
      ;(globalThis as any).__projectUrls.push(url)
    }
  })
  await page.getByRole('button', { name: '项目地址', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as any).__projectUrls))
    .toEqual(['https://github.com/Hannah2227/douyin-favorite-MyLike'])
  await chooseOption('当前账号', '修改账号名称')
  const dialog = page.getByRole('dialog', { name: '修改账号名称', exact: true })
  await dialog.getByRole('textbox', { name: '本地账号名称', exact: true }).fill('自定义名称')
  await dialog.getByRole('button', { name: '保存名称', exact: true }).click()
  await expect(page.getByRole('combobox', { name: '当前账号', exact: true })).toHaveText('自定义名称测试用户')
  expect((await invoke('snapshot')).data.accounts.find((a: any) => a.id === accountId)).toMatchObject({
    name: '自定义名称',
    nickname: '测试用户'
  })
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
})

test('synchronizes favorite folders through the page SDK, restores folder cursors after restart and plays only the chosen folder', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  const { accountId } = await prepareQueue(3)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.page-header .collection-controls')).toBeVisible()
  await expect(page.getByRole('group', { name: '喜欢采集操作' })).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = true
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 30000 })
    .toMatchObject({
      stage: 'folder',
      folderId: '9007199254740993999',
      cursor: '9007199254740993977',
      status: 'running'
    })
  const initialCalls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  const allRead = initialCalls.find((call: any) => call.path.includes('/aweme/listcollection/'))
  expect(allRead).toMatchObject({
    method: 'POST',
    count: '20',
    version: '290100',
    csrf: 'DOWNGRADE',
    sdk: 'page-main-world'
  })
  expect(allRead.referrer).toBe(
    'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection'
  )
  expect(initialCalls.every((call: any) => call.count === '20' && call.version === '290100')).toBe(true)
  expect((await invoke('collectionStart', { accountId, mode: 'update' })).error.code).toBe('BUSY')
  const task = (await invoke('snapshot')).data.favorites
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'pause' })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = false
    ;(globalThis as any).__releaseFavorite?.()
  })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await installMedia()
  expect((await invoke('snapshot')).data.favorites).toMatchObject({
    stage: 'folder',
    cursor: '9007199254740993977',
    status: 'paused'
  })
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests?.length ?? 0)).toBe(0)
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 20000 })
    .toMatchObject({ status: 'completed', foldersDone: 2, foldersTotal: 2 })
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(calls[0]).toMatchObject({
    cursor: '9007199254740993977',
    folderId: '9007199254740993999',
    sdk: 'page-main-world'
  })
  const storedFolders = (await invoke('favoriteFolders', { accountId })).data
  expect(storedFolders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: '9007199254740993999', title: '旅行', localCount: 2 }),
      expect.objectContaining({ id: '8', title: '音乐', localCount: 1 })
    ])
  )
  expect(
    (await invoke('query', { accountId, source: 'favorites', folderId: '9007199254740993999' })).data.items
      .map((work: any) => work.id)
      .sort()
  ).toEqual([workId, String(BigInt(workId) + 10n)].sort())
  expect(
    (await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.items.map(
      (work: any) => work.id
    )
  ).toEqual([String(BigInt(workId) + 11n)])
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  await chooseOption('收藏夹筛选', '旅行 · 2')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
  await screenshot(info.outputPath('favorite-folder.png'))
  await page.locator('.work-card').first().click()
  await readyVideo()
  expect((await invoke('snapshot')).data.playback).toMatchObject({ source: 'favorites', total: 2 })
  await expect(page.getByRole('button', { name: '取消当前点赞', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await chooseOption('收藏夹筛选', '音乐 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
  expect((await invoke('libraryOverview', { accountId })).data.total).toBe(5)
})

test('pauses favorite sync on rate limits without changing likes or blindly retrying', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED', cursor: '0', pages: 0 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(1)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('keeps the measured minimum size across repeated launches with window memory enabled', async () => {
  const size = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize())
  expect((await invoke('appPreferences', { preferences: { rememberWindow: true } })).ok).toBe(true)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(640, 450))
  const before = await size()
  for (let i = 0; i < 3; i++) {
    await app.close()
    await launch()
    expect(await size()).toEqual(before)
  }
})

test('persists general and playback settings, restores a visible window, and shows simplified account and storage settings', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await addAccount()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  for (const removed of ['播放倍速', '播放音量', '图集轮播']) {
    await expect(page.getByText(removed, { exact: true })).toHaveCount(0)
  }
  const settingsSearch = page.getByRole('searchbox', { name: '搜索设置' })
  await settingsSearch.fill('不存在的设置')
  await expect(page.getByRole('heading', { name: '通用', exact: true })).toBeVisible()
  await settingsSearch.press('Enter')
  await expect(page.getByText('没有找到相关设置', { exact: true })).toBeVisible()
  await settingsSearch.fill('缩放')
  await settingsSearch.press('Enter')
  await expect(page.getByRole('heading', { name: '通用', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '播放偏好', exact: true })).toBeHidden()
  await page.getByRole('button', { name: '清空设置搜索' }).click()
  await chooseOption('启动时打开', '仪表盘')
  await expect(page.getByRole('slider', { name: '界面缩放' })).toHaveAttribute('step', '5')
  await page.getByRole('slider', { name: '界面缩放' }).fill('110')
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor())
    )
    .toBeCloseTo(1.1)
  await chooseOption('界面动画', '减少动画')
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduce')
  const geometry = await page.evaluate(() => {
    const root = document.querySelector('.settings-scroll')!
    return {
      width: root.clientWidth,
      scroll: root.scrollWidth,
      contentRight: document.querySelector('.settings-content')!.getBoundingClientRect().right,
      viewport: innerWidth
    }
  })
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1)
  expect(geometry.contentRight).toBeLessThanOrEqual(geometry.viewport + 1)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.setBounds({ width: 920, height: 640 })
    win.webContents.setZoomFactor(1.5)
  })
  await expect
    .poll(() => page.locator('.settings-scroll').evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.setBounds({ width: 1320, height: 880 })
    win.webContents.setZoomFactor(1.1)
  })
  await page.getByLabel('进入作品自动播放', { exact: true }).uncheck()
  await page.getByLabel('滚轮切换作品', { exact: true }).uncheck()
  await page.getByLabel('失焦时暂停', { exact: true }).check()
  await chooseOption('快进后退步长', '30 秒')
  await page.getByRole('button', { name: '数据与存储', exact: true }).click()
  await expect(page.getByRole('heading', { name: '数据与存储', exact: true })).toBeVisible()
  const storage = page.locator('#settings-storage')
  await expect(storage.locator('.diagnostics dt')).toHaveText(['数据目录', '元数据文件'])
  expect(await storage.locator('.data-path').getAttribute('title')).toBeNull()
  for (const name of ['立即备份数据库', '检查数据库完整性', '清理页面缓存'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await expect(page.getByText('当前页面缓存', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '导入元数据', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '导出全部本地内容', exact: true })).toHaveCount(0)
  const storageActions = page.locator('#settings-storage .panel-actions').getByRole('button')
  await expect(storageActions).toHaveText(['更改目录', '清理缓存'])
  await storageActions.last().click()
  await expect(page.getByText('缓存已清理，重新浏览时会按需加载。')).toBeVisible()
  await expect(storageActions.first()).toBeEnabled()
  await expect(page.getByRole('button', { name: '关于', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '账号', exact: true }).click()
  await expect(page.locator('#settings-account .panel-actions').getByRole('button')).toHaveText([
    '删除当前账号'
  ])
  await chooseOption('播放 / 暂停快捷键', 'K')
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('KeyK')
  await page.getByTitle('恢复默认快捷键', { exact: true }).click()
  await page
    .getByRole('dialog', { name: '恢复默认快捷键', exact: true })
    .getByRole('button', { name: '恢复默认', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.shortcuts.playPause)
    .toBe('Space')
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '通用', exact: true })
    .click()
  await screenshot(info.outputPath('settings-general.png'))
  const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  const width = Math.min(1100, Math.max(920, workArea.width - 120))
  const height = Math.min(780, Math.max(640, workArea.height - 100))
  await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0]!.setBounds(bounds), {
    x: workArea.x + Math.floor(Math.max(0, workArea.width - width) / 2),
    y: workArea.y + Math.floor(Math.max(0, workArea.height - height) / 2),
    width,
    height
  })
  const bounds = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getNormalBounds()
  )
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.seekStep).toBe(30)
  await app.close()
  await launch('仪表盘')
  expect((await invoke('snapshot')).data).toMatchObject({
    appPreferences: { startupPage: 'dashboard', zoom: 1.1, motion: 'reduce' },
    playbackPreferences: { autoplay: false, wheelNavigation: false, pauseOnBlur: true, seekStep: 30 }
  })
  const restored = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.getNormalBounds()
  )
  console.info('Window restore geometry:', JSON.stringify({ workArea, saved: bounds, restored }))
  expect(restored.x).toBe(bounds.x)
  expect(restored.y).toBe(bounds.y)
  // Windows rounds non-client borders at fractional display scales.
  expect(Math.abs(restored.width - bounds.width)).toBeLessThanOrEqual(8)
  expect(Math.abs(restored.height - bounds.height)).toBeLessThanOrEqual(8)
  expect((await invoke('snapshot')).data.engine.status).toBe('stopped')
})

test('uses focused player shortcuts and keeps inputs and unlike confirmation protected', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: {
      ...preferences,
      shortcuts: { ...preferences.shortcuts, rateCycle: 'KeyV', original: 'KeyC' }
    }
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  for (const name of ['复制作品链接', '播放器快捷键帮助', '展开左栏'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeVisible()
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeHidden()
  await page.keyboard.press('n')
  await expect.poll(async () => (await invoke('snapshot')).data.playbackPreferences.volume).toBe(0)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.keyboard.press('n')
  await page.keyboard.press('v')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('1.25x')
  for (let i = 0; i < 4; i++) await page.keyboard.press('v')
  await expect(page.getByRole('button', { name: '倍速', exact: true })).toHaveText('0.75x')
  await page.keyboard.press('a')
  await expect(page.locator('.continuous-control input')).not.toBeChecked()
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await readyVideo(1)
  await page.keyboard.press('PageDown')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(2)
  await readyVideo(2)
  await page.keyboard.press('PageUp')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(1)
  await readyVideo(1)
  await page.keyboard.press('ArrowUp')
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(0)
  await readyVideo(0)
  await page.keyboard.press('c')
  await expect(page.getByRole('complementary', { name: '作品评论' })).toBeVisible()
  await page.keyboard.press('c')
  await expect(page.getByRole('complementary', { name: '作品评论' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '暂停播放', exact: true })).toBeVisible()
  for (const key of ['b', 'y', 't', 'u']) await page.keyboard.press(key)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect
    .poll(() => page.locator('.sidebar-region').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThan(1)
  await page.getByRole('slider', { name: '音量', exact: true }).focus()
  await page.keyboard.press('q')
  await expect(page.getByRole('complementary', { name: '播放队列' })).toBeHidden()
  await page.locator('.player-time').click()
  await page.keyboard.press('z')
  await expect(page.getByRole('dialog', { name: '取消抖音点赞', exact: true })).toBeVisible()
  expect((await invoke('snapshot')).data.unlike).toBeNull()
  await page.keyboard.press('ArrowDown')
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
  await page.getByRole('button', { name: '取消', exact: true }).click()
  expect((await invoke('snapshot')).data.unlike).toBeNull()
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await screenshot(info.outputPath('player-simplified.png'))
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByLabel('失焦时暂停', { exact: true }).check()
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  await expect(page.locator('#settings-shortcuts [role=combobox]')).toHaveCount(14)
  await screenshot(info.outputPath('settings-shortcuts.png'))
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.getByRole('button', { name: '继续回看', exact: true }).click()
  await readyVideo()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
})

test('uses gallery shortcuts to pin and resume slides while disabling wheel navigation and autoplay when configured', async () => {
  await prepareQueue(2, true)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, autoplay: false, wheelNavigation: false }
  })
  await expect
    .poll(async () => page.evaluate(() => window.mylike.invoke('snapshot', {})))
    .toMatchObject({ ok: true, data: { playbackPreferences: { autoplay: false } } })
  await page.locator('.work-card').first().click()
  await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.gallery-status')).toContainText('2 / 2')
  await expect(page.getByRole('button', { name: '恢复轮播', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '恢复轮播', exact: true }).click()
  await expect(page.getByRole('button', { name: '恢复轮播', exact: true })).toBeHidden()
  await page.getByRole('button', { name: '暂停播放', exact: true }).click()
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('.gallery-status')).toContainText('1 / 2')
  await page.locator('.stage').hover({ position: { x: 30, y: 30 } })
  await page.mouse.wheel(0, 300)
  expect((await invoke('snapshot')).data.playback.index).toBe(0)
})

test('shows compact task cards with direct controls and clear errors at small sizes', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  for (const label of ['自动采集任务', '收藏同步']) {
    const card = page.getByRole('region', { name: label, exact: true })
    await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集'])
  }
  await expect(page.getByRole('button', { name: '核验状态', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '喜欢：采集一页', exact: true })).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  await invoke('favoritesStart', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.favorites?.errorCode).toBe('RATE_LIMITED')
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  const fav = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(fav.getByRole('button', { name: '向下采集', exact: true })).toBeDisabled()
  await expect(
    page.getByRole('region', { name: '自动采集任务' }).getByRole('button', { name: '向下采集', exact: true })
  ).toBeEnabled()
  await screenshot(info.outputPath('tasks-unified.png'))
  await invoke('theme', { theme: 'light' })
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
    w.setSize(920, 640)
    w.webContents.setZoomFactor(1.5)
  })
  await expect
    .poll(() => page.locator('.task-center').evaluate((n) => n.scrollWidth - n.clientWidth))
    .toBeLessThanOrEqual(1)
  await screenshot(info.outputPath('tasks-unified-light-small.png'))
})

test('searches dates on Enter and opens all past media types from the dashboard preview', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  const now = new Date()
  const month = now.getMonth()
  const day = now.getDate()
  const year = now.getFullYear()
  const prefix = `*/${String(month + 1).padStart(2, '0')}`
  const search = `${prefix}/${String(day).padStart(2, '0')}`
  const pastDates = Array.from({ length: 26 }, (_, offset) => new Date(year - offset - 1, month, day))
    .filter((date) => date.getDate() === day)
    .slice(0, 6)
  const rows = [...pastDates, now, new Date(0), new Date(0)].map((date, index) => ({
    aweme_id: String(BigInt(workId) + BigInt(index)),
    desc: index === 7 ? `标题包含 ${search}` : `日期测试作品 ${index + 1}`,
    images: index === 0 ? [{}] : index === 1 ? [{ live_image: {} }] : undefined,
    create_time: Math.floor(date.getTime() / 1000),
    author: { nickname: '日期测试作者' }
  }))
  await app.evaluate((_electron, rows) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { status_code: 0, aweme_list: rows, max_cursor: '0', has_more: 0 }
    }
  }, rows)
  expect((await collectFixture(accountId)).ok).toBe(true)
  const searchBox = page.getByRole('searchbox', { name: '搜索内容' })
  const count = page.locator('.list-caption')
  await expect(count).toContainText('9 条内容')
  await searchBox.fill(search)
  await expect(count).toContainText('9 条内容')
  await searchBox.press('Enter')
  await expect(count).toContainText('8 条内容')
  await searchBox.fill(prefix)
  await searchBox.press('Enter')
  await expect(count).toContainText('1 条内容')

  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const anniversary = page.getByRole('region', { name: '往年今日', exact: true })
  const previews = anniversary.locator('.memory-tabs button')
  await expect(previews).toHaveCount(5)
  await previews.nth(0).click()
  await expect(anniversary.getByRole('img', { name: '图集', exact: true })).toHaveCount(1)
  await previews.nth(1).click()
  const liveBadge = anniversary.getByRole('img', { name: '实况', exact: true })
  await expect(liveBadge.locator('circle')).toHaveCount(2)
  await expect(liveBadge.locator('[stroke-dasharray]')).toHaveCount(0)
  await anniversary.scrollIntoViewIfNeeded()
  await screenshot(info.outputPath('dashboard-anniversary.png'))
  await anniversary.getByRole('button').first().click()
  await expect(searchBox).toHaveValue(search)
  await expect(page.getByRole('button', { name: '全部', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(page.getByText('仅往年 · 按发布时间', { exact: true })).toHaveCount(0)
  await expect(count).toContainText('6 条内容')
  const badges = page.locator('.work-card .type-badge')
  await expect(badges.filter({ has: page.locator('svg') })).toHaveCount(6)
  await expect(page.locator('.work-card').getByRole('img', { name: '图集', exact: true })).toHaveCount(1)
  await expect(page.locator('.work-card').getByRole('img', { name: '实况', exact: true })).toHaveCount(1)
  expect(await badges.allTextContents()).toEqual(Array(6).fill(''))
  await page.getByRole('button', { name: '清空搜索', exact: true }).click()
  await expect(searchBox).toHaveValue('')
  await expect(count).toContainText('9 条内容')
  await searchBox.fill(search)
  await searchBox.press('Enter')
  await expect(count).toContainText('8 条内容')
})

test('opens filtered likes from the dashboard year and author charts', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(12)
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites?.status, { timeout: 40000 })
    .toBe('completed')
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('group', { name: '收录作品', exact: true })).toContainText('12')
  const overview = (await invoke('libraryOverview', { accountId })).data
  expect(overview).toMatchObject({ likes: 12, favorites: 3, overlap: 3, folders: 2 })
  expect(overview.years.reduce((sum: number, day: { count: number }) => sum + day.count, 0)).toBe(12)
  await expect(page.getByRole('region', { name: '内容来源分布' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '任务动态', exact: true })).toHaveCount(0)
  await screenshot(info.outputPath('dashboard-complete.png'))
  await page.getByRole('button', { name: '按年', exact: true }).click()
  await page.getByRole('region', { name: '作品年份分布' }).scrollIntoViewIfNeeded()
  const authors = page.getByRole('region', { name: '作者收录排行' })
  await expect(authors.getByRole('heading', { name: '作者榜' })).toBeVisible()
  const authorBar = authors.getByRole('button', { name: '查看 测试作者 · 9 条喜欢' })
  await expect(authorBar).toBeVisible()
  const fullWidth = (await page.getByRole('region', { name: '账号与本地概览' }).boundingBox())!.width
  for (const chart of [authors, page.getByRole('region', { name: '作品年份分布' })]) {
    const size = (await chart.boundingBox())!
    expect(size.width / fullWidth).toBeCloseTo(1, 2)
    expect(size.height).toBeLessThan(330)
    await expect(chart.locator('i').first()).toBeVisible()
  }
  await expect(authors.locator('.leader').first()).toContainText('测试作者')
  await authors.scrollIntoViewIfNeeded()
  await screenshot(info.outputPath('dashboard-trends.png'))

  await authorBar.click()
  await expect(page.getByRole('heading', { name: '喜欢的内容', exact: true })).toBeVisible()
  await expect(page.locator('.list-caption')).toContainText('9 条内容')
  await expect(page.getByRole('searchbox', { name: '搜索内容' })).toHaveValue('测试作者')
  await expect(page.getByText('作者：测试作者', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '清空搜索', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('12 条内容')

  await page.getByRole('searchbox', { name: '搜索内容' }).fill('队列作品 1')
  await page.getByRole('searchbox', { name: '搜索内容' }).press('Enter')
  await chooseOption('排序方式', '按点赞时间')
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await page.getByRole('button', { name: '按年', exact: true }).click()
  const yearBar = page.getByRole('button', { name: '查看 2023 年 · 12 条喜欢' })
  await yearBar.focus()
  await yearBar.press('Enter')
  await expect(page.getByRole('heading', { name: '喜欢的内容', exact: true })).toBeVisible()
  await expect(page.getByRole('searchbox', { name: '搜索内容' })).toHaveValue('')
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toHaveText('2023 年')
  await expect(page.getByRole('combobox', { name: '排序方式' })).toHaveText('按发布时间')
  await expect(page.locator('.list-caption')).toContainText('12 条内容')

  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏的内容', exact: true })).toBeVisible()
})

test('aligns the activity chart, counts and filters at desktop and compact sizes', async ({}, info) => {
  const id = await addAccount()
  const year = await app.evaluate(({ app }, id) => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
    const year = new Date().getFullYear() - 1
    try {
      db.exec('BEGIN IMMEDIATE')
      const work = db.prepare("INSERT INTO works VALUES(?,?,?,?,NULL,'video',0)")
      const like = db.prepare('INSERT INTO account_items VALUES(?,?,?,1)')
      let index = 1000
      for (const [m, n] of [18, 37, 28, 52, 49, 93, 105, 122, 80, 0, 74, 108].entries()) {
        for (let i = 0; i < n; i++) {
          const key = String(++index)
          work.run(key, '作品' + key, '作者 ' + ((i % 14) + 1), new Date(year, m, 15).getTime() / 1000)
          like.run(id, key, Date.now())
        }
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    return year
  }, id)
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await page.getByRole('button', { name: '按月', exact: true }).click()
  await page.getByRole('button', { name: '上一年', exact: true }).click()
  const bars = page.locator('.chart-column')
  await expect(bars).toHaveCount(12)
  await expect(page.locator('.chart-column[data-peak] strong')).toHaveText('122')
  await expect(page.locator('.chart-column[data-empty] strong')).toHaveText('0')
  await expect(page.locator('.notice.toast')).toBeHidden()
  await screenshot(info.outputPath('monthly.png'))
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith('mylike://ui/'))!
      .setSize(640, 450)
  )
  await page.locator('.activity-card').scrollIntoViewIfNeeded()
  await expect
    .poll(() => page.locator('.dashboard-scroll').evaluate((n) => n.scrollWidth - n.clientWidth))
    .toBeLessThanOrEqual(1)
  await expect
    .poll(() => page.locator('.collection-chart').evaluate((n) => n.scrollWidth - n.clientWidth))
    .toBeLessThanOrEqual(1)
  await screenshot(info.outputPath('compact.png'))
  await bars.nth(7).click()
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toHaveText(year + ' 年')
  await expect(page.locator('.list-caption')).toContainText('122 条内容')
})
test('pages dashboard authors and activity months and opens the selected likes', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const accountId = await addAccount()
  const { year, month } = await app.evaluate(({ app }, accountId) => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
    const today = new Date()
    const year = today.getFullYear()
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
      const work = db.prepare("INSERT INTO works VALUES(?,?,?,?,NULL,'video',0)")
      const like = db.prepare('INSERT INTO account_items VALUES(?,?,?,1)')
      for (let index = 1; index <= 62; index++) {
        const id = String(1000 + index)
        const month =
          index === 60 ? new Date(year - 1, 1, 15) : new Date(year - (index === 61 ? 2 : 0), 0, 15)
        work.run(id, `测试作品 ${index}`, `作者 ${String(index).padStart(2, '0')}`, +month / 1000)
        like.run(accountId, id, Date.now())
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    return { year, month: today.getMonth() + 1 }
  }, accountId)

  const dashboard = page.getByRole('button', { name: '仪表盘', exact: true })
  await dashboard.click()
  const authors = page.getByRole('region', { name: '作者收录排行' })
  const authorPager = authors.getByRole('group', { name: '作者榜分页' })
  const authorBars = authors.getByRole('button', { name: /^查看 作者/ })
  await expect(authorBars).toHaveCount(10)
  await expect(authorBars.first()).toHaveAccessibleName('查看 作者 01 · 1 条喜欢')
  await expect(authorBars.first().locator('strong')).toHaveText('作者 01')
  await expect(authorBars.first().locator('i b')).toBeVisible()
  await expect(authorPager).toContainText('1 / 6')
  await expect(authorPager.getByRole('button', { name: '上一页' })).toBeDisabled()
  for (let n = 1; n < 6; n++) await authorPager.getByRole('button', { name: '下一页' }).click()
  await expect(authorPager).toContainText('6 / 6')
  await expect(authorBars).toHaveCount(10)
  await expect(authorBars.last()).toHaveAccessibleName('查看 作者 60 · 1 条喜欢')
  await authorPager.getByRole('button', { name: '下一页' }).click()
  await expect(authorPager).toContainText('1 / 6')
  await expect(authorBars.first()).toHaveAccessibleName('查看 作者 01 · 1 条喜欢')
  for (let n = 1; n < 6; n++) await authorPager.getByRole('button', { name: '下一页' }).click()
  await authorBars.last().click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.locator('.work-card')).toContainText('测试作品 60')

  await dashboard.click()
  const activity = page.getByRole('region', { name: '作品年份分布' })
  const tabs = activity.getByRole('group', { name: '收录足迹视图' })
  await expect(tabs.getByRole('button')).toHaveText(['按年', '按月'])
  await expect(tabs.getByRole('button', { name: '按年' })).toHaveAttribute('aria-pressed', 'true')
  await expect(activity.locator('.chart-column i').first()).toHaveCSS('animation-name', 'grow-column')
  await expect(authors.locator('.leader b').first()).toHaveCSS('animation-name', 'grow-amount')
  await expect(activity.getByRole('button', { name: '热力图' })).toHaveCount(0)
  const switchToMonths = activity.getByRole('button', { name: '按月', exact: true })
  const previousYear = activity.getByRole('button', { name: '上一年', exact: true })
  const monthBars = activity.getByRole('button', { name: /^查看 \d+ 月/ })
  const yearBar = activity.getByRole('button', { name: `查看 ${year} 年 · 60 条喜欢` })
  await expect(yearBar).toBeVisible()
  await expect(yearBar.locator('.chart-label')).toHaveCSS('font-size', '11px')
  await expect(yearBar.locator('strong')).toHaveCSS('font-size', '12px')
  await switchToMonths.click()
  await expect(switchToMonths).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => tabs.evaluate((el) => getComputedStyle(el, '::before').transform)).not.toBe('none')
  await expect(activity.getByRole('group', { name: '月份分布年份' })).toContainText(`${year} 年`)
  await expect(monthBars).toHaveCount(month)
  await expect(monthBars.first()).toHaveAccessibleName('查看 1 月 · 60 条喜欢')
  await previousYear.click()
  await expect(activity.getByRole('group', { name: '月份分布年份' })).toContainText(`${year - 1} 年`)
  await expect(monthBars).toHaveCount(12)
  await previousYear.click()
  await expect(activity.getByRole('group', { name: '月份分布年份' })).toContainText(`${year - 2} 年`)
  await expect(previousYear).toBeDisabled()
  await activity.getByRole('button', { name: '下一年' }).click()
  await activity.scrollIntoViewIfNeeded()
  await screenshot(info.outputPath('dashboard-monthly-pagination.png'))
  await activity.getByRole('button', { name: '查看 2 月 · 1 条喜欢' }).click()
  await expect(page.getByRole('combobox', { name: '年份筛选' })).toHaveText(`${year - 1} 年`)
  await expect(page.getByRole('combobox', { name: '月份筛选' })).toHaveText('2 月')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await expect(page.locator('.work-card')).toContainText('测试作品 60')
})

test('pages likes, favorites and folders in sets of 100 and scrolls their controls with the cards', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  await prepareScrollableLibrary()
  const firstRow = page.locator('.grid-row').first()
  if (await page.evaluate(() => innerWidth >= 1220)) {
    await expect(firstRow.locator('.work-card')).toHaveCount(5)
  }
  await screenshot(info.outputPath('five-cards.png'))
  const queries = (source: string, folderId: string | null = null) =>
    app.evaluate(
      (_electron, { source, folderId }) =>
        (
          (globalThis as any).__libraryQueries as {
            source: string
            folderId?: string
            offset: number
            limit: number
            ids: string[]
          }[]
        ).filter((row) => row.source === source && (row.folderId ?? null) === folderId),
      { source, folderId }
    )
  const pager = page.getByRole('form', { name: '内容分页' })
  await expect(pager.getByRole('spinbutton')).toHaveCSS('height', '24px')
  await expect(page.locator('.range-play-actions .primary')).toHaveCSS('min-height', '40px')
  await expect(page.locator('.result-total + .export-list')).toBeVisible()
  const types = page.locator('.segmented')
  await expect(types.getByRole('button')).toHaveText(['全部', '视频', '图集'])
  await expect
    .poll(() => types.evaluate((el) => getComputedStyle(el, '::before').transitionProperty))
    .toBe('transform')
  const field = page.locator('.search-field')
  await expect(field.locator('kbd')).toHaveCount(0)
  const before = await field.evaluate((node) => node.clientWidth)
  await page.keyboard.press('Control+k')
  await expect(field.getByRole('searchbox')).toBeFocused()
  await expect.poll(() => field.evaluate((node) => node.clientWidth)).toBeGreaterThan(before)
  await page.locator('.result-total').click()
  await expect(field.getByRole('searchbox')).not.toBeFocused()
  await expect.poll(() => field.evaluate((node) => node.clientWidth)).toBe(before)
  for (const source of ['likes', 'favorites']) {
    if (source === 'favorites') await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('145 条内容')
    await expect(pager.getByRole('spinbutton', { name: '页码' })).toHaveValue('1')
    if (source === 'likes') {
      await page.getByRole('button', { name: '批量选择', exact: true }).click()
      await page.locator('.work-select').first().check()
      await expect(page.locator('.batch-bar')).toContainText('已选 1 条')
    }
    const checkToolbar = async () => {
      await expect(page.locator('.library-list-toolbar')).toHaveCSS('position', 'sticky')
      await expect(page.locator('.list-caption .date-filters')).toBeInViewport()
    }
    await checkToolbar()
    const oldTop = (await page.locator('.page-header').boundingBox())!.y
    await scrollLibraryToEnd()
    await checkToolbar()
    await expect
      .poll(async () => (await page.locator('.page-header').boundingBox())!.y)
      .toBeLessThan(oldTop - 150)
    await expect(pager.getByRole('button', { name: '下一页' })).toBeInViewport()
    await expect(page.locator('.list-caption')).toBeInViewport()
    const scrollTop = (await page.locator('.library-scroll').boundingBox())!.y
    expect(Math.abs((await page.locator('.list-caption').boundingBox())!.y - scrollTop)).toBeLessThan(2)
    if (source === 'likes') await expect(page.locator('.batch-bar')).toBeInViewport()
    expect((await queries(source)).some((row) => row.offset > 0)).toBe(false)
    await pager.getByRole('button', { name: '下一页' }).click()
    await expect
      .poll(async () => (await queries(source)).at(-1))
      .toMatchObject({ offset: 100, limit: 100, ids: expect.any(Array) })
    await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
    expect((await queries(source)).at(-1)!.ids).toHaveLength(45)
    await expect
      .poll(() =>
        page
          .locator('.list-caption')
          .evaluate((el) =>
            Math.abs(
              el.getBoundingClientRect().top - el.closest('.library-scroll')!.getBoundingClientRect().top
            )
          )
      )
      .toBeLessThan(2)
    expect(await page.locator('.work-card').count()).toBeLessThan(45)
    if (source === 'likes') {
      await expect(page.locator('.batch-bar')).toContainText('已选 1 条')
      await page.getByRole('button', { name: '退出选择', exact: true }).click()
    }
    const pageInput = pager.getByRole('spinbutton', { name: '页码' })
    await expect(pager.getByRole('button', { name: '跳转' })).toHaveCount(0)
    await pageInput.focus()
    await expect(pageInput).toHaveCSS('box-shadow', 'none')
    await expect(pageInput).toHaveCSS('border-color', 'rgb(171, 171, 171)')
    await pageInput.fill('0')
    await expect(pageInput).toHaveValue('1')
    expect((await queries(source)).at(-1)?.offset).toBe(100)
    await pageInput.press('Enter')
    await expect.poll(async () => (await queries(source)).at(-1)?.offset).toBe(0)
    await pageInput.fill('999')
    await expect(pageInput).toHaveValue('2')
    await pageInput.press('Enter')
    await expect.poll(async () => (await queries(source)).at(-1)?.offset).toBe(100)
  }
  await chooseOption('收藏夹筛选', '大收藏夹 · 125')
  await expect(page.locator('.list-caption')).toContainText('125 条内容')
  await pager.getByRole('button', { name: '下一页' }).click()
  await expect
    .poll(async () => (await queries('favorites', '9007199254740993999')).at(-1))
    .toMatchObject({ offset: 100, limit: 100, ids: expect.any(Array) })
  expect((await queries('favorites', '9007199254740993999')).at(-1)!.ids).toHaveLength(25)
  await screenshot(info.outputPath('favorites-pagination.png'))
  await chooseOption('收藏夹筛选', '小收藏夹 · 7')
  await expect(page.locator('.list-caption')).toContainText('7 条内容')
  await expect(pager.getByRole('spinbutton', { name: '页码' })).toHaveValue('1')
  await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
})

test('persists continuous browsing, appends likes and folders, and retries a failed batch', async () => {
  const { ids } = await prepareScrollableLibrary()
  const pager = page.getByRole('form', { name: '内容分页' })
  await expect(pager).toBeVisible()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('内容列表浏览方式', '连续滚动')
  await expect.poll(async () => (await invoke('snapshot')).data.appPreferences.libraryMode).toBe('scroll')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(pager).toHaveCount(0)
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = true
  })
  await scrollLibraryToEnd()
  const failure = page.getByRole('alert').filter({ hasText: '加载更多失败' })
  await expect(failure).toContainText('受控下一页读取失败')
  await expect(page.locator('.work-card').first()).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = false
  })
  await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.locator('.library-more')).toHaveCount(0)
  expect(await page.locator('.library-scroll').evaluate((node) => node.scrollTop)).toBeGreaterThan(0)
  await scrollLibraryToEnd()
  await expect(page.locator(`[data-work-id="${ids[0]}"]`)).toBeInViewport()
  expect(await page.locator('.work-card').count()).toBeLessThan(45)

  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await chooseOption('收藏夹筛选', '大收藏夹 · 125')
  await expect(page.locator('.list-caption')).toContainText('125 条内容')
  await expect(pager).toHaveCount(0)
  await scrollLibraryToEnd()
  await expect(page.locator('.library-more')).toHaveCount(0)
  await scrollLibraryToEnd()
  await expect(page.locator(`[data-work-id="${ids[0]}"]`)).toBeInViewport()

  await app.close()
  await launch()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await expect(page.getByRole('form', { name: '内容分页' })).toHaveCount(0)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await chooseOption('内容列表浏览方式', '分页')
  await expect.poll(async () => (await invoke('snapshot')).data.appPreferences.libraryMode).toBe('paged')
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('1')
})

test('drag-selects each crossed card once and keeps single-click selection', async () => {
  await prepareQueue(12, false, false, '这是一条用于检查单行省略的很长标题。'.repeat(10))
  const cards = page.locator('.work-card')
  const first = cards.first()
  await expect(first.locator('h3')).toHaveCSS('white-space', 'nowrap')
  expect(await first.locator('h3').evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  const start = (await first.locator('.cover').boundingBox())!
  const end = (await cards.nth(2).locator('.cover').boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(end.x + end.width / 2, y)
  await page.mouse.move(x, y)
  await page.mouse.up()
  await expect(page.locator('.work-select:checked')).toHaveCount(3)
  await expect(page.locator('.batch-bar')).toContainText('已选 3 条')
  await first.click()
  await expect(page.locator('.work-select:checked')).toHaveCount(2)
})

test('refreshes a deep continuous viewport in a 50k library with bounded reads and retains the visible work', async () => {
  test.setTimeout(testTimeout(60000))
  const { accountId } = await prepareScrollableLibrary()
  const scrollOffset = await page.evaluate(() => {
    const grid = document.querySelector<HTMLElement>('.virtual-grid')!
    const [first, second] = grid.querySelectorAll('.grid-row')
    const columns = first!.childElementCount
    const height = second!.getBoundingClientRect().top - first!.getBoundingClientRect().top
    const toolbar = document.querySelector<HTMLElement>('.library-list-toolbar')!
    return grid.offsetTop + Math.floor(39935 / columns) * height - toolbar.offsetHeight + 10
  })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await invoke('appPreferences', { preferences: { libraryMode: 'scroll' } })
  await app.evaluate(({ app }, accountId) => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
    try {
      db.exec('BEGIN IMMEDIATE')
      db.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50000)
        INSERT INTO works SELECT CAST(8000000000000000+i AS TEXT),'作品 '||i,'作者',1690000000,NULL,'video',0 FROM n
      `)
      db.prepare(
        `
        INSERT INTO account_items(accountId,workId,firstSeen)
        SELECT ?,id,0 FROM works WHERE id BETWEEN '8000000000000001' AND '8000000000050000'
      `
      ).run(accountId)
      db.exec('COMMIT')
      ;(globalThis as any).__mylikeQueueWorks = Array.from({ length: 15 }, (_, i) =>
        String(9000000000000000n + BigInt(i))
      )
    } finally {
      db.close()
    }
  }, accountId)
  await page.evaluate(
    ({ accountId, scrollOffset }) => {
      localStorage.setItem(
        'mylike.browse.v1.' + accountId + '.likes',
        JSON.stringify({
          mode: 'scroll',
          page: 450,
          viewport: 400,
          scroll: scrollOffset,
          filter: {}
        })
      )
    },
    { accountId, scrollOffset }
  )
  await page.reload()
  await expect(page.locator('.list-caption')).toContainText('50145 条内容')
  const visibleAnchor = () =>
    page.evaluate(() => {
      const toolbar = document.querySelector('.library-list-toolbar')!.getBoundingClientRect()
      const view = document.querySelector('.library-scroll')!.getBoundingClientRect()
      const cards = [...document.querySelectorAll<HTMLElement>('[data-work-id]')]
      const card = cards.find((item) => {
        const top = item.getBoundingClientRect().top
        return top >= toolbar.bottom && top < view.bottom
      })
      return {
        id: card?.dataset.workId,
        top: card?.getBoundingClientRect().top ?? 0,
        offset: document.querySelector('.library-scroll')!.scrollTop,
        rows: [...document.querySelectorAll<HTMLElement>('.grid-row')].map((node) => node.style.transform)
      }
    })
  await expect.poll(visibleAnchor).toMatchObject({ id: expect.stringMatching(/^8/) })
  const anchor = await visibleAnchor()
  await app.evaluate(() => {
    ;(globalThis as any).__libraryQueries = []
  })
  const start = performance.now()
  expect((await collectFixture(accountId)).ok).toBe(true)
  await expect(page.locator('.list-caption')).toContainText('50160 条内容')
  const offsets = await app.evaluate(() => (globalThis as any).__libraryQueries.map((row: any) => row.offset))
  expect(offsets).toHaveLength(3)
  expect(offsets.every((offset: number) => offset >= 39800 && offset <= 40000)).toBe(true)
  const card = page.locator(`[data-work-id="${anchor.id}"]`)
  await expect(card).toBeInViewport()
  expect(Math.abs((await card.boundingBox())!.y - anchor.top)).toBeLessThan(4)
  console.log('50k continuous refresh:', { offsets, elapsedMs: Math.round(performance.now() - start) })
})

test('scrolls the library while dragging at an edge and stops on release', async () => {
  await prepareQueue(45)
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  const first = (await page.locator('.work-card .cover').first().boundingBox())!
  const root = page.locator('.library-scroll')
  const viewport = (await root.boundingBox())!
  const x = first.x + first.width / 2
  await page.mouse.move(x, first.y + first.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, viewport.y + viewport.height - 12, { steps: 6 })
  await expect.poll(() => root.evaluate((node) => node.scrollTop)).toBeGreaterThan(550)
  await page.mouse.up()
  const count = Number((await page.locator('.batch-bar strong').innerText()).match(/\d+/)?.[0])
  expect(count).toBeGreaterThan(2)
  const offset = await root.evaluate((node) => node.scrollTop)
  await page.waitForTimeout(250)
  expect(await root.evaluate((node) => node.scrollTop)).toBe(offset)
})

test('restores account-scoped filters, sort, folder, and page after restart', async () => {
  const { accountId } = await prepareScrollableLibrary()
  await page.getByRole('searchbox', { name: '搜索内容' }).fill('队列作品')
  await page.getByRole('searchbox', { name: '搜索内容' }).press('Enter')
  await chooseOption('排序方式', '按点赞时间')
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.locator('.work-card').first()).toBeVisible()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await chooseOption('收藏夹筛选', '大收藏夹 · 125')
  await expect(page.locator('.list-caption')).toContainText('125 条内容')
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.locator('.work-card').first()).toBeVisible()

  await app.close()
  await launch()
  await expect(page.getByRole('searchbox', { name: '搜索内容' })).toHaveValue('队列作品')
  await expect(page.getByRole('combobox', { name: '排序方式' })).toHaveText('按点赞时间')
  await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('2')
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('combobox', { name: '收藏夹筛选' })).toHaveText('大收藏夹 · 125')
  await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('2')
  await expect(page.getByRole('searchbox', { name: '搜索内容' })).toHaveValue('')
  expect((await invoke('snapshot')).data.activeAccountId).toBe(accountId)
})

test('auto-skips confirmed unavailable works but waits for a decision on ambiguous failures', async () => {
  const { ids } = await prepareQueue(3)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, autoplay: true, continuous: true } })
  await app.evaluate(
    (_electron, [confirmed, unknown]) => {
      ;(globalThis as any).__mylikeDetailFailures = { [confirmed!]: 'confirmed', [unknown!]: 'unknown' }
    },
    [ids[2], ids[1]]
  )
  await page.locator('.work-card').first().click()
  await expect(page.getByRole('heading', { name: '作品当前不可访问' })).toBeVisible()
  const failure = page.locator('.stage-message').filter({ hasText: '暂时无法播放' })
  await expect(failure).toBeVisible()
  await expect(failure.getByRole('button', { name: '刷新地址重试' })).toBeVisible()
  await page.waitForTimeout(850)
  expect((await invoke('snapshot')).data.playback.index).toBe(1)
  await failure.getByRole('button', { name: '下一条', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.playback.index).toBe(2)
})

for (const [label, gallery, source] of [
  ['video likes', false, 'likes'],
  ['live-photo favorites', true, 'favorites']
] as const) {
  test('updates covers only from playback details: ' + label, async () => {
    const { accountId, ids } = await prepareQueue(45, gallery)
    const currentId = ids.at(-1)!
    const fresh = 'https://fixture.douyinpic.com/played.svg'
    await app.evaluate(
      ({ app }, { accountId, currentId, fresh, source }) => {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
        const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
        const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
        try {
          db.prepare(
            "UPDATE works SET coverUrl='https://fixture.douyinpic.com/expired-cover-' || id || '.svg'"
          ).run()
          if (source === 'favorites')
            db.prepare(
              'INSERT INTO saved_items SELECT accountId,workId,firstSeen FROM account_items WHERE accountId=?'
            ).run(accountId)
        } finally {
          db.close()
        }
        ;(globalThis as any).__mylikeCoverUrls = { [currentId]: fresh }
        ;(globalThis as any).__mylikeTestCalls.length = 0
      },
      { accountId, currentId, fresh, source }
    )
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .showInactive()
    })
    await page.reload()
    if (source === 'favorites') await page.getByRole('button', { name: '收藏', exact: true }).click()
    await expect(page.locator('.list-caption')).toContainText('45 条内容')
    await expect(page.locator(`[data-work-id="${currentId}"] .cover img`)).toHaveCount(0)
    await scrollLibraryToEnd()
    await page.waitForTimeout(1200)
    await page.locator('.library-scroll').evaluate((node) => {
      node.scrollTop = 0
    })
    await page.waitForTimeout(1200)
    expect(await app.evaluate(() => (globalThis as any).__mylikeTestCalls.length)).toBe(0)

    const revision = (await invoke('snapshot')).data.libraryRevision
    const before = (await invoke('query', { accountId, source })).data.items.find(
      (item: any) => item.id === currentId
    )
    await page.locator('.work-card').first().click()
    await expect
      .poll(
        async () =>
          (await invoke('query', { accountId, source })).data.items.find((item: any) => item.id === currentId)
            .coverUrl
      )
      .toBe(fresh)
    const saved = (await invoke('query', { accountId, source })).data
    expect(saved.total).toBe(45)
    expect((await invoke('snapshot')).data.libraryRevision).toBe(revision)
    expect(saved.items.find((item: any) => item.id === currentId)).toEqual({ ...before, coverUrl: fresh })
    await expect(page.locator('.work-card .cover img')).toHaveCount(0)
    await page.getByRole('button', { name: '返回内容库', exact: true }).click()
    const cover = page.locator(`[data-work-id="${currentId}"] .cover img`)
    await expect(cover).toHaveAttribute('src', fresh)
    await expect(cover).toHaveJSProperty('naturalWidth', 640)
    const calls: string[] = await app.evaluate(() => (globalThis as any).__mylikeTestCalls)
    expect(calls.filter((value) => new URL(value).pathname.includes('/multi/'))).toEqual([])
    expect(
      calls.filter((value) => {
        const url = new URL(value)
        return (
          url.pathname === '/aweme/v1/web/aweme/detail/' && url.searchParams.get('aweme_id') === currentId
        )
      })
    ).toHaveLength(1)
  })
}

test('manages local folders and adds or removes a work from playback without changing likes', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  const { accountId, ids } = await prepareQueue(3)
  await expect(page.locator('.sidebar nav .nav-item').nth(0)).toHaveText('仪表盘')
  await expect(page.locator('.sidebar nav .nav-item').nth(1)).toHaveText('本地库')
  await page.getByRole('button', { name: '本地库', exact: true }).click()
  const folderSelect = page.getByRole('combobox', { name: '本地文件夹' })
  await expect(folderSelect).toHaveCount(0)
  await expect(page.getByText('还没有本地文件夹', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await page.locator('.work-card').first().click()
  await readyVideo()
  const outline = page.getByRole('button', { name: '加入本地库', exact: true })
  const filled = page.getByRole('button', { name: '管理本地归类', exact: true })
  await expect(outline.locator('svg')).toHaveAttribute('fill', 'none')
  await outline.click()
  const picker = page.getByRole('dialog', { name: '加入本地库', exact: true })
  await expect(picker.getByRole('checkbox')).toHaveCount(0)
  await expect(picker.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await picker.getByRole('button', { name: '新建', exact: true }).click()
  await picker.getByRole('textbox', { name: '本地文件夹名称' }).fill('回看清单')
  await picker.getByRole('button', { name: '保存', exact: true }).click()
  await expect(filled.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(filled).toHaveCSS('color', 'rgb(255, 78, 89)')

  const remove = picker.getByRole('button', { name: '移出所选夹', exact: true })
  const confirmation = page.getByRole('dialog', { name: '移出所选文件夹', exact: true })
  const skip = confirmation.getByRole('checkbox', { name: '下次不再提示', exact: true })
  await filled.click()
  await expect(remove).toBeDisabled()
  await picker.getByRole('checkbox', { name: '回看清单' }).check()
  await remove.click()
  await skip.check()
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await remove.click()
  await expect(skip).not.toBeChecked()
  await skip.check()
  await confirmation.getByRole('button', { name: '确认移除', exact: true }).click()
  await expect(outline).toBeVisible()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playbackPreferences.confirmLocalRemoval)
    .toBe(false)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
  await outline.click()
  await picker.getByRole('checkbox', { name: '回看清单' }).check()
  await picker.getByRole('button', { name: '保存', exact: true }).click()
  await expect(filled).toBeVisible()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '本地库', exact: true }).click()
  await expect(folderSelect).toContainText('回看清单')
  await screenshot(info.outputPath('local-library.png'))
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.locator('.work-card').first().click()
  await readyVideo()
  const queue = (await invoke('snapshot')).data.playback as QueueState
  expect(queue.source).toBe('local')
  expect(queue.work.id).toBe(ids[2])
  await expect(
    page.locator('.playback-controls .like-control, .playback-controls .favorite-control')
  ).toHaveCount(0)
  await filled.click()
  await picker.getByRole('checkbox', { name: '回看清单' }).check()
  await remove.click()
  await expect(outline).toBeVisible()
  await expect(confirmation).toHaveCount(0)
  expect((await invoke('query', { accountId, source: 'local' })).data.total).toBe(0)
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()

  await page.getByRole('button', { name: '新建文件夹', exact: true }).click()
  const manager = page.getByRole('dialog', { name: '管理本地文件夹' })
  await manager.getByRole('textbox', { name: '本地文件夹名称' }).fill('稍后看')
  await manager.getByRole('button', { name: '保存', exact: true }).click()
  await expect(manager.getByRole('button', { name: '重命名 稍后看' })).toBeVisible()
  await manager.getByRole('button', { name: '重命名 回看清单' }).click()
  await manager.getByRole('textbox', { name: '本地文件夹名称' }).fill('运动')
  await manager.getByRole('button', { name: '保存', exact: true }).click()
  await manager.getByRole('button', { name: '删除 运动' }).click()
  await manager.getByRole('button', { name: '确认删除文件夹' }).click()
  await manager.getByRole('button', { name: '关闭文件夹管理' }).click()
  await folderSelect.click()
  await expect(page.getByRole('option', { name: /运动/ })).toHaveCount(0)
  await expect(page.getByRole('option')).toHaveCount(1)
  await page.getByRole('option', { name: '稍后看 · 0' }).click()
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await expect(folderSelect).toHaveText('稍后看 · 0')
  expect((await invoke('query', { accountId, source: 'local' })).data.total).toBe(0)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
})

test('copies and moves selected local works and refreshes folder counts', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareQueue(3)
  for (const [newFolder, workIds] of [
    ['来源夹', ids.slice(0, 2)],
    ['目标夹', ids.slice(0, 1)],
    ['另一个夹', ids.slice(1, 2)]
  ] as const) {
    expect((await invoke('localAdd', { accountId, workIds, folderIds: [], newFolder })).ok).toBe(true)
  }
  await page.getByRole('button', { name: '本地库', exact: true }).click()
  const folders = page.getByRole('combobox', { name: '本地文件夹' })
  await chooseOption('本地文件夹', '来源夹 · 2')
  const verifyFolderCounts = async (source: number, destination: number) => {
    await expect(folders).toHaveText('来源夹 · ' + source)
    await folders.click()
    await expect(page.getByRole('option', { name: '目标夹 · ' + destination })).toBeVisible()
    await page.keyboard.press('Escape')
  }
  await verifyFolderCounts(2, 1)
  const selectAll = async () => {
    await page.getByRole('button', { name: '批量选择', exact: true }).click()
    await page.getByRole('button', { name: '全选', exact: true }).click()
    await expect(page.getByText('已选 2 条', { exact: true })).toBeVisible()
  }
  const transfer = async (action: '复制' | '移动') => {
    await selectAll()
    await page.getByRole('button', { name: action + '到', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: action + '到文件夹', exact: true })
    await expect(dialog.getByRole('radio', { name: '来源夹', exact: true })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: '确认' + action, exact: true })).toBeDisabled()
    await dialog.getByRole('radio', { name: '目标夹', exact: true }).check()
    await dialog.getByRole('button', { name: '确认' + action, exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }

  await transfer('复制')
  await expect(page.getByText('已复制 1 条作品。1 条原已在目标文件夹。', { exact: true })).toBeVisible()
  await verifyFolderCounts(2, 2)

  await transfer('移动')
  await verifyFolderCounts(0, 2)
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await chooseOption('本地文件夹', '另一个夹 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await chooseOption('本地文件夹', '目标夹 · 2')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
})

test('inverts the full filtered selection across pages in likes and a favorite folder', async ({}, info) => {
  test.setTimeout(testTimeout(60000))
  const { accountId, ids } = await prepareQueue(205)
  await app.evaluate(
    ({ app }, { accountId, ids }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      try {
        db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
        db.prepare(
          'INSERT INTO saved_items SELECT accountId,workId,firstSeen FROM account_items WHERE accountId=?'
        ).run(accountId)
        db.prepare('INSERT INTO saved_folders VALUES(?,?,?,?,?)').run(
          accountId,
          '8',
          '反选测试',
          150,
          'fixture'
        )
        const insert = db.prepare('INSERT INTO saved_members VALUES(?,?,?,?)')
        ids.slice(0, 150).forEach((id) => insert.run(accountId, '8', id, 'fixture'))
        db.exec('COMMIT')
      } finally {
        db.close()
      }
    },
    { accountId, ids }
  )
  await page.reload()
  for (const [source, total] of [
    ['喜欢', 205],
    ['收藏', 150]
  ] as const) {
    await page.getByRole('button', { name: source, exact: true }).click()
    if (source === '收藏') await chooseOption('收藏夹筛选', '反选测试 · 150')
    await expect(page.locator('.list-caption')).toContainText(total + ' 条内容')
    await page.getByRole('button', { name: '批量选择', exact: true }).click()
    const first = page.getByRole('checkbox', { name: '选择 队列作品 ' + total, exact: true })
    await first.check()
    await page.getByRole('button', { name: '反选', exact: true }).click()
    await expect(page.getByLabel('批量操作')).toContainText('已选 ' + (total - 1) + ' 条')
    await expect(first).not.toBeChecked()
    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('2')
    await expect(page.locator('.work-select').first()).toBeChecked()
    await page.getByRole('button', { name: '反选', exact: true }).click()
    await expect(page.getByLabel('批量操作')).toContainText('已选 1 条')
    await page.getByRole('button', { name: '上一页', exact: true }).click()
    await expect(first).toBeChecked()
    if (source === '收藏') await screenshot(info.outputPath('inverse-selection.png'))
    await page.getByRole('button', { name: '反选', exact: true }).click()
    await expect(page.getByLabel('批量操作')).toContainText('已选 ' + (total - 1) + ' 条')
    await page.getByRole('button', { name: '全选', exact: true }).click()
    await expect(page.getByLabel('批量操作')).toContainText('已选 ' + total + ' 条')
    await page.getByRole('button', { name: '反选', exact: true }).click()
    await expect(page.getByLabel('批量操作')).toContainText('已选 0 条')
    await page.getByRole('button', { name: '退出选择', exact: true }).click()
  }
})

test('keeps the page controls after a page error and retries the requested page', async () => {
  await prepareScrollableLibrary()
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = true
  })
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await expect(page.getByRole('heading', { name: '内容读取失败' })).toBeVisible()
  await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('2')
  const attempts = () =>
    app.evaluate(
      () =>
        (globalThis as any).__libraryQueries.filter(
          (row: any) => row.source === 'likes' && row.offset === 100
        ).length
    )
  expect(await attempts()).toBe(1)
  await app.evaluate(() => {
    ;(globalThis as any).__failLibraryMore = false
  })
  await page.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(page.locator('.work-card').first()).toBeVisible()
  await expect.poll(attempts).toBe(2)
})

test('keeps the previous grid inert until the new filter is ready', async () => {
  await prepareScrollableLibrary(true)
  const grid = page.locator('.library-grid-area')
  const first = grid.locator('.work-item').first()
  await page.locator('.library-scroll').evaluate((n) => {
    n.scrollTop = 450
  })
  await expect(first).toBeVisible()
  const previous = await first.getAttribute('data-work-id')
  await app.evaluate(() => {
    ;(globalThis as any).__holdFilter = true
  })
  await page.getByRole('button', { name: '图集', exact: true }).click()
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseFilter)).toBe('function')
  await expect(grid).toHaveAttribute('inert', '')
  await expect(first).toHaveAttribute('data-work-id', previous!)
  await expect(page.locator('.library-pagination')).toBeVisible()
  await app.evaluate(() => {
    const g = globalThis as any
    g.__holdFilter = false
    g.__releaseFilter()
  })
  await expect(grid).not.toHaveAttribute('inert', '')
  await expect
    .poll(() =>
      page
        .locator('.library-scroll')
        .evaluate((n) =>
          Math.abs(
            n.getBoundingClientRect().top - n.querySelector('.list-caption')!.getBoundingClientRect().top
          )
        )
    )
    .toBeLessThan(2)
  await expect(page.locator('.list-caption')).toContainText('72 条内容')
})
test('discards a delayed page after changing filters or account', async () => {
  await prepareScrollableLibrary(true)
  const holdPage = async () => {
    await app.evaluate(() => {
      ;(globalThis as any).__holdLibraryMore = true
    })
    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLibraryPage))
      .toBe('function')
  }
  const release = () =>
    app.evaluate(() => {
      const g = globalThis as any
      g.__holdLibraryMore = false
      g.__releaseLibraryPage()
      g.__releaseLibraryPage = null
    })
  await holdPage()
  await expect(page.locator('.library-grid-area')).toHaveAttribute('inert', '')
  await expect(page.locator('.work-card').first()).toBeVisible()
  await page.getByRole('button', { name: '图集', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('72 条内容')
  await release()
  await expect(page.locator('.work-card').getByRole('img', { name: '视频', exact: true })).toHaveCount(0)
  await expect(page.getByRole('spinbutton', { name: '页码' })).toHaveValue('1')
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('145 条内容')
  await holdPage()
  await invoke('createAccount', { name: '空白账号' })
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await release()
  await expect(page.locator('.work-card')).toHaveCount(0)
  await expect(page.getByRole('form', { name: '内容分页' })).toHaveCount(0)
})

test('marks safe title and sidebar drag regions while keeping controls interactive', async () => {
  await prepareQueue(1)
  const regions = await page.evaluate(() => {
    const region = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!).getPropertyValue('-webkit-app-region')
    return {
      bar: region('.window-bar'),
      header: region('.page-header'),
      brand: region('.brand'),
      search: region('.search-field'),
      button: region('.header-actions button'),
      sidebarTop: getComputedStyle(document.querySelector('.sidebar')!, '::before').getPropertyValue(
        '-webkit-app-region'
      )
    }
  })
  expect(regions).toEqual({
    bar: 'drag',
    header: 'drag',
    brand: 'drag',
    search: 'no-drag',
    button: 'no-drag',
    sidebarTop: 'drag'
  })
  await page.getByRole('searchbox', { name: '搜索内容', exact: true }).fill('队列')
  await page.getByRole('searchbox', { name: '搜索内容', exact: true }).press('Enter')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.locator('.work-card').first().click()
  await readyVideo()
  await expect
    .poll(() =>
      page
        .locator('.player-heading')
        .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
    )
    .toBe('drag')
  expect(
    await page
      .getByRole('button', { name: '返回内容库', exact: true })
      .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
  ).toBe('no-drag')
  await page.getByRole('button', { name: '全屏', exact: true }).click()
  await expect
    .poll(() =>
      page
        .locator('.player-heading')
        .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region'))
    )
    .toBe('no-drag')
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: '喜欢的内容', exact: true })).toBeVisible()
})

test('reports task history read failures without an empty-state claim and allows an explicit retry', async () => {
  await addAccount()
  // Intercept only this isolated app's history read; all other IPC retains its real trust checks.
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    if (!handler) throw new Error('Missing test IPC handler')
    ;(globalThis as any).__failHistory = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, command, input) =>
      command === 'unlikeHistory' && (globalThis as any).__failHistory
        ? { ok: false, error: { code: 'READ_FAILED', message: '受控历史读取失败' } }
        : handler(event, command, input)
    )
  }, CHANNEL)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('受控历史读取失败')
  await expect(page.getByText('任务记录暂时无法读取', { exact: true })).toBeVisible()
  await expect(page.getByText('还没有任务', { exact: true })).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__failHistory = false
  })
  await page.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText('暂无记录')
})

test('keeps history results scoped while changing records and accounts', async ({}, info) => {
  const accountId = await addAccount()
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      const tasks = ['first-task', 'second-task'].map((id, index) => ({
        id,
        accountId,
        remoteId: 'fixture',
        mode: 'single',
        status: index ? 'completed' : 'paused',
        createdAt: Date.now() - index * 86400000,
        updatedAt: Date.now(),
        total: 1,
        pending: 0,
        inflight: 0,
        success: 0,
        failed: 0,
        unknown: 1,
        reason: '受控未知结果',
        errorCode: 'WRITE_UNKNOWN'
      }))
      ;(globalThis as any).__holdResult = true
      ;(globalThis as any).__verifiedTargets = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (input?.accountId === accountId) {
          if (command === 'unlikeHistory') return { ok: true, data: tasks }
          if (command === 'unlikeItems') {
            const second = input.taskId === 'second-task'
            if (second && (globalThis as any).__holdResult)
              await new Promise<void>((resolve) => {
                ;(globalThis as any).__releaseResult = resolve
              })
            return {
              ok: true,
              data: {
                total: 1,
                items: [
                  {
                    position: 0,
                    workId: second ? '7381234567890123457' : '7381234567890123456',
                    title: second ? '第二项结果' : '第一项结果',
                    status: 'unknown',
                    reason: null,
                    errorCode: 'WRITE_UNKNOWN'
                  }
                ]
              }
            }
          }
          if (command === 'unlikeVerify') {
            ;(globalThis as any).__verifiedTargets.push(input)
            return { ok: true, data: null }
          }
        }
        return handler(event, command, input)
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.getByText('第一项结果', { exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: '取消点赞历史任务', exact: true }).click()
  await page.getByRole('option').nth(1).click()
  await expect(page.getByText('第一项结果', { exact: true })).toHaveCount(0)
  await expect(
    page
      .getByRole('region', { name: '取消点赞任务', exact: true })
      .locator('.simple-task-actions')
      .getByRole('button', { name: '检查结果', exact: true })
  ).toBeDisabled()
  await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releaseResult)).toBe('function')
  await app.evaluate(() => {
    ;(globalThis as any).__holdResult = false
    ;(globalThis as any).__releaseResult()
  })
  await expect(page.getByText('第二项结果', { exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText(
    '有 1 条操作需要确认'
  )
  await page
    .getByRole('region', { name: '取消点赞任务', exact: true })
    .locator('.simple-task-actions')
    .getByRole('button', { name: '检查结果', exact: true })
    .click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as any).__verifiedTargets))
    .toEqual([{ accountId, taskId: 'second-task', workId: '7381234567890123457' }])
  await screenshot(info.outputPath('tasks-unknown-results.png'))
  await invoke('createAccount', { name: '另一个账号' })
  await expect(page.getByRole('region', { name: '取消点赞任务', exact: true })).toContainText('暂无记录')
  await expect(page.getByText('第二项结果', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '检查结果', exact: true })).toHaveCount(0)
})

test('checks a fixed paged set of uncertain results without repeating writes or waiting for the write endpoint', async () => {
  const accountId = await addAccount()
  await app.evaluate(
    ({ ipcMain }, { channel, accountId }) => {
      const handler = (ipcMain as any)._invokeHandlers.get(channel)
      if (!handler) throw new Error('Missing test IPC handler')
      const task = {
        id: 'paged-uncertain-results',
        accountId,
        remoteId: 'fixture',
        source: 'likes',
        mode: 'batch',
        status: 'completed',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        total: 103,
        pending: 0,
        inflight: 0,
        success: 0,
        failed: 0,
        unknown: 103,
        reason: '受控未知结果',
        errorCode: 'TIMEOUT' as string | null
      }
      const items = Array.from({ length: 103 }, (_, index) => ({
        position: index,
        workId: String(7381234567890123456n + BigInt(index)),
        title: '需要检查的作品 ' + (index + 1),
        status: 'unknown',
        reason: null,
        errorCode: 'TIMEOUT'
      }))
      const globals = globalThis as any
      globals.__pagedVerified = []
      globals.__pagedReads = []
      globals.__unexpectedResultWrites = []
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, command, input) => {
        if (command === 'snapshot') {
          const result = await handler(event, command, input)
          if (result.ok)
            result.data.recovery = [
              { accountId, operation: 'unlike', code: 'RATE_LIMITED', retryAt: Date.now() + 60000 }
            ]
          return result
        }
        if (input?.accountId === accountId) {
          if (command === 'unlikeHistory') return { ok: true, data: [task] }
          if (command === 'unlikeItems') {
            const available = input.issuesOnly ? items.filter((item) => item.status === 'unknown') : items
            globals.__pagedReads.push({
              offset: input.offset,
              limit: input.limit,
              issuesOnly: !!input.issuesOnly
            })
            return {
              ok: true,
              data: {
                total: available.length,
                items: available.slice(input.offset, input.offset + input.limit)
              }
            }
          }
          if (command === 'unlikeVerify') {
            const item = items.find((item) => item.workId === input.workId)
            if (!item || item.status !== 'unknown') throw Error('Repeated or unexpected target')
            globals.__pagedVerified.push(input.workId)
            item.status = 'success'
            task.unknown--
            task.success++
            if (!task.unknown) {
              task.errorCode = null
              task.reason = '操作结果已保存。'
            }
            return { ok: true, data: task }
          }
          if (command === 'unlikeStart' || command === 'unlikeControl') {
            globals.__unexpectedResultWrites.push({ command, input })
            return { ok: false, error: { code: 'UNEXPECTED_WRITE', message: '检查结果不得重发写操作' } }
          }
        }
        return handler(event, command, input)
      })
    },
    { channel: CHANNEL, accountId }
  )
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const task = page.getByRole('region', { name: '取消点赞任务', exact: true })
  await expect(task.locator('.task-badge')).toHaveText('待确认')
  await expect(task).toContainText('有 103 条操作需要确认')
  const check = task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true })
  await expect(check).toBeEnabled()
  await check.click()
  await expect.poll(() => app.evaluate(() => (globalThis as any).__pagedVerified.length)).toBe(103)
  const result = await app.evaluate(() => ({
    verified: (globalThis as any).__pagedVerified,
    reads: (globalThis as any).__pagedReads,
    writes: (globalThis as any).__unexpectedResultWrites
  }))
  expect(result.verified).toEqual(
    Array.from({ length: 103 }, (_, index) => String(7381234567890123456n + BigInt(index)))
  )
  expect(result.reads.filter((read: any) => read.limit === 100)).toEqual([
    { offset: 0, limit: 100, issuesOnly: false },
    { offset: 100, limit: 100, issuesOnly: false }
  ])
  expect(result.writes).toEqual([])
  await expect(task.locator('.task-badge')).toHaveText('已完成')
  await expect(task).toContainText('已完成 103')
  await expect(
    task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true })
  ).toHaveCount(0)
})

test('rejects failed login documents, reopens them with a real navigation and supports a successful manual reload', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'network'
  })
  expect(await invoke('login', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'BROWSER_NOT_READY', message: expect.stringContaining('ERR_FAILED') }
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  const failedId = await app.evaluate(
    ({ BrowserWindow, session }, id) =>
      BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
      )!.id,
    accountId
  )
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = null
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  const reopenedId = await app.evaluate(
    ({ BrowserWindow, session }, id) =>
      BrowserWindow.getAllWindows().find(
        (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
      )!.id,
    accountId
  )
  expect(reopenedId).not.toBe(failedId)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter(
          (url) => new URL(url).pathname === '/user/self'
        ).length
    )
  ).toBe(2)

  await invoke('switchAccount', { accountId })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'http'
  })
  expect(await invoke('login', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'BROWSER_NOT_READY', message: expect.stringContaining('HTTP 503') }
  })
  expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  await app.evaluate(({ BrowserWindow, session }, id) => {
    ;(globalThis as any).__mylikeNavigationFailure = null
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`))!
      .webContents.reload()
  }, accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

test('keeps an HTTP 403 challenge document interactive and verifies only after its visible challenge clears', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeNavigationFailure = 'challenge'
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 1600))
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    authentication: { status: 'waiting' }
  })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
    )
  ).toBe(false)
  expect(
    (await invoke('runtimeEvents', { accountId })).data.some(
      (event: any) => event.code === 'BROWSER_NOT_READY'
    )
  ).toBe(false)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

test('reports a renderer crash during initial login immediately with its native reason instead of a later loading timeout', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage))
      .toBe('function')
    const began = Date.now()
    const details = await app.evaluate(
      ({ BrowserWindow, session }, id) =>
        new Promise<{ reason: string; exitCode: number }>((resolve) => {
          const win = BrowserWindow.getAllWindows().find(
            (win) => win.webContents.session === session.fromPartition(`persist:mylike-${id}`)
          )!
          win.webContents.once('render-process-gone', (_event, details) =>
            resolve({ reason: details.reason, exitCode: details.exitCode })
          )
          win.webContents.forcefullyCrashRenderer()
        }),
      accountId
    )
    expect(await opening).toMatchObject({
      ok: false,
      error: {
        code: 'BROWSER_CRASHED',
        message: expect.stringContaining(`${details.reason}，退出码 ${details.exitCode}`)
      }
    })
    expect(Date.now() - began).toBeLessThan(testTimeout(5000))
    await expect
      .poll(async () =>
        (await invoke('runtimeEvents', { accountId })).data.some(
          (event: any) =>
            event.kind === 'engine' &&
            event.code === 'BROWSER_CRASHED' &&
            event.message.includes(`${details.reason}，退出码 ${details.exitCode}`)
        )
      )
      .toBe(true)
    expect(
      (await invoke('runtimeEvents', { accountId })).data.some(
        (event: any) => event.code === 'BROWSER_NOT_READY'
      )
    ).toBe(false)
    expect((await invoke('snapshot')).data.engine.status).toBe('failed')
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeReleasePage?.()
    })
    await opening
  }
})

test('cancels a still-loading login on close without waiting for navigation timeout or binding another account', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId, 'page')
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleasePage))
      .toBe('function')
    await closeRemoteWindow(accountId)
    await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(false)
    expect(await opening).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const other = (await invoke('createAccount', { name: '加载取消后的另一个账号' })).data
    expect((await invoke('snapshot')).data).toMatchObject({
      activeAccountId: other.id,
      authentication: null,
      engine: { status: 'stopped' }
    })
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__mylikeReleasePage?.()
    })
    await opening
  }
  expect(
    (await invoke('snapshot')).data.accounts.find((account: any) => account.id === accountId).remoteId
  ).toBeNull()
})

test('keeps collected work playable during a slow same-filter background refresh', async () => {
  const { accountId } = await prepareQueue(2)
  const card = page.getByRole('button', { name: /队列作品 1/ })
  await expect(card).toBeVisible()
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    ;(globalThis as any).__holdLibraryRefresh = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command, input) => {
      if (command === 'query' && input.source !== 'favorites' && (globalThis as any).__holdLibraryRefresh)
        await new Promise<void>((resolve) => {
          ;(globalThis as any).__releaseLibraryRefresh = resolve
        })
      return handler(event, command, input)
    })
  }, CHANNEL)
  await collectFixture(accountId)
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLibraryRefresh))
      .toBe('function')
    await expect(card).toBeEnabled()
    await card.click()
    await expect(page.getByRole('region', { name: '播放器', exact: true })).toBeVisible()
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__holdLibraryRefresh = false
      ;(globalThis as any).__releaseLibraryRefresh?.()
    })
  }
})

test('waits for page SDK initialization before sending hidden collection requests', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowPageSdk = true
  })
  const collecting = collectFixture(accountId)
  try {
    await expect.poll(() => app.evaluate(() => typeof (globalThis as any).__releasePageSdk)).toBe('function')
    await page.waitForTimeout(1500)
    expect(
      await app.evaluate(
        () =>
          ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/aweme/v1/'))
            .length
      )
    ).toBe(0)
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__releasePageSdk?.()
    })
  }
  expect((await collecting).data).toMatchObject({ received: 1, added: 1 })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/v1/'))
        .every((url) => url.includes('_fixture_sdk=page-main-world'))
    )
  ).toBe(true)
})

test('wakes on changed login credentials, cancels a stale ten-second probe and still requires matching identity', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
    ;(globalThis as any).__identityDelayMs = 10000
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  const hint = (value: string) =>
    app.evaluate(
      async ({ session }, { accountId, value }) => {
        await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
          url: 'https://www.douyin.com',
          name: 'sessionid',
          value,
          secure: true,
          httpOnly: true
        })
      },
      { accountId, value }
    )
  await hint('fixture-session-not-proof')
  await expect
    .poll(
      () =>
        app.evaluate(
          () =>
            ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
              url.includes('/profile/self/')
            ).length
        ),
      { timeout: 4000 }
    )
    .toBeGreaterThan(1)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: null }]
  })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await hint('fixture-session-logged-in')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 4000 }).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual([])
  expect(JSON.stringify(events)).not.toMatch(/fixture-session|MS4wLjAB_fixture_identity/)
})

test('polls login every two seconds after an HTTP 200 identity rejection and closes without a cookie hint or thirty-second cooldown', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeIdentityRejected = true
  })
  await invoke('login', { accountId })
  await expect
    .poll(
      () =>
        app.evaluate(
          () =>
            ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
              url.includes('/profile/self/')
            ).length
        ),
      { timeout: 6000 }
    )
    .toBeGreaterThanOrEqual(2)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: null }]
  })
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeIdentityRejected = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 4000 }).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
  expect((await invoke('snapshot')).data.accounts[0].remoteId).toBeTruthy()
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual([])
})

test('persists only exceptions and confirmed ends per account with a prominent verify button and MB sizes', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  const collectionBackground = await page
    .locator('html')
    .evaluate((node) => getComputedStyle(node).getPropertyValue('--accent').trim())
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const verify = page.getByRole('button', { name: '核验状态', exact: true })
  expect(await verify.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  expect(collectionBackground).toBeTruthy()
  const rect = await verify.boundingBox()
  expect(rect!.height).toBeGreaterThanOrEqual(38)
  expect(rect!.width).toBeGreaterThanOrEqual(96)
  await expect(verify).toHaveCSS('background-image', 'none')
  await expect(verify).toHaveClass(/primary/)
  await expect(page.getByRole('button', { name: '从头遍历', exact: true })).toHaveCount(0)
  expect((await invoke('collectionStart', { accountId, mode: 'full' })).error.code).toBe('INVALID_INPUT')
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeRateLimited = true
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('paused')
  await page.getByText('诊断与运行记录', { exact: true }).click()
  const history = page.getByRole('list', { name: '运行记录', exact: true })
  await expect(history).toContainText('确认触底')
  await expect(history).not.toContainText('接口已返回')
  await expect(history).not.toContainText('已开始')
  const failureRows = history.locator('li').filter({ hasText: '限流' })
  await expect(failureRows).toHaveCount(1)
  await expect(failureRows.locator('details')).not.toHaveAttribute('open', '')
  await failureRows.getByText('诊断详情', { exact: true }).click()
  await expect(history).toContainText('HTTP 429')
  await expect(history).toContainText('RATE_LIMITED')
  await expect(history).toContainText('返回类型')
  await screenshot(info.outputPath('runtime-events-dark.png'))
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  await expect(page.getByRole('group', { name: '数据占用', exact: true })).toContainText('MB')
  await app.close()
  await launch()
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.some((event: any) => event.code === 'END_CONFIRMED')).toBe(true)
  expect(events.some((event: any) => event.kind === 'task' && event.code === 'RATE_LIMITED')).toBe(true)
  const other = (await invoke('createAccount', { name: '独立运行记录' })).data
  expect((await invoke('runtimeEvents', { accountId: other.id })).data).toEqual([])
  expect((await invoke('runtimeEvents', { accountId })).error.code).toBe('ACCOUNT_CHANGED')
})

test('stops likes after five further empty pages and retains the original checkpoint', async () => {
  test.setTimeout(testTimeout(105000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  const route = [
    '1750000000000',
    '1749999978172',
    '1749999901234',
    '1749999863523',
    '1749999805432',
    '1749999799321'
  ]
  await app.evaluate((_, path) => {
    const pages: Record<string, unknown> = {
      '0': { aweme_list: [{ aweme_id: '7100011' }], has_more: 1, max_cursor: path[0] }
    }
    path.forEach((cursor, index) => {
      pages[cursor] = {
        status_code: 0,
        aweme_list: index % 2 ? null : [],
        has_more: 1,
        max_cursor: path[index + 1] ?? '1749999671111'
      }
    })
    ;(globalThis as any).__mylikeLikedPages = pages
  }, route)
  await invoke('collectionStart', { accountId, mode: 'update' })
  const task = async () => (await invoke('snapshot')).data.collection
  await expect.poll(task, { timeout: 80000 }).toMatchObject({
    status: 'paused',
    pages: 1,
    added: 1,
    cursor: route[0],
    errorCode: 'NO_AVAILABLE_ITEMS'
  })
  const paused = await task()
  await invoke('checkHealth', { accountId })
  expect(await task()).toEqual(paused)
  const reads = await app.evaluate(() =>
    ((globalThis as any).__mylikeTestCalls as string[])
      .filter((url) => url.includes('/aweme/favorite/'))
      .map((url) => new URL(url).searchParams.get('max_cursor'))
  )
  expect(reads).toEqual(['0', ...route.flatMap((v, i) => (i % 2 ? [v, v, v] : [v, v])), '0'])
})

test('keeps health checks read-only and resumes likes only from the collection button', async () => {
  test.setTimeout(100000)
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: '7100001' }], has_more: 1, max_cursor: '100' },
      '100': { aweme_list: [{ aweme_id: '7100002' }], has_more: 1, max_cursor: '100' }
    }
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  const task = async () => (await invoke('snapshot')).data.collection
  await expect
    .poll(task, { timeout: 15000 })
    .toMatchObject({ status: 'paused', cursor: '100', pages: 1, errorCode: 'CURSOR_STALLED' })
  const paused = await task()
  await app.evaluate(() => {
    const pages = (globalThis as any).__mylikeLikedPages
    for (let i = 100; i >= 50; i -= 10)
      pages[i] = { status_code: 0, aweme_list: i >= 90 ? null : [], has_more: 1, max_cursor: String(i - 10) }
  })
  await invoke('checkHealth', { accountId })
  expect(await task()).toEqual(paused)
  await app.evaluate(() => {
    const pages = (globalThis as any).__mylikeLikedPages
    pages[50] = { aweme_list: [{ aweme_id: '7100003' }], has_more: 1, max_cursor: '40' }
    pages[40] = { aweme_list: [{ aweme_id: '7100004' }], has_more: 0, max_cursor: '0' }
  })
  await invoke('checkHealth', { accountId })
  expect(await task()).toEqual(paused)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await expect(card).toContainText('稍后点击「向下采集」继续')
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(task, { timeout: 68000 })
    .toMatchObject({ id: paused.id, status: 'completed', pages: 3, added: 3, errorCode: null })
  const requests = await app.evaluate(() =>
    ((globalThis as any).__mylikeTestCalls as string[])
      .filter((url) => url.includes('/aweme/favorite/'))
      .map((url) => new URL(url).searchParams.get('count'))
  )
  expect(requests).toHaveLength(19)
  expect(new Set(requests)).toEqual(new Set(['20']))
})

test('records only raw page sizes in the diagnostic build', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    const items = (offset: number, length: number) =>
      Array.from({ length }, (_, i) => ({ aweme_id: String(7000000 + offset + i) }))
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: items(0, 18), has_more: 1, max_cursor: '100' },
      '100': { aweme_list: items(18, 16), has_more: 1, max_cursor: '80' },
      '80': { aweme_list: [], has_more: 1, max_cursor: '60' },
      '60': { aweme_list: items(34, 1), has_more: 0, max_cursor: '0' }
    }
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 20000 })
    .toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBe(35)
  const dir = join(await app.evaluate(({ app }) => app.getPath('userData')), '采集页统计')
  if (process.env.MYLIKE_EXPECT_PAGE_COUNTS === '1') {
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    expect(readFileSync(join(dir, files[0]!), 'utf8')).toBe('18\n16\n0\n1\n1\n')
  } else expect(existsSync(dir)).toBe(false)
})

test('does not commit a temporary empty terminal response when rechecking returns more available works', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': [
        { aweme_list: [], has_more: 0, max_cursor: '0' },
        { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' }
      ],
      '10': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.collectionActivity).toBe('confirming')
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    status: 'running',
    cursor: '0',
    pages: 0
  })
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 15000 })
    .toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBe(1)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['0', '0', '10', '10'])
})

test('rechecks the retained terminal cursor after head updates and restart without a full rescan', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' },
      '10': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'completed', tailCursor: '10' })
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '99' }
    }
  }, workId)
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ mode: 'incremental', status: 'completed', tailCursor: '10' })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 1, max_cursor: '20' },
      '20': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page
    .getByRole('region', { name: '自动采集任务' })
    .getByRole('button', { name: '向下采集', exact: true })
    .click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ mode: 'recheck', status: 'completed', tailCursor: '20', added: 1 })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['10', '20', '20'])
})

for (const outcome of ['overlap', 'terminal-empty']) {
  test(`updates new likes independently of paused history on ${outcome} and resumes the original deep cursor after restart`, async ({}, info) => {
    const accountId = await addAccount()
    await installPlatform(accountId)
    const deep = '9007199254740993988'
    await app.evaluate(
      (_electron, { workId, deep }) => {
        ;(globalThis as any).__mylikeLikedPages = {
          '0': { aweme_list: [{ aweme_id: workId, desc: '历史作品' }], has_more: 1, max_cursor: deep }
        }
        ;(globalThis as any).__mylikeHoldLikesAt = deep
      },
      { workId, deep }
    )
    const previous = (await invoke('collectionStart', { accountId, mode: 'update' })).data
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
      .toBe('function')
    await invoke('collectionControl', { accountId, taskId: previous.id, action: 'pause' })
    await app.evaluate(
      (_electron, { workId, outcome }) => {
        ;(globalThis as any).__mylikeHoldLikesAt = null
        ;(globalThis as any).__mylikeReleaseLikes()
        ;(globalThis as any).__mylikeTestCalls.length = 0
        ;(globalThis as any).__mylikeLikedPages =
          outcome === 'terminal-empty'
            ? { '0': { aweme_list: [], has_more: 0, max_cursor: '0' } }
            : {
                '0': {
                  aweme_list: [
                    { aweme_id: workId },
                    { aweme_id: String(BigInt(workId) + 1n), desc: '新点赞一' }
                  ],
                  has_more: 1,
                  max_cursor: '10'
                },
                '10': {
                  aweme_list: [
                    { aweme_id: String(BigInt(workId) + 2n), desc: '新点赞二', create_time: 1500000000 }
                  ],
                  has_more: 1,
                  max_cursor: '20'
                },
                '20': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '30' }
              }
      },
      { workId, outcome }
    )
    await page.getByRole('button', { name: '更新顶部', exact: true }).click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({
        mode: 'incremental',
        phase: 'head',
        status: 'completed',
        backfillCursor: deep,
        added: outcome === 'overlap' ? 2 : 0,
        pages: outcome === 'overlap' ? 3 : 1
      })
    expect((await invoke('snapshot')).data.collection.id).not.toBe(previous.id)
    expect((await invoke('query', { accountId })).data.total).toBe(outcome === 'overlap' ? 3 : 1)
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual(outcome === 'overlap' ? ['0', '10', '20'] : ['0', '0'])
    await expect(page.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
    await screenshot(info.outputPath(`incremental-${outcome}.png`))
    await page.getByRole('button', { name: '任务', exact: true }).click()
    await expect(page.getByRole('region', { name: '自动采集任务' })).toContainText('已完成')
    if (outcome === 'overlap') {
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((win) =>
          win.webContents.getURL().startsWith('mylike://ui/')
        )!
        win.setSize(920, 640)
        win.webContents.setZoomFactor(1.5)
      })
      await expect
        .poll(() => page.locator('.task-center').evaluate((node) => node.scrollWidth - node.clientWidth))
        .toBeLessThanOrEqual(1)
      await page.getByRole('button', { name: '喜欢', exact: true }).click()
      await expect(page.getByRole('button', { name: '更新顶部', exact: true })).toBeVisible()
      expect(
        await page.locator('.main-area').evaluate((node) => node.scrollWidth - node.clientWidth)
      ).toBeLessThanOrEqual(1)
      await screenshot(info.outputPath('incremental-small.png'))
    }
    await app.close()
    await launch()
    await installPlatform(accountId)
    await app.evaluate(
      (_electron, { workId, deep }) => {
        ;(globalThis as any).__mylikeLikedPages = {
          [deep]: { aweme_list: [{ aweme_id: String(BigInt(workId) + 3n) }], has_more: 0, max_cursor: '0' }
        }
      },
      { workId, deep }
    )
    await page.getByRole('button', { name: '向下采集', exact: true }).click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ phase: 'backfill', status: 'completed', added: 1 })
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual([deep, deep])
    expect((await invoke('query', { accountId })).data.total).toBe(outcome === 'overlap' ? 4 : 2)
  })
}

test('continues an interrupted incremental update without restarting on its newly saved head rows', async () => {
  const { accountId, ids } = await prepareQueue(1)
  await app.evaluate(
    (_electron, { workId, old }) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '0': { aweme_list: [{ aweme_id: String(BigInt(workId) + 20n) }], has_more: 1, max_cursor: '10' },
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 21n) }], has_more: 1, max_cursor: '20' },
        '20': { aweme_list: [{ aweme_id: old }], has_more: 1, max_cursor: '30' }
      }
      ;(globalThis as any).__mylikeHoldLikesAt = '10'
    },
    { workId, old: ids[0] }
  )
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  const task = (await invoke('snapshot')).data.collection
  expect(task).toMatchObject({ mode: 'incremental', cursor: '10', pages: 1, added: 1 })
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await app.evaluate(
    (_electron, { workId, old }) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 21n) }], has_more: 1, max_cursor: '20' },
        '20': { aweme_list: [{ aweme_id: old }], has_more: 1, max_cursor: '30' }
      }
    },
    { workId, old: ids[0] }
  )
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({
      id: task.id,
      mode: 'incremental',
      status: 'completed',
      added: 2,
      pages: 3,
      backfillCursor: null
    })
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['10', '20'])
  expect((await invoke('query', { accountId })).data.total).toBe(3)
})

test('guides a verified empty account to collection and keeps a breathing task indicator through page waits', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await expect(page.getByRole('button', { name: '打开抖音登录', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication, { timeout: 5000 }).toBeNull()
  await expect(page.getByRole('heading', { name: '开始收录喜欢', exact: true })).toBeVisible()
  await expect(page.locator('.empty-state')).toContainText('向下采集')
  await expect(page.locator('.empty-state')).toContainText('采集途中也可以观看已收录的视频')
  await expect(page.getByRole('button', { name: '打开抖音登录', exact: true })).toHaveCount(0)
  await screenshot(info.outputPath('logged-in-empty-dark.png'))
  await page.getByRole('button', { name: '切换主题' }).click()
  await screenshot(info.outputPath('logged-in-empty-light.png'))
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.getByRole('heading', { name: '开始收录收藏', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '开始同步', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLongCollection = true
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  await page.getByRole('button', { name: '开始采集', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  await expect(page.getByRole('heading', { name: '正在收录内容', exact: true })).toBeVisible()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const dot = page.locator('.activity-dot')
  await expect(dot).toBeVisible()
  await expect(dot).toHaveCSS('animation-name', 'task-breathe')
  await expect(dot).toHaveCSS('animation-duration', '2.4s')
  const originalDot = await dot.elementHandle()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '1'
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.pages).toBe(1)
  await expect
    .poll(async () => (await invoke('snapshot')).data.busy, { intervals: [50], timeout: 2000 })
    .toBe(false)
  expect(await originalDot!.evaluate((node) => node.isConnected)).toBe(true)
  await expect(page.getByRole('button', { name: /测试视频：喜欢的日常/ })).toBeEnabled()
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.locator('.task-working')).toBeVisible()
  expect(
    await page.locator('.task-working').evaluate((node) => getComputedStyle(node, '::after').animationName)
  ).toBe('task-breathe')
  await screenshot(info.outputPath('task-breathing-light.png'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(dot).toHaveCSS('animation-name', 'none')
  await page
    .getByRole('region', { name: '自动采集任务', exact: true })
    .getByRole('button', { name: '停止', exact: true })
    .click()
  await expect(dot).toHaveCount(0)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
})

test('confirms an empty liked page before advancing and confirms the final marker', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate((_electron, workId) => {
    ;(globalThis as any).__mylikeLikedPages = {
      '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '40' },
      '40': { aweme_list: [], has_more: 1, max_cursor: '20' },
      '20': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 1, max_cursor: '15' },
      '15': { aweme_list: [], has_more: 0, max_cursor: '0' }
    }
  }, workId)
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 35000 })
    .toMatchObject({ status: 'completed', pages: 3, added: 2, received: 2, errorCode: null })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
  ).toEqual(['0', '40', '40', '20', '15', '15'])
})

test('recovers works behind stable empty liked pages and restarts from the original anchor when paused during a probe', async () => {
  test.setTimeout(testTimeout(90000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  const prepare = async (hold: boolean) =>
    app.evaluate(
      async ({ session }, { accountId, workId, hold }) => {
        await session.fromPartition(`persist:mylike-${accountId}`).cookies.set({
          url: 'https://www.douyin.com',
          name: 'msToken',
          value: 'fixture-page-token',
          secure: true
        })
        ;(globalThis as any).__mylikeHoldLikesAt = hold ? '30' : null
        ;(globalThis as any).__mylikeLikedPages = {
          '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '40' },
          '40': { aweme_list: [], has_more: 1, max_cursor: '35' },
          '35': { aweme_list: [], has_more: 1, max_cursor: '30' },
          '30': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 0, max_cursor: '0' }
        }
      },
      { accountId, workId, hold }
    )
  await prepare(true)
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  await expect
    .poll(
      () =>
        app.evaluate(() =>
          ((globalThis as any).__mylikeTestCalls as string[]).some(
            (url) => new URL(url).searchParams.get('max_cursor') === '30'
          )
        ),
      { timeout: 25000 }
    )
    .toBe(true)
  expect((await invoke('snapshot')).data.collection).toMatchObject({ cursor: '40', pages: 1, added: 1 })
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
  await app.close()
  await launch()
  await installPlatform(accountId)
  await prepare(false)
  await invoke('collectionControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 25000 })
    .toMatchObject({
      status: 'completed',
      cursor: '0',
      pages: 2,
      added: 2,
      tailCursor: '30'
    })
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  const requests = await app.evaluate(() =>
    ((globalThis as any).__mylikeTestCalls as string[])
      .filter((url) => url.includes('/aweme/favorite/'))
      .map((url) => ({
        cursor: new URL(url).searchParams.get('max_cursor'),
        token: new URL(url).searchParams.get('msToken'),
        sdk: new URL(url).searchParams.get('_fixture_sdk')
      }))
  )
  expect(requests.map((request) => request.cursor)).toEqual(['40', '40', '35', '35', '30', '30'])
  expect(
    requests.every((request) => request.token === 'fixture-page-token' && request.sdk === 'page-main-world')
  ).toBe(true)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.filter((event: any) => event.code === 'END_CONFIRMED')).toHaveLength(1)
  expect(JSON.stringify(events)).not.toContain('fixture-page-token')
})

for (const mode of ['advancing', 'stagnant']) {
  test(`keeps an ${mode} empty tail as a neutral pause with the original checkpoint and resumes after restart`, async ({}, info) => {
    test.setTimeout(testTimeout(120000))
    const accountId = await addAccount()
    await installPlatform(accountId)
    await app.evaluate(
      (_electron, { mode, workId }) => {
        const pages: Record<string, unknown> = {
          '0': { aweme_list: [{ aweme_id: workId }], has_more: 1, max_cursor: '10' }
        }
        for (let i = 10; i >= 5; i--)
          pages[String(i)] = {
            aweme_list: [],
            has_more: 1,
            max_cursor: mode === 'advancing' ? String(i - 1) : '0'
          }
        ;(globalThis as any).__mylikeLikedPages = pages
      },
      { mode, workId }
    )
    await invoke('collectionStart', { accountId, mode: 'update' })
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection, { timeout: 90000 })
      .toMatchObject({
        status: 'paused',
        pages: 1,
        received: 1,
        added: 1,
        cursor: '10',
        errorCode: 'NO_AVAILABLE_ITEMS'
      })
    expect((await invoke('query', { accountId })).data.total).toBe(1)
    const cursors = await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[])
        .filter((url) => url.includes('/aweme/favorite/'))
        .map((url) => new URL(url).searchParams.get('max_cursor'))
    )
    expect(cursors).toEqual(
      mode === 'advancing'
        ? ['0', ...['10', '9', '8', '7', '6', '5'].flatMap((v) => [v, v])]
        : ['0', '10', '10', '10']
    )
    await page.getByRole('button', { name: '任务', exact: true }).click()
    const task = page.getByRole('region', { name: '自动采集任务' })
    await expect(page.getByRole('region', { name: '账号状态' })).toContainText('核验状态')
    await expect(task).not.toContainText(/断点|游标|待复查|尚未确认末尾/)
    await expect(task.getByRole('alert')).toHaveCount(0)
    await screenshot(info.outputPath(`empty-tail-${mode}.png`))
    await app.close()
    await launch()
    await installPlatform(accountId)
    await app.evaluate((_electron, workId) => {
      ;(globalThis as any).__mylikeLikedPages = {
        '10': { aweme_list: [{ aweme_id: String(BigInt(workId) + 1n) }], has_more: 0, max_cursor: '0' }
      }
    }, workId)
    await page.getByRole('button', { name: '任务', exact: true }).click()
    await page
      .getByRole('region', { name: '自动采集任务' })
      .getByRole('button', { name: '向下采集', exact: true })
      .click()
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ status: 'completed', pages: 2, added: 2, errorCode: null })
    expect((await invoke('query', { accountId })).data.total).toBe(2)
    expect(
      await app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[])
          .filter((url) => url.includes('/aweme/favorite/'))
          .map((url) => new URL(url).searchParams.get('max_cursor'))
      )
    ).toEqual(['10', '10'])
  })
}

test('auto-closes first login with an ordinary SMS code dialog and captcha input', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
    ;(globalThis as any).__mylikeLoginMarkup =
      '<section role="dialog" class="captcha-container" style="position:fixed;left:50px;top:50px;width:400px;height:300px;background:white"><h2>验证码登录</h2><label for="captcha-code">验证码</label><input id="captcha-code" style="width:200px;height:40px"><button>获取验证码</button></section>'
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
})

test('auto-closes login after DOM readiness without waiting for a slow page image', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowLoginResource = true
  })
  const opening = invoke('login', { accountId })
  try {
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseLoginResource))
      .toBe('function')
    await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
    expect((await invoke('snapshot')).data.accounts[0].remoteId).toBe('MS4wLjAB_fixture_identity_1')
  } finally {
    await app.evaluate(() => {
      ;(globalThis as any).__releaseLoginResource?.()
    })
    await opening
  }
})

test('auto-closes login after the initial navigation is replaced by a login redirect', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeRedirectLogin = true
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
})

for (const source of ['likes', 'favorites']) {
  test(`pauses ${source} on repeated content despite advancing cursors without discarding its checkpoint`, async () => {
    const accountId = await addAccount()
    await installPlatform(accountId)
    await app.evaluate((_electron, source) => {
      ;(globalThis as any).__mylikeReplayCollection = source === 'likes'
      ;(globalThis as any).__favoriteReplayPage = source === 'favorites'
    }, source)
    await invoke(source === 'likes' ? 'collectionStart' : 'favoritesStart', {
      accountId,
      ...(source === 'likes' ? { mode: 'update' } : {})
    })
    const current = async () => {
      const snapshot = (await invoke('snapshot')).data
      return source === 'likes' ? snapshot.collection : snapshot.favorites
    }
    await expect.poll(current).toMatchObject({
      status: 'paused',
      pages: 2,
      cursor: '2',
      received: 2,
      added: 1,
      errorCode: 'CURSOR_STALLED'
    })
    await page.waitForTimeout(1500)
    expect(await current()).toMatchObject({ status: 'paused', pages: 2, cursor: '2' })
  })
}

test('auto-verifies first login, ignores hidden templates and captions, and keeps visible challenges open until cleared', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  expect((await invoke('login', { accountId })).ok).toBe(true)
  await remoteChallenge(accountId, 'hidden')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.accounts[0].remoteId)
    .toBe('MS4wLjAB_fixture_identity_1')
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('ready')
  await invoke('login', { accountId })
  await remoteChallenge(accountId, 'visible')
  await page.waitForTimeout(2800)
  expect((await invoke('snapshot')).data.engine.status).toBe('visible')
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.engine.status).toBe('ready')
})

for (const shape of ['html', 'json']) {
  test(`recognizes a ${shape} verification response and waits for the original likes API and resumes only in the same session`, async () => {
    const { accountId } = await prepareQueue(2)
    await app.evaluate((_electron, shape) => {
      ;(globalThis as any).__mylikeChallengeResponse = shape
    }, shape)
    const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
    await expect
      .poll(async () => (await invoke('snapshot')).data.collection)
      .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED', pages: 0, cursor: '0' })
    await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
    const requests = () =>
      app.evaluate(
        () =>
          ((globalThis as any).__mylikeTestCalls as string[]).filter((url) =>
            url.includes('/aweme/favorite/')
          ).length
      )
    await page.getByRole('button', { name: '任务', exact: true }).click()
    let card = page.getByRole('region', { name: '自动采集任务', exact: true })
    await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
    const before = await requests()
    await expect.poll(requests).toBeGreaterThan(before)
    expect((await invoke('snapshot')).data.accessChecks).toEqual([])
    await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
    expect((await invoke('snapshot')).data.engine.status).toBe('visible')
    expect((await invoke('snapshot')).data.collection.pages).toBe(0)
    if (shape === 'json') {
      // Restart loses the transient failed target, but a fresh successful identity
      // and page check must still let the user retry the persisted task manually.
      await app.close()
      await launch()
      await installPlatform(accountId)
      await page.getByRole('button', { name: '任务', exact: true }).click()
      card = page.getByRole('region', { name: '自动采集任务', exact: true })
      await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
      await invoke('probe', { accountId })
    } else {
      await app.evaluate(() => {
        ;(globalThis as any).__mylikeChallengeResponse = null
      })
    }
    if (shape === 'json') {
      await expect
        .poll(async () => (await invoke('snapshot')).data)
        .toMatchObject({
          authentication: null,
          engine: { status: 'ready' },
          accessChecks: expect.arrayContaining([expect.objectContaining({ accountId, operation: 'self' })]),
          collection: {
            id: task.id,
            status: 'paused',
            pages: 0,
            cursor: '0',
            errorCode: 'VERIFICATION_REQUIRED'
          }
        })
      await card.getByRole('button', { name: '向下采集', exact: true }).click()
    }
    await expect
      .poll(async () => (await invoke('snapshot')).data, { timeout: 25000 })
      .toMatchObject({
        authentication: null,
        engine: { status: 'ready' },
        collection: { id: task.id, status: 'completed' }
      })
    if (shape === 'html') {
      await app.evaluate(() => {
        ;(globalThis as any).__mylikeChallengeResponse = 'html'
      })
      await invoke('collectionStart', { accountId, mode: 'update' })
      await expect
        .poll(async () => (await invoke('snapshot')).data.collection)
        .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED' })
      expect((await invoke('snapshot')).data.accessChecks).toEqual([])
      await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
    }
  })
}

test('resumes the same likes task after clearing a visible slider without user action', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  await remoteChallenge(accountId, 'visible')
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ id: task.id, status: 'paused', errorCode: 'VERIFICATION_REQUIRED', pages: 0 })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = null
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await remoteChallenge(accountId, 'none')
  await expect
    .poll(async () => (await invoke('snapshot')).data, { timeout: 25000 })
    .toMatchObject({
      authentication: null,
      engine: { status: 'ready' },
      collection: { id: task.id, status: 'completed' }
    })
})

test('detects an in-page slider during a pending SDK read and stops verification without reopening or auto-resuming', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  const task = (await invoke('collectionStart', { accountId, mode: 'update' })).data
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__mylikeReleaseLikes))
    .toBe('function')
  await remoteChallenge(accountId, 'visible')
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'paused', errorCode: 'VERIFICATION_REQUIRED', pages: 0 })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  expect((await invoke('collectionControl', { accountId, taskId: task.id, action: 'stop' })).ok).toBe(true)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = null
    ;(globalThis as any).__mylikeReleaseLikes()
  })
  await page.waitForTimeout(2800)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    authentication: null,
    collection: { status: 'stopped', pages: 0, cursor: '0' }
  })
})

test('abandons verification on manual close without reopening or resuming when the challenge clears', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = 'json'
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await closeRemoteWindow(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = null
  })
  await page.waitForTimeout(6000)
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'ready' },
    authentication: null,
    collection: { status: 'paused', pages: 0 }
  })
})

test('discards a late login probe after closing the window and keeps a different account isolated', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeSlowFirstIdentity = true
    ;(globalThis as any).__identityDelayMs = 6000
  })
  await invoke('login', { accountId })
  await expect
    .poll(() =>
      app.evaluate(() =>
        ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/profile/self/'))
      )
    )
    .toBe(true)
  await closeRemoteWindow(accountId)
  await expect.poll(async () => (await invoke('snapshot')).data.busy).toBe(false)
  const other = (await invoke('createAccount', { name: '另一个账号' })).data
  expect((await invoke('snapshot')).data).toMatchObject({ activeAccountId: other.id, authentication: null })
  expect(
    (await invoke('snapshot')).data.accounts.find((account: any) => account.id === accountId).remoteId
  ).toBeNull()
})

test('keeps the original binding and login window when the logged-in identity differs', async () => {
  const { accountId } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeOtherIdentity = true
  })
  await invoke('login', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.status).toBe('failed')
  expect((await invoke('snapshot')).data).toMatchObject({
    engine: { status: 'visible' },
    accounts: [{ remoteId: 'MS4wLjAB_fixture_identity_1' }]
  })
  await closeRemoteWindow(accountId)
})

test('bounds empty-response recovery to three reads and one rebuild, preserving the cursor without a false popup', async () => {
  test.setTimeout(testTimeout(120000))
  const { accountId } = await prepareQueue(1)
  const count = () =>
    app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/aweme/favorite/'))
          .length
    )
  const before = await count()
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeChallengeResponse = 'empty'
  })
  await invoke('collectionStart', { accountId, mode: 'update' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection?.status, { timeout: 90000 })
    .toBe('paused')
  expect(await count()).toBe(before + 3)
  expect((await invoke('snapshot')).data).toMatchObject({
    authentication: null,
    engine: { status: 'ready' },
    collection: { pages: 0, cursor: '0', errorCode: 'NO_AVAILABLE_ITEMS' }
  })
})

test('checks the failed folders API instead of accepting healthy identity or favorites and automatically resumes that same task', async () => {
  const { accountId } = await prepareQueue(1)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteChallengeFolder = true
  })
  await invoke('favoritesStart', { accountId })
  await expect.poll(async () => (await invoke('snapshot')).data.favorites?.status).toBe('paused')
  const before = (await invoke('snapshot')).data.favorites
  expect(before.errorCode).toBe('VERIFICATION_REQUIRED')
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  await expect
    .poll(() =>
      app.evaluate(
        () =>
          ((globalThis as any).__favoriteRequests as any[]).filter((row) =>
            row.path.includes('/collects/list/')
          ).length
      )
    )
    .toBeGreaterThan(1)
  expect((await invoke('snapshot')).data.engine.status).toBe('visible')
  expect((await invoke('snapshot')).data.accessChecks).toEqual([])
  await expect(card.getByRole('button', { name: '向下采集', exact: true })).toBeVisible()
  expect((await invoke('favoriteFolders', { accountId })).data).toEqual([])
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteChallengeFolder = false
  })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.favorites.id).toBe(before.id)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites.status, { timeout: 30000 })
    .toBe('completed')
})

test('keeps an already-sent unlike alive through a visible slider and preserves its definite success without sending another write', async () => {
  const { accountId, ids } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = true
  })
  await invoke('unlikeStart', { accountId, workIds: ids, mode: 'batch' })
  await expect.poll(() => app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await remoteChallenge(accountId, 'visible')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ status: 'running', success: 0, unknown: 0 })
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldUnlike = false
    ;(globalThis as any).__mylikeReleaseUnlike()
  })
  await expect.poll(async () => (await invoke('snapshot')).data.unlike?.status).toBe('paused')
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ success: 1, unknown: 0 })
  expect(await app.evaluate(() => (globalThis as any).__mylikeUnlikeCount)).toBe(1)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect((await invoke('snapshot')).data.unlike).toMatchObject({ status: 'paused', success: 1, unknown: 0 })
})

test('adds liked work to multiple favorite folders through the page SDK and preserves fullscreen', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const current = (await invoke('snapshot')).data.playback as QueueState
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const star = page.getByRole('button', { name: '收藏当前作品', exact: true })
  await star.click()
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await expect(dialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })).toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: '默认收藏列表', exact: true })).toBeDisabled()
  await dialog.getByRole('checkbox', { name: '旅行', exact: true }).check()
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites ?? [])).toEqual([])
  await page.keyboard.press('ArrowDown')
  expect((await invoke('snapshot')).data.playback.work.id).toBe(current.work.id)
  await screenshot(info.outputPath('favorite-picker-fullscreen.png'))
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes.map((write: any) => write.operation)).toEqual([
    'favoriteAdd',
    'favoriteFolderAdd',
    'favoriteFolderAdd'
  ])
  expect(
    writes.every((write: any) => write.method === 'POST' && write.params._fixture_sdk === 'page-main-world')
  ).toBe(true)
  expect(writes[0].body).toMatchObject({ action: '1', aweme_id: current.work.id })
  for (const folderId of ['8', '9007199254740993999']) {
    const result = await invoke('query', { accountId, source: 'favorites', folderId })
    expect(result.data.items.map((item: any) => item.id)).toEqual([current.work.id])
  }
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await chooseOption('收藏夹筛选', '旅行 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await page.locator('.work-card').first().click()
  await readyVideo()
  await expect(page.getByRole('button', { name: '收藏当前作品', exact: true })).toHaveCount(0)
})

test('creates private favorite folders, protects modal inputs and persists a custom favorite shortcut', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', {
    preferences: { ...preferences, shortcuts: { ...preferences.shortcuts, favorite: 'KeyB' } }
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await expect(page.getByRole('button', { name: '收藏当前作品', exact: true })).toHaveAttribute('title', /B/)
  await page.keyboard.press('b')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('button', { name: '新建', exact: true }).click()
  await dialog.getByRole('textbox', { name: '收藏夹名称', exact: true }).fill('新收藏夹')
  await page.keyboard.type('sq')
  expect((await invoke('snapshot')).data.playback.work.id).toBe(work.id)
  await expect(dialog.getByRole('checkbox', { name: '设为私密', exact: true })).toBeChecked()
  await screenshot(info.outputPath('favorite-create-folder.png'))
  await dialog.getByRole('button', { name: '创建', exact: true }).click()
  await expect(dialog.getByRole('checkbox', { name: '新收藏夹sq', exact: true })).toBeChecked()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(false)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '9' })).data.total).toBe(1)
  const create = await app.evaluate(() => (globalThis as any).__favoriteWrites[0])
  expect(create).toMatchObject({
    operation: 'favoriteFolderCreate',
    params: { secret: '1', action: '1', version_code: '230000', collects_name: '新收藏夹sq' }
  })
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  await expect(
    page.getByRole('combobox', { name: '收藏 / 取消收藏（当前作品）快捷键', exact: true })
  ).toHaveText('B')
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.playbackPreferences.shortcuts.favorite).toBe('KeyB')
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
})

test('keeps confirmed favorite progress after an empty write response and requires fresh reads instead of automatic retries', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteFailure = 'favoriteFolderAdd'
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('暂时无法确认此次收藏的完整结果')
  await expect(dialog.getByRole('alert')).toContainText('未自动重发')
  await expect(dialog.getByRole('alert')).toContainText('请重新读取后确认，已确认的结果会保留')
  await expect(dialog.getByRole('alert')).not.toContainText('获取到更多内容')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = ''
  })
  await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd'])
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(0)
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect((await invoke('query', { accountId, source: 'favorites', folderId: '8' })).data.total).toBe(1)
  expect(
    await app.evaluate(() => (globalThis as any).__favoriteWrites.map((write: any) => write.operation))
  ).toEqual(['favoriteAdd', 'favoriteFolderAdd', 'favoriteFolderAdd'])
})

test('preserves an already sent favorite when a slider appears and never uses writes as recovery probes', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteHold = 'favoriteAdd'
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseFavoriteWrite))
    .toBe('function')
  await remoteChallenge(accountId, 'visible')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('verification')
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteHold = ''
    ;(globalThis as any).__releaseFavoriteWrite()
  })
  await expect(dialog).toHaveCount(0)
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
  await remoteChallenge(accountId, 'none')
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
})

test('waits for the current favorite write on close, skips remaining folders and keeps the confirmed result after restart', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
    ;(globalThis as any).__favoriteWriteHold = 'favoriteAdd'
  })
  await page.locator('.work-card').first().click()
  await readyVideo()
  const work = (await invoke('snapshot')).data.playback.work
  await page.keyboard.press('s')
  const dialog = page.getByRole('dialog', { name: '选择收藏夹', exact: true })
  await dialog.getByRole('checkbox', { name: '音乐', exact: true }).check()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect
    .poll(() => app.evaluate(() => typeof (globalThis as any).__releaseFavoriteWrite))
    .toBe('function')
  await app.evaluate(() => {
    setTimeout(() => {
      ;(globalThis as any).__favoriteWriteHold = ''
      ;(globalThis as any).__releaseFavoriteWrite()
    }, 1000)
  })
  await app.close()
  await launch()
  expect((await invoke('favoriteStatus', { accountId, workId: work.id })).data.collected).toBe(true)
  expect((await invoke('favoriteFolders', { accountId })).data).toEqual([])
})

test('finishes empty favorite folders with null or omitted terminal arrays after repeated end confirmation', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(3)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNullTerminals = true
  })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 60000 })
    .toMatchObject({ status: 'completed', foldersDone: 3, foldersTotal: 3 })
  const requests = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  for (const id of ['8', '9']) {
    expect(requests.filter((request: any) => request.folderId === id)).toHaveLength(2)
    expect((await invoke('query', { accountId, source: 'favorites', folderId: id })).data.total).toBe(0)
  }
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events.some((event: any) => event.code === 'INVALID_RESPONSE')).toBe(false)
  expect(
    events.filter((event: any) => event.code === 'END_CONFIRMED' && event.operation === 'favorites')
  ).toHaveLength(1)
  expect(
    events.some(
      (event: any) => event.code === 'END_CONFIRMED' && ['folders', 'folderItems'].includes(event.operation)
    )
  ).toBe(false)
})

for (const kind of ['video', 'live'] as const) {
  test(`keeps ${kind} clean screen free of controls and restores the same frame by keyboard across zoom and prepared playback`, async ({}, info) => {
    test.setTimeout(testTimeout(120000))
    await prepareQueue(3, kind === 'live')
    writeFileSync(
      info.outputPath('graphics.json'),
      JSON.stringify(
        await app.evaluate(({ app }) => ({
          hardwareAcceleration: app.isHardwareAccelerationEnabled(),
          directCompositionDisabled: app.commandLine.hasSwitch('disable-direct-composition'),
          featureStatus: app.getGPUFeatureStatus()
        })),
        null,
        2
      )
    )
    const preferences = (await invoke('snapshot')).data.playbackPreferences
    await invoke('playbackPreferences', {
      preferences: { ...preferences, continuous: false }
    })
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith('mylike://ui/')
      )!
      win.setSize(1340, 900)
      win.showInactive()
    })
    await page.locator('.work-card').first().click()
    await readyVideo(0)
    const media = page.locator('video')
    // RPC preference changes reach the renderer asynchronously. Pause through
    // the actual player before comparing pixels from a supposedly fixed frame.
    const pause = page.getByRole('button', { name: '暂停播放', exact: true })
    if (await pause.isVisible()) await pause.click()
    await expect(page.getByRole('button', { name: '开始播放', exact: true })).toBeVisible()
    await expect.poll(() => media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
    const bounds = () =>
      page.evaluate(() => {
        const video = document.querySelector('video')!.getBoundingClientRect()
        const stage = document.querySelector('.stage')!.getBoundingClientRect()
        return {
          x: video.x,
          y: video.y,
          width: video.width,
          height: video.height,
          stage: { x: stage.x, y: stage.y, width: stage.width, height: stage.height }
        }
      })
    for (const zoom of [1, 1.25, 1.5]) {
      await app.evaluate(
        ({ BrowserWindow }, zoom) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
            .webContents.setZoomFactor(zoom),
        zoom
      )
      await seekVideo(0.8)
      await expect.poll(() => media.evaluate((video) => (video as HTMLVideoElement).seeking)).toBe(false)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
      const pausedTime = await media.evaluate((node) => (node as HTMLVideoElement).currentTime)
      const original = await bounds()
      const element = await media.elementHandle()
      await page.mouse.move(0, 0)
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
      const before = await page
        .locator('.stage')
        .screenshot({ path: info.outputPath(`${kind}-${zoom}-before.png`) })
      await page.keyboard.press('h')
      await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(
        0
      )
      await expect(page.locator('[popover]:popover-open')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect.poll(bounds).toEqual(original)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).paused)).toBe(true)
      expect(await media.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(
        pausedTime,
        3
      )
      expect(
        await element!.evaluate((video) => video.isConnected && video === document.querySelector('video'))
      ).toBe(true)
      await page.mouse.move(0, 0)
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
      const after = await page
        .locator('.stage')
        .screenshot({ path: info.outputPath(`${kind}-${zoom}-after.png`) })
      expect(
        changedPixels(before, after),
        'Paused media must retain its painted geometry, allowing tiny compositor rounding differences'
      ).toBeLessThan(0.001)
      await element?.dispose()
    }
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
        .webContents.setZoomFactor(1)
    )
    await page.getByRole('button', { name: '开始播放', exact: true }).click()
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await expect
      .poll(async () => {
        const box = await bounds()
        return Math.abs(box.width - box.stage.width) < 1 && Math.abs(box.height - box.stage.height) < 1
      })
      .toBe(true)
    const fullscreenBounds = await bounds()
    await page.keyboard.press('h')
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
    await expect(page.getByRole('region', { name: '播放器', exact: true }).getByRole('button')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect.poll(bounds).toEqual(fullscreenBounds)
    await expect.poll(() => media.evaluate((video) => (video as HTMLVideoElement).paused)).toBe(false)
    await page.getByRole('button', { name: '暂停播放', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    if (kind === 'video') {
      await expect
        .poll(() => app.evaluate(() => (globalThis as any).__mediaRequests?.length ?? 0))
        .toBeGreaterThan(1)
      await page.getByRole('button', { name: '下一条', exact: true }).click()
      await readyVideo(1)
      await expect(page.locator('.prepared-video')).toBeVisible()
      for (const zoom of [1, 1.25, 1.5]) {
        await app.evaluate(
          ({ BrowserWindow }, zoom) =>
            BrowserWindow.getAllWindows()
              .find((win) => win.webContents.getURL().startsWith('mylike://ui/'))!
              .webContents.setZoomFactor(zoom),
          zoom
        )
        await expect
          .poll(async () => {
            const b = await bounds()
            return Math.abs(b.width - b.stage.width) < 1 && Math.abs(b.height - b.stage.height) < 1
          })
          .toBe(true)
        const original = await bounds()
        const node = await media.elementHandle()
        for (let round = 0; round < 4; round++) {
          await page.keyboard.press('h')
          await page.keyboard.press('Escape')
          // The hosted compositor can round the prepared video by 1/64 CSS pixel.
          await expect
            .poll(async () => {
              const restored = await bounds()
              return Math.max(
                Math.abs(restored.x - original.x),
                Math.abs(restored.y - original.y),
                Math.abs(restored.width - original.width),
                Math.abs(restored.height - original.height)
              )
            })
            .toBeLessThan(0.1)
          expect((await bounds()).stage).toEqual(original.stage)
          expect(await node!.evaluate((video) => video === document.querySelector('video'))).toBe(true)
        }
        await node?.dispose()
        await screenshot(info.outputPath('prepared-clean-' + zoom + '.png'))
      }
    }
  })
}

async function prepareCollectedQueue(count = 3) {
  const fixture = await prepareQueue(count)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFixture = true
  })
  await page.locator('.work-card').first().click()
  for (let index = 0; index < count; index++) {
    await readyVideo(index)
    const queue = (await invoke('snapshot')).data.playback as QueueState
    const editor = await invoke('favoriteEditor', {
      accountId: fixture.accountId,
      queueId: queue.queueId,
      revision: queue.revision,
      workId: queue.work.id
    })
    expect(editor.ok).toBe(true)
    expect(
      (
        await invoke('favoriteSave', {
          accountId: fixture.accountId,
          token: editor.data.token,
          folderIds: ['8', '9007199254740993999']
        })
      ).ok
    ).toBe(true)
    if (index + 1 < count) await page.getByRole('button', { name: '下一条', exact: true }).click()
  }
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText(`${count} 条内容`)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWrites = []
  })
  return fixture
}

test('shows remote hearts in favorites, confirms explicit likes and preserves collection membership', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareCollectedQueue(1)
  const id = ids[0]!
  await app.evaluate(
    ({ app }, { accountId, id }) => {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
      const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
      const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
      try {
        db.prepare('DELETE FROM account_items WHERE accountId=? AND workId=?').run(accountId, id)
      } finally {
        db.close()
      }
    },
    { accountId, id }
  )
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__mylikeDiggState = { [id]: 1 }
  }, id)
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  const heart = page.locator('.like-control')
  const star = page.getByRole('button', { name: '取消当前收藏', exact: true })
  await expect(heart).toHaveAccessibleName('取消当前点赞')
  await expect(heart).toHaveClass(/is-liked/)
  await expect(heart).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await heart.hover()
  await expect(heart).toHaveCSS('color', 'rgb(255, 78, 89)')
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  expect(
    await heart.evaluate((element) => [
      element.previousElementSibling?.getAttribute('aria-label'),
      element.nextElementSibling?.getAttribute('aria-label')
    ])
  ).toEqual(['取消当前收藏', '查看评论'])

  const outline = page.getByRole('button', { name: '加入本地库', exact: true })
  const filled = page.getByRole('button', { name: '管理本地归类', exact: true })
  await expect(outline.locator('svg')).toHaveAttribute('fill', 'none')
  await outline.click()
  const picker = page.getByRole('dialog', { name: '加入本地库', exact: true })
  await picker.getByRole('button', { name: '新建', exact: true }).click()
  await picker.getByRole('textbox', { name: '本地文件夹名称' }).fill('收藏回看')
  await picker.getByRole('button', { name: '保存', exact: true }).click()
  await expect(filled.locator('svg')).toHaveAttribute('fill', 'none')
  await expect(filled).toHaveCSS('color', 'rgb(255, 78, 89)')
  await filled.click()
  await picker.getByRole('checkbox', { name: '收藏回看' }).check()
  await picker.getByRole('button', { name: '移出所选夹', exact: true }).click()
  await page.getByRole('button', { name: '确认移除', exact: true }).click()
  await expect(outline).toBeVisible()
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(1)
  await heart.click()
  const confirm = page.getByRole('dialog', { name: '取消抖音点赞' })
  await confirm.getByRole('button', { name: '确认取消抖音点赞' }).click()
  await expect(heart).toHaveAccessibleName('点赞当前作品')
  await expect(heart).not.toHaveClass(/is-liked/)
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(0)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeUncertainLike = true
  })
  await heart.click()
  await expect(page.getByRole('alert')).toContainText('点赞结果未确认')
  await expect(heart).toHaveAccessibleName('点赞当前作品')
  await heart.click()
  await expect(heart).toHaveAccessibleName('取消当前点赞')
  await expect(heart).toHaveClass(/is-liked/)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(1)
  expect(await app.evaluate(() => (globalThis as any).__mylikeDiggWrites)).toEqual([
    { aweme_id: id, item_type: '0', type: '0' },
    { aweme_id: id, item_type: '0', type: '1' }
  ])
  await heart.click()
  await confirm.getByRole('button', { name: '确认取消抖音点赞' }).click()
  await expect(heart).toHaveAccessibleName('点赞当前作品')
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeUncertainLike = false
  })
  await heart.click()
  await expect(heart).toHaveClass(/is-liked/)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(1)
  expect(
    await app.evaluate(() => (globalThis as any).__mylikeDiggWrites.map((write: any) => write.type))
  ).toEqual(['0', '1', '0', '1'])
})

test('uncollects current favorite with star and shortcut in fullscreen, synchronizes every folder and preserves likes', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  const preferences = (await invoke('snapshot')).data.playbackPreferences
  await invoke('playbackPreferences', { preferences: { ...preferences, confirmUnlike: false } })
  await page.locator('.work-card').first().click()
  await readyVideo(0)
  const current = (await invoke('snapshot')).data.playback as QueueState
  await page.keyboard.press('f')
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  const star = page.getByRole('button', { name: '取消当前收藏', exact: true })
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  await star.click()
  const confirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(confirm).toContainText('所有收藏夹')
  await expect(confirm.getByRole('checkbox', { name: '下次不再提示', exact: true })).not.toBeChecked()
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites)).toEqual([])
  await page.keyboard.press('s')
  await expect(confirm).toBeVisible()
  await screenshot(info.outputPath('uncollect-fullscreen-confirm.png'))
  await confirm.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect(confirm).toHaveCount(0)
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ source: 'favorites', success: 1, unknown: 0, status: 'completed' })
  await expect(star).toBeDisabled()
  await expect(star).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  expect((await invoke('snapshot')).data.playback.work.id).toBe(current.work.id)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    operation: 'favoriteRemove',
    method: 'POST',
    body: { action: '0', aweme_id: current.work.id },
    params: { _fixture_sdk: 'page-main-world' }
  })
  for (const folderId of ['8', '9007199254740993999'])
    expect((await invoke('query', { accountId, source: 'favorites', folderId })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
})

test('bulk uncollects the fixed favorites selection from a folder and persists results across restart', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(3)
  await chooseOption('收藏夹筛选', '旅行 · 3')
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await expect(page.getByLabel('批量操作')).toContainText('已选 3 条')
  await expect(page.getByRole('button', { name: '删除本地条目', exact: true })).toHaveCount(0)
  // A selected favorites queue must retain its source, rather than become a likes queue.
  await startSelectedShuffle()
  await readyVideo(0)
  expect((await invoke('snapshot')).data.playback.source).toBe('favorites')
  await expect(page.getByRole('button', { name: '取消当前收藏', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回内容库', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '取消抖音收藏', exact: true })
  await expect(confirm).toContainText('3 条作品')
  await confirm.getByRole('checkbox', { name: '下次不再提示', exact: true }).check()
  await confirm.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect(page.getByRole('region', { name: '取消收藏任务', exact: true })).toBeVisible()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike, { timeout: 15000 })
    .toMatchObject({ source: 'favorites', success: 3, status: 'completed' })
  await screenshot(info.outputPath('bulk-uncollect-complete.png'))
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(3)
  expect(
    (await invoke('favoriteFolders', { accountId })).data.every((folder: any) => folder.localCount === 0)
  ).toBe(true)
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(writes).toHaveLength(3)
  expect(
    writes.every((write: any) => write.operation === 'favoriteRemove' && write.body.action === '0')
  ).toBe(true)
  await terminateApp(app, profile)
  await launch()
  expect((await invoke('snapshot')).data.playbackPreferences).toMatchObject({
    confirmBatchUnfavorite: false,
    confirmUnfavorite: true,
    confirmBatchUnlike: true,
    confirmBatchLocalRemoval: true
  })
  expect((await invoke('snapshot')).data.unlike).toMatchObject({
    source: 'favorites',
    success: 3,
    status: 'completed'
  })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('pauses bulk uncollect on an unknown response and verifies read-only before continuing only unsent items', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = 'favoriteRemove'
  })
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  await page.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ status: 'paused', unknown: 1, pending: 1 })
  const task = page.getByRole('region', { name: '取消收藏任务', exact: true })
  await expect(task).toContainText('有 1 条操作需要确认')
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(2)
  await task.locator('.simple-task-actions').getByRole('button', { name: '检查结果', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ unknown: 0, failed: 1, pending: 1 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(1)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteWriteFailure = ''
  })
  await task.getByRole('button', { name: '继续处理剩余内容', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({ status: 'completed', success: 1, failed: 1, unknown: 0 })
  expect(await app.evaluate(() => (globalThis as any).__favoriteWrites.length)).toBe(2)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(1)
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
})

test('defers a malformed favorite folder, completes other folders and retries only the incomplete folder', async ({}, info) => {
  test.setTimeout(testTimeout(120000))
  await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBrokenFolder = true
  })
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 70000 })
    .toMatchObject({ status: 'partial', foldersDone: 1, foldersDeferred: 1 })
  await expect(page.locator('.favorites-toolbar .favorites-progress')).toHaveCount(0)
  await expect(page.getByText('未完成的收藏夹（1）', { exact: true })).toBeVisible()
  await page.getByText('未完成的收藏夹（1）', { exact: true }).click()
  await expect(page.locator('.favorite-sync-issues')).toContainText('旅行')
  await chooseOption('收藏夹筛选', '音乐 · 1')
  await expect(page.locator('.list-caption')).toContainText('1 条内容')
  await screenshot(info.outputPath('favorites-partial.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBrokenFolder = false
    ;(globalThis as any).__favoriteRequests = []
  })
  await page.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 20000 })
    .toMatchObject({ status: 'completed', foldersDone: 2, foldersDeferred: 0 })
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(
    calls.every(
      (call: any) => call.path.includes('/collects/video/list/') && call.folderId === '9007199254740993999'
    )
  ).toBe(true)
  await chooseOption('收藏夹筛选', '旅行 · 2')
  await expect(page.locator('.list-caption')).toContainText('2 条内容')
})

test('reports invalid favorites response shape on readonly checks without advancing or saving collection data', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = true
  })
  const before = (await invoke('snapshot')).data
  const result = await invoke('checkHealth', { accountId })
  expect(result.data.entries).toContainEqual(
    expect.objectContaining({ operation: 'favorites', code: 'UPSTREAM_CHANGED' })
  )
  expect((await invoke('snapshot')).data.favorites).toEqual(before.favorites)
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'favorites',
        code: 'UPSTREAM_CHANGED',
        shape: 'aweme_list=缺失；has_more=1；status_code=0'
      })
    ])
  )
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
  })
  expect((await invoke('checkHealth', { accountId })).data.entries).toContainEqual(
    expect.objectContaining({ operation: 'favorites', status: 'normal' })
  )
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(0)
})

test('updates head favorites from the UI while preserving a paused folder cursor and restores both tasks after restart', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = true
  })
  await invoke('favoritesStart', { accountId })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 30000 })
    .toMatchObject({ stage: 'folder', cursor: '9007199254740993977' })
  const task = (await invoke('snapshot')).data.favorites
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'pause' })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHold = false
    ;(globalThis as any).__releaseFavorite?.()
    ;(globalThis as any).__favoriteHeadNew = true
  })
  const before = (await invoke('snapshot')).data.favorites
  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 40000 })
    .toMatchObject({ status: 'completed', added: 1, mode: 'update', foldersDone: 2, foldersTotal: 2 })
  expect((await invoke('snapshot')).data.favorites).toEqual(before)
  await expect(page.locator('.list-caption')).toContainText('4 条内容')
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.favorites).toEqual(before)
  expect((await invoke('snapshot')).data.favoritesUpdate).toMatchObject({ status: 'completed', added: 1 })
})

test('updates the membership of multiple favorite folders after an earlier complete sync', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  const firstFolder = '9007199254740993999'
  const secondFolder = '8'
  const newWork = '7381234567890999999'
  const folderIds = async (folderId: string) =>
    (await invoke('query', { accountId, source: 'favorites', folderId })).data.items.map(
      (item: { id: string }) => item.id
    )
  await invoke('favoritesStart', { accountId })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ status: 'completed', foldersDone: 2 })
  const prior = (await invoke('snapshot')).data.favorites
  expect(await folderIds(firstFolder)).toContain(workId)
  expect(await folderIds(firstFolder)).not.toContain(newWork)
  expect(await folderIds(secondFolder)).not.toContain(workId)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHeadNew = true
    ;(globalThis as any).__favoriteNestedNew = true
  })

  await page.getByRole('button', { name: '收藏', exact: true }).click()
  await page.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 40000 })
    .toMatchObject({ status: 'completed', foldersDone: 2, foldersTotal: 2, added: 1 })
  expect(await folderIds(firstFolder)).toContain(newWork)
  expect(await folderIds(secondFolder)).toContain(workId)
  expect((await invoke('snapshot')).data.favorites).toEqual(prior)
  await chooseOption('收藏夹筛选', '旅行 · 3')
  await expect(page.locator(`[data-work-id="${newWork}"]`)).toBeVisible()
})

test('skips an explicitly unavailable favorite during bulk uncollect and exposes it directly in filtered task results', async ({}, info) => {
  test.setTimeout(testTimeout(90000))
  const { accountId, ids } = await prepareCollectedQueue(2)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteUnavailableDetail = id
  }, ids[0])
  await page.getByRole('button', { name: '批量选择', exact: true }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '取消抖音收藏', exact: true }).click()
  await page.getByRole('button', { name: '确认取消抖音收藏', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike, { timeout: 25000 })
    .toMatchObject({ status: 'completed', failed: 1, success: 1, pending: 0, unknown: 0 })
  const task = page.getByRole('region', { name: '取消收藏任务', exact: true })
  await expect(task.getByRole('checkbox', { name: '仅看未完成的内容', exact: true })).toBeChecked()
  await expect(task.locator('.write-results li')).toHaveCount(1)
  await expect(task.locator('.write-results')).toContainText('已跳过')
  const skipped = task.locator('.write-results li')
  await expect(skipped.locator('details')).not.toHaveAttribute('open', '')
  await skipped.getByText('诊断详情', { exact: true }).click()
  await expect(skipped.locator('details[open] small')).toBeVisible()
  await expect(skipped.locator('details[open] small')).toContainText('ID ' + ids[0])
  const writes = await app.evaluate(() => (globalThis as any).__favoriteWrites)
  expect(
    writes
      .filter((write: any) => write.operation === 'favoriteRemove')
      .map((write: any) => write.body.aweme_id)
  ).toEqual([ids[1]])
  expect(
    (await invoke('query', { accountId, source: 'favorites' })).data.items.map((item: any) => item.id)
  ).toEqual([ids[0]])
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  await screenshot(info.outputPath('uncollect-skipped.png'))
})

test('pauses uncollect for an unexplained empty favorite detail without skipping or sending any writes', async () => {
  const { accountId, ids } = await prepareCollectedQueue(2)
  await app.evaluate((_electron, id) => {
    ;(globalThis as any).__favoriteWithheldDetail = id
  }, ids[0])
  expect(
    (await invoke('unlikeStart', { accountId, workIds: ids, mode: 'batch', source: 'favorites' })).ok
  ).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.unlike)
    .toMatchObject({
      status: 'paused',
      pending: 2,
      failed: 0,
      unknown: 0,
      errorCode: 'UPSTREAM_RISK_CONTROL'
    })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(2)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__favoriteWrites ?? []).filter(
          (call: any) => call.operation === 'favoriteRemove'
        ).length
    )
  ).toBe(0)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'detail',
        code: 'UPSTREAM_RISK_CONTROL',
        responseType: 'risk-control'
      })
    ])
  )
})

test('pauses likes on a status-only response without advancing its cursor and preserves the classified reason after restart', async () => {
  const { accountId } = await prepareQueue(2)
  const baseline = new Set((await invoke('runtimeEvents', { accountId })).data.map((event: any) => event.id))
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLikesBare = true
  })
  expect((await invoke('collectionStart', { accountId, mode: 'incremental' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_RISK_CONTROL', cursor: '0', pages: 0 })
  expect((await invoke('query', { accountId, source: 'likes' })).data.total).toBe(2)
  const events = (await invoke('runtimeEvents', { accountId })).data
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'likes',
        rule: 'payload.bare_envelope',
        platformCode: '0',
        code: 'UPSTREAM_RISK_CONTROL'
      })
    ])
  )
  expect(events.some((event: any) => !baseline.has(event.id) && event.code === 'END_CONFIRMED')).toBe(false)
  expect(JSON.stringify(events)).not.toMatch(/SECRET_TRACE|PRIVATE_TRACE/)
  await app.close()
  await launch()
  expect((await invoke('snapshot')).data.collection).toMatchObject({
    status: 'paused',
    cursor: '0',
    pages: 0
  })
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual(events)
})

test('pauses a withheld favorite folder response without deferring it as malformed or clearing existing memberships', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareCollectedQueue(2)
  const before = (await invoke('favoriteFolders', { accountId })).data.find(
    (folder: any) => folder.id === '9007199254740993999'
  )
  expect(before.localCount).toBe(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteBareAt = 'folderItems'
    ;(globalThis as any).__favoriteRequests = []
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 25000 })
    .toMatchObject({
      status: 'paused',
      folderId: before.id,
      cursor: '0',
      foldersDeferred: 0,
      errorCode: 'UPSTREAM_RISK_CONTROL'
    })
  const folders = (await invoke('favoriteFolders', { accountId })).data
  expect(folders.find((folder: any) => folder.id === before.id).localCount).toBe(2)
  const calls = await app.evaluate(() => (globalThis as any).__favoriteRequests)
  expect(calls.filter((call: any) => call.path.includes('/collects/video/list/'))).toHaveLength(1)
  expect((await invoke('runtimeEvents', { accountId })).data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ operation: 'folderItems', rule: 'payload.bare_envelope', platformCode: '0' })
    ])
  )
})

test('distinguishes rate limits, schema changes and risk responses in task recovery guidance and diagnostic rules', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  await invoke('favoritesStart', { accountId })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED' })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(taskMessage(card)).toContainText('等一两天')
  await expect(taskButton(card, /^稍后重试/)).toBeDisabled()
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  await expect(card.getByRole('button', { name: '更新顶部', exact: true })).toBeDisabled()
  await expect(card).not.toContainText(/断点|游标|SDK|空壳|UPSTREAM_|原接口/)
  const task = (await invoke('snapshot')).data.favorites
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = false
    ;(globalThis as any).__favoriteMalformedList = true
  })
  await advanceRecovery(accountId, ['favorites'])
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_CHANGED' })
  await expect(taskMessage(card)).toContainText('收藏：异常')
  await expect(taskMessage(card)).toContainText('当前版本暂时无法读取')
  await expect(page.getByRole('button', { name: '核验状态', exact: true })).toBeVisible()
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
    ;(globalThis as any).__favoriteRiskCode = true
  })
  await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_RISK_CONTROL' })
  await expect(taskMessage(card)).toContainText('暂时')
  await expect(taskButton(card, /^稍后重试/)).toBeDisabled()
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  await expect(card.getByRole('button', { name: '更新顶部', exact: true })).toBeDisabled()
  await page.getByText('诊断与运行记录', { exact: true }).click()
  await page
    .locator('.history details summary')
    .evaluateAll((nodes) => nodes.forEach((node) => ((node.parentElement as HTMLDetailsElement).open = true)))
  await expect(page.locator('.history')).toContainText('http.rate_limit')
  await expect(page.locator('.history')).toContainText('payload.schema')
  await expect(page.locator('.history')).toContainText('envelope.risk_code')
  await expect(page.locator('.history')).toContainText('平台状态 8')
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(3)
  expect(JSON.stringify((await invoke('runtimeEvents', { accountId })).data)).not.toContain('SECRET_MESSAGE')
  await screenshot(info.outputPath('recovery-guidance.png'))
})

test('holds a restricted collection until its next-attempt time without resetting progress or blocking healthy detail reads', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', errorCode: 'RATE_LIMITED', cursor: '0', pages: 0 })
  const snapshot = (await invoke('snapshot')).data
  const task = snapshot.favorites
  const wait = snapshot.recovery.find(
    (state: any) => state.accountId === accountId && state.operation === 'favorites'
  )
  expect(wait).toMatchObject({ code: 'RATE_LIMITED' })
  expect(wait.retryAt).toBeGreaterThan(await app.evaluate(() => Date.now()))
  const before = await app.evaluate(() => (globalThis as any).__favoriteRequests.length)
  const identityCalls = await app.evaluate(
    () =>
      ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/profile/self/'))
        .length
  )
  for (let i = 0; i < 3; i++) {
    for (const [command, input] of [
      ['favoritesStart', { accountId }],
      ['favoritesStart', { accountId, mode: 'update' }],
      ['favoritesControl', { accountId, taskId: task.id, action: 'resume' }]
    ] as const) {
      expect(await invoke(command, input)).toMatchObject({
        ok: false,
        error: { code: 'RATE_LIMITED', retryAt: wait.retryAt }
      })
    }
  }
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(before)
  expect(
    await app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls as string[]).filter((url) => url.includes('/profile/self/'))
          .length
    )
  ).toBe(identityCalls)
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  expect((await invoke('login', { accountId })).ok).toBe(true)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  expect(
    (await invoke('snapshot')).data.recovery.find((state: any) => state.operation === 'favorites')?.retryAt
  ).toBe(wait.retryAt)
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(before)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(card).not.toContainText(/断点|游标|SDK|空壳|UPSTREAM_/)
  await expect(card).not.toContainText('账号已恢复')
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimited = false
  })
  await advanceRecovery(accountId, ['favorites'])
  expect((await invoke('probe', { accountId })).ok).toBe(true)
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ id: task.id, status: 'completed' })
  expect(
    (await invoke('snapshot')).data.recovery.some(
      (state: any) => state.accountId === accountId && state.operation === 'favorites'
    )
  ).toBe(false)
})

test('stops a pending collection network retry without sending another request or restarting after account switch', async () => {
  test.setTimeout(testTimeout(30000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = true
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect.poll(() => app.evaluate(() => (globalThis as any).__favoriteRequests?.length ?? 0)).toBe(1)
  await expect.poll(async () => (await invoke('snapshot')).data.favoritesActivity).toBe('waiting')
  const task = (await invoke('snapshot')).data.favorites
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'stop' })).ok).toBe(true)
  const other = (await invoke('createAccount', { name: '停止后切换账号' })).data.id
  await page.waitForTimeout(3500)
  expect(await app.evaluate(() => (globalThis as any).__favoriteRequests.length)).toBe(1)
  expect((await invoke('snapshot')).data.activeAccountId).toBe(other)
  expect((await invoke('switchAccount', { accountId })).ok).toBe(true)
  expect((await invoke('snapshot')).data.favorites).toMatchObject({
    id: task.id,
    status: 'stopped',
    pages: 0,
    cursor: '0'
  })
})

test('keeps a folder wait scoped to that read while allowing new favorites to update', async () => {
  test.setTimeout(testTimeout(90000))
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimitedScope = 'folderItems'
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ status: 'paused', stage: 'folder', errorCode: 'RATE_LIMITED' })
  const before = (await invoke('snapshot')).data
  const task = before.favorites
  const wait = before.recovery.find((state: any) => state.operation === 'folderItems')
  expect(wait).toMatchObject({ accountId, code: 'RATE_LIMITED' })
  const folderReads = await app.evaluate(
    () =>
      (globalThis as any).__favoriteRequests.filter((request: any) =>
        request.path.includes('/collects/video/list/')
      ).length
  )
  expect(folderReads).toBe(1)
  expect(await invoke('favoritesStart', { accountId })).toMatchObject({
    ok: false,
    error: { code: 'RATE_LIMITED', retryAt: wait.retryAt }
  })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteHeadNew = true
  })
  expect((await invoke('favoritesStart', { accountId, mode: 'update' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 30000 })
    .toMatchObject({ status: 'paused', stage: 'folder', added: 1, errorCode: 'RATE_LIMITED' })
  const after = (await invoke('snapshot')).data
  expect(after.favorites).toEqual(task)
  expect(after.recovery.find((state: any) => state.operation === 'folderItems')).toEqual(wait)
  expect(
    await app.evaluate(
      () =>
        (globalThis as any).__favoriteRequests.filter((request: any) =>
          request.path.includes('/collects/video/list/')
        ).length
    )
  ).toBe(folderReads)
  expect((await invoke('media', { accountId, workId })).ok).toBe(true)
  expect(await invoke('favoritesStart', { accountId, mode: 'update' })).toMatchObject({
    ok: false,
    error: { code: 'RATE_LIMITED', retryAt: wait.retryAt }
  })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteRateLimitedScope = null
  })
  await advanceRecovery(accountId, ['folderItems'])
  expect((await invoke('favoritesStart', { accountId, mode: 'update' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate, { timeout: 30000 })
    .toMatchObject({ id: after.favoritesUpdate.id, status: 'completed', foldersDone: 2, added: 1 })
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = true
  })
  expect((await invoke('favoritesStart', { accountId, mode: 'update' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favoritesUpdate)
    .toMatchObject({ status: 'paused', errorCode: 'UPSTREAM_CHANGED' })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(taskMessage(card)).toContainText('暂时')
  await expect(page.getByRole('region', { name: '账号状态' })).toContainText('当前版本暂时无法读取')
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集', '停止'])
  expect((await invoke('snapshot')).data.favorites).toEqual(task)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteMalformedList = false
    ;(globalThis as any).__favoriteRateLimitedScope = null
  })
  expect((await invoke('favoritesControl', { accountId, taskId: task.id, action: 'resume' })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 40000 })
    .toMatchObject({ id: task.id, status: 'completed', foldersDone: 2, foldersTotal: 2 })
})

test('unified health checks are read-only, show real green status and show only available collection actions', async ({}, info) => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(214, 175, 94)')
  await expect(page.locator('.collection-controls').first()).toHaveCSS('display', 'flex')
  await expect(page.locator('.simple-task').first()).toHaveCSS('border-top-style', 'solid')
  expect(
    await page
      .locator('.simple-task')
      .first()
      .evaluate((node) => parseFloat(getComputedStyle(node).borderTopWidth))
  ).toBeGreaterThan(0)
  for (const name of ['自动采集任务', '收藏同步'])
    await expect(page.getByRole('region', { name, exact: true }).getByRole('button')).toHaveText([
      '更新顶部',
      '向下采集'
    ])
  for (const name of ['喜欢：采集一页', '喜欢：继续下一页', '检查同步状态', '停止当前请求', '释放页面引擎'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  expect((await invoke('snapshot')).data.collection).toBeNull()
  expect((await invoke('snapshot')).data.favorites).toBeNull()
  expect(
    await app.evaluate(() =>
      ((globalThis as any).__mylikeTestCalls as string[]).some((url) => url.includes('/collects/video/list/'))
    )
  ).toBe(true)
  await invoke('checkHealth', { accountId })
  expect((await invoke('snapshot')).data.health.status).toBe('normal')
  await screenshot(info.outputPath('health-normal.png'))
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBeGreaterThan(0)
  await expect(card.getByRole('button')).toHaveText(['更新顶部', '向下采集'])
})

test('unified health counts three real failed rounds, resets on recovery and isolates accounts', async ({}, info) => {
  const { accountId } = await prepareQueue(2)
  const total = (await invoke('query', { accountId })).data.total
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = true
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  for (let round = 1; round <= 3; round++) {
    await page.getByRole('button', { name: '核验状态', exact: true }).click()
    await expect
      .poll(async () => {
        const h = (await invoke('snapshot')).data.health
        return { checking: h.checking, entry: h.entries.find((e: any) => e.operation === 'favorites') }
      })
      .toMatchObject({
        checking: false,
        entry: { failures: round, status: round === 3 ? 'abnormal' : 'uncertain' }
      })
    await expect(page.locator('.connection-avatar')).toHaveClass(
      round === 3 ? /health-abnormal/ : /health-uncertain/
    )
  }
  expect((await invoke('query', { accountId })).data.total).toBe(total)
  expect(await app.evaluate(() => ((globalThis as any).__favoriteWrites ?? []).length)).toBe(0)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(235, 116, 116)')
  await screenshot(info.outputPath('health-abnormal.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteNetworkFailure = false
  })
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
  expect(
    (await invoke('snapshot')).data.health.entries.find((e: any) => e.operation === 'favorites').failures
  ).toBe(0)
  const other = (await invoke('createAccount', { name: '另一个账号' })).data.id
  await expect.poll(async () => (await invoke('snapshot')).data.activeAccountId).toBe(other)
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
})

test('unified fixed stop preserves task progress and never resumes collection after health verification', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = '0'
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const card = page.getByRole('region', { name: '自动采集任务', exact: true })
  await card.getByRole('button', { name: '更新顶部', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('running')
  await card.getByRole('button', { name: '停止', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('stopped')
  const stopped = (await invoke('snapshot')).data.collection
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeHoldLikesAt = null
    ;(globalThis as any).__mylikeReleaseLikes?.()
  })
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  expect((await invoke('snapshot')).data.collection).toEqual(stopped)
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.collection?.status).toBe('completed')
  expect((await invoke('query', { accountId })).data.total).toBeGreaterThan(0)
})

test('unified health opens required login then finishes content checks without starting a collection', async () => {
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = true
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page.getByRole('button', { name: '核验状态', exact: true }).click()
  await expect.poll(async () => (await invoke('snapshot')).data.authentication?.kind).toBe('login')
  await expect.poll(async () => (await invoke('snapshot')).data.engine.status).toBe('visible')
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-abnormal/)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeAuthLost = false
  })
  await expect
    .poll(async () => (await invoke('snapshot')).data.health, { timeout: 20000 })
    .toMatchObject({ status: 'normal', checking: false })
  await expect.poll(async () => (await invoke('snapshot')).data.authentication).toBeNull()
  const state = (await invoke('snapshot')).data
  expect(state.collection).toBeNull()
  expect(state.favorites).toBeNull()
  expect((await invoke('query', { accountId })).data.total).toBe(0)
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-normal/)
  await expect(page.locator('.connection-avatar')).toHaveCSS('color', 'rgb(86, 184, 148)')
})

test('unified health keeps bare payload uncertain and does not count a blocked retry as another failure', async () => {
  const { accountId } = await prepareQueue(2)
  await app.evaluate(() => {
    ;(globalThis as any).__mylikeLikesBare = true
  })
  const reads = () =>
    app.evaluate(
      () =>
        ((globalThis as any).__mylikeTestCalls ?? []).filter((url: string) =>
          url.includes('/aweme/favorite/')
        ).length
    )
  const before = await reads()
  const one = await invoke('checkHealth', { accountId })
  expect(one.data.entries.find((e: any) => e.operation === 'likes')).toMatchObject({
    status: 'uncertain',
    failures: 1,
    rule: 'payload.bare_envelope'
  })
  expect(
    (await invoke('checkHealth', { accountId })).data.entries.find((e: any) => e.operation === 'likes')
  ).toMatchObject({ status: 'uncertain', failures: 1 })
  expect(await reads()).toBe(before + 1)
  expect((await invoke('query', { accountId })).data.total).toBe(2)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page.locator('.connection-avatar')).toHaveClass(/health-uncertain/)
})

test('keeps loaded works and selected year visible when year discovery is unavailable, then recovers on retry', async ({}, info) => {
  const { accountId } = await prepareQueue(3)
  const filter = {
    accountId,
    search: '',
    mediaType: 'all',
    year: null,
    month: null,
    sort: 'published',
    source: 'likes',
    limit: 60,
    offset: 0
  }
  const year = (await invoke('query', filter)).data.years[0]
  await chooseOption('年份筛选', String(year) + ' 年')
  await app.evaluate(({ ipcMain }, channel) => {
    const handler = (ipcMain as any)._invokeHandlers.get(channel)
    if (!handler) throw Error('Missing IPC handler')
    ;(globalThis as any).__yearOptionsUnavailable = true
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, command, input) => {
      const result = await handler(event, command, input)
      if (command === 'query' && result.ok && (globalThis as any).__yearOptionsUnavailable)
        return {
          ...result,
          data: { ...result.data, years: input.year == null ? [] : [input.year], yearsUnavailable: true }
        }
      return result
    })
  }, CHANNEL)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page.getByRole('button', { name: '喜欢', exact: true }).click()
  const warning = page.getByRole('status', { name: '年份筛选提示' })
  await expect(warning).toContainText('作品仍可浏览')
  await expect(page.locator('.work-card')).toHaveCount(3)
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toContainText(String(year))
  await chooseOption('年份筛选', '全部年份')
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toBeDisabled()
  await expect(page.locator('.work-card')).toHaveCount(3)
  await screenshot(info.outputPath('years-partial.png'))
  await app.evaluate(() => {
    ;(globalThis as any).__yearOptionsUnavailable = false
  })
  await warning.getByRole('button', { name: '重试', exact: true }).click()
  await expect(warning).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: '年份筛选', exact: true })).toBeEnabled()
  await expect(page.locator('.work-card')).toHaveCount(3)
  await chooseOption('年份筛选', String(year) + ' 年')
  await expect(page.locator('.list-caption')).toContainText('3 条内容')
})

test('follows a null favorites page automatically with a valid cursor', async () => {
  test.setTimeout(testTimeout(70000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteCheckpointGap = 'skip'
  })
  expect((await invoke('favoritesStart', { accountId })).ok).toBe(true)
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 50000 })
    .toMatchObject({ status: 'partial', foldersDone: 2 })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(4)
  const requests = await app.evaluate(() =>
    ((globalThis as any).__favoriteRequests as { path: string; cursor: string }[])
      .filter((entry) => entry.path.includes('/aweme/listcollection/'))
      .map((entry) => entry.cursor)
  )
  expect(requests).toEqual([
    '0',
    '9007199254740993988',
    '9007199254740993988',
    '9007199254740993989',
    '9007199254740993990',
    '9007199254740993990'
  ])
})

test('keeps paused favorites unchanged during health checks and retries from the original button', async () => {
  test.setTimeout(testTimeout(60000))
  const accountId = await addAccount()
  await installPlatform(accountId)
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteCheckpointGap = 'stuck'
  })
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page
    .getByRole('region', { name: '收藏同步', exact: true })
    .getByRole('button', { name: '向下采集', exact: true })
    .click()
  const cursor = '9007199254740993988'
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites)
    .toMatchObject({ status: 'paused', cursor, errorCode: 'EMPTY_PAGE' })
  const check = page.getByRole('button', { name: '核验状态', exact: true })
  const paused = (await invoke('snapshot')).data.favorites
  await app.evaluate(() => {
    ;(globalThis as any).__favoriteCheckpointGap = 'skip'
  })
  await check.click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.health)
    .toMatchObject({ status: 'normal', checking: false })
  expect((await invoke('snapshot')).data.favorites).toEqual(paused)
  const card = page.getByRole('region', { name: '收藏同步', exact: true })
  await expect(card).toContainText('稍后点击「向下采集」继续')
  await card.getByRole('button', { name: '向下采集', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.favorites, { timeout: 30000 })
    .toMatchObject({ id: paused.id, status: 'partial', foldersDone: 2 })
  expect((await invoke('query', { accountId, source: 'favorites' })).data.total).toBe(4)
  const requests = await app.evaluate(() =>
    ((globalThis as any).__favoriteRequests as { path: string; cursor: string }[])
      .filter((entry) => entry.path.includes('/aweme/listcollection/'))
      .map((entry) => entry.cursor)
  )
  expect(requests).toEqual([
    '0',
    cursor,
    '0',
    cursor,
    cursor,
    '9007199254740993989',
    '9007199254740993990',
    '9007199254740993990'
  ])
  if (process.env.MYLIKE_EXPECT_PAGE_COUNTS === '1') {
    const dir = join(await app.evaluate(({ app }) => app.getPath('userData')), '采集页统计')
    const files = readdirSync(dir)
    for (const name of ['全部收藏', '收藏夹列表', '夹内作品']) {
      expect(files.some((file) => file.startsWith(name + '-'))).toBe(true)
    }
    for (const file of files) expect(readFileSync(join(dir, file), 'utf8')).toMatch(/^(?:\d+\n)+$/)
  }
})

test('fills missing like order from Douyin and uses it for sequential playback', async () => {
  test.setTimeout(testTimeout(60000))
  const { accountId, ids } = await prepareQueue(4)
  // Fresh collections have ranks. Model an older library in this test's isolated profile.
  await app.evaluate(({ app }, accountId) => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const { join } = process.getBuiltinModule('node:path') as typeof import('node:path')
    const db = new DatabaseSync(join(app.getPath('userData'), 'mylike.sqlite'))
    try {
      db.prepare('DELETE FROM liked_order WHERE accountId=?').run(accountId)
    } finally {
      db.close()
    }
  }, accountId)
  await expect(page.locator('.work-card h3').first()).toHaveText('队列作品 4')
  const year = page.getByRole('combobox', { name: '年份筛选' })
  const month = page.getByRole('combobox', { name: '月份筛选' })
  await chooseOption('年份筛选', '2023 年')
  await chooseOption('月份筛选', '1 月')
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await chooseOption('排序方式', '按点赞时间')
  await expect(year).toBeDisabled()
  await expect(month).toBeDisabled()
  await expect(page.locator('.list-caption')).toContainText('4 条内容')
  await chooseOption('排序方式', '按发布时间')
  await expect(year).toBeEnabled()
  await expect(month).toHaveText('1 月')
  await expect(page.locator('.list-caption')).toContainText('0 条内容')
  await chooseOption('排序方式', '按点赞时间')
  await expect(page.getByText(/4 条作品的点赞顺序待补齐/)).toBeVisible()
  await page.getByRole('button', { name: '补齐点赞顺序', exact: true }).click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.collection)
    .toMatchObject({ status: 'completed' })
  await expect(page.getByText(/点赞顺序待补齐/)).toHaveCount(0)
  await expect(page.locator('.work-card h3').first()).toHaveText('队列作品 1')
  await page.locator('.work-card').first().click()
  await expect
    .poll(async () => (await invoke('snapshot')).data.playback)
    .toMatchObject({ work: { id: ids[0] }, next: { id: ids[1] }, total: 4 })
  expect((await invoke('query', { accountId, sort: 'liked' })).data.unrankedLikes).toBe(0)
})

test('animates search, filter tabs and charts and respects reduced motion', async () => {
  await prepareQueue(3)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const field = page.locator('.search-field')
  await expect(field).toHaveCSS('transition-duration', '0.5s, 0.3s, 0.3s')
  const input = field.getByRole('searchbox')
  await input.fill('测试')
  await input.press('Enter')
  await input.blur()
  await field.getByRole('button', { name: '清空搜索' }).click()
  await expect(input).toHaveValue('')
  const tabs = page.locator('.segmented')
  await expect
    .poll(() => tabs.evaluate((el) => getComputedStyle(el, '::before').transitionDuration))
    .toBe('0.32s')
  await tabs.getByRole('button', { name: '视频', exact: true }).click()
  await expect
    .poll(() => tabs.evaluate((el) => new DOMMatrix(getComputedStyle(el, '::before').transform).m41))
    .toBeGreaterThan(35)
  const time = async (hour: number) => {
    const date = new Date()
    date.setHours(hour, 0, 0, 0)
    await page.clock.setFixedTime(date)
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  }
  await time(5)
  await page.getByRole('button', { name: '仪表盘', exact: true }).click()
  const greeting = page.locator('.dashboard-hero h2')
  await expect(greeting).toContainText('早上好')
  await time(12)
  await expect(greeting).toContainText('下午好')
  await time(18)
  await expect(greeting).toContainText('晚上好')
  await expect(page.locator('.leader b').first()).toHaveCSS('animation-duration', '0.55s')
  await page.getByRole('button', { name: '按月', exact: true }).click()
  const bar = page.locator('.chart-column i').first()
  await expect(bar).toHaveCSS('animation-duration', '0.48s')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect
    .poll(() => bar.evaluate((el) => parseFloat(getComputedStyle(el).animationDuration)))
    .toBeLessThan(0.001)
})

if (process.env.MYLIKE_SOAK)
  test('profiles sustained playback memory', async ({}, info) => {
    const small = process.env.MYLIKE_SOAK === 'small'
    test.setTimeout(1800000)
    const count = Number(process.env.MYLIKE_TRACKS || 600)
    await prepareQueue(count)
    const prefs = (await invoke('snapshot')).data.playbackPreferences
    await invoke('playbackPreferences', {
      preferences: { ...prefs, continuous: false, volume: 0, pauseOnBlur: false }
    })
    await page.locator('.work-card').first().click()
    await readyVideo(0)
    if (small) await page.getByRole('button', { name: '小窗播放' }).click()
    const cdp = await page.context().newCDPSession(page)
    const start = Date.now()
    const sample = async (index: number) => {
      const processes = await app.evaluate(({ app, BrowserWindow }) => {
        const ui = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().startsWith('mylike://ui/')
        )!
        return {
          size: ui.getSize(),
          metrics: app.getAppMetrics().map((m) => ({
            type: m.pid === ui.webContents.getOSProcessId() ? 'UI' : m.type,
            pid: m.pid,
            ws: m.memory.workingSetSize,
            priv: m.memory.privateBytes
          }))
        }
      })
      const heap = await cdp.send('Runtime.getHeapUsage')
      const dom = await cdp.send('Memory.getDOMCounters')
      const row = {
        index,
        seconds: Math.round((Date.now() - start) / 1000),
        ...processes,
        heap: heap.usedSize,
        ...dom
      }
      writeFileSync(info.outputPath('samples.jsonl'), JSON.stringify(row) + '\n', { flag: 'a' })
    }
    for (let i = 1; i <= count; i++) {
      await page.waitForFunction(
        (n) => {
          const v = document.querySelector('video')
          return (
            document.querySelector('.player-queue-position')?.textContent?.startsWith(n + ' / ') &&
            v &&
            v.readyState >= 2 &&
            v.currentTime >= 0.85 &&
            !v.paused
          )
        },
        i,
        { timeout: 20000, polling: 100 }
      )
      if (i === 1 || i % 10 === 0) await sample(i)
      if (i < count) await page.keyboard.press('PageDown')
    }
    await cdp.send('HeapProfiler.collectGarbage')
    await sample(count + 1)
    if (small) {
      await page.keyboard.press('Escape')
      await expect(page.locator('.small-player')).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    await expect(page.locator('.player-view')).toHaveCount(0)
    await page.waitForTimeout(15000)
    await sample(count + 2)
  })
