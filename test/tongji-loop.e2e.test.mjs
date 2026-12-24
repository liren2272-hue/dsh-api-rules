/**
 * tongji 思考/正文死循环终止的端到端回归（真 HTTP 链路，假上游）。
 *
 * 这个测试存在的理由：`test/tongji.test.mjs` 只证明规则包的纯函数对——
 * 「thinkingLimitFrame 返回了一个帧」。但用户遇到的问题是**流不结束、客户端无限转圈**，
 * 要证明修好了，必须证明：接进 proxy 之后，上游一直吐重复思考时，
 * 客户端真的在有限时间内收到 finish_reason:'length'、拿到 [DONE]、连接被掐断。
 *
 * 覆盖：
 *   A. 上游无限刷重复思考 → 客户端收到 length 收尾帧 + _thinking_loop，且流在重复量达到阈值附近就结束
 *   B. 上游吐正常长思考（不重复）后正常收尾 → 不被误杀，finish_reason 仍是 stop
 *   C. 上游在正文阶段无限刷同一段 → contentLimitFrame 兜住，客户端拿到 length
 *
 * 运行：node test/tongji-loop.e2e.test.mjs
 */

import { createServer } from 'node:http'
import { createProxy, aggregateSse } from '../lib/proxy.mjs'
import { RuleRegistry } from '../lib/registry.mjs'
import { tongjiRules } from '../lib/rules/tongji.mjs'

let passes = 0
let failures = 0

function check(name, condition, detail) {
  if (condition) {
    passes += 1
    console.log('PASS  ' + name)
    return
  }
  failures += 1
  console.log('FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 确定性伪随机词流：不含长片段复述，模拟真实 Qwen4 的正常长思考。 */
function pseudoText(length) {
  const words = ['因为', '所以', '设', '代入', '得到', '于是', '检查', '边界', '若', '则', '成立', '矛盾', '递归', '复杂度', '空间', '转移']
  let state = 20261213
  let out = ''
  while (out.length < length) {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    out += words[state % words.length]
  }
  return out.slice(0, length)
}

/**
 * 假上游，三种模式：
 *   thinking-loop  ：只发重复思考帧，永远不发正文/finish_reason（模拟死循环）
 *   thinking-long  ：发一段不重复的长思考，再发正文与 stop（模拟正常长推理）
 *   content-loop   ：先发一点正文，然后无限刷同一段正文（工具闭合标记刷屏）
 */
async function startStub(mode) {
  const state = { framesSent: 0, closedByClient: false }
  const server = createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', async () => {
      if ((request.url ?? '').endsWith('/models')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'Qwen4-35B-A3B' }] }))
        return
      }
      if (mode === 'json-empty-length') {
        // 上游忽略了 stream=true：HTTP 200 + application/json，整条消息只有思考，
        // finish_reason:'length' + 零用量。1.0.64 前这条路径裸调 finishReasonOf，守卫不生效。
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({
          id: 'x', object: 'chat.completion', model: 'Qwen4-35B-A3B',
          created: Math.floor(Date.now() / 1000),
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '', reasoning_content: pseudoText(1200) },
            finish_reason: 'length',
          }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }))
        return
      }

      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const frame = (delta, finish = null) =>
        'data: ' + JSON.stringify({
          id: 'x', object: 'chat.completion.chunk', model: 'Qwen4-35B-A3B',
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n'
      response.write(frame({ role: 'assistant', content: '' }))
      state.framesSent += 1

      // 客户端掐断连接（proxy 的 terminateStreamWithFrame 会 reader.cancel）时记一笔。
      response.on('close', () => { state.closedByClient = true })

      if (mode === 'thinking-long') {
        const text = pseudoText(4000)
        for (let i = 0; i < text.length; i += 20) {
          if (response.destroyed) return
          response.write(frame({ reasoning_content: text.slice(i, i + 20) }))
          state.framesSent += 1
          await sleep(1)
        }
        response.write(frame({ content: '答案在这里' }))
        response.write(frame({}, 'stop'))
        state.framesSent += 2
        response.end('data: [DONE]\n\n')
        return
      }

      if (mode === 'deepseek-repetitive') {
        // DeepSeek-V4.1-Flash 1214 的长思考尾部会出现类似短句复读，但随后仍能收敛。
        // Qwen 标定的死循环守卫不得套到 DeepSeek 上，否则会提前改写成 length。
        const loopGram = 'The user. The system. The read. '
        for (let i = 0; i < 200; i++) {
          if (response.destroyed) return
          response.write(frame({ reasoning_content: loopGram }))
          state.framesSent += 1
          await sleep(1)
        }
        response.write(frame({ content: 'DeepSeek 正常答案' }))
        response.write(frame({}, 'stop'))
        state.framesSent += 2
        response.end('data: [DONE]\n\n')
        return
      }

      if (mode === 'content-loop') {
        response.write(frame({ content: pseudoText(300) }))
        state.framesSent += 1
        // 无限刷工具闭合标记：真实退化场景（spark 系列实测刷到 19 万字符）
        for (let i = 0; i < 4000; i++) {
          if (response.destroyed) return
          response.write(frame({ content: '</invoke>' }))
          state.framesSent += 1
          await sleep(1)
        }
        response.end('data: [DONE]\n\n')
        return
      }

      if (mode === 'empty-length') {
        // 真实故障形态（回放 11 条 Qwen4 样本）：只烧思考、零正文零工具，
        // 以 finish_reason:'length' + 零用量收尾；DSH 会据此自动续写新回合。
        const text = pseudoText(1200)
        for (let i = 0; i < text.length; i += 20) {
          if (response.destroyed) return
          response.write(frame({ reasoning_content: text.slice(i, i + 20) }))
          state.framesSent += 1
          await sleep(1)
        }
        response.write('data: ' + JSON.stringify({
          id: 'x', object: 'chat.completion.chunk', model: 'Qwen4-35B-A3B',
          choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }) + '\n\n')
        state.framesSent += 1
        response.end('data: [DONE]\n\n')
        return
      }

      if (mode === 'near-repeat-loop') {
        // 2026-12-15：真实 Qwen4 退化会把同一段话反复重写、每次标点略变，
        // 字面 24-gram 不重复 —— 归一化检测必须能在真 HTTP 链路上掐断。
        const gram = '让我们重新审视这个问题的关键在于边界的处理是否严谨'
        const seps = ['。', '，', ' ', '、']
        for (let i = 0; i < 4000; i++) {
          if (response.destroyed) return
          response.write(frame({ reasoning_content: gram.slice(0, 12) + seps[i % 4] + gram.slice(12) + String(i % 3) }))
          state.framesSent += 1
          await sleep(1)
        }
        response.end('data: [DONE]\n\n')
        return
      }

      // thinking-loop：同一段 24+ 字反复重写，永远不收敛
      const loopGram = '让我们重新审视这个问题的关键在于边界的处理是否严谨'
      for (let i = 0; i < 4000; i++) {
        if (response.destroyed) return
        response.write(frame({ reasoning_content: loopGram }))
        state.framesSent += 1
        await sleep(1)
      }
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    port: server.address().port,
    close: () => new Promise((r) => server.close(r)),
  }
}

async function startProxy(upstreamPort) {
  const registry = new RuleRegistry()
  registry.register(tongjiRules)
  const proxy = createProxy({
    port: 0,
    registry,
    routes: [{
      id: 'tongji',
      default: true,
      upstream: 'http://127.0.0.1:' + upstreamPort + '/v1',
      apiKey: 'sk-test',
      rules: ['tongji'],
      concurrency: 3,
      sessionHoldMs: 0,
      models: [{ id: 'Qwen4-35B-A3B', maxTokens: 8192 }, { id: 'DeepSeek-V4.1-Flash', maxTokens: 8192 }],
    }],
  })
  await proxy.ready
  return proxy
}

/** 打一发流式请求，把收到的帧解析出来（带超时：死循环没被掐断时测试不能自己挂住）。 */
async function streamChat(proxy, timeoutMs = 20_000, model = 'Qwen4-35B-A3B') {
  const startedAt = Date.now()
  const response = await fetch(proxy.origin() + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '请审查 lib/ 全部模块' }],
      stream: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  const frames = text.split('\n\n')
    .filter((f) => f.startsWith('data:'))
    .map((f) => f.slice(5).trim())
    .filter((f) => f !== '' && f !== '[DONE]')
    .map((f) => JSON.parse(f))
  return { frames, elapsed: Date.now() - startedAt, sawDone: text.includes('[DONE]') }
}

/** 打一发非流式请求，验证 collectJson 路径同样吃到 finishReason meta。 */
async function jsonChat(proxy, timeoutMs = 20_000, model = 'Qwen4-35B-A3B') {
  const response = await fetch(proxy.origin() + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '请审查 lib/ 全部模块' }],
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { status: response.status, body: await response.json() }
}

function summarize(frames) {
  let reasoning = ''
  let content = ''
  let finish = null
  let loopMeta = null
  for (const frame of frames) {
    if (frame._thinking_loop !== undefined) loopMeta = frame._thinking_loop
    if (frame._content_loop !== undefined) loopMeta = frame._content_loop
    for (const choice of frame.choices ?? []) {
      if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content
      if (typeof choice.delta?.content === 'string') content += choice.delta.content
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason
    }
  }
  return { reasoning, content, finish, loopMeta }
}

// ------------------------------------ A: 思考死循环被掐断（核心用例）
{
  const upstream = await startStub('thinking-loop')
  const proxy = await startProxy(upstream.port)
  const { frames, elapsed, sawDone } = await streamChat(proxy)
  const result = summarize(frames)

  check('A: 客户端拿到 length 收尾（不是无限转圈）', result.finish === 'length',
    'finish=' + JSON.stringify(result.finish))
  check('A: 收尾帧带 _thinking_loop 元数据', result.loopMeta !== null,
    JSON.stringify(result.loopMeta))
  check('A: 判定原因是 repetition', result.loopMeta?.reason === 'repetition',
    JSON.stringify(result.loopMeta))
  check('A: 流里带 [DONE]（客户端能正常收尾）', sawDone)
  check('A: 已渲染的思考保留给用户（不是空流）', result.reasoning.length > 500,
    'reasoningChars=' + result.reasoning.length)
  check('A: 没有伪造正文', result.content === '', 'content=' + JSON.stringify(result.content.slice(0, 60)))
  check('A: 在阈值附近就掐断，没有把上游 4000 帧全转发', upstream.state.framesSent < 200,
    'framesSent=' + upstream.state.framesSent)
  check('A: 端到端在 10 秒内结束', elapsed < 10_000, 'elapsed=' + elapsed + 'ms')

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ B: 正常长思考不被误杀（防回归）
{
  const upstream = await startStub('thinking-long')
  const proxy = await startProxy(upstream.port)
  const { frames } = await streamChat(proxy)
  const result = summarize(frames)

  check('B: 正常长思考照常收尾 stop', result.finish === 'stop',
    'finish=' + JSON.stringify(result.finish))
  check('B: 没有被死循环钩子误杀', result.loopMeta === null, JSON.stringify(result.loopMeta))
  check('B: 思考完整透出', result.reasoning.length >= 3900, 'reasoningChars=' + result.reasoning.length)
  check('B: 正文照常透出', result.content.includes('答案在这里'),
    'content=' + JSON.stringify(result.content.slice(0, 60)))

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ C: 正文死循环被掐断
{
  const upstream = await startStub('content-loop')
  const proxy = await startProxy(upstream.port)
  const { frames, elapsed } = await streamChat(proxy)
  const result = summarize(frames)

  check('C: 正文死循环被掐断（length 收尾）', result.finish === 'length',
    'finish=' + JSON.stringify(result.finish))
  check('C: 收尾帧带 _content_loop 元数据', result.loopMeta !== null, JSON.stringify(result.loopMeta))
  check('C: 判定原因是 repetition', result.loopMeta?.reason === 'repetition',
    JSON.stringify(result.loopMeta))
  check('C: 没有把 4000 帧重复正文全转发', upstream.state.framesSent < 500,
    'framesSent=' + upstream.state.framesSent)
  check('C: 端到端在 10 秒内结束', elapsed < 10_000, 'elapsed=' + elapsed + 'ms')

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ D: DeepSeek 不受 Qwen 守卫影响（1214 回归）
{
  const upstream = await startStub('deepseek-repetitive')
  const proxy = await startProxy(upstream.port)
  const { frames, elapsed } = await streamChat(proxy, 20_000, 'DeepSeek-V4.1-Flash')
  const result = summarize(frames)

  check('D: DeepSeek 重复尾句不被 Qwen 守卫掐断（stop 收尾）', result.finish === 'stop',
    'finish=' + JSON.stringify(result.finish))
  check('D: 没有 _thinking_loop 元数据', result.loopMeta === null, JSON.stringify(result.loopMeta))
  check('D: 正文照常透出', result.content.includes('DeepSeek 正常答案'),
    'content=' + JSON.stringify(result.content.slice(0, 80)))
  check('D: 上游帧全部转发（没有被提前 cancel）', upstream.state.framesSent >= 200,
    'framesSent=' + upstream.state.framesSent)
  check('D: 端到端在 10 秒内结束', elapsed < 10_000, 'elapsed=' + elapsed + 'ms')

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ E: 变标点近似循环被归一化守卫掐断
{
  const upstream = await startStub('near-repeat-loop')
  const proxy = await startProxy(upstream.port)
  const { frames, elapsed, sawDone } = await streamChat(proxy)
  const result = summarize(frames)

  check('E: 变标点近似循环仍拿到 length 收尾', result.finish === 'length',
    'finish=' + JSON.stringify(result.finish))
  check('E: 收尾帧带 _thinking_loop 元数据', result.loopMeta !== null, JSON.stringify(result.loopMeta))
  check('E: 判定原因是 repetition', result.loopMeta?.reason === 'repetition', JSON.stringify(result.loopMeta))
  check('E: 重复判定有命中元数据（字面/归一化任一）',
    (result.loopMeta?.normalizedHits ?? 0) > 0 || (result.loopMeta?.repeatHits ?? 0) > 0,
    JSON.stringify(result.loopMeta))
  check('E: 流里带 [DONE]', sawDone)
  check('E: 没有把 4000 帧近似循环全转发', upstream.state.framesSent < 250,
    'framesSent=' + upstream.state.framesSent)
  check('E: 端到端在 10 秒内结束', elapsed < 10_000, 'elapsed=' + elapsed + 'ms')

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ F: 空轮 length（真实故障形态，Qwen4-only）
{
  const upstream = await startStub('empty-length')
  const proxy = await startProxy(upstream.port)
  const { frames, sawDone } = await streamChat(proxy)
  const result = summarize(frames)

  check('F: Qwen4 空轮 length 改写为 stop（切断 DSH 续写链）', result.finish === 'stop',
    'finish=' + JSON.stringify(result.finish))
  check('F: 已渲染的思考保留', result.reasoning.length >= 1100,
    'reasoningChars=' + result.reasoning.length)
  check('F: 没有伪造正文', result.content === '', 'content=' + JSON.stringify(result.content))
  check('F: 流里带 [DONE]', sawDone)

  await proxy.close()
  await upstream.close()
}
{
  const upstream = await startStub('empty-length')
  const proxy = await startProxy(upstream.port)
  const { frames } = await streamChat(proxy, 20_000, 'DeepSeek-V4.1-Flash')
  const result = summarize(frames)

  check('F: DeepSeek 的空轮 length 不被改写（模型门控）', result.finish === 'length',
    'finish=' + JSON.stringify(result.finish))

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ G: 上游忽略 stream=true 直返 JSON（裸调 finishReasonOf 回归）
{
  const upstream = await startStub('json-empty-length')
  const proxy = await startProxy(upstream.port)
  const { frames, sawDone } = await streamChat(proxy)
  const result = summarize(frames)

  check('G: 非 SSE JSON 路径 Qwen4 空轮 length 改写为 stop', result.finish === 'stop',
    'finish=' + JSON.stringify(result.finish))
  // 非 SSE 分支吐的是完整 message（不是 delta），summarize 只累加 delta，这里单独读 message。
  const messageReasoning = frames.flatMap((f) => f.choices ?? [])
    .map((c) => (c.message?.reasoning_content ?? '')).join('')
  check('G: 思考保留、正文仍为空', messageReasoning.length >= 1100 && result.content === '',
    'reasoningChars=' + messageReasoning.length + ' content=' + JSON.stringify(result.content))
  check('G: 流里带 [DONE]', sawDone)

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ H: 非流式 collectJson 路径
{
  const upstream = await startStub('json-empty-length')
  const proxy = await startProxy(upstream.port)
  const { status, body } = await jsonChat(proxy)
  const choice = body?.choices?.[0] ?? {}

  check('H: collectJson Qwen4 空轮 length 改写为 stop', status === 200 && choice.finish_reason === 'stop',
    'status=' + status + ' finish=' + JSON.stringify(choice.finish_reason))
  check('H: 非流式思考保留', (choice.message?.reasoning_content ?? '').length >= 1100,
    'reasoningChars=' + (choice.message?.reasoning_content ?? '').length)

  await proxy.close()
  await upstream.close()
}

// ------------------------------------ I: aggregateSse 纯函数路径
{
  const sseText = [
    'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: pseudoText(1200) }, finish_reason: null }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }) + '\n\n',
    'data: [DONE]\n\n',
  ].join('')

  const qwen = aggregateSse(sseText, [tongjiRules], 'Qwen4-35B-A3B')
  check('I: aggregateSse Qwen4 空轮 length→stop', qwen.choices[0].finish_reason === 'stop',
    'finish=' + JSON.stringify(qwen.choices[0].finish_reason))

  const ds = aggregateSse(sseText, [tongjiRules], 'DeepSeek-V4.1-Flash')
  check('I: aggregateSse DeepSeek 空轮 length 不被改写（模型门控）', ds.choices[0].finish_reason === 'length',
    'finish=' + JSON.stringify(ds.choices[0].finish_reason))

  const withContent = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '答案在这里' }, finish_reason: null }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\n',
  ].join('')
  const normal = aggregateSse(withContent, [tongjiRules], 'Qwen4-35B-A3B')
  check('I: aggregateSse 有正文的 length 不被误改', normal.choices[0].finish_reason === 'length',
    'finish=' + JSON.stringify(normal.choices[0].finish_reason))
}

console.log('\n' + '='.repeat(50))
console.log('通过 ' + passes + ' 项，失败 ' + failures + ' 项')
if (failures > 0) {
  console.log('结果：FAILED')
  process.exitCode = 1
} else {
  console.log('结果：PASSED')
}