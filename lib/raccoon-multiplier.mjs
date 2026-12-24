/**
 * raccoon 倍率自动刷新 —— 把小浣熊 model_catalog 的「生效倍率」同步进 profile 里
 * raccoon 各模型的 name 后缀 (xN)。
 *
 * 只改倍率、不增删模型、保留人工显示名前缀（如 DeepSeek-V4.1-Flash-1017）。
 *
 * 数据源：直查 https://xiaohuanxiong.com/api/web/llm/v2/model_catalog，带 raccoon2api
 * 同款伪装头（口径见 lib/rules/raccoon.mjs），取每条 model 的 billing_effective_multiplier
 * （上游已把「声明×折扣、limited_free→0」算好）。raccoon2api 管理接口的 /models 不带
 * billing，故必须直查上游；只读 GET，不轮转 token。
 *
 * 凭据 / 指纹来源（全部只读）：
 *   - access_token：~/.cli-proxy-api/raccoon2api-*.json（CPA 凭据，取 expires_at 最新的一条）
 *   - 设备指纹：  %APPDATA%/office-raccoon/desktop-device-identity.json 的 clientDeviceId；
 *                 缺失时在本插件数据目录持久化一个 uuid 兜底（只读 GET 不要求指纹真实）。
 *
 * 安全（与 sync-models.mjs 同口径）：保留原 EOL；写前带时间戳备份；.tmp -> rename 原子替换；
 * 写后结构自检（顶层条目数不变 + raccoon id 集不变）；
 * changed=false 绝不写盘（否则改 profile 会触发本插件 HMR 重载 -> 无限循环）。
 */
import { readFile, writeFile, rename, readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { parseProviders, profilePatchPath } from './sync-models.mjs'

const CATALOG_URL = 'https://xiaohuanxiong.com/api/web/llm/v2/model_catalog'

// ---- 纯函数（可离线单测，不碰 I/O）----

/** 生效倍率 -> 后缀数字串：1->"1"，0.25->"0.25"，0->"0"；非有限数返回 ''。 */
export function formatMultiplier(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return ''
  return String(v)
}

/** 从 name 值剥掉结尾的 (xN) 后缀，返回人工显示名前缀。 */
export function stripSuffix(name) {
  return String(name ?? '').replace(/\s*\(x[\d.]+\)\s*$/, '').trim()
}

/** 显示名 + 生效倍率 -> 完整 name 值。 */
export function buildName(display, effective) {
  const d = stripSuffix(display)
  const m = formatMultiplier(effective)
  return m === '' ? d : d + ' (x' + m + ')'
}

/** name 值的安全 YAML 标量：纯文本（含空格/括号/点/连字符）裸写，含 ": " 或 " #" 才加引号。 */
export function nameScalar(v) {
  const s = String(v)
  if (/^[A-Za-z0-9][A-Za-z0-9 ._@/()+-]*$/.test(s) && !s.includes(': ') && !s.includes(' #')) return s
  return JSON.stringify(s)
}

/** 从 catalog JSON 提取 {name: effectiveMultiplier}。null/空串/布尔/非数值一律跳过（Number(null)=0 会误判成免费）。 */
export function extractEffectiveMap(catalogJson) {
  const map = {}
  const cats = catalogJson?.data?.categories || []
  for (const c of cats) {
    for (const m of (c.models || [])) {
      if (!m || typeof m.name !== 'string') continue
      const raw = m.billing_effective_multiplier
      if (raw == null || raw === '' || typeof raw === 'boolean') continue
      const v = Number(raw)
      if (!Number.isFinite(v)) continue
      map[m.name] = v
    }
  }
  return map
}

/**
 * 纯文本改写（不写盘）：对 raccoon 每个模型条目，把 name 行的 (xN) 换成生效倍率。
 * 只替换 name 行的值，不增删行；catalog 里没有的模型跳过（不臆造显示名）。
 * @returns {{ok:boolean, eol:string, lines:string[]|null, changed:boolean, changes:Array, error?:string}}
 */
export function rewriteNameSuffixes(text, effectiveMap, owned = ['raccoon']) {
  const parsed = parseProviders(text, owned)
  if (!parsed.ok) return { ok: false, eol: parsed.eol, lines: null, changed: false, changes: [], error: parsed.error }
  const lines = parsed.lines.slice()
  const changes = []
  for (const key of owned) {
    const p = parsed.providers[key]
    if (!p || !p.found) continue
    for (const entry of p.entries) {
      const catalogName = String(entry.id).replace(/^raccoon\//, '')
      const effective = effectiveMap[catalogName]
      if (effective === undefined) continue
      for (let i = entry.start; i < entry.end; i++) {
        const m = lines[i].match(/^( {12}name:\s*)(.*)$/)
        if (!m) continue
        let raw = m[2].trim()
        if ((raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
          || (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)) {
          try { raw = JSON.parse(raw) } catch { raw = raw.slice(1, -1) }
        }
        const display = stripSuffix(raw)
        const newValue = buildName(display, effective)
        const newLine = m[1] + nameScalar(newValue)
        if (lines[i] !== newLine) {
          changes.push({ id: entry.id, from: raw, to: newValue })
          lines[i] = newLine
        }
        break
      }
    }
  }
  return { ok: true, eol: parsed.eol, lines, changed: changes.length > 0, changes }
}

// ---- I/O：凭据 / 指纹 / catalog ----

function cliProxyDir(env = process.env) {
  return join(env.USERPROFILE || env.HOME || homedir(), '.cli-proxy-api')
}

/** 读 CPA 凭据里最新的 raccoon access_token（expires_at 最大的一条）。 */
export async function readRaccoonToken(env = process.env) {
  const dir = cliProxyDir(env)
  let files = []
  try { files = (await readdir(dir)).filter((f) => /^raccoon2api-.*\.json$/i.test(f)) } catch { return null }
  let best = null
  for (const f of files) {
    try {
      const o = JSON.parse(await readFile(join(dir, f), 'utf8'))
      const token = o.access_token || o.accessToken
      if (!token || typeof token !== 'string') continue
      const exp = Number(o.expires_at || o.expiresAt || 0)
      if (!best || exp > best.exp) best = { token, exp }
    } catch { /* skip 坏文件 */ }
  }
  return best ? best.token : null
}

function pluginDataDir(env = process.env) {
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, '.api-rules')
}

/** 设备指纹：优先桌面端身份文件；缺失则在本插件目录持久化一个 uuid 兜底。 */
export async function readDeviceId(env = process.env) {
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const p = join(appData, 'office-raccoon', 'desktop-device-identity.json')
  try {
    const o = JSON.parse(await readFile(p, 'utf8'))
    if (o.clientDeviceId) return String(o.clientDeviceId)
  } catch { /* fallthrough */ }
  const dir = pluginDataDir(env)
  const fallback = join(dir, 'raccoon-device-id.json')
  try {
    const o = JSON.parse(await readFile(fallback, 'utf8'))
    if (o.deviceId) return String(o.deviceId)
  } catch { /* create below */ }
  const id = randomUUID()
  try { await mkdir(dir, { recursive: true }); await writeFile(fallback, JSON.stringify({ deviceId: id }), 'utf8') } catch { /* ignore */ }
  return id
}

const IMPERSONATION = {
  'User-Agent': 'AsyncOpenAI/Python 2.8.0',
  'X-Stainless-Lang': 'python',
  'X-Stainless-Package-Version': '2.8.0',
  'X-Stainless-OS': 'Windows',
  'X-Stainless-Arch': 'x64',
  'X-Stainless-Runtime': 'CPython',
  'X-Stainless-Runtime-Version': '3.12.13',
  'x-client-name': '@raccoon/office-desktop',
  'x-client-platform': 'desktop-windows-x64',
  'x-client-version': 'v1.1.3',
  'x-client-os-version': '10.0.26100',
  'x-client-channel': 'official',
}

/** 直查 model_catalog，返回解析后的 JSON。 */
export async function fetchCatalog(token, deviceId, { timeoutMs = 15000, fetchImpl } = {}) {
  const ses = 'ses-' + randomUUID()
  const headers = {
    Authorization: 'Bearer ' + token,
    ...IMPERSONATION,
    'x-client-device-id': deviceId,
    'X-RACCOON-Session-ID': ses,
    'X-RACCOON-Turn-ID': ses + '-turn-1',
  }
  const f = fetchImpl || fetch
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await f(CATALOG_URL, { headers, signal: ctrl.signal })
    if (!res.ok) throw new Error('catalog HTTP ' + res.status)
    const text = await res.text()
    const j = JSON.parse(text)
    if (j.code !== 0 && j.biz_code !== 'OK') throw new Error('catalog biz error: ' + (j.message || j.code))
    return j
  } finally { clearTimeout(t) }
}

function timestamp() { return new Date().toISOString().replace(/[:.]/g, '-') }

/**
 * 主入口：刷新 profile 里 raccoon 模型的 name 倍率后缀。
 * 顺序刻意是「先取网络 catalog，再读 profile，再改写写盘」——把读->写窗口压到最小，
 * 避免与 syncModels 的启用期写盘竞争（两者都 changed=false 不写 + 原子 rename，双保险）。
 * @param {Object} options
 * @returns {Promise<{ok:boolean, changed:boolean, count:number, changes:Array, backup:string|null, at:string, dryRun:boolean, error:string|null}>}
 */
export async function refreshRaccoonMultipliers(options = {}) {
  const {
    env = process.env, logger, dryRun = false, timeoutMs = 15000,
    profilePath = profilePatchPath(env), now = () => new Date(), fetchImpl,
  } = options
  const at = now().toISOString()
  const result = { ok: false, changed: false, count: 0, changes: [], backup: null, at, dryRun, error: null }
  try {
    const token = await readRaccoonToken(env)
    if (!token) { result.error = 'no raccoon access_token (期望 ~/.cli-proxy-api/raccoon2api-*.json)'; return result }
    const deviceId = await readDeviceId(env)
    const catalog = await fetchCatalog(token, deviceId, { timeoutMs, fetchImpl })
    const effectiveMap = extractEffectiveMap(catalog)
    if (Object.keys(effectiveMap).length === 0) { result.error = 'catalog 无可用倍率'; return result }
    const original = await readFile(profilePath, 'utf8')
    const rewrite = rewriteNameSuffixes(original, effectiveMap, ['raccoon'])
    if (!rewrite.ok) { result.error = rewrite.error; return result }
    if (!rewrite.changed) { result.ok = true; return result } // 无差异，绝不写盘（防 HMR 循环）
    const newText = rewrite.lines.join(rewrite.eol)
    // 结构自检：raccoon id 集不变 + 顶层条目数不变（只改 name 值，不增删行）。
    const before = parseProviders(original, ['raccoon'])
    const after = parseProviders(newText, ['raccoon'])
    if (!after.ok) throw new Error('structure self-check failed: ' + after.error)
    if (after.topLevelCount !== before.topLevelCount) throw new Error('structure self-check failed: top-level count changed')
    const idsBefore = (before.providers.raccoon?.ids || []).slice().sort().join('\n')
    const idsAfter = (after.providers.raccoon?.ids || []).slice().sort().join('\n')
    if (idsBefore !== idsAfter) throw new Error('structure self-check failed: raccoon id set changed')
    if (dryRun) { result.ok = true; result.changed = true; result.count = rewrite.changes.length; result.changes = rewrite.changes; return result }
    const backup = profilePath + '.bak-multiplier-' + timestamp()
    await writeFile(backup, original, 'utf8')
    const tmp = profilePath + '.tmp-multiplier-' + process.pid
    await writeFile(tmp, newText, 'utf8')
    await rename(tmp, profilePath)
    result.backup = backup
    result.changed = true
    result.count = rewrite.changes.length
    result.changes = rewrite.changes
    result.ok = true
    logger?.info?.('[api-rules] raccoon 倍率刷新完成 ' + result.count + ' 条（备份 ' + backup + '）')
    return result
  } catch (error) {
    result.error = String((error && error.message) || error)
    logger?.warn?.('[api-rules] raccoon 倍率刷新失败（已保留原配置）: ' + result.error)
    return result
  }
}