/**
 * 压缩工具注入的回归测试。
 *
 * 背景：billion-context 在 plugin mode 下把四工具的 schema 从线上摘掉
 * （`const injectTools = shouldInject && !pluginMode`），模型于是看不见 acp_status /
 * search_context / decompress / acp_cache。此前靠独立桥接插件造 `bili-tools-*` 变体绕过，
 * 现在改由本网关在所有 provider 的唯一入口处补 schema。
 *
 * 覆盖：A. 纯函数的合并/去重/形状兼容；B. 注入闸门（宿主没带 tools 就不注入）；
 * C. 不变量（不就地改写入参、幂等、异常输入不崩、parameters 是合规 object 外壳）。
 *
 * 运行：node test/acp-tools.test.mjs
 */

import { createServer } from 'node:http'

import { ACP_TOOL_NAMES, ACP_TOOL_SCHEMAS, mergeAcpTools, injectAcpTools } from '../lib/acp-tools.mjs'
import { createProxy } from '../lib/proxy.mjs'
import { RuleRegistry } from '../lib/registry.mjs'
import { genericRules } from '../lib/rules/generic.mjs'

let failures = 0
let passes = 0
function check(name, condition, detail) {
  if (condition) { passes += 1; console.log('PASS  ' + name); return }
  failures += 1; console.log('FAIL  ' + name + (detail === undefined ? '' : '  -> ' + detail))
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), 'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected))
}
const nameOf = (tool) => tool?.function?.name ?? tool?.name
const isShell = (p) => p !== null && typeof p === 'object' && !Array.isArray(p)
  && p.type === 'object' && p.properties !== null && typeof p.properties === 'object' && !Array.isArray(p.properties)

// A. ---------------------------------------------------------------- 纯函数
{
  equal('ACP_TOOL_NAMES 是四件套', [...ACP_TOOL_NAMES], ['acp_status', 'search_context', 'decompress', 'acp_cache'])
  equal('schema 名字与名字表一致', ACP_TOOL_SCHEMAS.map(nameOf), [...ACP_TOOL_NAMES])
  check('schema 全是 OpenAI {type:function} 外壳', ACP_TOOL_SCHEMAS.every((t) => t.type === 'function' && typeof t.function?.description === 'string'))
  check('schema parameters 都是合规 object 外壳', ACP_TOOL_SCHEMAS.every((t) => isShell(t.function.parameters)))
  check('search_context 必填 query', JSON.stringify(ACP_TOOL_SCHEMAS[1].function.parameters.required) === JSON.stringify(['query']))
  check('decompress 必填 blockId', JSON.stringify(ACP_TOOL_SCHEMAS[2].function.parameters.required) === JSON.stringify(['blockId']))
  check('acp_cache.detail 是 summary|full 枚举', JSON.stringify(ACP_TOOL_SCHEMAS[3].function.parameters.properties.detail.enum) === JSON.stringify(['summary', 'full']))
}
{
  const { tools, added } = mergeAcpTools([{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: {} } } }])
  equal('merge 保留原有工具并追加四个', added, 4)
  equal('merge 后顺序 = 原有 + 四件套', tools.map(nameOf), ['bash', ...ACP_TOOL_NAMES])
}
{
  // 宿主自己已经带了这四个（桥接插件还在的场景）：一个都不能重复。
  const existing = ACP_TOOL_SCHEMAS.map((t) => ({ ...t, function: { ...t.function, description: 'HOST' } }))
  const { tools, added } = mergeAcpTools(existing)
  equal('已存在时一个都不加', added, 0)
  equal('已存在时长度不变', tools.length, 4)
  check('已存在时保留宿主那份（不被覆盖）', tools.every((t) => t.function.description === 'HOST'))
}
{
  // 平铺形状（{name,parameters} 无 function 外壳）也要能被识别成同名，不能重复注入。
  const flat = [{ name: 'acp_status', parameters: { type: 'object', properties: {} } }]
  const { tools, added } = mergeAcpTools(flat)
  equal('平铺形状按名字去重', added, 3)
  equal('平铺形状不重复 acp_status', tools.filter((t) => nameOf(t) === 'acp_status').length, 1)
}

// B. ---------------------------------------------------------------- 注入闸门
{
  const body = { model: 'm', messages: [] }
  equal('没带 tools 不注入', injectAcpTools(body), 0)
  check('没带 tools 时不凭空造出 tools 字段', body['tools'] === undefined)
}
{
  const body = { model: 'm', tools: [] }
  equal('空 tools 不注入', injectAcpTools(body), 0)
  equal('空 tools 保持空', body['tools'], [])
}
{
  const body = { model: 'm', tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: {} } } }] }
  const before = JSON.stringify(body['tools'][0])
  equal('带了 tools 就注入四个', injectAcpTools(body), 4)
  equal('注入后总数 = 5', body['tools'].length, 5)
  check('原有工具原样保留', JSON.stringify(body['tools'][0]) === before)
  check('注入的 schema 也是合规外壳', body['tools'].every((t) => isShell(t.function.parameters)))
  equal('幂等：再注入一次不新增', injectAcpTools(body), 0)
  equal('幂等后总数仍是 5', body['tools'].length, 5)
}

// C. ---------------------------------------------------------------- 不变量
{
  const original = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: {} } } }]
  const snapshot = JSON.stringify(original)
  const { tools } = mergeAcpTools(original)
  check('merge 返回新数组', tools !== original)
  check('merge 不就地改写入参', JSON.stringify(original) === snapshot)
}
{
  equal('body=null 不崩', injectAcpTools(null), 0)
  equal('body=数组 不崩', injectAcpTools([]), 0)
  equal('body=字符串 不崩', injectAcpTools('x'), 0)
  const body = { tools: 'not-an-array' }
  equal('tools 不是数组不注入', injectAcpTools(body), 0)
  equal('tools 不是数组时原样保留', body['tools'], 'not-an-array')
}
{
  // 裸参数表（根级 type 关键字歧义）也要被补壳：注入路径复用 flat-parameters 的单点真相。
  const body = { tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {} } } }] }
  injectAcpTools(body, [{ type: 'function', function: { name: 'flat', parameters: { query: { type: 'string' }, type: { type: 'string' } } } }])
  const injected = body['tools'].find((t) => nameOf(t) === 'flat')
  check('注入后仍走一次补壳：parameters 成为合规外壳', isShell(injected.function.parameters), JSON.stringify(injected))
  check('补壳后根级 type 落到 properties.type', injected.function.parameters.properties.type?.type === 'string')
}

// C2. ------------------------------------------------------ 宿主注册检查（过滤器）
{
  const host = () => [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } } }]

  // 全注册：四个都得进；这里顺带证明不传 schemas 时默认就是 ACP_TOOL_SCHEMAS。
  const full = { tools: host() }
  equal('过滤器: 全注册注入 4 个', injectAcpTools(full, undefined, () => true), 4)
  equal('过滤器: 全注册后共 5 个工具', full['tools'].length, 5)

  // 全未注册：一个都不许进，原 tools 保持原样。
  const none = { tools: host() }
  equal('过滤器: 全未注册注入 0 个', injectAcpTools(none, undefined, () => false), 0)
  equal('过滤器: 全未注册时原 tools 不变', none['tools'].length, 1)

  // 部分未注册：只进注册的那两个。
  const partial = { tools: host() }
  const registered = new Set(['acp_status', 'decompress'])
  equal('过滤器: 部分未注册注入 2 个', injectAcpTools(partial, undefined, (n) => registered.has(n)), 2)
  equal('过滤器: 部分未注册后共 3 个工具', partial['tools'].length, 3)
  check('过滤器: 只注入注册的那两个', partial['tools'].map(nameOf).filter((n) => ACP_TOOL_NAMES.includes(n)).every((n) => registered.has(n)))

  // 不传谓词：行为与旧版完全一致（向后兼容）。
  const compat = { tools: host() }
  equal('过滤器: 不传谓词仍注入 4 个', injectAcpTools(compat), 4)

  // 谓词返回 undefined（服务未就绪）或抛错：放行，不误伤。
  const unknown = { tools: host() }
  equal('过滤器: 谓词返回 undefined 时放行', injectAcpTools(unknown, undefined, () => undefined), 4)
  const throwing = { tools: host() }
  equal('过滤器: 谓词抛错时放行', injectAcpTools(throwing, undefined, () => { throw new Error('boom') }), 4)
}

// D. ---------------------------------------------------------------- 端到端（真 HTTP）
// 只调库函数测不出「注入是否真的落在发往上游的 body 里」——所以这里起一个假上游，
// 让请求真的穿过 createProxy 的 chat() 分支，再把上游收到的 body 解回来断言。
{
  const seen = []
  const upstream = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      seen.push(raw)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        id: 'stub',
        object: 'chat.completion',
        model: 'stub-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const port = upstream.address().port

  const registry = new RuleRegistry()
  registry.register(genericRules)
  const proxy = createProxy({
    port: 0,
    registry,
    routes: [{
      id: 'tongji',
      default: true,
      upstream: 'http://127.0.0.1:' + port + '/v1',
      apiKey: 'sk-stub',
      rules: ['generic'],
      models: [{ id: 'stub-model', maxTokens: 4096 }],
    }],
  })
  await proxy.ready
  const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json' }
  const post = (body) => fetch(proxy.origin() + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) })

  // D1：宿主带了 tools → 上游收到的 body 里必须有四件套。
  seen.length = 0
  const r1 = await post({
    model: 'stub-model',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } } }],
  })
  equal('e2e: 带 tools 的请求返回 200', r1.status, 200)
  const sent1 = JSON.parse(seen[0])
  const names1 = sent1['tools'].map(nameOf)
  equal('e2e: 上游收到 5 个工具（1 原有 + 4 注入）', names1.length, 5)
  check('e2e: 四件套都在', ACP_TOOL_NAMES.every((n) => names1.includes(n)), JSON.stringify(names1))
  check('e2e: 原有 bash 仍在', names1.includes('bash'))
  check('e2e: 注入的 parameters 是合规外壳', sent1['tools'].filter((t) => ACP_TOOL_NAMES.includes(nameOf(t))).every((t) => isShell(t.function.parameters)))

  // D1b：proxy 层的 isAcpToolAvailable 关掉部分工具 → 上游只收到注册的那两个。
  const filteredRegistry = new RuleRegistry()
  filteredRegistry.register(genericRules)
  const filteredProxy = createProxy({
    port: 0,
    registry: filteredRegistry,
    isAcpToolAvailable: (n) => n === 'acp_status' || n === 'decompress',
    routes: [{
      id: 'tongji',
      default: true,
      upstream: 'http://127.0.0.1:' + port + '/v1',
      apiKey: 'sk-stub',
      rules: ['generic'],
      models: [{ id: 'stub-model', maxTokens: 4096 }],
    }],
  })
  await filteredProxy.ready
  seen.length = 0
  const rf = await fetch(filteredProxy.origin() + '/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'stub-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } } }],
    }),
  })
  equal('e2e: 过滤后请求仍 200', rf.status, 200)
  const sentF = JSON.parse(seen[0])
  equal('e2e: 宿主只注册两个时上游共收到 3 个工具', sentF['tools'].length, 3)
  check('e2e: 未注册的 search_context/acp_cache 没有出现', !sentF['tools'].some((t) => ['search_context', 'acp_cache'].includes(nameOf(t))), JSON.stringify(sentF['tools'].map(nameOf)))
  await filteredProxy.close()

  // D2：宿主没带 tools（标题生成这类小请求）→ 一个都不许加。
  seen.length = 0
  const r2 = await post({ model: 'stub-model', messages: [{ role: 'user', content: 'hi' }] })
  equal('e2e: 不带 tools 的请求返回 200', r2.status, 200)
  const sent2 = JSON.parse(seen[0])
  check('e2e: 不带 tools 时上游 body 里没有 tools 字段', sent2['tools'] === undefined, JSON.stringify(Object.keys(sent2)))

  // D3：injectTools:false 是真正的关闭开关（用户想自己管工具时用）。
  const offRegistry = new RuleRegistry()
  offRegistry.register(genericRules)
  const offProxy = createProxy({
    port: 0,
    registry: offRegistry,
    injectTools: false,
    routes: [{
      id: 'tongji',
      default: true,
      upstream: 'http://127.0.0.1:' + port + '/v1',
      apiKey: 'sk-stub',
      rules: ['generic'],
      models: [{ id: 'stub-model', maxTokens: 4096 }],
    }],
  })
  await offProxy.ready
  seen.length = 0
  const r3 = await fetch(offProxy.origin() + '/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'stub-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } } }],
    }),
  })
  equal('e2e: injectTools:false 时请求仍 200', r3.status, 200)
  const sent3 = JSON.parse(seen[0])
  equal('e2e: injectTools:false 时上游只收到宿主那一个工具', sent3['tools'].length, 1)
  check('e2e: injectTools:false 时没有任何 acp 工具', !sent3['tools'].some((t) => ACP_TOOL_NAMES.includes(nameOf(t))))

  await proxy.close()
  await offProxy.close()
  await new Promise((resolve) => upstream.close(resolve))
}

console.log('')
console.log(failures === 0 ? 'ALL PASS  ' + passes + ' checks' : failures + ' FAILED / ' + (passes + failures) + ' checks')
if (failures > 0) process.exitCode = 1
