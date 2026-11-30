/**
 * 透传上游「填真实 key 立即生效」机制级回归测试（2026-11-30 根治）。
 *
 * 根因：intern-ai / tongji 这类 passthroughAuth 上游，用户在新增 API 卡片里填的 key
 * 会写进 upstreams.json 的 apiKey 字段（→ route.apiKey）。旧实现里 chat、模型发现、转写
 * 都优先用「DSH 核心按 apiKeyEnv 从它自己凭据解析后送来的 Authorization」，route.apiKey
 * 只是永不命中的 fallback —— 填了新 key 保存后毫无变化。
 *
 * 修复：proxy.storedApiKeyAuthorization() 统一判定 —— 只要 route.apiKey 是真实 key
 * （非占位 sk-passthrough-placeholder），就直接用它作上游鉴权头；占位值时保持旧透传
 * 行为（兼容只在 DSH 模型页设凭据、插件里没填 key 的老配置）。
 *
 * 所有上游都是本地假 HTTP 服务，不连真实网关。
 * 运行：node test/passthrough-stored-key.test.mjs
 */

import { createServer } from 'node:http'
import { createProxy, normalizeRoute } from '../lib/proxy.mjs'
import { RuleRegistry } from '../lib/registry.mjs'
import { genericRules } from '../lib/rules/generic.mjs'

let failures = 0
let passes = 0

function check(name, condition, detail) {
  if (condition) { passes += 1; console.log('PASS  ' + name); return }
  failures += 1
  console.log('FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail))
}
function equal(name, actual, expected) {
  check(name, actual === expected, 'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected))
}

const PLACEHOLDER = 'sk-passthrough-placeholder'
const STORED_KEY = 'sk-user-new-key-2026'      // 用户在卡片里填的新 key（存进 upstreams.json）
const CORE_KEY = 'sk-old-key-from-dsh-core'    // DSH 核心按 apiKeyEnv 解析后送来的旧 key

/** 假上游：记下每个请求的 Authorization；/models 用 STORED_KEY 才回真实清单。 */
async function startUpstream() {
  const seen = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (c) => { raw += c })
    request.on('end', () => {
      const authorization = request.headers.authorization ?? ''
      seen.push({ url: request.url, authorization, body: raw })
      if ((request.url ?? '').endsWith('/models')) {
        if (authorization !== 'Bearer ' + STORED_KEY) {
          response.writeHead(401, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'invalid key' } }))
          return
        }
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'fresh-model' }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        id: 'stub', object: 'chat.completion', model: 'fresh-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { seen, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) }
}
function makeRegistry() {
  const registry = new RuleRegistry()
  registry.register(genericRules)
  return registry
}

// ---------------------------------------------------------------- 正例：真实 key 压过核心送来的旧头
{
  const upstream = await startUpstream()
  const proxy = createProxy({
    port: 0,
    registry: makeRegistry(),
    // DSH 核心按 apiKeyEnv 解析出的仍是旧 key（凭据不同源的现实场景）
    resolveEnvCredential: async () => ({ value: CORE_KEY }),
    routes: [{
      id: 'intern-ai', default: true,
      passthroughAuth: true,
      apiKeyEnv: 'INTERN_AI_API_KEY',
      apiKey: STORED_KEY,   // 用户填的新 key 已存进 upstreams.json → route.apiKey
      upstream: 'http://127.0.0.1:' + upstream.port + '/v1',
      rules: ['generic'],
      models: [{ id: 'stale-declared', maxTokens: 8192 }],
    }],
  })
  await proxy.ready

  // DSH 核心送来的 Authorization 是旧 key（模拟真实请求）
  const coreHeaders = { Authorization: 'Bearer ' + CORE_KEY, 'Content-Type': 'application/json' }
  const models = await fetch(proxy.origin() + '/v1/models', { headers: coreHeaders })
  equal('真实 key: /v1/models 回 200（非回落）', models.status, 200)
  const body = await models.json()
  equal('真实 key: 用上游真实清单，不是回落', body._apiRulesFallback, undefined)
  equal('真实 key: 不再是声明里的旧模型', body.data?.[0]?.id, 'fresh-model')

  const chat = await fetch(proxy.origin() + '/v1/chat/completions', {
    method: 'POST', headers: coreHeaders,
    body: JSON.stringify({ model: 'fresh-model', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  })
  equal('真实 key: chat 回 200', chat.status, 200)

  const modelHit = upstream.seen.find((e) => (e.url ?? '').endsWith('/models'))
  equal('真实 key: /models 用的是用户新 key，不是核心旧 key', modelHit?.authorization, 'Bearer ' + STORED_KEY)
  const chatHit = upstream.seen.find((e) => (e.url ?? '').endsWith('/chat/completions'))
  equal('真实 key: chat 用的是用户新 key，不是核心旧 key', chatHit?.authorization, 'Bearer ' + STORED_KEY)

  await proxy.close()
  await upstream.close()
}

// ---------------------------------------------------------------- 兼容：占位 key 时仍用核心送来的头（老配置零回归）
{
  const upstream = await startUpstream()
  const proxy = createProxy({
    port: 0,
    registry: makeRegistry(),
    resolveEnvCredential: async () => ({ value: CORE_KEY }),
    routes: [{
      id: 'intern-ai', default: true,
      passthroughAuth: true,
      apiKeyEnv: 'INTERN_AI_API_KEY',
      apiKey: PLACEHOLDER,  // 老配置：插件里没填 key
      upstream: 'http://127.0.0.1:' + upstream.port + '/v1',
      rules: ['generic'],
      models: [{ id: 'declared-only', maxTokens: 8192 }],
    }],
  })
  await proxy.ready

  // 占位场景下 /models 仍按 apiKeyEnv 取真密钥（这里是 CORE_KEY，假上游会 401 → 回落）
  const models = await fetch(proxy.origin() + '/v1/models', {
    headers: { Authorization: 'Bearer ' + PLACEHOLDER, 'Content-Type': 'application/json' },
  })
  equal('占位: /v1/models 仍 200（回落）', models.status, 200)
  const body = await models.json()
  equal('占位: 明确标出回落', body._apiRulesFallback, true)
  equal('占位: 回落内容是声明的模型', body.data?.[0]?.id, 'declared-only')

  const coreHeaders = { Authorization: 'Bearer ' + CORE_KEY, 'Content-Type': 'application/json' }
  const chat = await fetch(proxy.origin() + '/v1/chat/completions', {
    method: 'POST', headers: coreHeaders,
    body: JSON.stringify({ model: 'declared-only', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  })
  equal('占位: chat 回 200', chat.status, 200)
  const chatHit = upstream.seen.find((e) => (e.url ?? '').endsWith('/chat/completions'))
  equal('占位: chat 仍透传核心送来的头', chatHit?.authorization, 'Bearer ' + CORE_KEY)

  await proxy.close()
  await upstream.close()
}

// ---------------------------------------------------------------- 非透传路由不受影响
{
  const upstream = await startUpstream()
  const proxy = createProxy({
    port: 0,
    registry: makeRegistry(),
    routes: [{
      id: 'plain', default: true,
      apiKey: 'sk-plain-key',
      upstream: 'http://127.0.0.1:' + upstream.port + '/v1',
      rules: ['generic'],
      models: [],
    }],
  })
  await proxy.ready
  const chat = await fetch(proxy.origin() + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer caller-header', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fresh-model', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  })
  equal('非透传: chat 回 200', chat.status, 200)
  const chatHit = upstream.seen.find((e) => (e.url ?? '').endsWith('/chat/completions'))
  equal('非透传: 沿用配置里的 apiKey，不受影响', chatHit?.authorization, 'Bearer sk-plain-key')
  await proxy.close()
  await upstream.close()
}

console.log('')
console.log(passes + ' passed, ' + failures + ' failed')
process.exit(failures === 0 ? 0 : 1)
