/**
 * 正文「引用标签泄漏」清洗（2026-12-17 新增）。
 *
 * ## 现象
 *
 * Qwen4（`raccoon/sn-qwen4-max`）会把 DSH 注入给它的引用前缀当成要复述的内容，
 * 在正文开头凭空吐出一个**不存在的**标签：
 *
 *   <act tokens="0" type="text">m01988</act> 后面的正常回答…
 *
 * 真实前缀是 `[acp tokens="2.1K" type="text"]m01988`（方括号、`acp`），模型把
 * `acp` 抄成 `act`、方括号写成尖括号，于是正文里多出一行噪声。
 * asar 内 `<act` 全量检索只有 2 处误报子串，**DSH 源码里没有这个标签**，
 * 属于模型凭空生成，因此只能在网关输出侧清洗。
 *
 * ## 语义
 *
 * 只剥 `content` 文本（正文），不碰 `reasoning_content` 与 `tool_calls`。
 *
 * ## 实现
 *
 * {@link ContentTagBuffer} 在流级累积 pending 文本，每次只放出「确定不含未闭合标签」的前缀。
 * 判定顺序（对 pending 反复执行，直到不能再删/不能再扣）：
 *
 *   1. 删掉所有**完整**的 `<act …>…</act>`；
 *   2. 删掉所有**完整**的落单 `<act …>mNNNNN`；
 *   3. 若尾部残留 `<act`（未闭合），整段扣住，等下一帧；
 *   4. 否则放出 pending。
 *
 * 扣住的上限由 `MAX_HOLD` 兜底：超过说明不是标签，原样放出。
 *
 * @module dsh-api-rules/rules/content-tags
 */

/**
 * 属性区形态：`\s+key="value"` 的零次或多次。
 * 收紧判定，避免正文里 `a <act b > c` 或代码里 `<act>` 被误剥：
 * 只有「像 XML 属性」的 `<act …>` 才算泄漏标签。
 */
const ATTRS = String.raw`(?:\s+[A-Za-z_][\w-]*\s*=\s*"[^"<>\n]{0,80}"){0,8}`

/** 完整成对标签：`<act 属性>…</act>`。中间允许任意字符（含换行）。 */
const PAIRED_RE = new RegExp(String.raw`<act\b` + ATTRS + String.raw`\s*>[\s\S]{0,300}?</act\s*>`, 'gi')

/**
 * 落单开标签：`<act 属性>`，连带紧跟的引用号 `m01988`。
 * 必须有至少一个属性，或紧跟引用号；纯 `<act>` 这种正文写法不剥。
 */
const OPEN_RE = new RegExp(
  String.raw`<act\b(?:\s+[A-Za-z_][\w-]*\s*=\s*"[^"<>\n]{0,80}"){1,8}\s*>(?:\s*m\d{3,6}\b)?[ \t]*`,
  'gi',
)

/** 无属性但紧跟引用号的落单开标签：`<act>m01988`。 */
const OPEN_BARE_RE = /<act\s*>(?:\s*m\d{3,6}\b)[ \t]*/gi

/**
 * 残留形态：开标签已被前一轮剥掉，只剩「引用号 + 闭标签」。
 * 逐字符流时会出现：`<act …>` 先被删、`m01988</act>` 后到。
 * 不要求前缀字符——闭标签 `</act>` 本身已经足够特异。
 */
const LEFTOVER_RE = /m\d{3,6}\s*<\/act\s*>/gi

/** 扣住上限：标签很短，超出说明不是标签。 */
const MAX_HOLD = 300

/**
 * 把一段完整文本里的泄漏标签剥掉。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripContentTags(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  if (!/<act/i.test(text)) return text
  const before = text
  let out = text.replace(PAIRED_RE, '')
  out = out.replace(OPEN_RE, '')
  out = out.replace(OPEN_BARE_RE, '')
  out = out.replace(LEFTOVER_RE, '')
  // 只有确实剥掉过标签，才收掉剥完留下的空行；
  // 没命中任何标签时正文必须字节不变（Markdown 空行是排版语义）。
  if (out === before) return text
  return out.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\n[ \t]*\r?\n/g, '\n').replace(/^[ \t]+/, '')
}

/**
 * 计算 pending 尾部需要扣住的长度。
 *
 * @param {string} pending
 * @returns {number} 0 表示可整段放出
 */
export function holdLength(pending) {
  if (typeof pending !== 'string' || pending.length === 0) return 0
  const lower = pending.toLowerCase()
  // 优先：存在 `<act` 时，整段判定（未闭合属性区 / 未等到闭标签 → 整段扣住）。
  // 这一步必须早于「尾部是 `<act` 前缀」的判定：否则 `<act …>m01988<` 只扣尾部
  // 1 个字符，开标签会被提前放出并剥掉，闭标签就散架了。
  const lastOpen = lower.lastIndexOf('<act')
  if (lastOpen >= 0) {
    const seg = lower.slice(lastOpen)
    const gt = seg.indexOf('>')
    if (gt < 0) {
      // 属性区还没闭合
      const hold = pending.length - lastOpen
      return hold <= MAX_HOLD ? hold : 0
    }
    const after = seg.slice(gt + 1)
    // after 里已有完整闭标签 `</act>` → 这一段完整，可放出
    if (!/<\/act\s*>/.test(after)) {
      // 还没等到闭标签：只要 after 仍可能是「空白/引用号/半截闭标签」就整段扣住
      if (/^\s*(?:m\d{0,6}\s*)?(?:<\/?a?(?:c?(?:t\s*)?)?)?$/.test(after)) {
        const hold = pending.length - lastOpen
        return hold <= MAX_HOLD ? hold : 0
      }
    }
  }
  // 尾部是 `<act` 的真前缀（`<`、`<a`、`<ac`）
  for (let n = 3; n >= 1; n--) {
    if (lower.endsWith('<act'.slice(0, n))) return n
  }
  // 尾部是闭标签 `</act` 的真前缀（`</`、`</a`、`</ac`、`</act`）
  for (let n = 4; n >= 2; n--) {
    if (lower.endsWith('</act'.slice(0, n))) return n
  }
  return 0
}

/**
 * 流级正文清洗缓冲。每个请求 new 一个。
 */
export class ContentTagBuffer {
  constructor() {
    this.reset()
  }

  reset() {
    /** 扣住的 pending 文本。 */
    this.held = ''
    /** 已剥掉的字符数（诊断用）。 */
    this.stripped = 0
  }

  /**
   * 喂一帧正文。
   *
   * @param {string} chunk
   * @returns {{text: string, consumed: boolean}} text 为当前可安全写出的正文
   */
  consume(chunk) {
    if (typeof chunk !== 'string' || chunk.length === 0) return { text: '', consumed: false }
    const pending = this.held + chunk
    // 1) 先对**原始** pending 判断尾部是否为未闭合标签（必须早于清洗，
    //    否则 `<act …` 半截会被清洗原样放行，丢掉前缀信息）
    const hold = holdLength(pending)
    const releasable = hold > 0 ? pending.slice(0, pending.length - hold) : pending
    this.held = hold > 0 ? pending.slice(pending.length - hold) : ''
    // 2) 兜底：扣住过多说明不是标签，强制放出（拼回可放出部分一起清洗）
    let releasableFinal = releasable
    if (this.held.length > MAX_HOLD) {
      releasableFinal = releasable + this.held
      this.held = ''
    }
    // 3) 只对可放出部分做标签清洗
    const cleaned = stripContentTags(releasableFinal)
    if (cleaned.length !== releasableFinal.length) this.stripped += releasableFinal.length - cleaned.length
    return { text: cleaned, consumed: cleaned.length === 0 }
  }

  /**
   * 流结束：丢弃残留。
   *
   * 残留一定是「看起来像标签前缀但没写完」的片段（`<act`、`<`、`m01988`、`</ac`…），
   * 本身没有正文语义，放出去反而会泄漏半个标签。正常正文不会被扣住到这里，
   * 因为 holdLength 只在确实匹配标签形态时才返回非零。
   *
   * @returns {string} 恒为空串，保留签名便于调用方统一处理
   */
  finish() {
    this.reset()
    return ''
  }
}
