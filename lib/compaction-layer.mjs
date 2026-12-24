/** dsh-api-rules 压缩权归属扩展层：让 bili 独占 compress，禁用宿主自带压缩/剪枝。
 *
 * 这是「尽力而为」的附加层：无论宿主是否提供相应能力、数据形状是否异常，
 * 都不得让 api-rules 的加载或宿主的 config 解析失败。所有入口与回调都自带兜底。
 *
 * 为什么不用 `internal/config` 或 `loader.options.plugins`：
 * 宿主配置树由 cordis-plugin-loader 的 EntryTree 持有（root Include 的 subtree），
 * 行对象只在 `Entry.options` 上，`ctx.on('internal/config')` 拿到的只是「某个 fiber 的 config」，
 * 从来没有 `resolved.plugins` 这种形状；`loader.options` 也只有 `baseUrl`。
 *
 * 因此唯一可靠的入口是 `ctx.loader.entries()` + `loader.update(id, { disabled: true })`。
 * 宿主里同一个包可能出现多份：bundle 层一份、preset 层一份、profile 层一份，
 * 且每份都有各自的 entry id（`<presetId>:compaction:<rowId>` 这种冒号路径），
 * 所以匹配必须按「包名」而不是按「行 id」，否则只停掉其中一份。
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 固定路径文件日志：logger.info 无落盘处，探针直接写盘，重启后据此核对。 */
const PROBE_LOG_PATH = join(homedir(), '.dsh', 'profiles', 'desktop', 'compaction-layer.log')
function flog(message) {
  try {
    appendFileSync(PROBE_LOG_PATH, '[' + new Date().toISOString() + ' pid=' + process.pid + '] ' + message + '\n')
  } catch { /* 日志失败不影响宿主 */ }
}

// DSH 更新后新增的压缩包一并纳入接管：
// - dsh-compaction 是抽象 seam（不占 ctx.compaction），随 basic 一起停用无害。
// 注意：@deepseek-ai/dsh-compaction-image-offload 刻意不列入停用名单——它是 pi-ai 等
// image-capable 路由图片超预算（IMAGE_OFFLOAD_REQUIRED）时唯一的接管者：停用后图片多的
// 会话每轮都以该错误结束、无法自愈（2026-12-15 session-a3aaa02f 事故，167 张图）。
const COMPACTION_PACKAGES = new Set([
  '@deepseek-ai/dsh-compaction',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
])

/** 包名归一化：去掉子路径与版本尾巴，只留包本体名。 */
function packageNameOf(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('@')) {
    const parts = trimmed.split('/')
    return parts.length >= 2 ? parts[0] + '/' + parts[1] : trimmed
  }
  const head = trimmed.split('/')[0]
  return head === '' ? undefined : head
}

/** 某个名字是否属于要接管的压缩包。 */
function isCompactionName(value) {
  const name = packageNameOf(value)
  return name !== undefined && COMPACTION_PACKAGES.has(name)
}

/** 日志也当作不可信设施：info 缺失或抛错都无声吞掉。 */
function safeLog(logger, message) {
  try {
    if (logger && typeof logger.info === 'function') logger.info(message)
  } catch {
    /* 日志失败无所谓 */
  }
}

/** 递归禁用命中的行；group:true 的行递归进 config 数组。不就地改写入参。 */
export function disableCompaction(rows) {
  if (!Array.isArray(rows)) return rows
  return rows.map((row) => {
    if (row === null || typeof row !== 'object') return row
    let name
    try { name = row.name } catch { return row }
    if (isCompactionName(name)) return { ...row, disabled: true }
    try {
      if (row.group === true && Array.isArray(row.config)) return { ...row, config: disableCompaction(row.config) }
    } catch { /* 递归数据异常时保留原行 */ }
    return row
  })
}

/** 本轮是否命中了需要禁用的行（用于决定是否写回）。 */
export function hasCompactionRows(rows) {
  if (!Array.isArray(rows)) return false
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    let name, group, config
    try {
      name = row.name
      group = row.group
      config = row.config
    } catch { continue }
    if (isCompactionName(name)) return true
    if (group === true && Array.isArray(config) && hasCompactionRows(config)) return true
  }
  return false
}

/** 单个 entry 的包名：优先 options.name，退到 options.id。 */
function entryName(entry) {
  try {
    const options = entry?.options
    if (options === null || typeof options !== 'object') return undefined
    return options.name ?? options.id
  } catch {
    return undefined
  }
}

/** 单个 entry 的 id 读取兜底。 */
function entryId(entry) {
  try {
    const id = entry?.id ?? entry?.options?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/** entry 是否已经处于停用状态（宿主 getter 内部会往上找父 entry）。 */
function entryDisabled(entry) {
  try {
    return entry?.disabled === true
  } catch {
    return false
  }
}

/**
 * 在真实 loader 树上停用命中的行：按 id 调 `loader.update(id, { disabled: true })`。
 * `Entry.update` 对已停用的行会 dispose 其 fiber，因此对同一行重复调用是幂等的。
 * 返回被停用的 id 列表（供日志与自测断言）。
 */
let fullDumpDone = false

export function disableCompactionEntries(loader, logger) {
  const stopped = []
  if (loader === null || typeof loader !== 'object' || typeof loader.entries !== 'function') return stopped
  let all
  try {
    all = [...loader.entries()]
  } catch (err) {
    flog('entries() threw: ' + String(err))
    safeLog(logger, '[api-rules] 压缩权接管：读取 loader 条目失败，已忽略：' + String(err))
    return stopped
  }
  if (!fullDumpDone) {
    fullDumpDone = true
    try {
      flog('FULL ENTRIES (' + all.length + '): ' + all.map((e) => entryId(e) + '|' + String(entryName(e) ?? '?') + '|d=' + entryDisabled(e)).join(' ; '))
    } catch (err) {
      flog('FULL ENTRIES dump failed: ' + String(err))
    }
  }
  const suspects = []
  for (const entry of all) {
    try {
      const label = String(entryId(entry) ?? '?') + '|' + String(entryName(entry) ?? '?')
      if (/compact|compaction|pruner/i.test(label)) suspects.push(label + '|d=' + entryDisabled(entry))
    } catch { /* 异常行跳过 */ }
  }
  flog('suspects: ' + (suspects.length ? suspects.join(' ; ') : '(none)'))
  for (const entry of all) {
    if (!isCompactionName(entryName(entry))) continue
    const id = entryId(entry)
    if (id === undefined) continue
    if (entryDisabled(entry)) {
      flog('already disabled: ' + id)
      stopped.push(id)
      continue
    }
    try {
      const task = loader.update(id, { disabled: true })
      if (task && typeof task.catch === 'function') {
        task.catch((err) => {
          flog('disable ' + id + ' REJECTED: ' + String(err))
          safeLog(logger, '[api-rules] 压缩权接管：停用 ' + id + ' 失败，已忽略：' + String(err))
        })
      }
      flog('disable issued: ' + id + ' (entryName=' + String(entryName(entry)) + ')')
      stopped.push(id)
    } catch (err) {
      flog('disable ' + id + ' THREW: ' + String(err))
      safeLog(logger, '[api-rules] 压缩权接管：停用 ' + id + ' 失败，已忽略：' + String(err))
    }
  }
  return stopped
}

/**
 * 把压缩权接管层装进 api-rules 的 ctx。任何异常都被吞掉并记日志，绝不影响宿主。
 *
 * 重复尝试的原因：preset 是异步注册的（`ctx.agentPresets.register` 之后才 mount 出新的
 * subtree），api-rules 的 apply 跑完时 preset 内的 compaction 行可能还不存在。
 * 所以除了启动时扫一遍，还在每次 `internal/config` 解析后补扫，并在启动后按
 * RETRY_DELAYS_MS 再扫几次；全部幂等，代价可以忽略。
 */
const RETRY_DELAYS_MS = [1500, 5000, 15000, 30000]

/**
 * 包装 preset 注册表：runtime 注册的 preset 定义里若带压缩包行，注册前就禁用。
 * 这是 bili gate（bili-NO2DZWOB.js registerCompactionDisable）的同构做法：loader 扫
 * 只看得到 include 级条目，preset 子树（冒号路径 id）看不见，注册时改写是唯一入口。
 * 覆盖「新对话也冒 compact 红行」的运行时注册路径；已构建完的实例（如旧会话的活 agent）
 * 不在此覆盖范围内——那是既有事实，只能等会话结束或宿主重估。
 */
const PRESET_REGISTER_WRAP_MARK = Symbol.for('apiRulesPresetRegisterWrapped')

function wrapPresetRegistry(ctx, logger) {
  let registry
  try {
    registry = ctx?.agentPresets
  } catch {
    registry = undefined
  }
  if (registry === undefined && typeof ctx?.get === 'function') {
    try {
      const candidate = ctx.get('agentPresets')
      if (candidate !== null && typeof candidate === 'object') registry = candidate
    } catch { /* 服务不可用 */ }
  }
  if (registry === null || typeof registry !== 'object' || typeof registry.register !== 'function') {
    flog('preset registry unavailable — runtime registration not wrapped')
    return false
  }
  if (registry[PRESET_REGISTER_WRAP_MARK] === true) return true
  const original = registry.register
  registry.register = (definition) => {
    try {
      if (definition !== null && typeof definition === 'object' && Array.isArray(definition.plugins) && hasCompactionRows(definition.plugins)) {
        flog('preset register wrapped: disabling compaction rows in preset ' + String(definition.id ?? '?'))
        safeLog(logger, '[api-rules] 压缩权接管：preset ' + String(definition.id ?? '?') + ' 注册时已禁用压缩行')
        definition = { ...definition, plugins: disableCompaction(definition.plugins) }
      }
    } catch (err) {
      flog('register wrapper threw: ' + String(err))
    }
    return original.call(registry, definition)
  }
  registry[PRESET_REGISTER_WRAP_MARK] = true
  flog('preset registry register wrapped')
  return true
}

export function installCompactionLayer(ctx, logger, enabled = true) {
  flog('installCompactionLayer called, enabled=' + enabled + ', ctx.inject=' + String(typeof ctx?.inject))
  try {
    if (enabled === false) {
      safeLog(logger, '[api-rules] 压缩权接管层已关闭（disableDshCompaction: false）')
      return false
    }
    if (ctx === null || typeof ctx !== 'object') {
      safeLog(logger, '[api-rules] 压缩权接管层跳过：ctx 不可用')
      return false
    }
    if (typeof ctx.inject !== 'function') {
      safeLog(logger, '[api-rules] 压缩权接管层跳过：ctx.inject 不可用')
      return false
    }

    wrapPresetRegistry(ctx, logger)

    const reported = new Set()
    const sweep = (loader, label) => {
      let stopped = []
      try {
        stopped = disableCompactionEntries(loader, logger)
      } catch (err) {
        flog('sweep(' + label + ') threw: ' + String(err))
      }
      const fresh = stopped.filter((id) => !reported.has(id))
      flog('sweep(' + label + '): stopped=' + stopped.length + ' fresh=[' + fresh.join(', ') + ']')
      if (fresh.length > 0) {
        for (const id of fresh) reported.add(id)
        safeLog(
          logger,
          '[api-rules] 压缩权接管（' + label + '）：已停用宿主自带压缩/剪枝行 ' + fresh.join(', ') + '，由 bili 独占 compress',
        )
      }
    }

    ctx.inject(['loader'], (loaderCtx) => {
      let loader
      try {
        loader = loaderCtx?.get?.('loader') ?? loaderCtx?.loader
      } catch (err) {
        safeLog(logger, '[api-rules] 压缩权接管：取 loader 服务失败，已忽略：' + String(err))
        return
      }
      if (loader === null || typeof loader !== 'object') {
        flog('loader service unavailable (inject callback)')
        safeLog(logger, '[api-rules] 压缩权接管层跳过：loader 服务不可用')
        return
      }

      sweep(loader, '启动')

      for (const delay of RETRY_DELAYS_MS) {
        try {
          const timer = setTimeout(() => {
            try {
              wrapPresetRegistry(ctx, logger)
              sweep(loader, delay + 'ms')
            } catch (err) {
              safeLog(logger, '[api-rules] 压缩权接管补扫失败，已忽略：' + String(err))
            }
          }, delay)
          if (timer && typeof timer.unref === 'function') timer.unref()
        } catch { /* 定时器不可用就放弃补扫 */ }
      }

      try {
        if (typeof ctx.on === 'function') {
          ctx.on('internal/config', (_fiber, next) => {
            const resolved = typeof next === 'function' ? next() : undefined
            try {
              sweep(loader, 'config')
            } catch (err) {
              safeLog(logger, '[api-rules] 压缩权接管 config 钩子失败，已忽略：' + String(err))
            }
            return resolved
          })
        }
      } catch (err) {
        safeLog(logger, '[api-rules] 压缩权接管：注册 config 钩子失败，已忽略：' + String(err))
      }
    })

    // 兜底：若 'loader' 服务名不对导致 inject 回调始终不触发，这里直接用 ctx.loader 扫一遍
    try {
      const direct = ctx.loader ?? (typeof ctx.get === 'function' ? ctx.get('loader') : undefined)
      if (direct !== null && typeof direct === 'object' && typeof direct.entries === 'function') {
        sweep(direct, 'direct')
      } else {
        flog('direct loader unavailable: ctx.loader=' + String(typeof ctx.loader) + ' ctx.get=' + String(typeof ctx.get))
      }
    } catch (err) {
      flog('direct loader probe failed: ' + String(err))
    }

    return true
  } catch (err) {
    flog('installCompactionLayer FAILED: ' + String(err))
    safeLog(logger, '[api-rules] 压缩权接管层安装失败，已忽略：' + String(err))
    return false
  }
}
