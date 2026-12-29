// Offline comparison. Run from apps/desktop with Node 24 and a local v2.0.9 tag.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'

const desktop = fileURLToPath(new URL('../../', import.meta.url))
export const out = resolve(desktop, 'dist/compat-v209')
mkdirSync(out, { recursive: true })
export const tmp = mkdtempSync(join(out, 'run-'))
process.on('exit', () => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }))
const git = (...args) => execFileSync('git', args, { cwd: desktop, encoding: 'utf8' }).trim()
export const commit = git('rev-parse', 'v2.0.9^{commit}')
assert.equal(commit, 'aa2ed4228224b6cc67cfa62531009ffd1fd4fa72')
git('archive', '--format=tar', '-o', join(tmp, 'src.tar'), commit, 'src/main', 'src/shared')
execFileSync('tar', ['-xf', 'src.tar'], { cwd: tmp })

const urls = [tmp, desktop].map((root) => pathToFileURL(join(root, 'src')).href + '/')
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('.') && urls.some((root) => ctx.parentURL?.startsWith(root))) {
      const url = new URL(spec + '.ts', ctx.parentURL)
      if (existsSync(url)) return { shortCircuit: true, url: url.href }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.endsWith('.ts') && urls.some((root) => url.startsWith(root)))
      return {
        shortCircuit: true,
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' })
      }
    return next(url, ctx)
  }
})
async function version(root) {
  const load = (p) => import(root + 'main/' + p + '.ts')
  return Object.assign(
    {},
    ...(await Promise.all(
      ['collection', 'favorites', 'storage/database', 'douyin/parse', 'errors', 'recovery'].map(load)
    ))
  )
}
export const [old, current] = await Promise.all(urls.map(version))
export const dbFor = (v, file = ':memory:', fresh = true) => {
  const db = new v.Store(file)
  if (fresh) {
    db.call('createAccount', { id: 'a', name: 'a' })
    db.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'a', avatarUrl: null })
  }
  return db
}
