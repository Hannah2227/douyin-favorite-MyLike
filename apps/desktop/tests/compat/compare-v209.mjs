// node tests/compat/compare-v209.mjs (from apps/desktop)
import { old, current, out, commit } from './v209-runtime.mjs'
import { simulate, items, folders, reply, modes } from './v209-runner.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const rows = []
const facts = (r) => [
  ...r.ids.map((id) => 'w' + id),
  ...Object.entries(r.members).flatMap(([folder, ids]) => [
    'f' + folder,
    ...ids.map((id) => folder + '/' + id)
  ])
]
const diff = (l, r) => {
  const set = new Set(facts(r))
  return facts(l).filter((k) => !set.has(k))
}
const label = (r) => [r.status, r.error, r.stage, r.cursor].join('/')
const record = (spec, a, b) => {
  const row = { group: spec.group, op: spec.op, mode: spec.mode, name: spec.name }
  for (const stage of ['auto', 'retry']) {
    const x = a[stage],
      y = b[stage]
    assert.notEqual(x.status, 'guard')
    assert.notEqual(y.status, 'guard')
    const lost = diff(x, y),
      gained = diff(y, x)
    row[stage] = {
      old: label(x),
      current: label(y),
      lost: lost.length,
      gained: gained.length,
      oldCalls: x.requests,
      currentCalls: y.requests,
      oldCount: x.ids.length,
      currentCount: y.ids.length
    }
    if (lost.length) row[stage].missing = lost.slice(0, 5)
    if (gained.length) row[stage].extra = gained.slice(0, 5)
    if (stage === 'retry' && (lost.length || gained.length || label(x) !== label(y))) {
      row.oldPath = a.trace.slice(0, 30).map((t) => t.cursor)
      row.currentPath = b.trace.slice(0, 30).map((t) => t.cursor)
    }
  }
  rows.push(row)
}
async function compare(spec) {
  try {
    const a = await simulate(old, spec),
      b = await simulate(current, spec)
    record(spec, a, b)
    return [a, b]
  } catch (e) {
    console.error(spec)
    throw e
  }
}
const range = (count, first = 1) => Array.from({ length: count }, (_, i) => first + i)
const fallback = ({ operation, folder }) =>
  operation === 'folders' ? folders([80]) : items([operation === 'folderItems' ? Number(folder) + 100 : 99])
function targeted(op, fn) {
  return (e) => (e.operation === op ? fn(e) : fallback(e))
}
function token(op, code) {
  const page = (ids, next) => reply(op, ids, next)
  const more = page([11], '800')
  const list = op === 'folders' ? 'collects_list' : 'aweme_list'
  switch (code) {
    case 'work':
      return more
    case 'end':
      return page([12])
    case 'otherEnd':
      return page([13])
    case 'emptyEnd':
      return page([])
    case 'nullEnd':
      return page(null)
    case 'missingEnd':
      return page(undefined)
    case 'empty':
      return page([], '800')
    case 'null':
      return page(null, '800')
    case 'missing':
      return page(undefined, '800')
    case 'different':
      return page([], '700')
    case 'different2':
      return page([], '600')
    case 'ascending':
      return page([], '901')
    case 'same':
      return page([], '900')
    case 'emptyZero':
      return page([], '0')
    case 'emptyAbsent':
      return { ...page([], '800'), cursor: undefined, max_cursor: undefined }
    case 'nullInvalid':
      return { ...page(null, '800'), invalid_item_id_list: ['102', '103'] }
    case 'nullNoCode':
      return { ...page(null, '800'), status_code: undefined }
    case 'invalidList':
      return { ...more, [list]: {} }
    case 'badItem':
      return page([{}], '800')
    case 'mixedItem':
      return page([11, {}, 12], '800')
    case 'unavailable':
      return { ...more, invalid_item_id_list: ['102', '103'] }
    case 'dup':
      return page([11, 11, 10], '800')
    case 'cycle':
      return page([11], '900')
    case 'blank':
      return { body: '' }
    case 'invalidJson':
      return { body: '{"abc":' }
    case 'blankObject':
      return { body: '{}' }
    case 'array':
      return { body: '[]' }
    case 'captcha':
      return { body: '<html>验证</html>' }
    case 'missingMore':
      return { ...more, has_more: undefined }
    case 'wrongMore':
      return { ...more, has_more: 'false' }
    case 'missingCursor':
      return { ...more, cursor: undefined, max_cursor: undefined }
    case 'wrongCursor':
      return page([11], 'a')
    case 'zeroCursor':
      return page([11], '0')
    case 'bigCursor':
      return page([11], '9007199254740993988')
    case 'bigId':
      return page(['9007199254740993988'], '800')
    case 'true':
      return { ...more, has_more: true }
    case 'string':
      return { ...more, has_more: '1', status_code: '0' }
    case 'false':
      return { ...page([12]), has_more: false }
    case 'zero':
      return { ...page([12]), has_more: '0' }
    case 'noStatus':
      return { ...more, status_code: undefined }
    case 'onlyMax':
      return { ...more, cursor: undefined }
    case 'onlyCursor':
      return { ...more, max_cursor: undefined }
    case 'wrongStatus':
      return { ...more, status_code: 9999 }
    default:
      if (code.startsWith('http')) return { http: Number(code.slice(4)), body: '{}' }
      if (code.startsWith('risk')) return { ...more, status_code: Number(code.slice(4)) }
      if (/^[A-Z_]+$/.test(code)) return { error: code }
      throw Error(code)
  }
}
const stable = [
  'work',
  'end',
  'otherEnd',
  'emptyEnd',
  'nullEnd',
  'missingEnd',
  'empty',
  'null',
  'missing',
  'different',
  'ascending',
  'same',
  'emptyZero',
  'emptyAbsent',
  'nullInvalid',
  'nullNoCode',
  'invalidList',
  'badItem',
  'mixedItem',
  'unavailable',
  'dup',
  'cycle',
  'blank',
  'invalidJson',
  'blankObject',
  'array',
  'captcha',
  'missingMore',
  'wrongMore',
  'missingCursor',
  'wrongCursor',
  'zeroCursor',
  'bigCursor',
  'bigId',
  'true',
  'string',
  'false',
  'zero',
  'noStatus',
  'onlyMax',
  'onlyCursor',
  'wrongStatus',
  'http401',
  'http403',
  'http429',
  'http500',
  'http503',
  'risk8',
  'risk2154',
  'risk2156',
  'risk10000',
  'risk10001',
  'TIMEOUT',
  'BROWSER_NOT_READY',
  'BROWSER_CRASHED',
  'PAGE_CHANGED',
  'NETWORK_ERROR',
  'AUTH_REQUIRED',
  'VERIFICATION_REQUIRED',
  'RATE_LIMITED',
  'IDENTITY_MISMATCH',
  'EMPTY_RESPONSE',
  'UPSTREAM_CHANGED',
  'UPSTREAM_RISK_CONTROL',
  'INVALID_RESPONSE',
  'API_REJECTED'
]
const events = ['empty', 'different', 'null', 'emptyEnd', 'end', 'otherEnd', 'TIMEOUT']
for (const [op, variants] of Object.entries(modes))
  for (const mode of variants) {
    const base = { op, mode }
    const page = (ids, next) => reply(op, ids, next)
    const at = (group, name, fn, extra) =>
      compare({ ...base, group, name, handler: targeted(op, fn), ...extra })
    const path = (group, pattern, head = false) =>
      at(group, (head ? 'head:' : 'mid:') + pattern.join('→'), (e) => {
        if (e.cursor === (head ? '0' : '900'))
          return token(op, pattern[Math.min(e.hit - 1, pattern.length - 1)])
        return e.cursor === '0' ? page([10], '900') : page([14])
      })
    for (const code of stable) {
      await path('stable', [code])
      await path('transient', [code, 'work'])
      await path('first', [code], true)
    }
    for (const x of events)
      for (const y of events)
        for (const z of events) {
          if (x === y) continue
          await path('alternating', [x, y, z, 'work'])
        }
    for (const p of [
      ['empty', 'different', 'different2', 'work'],
      ['empty', 'different', 'different2', 'end'],
      ['null', 'null', 'work'],
      ['null', 'null', 'end'],
      ['null', 'null', 'empty', 'work'],
      ['empty', 'empty', 'work'],
      ['TIMEOUT', 'TIMEOUT', 'work'],
      ['invalidJson', 'invalidJson', 'work'],
      ['empty', 'emptyEnd', 'empty', 'empty', 'end'],
      ['end', 'empty', 'end', 'end'],
      ['empty', 'TIMEOUT', 'empty', 'work'],
      ['ascending', 'work'],
      ['ascending', 'ascending', 'work']
    ])
      await path('recovery', p)
    for (const form of ['empty', 'null', 'mixed'])
      for (const n of [1, 2, 3, 4, 5, 6, 7, 12])
        for (const head of [false, true]) {
          await at('hops', form + '-' + n + '-' + (head ? 'head' : 'mid'), (e) => {
            if (!head && e.cursor === '0') return page([10], '900')
            const i = e.cursor === '0' ? 0 : 900 - Number(e.cursor) + (head ? 1 : 0)
            if (i >= n) return page([14])
            return page(
              form === 'null' || (form === 'mixed' && i % 2) ? null : [],
              String(900 - i - (head ? 0 : 1))
            )
          })
        }
    for (const type of [
      'cycleInPath',
      'cycleCommitted',
      'repeatData',
      'reorderedEnd',
      'long',
      'short',
      'emptyAccount',
      'lateLoop',
      'rollback',
      'sparse',
      'allInvalid'
    ]) {
      const [a, b] = await at(
        'structure',
        type,
        (e) => {
          const c = e.cursor
          const i = c === '0' ? 0 : 1000 - Number(c)
          if (type === 'emptyAccount') return page([])
          if (type === 'long') return page([20 + i], i < 52 ? String(999 - i) : null)
          if (type === 'short') return page([20 + i], i < 6 ? String(999 - i) : null)
          if (type === 'sparse') return page(range((i % 4) + 1, 20 + 5 * i), i < 9 ? String(999 - i) : null)
          if (type === 'repeatData') return page([10, 11], i < 5 ? String(999 - i) : null)
          if (type === 'allInvalid') return page([{}, {}], i < 3 ? String(999 - i) : null)
          if (type === 'reorderedEnd') return page(e.hit === 1 ? [10, 11] : [11, 10])
          if (c === '0') return page([10], '900')
          if (c === '900') return page(type === 'cycleInPath' ? [] : [11], '800')
          if (c === '800') return page(type === 'lateLoop' ? [12] : [], type === 'rollback' ? '950' : '900')
          return page([13])
        },
        { cap: 220 }
      )
      if (['long', 'short', 'sparse', 'reorderedEnd', 'emptyAccount'].includes(type)) {
        assert.equal(a.auto.status, 'completed')
        assert.equal(b.auto.status, 'completed')
        assert.deepEqual(facts(a.auto), facts(b.auto))
      }
    }
    console.log(op, mode, rows.length)
  }
writeFileSync(join(out, 'matrix.json'), JSON.stringify({ commit, rows }))
