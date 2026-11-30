/**
 * 回归：透传上游填新 key 必须写进 DSH 凭据（apiKeyEnv），否则运行时不生效。
 * 正例：credentials.set 收到 (ref, key)，响应回传 credentialUpdate.ok。
 * 负例：凭据服务抛错 → 回传 ok:false 且不阻断保存。
 * 运行：node test/passthrough-key-credential-sync.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIB = join(HERE, '..', 'lib')
const INDEX = join(LIB, 'index.mjs')
const NEW_KEY = 'sk-rotated-intern-key'
const REF = 'INTERN_AI_API_KEY'
let failures = 0, passes = 0
function check(name, fn) {
  try { fn(); passes += 1; console.log('PASS  ' + name) }
  catch (e) { failures += 1; console.log('FAIL  ' + name + '  → ' + (e && e.message || e)) }
}

// 静态钉住补丁块与前端提示（不依赖 apply 运行）。
check('服务端写入 DSH 凭据逻辑存在', () => {
  const src = readFileSync(INDEX, 'utf8')
  assert.match(src, /credentialUpdate/)
  assert.match(src, /live\.credentials\?\.set !== 'function'/)
  assert.match(src, /await live\.credentials\.set\(ref, value\)/)
  assert.match(src, /passthroughAuth === true &&/)
  assert.match(src, /writeJson\(response, 200, \{[^}]*credentialUpdate[^}]*\}\)/)
})
for (const file of [join(LIB, 'client', 'index.js'), join(LIB, 'client.js')]) {
  check('前端提示凭据更新结果 ' + file.split(/[\\/]/).pop(), () => {
    const src = readFileSync(file, 'utf8')
    assert.match(src, /body\.credentialUpdate/)
    assert.match(src, /credentialUpdated/)
    assert.match(src, /credentialFailed/)
  })
}

function makeCtx(setImpl, handlers, setCalls) {
  return {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    provide: () => {},
    effect: (fn) => { try { fn() } catch {} },
    inject: (deps, cb) => {
      if (Array.isArray(deps) && deps[0] === 'credentials') {
        cb({ credentials: {
          async resolve() { return 'sk-old' },
          async describe() { return { configured: true } },
          async set(ref, value) {
            setCalls.push({ ref, value })
            if (setImpl) return setImpl(ref, value)
          },
        } })
      } else if (Array.isArray(deps) && deps[0] === 'webServer') {
        cb({ webServer: { register: (spec) => { handlers[spec.path] = spec.handler; return () => {} } } })
      }
    },
  }
}
async function postUpstream(handlers, body) {
  const handler = handlers['/api/api-rules/upstreams']
  if (!handler) throw new Error('/api/api-rules/upstreams handler 未注册')
  const captured = {}
  await handler(
    { method: 'POST', url: '/api/api-rules/upstreams', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body), 'utf8') } },
    { writeHead(status) { captured.status = status }, end(payload) { captured.body = JSON.parse(String(payload)) } },
  )
  return captured
}
function body(overrides = {}) {
  return { id: 'intern-ai', name: 'Intern-AI', baseUrl: 'http://127.0.0.1:1/v1', apiKey: NEW_KEY,
    apiKeyKeep: false, passthroughAuth: true, apiKeyEnv: REF, rules: ['generic'], models: [], ...overrides }
}
async function run(setImpl, fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-api-rules-cred-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const handlers = {}, setCalls = []
  const ctx = makeCtx(setImpl, handlers, setCalls)
  let dispose
  try {
    const { apply } = await import(pathToFileURL(INDEX).href + '?t=' + Date.now())
    dispose = apply(ctx, { port: 0, routes: [], syncModelsOnEnable: false })
    await fn({ handlers, setCalls })
  } finally {
    if (typeof dispose === 'function') { try { await dispose() } catch {} }
    process.env.DSH_HOME = prev
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  }
}

async function main() {
  try {
    await run(null, async ({ handlers, setCalls }) => {
      const res = await postUpstream(handlers, body())
      check('透传填新 key → 200 且写入凭据', () => {
        assert.equal(res.status, 200)
        assert.equal(res.body.ok, true)
        assert.deepEqual(setCalls, [{ ref: REF, value: NEW_KEY }])
        assert.deepEqual(res.body.credentialUpdate, { ok: true, ref: REF })
      })
    })
  } catch (e) { check('透传填新 key 正例', () => { throw e }) }
  try {
    await run(() => { throw new Error('DSH credentials 服务未就绪') }, async ({ handlers, setCalls }) => {
      const res = await postUpstream(handlers, body())
      check('凭据抛错 → ok:false 不阻断保存', () => {
        assert.equal(res.status, 200)
        assert.equal(res.body.ok, true)
        assert.equal(setCalls.length, 1)
        assert.equal(res.body.credentialUpdate.ok, false)
        assert.match(res.body.credentialUpdate.error, /DSH credentials 服务未就绪/)
      })
    })
  } catch (e) { check('凭据抛错负例', () => { throw e }) }
  try {
    await run(null, async ({ handlers, setCalls }) => {
      const res = await postUpstream(handlers, body({ passthroughAuth: false, apiKeyEnv: undefined }))
      check('非透传不写凭据', () => {
        assert.equal(res.body.ok, true)
        assert.equal(setCalls.length, 0)
        assert.equal(res.body.credentialUpdate, null)
      })
    })
  } catch (e) { check('非透传负例', () => { throw e }) }
  try {
    await run(null, async ({ handlers, setCalls }) => {
      const res = await postUpstream(handlers, body({ apiKey: '', apiKeyKeep: true }))
      check('留空 key 不写凭据', () => {
        assert.equal(res.body.ok, true)
        assert.equal(setCalls.length, 0)
        assert.equal(res.body.credentialUpdate, null)
      })
    })
  } catch (e) { check('留空 key 负例', () => { throw e }) }
  console.log('\n' + (failures === 0 ? 'ALL_PASS' : 'FAILURES') + ': ' + passes + ' passed, ' + failures + ' failed')
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FATAL', e); process.exit(2) })
