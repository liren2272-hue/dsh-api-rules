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

const COMPACTION_PACKAGES = new Set([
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
export function disableCompactionEntries(loader, logger) {
  const stopped = []
  if (loader === null || typeof loader !== 'object' || typeof loader.entries !== 'function') return stopped
  let all
  try {
    all = [...loader.entries()]
  } catch (err) {
    safeLog(logger, '[api-rules] 压缩权接管：读取 loader 条目失败，已忽略：' + String(err))
    return stopped
  }
  for (const entry of all) {
    if (!isCompactionName(entryName(entry))) continue
    const id = entryId(entry)
    if (id === undefined) continue
    if (entryDisabled(entry)) {
      stopped.push(id)
      continue
    }
    try {
      const task = loader.update(id, { disabled: true })
      if (task && typeof task.catch === 'function') {
        task.catch((err) => {
          safeLog(logger, '[api-rules] 压缩权接管：停用 ' + id + ' 失败，已忽略：' + String(err))
        })
      }
      stopped.push(id)
    } catch (err) {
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

export function installCompactionLayer(ctx, logger, enabled = true) {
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

    const reported = new Set()
    const sweep = (loader, label) => {
      const stopped = disableCompactionEntries(loader, logger)
      const fresh = stopped.filter((id) => !reported.has(id))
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
        safeLog(logger, '[api-rules] 压缩权接管层跳过：loader 服务不可用')
        return
      }

      sweep(loader, '启动')

      for (const delay of RETRY_DELAYS_MS) {
        try {
          const timer = setTimeout(() => {
            try {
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

    return true
  } catch (err) {
    safeLog(logger, '[api-rules] 压缩权接管层安装失败，已忽略：' + String(err))
    return false
  }
}
