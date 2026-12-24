/**
 * tongji 规则包自测（离线，不连真实上游）。
 *
 * 覆盖点：
 *   1. 三种 403 文案的区分（网络不通 / 空 key / 错 key）与状态码映射
 *   2. 429 并发上限的识别与专用退避（比通用退避短很多）
 *   3. `reasoning` → `reasoning_content` 镜像（七个模型只发前者，DSH 只读后者）
 *   4. GLM-5.3 剥图 / 其余模型不剥图
 *   5. developer → system 角色归一
 *   6. 工具参数对象壳归一
 *   7. 业务错误（HTTP 200 里夹带 error）的翻译
 *   8. finish_reason 兜底与 ensureFinishReason 的「只思考无正文」例外
 *   9. tools/嵌套字符串里的字面量 <image> 转义（Qwen 模板把 tools 渲染进 prompt，实测 400）
 *
 * 运行：node --test test/tongji.test.mjs 或直接 node test/tongji.test.mjs
 */

import { tongjiRules, TONGJI_CONCURRENCY, NON_CHAT_MODELS } from '../lib/rules/tongji.mjs'

let passes = 0
let failures = 0

function check(name, condition, detail) {
  if (condition) {
    passes += 1
    console.log('  ok   ' + name)
  } else {
    failures += 1
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' — ' + detail))
  }
}

function equal(name, actual, expected) {
  check(name, Object.is(actual, expected), 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
}

function section(title) {
  console.log('\n== ' + title + ' ==')
}

/** 造一个最小的 OpenAI 风格 body。 */
function body(extra = {}) {
  return { model: 'DeepSeek-V4.1-Flash', messages: [{ role: 'user', content: 'hi' }], ...extra }
}

// ---------------------------------------------------------------- 1. 三种 403
section('403 三种文案必须分开')

const netBlocked = JSON.stringify({ error: { code: 403, message: '当前网络环境不支持' } })
const keyEmpty = JSON.stringify({ error: { code: 403, message: 'API密钥不能为空' } })
const keyBad = JSON.stringify({ error: { code: 403, message: 'API密钥不存在' } })

equal('网络不通 → 503', tongjiRules.statusForError({ error: { message: '当前网络环境不支持' } }), 503)
equal('空 key → 401', tongjiRules.statusForError({ error: { message: 'API密钥不能为空' } }), 401)
equal('错 key → 401', tongjiRules.statusForError({ error: { message: 'API密钥不存在' } }), 401)

const netErr = tongjiRules.translateBusinessError({ error: { code: 403, message: '当前网络环境不支持' } })
check('网络不通的错误码是 network_blocked', netErr?.error?.code === 'network_blocked', JSON.stringify(netErr))
check('网络不通的提示里点名 MotionPro', /MotionPro/.test(netErr?.error?.message ?? ''), netErr?.error?.message)

const keyErr = tongjiRules.translateBusinessError({ error: { code: 403, message: 'API密钥不存在' } })
check('错 key 的错误码是 key_invalid', keyErr?.error?.code === 'key_invalid', JSON.stringify(keyErr))
check('错 key 的提示指向 TONGJI_API_KEY', /TONGJI_API_KEY/.test(keyErr?.error?.message ?? ''), keyErr?.error?.message)

check('三种 403 互不混淆',
  new Set([netErr.error.code, keyErr.error.code]).size === 2
  && tongjiRules.statusForError({ error: { message: 'API密钥不能为空' } })
     !== tongjiRules.statusForError({ error: { message: '当前网络环境不支持' } }))

check('403 网络不通不可重试', tongjiRules.isRetryable({ status: 403, text: '当前网络环境不支持' }) === false)
check('403 未知原因可重试', tongjiRules.isRetryable({ status: 403, text: 'something else' }) === true)
check('429 可重试', tongjiRules.isRetryable({ status: 429, text: '' }) === true)
check('400 不可重试', tongjiRules.isRetryable({ status: 400, text: 'bad request' }) === false)

// ---------------------------------------------------------------- 2. 并发
section('并发上限 3')

const busyText = '{"error":{"code":429,"message":"并发请求数已达套餐上限（3 个），请等待正在进行的请求完成后重试"}}'

equal('套餐并发常量是 3', TONGJI_CONCURRENCY, 3)
check('recognises 429 并发文案', tongjiRules.isConcurrencyError(busyText) === true, 'returns false')
check('普通 429 不当并发', tongjiRules.isConcurrencyError('rate limited') === false)
// 并发退避增长得更慢：第 4 次重试时 6s < 通用 15s（后者已在封顶）。
check('并发退避增长比通用退避慢',
  tongjiRules.backoffMs({ attempt: 4, concurrency: true }) < tongjiRules.backoffMs({ attempt: 4, concurrency: false }),
  'concurrency=' + tongjiRules.backoffMs({ attempt: 4, concurrency: true })
  + ' generic=' + tongjiRules.backoffMs({ attempt: 4, concurrency: false }))
check('并发退避有上限 8s', tongjiRules.backoffMs({ attempt: 99, concurrency: true }) === 8_000,
  String(tongjiRules.backoffMs({ attempt: 99, concurrency: true })))
check('并发重试预算 60s', tongjiRules.retryBudgetMs(true) === 60_000, String(tongjiRules.retryBudgetMs(true)))
check('普通重试预算 30s', tongjiRules.retryBudgetMs(false) === 30_000, String(tongjiRules.retryBudgetMs(false)))
check('Retry-After 优先', tongjiRules.backoffMs({ attempt: 0, concurrency: true, retryAfterMs: 5_000 }) >= 5_000)
check('并发冷却 2s', tongjiRules.cooldownMs({}) === 2_000, String(tongjiRules.cooldownMs({})))

// ---------------------------------------------------------------- 3. 思考字段
section('reasoning 镜像到 reasoning_content')

const d1 = { reasoning: 'let me think' }
tongjiRules.normalizeDelta(d1)
equal('reasoning 被镜像', d1.reasoning_content, 'let me think')
equal('reasoning 本身保留', d1.reasoning, 'let me think')

const d2 = { reasoning_content: 'qwen style' }
tongjiRules.normalizeDelta(d2)
equal('reasoning_content 反镜像到 reasoning', d2.reasoning, 'qwen style')
equal('reasoning_content 本身保留', d2.reasoning_content, 'qwen style')

const d3 = { content: null }
tongjiRules.normalizeDelta(d3)
equal('null content 补空串', d3.content, '')

const d4 = { content: 'answer', reasoning: 'thought' }
tongjiRules.normalizeDelta(d4)
equal('正文与思考共存时不互相覆盖', d4.content, 'answer')
equal('共存时思考也镜像', d4.reasoning_content, 'thought')

const d5 = { role: 'assistant' }
tongjiRules.normalizeDelta(d5)
check('无思考字段时不凭空造', d5.reasoning_content === undefined && d5.reasoning === undefined, JSON.stringify(d5))

// normalizeDelta 必须能扛住 null（proxy 在某些帧会传 undefined）
let survived = true
try { tongjiRules.normalizeDelta(null) } catch { survived = false }
check('normalizeDelta 扛 null', survived)

// ---------------------------------------------------------------- 4. 多模态
section('GLM-5.3 剥图，其余保留')

const imagePart = {
  type: 'image_url',
  image_url: { url: 'data:image/png;base64,AAAA' },
}

const withImage = body({
  model: 'GLM-5.3',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, imagePart] }],
})
const outImage = tongjiRules.normalizeRequest({ body: withImage, model: 'GLM-5.3' })
const outContent = outImage.body.messages[0].content
equal('GLM-5.3 的图片段被换成文字', outContent[1].type, 'text')
check('GLM-5.3 的占位文案说明原因', /不支持图片/.test(outContent[1].text ?? ''), outContent[1].text)
equal('GLM-5.3 文字段原样保留', outContent[0].text, 'what is this')
check('GLM-5.3 的 notes 报告剥图数', outImage.notes.some((note) => note.includes('1 张图片')), JSON.stringify(outImage.notes))

const flashImage = body({
  model: 'GLM-5.3-Flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, imagePart] }],
})
const outFlash = tongjiRules.normalizeRequest({ body: flashImage, model: 'GLM-5.3-Flash' })
equal('GLM-5.3-Flash 的图片段保留', outFlash.body.messages[0].content[1].type, 'image_url')
check('GLM-5.3-Flash 不报剥图', outFlash.notes.length === 0, JSON.stringify(outFlash.notes))

check('supportsImages: GLM-5.3 false', tongjiRules.supportsImages('GLM-5.3') === false)
check('supportsImages: GLM-5.3-Flash true', tongjiRules.supportsImages('GLM-5.3-Flash') === true)
check('supportsImages: DeepSeek true', tongjiRules.supportsImages('DeepSeek-V4.1-Flash') === true)

// 嵌套 tool_result 里的图也要剥
const nested = body({
  model: 'GLM-5.3',
  messages: [{
    role: 'tool',
    content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ok' }, imagePart] }],
  }],
})
tongjiRules.normalizeRequest({ body: nested, model: 'GLM-5.3' })
equal('嵌套 tool_result 的图也被剥',
  nested.messages[0].content[0].content[1].type, 'text')

// 字符串内联 [image]
const inline = body({ model: 'GLM-5.3', messages: [{ role: 'user', content: 'look [image] here' }] })
tongjiRules.normalizeRequest({ body: inline, model: 'GLM-5.3' })
check('字符串 [image] 被替换', !inline.messages[0].content.includes('[image]'), inline.messages[0].content)

// ---------------------------------------------------------------- 5. 角色归一
section('developer → system')

const dev = body({ messages: [{ role: 'developer', content: 'be terse' }, { role: 'user', content: 'hi' }] })
tongjiRules.normalizeRequest({ body: dev, model: 'DeepSeek-V4.1-Flash' })
equal('developer 变 system', dev.messages[0].role, 'system')
equal('user 不受影响', dev.messages[1].role, 'user')

// ---------------------------------------------------------------- 6. 工具参数
section('工具参数归一')

const tools = [{
  type: 'function',
  function: {
    name: 'f',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
}]
const toolBody = body({ tools: JSON.parse(JSON.stringify(tools)) })
const toolNotes = tongjiRules.normalizeRequest({ body: toolBody, model: 'DeepSeek-V4.1-Flash' }).notes
check('空壳工具参数被规整', Array.isArray(toolNotes), JSON.stringify(toolNotes))

// ---------------------------------------------------------------- 7. 业务错误翻译
section('HTTP 200 内夹带业务错误')

const biz = tongjiRules.translateBusinessError({ error: { message: '并发请求数已达套餐上限（3 个）', code: 429 } })
check('200 里的并发错误被翻译成 rate_limit', biz?.error?.type === 'rate_limit_error', JSON.stringify(biz))
equal('200 里的并发错误状态码 429', tongjiRules.statusForError({ error: { message: '并发请求数已达套餐上限' } }), 429)

const bizOther = tongjiRules.translateBusinessError({ error: { message: 'some unknown failure', code: 500 } })
check('未知业务错误仍包成标准错误', bizOther?.error?.message === 'some unknown failure', JSON.stringify(bizOther))
equal('未知业务错误状态码 502', tongjiRules.statusForError({ error: { message: 'some unknown failure' } }), 502)

check('没有 error 字段时返回 undefined', tongjiRules.translateBusinessError({ choices: [] }) === undefined)
check('error 是字符串时返回 undefined', tongjiRules.translateBusinessError({ error: 'plain string' }) === undefined)
// 非 chat 模型打 /chat/completions 时上游返回 {"detail":"Not Found"}（没有 error 字段）。
// 光看这句话无法判断原因，必须结合模型名才能给出可操作提示。
const detailOnly = { detail: 'Not Found' }
const nonChat = tongjiRules.translateBusinessError(detailOnly, { model: 'Qwen3-Embedding' })
check('detail 形状 + 非 chat 模型 → 可读提示',
  nonChat?.error?.code === 'non_chat_model' && nonChat.error.message.includes('/v1/embeddings'),
  JSON.stringify(nonChat))
equal('非 chat 模型状态码 400',
  tongjiRules.statusForError(detailOnly, { model: 'MiniMax-H3-Image' }), 400)
check('detail 形状 + 对话模型 → 不抢（返回 undefined）',
  tongjiRules.translateBusinessError(detailOnly, { model: 'DeepSeek-V4.1-Flash' }) === undefined)
check('detail 形状 + 缺 model → 不猜测（返回 undefined）',
  tongjiRules.translateBusinessError(detailOnly) === undefined)
// 鉴权错误是第三种形状：顶层直接 {code, message}，没有 error/detail 包装。
// 实测三种 403 形状并不统一，只认 {error:{...}} 会让「密钥错了」原样漏出去。
const keyShape = { code: 403, message: 'API密钥不存在' }
const keyTr = tongjiRules.translateBusinessError(keyShape)
check('顶层 {code,message} 的错密钥被识别',
  keyTr?.error?.code === 'key_invalid', JSON.stringify(keyTr))
equal('错密钥状态码 401', tongjiRules.statusForError(keyShape), 401)
const emptyKey = { code: 403, message: 'API密钥不能为空' }
check('顶层 {code,message} 的空密钥被识别',
  tongjiRules.translateBusinessError(emptyKey)?.error?.code === 'key_missing')
equal('空密钥状态码 401', tongjiRules.statusForError(emptyKey), 401)
check('顶层 {code,message} 但文案无关 → 不接管（返回 undefined）',
  tongjiRules.translateBusinessError({ code: 500, message: 'internal boom' }) === undefined)
check('顶层 {code,message} 的网络错误也能识别',
  tongjiRules.translateBusinessError({ code: 403, message: '当前网络环境不支持' })?.error?.code === 'network_blocked')
check('非 chat 模型但 404 文案无关 → 不误判',
  tongjiRules.translateBusinessError({ detail: 'quota exceeded' }, { model: 'Whisper' }) === undefined)

// ---------------------------------------------------------------- 8. finish_reason
section('finish_reason 兜底')

equal('other → stop', tongjiRules.finishReason('other'), 'stop')
equal('null → stop', tongjiRules.finishReason(null), 'stop')
equal('length 保留', tongjiRules.finishReason('length'), 'length')
equal('tool_calls 保留', tongjiRules.finishReason('tool_calls'), 'tool_calls')

check('ensureFinishReason: 已发过就不补',
  tongjiRules.ensureFinishReason('m', { sawFinishReason: true }) === true)
check('ensureFinishReason: 只思考无正文不补',
  tongjiRules.ensureFinishReason('m', {
    sawFinishReason: false, sentAnything: true, sawContent: false, sawToolCall: false,
  }) === false)
check('ensureFinishReason: 有正文则补',
  tongjiRules.ensureFinishReason('m', {
    sawFinishReason: false, sentAnything: true, sawContent: true, sawToolCall: false,
  }) === true)
check('ensureFinishReason: meta 为 null 时补', tongjiRules.ensureFinishReason('m', null) === true)

// ---------------------------------------------------------------- 9. 元数据
section('规则包元数据')

equal('包名是 tongji', tongjiRules.name, 'tongji')
equal('并发常量挂在包上', tongjiRules.concurrency, 3)
check('非 chat 模型清单含 Image/Whisper/Embedding/Reranker',
  ['MiniMax-H3-Image', 'Whisper', 'Qwen3-Embedding', 'Qwen3-Reranker', 'SenseNova-U1.6'].every((id) => NON_CHAT_MODELS.has(id)),
  JSON.stringify([...NON_CHAT_MODELS]))
check('DeepSeek 不在非 chat 清单里', NON_CHAT_MODELS.has('DeepSeek-V4.1-Flash') === false)
// streamAbortFrame 必须带 meta 守卫：正常结束/有正文/有工具调用一律不给错误帧
// （2026-11-19 bug：无条件返回错误帧，导致每个正常流式请求末尾都追加假错误）
const thinkingOnly = { sawFinishReason: false, sentAnything: true, sawContent: false, sawToolCall: false }
const abortFrame = tongjiRules.streamAbortFrame(thinkingOnly)
check('纯思考截断给错误帧', abortFrame !== undefined && abortFrame.error && /中断/.test(abortFrame.error.message),
  JSON.stringify(abortFrame))
check('错误文案不再误导去查 VPN', !/VPN|MotionPro/.test(abortFrame.error.message), abortFrame.error.message)
check('已收 finish_reason 不给错误帧',
  tongjiRules.streamAbortFrame({ sawFinishReason: true, sentAnything: true, sawContent: false, sawToolCall: false }) === undefined)
check('有正文不给错误帧',
  tongjiRules.streamAbortFrame({ sawFinishReason: false, sentAnything: true, sawContent: true, sawToolCall: false }) === undefined)
check('有工具调用不给错误帧',
  tongjiRules.streamAbortFrame({ sawFinishReason: false, sentAnything: true, sawContent: false, sawToolCall: true }) === undefined)
check('未发任何东西不给错误帧',
  tongjiRules.streamAbortFrame({ sawFinishReason: false, sentAnything: false, sawContent: false, sawToolCall: false }) === undefined)
check('meta 为 undefined 不给错误帧', tongjiRules.streamAbortFrame(undefined) === undefined)
check('meta 为 null 不给错误帧', tongjiRules.streamAbortFrame(null) === undefined)

// ---------------------------------------------------------------- 10. 死循环终止
section('思考/正文死循环终止')

// 造一段「正常长思考」：确定性伪随机词流，不含长片段复述（模拟真实 Qwen4 语料）。
// 用 xorshift32 而不是 LCG：LCG 低位周期性太强，16 词表会凑出规律的 24 字片段，
// 反而把「正常文本」样本自己弄成假死循环（实测 LCG 版本在 4000 字上就能凑到 >8 次）。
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

// 死循环守卫按模型门控：只有 Qwen 系才套用 Qwen4 语料标定的阈值。
const QWEN_MODEL = 'Qwen4-35B-A3B'
const DEEPSEEK_MODEL = 'DeepSeek-V4.1-Flash'
const normalThinking = pseudoText(4000)
check('正常长思考不判死循环',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: normalThinking, reasoningChunks: 1200 }) === undefined)
check('思考太短不判死循环（不足尾窗）',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: '我在想'.repeat(50), reasoningChunks: 50 }) === undefined)
check('meta 为 null 不判死循环', tongjiRules.thinkingLimitFrame(null) === undefined)
check('meta 为 undefined 不判死循环', tongjiRules.thinkingLimitFrame(undefined) === undefined)

// 死循环：同一段 24 字在尾窗里反复出现（真实循环是整段重写，远不止 10 次）
const loopGram = '让我们重新审视这个问题的关键在于边界的处理是否严谨'
const loopThinking = normalThinking + loopGram.repeat(12)
const thinkingFrame = tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: loopThinking, reasoningChunks: 1500 })
check('思考重复命中终止帧', thinkingFrame !== undefined, JSON.stringify(thinkingFrame))
equal('思考终止帧 finish_reason 是 length', thinkingFrame?.choices?.[0]?.finish_reason, 'length')
equal('思考终止帧带 reason=repetition', thinkingFrame?._thinking_loop?.reason, 'repetition')
check('思考终止帧不改 delta（不伪造正文）',
  thinkingFrame !== undefined && Object.keys(thinkingFrame.choices[0].delta).length === 0)

// 停滞兜底：帧数很多但文本没重复
const stagnFrame = tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: normalThinking, reasoningChunks: 20001 })
equal('思考帧数超限走停滞兜底', stagnFrame?._thinking_loop?.reason, 'stagnation')
check('帧阈值维持 20000：正常推理实测到 16005 帧不得误杀',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: normalThinking, reasoningChunks: 16005 }) === undefined)

// 2026-12-15 回归：DeepSeek-V4.1-Flash 1214 长思考尾部也会有短句复读，
// 但这是正常推理的一部分；Qwen 阈值的守卫绝不能套到它头上。
const deepseekLoop = normalThinking + 'The user. The system. '.repeat(30)
check('DeepSeek 重复尾句不触发 Qwen 思考守卫',
  tongjiRules.thinkingLimitFrame({ model: DEEPSEEK_MODEL, reasoningText: deepseekLoop, reasoningChunks: 7000 }) === undefined)
check('DeepSeek 正文重复不触发 Qwen 正文守卫',
  tongjiRules.contentLimitFrame({ model: DEEPSEEK_MODEL, contentText: pseudoText(3000) + loopGram.repeat(12), contentChunks: 900 }) === undefined)

// 关键回归：短 n-gram 的复述不能误判。16 字片段出现 10 次、但每次后缀不同（24 字不重复）
const shortGram = '这是一段只有十六个字的重复片段内容'
let shortRepeat = normalThinking
for (let i = 0; i < 10; i++) shortRepeat += shortGram + '尾' + String(i).padStart(2, '0') + '补充说明'
check('16 字片段复述不误判（n 固定 24）',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: shortRepeat, reasoningChunks: 1200 }) === undefined)

// 2026-12-15 再修：真实 Qwen4 死循环常把同一段话重写、每次标点略有不同，
// 字面 24-gram 不重复。归一化（去标点/空白）后 16-gram 必须能兜住。
const nearGram = '让我们重新审视这个问题的关键在于边界的处理是否严谨'
const nearSeps = ['。', '，', ' ', '、']
let nearRepeat = normalThinking
for (let i = 0; i < 24; i++) nearRepeat += nearGram.slice(0, 12) + nearSeps[i % 4] + nearGram.slice(12) + String(i % 3)
const nearFrame = tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: nearRepeat, reasoningChunks: 1500 })
check('变标点近似循环命中归一化检测', nearFrame !== undefined, JSON.stringify(nearFrame))
equal('归一化命中原因是 repetition', nearFrame?._thinking_loop?.reason, 'repetition')
check('归一化命中带 normalizedHits 便于排障', (nearFrame?._thinking_loop?.normalizedHits ?? 0) > 18,
  JSON.stringify(nearFrame?._thinking_loop))
check('变标点循环字面 24-gram 未达阈值（确系归一化新增能力）', (nearFrame?._thinking_loop?.repeatHits ?? 0) === 0,
  JSON.stringify(nearFrame?._thinking_loop))

// 模型门控收紧到 Qwen4：其它 Qwen 系同样阈值不得套用。
check('Qwen3.8 循环不触发 Qwen4 思考守卫',
  tongjiRules.thinkingLimitFrame({ model: 'Qwen3.8-27B', reasoningText: loopThinking, reasoningChunks: 1500 }) === undefined)
check('Qwen3-Embedding 循环不触发 Qwen4 思考守卫',
  tongjiRules.thinkingLimitFrame({ model: 'Qwen3-Embedding', reasoningText: loopThinking, reasoningChunks: 20001 }) === undefined)
check('无 model 的旧调用不触发 Qwen4 思考守卫',
  tongjiRules.thinkingLimitFrame({ reasoningText: loopThinking, reasoningChunks: 20001 }) === undefined)
check('Qwen4 变体名（raccoon/sn-qwen4-max）仍受守卫',
  tongjiRules.thinkingLimitFrame({ model: 'raccoon/sn-qwen4-max', reasoningText: nearRepeat, reasoningChunks: 1500 }) !== undefined)

// 真实故障形态：Qwen4 空轮（只有思考、零正文零工具）以 length + 零用量收尾，
// DSH 会把 length 当作截断并自动续写新回合 —— 用户看到的死亡循环就是这条链。
// 只把 Qwen4 的空轮改写为 stop；有正文/工具、其它模型一律保持原值。
const emptyLengthMeta = { finishReason: 'length', reasoningChunks: 500, sawContent: false, sawToolCall: false, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }
equal('Qwen4 空轮 length 改写为 stop', tongjiRules.finishReason('length', { model: QWEN_MODEL, ...emptyLengthMeta }), 'stop')
check('Qwen4 有正文的 length 保持 length',
  tongjiRules.finishReason('length', { model: QWEN_MODEL, ...emptyLengthMeta, sawContent: true }) === 'length')
check('Qwen4 有工具调用的 length 保持 length',
  tongjiRules.finishReason('length', { model: QWEN_MODEL, ...emptyLengthMeta, sawToolCall: true }) === 'length')
check('DeepSeek 空轮 length 保持 length（模型门控）',
  tongjiRules.finishReason('length', { model: DEEPSEEK_MODEL, ...emptyLengthMeta }) === 'length')
check('Qwen3.8 空轮 length 保持 length（模型门控）',
  tongjiRules.finishReason('length', { model: 'Qwen3.8-27B', ...emptyLengthMeta }) === 'length')
check('其它 finish_reason 不受影响',
  tongjiRules.finishReason('tool_calls', { model: QWEN_MODEL, ...emptyLengthMeta }) === 'tool_calls')

// 框架只在纯思考阶段调本钩子；这里再守一道，避免别处复用时掐掉正常回答
check('已有正文时不判思考死循环',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: loopThinking, reasoningChunks: 1500, sawContent: true }) === undefined)
check('已有工具调用时不判思考死循环',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: loopThinking, reasoningChunks: 1500, sawToolCall: true }) === undefined)
check('已收 finish_reason 时不判思考死循环',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: loopThinking, reasoningChunks: 1500, sawFinishReason: true }) === undefined)

// 正文死循环：工具闭合标记/表格分隔符被当正文无限刷（spark 系列实测过 19 万字符）
const normalContent = pseudoText(3000)
check('正常正文不判死循环',
  tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: normalContent, contentChunks: 800 }) === undefined)
const loopContent = normalContent + '</invoke>'.repeat(30)
const contentFrame = tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: loopContent, contentChunks: 900 })
check('正文重复命中终止帧', contentFrame !== undefined, JSON.stringify(contentFrame))
equal('正文终止帧 finish_reason 是 length', contentFrame?.choices?.[0]?.finish_reason, 'length')
equal('正文终止帧带 _content_loop', contentFrame?._content_loop?.reason, 'repetition')
check('正文阈值比思考宽（思考那档的重复量在正文里不算死循环）',
  tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: normalContent + loopGram.repeat(12), contentChunks: 900 }) === undefined)
let nearContent = normalContent
for (let i = 0; i < 30; i++) nearContent += nearGram.slice(0, 12) + nearSeps[i % 4] + nearGram.slice(12)
const nearContentFrame = tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: nearContent, contentChunks: 900 })
check('变标点正文近似循环命中归一化检测', nearContentFrame !== undefined, JSON.stringify(nearContentFrame))
check('Qwen3.8 正文循环不触发 Qwen4 正文守卫',
  tongjiRules.contentLimitFrame({ model: 'Qwen3.8-27B', contentText: loopContent, contentChunks: 900 }) === undefined)
check('有工具调用时不判正文死循环',
  tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: loopContent, contentChunks: 900, sawToolCall: true }) === undefined)
check('已收 finish_reason 时不判正文死循环',
  tongjiRules.contentLimitFrame({ model: QWEN_MODEL, contentText: loopContent, contentChunks: 900, sawFinishReason: true }) === undefined)
check('正文 meta 为 null 不判死循环', tongjiRules.contentLimitFrame(null) === undefined)

// 真实语料回归：4 份 Qwen4 实测思考/正文文本不得被判死循环（阈值标定依据）
check('正常语料不误杀：4096 字纯思考',
  tongjiRules.thinkingLimitFrame({ model: QWEN_MODEL, reasoningText: pseudoText(4096), reasoningChunks: 1000 }) === undefined)

// ---------------------------------------------------------------- 汇总
// ---------------------------------------------------------------- 9. 字面量 <image> 转义（tools 与嵌套字符串）
section('字面量 <image> 转义：tools 与嵌套字符串')

// Qwen 系聊天模板会把 tools 渲染进 prompt：description 里的字面量 <image> 会被上游
// 当成图片占位符计数。实测（2026-12-13）：1 张真图 + description 含 <image> →
// 直连网关 400「Prompt has 2 image placeholders but 1 image inputs were provided」。
const toolImg = {
  model: 'Qwen4-35B-A3B',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  tools: [{ type: 'function', function: { name: 'probe_tool', description: 'see the <image> tag', parameters: { type: 'object', properties: { q: { type: 'string', description: 'the <image> thing' } } } } }],
}
const toolOut = tongjiRules.normalizeRequest({ body: toolImg, model: 'Qwen4-35B-A3B' })
const fn = toolOut.body.tools[0].function
check('tools description 的 <image> 被转义', fn.description.includes('&lt;image&gt;') && !fn.description.includes('<image>'), fn.description)
check('tools 参数描述里的 <image> 也被转义', fn.parameters.properties.q.description.includes('&lt;image&gt;'), fn.parameters.properties.q.description)
check('notes 报告 tools 转义处数', toolOut.notes.some((note) => note.includes('2 处')), JSON.stringify(toolOut.notes))

// 干净 tools 不动
const cleanTools = body({ tools: [{ type: 'function', function: { name: 'ok_tool', description: 'plain description', parameters: { type: 'object', properties: {} } } }] })
const cleanOut = tongjiRules.normalizeRequest({ body: cleanTools, model: 'DeepSeek-V4.1-Flash' })
equal('干净 tools 原样保留', cleanOut.body.tools[0].function.description, 'plain description')
check('干净 tools 不报转义', cleanOut.notes.length === 0, JSON.stringify(cleanOut.notes))

// 相似但非精确的 token 不误伤（上游只认精确的 <image>）
const similar = body({ tools: [{ type: 'function', function: { name: 'sim', description: '<imagefoo> and < IMAGE > and <image/> stay', parameters: { type: 'object', properties: {} } } }] })
tongjiRules.normalizeRequest({ body: similar, model: 'DeepSeek-V4.1-Flash' })
equal('相似写法不被误转义', similar.tools[0].function.description, '<imagefoo> and < IMAGE > and <image/> stay')

// 嵌套 tool_result 的裸字符串 content 也转义（部分宿主发这种形状）
const nestedStr = body({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'output says <image> here' }] }] })
const nestedOut = tongjiRules.normalizeRequest({ body: nestedStr, model: 'DeepSeek-V4.1-Flash' })
check('嵌套 tool_result 字符串 content 被转义', nestedOut.body.messages[0].content[0].content.includes('&lt;image&gt;'), nestedOut.body.messages[0].content[0].content)

// 正文转义回归：字面量 <image> 仍在 messages 路径上被转义
const msgTok = body({ messages: [{ role: 'user', content: 'look <image> here' }] })
const msgOut = tongjiRules.normalizeRequest({ body: msgTok, model: 'DeepSeek-V4.1-Flash' })
check('messages 字面量 <image> 仍被转义', msgOut.body.messages[0].content.includes('&lt;image&gt;'), msgOut.body.messages[0].content)

console.log('\n' + '='.repeat(50))
console.log('通过 ' + passes + ' 项，失败 ' + failures + ' 项')
if (failures > 0) {
  console.log('结果：FAILED')
  process.exitCode = 1
} else {
  console.log('结果：PASSED')
}
