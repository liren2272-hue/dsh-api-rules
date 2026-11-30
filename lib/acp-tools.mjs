/**
 * 压缩工具（acp_*）的请求体注入：把四个工具的 schema 补进发往上游的 `tools`。
 *
 * ## 为什么这件事必须由网关自己做
 *
 * billion-context 在 **plugin mode** 下用 `ctx.tools.register()` 注册了 compress /
 * decompress / search_context / acp_status / acp_cache 这些工具，但它在同一条请求路径上
 * 显式关掉了 wire 注入：
 *
 *     const shouldInject = opts.compress.injectTool && !zedLane;
 *     const injectTools = shouldInject && !pluginMode;   // pluginMode 为真 → 不注入
 *
 * 于是宿主侧「工具真实存在、可被调用」，但「模型看不见它们的 schema」——模型永远不会
 * 主动调用，压缩链路等于断了。此前靠一个独立插件（dsh-bili-tool-bridge）在 llm 层用
 * tools.resolve overlay + registerAdapter 变体绕过去，代价是：
 *
 *   1. 必须为每个 provider 造一个 `bili-tools-<provider>` 变体，默认模型也得指到变体上；
 *   2. billion-context 或 api-rules 任何一方内部改动（新增/改名一个 acp 工具），桥接插件
 *      都要跟着改一遍 schema 副本，漏一处就是「模型调用一个不存在的工具」。
 *
 * 而本插件是所有 provider 的唯一入口（patch 里八个 provider 的 baseURL 全部指向 8788），
 * 所以注入放在这里只需一处，且**天然覆盖全部 provider**，不需要任何变体或默认模型改写。
 *
 * ## 注入点的两个取舍
 *
 * 1. **只跟随宿主的意图**：宿主这次请求没带 `tools`（标题生成、摘要、压缩这类小请求）
 *    就不注入。凭空给一个小请求塞四个工具既浪费 token，也可能让上游走不同的分支。
 * 2. **按名字去重**：桥接插件还在时宿主自己已经带上了这四个 schema，此时不能重复注入
 *    （重复的 function name 会被上游判非法）。同名一律以宿主那份为准——宿主的是真实
 *    注册的定义，永远比这里的副本新。
 *
 * ## 与规则链的顺序
 *
 * 注入发生在规则链**之后**（见 proxy.mjs 的 chat()）：规则包读的是宿主给的 `tools`，
 * 它们只做「裸参数补壳」（rules/flat-parameters.mjs），不会删工具；注入后本模块自己再
 * 补一次壳，保证新增的 parameters 也是合规 object 外壳。
 *
 * @module dsh-api-rules/acp-tools
 */

import { normalizeToolParameters } from './rules/flat-parameters.mjs'

/** 需要注入的工具名（与宿主真实注册的名字一致，不是 MCP 方言的 mcp__bili__ 前缀）。 */
export const ACP_TOOL_NAMES = Object.freeze(['acp_status', 'search_context', 'decompress', 'acp_cache'])

/**
 * 四工具的 OpenAI 形状 schema（`{type:'function', function:{...}}`）。
 *
 * 与宿主 billion-context 的注册定义保持同一份描述文字；宿主改了名字或参数，这里必须
 * 同步——所以只保留最小可用参数集，不追求覆盖全部高级开关。
 */
export const ACP_TOOL_SCHEMAS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'acp_status',
      description: 'Show context usage and compressible ranges. No args = overview; pass scope/view/tool/sort/limit/archiveDetail for targeted listings; protectedMass:true adds the attribution-only protected-mass line (off by default).',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', description: '"uncompressed": history outside active blocks; "compressed": block ledger; omit = default overview' },
          view: { type: 'string', description: '"ranges" (default) for the compressible-ranges listing; "messages" for a per-message drill-down' },
          tool: { type: 'string', description: 'With view:"messages": only list results of this tool name' },
          sort: { type: 'string', description: 'With view:"messages": order by "size", "time", "tool", or "age"' },
          limit: { type: 'number', description: 'Max entries to list' },
          archiveDetail: { type: 'boolean', description: 'List pre-compaction archived blocks per-id instead of grouped by reason' },
          protectedMass: { type: 'boolean', description: 'Off by default. Adds the PROTECTED MASS attribution line' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_context',
      description: 'Search through compressed block summaries by keyword. Use BEFORE decompressing to find the right block.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', description: 'Max results (default 5)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'decompress',
      description: 'Restores previously compressed content. Use when you need exact details lost in compression. By default restores one tier up. Use full:true for all the way to original messages. Use toFile to write to file instead of inflating context.',
      parameters: {
        type: 'object',
        properties: {
          blockId: { type: 'string', description: 'Block ID to decompress (e.g. b5)' },
          toFile: { type: 'string', description: 'Optional: write content to file instead of context' },
          full: { type: 'boolean', description: 'Restore all the way to original messages' },
        },
        required: ['blockId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'acp_cache',
      description: 'Prompt-cache reconciliation: grand ledger (total input/cached/output, overall hit rate) with every request miss split into new content / compression re-pay / upstream-ttl-or-client-rewrite, plus per-fold economics. Defaults to a compact summary; pass detail="full" for every fold. Read-only.',
      parameters: {
        type: 'object',
        properties: {
          detail: { type: 'string', enum: ['summary', 'full'] },
        },
      },
    },
  },
])

/**
 * 取一个工具的 function 名（兼容 OpenAI 外壳与平铺两种形状）。
 */
function toolName(tool) {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return undefined
  const fn = tool.function
  if (fn !== null && typeof fn === 'object' && !Array.isArray(fn) && typeof fn.name === 'string') return fn.name
  return typeof tool.name === 'string' ? tool.name : undefined
}

/**
 * 把注入 schema 合进既有 tools（按名字去重，已有的一律保留宿主那份）。
 *
 * @param {*} tools 请求体里宿主给的 `tools`（任意类型）。
 * @param {Array} [schemas] 注入源，默认 ACP_TOOL_SCHEMAS。
 * @returns {{tools: Array, added: number}} 新的 tools 数组（不就地改写入参）与被加入的数量。
 */
export function mergeAcpTools(tools, schemas = ACP_TOOL_SCHEMAS) {
  const out = Array.isArray(tools) ? tools.slice() : []
  const names = new Set()
  for (const tool of out) {
    const name = toolName(tool)
    if (name !== undefined) names.add(name)
  }
  let added = 0
  for (const schema of schemas) {
    const name = toolName(schema)
    if (name === undefined || names.has(name)) continue
    out.push(schema)
    names.add(name)
    added += 1
  }
  return { tools: out, added }
}

/**
 * 就地给请求体注入四工具 schema。
 *
 * 只在宿主**已经带了非空 `tools`** 时注入（见模块头注释的取舍 1）；返回实际新增数量，
 * 0 表示这次请求不需要/已经有了。
 *
 * 传了 `isAvailable` 时还会逐项问宿主：只有明确返回 `false` 的 schema 才跳过——
 * 「宿主没注册这个工具」时模型看见它也只会调用失败，不如不注入。谓词缺失/抛错/返回
 * 非 false 一律放行，避免宿主 tools 服务尚未就绪时误伤现有链路。
 *
 * @param {object} body 已解析的请求体（会被就地改写）。
 * @param {Array} [schemas] 注入源。
 * @param {(name: string) => boolean | undefined} [isAvailable] 宿主注册检查；返回 false 表示未注册。
 * @returns {number} 新增的工具数量。
 */
export function injectAcpTools(body, schemas = ACP_TOOL_SCHEMAS, isAvailable) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 0
  const existing = body['tools']
  if (!Array.isArray(existing) || existing.length === 0) return 0
  const available = typeof isAvailable === 'function'
    ? Array.isArray(schemas)
      ? schemas.filter((schema) => {
          const name = toolName(schema)
          if (name === undefined) return false
          try {
            return isAvailable(name) !== false
          } catch {
            return true
          }
        })
      : schemas
    : schemas
  const { tools, added } = mergeAcpTools(existing, available)
  if (added === 0) return 0
  body['tools'] = tools
  // 注入的 schema 自己也是合规外壳，但走一遍单点真相：未来 schema 写歪了也不会把
  // 裸属性表（根级 type 关键字歧义）带到上游去。
  normalizeToolParameters(body['tools'])
  return added
}
