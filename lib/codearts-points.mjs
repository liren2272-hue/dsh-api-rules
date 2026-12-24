/**
 * CodeArts（华为云 CodeArts Agent）积分能力：剩余积分 / 每日签到 / 模型积分系数。
 *
 * 与 minimax2api、raccoon 这类路由的根本区别：codearts **没有本机 admin 面板**，
 * 三个数据面都在华为云 snap-access 网关后面，全部要走 AK/SK 的 SDK-HMAC-SHA256 签名
 * （见 lib/huawei.mjs 的 signedRequest）。
 *
 * 端点（2026-12 实测）：
 *   GET  /snap-manager/v1/statistics/plugin   积分套餐 + metrics[]（总额/已用/可用/到期）
 *   GET  /v1/model/builtin                    模型积分系数 credit[].ratio_display
 *   GET  /v1/ops/delivery?channel=IDE         运营活动列表（含每日签到）
 *   POST /v1/ops/claim                        {campaignId, idempotentKey, channel}
 *
 * 设计约定：parseXxx 是纯函数，只吃已解析的 JSON、可离线单测；readXxx / claimXxx 才碰网络。
 * 所有 parse 函数都不抛异常——前端拿到的是「字段缺失 + error 码」，而不是 500。
 */

import { signedRequest, CODEARTS_BASE_URL, CODEARTS_AGENT_TYPE } from './huawei.mjs'

export const CODEARTS_STATS_PATH = '/snap-manager/v1/statistics/plugin'
export const CODEARTS_BUILTIN_PATH = '/v1/model/builtin'
export const CODEARTS_DELIVERY_PATH = '/v1/ops/delivery?channel=IDE'
export const CODEARTS_CLAIM_PATH = '/v1/ops/claim'
export const CODEARTS_CHANNEL = 'IDE'

/** 「每日签到领50积分」的活动 id，实测 2026-12-16 有效；变了就退回按 type 找。 */
export const CODEARTS_CHECKIN_CAMPAIGN_ID = 34

/** 签到类活动的 type 名，campaignId 变动时的兜底识别。 */
const CHECKIN_TYPES = new Set(['USER_LOGIN', 'DAILY_CHECKIN', 'DAILY_SIGN_IN'])

const BASE_HEADERS = Object.freeze({
  'agent-type': CODEARTS_AGENT_TYPE,
  'x-language': 'zh-cn',
  accept: 'application/json',
})

/** 只认有限数；null/''/boolean 一律 null（避免 Number(null)===0 把「无额度」当成「0 积分」）。 */
function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 解析积分统计响应。
 *
 * 关键口径：`usageTotalPackageCredit` 是总账，`value` 是**已用百分比**（实测 88 表示用了 88%），
 * 不是剩余量；剩余量在 `package_credit_available`（`package_credit_remain` 同值）。
 * 老账号/按 token 计费时可能没有总账，此时用 basic+bonus 子池相加兜底。
 *
 * @param {any} json
 * @returns {{available:number|null, used:number|null, total:number|null, usedPct:number|null,
 *   expiring:number|null, expireAt:string, startAt:string, status:string, packageName:string,
 *   isCredit:boolean, error:string}}
 */
export function parseCreditStats(json) {
  const out = {
    available: null,
    used: null,
    total: null,
    usedPct: null,
    expiring: null,
    expireAt: '',
    startAt: '',
    status: '',
    packageName: '',
    isCredit: false,
    error: '',
  }
  if (!json || typeof json !== 'object') {
    out.error = 'empty_stats'
    return out
  }
  const pkg = json.package && typeof json.package === 'object' ? json.package : {}
  out.isCredit = pkg.is_credit_package === true
  out.status = text(pkg.status)
  out.packageName = text(pkg.package_name_cn)
  out.startAt = text(json.start_date)
  out.expireAt = text(json.end_date)

  const metrics = Array.isArray(json.metrics) ? json.metrics : []
  const pick = (name) => metrics.find((item) => item && item.name === name) || null

  const total = pick('usageTotalPackageCredit')
  if (total) {
    out.available = num(total.package_credit_available)
    if (out.available === null) out.available = num(total.package_credit_remain)
    out.used = num(total.package_credit_used)
    if (out.used === null) out.used = num(total.used_credit_pool)
    out.total = num(total.package_credit_amount)
    if (out.total === null) out.total = num(total.total_credit_pool)
    out.expiring = num(total.package_credit_expiring_amount)
    out.usedPct = num(total.value)
  }

  if (out.available === null) {
    const pools = [pick('usageBasicPackageCredit'), pick('usageBonusPackageCredit')]
      .map((item) => (item ? num(item.package_credit_available) : null))
      .filter((value) => value !== null)
    if (pools.length > 0) out.available = pools.reduce((sum, value) => sum + value, 0)
  }

  if (out.available === null) out.error = 'no_credit'
  return out
}

/** "0.7x" → 0.7；区间 "0.08x~0.18x" 或非数值 → null（区间不能压成单值，交给 display 原样展示）。 */
export function ratioNumber(display) {
  const matched = text(display).trim().match(/^([0-9]+(?:\.[0-9]+)?)x$/)
  return matched ? Number(matched[1]) : null
}

/**
 * 模型积分系数：{modelId: {display, ratio}}。
 *
 * `ratio_display` 自带 x 后缀（"0.7x"），直接当显示串用，不要再拼一次。
 * 同一模型可能有多条 credit（峰谷价，time_slot_id 区分），取第一条非空——
 * 峰谷细节交给 display 原样保留，面板只展示一个代表性系数。
 *
 * @param {any} json
 * @returns {Record<string, {display:string, ratio:number|null}>}
 */
export function parseBuiltinRatios(json) {
  const map = {}
  const list = Array.isArray(json?.builtinModels) ? json.builtinModels : []
  for (const model of list) {
    const id = text(model?.model_id)
    if (id === '') continue
    const credits = Array.isArray(model.credit) ? model.credit : []
    const first = credits.find((item) => text(item?.ratio_display) !== '')
    if (!first) continue
    const display = text(first.ratio_display).trim()
    map[id] = { display, ratio: ratioNumber(display) }
  }
  return map
}

/** 名字里已有的系数后缀：(x0.7) / (x1) / (x0.08~0.18)，幂等重写时先剥掉再拼。 */
const RATIO_SUFFIX_RE = /\s*\(x[0-9.]+(?:~[0-9.]+)?\)\s*$/

/** 剥掉末尾的系数后缀（对不含后缀的名字是恒等）。 */
export function stripRatioSuffix(name) {
  return String(name ?? '').replace(RATIO_SUFFIX_RE, '').trim()
}

/**
 * 把上游系数拼进模型显示名："GLM-5.2" + "0.7x" → "GLM-5.2 (x0.7)"。
 *
 * 系数串本身自带 x（"0.7x"、区间 "0.08x~0.18x"），这里统一去掉 x 再套一层 `(x...)`，
 * 和 raccoon 的 `(x1)` 写法保持一致；区间原样保留，绝不压成单值。
 */
export function withRatioSuffix(name, display) {
  const base = stripRatioSuffix(name)
  const value = String(display ?? '').trim().replace(/x/gi, '')
  if (value === '') return base
  return (base === '' ? String(name ?? '') : base) + ' (x' + value + ')'
}

/** 从活动列表里挑出每日签到那条。 */function findCheckinItem(items, campaignId) {
  const byId = items.find((item) => Number(item?.campaignId) === campaignId)
  if (byId) return byId
  return items.find((item) => CHECKIN_TYPES.has(text(item?.type))) || null
}

/**
 * 解析签到活动状态。
 *
 * `displayConfig` 是**JSON 字符串**，里面的 `claimButtonText` 按 status 给文案；
 * 解析失败不影响可领取判断——前端会用 status 兜底文案。
 *
 * @param {any} json  /v1/ops/delivery 响应
 * @param {number} campaignId
 * @returns {{campaignId:number, found:boolean, title:string, amount:number|null, unit:string,
 *   status:string, claimable:boolean, buttonText:string, endTime:string, error:string}}
 */
export function parseCheckin(json, campaignId = CODEARTS_CHECKIN_CAMPAIGN_ID) {
  const out = {
    campaignId,
    found: false,
    title: '',
    amount: null,
    unit: '',
    status: '',
    claimable: false,
    buttonText: '',
    endTime: '',
    error: '',
  }
  const items = Array.isArray(json?.data?.items) ? json.data.items : []
  if (items.length === 0) {
    out.error = 'no_campaigns'
    return out
  }
  const item = findCheckinItem(items, campaignId)
  if (!item) {
    out.error = 'no_checkin_campaign'
    return out
  }
  out.found = true
  out.campaignId = Number(item.campaignId) || campaignId
  out.title = text(item.title)
  out.amount = num(item.benefitAmount)
  out.unit = text(item.benefitUnit)
  out.status = text(item.status)
  out.claimable = item.claimable === true
  out.endTime = text(item?.extra?.endTime)
  try {
    const config = typeof item.displayConfig === 'string' ? JSON.parse(item.displayConfig) : item.displayConfig
    const labels = config?.claimButtonText
    if (labels && typeof labels === 'object' && typeof labels[out.status] === 'string') {
      out.buttonText = labels[out.status]
    }
  } catch {
    // 文案解析失败是可接受的降级：前端按 status 显示内置中文。
  }
  return out
}

/** 签名请求 + 超时 + 错误归一。非 2xx 抛带上游 message 的 Error。 */
async function codeartsFetch(cred, { method = 'GET', path, body = '' }, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000
  const url = CODEARTS_BASE_URL + path
  const headers = await signedRequest(cred, { method, url, body, headers: BASE_HEADERS })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : body,
      signal: controller.signal,
    })
    const raw = await response.text()
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {
      json = null
    }
    if (!response.ok) {
      const detail = text(json?.message) || text(json?.error_msg) || raw.slice(0, 160)
      throw new Error('HTTP ' + response.status + (detail ? ' ' + detail : ''))
    }
    return json
  } finally {
    clearTimeout(timer)
  }
}

/** 剩余积分（走 /snap-manager/v1/statistics/plugin）。 */
export async function readCodeartsCredit(cred, options = {}) {
  const json = await codeartsFetch(cred, { path: CODEARTS_STATS_PATH }, options)
  return parseCreditStats(json)
}

/** 每日签到状态（走 /v1/ops/delivery?channel=IDE）。 */
export async function readCodeartsCheckin(cred, options = {}) {
  const json = await codeartsFetch(cred, { path: CODEARTS_DELIVERY_PATH }, options)
  return parseCheckin(json)
}

/** 模型积分系数表（走 /v1/model/builtin）。 */
export async function readCodeartsRatios(cred, options = {}) {
  const json = await codeartsFetch(cred, { path: CODEARTS_BUILTIN_PATH }, options)
  return parseBuiltinRatios(json)
}

/** 按天稳定的幂等键：同一天重复点签到不会重复领，也不会被上游判成「非法重放」。 */
export function checkinIdempotentKey(campaignId, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10)
  return 'codearts-checkin-' + campaignId + '-' + day
}

/**
 * 领取每日签到（POST /v1/ops/claim）。
 *
 * 上游约定：`code === 0` 为成功，非 0 带着 message 抛错；HTTP 层错误由 codeartsFetch 抛。
 */
export async function claimCodeartsCheckin(cred, campaignId = CODEARTS_CHECKIN_CAMPAIGN_ID, options = {}) {
  const id = Number(campaignId) || CODEARTS_CHECKIN_CAMPAIGN_ID
  const payload = JSON.stringify({
    campaignId: id,
    idempotentKey: checkinIdempotentKey(id, options.now),
    channel: CODEARTS_CHANNEL,
  })
  const json = await codeartsFetch(cred, { method: 'POST', path: CODEARTS_CLAIM_PATH, body: payload }, options)
  const code = num(json?.code)
  if (code !== null && code !== 0) {
    throw new Error(text(json?.message) || 'claim failed (code ' + code + ')')
  }
  return { campaignId: id, response: json }
}
