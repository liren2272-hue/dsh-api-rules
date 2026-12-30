/**
 * tongji（同济大学 agi.tongji.edu.cn）规则包。
 *
 * ## 这个包要解决的两条硬规则（用户明确要求）
 *
 * ### 规则一：必须在同济内网才能运行
 *
 * 这一条**不是客户端自检，而是上游按源地址判定的**。实测（2026-11-19，同一把有效 key）：
 *
 * | 强制解析到 | 结果 |
 * | --- | --- |
 * | `10.67.0.251`（校内 DNS 解析出的内网地址） | `HTTP 200` 正常返回 |
 * | `202.120.188.251`（公网 DoH 解析出的地址） | `HTTP 403 {"error":{"code":403,"message":"当前网络环境不支持"}}` |
 *
 * 所以本地做任何「假装在内网」的伪装都没意义——上游看的是 TCP 源地址。本包能做的是：
 * **把这条 403 认出来，翻译成用户看得懂的、可操作的错误**，而不是把它混进通用的
 * 502/上游错误里让人猜。具体做法见 `translateBusinessError` + `statusForError`：
 * 403 且文案命中「当前网络环境不支持」时，返回 503 + 明确提示「请先连接 MotionPro VPN」。
 *
 * 注意区分三种 403 文案（实测都可复现）：
 *   - `当前网络环境不支持`        → 网络不通（外网）→ **503，提示连 VPN**
 *   - `API密钥不能为空`           → 没带 key        → **401，提示配 key**
 *   - `API密钥不存在`             → key 无效        → **401，提示换 key**
 * 三者混成一个「403 无权限」会让排障彻底失去方向，所以必须分开。
 *
 * ### 规则二：并发数有限
 *
 * 实测套餐上限是 **3 个并发请求**，超出的直接 `HTTP 429`：
 * `{"error":{"code":429,"message":"并发请求数已达套餐上限（3 个），请等待正在进行的请求完成后重试"}}`
 *
 * 与码道（codearts）不同，同济这里是**真的按在飞请求数**判定的：短请求（0.4s）打 30
 * 并发只挂 9 个，长请求（47s）打 12 并发挂 3 个——说明槽位在响应结束时释放，不是固定
 * TTL 占位。所以本包**不使用** SessionGate 的 60s TTL 语义（那会把 3 个槽位锁死一分钟），
 * 而是：
 *   1. 在路由配置里设 `concurrency: 3`（由 proxy 的闸门做真正的排队）；
 *   2. 把 `sessionHoldMs` 设成很短（本包建议 2000ms），因为槽位实际是随请求释放的；
 *   3. 万一仍然撞 429（比如别的设备/进程也在用同一个账号），用 `isConcurrencyError`
 *      认出来，走「并发专用退避」而不是通用指数退避。
 *
 * ## 思考内容字段：两套上游混用
 *
 * 实测同一个网关下的模型分两组：
 *   - 用 `reasoning`：DeepSeek-V4.1-Flash、GLM-5.3、GLM-5.3-Flash、MiniMax-M3.1-Flash、
 *     Kimi-K3.1-Pro、MiMo-V2.6-Pro、MiMo-V2.6-Flash
 *   - 用 `reasoning_content`：Qwen3.8-Flash-Next、Qwen3.8-27B
 *
 * 而 DSH 侧只认 `reasoning_content`（proxy.mjs 的 aggregateSse 只读这个键）。所以
 * `normalizeDelta` 必须把 `reasoning` 镜像到 `reasoning_content`，否则前七个模型的思考
 * 过程在 DSH 界面上会**整段消失**（不是报错，是静默丢内容——最难受的那种 bug）。
 *
 * ## 多模态：按模型区分，不能一刀切
 *
 * 实测只有 `GLM-5.3` 不是多模态（`"GLM-5.3-NVFP4 is not a multimodal model"`，HTTP 400），
 * 其余模型都接受 `image_url`。plantext（`GLM-5.3-Flash`）反而是支持图片的。
 * 所以 `supportsImages` 按模型 id 判，默认 `true`、黑名单 `false`。
 *
 * 误判方向很重要：把不支持图的模型判成支持 → 上游 400 且重试无用；把支持图的判成不支持
 * → 只是少看一张图。所以黑名单里的必须先剥图。
 *
 * ## 思考死循环：为什么要在规则层掐断
 *
 * `Qwen4-35B-A3B` 在长推理里会退化成「同一段话反复重写」：思考帧不停，正文永远不来，
 * 客户端无限转圈，用户只能手动取消。这不是请求错、也不是网络问题，重试也未必好——
 * 唯一的止损点是**在流式过程中认出来并主动结束这一轮**。
 *
 * 框架（lib/proxy.mjs）已经把钩子留好了：未收尾时每帧调用 `thinkingLimitFrame`
 * （思考阶段）与 `contentLimitFrame`（正文阶段），返回非 undefined 的帧即写出去、补
 * [DONE]、`reader.cancel()` 掐断上游。缺的只是规则包里的判定，本包补上：
 *
 *   - `thinkingLimitFrame`：尾窗 1000 字内 24 字片段重复 >8 次 → 死循环；
 *     思考帧 >20000 仍无正文/工具调用 → 停滞兜底。
 *   - `contentLimitFrame`：尾窗 1200 字内 24 字片段重复 >16 次 → 死循环
 *     （正文阈值刻意更宽：枚举、表格、代码的合法重复远多于思考）。
 *
 * 阈值不是拍脑袋：用 4 份真实 Qwen4 思考语料（最长 14736 字）做滑窗统计，正常语料
 * 24 字片段最多重复 3 次（数学推理反复验算同一式子），阈值 8 有 2.6 倍余量；把 n 缩短
 * 到 16 则数学语料立刻到 10 次——**短 n-gram 会把合法复述误判成死循环**，故 n 固定 24。
 *
 * 收尾帧用 `finish_reason:'length'`（OpenAI 标准枚举）而不是自造错误：语义准确
 * （这一轮被截断），客户端正常收尾并保留已渲染的思考，不会像 `stream_aborted` 那样
 * 让人误以为是网络/VPN 问题。附带 `_thinking_loop` / `_content_loop` 元数据便于排障。
 *
 * @module dsh-api-rules/rules/tongji
 */

import { appendFileSync, existsSync } from 'node:fs'
import { diagPath as diagSwitchPath } from '../diag-switch.mjs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { normalizeToolParameters } from './flat-parameters.mjs'
import { repairToolCallArgumentsInBody } from './tool-call-arguments.mjs'
import { TongjiVpn, findOpenconnect, probeTunnel, readConfig } from '../tongji-vpn.mjs'

/** 套餐并发上限（实测 429 文案里的数字）。 */
export const TONGJI_CONCURRENCY = 3

/**
 * 上游 403「当前网络环境不支持」的判定。
 *
 * 文案是中文，且可能被网关包一层引号/转义，所以用包含匹配而不是全等。
 */
const NETWORK_BLOCKED_RE = /当前网络环境不支持|网络环境不支持/

/** 上游 429「并发请求数已达套餐上限」的判定。 */
const CONCURRENCY_RE = /并发请求数已达|并发.*上限/

/** 密钥问题（空 / 不存在），用来跟「网络不通」区分开。 */
const KEY_MISSING_RE = /API密钥不能为空|密钥不能为空/
const KEY_INVALID_RE = /API密钥不存在|密钥不存在|无效的?\s*API\s*密钥/i

/**
 * 同济网关下发的 Qwen4 严格工具调用解析器报错。
 * 上游 vLLM 的 Qwen4Parser 比 Qwen3 更严：禁止 <tool_call> 块外出现裸 <function= 文本，
 * 模型偶尔在 <parameter> 标签外多吐字就被判 "text outside a parameter"。
 * 这是模型输出的随机抖动、非请求本身有误——重试通常就能自愈，故归入可重试类。
 */
const MALFORMED_QWEN4_RE = /Malformed Qwen4 tool call|text outside a parameter/i

// —— 思考/正文死循环检测阈值（2026-12-13 用真实 Qwen4 语料标定）——
//
// 标定方法：抓 4 份真实 Qwen4-35B-A3B 思考语料（数学硬推理 13842 字、穷举 14736 字、
// 自证矛盾 5745 字、reasoning_effort=high 2234 字），在每 200 字滑窗上统计「尾窗内
// 24 字片段最大重复次数」：正常语料最高 3 次（数学语料反复验算同一式子），其余 1~2 次。
// 阈值取 8 有 2.6 倍余量。
//
// 反例警戒：把 n 从 24 缩到 16，数学语料立刻到 10 次（正常推理会复述短句），
// 所以 n 不能缩短——短 n-gram 会把「合法复述」误判成死循环。
const LOOP_TAIL_WINDOW = 1000
const LOOP_REPEAT_N = 24
const LOOP_REPEAT_THRESHOLD = 8
// 停滞兜底：思考帧数超过此值仍无正文/工具调用/finish_reason → 判死循环。
// 6000 帧是旧标定（当时最长 3963 帧），但 2026-12-15 实测真实 Qwen4 长思考已出现
// 6001 帧/25659 字仍无正文（50 秒），会话里也有 5999 帧/44662 字的正常推理被误杀；
// 帧数不是区分器：真实故障样本只有 6000 帧，而正常长思考实测到 16005 帧，
// 区间重叠。阈值取 20000 只为兜住极端停滞；真正的空轮靠下面的 finishReason
// 钩子处理，不能再下调帧阈值——那只会误杀正常推理。
const LOOP_STAGNATION_CHUNKS = 20000
// 正文的阈值刻意比思考宽：正文里合法的重复（表格、代码、枚举清单）远多于思考，
// 误杀正文的代价也更大（用户拿到半截答案）。宁漏不误杀。
const CONTENT_TAIL_WINDOW = 1200
const CONTENT_REPEAT_THRESHOLD = 16

/**
 * 尾窗 n-gram 重复检测：在 text 尾部 window 字内统计 n 字片段出现次数，
 * 任一片段超过 threshold 次即返回该次数（>0 表示命中），否则返回 0。
 *
 * 只看尾部是性能考虑（框架每帧都会问一次）：死循环的特征是「此刻正在重复」，
 * 历史里偶发的复述不需要管，也管不了（Qwen4 数学语料里合法的验算复述就在历史里）。
 */
function tailRepeatCount(text, window, n, threshold) {
  if (typeof text !== 'string' || text.length < window) return 0
  const tail = text.slice(-window)
  const seen = new Map()
  for (let i = 0; i + n <= tail.length; i++) {
    const gram = tail.slice(i, i + n)
    const count = (seen.get(gram) ?? 0) + 1
    if (count > threshold) return count
    seen.set(gram, count)
  }
  return 0
}

/**
 * 死循环守卫只适用于同济的 Qwen4（Qwen4-35B-A3B / sn-qwen4-max 等）。
 *
 * 这套阈值是用 4 份真实 Qwen4-35B-A3B 思考语料标定的，只对 Qwen4 的退化模式
 * 有实证。用户明确要求「只有这个模型有问题，rule 只针对这个模型」：
 *   - Qwen3.8 / Qwen3-Embedding 等其它 Qwen 系模型不适用；
 *   - DeepSeek-V4.1-Flash 1214 长思考尾部的 "The user. The system..." 短句复读
 *     是正常推理的一部分，套用 Qwen4 阈值会把它改写成 finish_reason:length
 *     （2026-12-15 实测 repeatHits=9 误伤，直连上游同请求正常）。
 * 没有明确的模型名（旧调用/直接单测）时同样不启用，避免误伤。
 */
const LOOP_GUARD_MODEL_RE = /(?:^|[^A-Za-z0-9])qwen\s*[-_]?\s*4(?=$|[^A-Za-z0-9])/i

function isLoopGuardModel(model) {
  return typeof model === 'string' && LOOP_GUARD_MODEL_RE.test(model)
}

// 归一化尾窗重复检测（仅 Qwen4）：真实退化会把同一段话反复重写，但每次标点、
// 空格略有不同，字面 24-gram 不一定复现；去掉标点/空白后再数 16 字片段就能抓到。
// 阈值 18 高于 Qwen4 数学语料实测的 10 次，留 1.8 倍余量；正文阈值更宽（24）。
const NORMALIZED_TAIL_WINDOW = 1400
const NORMALIZED_REPEAT_N = 16
const NORMALIZED_REPEAT_THRESHOLD = 18
const CONTENT_NORMALIZED_WINDOW = 1600
const CONTENT_NORMALIZED_THRESHOLD = 24

function normalizedTailRepeatCount(text, window, n, threshold) {
  if (typeof text !== 'string') return 0
  // \p{P} 覆盖中英文标点，\p{S} 覆盖符号，\s 覆盖空白；只保留文字本身。
  const normalized = text.replace(/[\s\p{P}\p{S}]/gu, '')
  return tailRepeatCount(normalized, window, n, threshold)
}

/**
 * 非多模态模型黑名单。
 *
 * `GLM-5.3` 实测返回 `GLM-5.3-NVFP4 is not a multimodal model`（HTTP 400）。
 * 注意 `GLM-5.3-Flash` **不**在黑名单里——它实测接受图片。
 */
const TEXT_ONLY_MODELS = new Set(['GLM-5.3'])

/**
 * 只做文本/向量、不走 chat/completions 的模型。
 *
 * 这些模型在 `/v1/models` 里列出，但打 `/chat/completions` 会 404。规则包本身不需要
 * 拦截（调用方自己会选模型），这里只作为**文档性常量**导出，供宿主侧做模型清单过滤。
 */
export const NON_CHAT_MODELS = new Set([
  'MiniMax-H3-Image',
  'Whisper',
  'Qwen3-Embedding',
  'Qwen3-Reranker',
  // SenseNova-U1.6 是生图模型（2026-12 上游新加），只走 /v1/images/generations，
  // 打 /chat/completions 会 404 —— 不该出现在聊天模型选择器里。
  'SenseNova-U1.6',
])

/** 从请求体里抽掉所有图片段，换成文字占位。 */
const IMAGE_PLACEHOLDER = '[图片已省略：当前模型不支持图片输入]'

/**
 * 把 content 数组里的图片段改成文字段。
 * @returns {number} 剥掉的图片数量
 */
function stripImagesFromContent(content) {
  let removed = 0
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const part = content[index]
    if (part === null || typeof part !== 'object') continue
    if (part.type === 'image_url' || part.type === 'image' || part.image_url !== undefined) {
      content[index] = { type: 'text', text: IMAGE_PLACEHOLDER }
      removed += 1
      continue
    }
    // 嵌套 tool_result 里也可能带图。
    if (Array.isArray(part.content)) {
      removed += stripImagesFromContent(part.content)
    }
  }
  return removed
}

/**
 * 遍历 messages，剥掉图片。文本里内联的 `[image]` 标记也一并替换——某些客户端会把
 * 图片序列化成这个字符串，上游同样会 400。
 * @returns {number} 剥掉的总数
 */
function stripImagesFromMessages(messages) {
  let removed = 0
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const content = message.content
    if (Array.isArray(content)) {
      removed += stripImagesFromContent(content)
    } else if (typeof content === 'string' && content.includes('[image]')) {
      message.content = content.split('[image]').join(IMAGE_PLACEHOLDER)
      removed += 1
    }
  }
  return removed
}

/** 上游把图片部件渲染成这个字面量，并且只认精确的 `<image>`（大小写、带属性都不算）。 */
const IMAGE_TOKEN = '<image>'
const IMAGE_TOKEN_ESCAPED = '&lt;image&gt;'

/**
 * 转义正文里的字面量 `<image>`，返回转义处数。
 *
 * 为什么要做：vLLM 系上游会在渲染 prompt 时把每个图片部件写成 `<image>` 占位符，
 * 然后校验「占位符个数 == 图片个数」，不等就 400 —— 实测原文：
 *   Prompt has 5 image placeholders but 2 image inputs were provided
 * 正文里本来就有的字面量 `<image>`（历史消息、工具输出、模型自己写的标签）也会被数进去，
 * 于是 3 个字面量 + 2 张图 → 5 vs 2，请求直接失败。
 * 转义成 `&lt;image&gt;` 后上游不再计数，但模型读到的语义仍是同一个标签。
 */
function escapeImageTokensInContent(content) {
  if (typeof content === 'string') {
    const hits = content.split(IMAGE_TOKEN).length - 1
    if (hits === 0) return { value: content, hits: 0 }
    return { value: content.split(IMAGE_TOKEN).join(IMAGE_TOKEN_ESCAPED), hits }
  }
  if (!Array.isArray(content)) return { value: content, hits: 0 }
  let hits = 0
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (typeof part.text === 'string') {
      const inner = escapeImageTokensInContent(part.text)
      if (inner.hits > 0) {
        part.text = inner.value
        hits += inner.hits
      }
    }
    // tool_result 这类嵌套 content 也带正文。
    if (Array.isArray(part.content)) {
      const inner = escapeImageTokensInContent(part.content)
      if (inner.hits > 0) {
        part.content = inner.value
        hits += inner.hits
      }
    }
    // 嵌套 content 也可能是裸字符串（部分宿主把 tool_result 发成这种形状），同样递归。
    if (typeof part.content === 'string') {
      const inner = escapeImageTokensInContent(part.content)
      if (inner.hits > 0) {
        part.content = inner.value
        hits += inner.hits
      }
    }
  }
  return { value: content, hits }
}

/** 遍历 messages 转义字面量 `<image>`。 */
function escapeLiteralImageTokens(messages) {
  let hits = 0
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const inner = escapeImageTokensInContent(message.content)
    if (inner.hits > 0) {
      message.content = inner.value
      hits += inner.hits
    }
  }
  return hits
}

/**
 * 递归转义 tools 里的字面量 `<image>`（任意字符串字段）。
 *
 * 为什么要做：Qwen 系聊天模板会把 tools 数组整体渲染进 prompt（name、description、
 * 参数描述都会进正文），工具描述里的字面量 `<image>` 会被上游当成图片占位符计数，
 * 与真实图片一起造成「N+1 个占位符 vs N 张图」→ 400。
 * 实测（2026-12-13，直连探针）：description 含 `<image>` + 1 张真图，
 * 直连网关与本地代理都回 400 "Prompt has 2 image placeholders but 1 image inputs were provided"。
 * messages 的转义只覆盖正文；本函数覆盖 body.tools。
 */
function escapeImageTokensInTools(tools) {
  let hits = 0
  const walk = (node) => {
    if (typeof node === 'string') {
      const inner = escapeImageTokensInContent(node)
      if (inner.hits > 0) {
        hits += inner.hits
        return inner.value
      }
      return node
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const next = walk(node[i])
        if (next !== node[i]) node[i] = next
      }
      return node
    }
    if (node !== null && typeof node === 'object') {
      for (const key of Object.keys(node)) {
        const next = walk(node[key])
        if (next !== node[key]) node[key] = next
      }
      return node
    }
    return node
  }
  walk(tools)
  return hits
}

/**
 * 逐条检查请求体里 assistant 消息的 tool_calls[].function.arguments，把畸形现场写进
 * `API_RULES_ARGS_DIAG` 指向的文件（JSONL，一行一条）。未设环境变量时由调用方跳过，
 * 因此这里假定路径非空。
 *
 * ## 为什么要留证而不是直接修
 *
 * 上游 400 `Assistant tool call function.arguments must be valid JSON.` 只告诉我们「有畸形」，
 * 不告诉是哪一条、什么形状。会话文件里的 arguments 全是合法的，说明畸形在 DSH → wire 的
 * 序列化阶段才出现。留证后能区分三类根因：
 *   - `empty`     空串 / 空白串     → 上游必拒，修复器守卫原先直接放行
 *   - `nullish`   非字符串（null / 对象 / 数组）→ 同上
 *   - `unclosed`  有 { 无 }，或反之 → 分片残留 / 序列化截断
 *   - `broken`    完整对象但 JSON.parse 失败 → 裸值、单引号、未转义反斜杠等
 *   - `other`     解析成功但不是对象（数组 / 数字 / 字符串字面量）
 *
 * 只写摘要（前 400 字符 + 长度），不落全量参数，避免把大段脚本写进诊断文件。
 *
 * @param {object} body 请求体
 * @param {string} model 模型名
 * @param {string} path 诊断输出文件路径
 */
function diagnoseToolCallArguments(body, model, path) {
  if (body === null || typeof body !== 'object') return
  const messages = body['messages']
  if (!Array.isArray(messages)) return
  const findings = []
  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi]
    if (message === null || typeof message !== 'object') continue
    if (message['role'] !== 'assistant') continue
    const calls = message['tool_calls']
    if (!Array.isArray(calls)) continue
    for (let ci = 0; ci < calls.length; ci++) {
      const call = calls[ci]
      if (call === null || typeof call !== 'object') continue
      const fn = call['function']
      if (fn === null || typeof fn !== 'object') continue
      const raw = fn['arguments']
      const verdict = classifyArguments(raw)
      // 只记录会被上游拒绝的形状。'other'（数组/标量）是合法 JSON，上游不会因
      // JSON 合法性 400，记进来只会淹没真信号。
      if (verdict === 'ok' || verdict === 'other') continue
      findings.push({
        msgIndex: mi,
        callIndex: ci,
        tool: typeof fn['name'] === 'string' ? fn['name'] : null,
        callId: call['id'] ?? null,
        verdict,
        type: raw === null ? 'null' : typeof raw,
        length: typeof raw === 'string' ? raw.length : null,
        preview: typeof raw === 'string' ? raw.slice(0, 400) : null,
      })
    }
  }
  if (findings.length === 0) return
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      model,
      total: findings.length,
      findings,
    })
    appendFileSync(path, line + '\n', 'utf8')
  } catch { /* 诊断失败不影响请求 */ }
}

/**
 * 给一条 tool_calls[].function.arguments 判型。返回 'ok' 表示上游可以接受。
 *
 * 与 repairToolCallArguments 的守卫口径一致：合法 JSON 才算 ok，其余都算畸形。
 * 这里**不改值**，只判型，所以可以比修复器更宽松地报出问题（修复器对分片中间态
 * 故意放行，诊断则要把中间态标出来）。
 */
function classifyArguments(raw) {
  if (typeof raw !== 'string') return 'nullish'
  const t = raw.trim()
  if (t === '') return 'empty'
  // 先试直接解析：数组 / 标量字面量是「合法但不是对象」，与「残缺」不同类。
  let parsed
  let parseOk = false
  try {
    parsed = JSON.parse(t)
    parseOk = true
  } catch { /* 落到形状判断 */ }
  if (parseOk) {
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return 'ok'
    return 'other'
  }
  if (!t.startsWith('{') || !t.endsWith('}')) return 'unclosed'
  return 'broken'
}

/** 把一段上游错误文本解析成结构化的错误（能解析 JSON 就取 message，不能就原样）。 */
function parseErrorText(text) {
  if (typeof text !== 'string') return { message: '' }
  const trimmed = text.trim()
  if (trimmed === '') return { message: '' }
  try {
    const parsed = JSON.parse(trimmed)
    const error = parsed?.error
    if (error !== null && typeof error === 'object') {
      return { message: String(error.message ?? ''), code: error.code, type: error.type }
    }
    if (typeof error === 'string') return { message: error }
    return { message: String(parsed?.message ?? trimmed) }
  } catch {
    return { message: trimmed }
  }
}

/** 上游对非 chat 模型打 /chat/completions 时的原文：`{"detail":"Not Found"}`。 */
const NOT_FOUND_RE = /Not Found|404/

/**
 * 判定一段错误文本属于哪一类。
 *
 * `model` 是可选的：非 chat 模型（图像/语音/向量/重排）的 404 只有结合模型名才能
 * 说清楚——上游只回一句 `{"detail":"Not Found"}`，脱离模型名这句话毫无信息量。
 */
function classifyError(text, model) {
  const { message, code } = parseErrorText(text)
  const haystack = message === '' ? String(text ?? '') : message
  if (NETWORK_BLOCKED_RE.test(haystack)) return { kind: 'network_blocked', message: haystack, code }
  if (CONCURRENCY_RE.test(haystack)) return { kind: 'concurrency', message: haystack, code }
  if (KEY_MISSING_RE.test(haystack)) return { kind: 'key_missing', message: haystack, code }
  if (KEY_INVALID_RE.test(haystack)) return { kind: 'key_invalid', message: haystack, code }
  // 非 chat 模型必须排在最后：先让真正的 key/网络错误优先命中，避免把
  // 「非 chat 模型 + 网络不通」这类组合误判成模型问题。
  if (typeof model === 'string' && NON_CHAT_MODELS.has(model) && NOT_FOUND_RE.test(haystack)) {
    return { kind: 'non_chat_model', message: haystack, code }
  }
  if (MALFORMED_QWEN4_RE.test(haystack)) return { kind: 'malformed_qwen4_toolcall', message: haystack, code }
  return { kind: 'other', message: haystack, code }
}

/** 各类错误的用户可读提示。 */
const HINTS = {
  network_blocked:
    '同济 API 只接受校内网络的请求（上游按源地址判定）。请先连接 MotionPro VPN'
    + '（网关 vpn.tongji.cn），或在同济校园网内使用；连接后重试即可。',
  key_missing: '没有携带 API key。请在插件设置里为 tongji 路由填写 TONGJI_API_KEY。',
  key_invalid: 'API key 无效或已被回收。请在插件设置里更新 TONGJI_API_KEY。',
  concurrency:
    '同济网关的并发名额已满（套餐上限 ' + TONGJI_CONCURRENCY + ' 个）。'
    + '本插件已在本地按配额排队，若仍看到这条，通常是同一个账号还在别处（如浏览器）使用。',
  non_chat_model:
    '这个模型不提供 /chat/completions 对话接口。同济平台为不同类型分别开了接口：'
    + '向量 /v1/embeddings、重排 /v1/rerank、图像生成 /v1/images/generations（或 /svc/<路由>）、'
    + '语音 /v1/audio/speech｜transcriptions。请在模型选择器里改用对话模型'
    + '（如 DeepSeek-V4.1-Flash、GLM-5.3），或按上述接口直接调用。',
  malformed_qwen4_toolcall:
    '同济网关的 Qwen4 严格解析器拒绝了模型输出（工具参数标签外出现多余文本）。'
    + '这通常是模型输出的偶发抖动，插件已自动重试；若稳定复现，请简化工具参数、'
    + '减少同时调用的工具数，或改用 DeepSeek / GLM 等非 Qwen4 模型。',
}

/**
 * 把分类结果变成 OpenAI 风格的错误对象。
 * @param {string} kind
 * @param {string} detail
 */
/**
 * 把当前 VPN 状态翻译成「下一步该做什么」。
 *
 * 不这么做的话，用户在外网看到的永远是同一句「请先连接 MotionPro VPN」，
 * 而他可能已经填了密码、只是密码错了；也可能压根没填。这两种情况的下一步
 * 完全不同（改密码 vs 打开文件填密码），必须分开说。
 */
function vpnAdvice() {
  const result = vpnState.lastResult
  if (vpnState.state === 'up') return ''
  if (result === undefined) {
    // 还没尝试过（例如请求在探测前就撞了 403），给最通用的指引。
    return '插件可以自动拨号：在 tongji-vpn.env 里填好 password 后重试即可。'
  }
  if (result.ok === true) return ''
  const reason = String(result.reason ?? '')
  if (reason.includes('missing_password')) {
    return '自动拨号已就绪，但 tongji-vpn.env 里的 password 还空着——填上学工号对应的统一身份认证密码即可。'
  }
  if (reason.includes('missing_username')) {
    return '自动拨号已就绪，但 tongji-vpn.env 里的 username 还空着——填上学工号即可。'
  }
  if (reason.includes('openconnect_missing')) {
    return '自动拨号需要 openconnect，本机没找到——插件内置的 vendor/openconnect/openconnect.exe 缺失，重新拷贝/安装插件后重试。'
  }
  if (reason === 'bad_credential') {
    return '自动拨号失败：网关判定用户名或密码不对（_AN_msgID=215）——检查 tongji-vpn.env 里的 password。'
  }
  if (reason.startsWith('tunnel_not_ready')) {
    return '自动拨号已启动但内网地址一直连不通——看 %TEMP%\\tongji-vpn\\openconnect.log（也可能是在系统弹窗里点了「否」）。'
  }
  if (reason === 'openconnect_exited') {
    return 'openconnect 启动后立刻退出——看 %TEMP%\\tongji-vpn\\openconnect.log 里的原因。'
  }
  if (reason === 'exception') {
    return '自动拨号抛出异常：' + String(result.detail ?? '') + '。可先用 tongji-vpn-cli.mjs status 排查。'
  }
  return '自动拨号未成功：' + reason + '。'
}

function makeError(kind, detail) {
  let hint = HINTS[kind]
  if (kind === 'network_blocked') {
    const advice = vpnAdvice()
    if (advice !== '') hint = hint + ' ' + advice
  }
  return {
    error: {
      message: detail === '' ? hint : hint + '（上游原文：' + detail + '）',
      type: kind === 'concurrency' ? 'rate_limit_error' : 'upstream_error',
      code: kind,
    },
  }
}

/**
 * 进程级 VPN 状态。
 *
 * 放模块级而不是放 rules 对象里：rules 是纯对象，DSH 会把它当配置读；
 * 可变状态留在模块作用域更安全，也不会被 pack 的序列化/深拷贝弄丢。
 */
const vpnState = { state: 'down', attempting: false, lastResult: undefined }

/** 内网可达性探测缓存，避免每个请求都做一次 TCP 连接。 */
const TUNNEL_CACHE_MS = 30_000
const tunnelCache = { ok: false, at: 0 }

/**
 * 内网直连探测缓存：真在同济内网时，物理网卡上会有一条
 *   10.67.0.0/16 -> On-link -> <物理接口IP>
 * 的路由（DHCP 下发的 classless route 或静态路由）。
 * 这时根本不需要 openconnect VPN，请求直接走内网就行。
 * 外网/隧道在线时，这条路由的网关是 111.187.x.x（隧道自身 IP）或干脆没有。
 */
const INTRANET_ROUTE_CACHE_MS = 60_000
const intranetCache = { onLink: false, at: 0 }

/** 读系统路由表，判断 10.67.0.0/16 是否物理网卡直连（On-link）。 */
export function isIntranetOnLink() {
  const now = Date.now()
  if (now - intranetCache.at < INTRANET_ROUTE_CACHE_MS) return intranetCache.onLink
  let onLink = false
  try {
    const out = execFileSync('netsh', ['interface', 'ipv4', 'show', 'route'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    // 找 10.67.0.0/16 那一行，看接口网关是不是 On-link
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('10.67.0.0/16')) continue
      // netsh 输出按空格/斜杠分隔，字段顺序不固定；只认「该行同时含 On-link」
      if (/On-link/i.test(line)) {
        onLink = true
        break
      }
    }
  } catch {
    // netsh 不可用 / 权限不足 / 超时：按「不在内网」处理，走 VPN 拨号路径
    onLink = false
  }
  intranetCache.onLink = onLink
  intranetCache.at = now
  return onLink
}

/**
 * 隧道空闲超时：连续这么久没有任何同济请求，就主动断开。
 *
 * 懒加载语义：throttle 钩子已经「请求前按需拨号」，开机不会主动起 openconnect，
 * 所以这里只补「用完自动关」这一半，把常驻的 openconnect + 10.67.0.0/16 分流路由 +
 * hosts 托管块都撤掉，省资源也省 UAC 弹窗。
 */
const VPN_IDLE_DISCONNECT_MS = 5 * 60 * 1000
let vpnIdleTimer

/** 重置空闲倒计时；只在 vpnState.state === 'up' 时挂 timer。 */
function armVpnIdleTimer(configPath, config) {
  if (vpnIdleTimer !== undefined) clearTimeout(vpnIdleTimer)
  if (vpnState.state !== 'up') return
  vpnIdleTimer = setTimeout(async () => {
    vpnIdleTimer = undefined
    if (vpnState.state !== 'up') return
    const vpn = getVpn(configPath, config)
    try {
      await vpn.stop('idle timeout')
    } catch {
      // stop 失败也不打断请求路径；下次 ensureUp 会再探一次
    }
    vpnState.state = 'down'
    // 清探测缓存：否则 30 秒内的下一个同济请求会命中 tunnelCache.ok=true 走短路，
    // 结果撞到「当前网络环境不支持」，得再等缓存过期才能触发重拨。
    tunnelCache.ok = false
    tunnelCache.at = 0
    vpnState.lastResult = { ok: true, state: 'down', via: 'idle' }
  }, VPN_IDLE_DISCONNECT_MS)
  // Node timer 别挡进程退出
  if (typeof vpnIdleTimer.unref === 'function') vpnIdleTimer.unref()
}
let vpnInstance

/** 找 vpn 配置文件：环境变量优先，其次插件根目录下的 tongji-vpn.env。 */
function resolveVpnConfigPath() {
  const fromEnv = process.env.TONGJI_VPN_CONFIG?.trim()
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  // 插件根 = lib/rules/tongji.mjs 上两级。
  // 必须用 fileURLToPath 而不是 new URL().pathname：后者把空格等字符留成 %20，
  // 且 Windows 上会多出前导斜杠，路径拼出来存在但 existsSync 认不出。
  const pluginRoot = fileURLToPath(new URL('../../', import.meta.url))
  const candidates = [
    join(pluginRoot, 'tongji-vpn.env'),
    join(process.cwd(), 'tongji-vpn.env'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

/** 复用同一个 TongjiVpn 实例，避免每次请求都新建。 */
function getVpn(configPath, config) {
  if (vpnInstance !== undefined) return vpnInstance
  vpnInstance = new TongjiVpn({
    ...config,
    configPath,
    readyTimeoutMs: 90_000,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  })
  return vpnInstance
}

/**
 * 核验内存里 state==='up' 是否与真实隧道一致；不一致就复位，让调用方落入拨号流程。
 * 返回 true = 隧道确实存活（可直接放行）；false = 已复位（或本来就不是 up）。
 *
 * 2026-12-24 事故：openconnect 被网关以「Reconnect gave different Legacy IP」
 * 判 Cookie 失效后退出，但 vpnState.state 一直停在 up，throttle 短路不再拨号，
 * 空闲断开定时器也没能复位。这里以网络探测（与 ensureUp 同一判据）为准，
 * 不盲信内存标志；probe/stop 可注入，便于离线单测。
 */
export async function verifyUpOrReset({ probe = probeTunnel, stop, state = vpnState.state } = {}) {
  if (state !== 'up') return false
  const alive = await probe({ timeoutMs: 1500 })
  if (alive?.ok === true) return true
  const configPath = resolveVpnConfigPath()
  const doStop = stop ?? (async (reason) => {
    const vpn = getVpn(configPath, readConfig(configPath))
    await vpn.stop(reason)
  })
  try {
    await doStop('tunnel lost while state up')
  } catch { /* 停失败也不阻塞复位与重拨 */ }
  if (vpnIdleTimer !== undefined) {
    clearTimeout(vpnIdleTimer)
    vpnIdleTimer = undefined
  }
  vpnState.state = 'down'
  vpnState.lastResult = { ok: false, reason: 'tunnel_lost' }
  tunnelCache.ok = false
  tunnelCache.at = 0
  return false
}

/** 供 /healthz 与诊断接口读的 VPN 状态快照。 */
export function tongjiVpnStatus() {
  return {
    state: vpnState.state,
    attempting: vpnState.attempting,
    lastResult: vpnState.lastResult,
    configPath: resolveVpnConfigPath(),
  }
}

/**
 * 第三方插件借用：让 dsh-tongji-aigc 等邻居插件也能「请求前按需拨号 + 续命 idle timer」，
 * 但不另起一份 TongjiVpn 状态——直接复用本模块的 vpnInstance / vpnState / vpnIdleTimer /
 * tunnelCache，Node ESM 缓存按真实路径去重，两个插件拿到的是同一个 TongjiVpn 实例，
 * 天然不会并发拨号 / 不会抢同一个 openconnect 进程 / 不会互相覆盖 hosts。
 *
 * AIGC 端用法：在发请求前 `await ensureTunnelForThirdParty({ signal })`，
 * 通了就继续、没通也不阻塞请求（返回 ok:false + reason，让上层决定要不要报错）。
 *
 * 返回值：{ ok, via }  via ∈ 'intranet-direct' | 'tunnel-alive' | 'probe-ok' | 'dial'
 *          或 { ok:false, reason } —— reason ∈ 'aborted' | 'dial-in-progress'
 *                                    | 'config-missing' | 'dial-failed' | 'exception'
 */
export async function ensureTunnelForThirdParty({ signal } = {}) {
  if (signal?.aborted === true) return { ok: false, reason: 'aborted' }

  // 1. 内网直连：撤掉 VPN（如果有），直接让请求走物理网卡。
  //    与 throttle 里的分支保持一致，避免「一边在内网直连、一边把 VPN 续着」的诡异状态。
  if (isIntranetOnLink()) {
    if (vpnState.state === 'up') {
      const vpn = getVpn(resolveVpnConfigPath(), readConfig(resolveVpnConfigPath()))
      try { await vpn.stop('switched to intranet direct') } catch { /* 忽略 */ }
      vpnState.state = 'down'
      vpnState.lastResult = { ok: true, state: 'down', via: 'intranet-direct' }
      tunnelCache.ok = false
      tunnelCache.at = 0
    }
    return { ok: true, via: 'intranet-direct' }
  }

  // 2. VPN 标记为在线：先核验隧道是否真的还活着，再续命 idle timer。
  //    网关踢线后 openconnect 会自己退出，内存里的 up 会变成假状态；
  //    不核验就会一直短路，再也不自动重拨。
  if (vpnState.state === 'up') {
    if (await verifyUpOrReset()) {
      armVpnIdleTimer(resolveVpnConfigPath(), readConfig(resolveVpnConfigPath()))
      return { ok: true, via: 'tunnel-alive' }
    }
  }

  // 3. VPN 没在线但探测通了（在内网或运营商 NAT 段已能直连）：刷新探测缓存，放行。
  const now = Date.now()
  if (tunnelCache.ok === true && now - tunnelCache.at < TUNNEL_CACHE_MS) {
    return { ok: true, via: 'probe-ok' }
  }
  tunnelCache.ok = false
  const tunnel = await probeTunnel({ timeoutMs: 1500 })
  if (tunnel.ok) {
    tunnelCache.ok = true
    tunnelCache.at = Date.now()
    return { ok: true, via: 'probe-ok' }
  }

  // 4. 已经有拨号在进行：别再起一次 UAC，直接放行让请求去试（大概率撞上正在拨的隧道）。
  if (vpnState.attempting === true) return { ok: false, reason: 'dial-in-progress' }

  // 5. 配置不全：让上层报「缺配置」而不是「网络不通」。
  const configPath = resolveVpnConfigPath()
  const config = readConfig(configPath)
  const problems = []
  if (findOpenconnect() === undefined) problems.push('openconnect_missing')
  if (typeof config.username !== 'string' || config.username.length === 0) problems.push('missing_username')
  if (typeof config.password !== 'string' || config.password.length === 0) problems.push('missing_password')
  if (problems.length > 0) {
    vpnState.lastResult = { ok: false, reason: problems.join(','), configPath }
    return { ok: false, reason: 'config-missing', detail: problems.join(',') }
  }

  // 6. 真的要拨了：弹一次 UAC，起 openconnect。
  vpnState.attempting = true
  try {
    const vpn = getVpn(configPath, config)
    const result = await vpn.ensureUp()
    vpnState.state = result.ok ? 'up' : 'failed'
    vpnState.lastResult = result
    if (result.ok) armVpnIdleTimer(configPath, config)
    return result.ok ? { ok: true, via: 'dial' } : { ok: false, reason: 'dial-failed', detail: result.reason }
  } catch (error) {
    vpnState.state = 'failed'
    vpnState.lastResult = { ok: false, reason: 'exception', detail: String(error?.message ?? error) }
    return { ok: false, reason: 'exception', detail: String(error?.message ?? error) }
  } finally {
    vpnState.attempting = false
  }
}

export const tongjiRules = {
  name: 'tongji',

  /** 并发上限 3：由会话闸门按此值排队。 */
  concurrency: TONGJI_CONCURRENCY,

  /**
   * 请求归一。
   *
   * 除了剥图（仅对黑名单模型），还要做两件事：
   *   1. `developer` → `system`：OpenAI 较新的角色名，vLLM 系上游不一定认。
   *   2. 工具参数对象壳归一：复用 flat-parameters，跟其他包保持一致。
   *
   * `reasoning_effort` 原样透传：实测 `reasoning_effort:"high"` 与
   * `reasoning:{effort:"low"}` 两种形状都被接受，无需翻译。
   */
  normalizeRequest({ body = {}, model } = {}) {
    const notes = []

    // 剥图：只有明确不支持图片的模型才剥。
    const textOnly = TEXT_ONLY_MODELS.has(model)
    if (textOnly) {
      const messages = Array.isArray(body.messages) ? body.messages : []
      const removed = stripImagesFromMessages(messages)
      if (removed > 0) {
        notes.push('已剥离 ' + removed + ' 张图片（' + model + ' 不是多模态模型）')
      }
    }

    // 角色归一。
    const messages = Array.isArray(body.messages) ? body.messages : []
    for (const message of messages) {
      if (message?.role === 'developer') message.role = 'system'
    }

    normalizeToolParameters(body['tools'])

    // ---- 请求侧 tool_calls.arguments 诊断 + 兜底修复（2026-12-16 新增）----
    // 现场：a82bd3f4 turn13 step8 / turn14 step1（2026-12-16 10:35:17）上游 400
    //   Assistant tool call function.arguments must be valid JSON.
    // 特征是 inputTokens=0 / outputTokens=0 —— 上游没开始生成就拒了，属**请求体**问题。
    // 但会话文件里 96 条 tool-call 的 arguments 全部合法，说明畸形要么在 DSH 序列化阶段
    // 才出现，要么落在 repairToolCallArguments 的守卫盲区（空串 "" / null / 未闭合对象：
    // 既不以 { 开头也不以 } 结尾 → 守卫原样放行 → 畸形原样抵达上游）。
    // 这里先诊断留证（写 API_RULES_ARGS_DIAG，未设则该分支零开销），再交给共享修复器兜底。
    // 修复器本身在 proxy 层也会跑一次（proxy.mjs:497）；放在规则链内可让后续规则看到修好的值，
    // 且顺序上先于 wire 序列化，重复调用对合法 JSON 是幂等的（字节不变）。
    const diagPath = diagSwitchPath('API_RULES_ARGS_DIAG')
    if (diagPath !== '') diagnoseToolCallArguments(body, model, diagPath)
    const argsFixed = repairToolCallArgumentsInBody(body)
    if (argsFixed > 0) notes.push('修复畸形 tool_calls.arguments ' + argsFixed + ' 处')

    // 输出预算下限：宿主在 resume/溢出恢复路径上会用 raw-history 估算把
    // max_completion_tokens 压塌到病态值（实测 4096，另有 1 字节先例 #546），Qwen4 的
    // 思考会烧光这点配额 → finish=length 空 turn 循环（bili degenerate-turn，#2904）。
    // 窗口 1M、bili 折叠后 wire body 只占 18–25%，有余量；低于 8192 一律抬到 32768。
    // 相当于把 bili 的 #546 floor 搬到自己线路上（bili 的 floor 只救 starvation gate
    // 以下，4096 这种 mid-band 不触发）。
    for (const budgetKey of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
      const asked = body[budgetKey]
      if (typeof asked === 'number' && Number.isFinite(asked) && asked < 8192) {
        body[budgetKey] = 32768
        notes.push('输出预算 ' + budgetKey + ' ' + asked + ' -> 32768（floor：宿主 raw-history 估算压塌）')
      }
    }

    // 占位符计数归一：正文里的字面量 `<image>` 转义掉，否则上游会把文字标签当成图片占位符
    //（实测 3 个字面量 + 2 张图 → 400「5 placeholders but 2 image inputs」）。
    let escaped = 0
    if (messages.length > 0) escaped += escapeLiteralImageTokens(messages)
    // 工具定义同样会被聊天模板渲染进 prompt：实测 2026-12-13，description 含 `<image>` + 1 张真图
    // → 400「2 placeholders but 1 image inputs」（直连网关与经代理均复现），body.tools 必须一并转义。
    if (Array.isArray(body.tools)) escaped += escapeImageTokensInTools(body.tools)
    if (escaped > 0) notes.push('已转义 ' + escaped + ' 处字面量 <image>（避免上游占位符计数不匹配）')

    return { body, notes }
  },

  /**
   * 多模态能力：黑名单里的模型之外都支持。
   *
   * 注意 proxy 并不直接调用这个钩子（它是给宿主侧的模型清单与前端提示用的），
   * 但保持与 normalizeRequest 的剥图判定一致，避免两处判断打架。
   */
  supportsImages(model) {
    if (typeof model === 'string' && TEXT_ONLY_MODELS.has(model)) return false
    return true
  },

  /**
   * 判断是不是并发上限。
   *
   * proxy 只传 `text` 一个参数（见 proxy.mjs 的 `pack.isConcurrencyError(lastText)`），
   * 所以这里不能声明 `{ text }` 结构——必须收裸字符串。
   */
  isConcurrencyError(text) {
    return classifyError(text).kind === 'concurrency'
  },

  /** 哪些状态码值得重试。403 一律不重试（网络不通/密钥问题重试不会变好）。 */
  isRetryable({ status, text }) {
    // Qwen4 工具调用格式错误是模型输出的随机抖动，重试通常就能成功；
    // 上游即便回 400 也要判可重试，否则用户会撞上一个本可自愈的硬错误。
    if (MALFORMED_QWEN4_RE.test(String(text ?? ''))) return true
    if (status === 429) return true
    if (status === 408) return true
    if (status >= 500 && status <= 599) return true
    if (status === 403) {
      // 唯一的例外：如果 403 其实是「当前网络环境不支持」，重试也没用
      //（除非用户此刻正在连 VPN），所以仍然判不可重试，靠错误文案引导用户。
      const kind = classifyError(text).kind
      return kind === 'other'
    }
    return false
  },

  /**
   * 退避策略。
   *
   * 并发上限与网关抖动分开走：并发上限的槽位是**随请求结束释放**的，所以等 2~4 秒
   * 就够，不需要码道那种 25/40 秒的量级。
   */
  backoffMs({ attempt, concurrency, retryAfterMs }) {
    // 上游明确给了 Retry-After 就照它等（再加 100ms 余量，避免掐点重试又撞上）。
    // 这一条优先于所有估算：上游知道自己什么时候有空位，我们的猜测只是兜底。
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return retryAfterMs + 100
    }
    if (concurrency) {
      // 槽位随请求释放：短等即可，但要留出别的请求收尾的余量。
      return Math.min(2_000 + 1_000 * attempt, 8_000)
    }
    return Math.min(1_000 * 2 ** attempt, 15_000)
  },

  /** 总重试预算：并发类要给足（可能有 3 个名额都在别人手里），普通错误 30s 足够。 */
  retryBudgetMs(concurrency) {
    if (concurrency) return 60_000
    return 30_000
  },

  /**
   * 自动拨号：只在「确认是网络不通」时触发，且同一时刻只拨一次。
   *
   * 为什么放在 throttle 而不是别处：
   *   throttle 是 proxy 里唯一「请求发出前、且能 await 异步」的钩子。放在这里可以做到
   *   「先拨号再发请求」，用户无感；放 normalizeRequest（同步）做不了异步提权，
   *   放 backoffMs（同步）也不行。
   *
   * 触发条件写死为 network_blocked 的**预探测**，而不是等撞 403 再拨：
   *   - 先 TCP 探测内网地址（probeTunnel），能连上就直接返回，零额外开销；
   *   - 连不上才去读配置、起 openconnect（会弹一次 UAC）。
   *   这样在校园网内（本来就通）绝不会多弹一次 UAC。
   *
   * 失败一律不阻塞请求：拨号失败就把话说明白（缺密码/密码错/openconnect 没装），
   * 让请求继续走，由后续 403 翻译成 503 的可读提示——用户至少能看懂该改什么。
   */
  async throttle({ signal }) {
    if (signal?.aborted === true) return { waitMs: 0, aborted: true }

    // 分类判断：真在同济内网（物理网卡有 10.67.0.0/16 On-link 路由）时，
    // 走内网直连就行，不拨 VPN、不挂 idle timer。这样：
    //   - 内网用户：零开销、无 UAC、无 openconnect 常驻
    //   - 外网用户（含「在校内但走运营商 NAT 段」的诡异环境）：仍走 VPN 拨号 + idle 断开
    if (isIntranetOnLink()) {
      // 如果之前起过 VPN，顺手关掉（省资源 + 撤掉 hosts/路由残留）
      if (vpnState.state === 'up') {
        const vpn = getVpn(resolveVpnConfigPath(), readConfig(resolveVpnConfigPath()))
        try { await vpn.stop('switched to intranet direct') } catch { /* 忽略 */ }
        vpnState.state = 'down'
        vpnState.lastResult = { ok: true, state: 'down', via: 'intranet-direct' }
        tunnelCache.ok = false
        tunnelCache.at = 0
      }
      return { waitMs: 0 }
    }

    if (vpnState.state === 'up') {
      // 内存里的 up 不可信：先用 TCP 探测核实隧道是否真的还在，
      // 没了就复位状态并落入下面的拨号流程。
      if (await verifyUpOrReset()) {
        // 请求到来即续命
        armVpnIdleTimer(resolveVpnConfigPath(), readConfig(resolveVpnConfigPath()))
        return { waitMs: 0 }
      }
    }

    // 便宜的先做：TCP 探测。通了说明在内网，什么都不用做。
    //
    // 结果缓存 30s：这个探测在「已在校内」时是本函数唯一的开销，
    // 每次请求都重新连一遍没有意义（内网地址不会在 30s 内忽通忽断）。
    // 断开校园网后最多晚 30s 才发现，对拨号场景完全够用。
    const now = Date.now()
    if (tunnelCache.ok === true && now - tunnelCache.at < TUNNEL_CACHE_MS) {
      return { waitMs: 0 }
    }
    tunnelCache.ok = false
    const tunnel = await probeTunnel({ timeoutMs: 1500 })
    if (tunnel.ok) {
      tunnelCache.ok = true
      tunnelCache.at = Date.now()
      return { waitMs: 0 }
    }

    if (vpnState.attempting === true) {
      // 已有一次拨号在进行中，别重复弹 UAC
      return { waitMs: 0 }
    }

    const configPath = resolveVpnConfigPath()
    const config = readConfig(configPath)
    const problems = []
    if (findOpenconnect() === undefined) problems.push('openconnect_missing')
    if (typeof config.username !== 'string' || config.username.length === 0) {
      problems.push('missing_username')
    }
    if (typeof config.password !== 'string' || config.password.length === 0) {
      problems.push('missing_password')
    }
    if (problems.length > 0) {
      // 没配好就别硬拨，把缺什么记在状态里，供 /healthz 与前端展示
      vpnState.lastResult = { ok: false, reason: problems.join(','), configPath }
      return { waitMs: 0 }
    }

    vpnState.attempting = true
    try {
      const vpn = getVpn(configPath, config)
      const result = await vpn.ensureUp()
      vpnState.state = result.ok ? 'up' : 'failed'
      vpnState.lastResult = result
      if (result.ok) armVpnIdleTimer(configPath, config)
    } catch (error) {
      vpnState.state = 'failed'
      vpnState.lastResult = { ok: false, reason: 'exception', detail: String(error?.message ?? error) }
    } finally {
      vpnState.attempting = false
    }
    return { waitMs: 0 }
  },

  /** 撞并发上限后的全局冷却：让同时在飞的请求一起等，避免扎堆重撞。 */
  cooldownMs({ retryAfterMs } = {}) {
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return retryAfterMs + 100
    }
    return 2_000
  },

  maxAttempts() {
    return 5
  },

  /** 504/网络类错误值得多试；4xx（除 429）不重试，由 isRetryable 把关。 */
  isRetryableStatus(status) {
    return status === 429 || status === 408 || (status >= 500 && status <= 599)
  },

  /**
   * HTTP 200 里夹带的业务错误翻译。
   *
   * 同济网关的错误有两种到达方式：一种是 4xx 状态码直接带 body（走 postWithRetry 的
   * 非 2xx 分支），另一种是 200 + `{"error":{...}}`（走 collectJson 的
   * translateBusinessError 分支）。两种都要认。
   */
  translateBusinessError(chunk, ctx) {
    const model = ctx?.model
    // 非 chat 模型（图像/向量/重排/语音）打对话接口时，上游返回的是
    // `{"detail":"Not Found"}` —— 没有 `error` 字段，只有一句 detail。
    // 若不在这里接住，用户只会看到一句毫无信息量的 404。
    if (chunk?.error === undefined && typeof chunk?.detail === 'string') {
      const detail = chunk.detail
      const kind = classifyError(detail, model).kind
      return (kind === 'non_chat_model' || kind === 'malformed_qwen4_toolcall') ? makeError(kind, detail) : undefined
    }
    // 鉴权类错误是**第三种形状**：顶层直接是 `{"code":403,"message":"API密钥不存在"}`，
    // 既没有 `error` 也没有 `detail`。实测三种 403 的形状并不统一：
    //   外网     `{"error":{"code":403,"message":"当前网络环境不支持"}}`
    //   错密钥   `{"code":403,"message":"API密钥不存在"}`        ← 本分支
    //   空密钥   `{"code":403,"message":"API密钥不能为空"}`      ← 本分支
    // 只认前一种的话，「密钥错了」会被原样抛成 upstream 403，用户看不出要改密钥。
    if (chunk?.error === undefined && chunk?.detail === undefined
        && typeof chunk?.code === 'number' && typeof chunk?.message === 'string') {
      const kind = classifyError(chunk.message, model).kind
      // 只接管我们认得出的分类；其余（如 upstream 自己的 5xx 包装）保持原样，
      // 免得把不该改写的错误也吞进来。
      return kind === 'other' ? undefined : makeError(kind, chunk.message)
    }
    const error = chunk?.error
    if (error === null || typeof error !== 'object') return undefined
    const message = String(error.message ?? '')
    const kind = classifyError(message, model).kind
    if (kind === 'other') {
      // 不是我们认识的分类，交给通用处理：仍然包成标准错误，但保留原文。
      return {
        error: {
          message: message === '' ? 'upstream error' : message,
          type: 'upstream_error',
          code: error.code,
        },
      }
    }
    return makeError(kind, message)
  },

  /** 业务错误对应的 HTTP 状态码。 */
  statusForError(chunk, ctx) {
    const model = ctx?.model
    if (chunk?.error === undefined && typeof chunk?.detail === 'string') {
      const kind = classifyError(chunk.detail, model).kind
      return kind === 'non_chat_model' ? 400 : (kind === 'malformed_qwen4_toolcall' ? 502 : undefined)
    }
    if (chunk?.error === undefined && chunk?.detail === undefined
        && typeof chunk?.code === 'number' && typeof chunk?.message === 'string') {
      const kind = classifyError(chunk.message, model).kind
      if (kind === 'other') return undefined
      return kind === 'network_blocked' ? 503 : (kind === 'key_missing' || kind === 'key_invalid' ? 401 : (kind === 'concurrency' ? 429 : 502))
    }
    const error = chunk?.error
    if (error === null || typeof error !== 'object') return undefined
    const kind = classifyError(String(error.message ?? ''), model).kind
    switch (kind) {
      case 'non_chat_model':
        // 模型选错了接口，是「请求有误」而不是网关故障：400 才能让客户端
        // 立刻知道要换模型/换接口，而不是盲目重试。
        return 400
      case 'network_blocked':
        // 网络不通是「服务不可用」而不是「无权限」：503 能让客户端知道可以稍后重试。
        return 503
      case 'key_missing':
      case 'key_invalid':
        return 401
      case 'concurrency':
        return 429
      case 'malformed_qwen4_toolcall':
        // 上游模型侧临时故障、可重试 → 502 表示服务暂时不可用，而非请求有误。
        return 502
      default:
        return 502
    }
  },

  /**
   * 流式增量归一：把 `reasoning` 镜像到 `reasoning_content`。
   *
   * DSH 侧只读 `reasoning_content`（proxy.mjs:939 与 aggregateSse:1333/1340），而同济
   * 有七个模型只发 `reasoning`。不镜像的话这些模型的思考过程会静默消失。
   *
   * 反向也要处理：`content` 为 null 时补空串，避免下游 `content.length` 崩。
   */
  normalizeDelta(delta) {
    if (delta === null || typeof delta !== 'object') return
    if (delta['content'] === null) delta['content'] = ''
    if (typeof delta['reasoning'] === 'string' && typeof delta['reasoning_content'] !== 'string') {
      delta['reasoning_content'] = delta['reasoning']
    }
    // Qwen 系走 `reasoning_content` 原生键，这里补一个 `reasoning` 镜像，
    // 让两种上游在日志/前端上表现一致（DSH 不读它，但排障时有用）。
    if (typeof delta['reasoning_content'] === 'string' && typeof delta['reasoning'] !== 'string') {
      delta['reasoning'] = delta['reasoning_content']
    }
  },

  /** 上游漏发 finish_reason 时补 stop，避免客户端一直等。 */
  ensureFinishReason(model, meta) {
    if (meta == null) return true
    if (meta.sawFinishReason === true) return true
    // 只发过思考、没有正文也没有工具调用：不补 stop（交给空流重试逻辑处理）。
    if (meta.sentAnything === true && meta.sawContent !== true && meta.sawToolCall !== true) {
      return false
    }
    return true
  },

  /**
   * 断流收尾帧：只在「真的在思考阶段被掐断」时给错误帧。
   *
   * meta 是 pipeStream 给的「这轮流发过什么」快照。框架 finalizeNormalEnd
   * 在**正常结束（已收到 finish_reason）**时也会调用本钩子，所以必须先判
   * sawFinishReason —— 否则每个正常流式请求末尾都会被追加一条假错误帧
   * （2026-11-19 实测 bug：正常回答带正文+finish_reason，末尾仍吐出
   * stream_aborted，误导用户去查 VPN）。
   *
   * 判定与 cline/minimax 一致：只发过思考、没正文没工具调用、且没有
   * finish_reason，才是思考阶段断流。
   */
  streamAbortFrame(meta) {
    if (meta === null || typeof meta !== 'object') return undefined
    if (meta.sawFinishReason === true) return undefined
    if (meta.sentAnything !== true) return undefined
    if (meta.sawContent !== true && meta.sawToolCall !== true) {
      return {
        error: {
          message: '上游在思考阶段中断（未产生正文），请重试。',
          type: 'upstream_error',
          code: 'stream_aborted',
        },
      }
    }
    return undefined
  },

  /** `other` 之类非标准 finish_reason 一律当 stop。 */
  finishReason(value, meta) {
    if (value === null || value === undefined || value === 'other') return 'stop'
    // 同济 Qwen4 的真实死循环：只烧思考、没有正文也没有工具调用，却以
    // finish_reason:'length' + 零用量收尾。DSH 把 length 当「被截断」并自动
    // 续写新回合，于是每轮都重复烧思考，用户看到的就是死亡循环。
    // 只把 Qwen4 的「空轮 length」改写成 stop，切断续写链；
    // 有正文/工具调用的正常 length、其它模型（含 Qwen3/DeepSeek）一律不动。
    if (value === 'length' && isLoopGuardModel(meta?.model)
        && meta.sawContent !== true && meta.sawToolCall !== true
        && (meta.reasoningChunks ?? 0) > 0) {
      return 'stop'
    }
    return value
  },

  /**
   * 思考死循环终止帧（框架钩子：lib/proxy.mjs 的 thinkingLimitFrameOf）。
   *
   * Qwen4-35B-A3B 在长推理里会退化成「同一段话反复重写」，流不结束、客户端无限转圈。
   * 框架在「未收尾 + 只有思考」时每帧调本钩子，返回非 undefined 即由 pipeStream 写这一帧、
   * 补 [DONE]、掐断上游连接（proxy.mjs 的 terminateStreamWithFrame）。
   *
   * 两级判定，命中任一即终止：
   *   1. 尾部重复：取思考全文尾部 1000 字，滑窗统计 24 字片段，某片段出现 >8 次 → 死循环。
   *   2. 停滞兜底：思考帧数 >20000 仍无正文/工具调用/finish_reason → 判死。
   *
   * 收尾用 finish_reason:'length'（OpenAI 标准枚举，DSH 一定认识）：语义精确
   * （思考预算耗尽被截断），已转发的思考帧保留给用户看「思考到哪卡住」，
   * 比十几分钟黑盒转圈强。meta 缺字段时返回 undefined，行为不变（向后兼容）。
   *
   * @param {{model?: string, reasoningText?: string, reasoningChunks?: number, sawContent?: boolean,
   *   sawToolCall?: boolean, sawFinishReason?: boolean}} meta pipeStream 给的思考累积快照；
   *   model 用于把守卫限定在 Qwen 系（缺失则不启用，避免误伤其它模型）
   */
  thinkingLimitFrame(meta) {
    if (meta === null || typeof meta !== 'object') return undefined
    if (!isLoopGuardModel(meta.model)) return undefined
    // 框架只在「无正文、无工具调用、无 finish_reason」时调本钩子；这里再守一道，
    // 避免别处（续推流、测试）复用本钩子时把正常回答掐掉。
    if (meta.sawContent === true || meta.sawToolCall === true || meta.sawFinishReason === true) {
      return undefined
    }
    const text = typeof meta.reasoningText === 'string' ? meta.reasoningText : ''
    const chunks = typeof meta.reasoningChunks === 'number' ? meta.reasoningChunks : 0
    const hits = tailRepeatCount(text, LOOP_TAIL_WINDOW, LOOP_REPEAT_N, LOOP_REPEAT_THRESHOLD)
    const normHits = normalizedTailRepeatCount(text, NORMALIZED_TAIL_WINDOW, NORMALIZED_REPEAT_N, NORMALIZED_REPEAT_THRESHOLD)
    let reason = null
    if (hits > 0 || normHits > 0) reason = 'repetition'
    else if (chunks > LOOP_STAGNATION_CHUNKS) reason = 'stagnation'
    if (reason === null) return undefined
    return {
      id: 'api-rules-tongji-thinking-limit',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
      _thinking_loop: {
        reason,
        repeatHits: hits,
        normalizedHits: normHits,
        reasoningChunks: chunks,
        reasoningChars: text.length,
      },
    }
  },

  /**
   * 正文死循环终止帧（框架钩子：lib/proxy.mjs 的 contentLimitFrameOf）。
   *
   * 覆盖「思考阶段之后」的退化：模型把工具调用闭合标记、表格分隔符当正文无限刷。
   * 与 thinkingLimitFrame 同构，但只有重复判定、没有停滞判定——正文长是正常的，
   * 「帧数多」在正文阶段不构成死循环证据，只有「同一段话原地复述」才是。
   *
   * 阈值比思考宽一倍（16 次 / 1200 字窗）：正文里合法的重复（枚举、表格、代码）
   * 比思考多得多，误杀的代价是用户拿到半截答案。同样只对 Qwen4 启用。
   */
  contentLimitFrame(meta) {
    if (meta === null || typeof meta !== 'object') return undefined
    if (!isLoopGuardModel(meta.model)) return undefined
    if (meta.sawToolCall === true || meta.sawFinishReason === true) return undefined
    const text = typeof meta.contentText === 'string' ? meta.contentText : ''
    const chunks = typeof meta.contentChunks === 'number' ? meta.contentChunks : 0
    const hits = tailRepeatCount(text, CONTENT_TAIL_WINDOW, LOOP_REPEAT_N, CONTENT_REPEAT_THRESHOLD)
    const normHits = normalizedTailRepeatCount(text, CONTENT_NORMALIZED_WINDOW, NORMALIZED_REPEAT_N, CONTENT_NORMALIZED_THRESHOLD)
    if (hits === 0 && normHits === 0) return undefined
    return {
      id: 'api-rules-tongji-content-limit',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
      _content_loop: {
        reason: 'repetition',
        repeatHits: hits,
        normalizedHits: normHits,
        contentChunks: chunks,
        contentChars: text.length,
      },
    }
  },
}

export default tongjiRules
