/**
 * 诊断开关的统一读取口（2026-12-16 新增）。
 *
 * ## 为什么需要它
 *
 * 三个 dump 开关（`API_RULES_ARGS_DIAG` / `API_RULES_SSE_DUMP` / `API_RULES_REQ_DUMP`）
 * 原先只认 `process.env`。但网关跑在 DSH 桌面进程内，进程环境变量在启动时就固定了，
 * 想临时取证必须改桌面端的启动方式（快捷方式、系统环境变量、重启），代价太大——
 * 用户只是想「打开日志看一眼」，不该为此动启动链。
 *
 * 所以这里加一个**文件兜底**：`$DSH_HOME/.api-rules/diag-switch.json`，形如
 *
 *     {
 *       "argsDiag": "D:/tmp/args.jsonl",
 *       "sseDump":  "D:/tmp/sse.jsonl",
 *       "reqDump":  "D:/tmp/req.jsonl"
 *     }
 *
 * 优先级：**环境变量 > 开关文件 > 关闭**。环境变量仍然是最快路径（CI/脚本用），
 * 开关文件给「已经开着桌面端、想临时开日志」的场景用。文件不存在或解析失败一律
 * 视为关闭，绝不因为诊断配置写错而影响正常转发。
 *
 * 读取时机：每次取开关时重新 stat 一次文件，用 mtime+size 做缓存键。这样用户写完
 * 开关文件**不用重启**，下一个请求就生效；而文件没变时不会反复读盘。
 *
 * @module dsh-api-rules/diag-switch
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 环境变量名 → 开关文件里的键名。 */
const ENV_TO_KEY = {
  API_RULES_ARGS_DIAG: 'argsDiag',
  API_RULES_SSE_DUMP: 'sseDump',
  API_RULES_REQ_DUMP: 'reqDump',
}

/** 缓存：{ signature, map }。signature = mtimeMs + ':' + size。 */
let cache = { signature: null, map: null }

/** 开关文件路径（$DSH_HOME/.api-rules/diag-switch.json）。 */
export function diagSwitchPath(env = process.env) {
  const explicit = typeof env['DSH_HOME'] === 'string' ? env['DSH_HOME'].trim() : ''
  const home = explicit !== '' ? explicit : join(homedir(), '.dsh')
  return join(home, '.api-rules', 'diag-switch.json')
}

/** 读开关文件（带 mtime+size 缓存）。任何异常都当成空配置。 */
function readSwitchFile(env) {
  const path = diagSwitchPath(env)
  let signature = null
  try {
    const st = statSync(path)
    signature = String(st.mtimeMs) + ':' + String(st.size)
  } catch {
    // 文件不存在：记一个空签名，避免每个请求都 stat 失败后重读。
    if (cache.signature !== 'missing') cache = { signature: 'missing', map: null }
    return cache.map
  }
  if (signature === cache.signature) return cache.map
  let map = null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed
  } catch { map = null }
  cache = { signature, map }
  return map
}

/**
 * 取一个诊断输出路径。返回 `''` 表示关闭。
 *
 * @param {string} envName 环境变量名（同时决定开关文件里的键）
 * @param {object} [env] 环境变量对象，默认 process.env（便于测试注入）
 * @returns {string} 绝对路径或空串
 */
export function diagPath(envName, env = process.env) {
  const fromEnv = typeof env[envName] === 'string' ? env[envName].trim() : ''
  if (fromEnv !== '') return fromEnv
  const key = ENV_TO_KEY[envName]
  if (key === undefined) return ''
  const map = readSwitchFile(env)
  if (map === null) return ''
  const value = map[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 测试用：清空缓存，让下一次 diagPath 重新读盘。 */
export function resetDiagSwitchCache() {
  cache = { signature: null, map: null }
}
