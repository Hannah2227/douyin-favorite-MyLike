import { describe, expect, it } from 'vitest'
import { runInNewContext } from 'node:vm'
import {
  parseIdentity,
  parseCommentPage,
  parseFavoriteFolders,
  parseFavoritesPage,
  parseLikedPage,
  parseMedia,
  parseFavoriteState,
  parseResponse,
  safeMediaUrl
} from '../../src/main/douyin/parse'
import { buildPageScript } from '../../src/main/douyin/page-request'

describe('platform responses', () => {
  it('prefers animated comment attachments and preserves safe alternate sources', () => {
    const origin = 'https://p3.douyinpic.com/photo.webp'
    const alternate = 'https://p9.douyinpic.com/photo.webp'
    const gif = 'https://p3.douyinpic.com/animation.gif'
    const video = 'https://p3.douyinpic.com/animation?mime_type=video_mp4'
    const data = {
      has_more: 0,
      comments: [
        {
          cid: '1',
          image_list: [{ origin_url: { url_list: [origin, alternate, 'https://outside.example/a.gif'] } }],
          sticker: { animate_url: { url_list: [gif, video] }, static_url: { url_list: [origin] } }
        }
      ]
    }
    expect(parseCommentPage(data, '123', '0').items[0]?.attachments).toEqual([
      [
        { url: origin, type: 'image' },
        { url: alternate, type: 'image' }
      ],
      [
        { url: gif, type: 'image' },
        { url: video, type: 'video' },
        { url: origin, type: 'image' }
      ]
    ])
  })
  it('preserves long comment IDs and cursors and accepts only confirmed empty comment pages', () => {
    const raw =
      '{"status_code":0,"has_more":1,"cursor":9007199254740993999,"comments":[{"cid":9007199254740993998,"aweme_id":"123","text":"正文","user":{"nickname":"作者","avatar_thumb":{"url_list":["https://outside.example/avatar.png"]}}}]}'
    const data = parseResponse(raw, 200, { operation: 'comments', workId: '123' })
    expect(parseCommentPage(data, '123', '0')).toMatchObject({
      items: [{ id: '9007199254740993998', avatarUrl: null, text: '正文' }],
      nextCursor: '9007199254740993999'
    })
    expect(() => parseCommentPage(data, '124', '0')).toThrow(/当前作品不一致/)
    expect(() => parseCommentPage(data, '123', '9007199254740993999')).toThrow(/分页没有推进/)
    expect(() =>
      parseCommentPage({ status_code: 0, has_more: 1, comments: [], cursor: 20 }, '123', '0')
    ).toThrow()
    expect(() => parseCommentPage({ status_code: 0, has_more: 0 }, '123', '0')).toThrow()
    expect(parseCommentPage({ status_code: 0, has_more: 0, comments: null }, '123', '0')).toEqual({
      items: [],
      nextCursor: null
    })
  })
  it('accepts null and omitted collection arrays only with explicit business success and an explicit terminal marker', () => {
    for (const value of [null, undefined]) {
      const data = { status_code: 0, has_more: 0, aweme_list: value, collects_list: value }
      expect(parseFavoritesPage(data)).toEqual({
        items: [],
        cursor: '0',
        hasMore: false,
        skipped: [],
        received: 0
      })
      expect(parseFavoriteFolders(data)).toEqual({ folders: [], cursor: '0', hasMore: false })
      for (const bad of [
        { ...data, status_code: undefined },
        { ...data, status_code: 8 },
        { ...data, has_more: undefined },
        { ...data, has_more: 1, cursor: '123' },
        { ...data, aweme_list: {}, collects_list: {} }
      ]) {
        expect(() => parseFavoritesPage(bad)).toThrow()
        expect(() => parseFavoriteFolders(bad)).toThrow()
      }
      expect(() => parseLikedPage(data)).toThrow()
    }
  })
  it('requires an explicit favorite state for the exact work and preserves string folder IDs from official responses', () => {
    expect(
      parseFavoriteState({ aweme_detail: { aweme_id: '123', collect_stat: '1', aweme_type: 68 } }, '123')
    ).toMatchObject({ collected: true, type: '68', work: { id: '123' } })
    expect(() => parseFavoriteState({ aweme_detail: { aweme_id: '123' } }, '123')).toThrow(/明确的收藏状态/)
    expect(() => parseFavoriteState({ aweme_detail: { aweme_id: '124', collect_stat: 1 } }, '123')).toThrow(
      /目标作品/
    )
    const data = parseResponse(
      '{"status_code":0,"has_more":0,"collects_list":[{"collects_id":9007199254740993999,"collects_id_str":"9007199254740993999","collects_name":"旅行","status":0}]}',
      200
    )
    expect(parseFavoriteFolders(data).folders[0]).toMatchObject({ id: '9007199254740993999', private: true })
  })
  it('rejects missing or zero cursors on nonterminal pages without rewinding a deep checkpoint', () => {
    for (const cursor of [undefined, null, '0', '00']) {
      expect(() =>
        parseLikedPage({ aweme_list: [{ aweme_id: '123' }], has_more: 1, max_cursor: cursor })
      ).toThrow()
      expect(() => parseFavoritesPage({ aweme_list: [{ aweme_id: '123' }], has_more: 1, cursor })).toThrow()
      expect(() =>
        parseFavoriteFolders({ collects_list: [{ collects_id: '456' }], has_more: 1, cursor })
      ).toThrow()
    }
    expect(parseLikedPage({ aweme_list: [], has_more: 0 }).cursor).toBe('0')
    expect(parseFavoriteFolders({ collects_list: [], has_more: 0 }).cursor).toBe('0')
  })
  it('preserves raw 64-bit work IDs and cursors before any JS number conversion', () => {
    const data = parseResponse(
      '{"status_code":0,"aweme_list":[{"aweme_id":7381234567890123456,"desc":"a"}],"max_cursor":7381234567890123457,"has_more":1}',
      200
    )
    const page = parseLikedPage(data)
    expect(page.items[0]?.id).toBe('7381234567890123456')
    expect(page.cursor).toBe('7381234567890123457')
  })
  it('rejects a success-looking HTTP response with an API error or missing paging evidence', () => {
    expect(() => parseResponse('{"status_code":8}', 200)).toThrow()
    expect(() => parseLikedPage({ aweme_list: [] })).toThrow()
    expect(() => parseLikedPage({ aweme_list: [], has_more: true, max_cursor: '1' })).toThrow()
    expect(parseLikedPage({ aweme_list: [], has_more: false, max_cursor: '0' }).hasMore).toBe(false)
  })
  it('distinguishes authentication, verification, malformed responses and rate limits', () => {
    expect(() => parseResponse('{"status_code":9,"status_msg":"请完成安全验证"}', 200)).toThrow(/人工验证/)
    expect(parseResponse('{"status_code":0,"desc":"安全验证教学"}', 200).status_code).toBe(0)
    expect(() => parseIdentity({ status_code: 0 })).toThrow(/登录/)
    expect(() => parseResponse('<html>verification</html>', 200)).toThrow(/人工验证/)
    expect(() => parseResponse('{broken', 200)).toThrow(/JSON/)
    expect(() => parseResponse('{}', 429)).toThrow(/限流/)
  })
  it('requires explicit success, more pages and a usable cursor for null likes', () => {
    const data = { status_code: 0, aweme_list: null, has_more: 1, max_cursor: '42' }
    const read = (patch: Record<string, unknown>) =>
      parseLikedPage({ ...data, ...patch }, { allowEmpty: true })
    expect(read({})).toEqual({ items: [], hasMore: true, cursor: '42' })
    expect(() => parseLikedPage(data)).toThrow()
    for (const patch of [
      { status_code: undefined },
      { status_code: 9 },
      { has_more: 0 },
      { aweme_list: undefined },
      { aweme_list: {} },
      { max_cursor: '0' },
      { max_cursor: 'bad' }
    ])
      expect(() => read(patch)).toThrow()
  })
  it('permits empty liked-page traversal only when explicitly requested, keeping favorites and single reads strict', () => {
    const empty = { aweme_list: [], has_more: 1, max_cursor: '9007199254740993988' }
    expect(parseLikedPage(empty, { allowEmpty: true })).toEqual({
      items: [],
      hasMore: true,
      cursor: empty.max_cursor
    })
    expect(() => parseLikedPage(empty)).toThrow(/空/)
    expect(() => parseFavoritesPage(empty)).toThrow(/空/)
    for (const cursor of [undefined, '0', 0])
      expect(() => parseLikedPage({ ...empty, max_cursor: cursor }, { allowEmpty: true })).toThrow(/空/)
    expect(() => parseLikedPage({ ...empty, max_cursor: 'bad' }, { allowEmpty: true })).toThrow(/无效/)
  })
  it('accepts only HTTPS media hosts with hostname boundaries, without URL credentials', () => {
    expect(safeMediaUrl('https://v.example.douyinvod.com/test.webm')).toBeTruthy()
    expect(safeMediaUrl('https://sf11-cdn-tos.douyinstatic.com/obj/ies-music/test.mp3')).toBeTruthy()
    expect(safeMediaUrl('https://sf11-cdn-tos.douyinstatic.com.attacker.test/test.mp3')).toBeNull()
    for (const value of [
      'javascript:alert(1)',
      'http://v.douyinvod.com/a',
      'https://douyinvod.com.evil.test/a',
      'https://evil.test/?douyin.com',
      'https://user:pass@v.douyinvod.com/a'
    ])
      expect(safeMediaUrl(value)).toBeNull()
  })
  it('uses only the work playback address when a gallery lacks a usable soundtrack', () => {
    const track = 'https://a.douyinvod.com/track'
    const original = 'https://a.douyinvod.com/original'
    const clip = 'https://a.douyinvod.com/live'
    const gallery = {
      aweme_id: '123',
      images: [{ url_list: ['https://a.douyinpic.com/1'], video: { play_addr: { url_list: [clip] } } }],
      video: { play_addr: { url_list: ['https://evil.test/url', clip, track] } }
    }
    const read = (fields: object) => parseMedia({ aweme_detail: { ...gallery, ...fields } }).music
    expect(read({})).toBe(track)
    expect(read({ music: { play_url: { url_list: [] } } })).toBe(track)
    expect(read({ music: { matched_pgc_sound: { play_url: { url_list: [original] } } } })).toBe(original)
    expect(read({ music: { is_muted: true } })).toBeNull()
    expect(read({ images: [] })).toBeNull()
    expect(read({ video: { play_addr: { url_list: [clip, 'https://evil.test/url'] } } })).toBeNull()
    expect(read({ video: { play_addr_h264: { url_list: [track] } } })).toBeNull()
  })
  it('keeps static/live image positions aligned and prioritizes explicit H.264', () => {
    const media = parseMedia({
      aweme_detail: {
        aweme_id: '123',
        user_digged: 0,
        collect_stat: '1',
        video: {
          play_addr_h264: { url_list: ['https://a.douyinvod.com/h264'] },
          play_addr: { url_list: ['https://a.douyinvod.com/other'] }
        },
        images: [
          { url_list: ['https://a.douyinpic.com/1'] },
          {
            url_list: ['https://a.douyinpic.com/2'],
            video: { play_addr: { url_list: ['https://a.douyinvod.com/live'] } }
          }
        ]
      }
    })
    expect(media.images.map((i) => i.liveUrl)).toEqual([null, 'https://a.douyinvod.com/live'])
    expect(media.videos[0]).toBe('https://a.douyinvod.com/h264')
    expect(media).toMatchObject({ liked: false, collected: true })
    expect(parseMedia({ aweme_detail: { aweme_id: '123' } })).toMatchObject({ liked: null, collected: null })
  })
})

describe('main-world page request', () => {
  it('uses only the current page msToken for likes and still delegates to page fetch without leaking it in the reply', async () => {
    const requested: string[] = []
    const document = { cookie: 'other=1; msToken=fixture%2Bfirst' }
    const context = {
      URLSearchParams,
      AbortController,
      Map,
      setTimeout,
      clearTimeout,
      document,
      fetch: async (url: string) => {
        requested.push(url)
        return { status: 200, headers: new Headers(), text: async () => '{}' }
      }
    }
    const script = buildPageScript({
      id: 'token',
      operation: 'likes',
      parameters: { max_cursor: '10' },
      timeout: 1000
    })
    const first = await runInNewContext(script, context)
    document.cookie = 'msToken=fixture-second'
    await runInNewContext(script, context)
    document.cookie = ''
    await runInNewContext(script, context)
    expect(requested.map((url) => new URL(url).searchParams.get('msToken'))).toEqual([
      'fixture+first',
      'fixture-second',
      null
    ])
    expect(JSON.stringify(first)).not.toContain('fixture')
  })
  it('uses the page-installed fetch and serializes hostile values as data', async () => {
    let requested = ''
    const context = {
      URLSearchParams,
      AbortController,
      Map,
      setTimeout,
      clearTimeout,
      fetch: async (url: string) => {
        requested = url
        return { status: 200, headers: new Headers(), text: async () => '{"status_code":0}' }
      },
      injected: false
    }
    const value = "');globalThis.injected=true;//</script>\u2028"
    const result = await runInNewContext(
      buildPageScript({ id: 'r1', operation: 'detail', parameters: { aweme_id: value }, timeout: 1000 }),
      context
    )
    expect(result.id).toBe('r1')
    expect(new URL(requested).searchParams.get('aweme_id')).toBe(value)
    expect(context.injected).toBe(false)
  })
  it('matches official favorite POST query and form contracts without exposing tokens or inventing signatures', async () => {
    const requests: { url: URL; options: RequestInit }[] = []
    const context = {
      URLSearchParams,
      AbortController,
      Map,
      setTimeout,
      clearTimeout,
      fetch: async (url: string, options: RequestInit) => {
        requests.push({ url: new URL(url), options })
        return { status: 200, headers: new Headers(), text: async () => '{"status_code":0}' }
      }
    }
    for (const [operation, parameters] of [
      ['favoriteAdd', { aweme_id: '123', aweme_type: '68' }],
      [
        'favoriteFolderAdd',
        {
          aweme_id: '123',
          item_ids: '123',
          item_type: '2',
          to_collects_id: '9007199254740993999',
          collects_name: '旅行 & 生活'
        }
      ],
      ['favoriteFolderCreate', { action: '1', collects_name: '新收藏夹', secret: '1' }],
      ['favoriteRemove', { aweme_id: '123', aweme_type: '68', action: '1' }]
    ] as const) {
      await runInNewContext(buildPageScript({ id: operation, operation, parameters, timeout: 1000 }), context)
    }
    expect(requests.map((request) => request.options.method)).toEqual(['POST', 'POST', 'POST', 'POST'])
    expect(new URLSearchParams(String(requests[0]!.options.body)).get('aweme_type')).toBe('68')
    expect(requests[0]!.url.searchParams.has('aweme_id')).toBe(false)
    expect(requests[1]!.url.pathname).toBe('/aweme/v1/web/collects/video/move/')
    expect(requests[1]!.url.searchParams.get('item_ids')).toBe('123')
    expect(requests[1]!.url.searchParams.get('to_collects_id')).toBe('9007199254740993999')
    expect(requests[1]!.url.searchParams.get('collects_name')).toBe('旅行 & 生活')
    expect(requests[1]!.url.searchParams.has('move_collects_list')).toBe(false)
    expect(requests[2]!.url.searchParams.get('version_code')).toBe('230000')
    expect(requests[2]!.url.searchParams.get('secret')).toBe('1')
    expect(requests[3]!.url.pathname).toBe('/aweme/v1/web/aweme/collect/')
    expect(Object.fromEntries(new URLSearchParams(String(requests[3]!.options.body)))).toEqual({
      aweme_id: '123',
      aweme_type: '68',
      action: '0'
    })
    expect(requests[3]!.url.searchParams.has('action')).toBe(false)
    expect(requests.every((request) => request.options.credentials === 'include')).toBe(true)
  })
  it('uses the v5 collection read contracts with this browser profile and session token', async () => {
    const calls: { url: URL; options: RequestInit }[] = []
    const context = {
      URLSearchParams,
      AbortController,
      Map,
      setTimeout,
      clearTimeout,
      navigator: {
        language: 'zh-CN',
        platform: 'Win32',
        onLine: true,
        hardwareConcurrency: 8,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/144.0.0.0 Safari/537.36'
      },
      screen: { width: 1920, height: 1080 },
      document: { cookie: 'msToken=this-session' },
      fetch: async (url: string, options: RequestInit) => {
        calls.push({ url: new URL(url), options })
        return { status: 200, headers: new Headers(), text: async () => '{"status_code":0}' }
      }
    }
    for (const operation of ['favorites', 'folders', 'folderItems'] as const)
      await runInNewContext(
        buildPageScript({
          id: operation,
          operation,
          parameters: { cursor: '9', ...(operation === 'folderItems' ? { collects_id: '8' } : {}) },
          timeout: 1000
        }),
        context
      )
    expect(calls.map((c) => c.options.method)).toEqual(['POST', 'GET', 'GET'])
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/aweme/v1/web/aweme/listcollection/',
      '/aweme/v1/web/collects/list/',
      '/aweme/v1/web/collects/video/list/'
    ])
    for (const call of calls) {
      expect(Object.fromEntries(call.url.searchParams)).toMatchObject({
        version_code: '290100',
        version_name: '29.1.0',
        update_version_code: '170400',
        msToken: 'this-session',
        browser_language: 'zh-CN',
        browser_platform: 'Win32',
        browser_online: 'true',
        browser_version: '144.0.0.0',
        engine_name: 'Blink',
        screen_width: '1920',
        screen_height: '1080',
        cpu_core_num: '8',
        os_name: 'Windows'
      })
      expect(call.options).toMatchObject({
        credentials: 'include',
        cache: 'no-store',
        referrer: 'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection'
      })
      expect(call.url.searchParams.has('sec_user_id')).toBe(false)
      expect(call.url.searchParams.has('a_bogus')).toBe(false)
    }
    expect(calls[0]!.url.searchParams.get('pc_libra_divert')).toBe('Windows')
    expect(calls[0]!.url.searchParams.get('publish_video_strategy_type')).toBe('2')
    expect(calls[0]!.options.headers).toMatchObject({ 'x-secsdk-csrf-token': 'DOWNGRADE' })
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]!.options.body)))).toEqual({
      count: '20',
      cursor: '9'
    })
    expect(calls[0]!.url.searchParams.has('cursor')).toBe(false)
    expect(calls[0]!.url.searchParams.has('count')).toBe(false)
    for (const call of calls.slice(1)) expect(call.url.searchParams.get('count')).toBe('20')
    expect(calls[2]!.url.searchParams.get('collects_id')).toBe('8')
  })
  it('actually aborts fetch when the page-side deadline expires', async () => {
    let aborted = false
    const context = {
      URLSearchParams,
      AbortController,
      Map,
      setTimeout,
      clearTimeout,
      fetch: (_url: string, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted'))
          })
        })
    }
    const result = await runInNewContext(
      buildPageScript({ id: 'r2', operation: 'self', parameters: {}, timeout: 5 }),
      context
    )
    expect(aborted).toBe(true)
    expect(result.error).toBe('TIMEOUT')
  })
})
