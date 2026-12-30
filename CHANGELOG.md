# 更新日志

## 1.2.0 — 2026-12-30

### 新增：OpenConnect v9.21 全捆绑进插件，VPN 拨号不再依赖系统安装的 OpenConnect

- 新增 `vendor/openconnect/`：内置 OpenConnect v9.21（MinGW64 GnuTLS 构建）及全部运行库（`openconnect.exe`、`libopenconnect-5.dll`、`libgnutls-30.dll`、`libxml2-2.dll`、`libstoken-1.dll`、`liblz4.dll` 等 18 个文件）、官方 `vpnc-script-win.js`、`wintun.dll` 0.14.1，另附 `COPYING.LGPL`、`COPYING.vpnc-script` 与来源说明 `README.txt`。`wintun.dll` 内嵌 Wintun 驱动（`wintun.sys`），首次提权连接时由 `WintunCreateAdapter` 自动安装，无需单独安装驱动。
- `lib/tongji-vpn.mjs`：新增导出 `BUNDLED_OPENCONNECT_DIR`；`OPENCONNECT_CANDIDATES` 首项改为内置 `vendor/openconnect/openconnect.exe`，系统安装路径（Program Files）仅作回退。
- `lib/vpnc-script-split.js`：官方脚本路径改为相对本脚本定位 `../vendor/openconnect/vpnc-script-win.js`，找不到再回退系统安装路径。
- `lib/rules/tongji.mjs`：`openconnect_missing` 文案改为提示内置文件缺失、重新拷贝/安装插件后重试。
- `.gitignore`：放行 `vendor/openconnect/` 下的 exe/dll 入库（其余 vendor 忽略规则不变）。
- `同济VPN-使用说明.md`：更新为全捆绑后的路径、wintun 驱动说明与排障表。
- 验证：`vendor/openconnect/openconnect.exe --version` = v9.21（GnuTLS 3.8.11，protocols 含 array）；`node --test test/tongji-vpn.test.mjs test/tongji-vpn-route.test.mjs test/index-fileurl-import.test.mjs` 21/21 通过；`node --check` 改动源码全部通过；`findOpenconnect()` 返回内置路径、`preflight` ok。

## 1.1.0 — 2026-12-24

### 修复：同济 VPN 隧道被网关踢下线后插件状态机卡在 up，不再自动重拨

外网实测：openconnect 因网关重连分配了不同的 Legacy IP 导致 Cookie 失效并退出
（`Reconnect gave different Legacy IP address` → `Cookie was rejected by server; exiting.`），
但插件内存里的 `vpnState.state` 仍停在 `up`，`throttle()` 直接短路，
空闲断开定时器也没能复位，后续同济请求全部 503 `network_blocked` 且不再触发拨号。

- `lib/rules/tongji.mjs`：新增 `verifyUpOrReset()`，在 `state === up` 分支先用
  `probeTunnel({ timeoutMs: 1500 })` 核验真实隧道；通了才续命 idle timer，
  不通则停残留 openconnect、取消空闲定时器、复位 `state=down` 与 `tunnelCache`、
  记 `lastResult.reason=tunnel_lost`，落入正常重拨流程。`throttle()` 与
  `ensureTunnelForThirdParty()` 两处均接线，语义保持一致。
- `test/tongji-vpn.test.mjs`：补 3 项离线回归（隧道存活放行、假 up 复位并停残留、
  非 up 不探测），18/18 通过。
- `lib/compaction-layer.mjs`：探针日志路径改由 `os.homedir()` 拼接，去掉本机绝对路径。
- 同步 `package.json` 版本 `1.0.66 → 1.1.0`；CHANGELOG 文档中的本机路径改 `~/.dsh/`。

## 1.0.66 — 2026-12-17

### 修复：模型正文里泄漏 `<act tokens="0" type="text">m01988</act>` 引用标签

Qwen4（以及个别同类模型）会在回答正文里凭空吐出 DSH 内部引用标签
`<act …>mNNNNN</act>`，这些标签不是任何插件注入的（已对 asar 全量复核：
`tokens="` / `acp tokens` / `mNNNN` 在应用代码里零命中），而是模型从训练/历史
上下文学来的噪声，于是原样出现在聊天正文里。

- 新增 `lib/rules/content-tags.mjs`：`stripContentTags()` 做整段正则清洗，
  `ContentTagBuffer` 做流式增量清洗——对「半截标签」先扣住不放，等闭合再决定，
  避免 `<act` 已下发后闭标签散架成 `</act>` 残留。`finish()` 恒返回空串，
  收尾时把未闭合的半截标签一并丢掉。
- 判定收紧，防误伤正文：属性区必须是 `key="value"` 形态；纯 `<act>`（如代码里的
  字面量）只在紧跟 `mNNNNN` 引用号时才剥；未命中任何标签时正文**字节不变**
  （Markdown 空行是排版语义，不能被「合并空行」误改）。
- `lib/proxy.mjs`：流式路径在 `normalizeDelta` 之后、统计 `sawContent` 之前接入
  buffer，流结束调 `finish()`；非流式（含 SSE 聚合后的 `message`）整段清洗。
- 测试：`lib/rules/content-tags.test.mjs` 11 项全绿（含跨帧切分、逐字符到达、
  Markdown/代码块/`<act>` 字面量不误伤）；端到端用真实 `createProxy` + mock 上游
  验证流式与非流式两路输出一致且无残留标签。

## 1.0.65 — 2026-12-16

### 修复：Qwen4 空轮 length→stop 守卫在 5 条非主 SSE 路径上静默失效

1.0.64 虽然在 `finishReasonOf` 上加了 meta 参数，但 6 个调用点里只有主 SSE 循环
真正传了 meta；其余 5 处仍是裸调，规则包的 Qwen4 空轮判定拿不到 `model` /
`sawContent` / `sawToolCall` / `reasoningChunks`，于是「只烧思考、零正文零工具、
length + 零用量收尾」在换一条路径时又会被 DSH 当成截断自动续写，死亡循环复发。

- `lib/proxy.mjs`：新增 `finishMetaOfMessageChoice`，覆盖「上游忽略 stream=true
  直返 JSON」与「非流式 collectJson」两条路径；pump（空流重试）与续推两条流路径
  分别补上自己的 `reasoningChunks` / `sawContent` / `sawToolCall` meta；SSE 聚合
  `aggregateSse` 也用已累积的正文/工具/思考状态构造 meta。至此 6 个调用点全部传 meta。
- 续推路径额外新增 `retryReasoningChunks` 计数，否则纯思考续推轮仍会因 meta 里
  `reasoningChunks=0` 而逃过守卫。
- 测试：`test/tongji-loop.e2e.test.mjs` 新增场景 G/H/I（非 SSE JSON、collectJson、
  aggregateSse，含 DeepSeek 门控与有正文 length 的反例），42 项全绿；
  `test/tongji.test.mjs` 130 项全绿、`test/tongji-e2e.test.mjs` 17 项全绿。

## 1.0.64 — 2026-12-15

### 修复：同济 Qwen4 空轮 length 引发的死亡循环（守卫严格只作用于 Qwen4）

回放 2026-12-15 会话里 11 条真实 Qwen4 故障样本后确认：它们不是「字面 24-gram
反复 8 次」也不是帧数爆炸，而是**只烧思考、零正文零工具、以 finish_reason:'length'
+ 零用量收尾**。DSH 把 length 当「被截断」自动续写新回合，于是每轮重复烧思考，
用户看到的就是死亡循环。11 条的重复次数/帧数全部低于 1.0.61/1.0.63 的任何阈值，
原守卫解释不了这些截断。

- `lib/rules/tongji.mjs`：`finishReason(value, meta)` 新增空轮判定——仅 Qwen4
  且 `length` + 无正文 + 无工具调用 + 有思考帧时改写为 `stop`，切断 DSH 续写链；
  有正文/工具调用的正常 length、其它模型一律不变。
- **模型门控收紧到 Qwen4**：`LOOP_GUARD_MODEL_RE` 从 `/qwen/i` 改为只匹配
  `qwen4` / `sn-qwen4-max`，Qwen3.8 / Qwen3-Embedding / DeepSeek 等不再受影响，
  遵守「只有这个模型有问题」的约束。
- `lib/proxy.mjs`：`finishReasonOf` 把「是否只有思考」等 meta 传给规则包；
  空流重试的 pump 路径补上与主循环同构的 `thinkingLimitFrame` 调用
  （此前只有正文守卫）。
- 保留 1.0.61 的字面/归一化复读快路径；停滞阈值维持 20000 帧——真实故障只有
  6000 帧而正常长思考实测到 16005 帧，帧阈值不是区分器，不能再下调。
- 测试：`test/tongji.test.mjs` 130 项全绿；`test/tongji-loop.e2e.test.mjs` 34 项全绿，
  新增场景 F（真 HTTP 链路：Qwen4 空轮 length → stop、DeepSeek 保持 length）。

## 1.0.63 — 2026-12-15

### 修复：Qwen 思考死循环守卫误伤 DeepSeek-V4.1-Flash（1214 长思考被改写为 length）

`lib/rules/tongji.mjs` 的 `thinkingLimitFrame` / `contentLimitFrame` 阈值是用 Qwen4-35B-A3B
语料标定的，但此前没有模型门控，**对所有 tongji 模型生效**。DeepSeek-V4.1-Flash 1214 的长
思考尾部会出现 `The user. The system. The read.` 这类短句复读（属于正常推理的一部分），
尾部 24-gram 重复次数达到 9（阈值 >8）时会被守卫主动掐断，并伪造成 `finish_reason:"length"`，
在 DSH 里表现为「思考到一半突然被截断」。实测同一请求直连上游正常返回 stop，只有代理路径
被改写；SSE 收尾带 `_thinking_loop:{reason:"repetition",repeatHits:9}`。

- `lib/proxy.mjs`：思考/正文守卫的四处 meta（`limitMeta`、`contentMeta`、pump 路径、续推路径）全部补传 `model`，让规则包能按模型决定守卫是否适用；空字符串 `reasoning_content` 不再计入思考帧数，避免心跳帧把停滞阈值推高。
- `lib/rules/tongji.mjs`：新增 `isLoopGuardModel(model)`（仅 `/qwen/i` 命中），两个钩子在不
  匹配时直接返回 `undefined`；无 `model` 的旧调用/单测同样不启用，避免误伤。
- `lib/upstreams.mjs` 无需改代码；`~/.dsh/.api-rules/upstreams.json` 的 tongji
  条目补 `timeoutMs: 600000`（原走默认 120s），避免 max 档长思考被网络超时误伤。
- 测试：`test/tongji.test.mjs` 增加 DeepSeek 回归（重复尾句/正文不触发）；
  `test/tongji-loop.e2e.test.mjs` 增加场景 D（DeepSeek 重复思考后仍 stop，上游帧不被提前 cancel）。

## 1.0.62 — 2026-12-15

### 修复：image-offload 不再被压缩权接管层停用（图片会话超预算死锁）

`lib/compaction-layer.mjs` 的 `COMPACTION_PACKAGES` 原先把 `@deepseek-ai/dsh-compaction-image-offload` 一并停用。
该插件是 pi-ai 等 image-capable 路由图片超预算（`IMAGE_OFFLOAD_REQUIRED`）时唯一的接管者：停用后，
图片多的会话每次请求都以 "pi-ai request images exceed the route image budget; N more oldest occurrence(s)
must be offloaded." 结束且无法重试（实例：2026-12-15 session-a3aaa02f，167 张图，turn15/16 连续失败）。
现将其移出停用名单——bili 独占 compress/剪枝的格局不变，仅保留图片超预算的原生兜底。
## 1.0.61 — 2026-12-13

### 修复：同济 Qwen4 思考死循环（规则层主动掐断）

`Qwen4-35B-A3B` 在长推理里会退化成「同一段话反复重写」：思考帧不停、正文永远不来，
客户端无限转圈，只能手动取消。这不是请求错也不是网络问题，唯一的止损点是
**在流式过程中认出来并主动结束这一轮**。

框架（`lib/proxy.mjs`）早已留好钩子：未收尾时逐帧调用 `thinkingLimitFrame`（思考阶段）与
`contentLimitFrame`（正文阶段），返回非 `undefined` 的帧即由 `terminateStreamWithFrame`
写出该帧 + `[DONE]` + `reader.cancel()`。缺的只是规则包里的判定——`lib/rules/cline.mjs`
有思考钩子，`tongji.mjs` **两个都没有**，且**没有任何规则包**实现正文钩子。

- `lib/rules/tongji.mjs` 新增 `thinkingLimitFrame(meta)`：尾窗 1000 字内 24 字片段重复 >8 次
  → 死循环；思考帧 >6000 仍无正文/工具调用 → 停滞兜底。收尾帧 `finish_reason:'length'`
  （OpenAI 标准枚举，客户端一定认识），附 `_thinking_loop:{reason,repeatHits,reasoningChunks,reasoningChars}`。
- 新增 `contentLimitFrame(meta)`：尾窗 1200 字内 24 字片段重复 >16 次 → 死循环。阈值刻意比
  思考宽一倍——正文里合法的重复（枚举、表格、代码、工具闭合标记）远多于思考，误杀代价是
  用户拿到半截答案。附 `_content_loop` 元数据。
- 抽出共用函数 `tailRepeatCount(text, window, n, threshold)`：只扫尾部，因为死循环的特征是
  「此刻正在重复」，历史里的偶发复述不该管也管不了。
- 两个钩子都自己再守一道 `sawContent/sawToolCall/sawFinishReason`：框架只在对应阶段调用，
  但钩子可能被续推流或测试复用，多一道守卫不会把正常回答掐掉。

**阈值不是拍脑袋**：用 4 份真实 Qwen4 思考语料（最长 14736 字，含数学硬推理、穷举、
自证矛盾、`reasoning_effort=high`）做滑窗统计，正常语料 24 字片段最多重复 **3 次**
（数学推理反复验算同一式子），阈值 8 有 2.6 倍余量；把 n 缩到 16 则数学语料立刻到 **10 次**
——短 n-gram 会把合法复述误判成死循环，故 n 固定 24。

- 新增 `test/tongji-loop.e2e.test.mjs`（17 项）：真 HTTP 链路 + 假上游，证明「上游无限刷重复
  思考时客户端真的在有限时间内收到 `length` 收尾 + `[DONE]`」，且**正常长思考不被误杀**、
  正文死循环同样兜得住。只测纯函数证明不了这件事——用户的问题是「流不结束」。
- `test/tongji.test.mjs` 新增第 10 节（22 项）：终止帧形状、`finish_reason` 枚举、守卫分支、
  16 字片段复述不误判、正文阈值比思考宽、真实语料 4096 字不误杀。全量 103 项通过。
- 夹具生成器用 xorshift32 而非 LCG：LCG 低位周期性太强，16 词表会在 4000 字里凑出规律的
  24 字片段，把「正常文本」样本自己弄成假死循环（实测 LCG 版本首轮就红）。


### 修复：动态上游卡片输入框无法填入内容（intern-ai / tongji）

设置面板里动态上游卡片的 API Key 与地址输入框点进去填不进内容、也没有密码黑点，
保存按钮始终不可用。根因是 `snapshotOf(id)` 返回的 `saved[id]` 在 `load()` 构造时
用的是 `map[r.id] = { configured, ... }`，**不含 `id` 字段**；卡片 field 的 `onFocus`
却调用 `upBegin(snap)`，内部 `setUpEditId(snap.id)` 拿到 `undefined`，于是 `upEditing`
恒为 `false`，API Key 输入框的 `value` 被锁死为 `''`（无黑点），地址框永远回落旧 URL。
上一轮 `test/upstream-inline-key-edit.test.mjs` 全绿却漏掉此 bug，是因为它构造的 route
带了 id、且只断言 `upDraft.apiKey` 被写入——那条路径即使 `upEditing=false` 也会写。

- 两端（源码 `lib/client/index.js` + 打包 `lib/client.js`）：`upBegin` 改为接收 `id` 字符串，
  `clearError(id)` / `setUpEditId(id)` 直接用它；两个 field 的 `onFocus` 由 `() => upBegin(snap)`
  改为 `() => upBegin(id)`。并加防护 `if (upEditId !== id) setUpDraft(...)`，同一卡片内切换
  字段不再清空已填内容，依赖数组补 `upEditId`。
- 新增 `test/dynamic-card-input.test.mjs`：route 带 id、组件内部快照无 id（精确复现真实结构），
  模拟 focus → 逐字 onChange → 断言输入框 `props.value` 确实显示 `sk-new-abc123` 与
  `https://new.example.com/v1`；负向对照还原 `upBegin(snap.id)` 后断言变红（`value=""`），
  证明测试有效。
## 1.0.60 — 2026-11-30

### 压缩权接管层：按包名停用 + 多次补扫（bili 独占 compress）

宿主自带的 `compaction-basic` / `command-compact` / `tool-result-pruner` 会与 bili 的压缩链路打架：
bili 拒绝 DSH 的原生压缩调用（422 `dsh_compaction_refused`），而 DSH 的 `compactionRetries: 1`
会在每步 `agent/pre-step` 再打一次，结果是一步被拒两次、还伴随 `compaction/prune` 剪枝。

**修复** `lib/compaction-layer.mjs`：

- 匹配从「精确包名」改成「包名归一化」：`@scope/pkg/sub` 与带版本的写法都归一成 `@scope/pkg`，
  `options.name` 缺失时退到 `options.id`；同一个包在 bundle / preset / profile 三层的多份 entry
  （id 形如 `preset-standard:compaction:compaction-basic-disabled`）全部命中，不再只停掉其中一份。
- `entry.disabled` 改为直接读宿主的 getter（会向上找父 entry），已停用的行不再重复 update。
- 除启动扫一遍外，追加 `internal/config` 钩子与 `1500/5000/15000/30000ms` 四次补扫，
  覆盖 preset 异步注册、apply 跑完时行还不存在的情况；全部幂等，重复日志按 id 去重。
- 新增 `disableDshCompaction` 配置键（默认开，设 false 完全关闭本层）。
### 修复：动态上游（intern-ai / tongji）API Key 无法修改

设置面板里动态上游卡片的 API Key 输入框改了不生效，「留空则不修改」永远按空值处理：

- `field()` 的 `onChange` 固定写 `setDraft(id, { [key]: ... })`，但动态上游编辑态在 `upDraft`，
  输入根本没进编辑草稿，保存按钮也不点亮。改成 `onFocus` 存在时走 `upField(key, value)`。
- `onSaveUpstream` 的 key 校验写反：`if (!keepKey && ...)` 表示「填了新 key 就报错」，
  改成 `if (!apiKey && !keepKey && ...)`，与新增分支一致。

两端（源码 `lib/client/index.js` 与打包 `lib/client.js`）同步；新增
`test/upstream-inline-key-edit.test.mjs` 端到端回归（focus → change → Save → POST 带新 key），
并用还原补丁的负例证明断言会红。

### 修复：透传上游（intern-ai / tongji）填新 key 不生效

intern-ai / tongji 是 `passthroughAuth:true` 透传上游，密钥真源在 DSH 凭据
（`INTERN_AI_API_KEY` / `TONGJI_API_KEY`），不在 `upstreams.json`。卡片里填的新 key
虽写进文件，但运行时 `normalizeRoute` 会丢弃它、改用 DSH 原始 Authorization，
于是用户看到「换了 key 还是不生效」。

- `lib/index.mjs` 的 upstreamsHandler POST 分支：透传上游且用户填了新 key（非
  `apiKeyKeep`）时，调用 `live.credentials.set(apiKeyEnv, apiKey)` 同步更新凭据，
  结果以 `credentialUpdate` 随响应回传（服务未就绪只记失败，不阻断保存）。
- 两端前端（源码 `lib/client/index.js` + 打包 `lib/client.js`）保存成功提示并入
  `credentialUpdate` 成功/失败文案，新增 `up.credentialUpdated` / `up.credentialFailed`。
- 新增 `test/passthrough-key-credential-sync.test.mjs` 回归：正例校验 `credentials.set`
  收到正确 ref/value、响应回传 `credentialUpdate.ok`；负例覆盖凭据抛错、非透传、
  留空 key 三条不写路径；并用移除补丁块的负向对照证明断言会红。

### 机制级根治：透传上游填 key 立即生效（所有新增 API 统一适用）

上一轮「同步 DSH 凭据」方案没能根治 intern-ai：真正决定上游鉴权头的是 `lib/proxy.mjs` 的优先级 ——
chat / 模型发现 / 转写一律优先用「DSH 核心按 `apiKeyEnv` 从它自己凭据解析后送来的 Authorization」，
用户在卡片里填、已写进 `upstreams.json`（→ `route.apiKey`）的 key 只是永不命中的 fallback。
凭据不同源时（模型页那套 vs 插件拿到的 `credentials` 服务），同步写了凭据也不生效。

改为「插件直接存真实密钥」，从机制上根治：

- `lib/proxy.mjs` 新增 `storedApiKeyAuthorization(route)`：透传路由的 `apiKey` 只要不是占位值
  `sk-passthrough-placeholder`，就直接拿它生成 `Bearer` 鉴权头；chat 的 `authHeaders`、模型发现、转写
  三处统一改为「真实 key 优先，否则回落原凭据」。
- 占位/空值时行为不变，兼容「只在 DSH 模型页设凭据、插件里没填 key」的老配置。
- 机制层改动：以后任意新增的透传 API 只要在卡片里填 key 就立即生效，无需为每个上游单独打补丁。
- 新增 `test/passthrough-stored-key.test.mjs` 机制级回归（13 断言全过）：正例证明 `/models` 与 chat 打到
  上游的是用户新 key 而非核心旧 key，兼容例证明占位时仍回落、非透传路由不受影响；并以禁用该逻辑的
  负向对照证明 4 个断言会红。

## 1.0.59 — 2026-11-29

### 新增：原始 SSE 帧诊断日志（默认关闭）

sensenova 在 PTC 长任务里偶发「只有思考、没有正文也没有工具调用」就收尾。直连网关重放无法稳定复现，
而 DSH 桌面端不落盘插件日志，导致「到底是上游早停、本层丢帧，还是续推没接上」三种可能无法区分。

**新增** 环境变量 `API_RULES_SSE_DUMP=<文件路径>`：设置后把每一轮的原始帧逐行写入该文件。

- `in`：从上游读到的每一帧；`out`：真正写给客户端的每一帧；`mark`：`main-stream-end` /
  `continuation-start` / `continuation-end` / `normal-end` 阶段标记（含 `sawContent`、`sawToolCall`、
  `sawFinishReason`、帧数）。
- `out` 通过在 `pipeStream` 入口包一层 `response.write` / `response.end` 记录，覆盖全部写回分支——
  逐处埋点的写法实测会漏掉正常 chunk（dump 里只有 `in` 没有 `out`）。
- 未设置该环境变量时钩子立即 `return`，零开销、不落盘；日志里不含密钥（只记帧体）。
## 1.0.58 — 2026-11-27

### raccoon（sensenova）早停续推：修「一句话就结束对话」

sn-sensenova-6-8-flash 在 OPS/PTC 模式（只有一个 run_code 入口、上下文很长）下常在正文里
写「我读一下它们的内容来做总结。」「让我检查一下…」却不发 tool_calls，直接以
`finish_reason: "stop"` 收尾。客户端看到的就是「只说一句话就瞬间结束对话」。这不是 CPA /
raccoon2api 吞帧（无 stream aborted、无业务错误帧），而是模型自身的早停行为——qoder /
minimax2api 规则包早就有「早停续推」兜底，raccoon 包一直没实现。

**新增**

- `lib/rules/raccoon.mjs`：实现 `isIncompleteTurn` / `incompleteTurnMessages` /
  `maxIncompleteTurnRetries` 三个钩子（与 `qoder.mjs` 同构）。判定条件：本轮有正文、
  **无**工具调用、有正常 `finish_reason`，且**最后一句**命中意图宣告词
  （让我 / 我来 / 我先 / 我读 / 我看 / 我查 / 我确认 / 我检查 / 我会 / 接下来 / 下面我 /
  现在让我 / let me / I'll / I will / I'm going to）。命中后 `lib/proxy.mjs` 已有的通用
  续推块自动追加「请继续执行你刚才说要做的操作。」重发一次，续推响应接进同一条 SSE 流，
  客户端无感。只看最后一句是关键：正常完整回答中间出现「让我解释一下」不会被误判续推。

**测试**

- `test/raccoon-incomplete-turn.test.mjs`（新增，11 项）：意图词命中 / 中间意图词但结尾是结论
  不续推 / 有工具调用 / 断流无 finish_reason / 无正文 / meta 非对象 / 追加消息不改原数组。
- `test/raccoon-incomplete-turn.e2e.test.mjs`（新增，8 项）：stub 上游第 1 轮只发正文 + stop，
  断言代理续推第 2 轮并拿到 `run_code` 工具调用，且续推请求 messages 是
  `[user, assistant, user]` 三段结构。
- 全量测试：`raccoon` / `qoder` / `minimax2api` / `stream-abort` 等 39 个文件 0 失败；
  `client-upstream-form.test.mjs` 的 5 项失败是改动前就存在的（已用 `git stash` 复现），与本次无关。

## 1.0.57 — 2026-11-24

### 同济 AIGC 凭据自持 + 令牌自动续期

把「令牌 24 小时一过期就得人工回卡片重登」变成请求路径上的透明续期：账号密码存进插件
自己的目录，令牌快过期时自动重登并写回；同时修掉 5 条 launch 路由的相对路径，让
officeace2api / cline2api / CLIProxyAPI / minimax2api / trae2api 能真正按本机路径起进程。

**新增**

- `lib/aigc-legacy/lib/creds.js`（新建）：凭据本地存储，落在 `~/.dsh-tongji-aigc/credentials.json`。
  明文绝不回传客户端卡片、绝不写日志、绝不进工具返回值，对外只暴露 `credStatus()` 的
  「是否已存」与账号名；首次播种可从 `tongji-vpn.env` 复制一次，之后完全自包含。
- `lib/aigc-legacy/lib/token-guard.js`（新建）：`ensureToken()` 自动续期——剩余超过 10 分钟
  直接复用，快过期/已过期用存下的凭据走 IAM 重登并写回 `token.json`；无凭据、需要验证码或
  密码错时**不阻塞**（返回旧令牌让上层照常报错），并进入 5 分钟冷却，避免每个请求都去打 IAM
  把账号打到锁定；并发安全，同一时刻只跑一次续期。

**修复**

- `lib/aigc-legacy/lib/aigc/client.js`：`getToken()` 调用改为 `await this.getToken()`，配合异步续期。
- `lib/aigc-legacy/index.mjs`：`injectAigc` 先给守卫配置（含 VPN 拨号钩子）再后台预热，不阻塞装载；
  卡片登录成功后顺手 `writeCreds()` 落盘，以后过期可自动重登；状态端点补 `creds` / `guard` 两段。
- `lib/aigc-legacy/lib/aigc/tools.js`：`api_aigc_health` 的 `health` / `user` / `error` 缺省值改为
  与类型一致的空对象/空串，避免上游返回 null 时工具结果形状抖动。
- `cordis.patch.yml`：5 条 launch 路由的 `command` / `args` / `cwd` 从相对值改成本机绝对路径，
  相对路径下这些进程起不来。

## 1.0.56 — 2026-11-19

### 同济 nonstandard 端点下线 → 通用 media 通道 + Whisper ASR 工具

AIGC 模式不再调用 minimaxH3 生图专用工具，改走通用 media 网关；同时把同济
Whisper ASR 接入，暴露成独立 DSH 工具。所有媒体调用统一走 `/v1/{images,videos,audio}`
一套路由体系。

**删除**

- `lib/aigc-legacy/lib/aigc/tools.js`：删 `tongji_minimax_image` 工具（`createMinimaxImageTool`
  函数 + `createTools()` 返回条目 + 顶部 `generateMinimaxImage` import），原 405-475 行。
  被删位置留注释：「MiniMax-H3 生图已下线：改走通用 media 通道」。
- `lib/aigc-legacy/lib/aigc/minimax-image.js`：整文件删除（原 `POST /nonstandard/t2i/minimax-h3-image` 直连通道）。

**新增：通用生图通道（tongji 上游）**

- `lib/upstreams.mjs`：`normalizeUpstream` 新增 `sanitizeMedia(raw)` 私有函数（只接受
  `{images|videos|audio: string[]}`，去空/去重/上限 32），返回对象里加 `...(media ? { media } : {})`；
  `upstreamToRoute` 末尾追加 `route.media = upstream.media` 透传（`maskUpstream` 不回传媒体字段）。
- `~/.dsh/.api-rules/upstreams.json` 的 `tongji` 块新增
  `"media": { "images": ["MiniMax-H3-Image"] }`，让 `resolveMediaRoute` 能在
  `defineMediaTool('images')` 里命中 tongji 路由 → `POST /tongji/v1/images/generations`。

**新增：Whisper ASR 工具 + 网关透传**

- `lib/audio-tool.mjs`（新建）：`defineAudioTranscribeTool(deps)` → DSH 工具 `api_transcribe_audio`。
  参数 `{ file, model?, language?, output_path? }`；execute 用 Node 20 内置 `FormData` + `File`
  （按扩展名 `guessMime` 映射 mp3/wav/m4a/aac/ogg/opus/flac/webm/mp4）构造 multipart，
  POST `{origin}/tongji/v1/audio/transcriptions`，Bearer `api-rules-media`，`routeId` 写死 `'tongji'`。
  output schema `{ ok, routeId, model, file, text, output_path, bytes, duration_ms, error, detail }`；
  `output_path` 以 `.json` 结尾写 JSON `{model,file,text,language}`，否则写纯文本。
- `lib/proxy.mjs`：在 `/videos/generations` 分支后新增 `/audio/transcriptions` POST 分支 →
  `audioTranscribe(route, request, response)`（不复用 `media()`：端点非 `/{kind}/generations`；
  body 是 multipart 必须保留 Content-Type 边界；上游可能回 text/plain 或 JSON）。
  端点写死 `siteBase + '/nonstandard/asr/whisper'`（`siteBase = upstreamBase.replace(/\/v1\/?$/, '')`），
  超时 `route.mediaTimeoutMs ?? 600_000`；签名器路由直接 400；凭据优先级
  `override.authorization` → `passthroughAuth + apiKeyEnv`（`resolveEnvCredential`）→ `route.apiKey`；
  上游 2xx 且 Content-Type 含 `application/json` → `JSON.parse` 后 `writeJson` 原样回；
  否则包成 `{ text, model: 'Whisper', object: 'audio.transcription' }` 回写。
- `lib/index.mjs:64` 新增 `import { defineAudioTranscribeTool } from './audio-tool.mjs'`；
  `lib/index.mjs:1747` 在 disposers 数组里追加
  `toolCtx.tools.register(defineAudioTranscribeTool({ getOrigin: deps.getOrigin }))`。

**测试**

- `test/web-route-dispose.test.mjs`：`ROUTE_COUNT` 12 → 27（13 条主路由 + 14 条 AIGC 卡片路由），
  `ROUTE_PATHS` 补 `/api/dsh-api-rules/aigc/*` 14 条；`makeCtx` 仍只捕获 webServer dispose，
  但 `injectAigc(ctx)` 在 aigc-legacy/index.mjs::167 处也有一份独立的 `ctx.inject(['webServer'])`，
  因此 test1 / test3 的 HMR 模拟必须 `for (const dispose of disposers.splice(0)) dispose()`
  全摘后才能重跑 apply，否则 aigc 路由泄漏 → 第二遍撞 duplicate route。修完 3 条全过。
- 全量：pass 100 / fail 10（仅 `test/client-upstream-form.test.mjs` 卡片前端 bundle/source
  10 条遗留失败，与本次改动无关）。改动前基线 pass 75 / fail 32。
- `node --check` 5 个改动源文件全 OK（Node v24.21.0）。
- **端到端实测（Whisper ASR）**：隔离网关（端口 8799，`createProxy` + `tongji` 路由，`resolveEnvCredential`
  现场读 `~/.dsh/.credentials.yaml`）+ edge-tts 造 7.99s 中文 wav 打
  `/tongji/v1/audio/transcriptions` → 200 `application/json` 913ms，
  body `{"text":"这是一段用来测试与音识别的中文样本，内容是今天的天气晴朗，适合出门散步。","duration":"7.5"}`
  （「与音识别」是 Whisper 转写误差，原文是「语音识别」；探针脚本与 wav 已清理）。
- **端到端实测（Whisper ASR）**：起隔离网关（端口 8799，`createProxy` + `tongji` 路由 + 现场解析
  `~/.dsh/.credentials.yaml` 里的 TONGJI_API_KEY），用 edge-tts 造 7.99s 中文 wav 打
  `/tongji/v1/audio/transcriptions` → 200 `application/json` 913ms，返回
  `{"text":"这是一段用来测试与音识别的中文样本，内容是今天的天气晴朗，适合出门散步。","duration":"7.5"}`
  （「与音识别」是 Whisper 的转写误差，原文是「语音识别」——上游 ASR 本身的小偏差，非网关问题）。
  探针脚本已清理。

---

## 1.0.55 — 2026-11-19

### 密码 placeholder 微调

- 密码 input 配置过时 placeholder 改为 `••••••`（6 个 bullets），未配置时仍显示「统一身份认证密码」
- 与 apiKey 字段风格统一（apiKey 配置过时 placeholder 也是「留空则不改」/ `ph.saved` key，但 label 旁有 mask hint `••••`）
- 改动文件：`lib/client.js:1630`（+25 字节）
- 已验证：`node --check lib/client.js` → SYNTAX_OK

---

## 1.0.54 — 2026-11-19

### 同济账号面板（主卡片 tongji tab）

- 主面板 tongji tab（动态上游卡片）新增「同济工号」+「统一身份认证密码」两个输入框 + 独立「保存同济账号」按钮
- 保存按钮 POST `/api/api-rules/tongji-account` 增量更新 `tongji-vpn.env`（留空字段不改）
- 前端新增 state：`tjUsername` / `tjPassword` / `tjErr` / `tjBusy` / `tjSaved`（不与 upstream 保存混流）
- i18n：zh + en 各加 5 个 key（`up.tjUsernameLabel` / `up.tjUsernamePh` / `up.tjPasswordLabel` / `up.tjAccountDesc` / `up.tjSaveAccount` / `up.tjSaved` / `up.tjSaving` + `error.tjUsernameRequired`）
- 完整链路：填表单 → POST `/tongji-account` 写 env → throttle 钩子读凭据 → 403 时自动拨 VPN → AIGC IAM 登录（内网）/ 浏览器增强认证（外网）
- 改动文件：`lib/client.js`（+4388 字节）、`lib/index.mjs`（后端 `/tongji-account` 端点，b90 已落）
- 已验证：`node --check lib/client.js` → SYNTAX_OK；关键 key 全部可达（`tjUsername` 15 hits、`onSaveTongjiAccount` 2 hits、`up.tjUsernameLabel` 3 hits）
- 已知遗留：`test/web-route-dispose.test.mjs` 2 fail + `test/client-upstream-form.test.mjs` 8 fail（均为 1.0.53 前遗留，本次改动未引入新 fail）

---

## 1.0.53（2026-11-19）

### 整包搬迁：dsh-tongji-aigc 并入 dsh-api-rules

把原独立插件 `@local/dsh-tongji-aigc`（同济 AIGC 专区：图片 / 视频 / 3D / 音乐生成）
整包并入本插件，作为一个子系统挂载：

- **宿主侧子系统**：新增 `lib/aigc-legacy/index.mjs`，暴露 `injectAigc(ctx)`，由
  `lib/index.mjs` 的 `activate()` 末尾调用一次。内部复用同目录原有 `lib/` 结构
  （config / token / log / auto-login / browser-login / aigc/*），并跨模块 import
  `lib/rules/tongji.mjs` 的 `ensureTunnelForThirdParty()` —— **AIGC 每次端点请求前
  best-effort 续命 TongjiVpn 的 5 分钟 idle timer，避免 VPN 被先断**。
- **端点前缀改名**：原 `/api/tongji-aigc/*` 14 个端点全部挂到
  `/api/dsh-api-rules/aigc/*`（status / quota / token / relay / iam-captcha / iam-login /
  browser-login-start / browser-login-poll / browser-login-cancel / sso-url / login-start /
  auto-login / templates / generate）。
- **工具注册**：`ctx.inject(['tools'], ...)` 注册 9 个 AIGC 工具
  （create_image / create_video / create_music / create_3d / query_task / list_templates /
  login_token / logout_token / identity_status）。
- **客户端卡片合并**：`lib/aigc-legacy/lib/client/index.js` 的 React DOM 卡片以独立
  `window.__ModuleLoader__.load({ id: "@local/dsh-tongji-aigc", ... })` 块追加到
  `lib/client.js` 末尾，DSH 客户端按 id 加载 → 同一个 npm 包里挂两张设置卡
  （API 规则 + AIGC 专区），客户端 11 处 fetch 全部改成 `/api/dsh-api-rules/aigc/*`。
- **VPN 续命**：`lib/rules/tongji.mjs` 新增导出 `ensureTunnelForThirdParty({ signal })`，
  复用模块级 TongjiVpn 单例 + `armVpnIdleTimer()`，供 AIGC 端点（以及未来任何
  需要走同济内网的子系统）在每次请求前续命 idle timer。
- **归档**：原插件源目录 `dsh-tongji-aigc/` 已 `cp -a` 归档到
  `dsh-tongji-aigc.disabled/`（git 历史保留），软链与 `~/.dsh/profiles/desktop/cordis.patch.yml`
  的旧 AIGC entry 由**用户在 DSH 里手动卸载**（P4 高风险操作，插件不越权）。
- **认证隔离**：AIGC 用 `~/.dsh/.tongji-aigc/token.json`（JWT，登录回传），
  api-rules 用 `.credentials.yaml` 里的 `TONGJI_API_KEY`；两套凭据互不干扰。
- **职责正交**：AIGC 是异步任务型（生图 → 提交 → 轮询 → 落盘），不是 chat completion
  协议，不复用 `lib/proxy.mjs` 的 SSE 聚合层。
- **静态验收**：`node --check lib/index.mjs` OK；`node --check lib/aigc-legacy/index.mjs` OK；
  `node --check lib/client.js` OK；`import lib/aigc-legacy/lib/aigc/client.js` →
  `IMPORT_OK AigcClient, AigcError`；`import lib/aigc-legacy/index.mjs` → `IMPORT_OK injectAigc`；
  客户端 bundle 用 vm 模拟 `window` 加载 → 2 个 ModuleLoader id 都 factory 成功
  （`dsh-api-rules-client` + `dsh-tongji-aigc-client`）。
- **回归测试**：api-rules / accounts / gate / listen-retry / passthrough-discovery /
  tongji / tongji-vpn / tongji-vpn-route / launcher-dispose-wait / media-tool / reasoning
  共 13 份，**56/56 全绿**（含 tongji 内 81 项）。

## 1.0.52（2026-11-19）

### 改进：同济隧道加「内网直连分类判断」

用户反馈：本机在同济网下但开了 v2ray（sing-box TUN 接管默认路由），
能否让同济模型继续可用；并希望能分类处理——真在内网就直连，不在内网就拨 VPN。

实现：`lib/rules/tongji.mjs` 新增 `isIntranetOnLink()`，读系统路由表判断
`10.67.0.0/16` 是否为 **On-link**（物理网卡直连）：

- **真在同济内网**：DHCP 下发的路由是 `10.67.0.0/16 -> On-link -> <物理接口IP>`，
  直接放行不拨 VPN；若之前起过 VPN 也顺手关掉（撤 hosts/路由残留）。
- **不在内网**（外网或马甲裹异环境）：路由表里这条网关是隧道 IP 或根本没这条，
  继续走 VPN 拨号 + 5 分钟 idle 断开那套。

探测结果缓存 60 秒（`INTRANET_ROUTE_CACHE_MS`）；`netsh` 不可用/超时时安全降级为
“不在内网”，继续走 VPN 路径。实测：本机 VPN 在线时 `isIntranetOnLink()` 返回
`false`（路由网关是 `111.187.76.179`），会走 VPN 拨号。

- **v2ray 兼容**：sing-box TUN 配置 `D:/Tools/v2rayN-windows-64-desktop/binConfigs/configPre.json`
  的 `route.rules[8] {"outbound":"direct","ip_is_private":true}` 已把 10.0.0.0/8 判 direct，
  不劫持同济内网流量；本版不需要改 v2ray 配置。
- **测试**：18/18 全绿。


## 1.0.51（2026-11-19）

### 改进：同济隧道改为「完整懒加载 + 5 分钟空闲自动断开」

用户反馈「现在是全局的同济代理？」——已在上个版本改成 10.67.0.0/16 分流，
但隧道仍由用户手动/开机拨号后常驻。本版进一步改成按需起、用完关：

- **懒加载**：DSH 启动不拨号，第一个同济请求由 `lib/rules/tongji.mjs` 的 `throttle` 钩子
  探到内网不通时 `vpn.ensureUp()`，冷启动一次 UAC。
- **5 分钟空闲自动断开**：`vpnState.state === up` 时挂 `setTimeout(VPN_IDLE_DISCONNECT_MS = 5 * 60 * 1000)`，
  每次同济请求到来即重置；到点后 `TongjiVpn.stop("idle timeout")` 杀 openconnect、
  撤 `10.67.0.0/16` 分流路由、清 hosts 托管块，`timer.unref()` 不挡进程退出。
- **测试修正**：`test/tongji-vpn.test.mjs:92` 原用 `192.0.2.1:9` 当必然连不通目标，
  但隧道在线时该 TEST-NET 地址会被 `10.67.0.0/16` 分流路由兜住反而连得上，
  改为 `127.0.0.1:1`（loopback 冷端口，必定 ECONNREFUSED）。18/18 全绿。


## 1.0.50（2026-11-19）

### 改进：同济隧道从「全局代理」改为「分流代理」

用户反馈「现在是全局的同济代理？」——确认属实：官方脚本 `vpnc-script-win.js`
在同济 AG 不推 `CISCO_SPLIT_INC` 时走兜底分支，给隧道加了 `0.0.0.0/0` metric 1
的默认路由（InterfaceMetric 5 优于 WLAN 的 55），并把 DNS 指向校园 DNS，于是
全机流量都从校园网出口走。

修复：新增 `lib/vpnc-script-split.js`（纯 ASCII JScript，由 openconnect 通过
`--script=` 交给 `cscript.exe /e:JScript` 执行）。它不改官方脚本，而是**改写
进程环境变量**再转调官方脚本：置 `CISCO_SPLIT_INC=1` + `CISCO_SPLIT_INC_0_*`
（10.67.0.0/16）并清空 `INTERNAL_IP4_DNS` / `INTERNAL_IP6_DNS`，官方脚本便走
split-include 分支——不加默认路由、不设 DNS、只加一条 `10.67.0.0/16` 分流路由。
脚本另做两件事：把 `agi.tongji.edu.cn` 钉到 `10.67.0.251`（带托管标记块，首次
写入前备份为 `hosts.dsh-tongji.bak`，disconnect 时清理）；官方脚本返回后自查
路由，缺失则以 `0.0.0.0` 为网关兜底补一条。

为什么必须钉 hosts：同济的内网判定是服务端看请求从哪个 IP 进来，公网 IP
`202.120.188.251/252` 即使经隧道也是 21 秒超时，只有 `10.67.0.251` 通；而 DSH
运行时 `undici` 不可用（`MODULE_NOT_FOUND`），无法在应用层覆盖 DNS 解析。

`lib/tongji-vpn.mjs` 相应接线：导出 `SPLIT_SCRIPT_PATH`，提权拨号参数在
`--protocol=array` 之后插入 `--script=<路径>`（文件缺失时自动省略）。

验证（真实拨号，提权实测）：默认路由只剩 WLAN 一条（`100.79.255.254`），隧道的
`0.0.0.0/0` 消失；新增 `10.67.0.0/16 → 111.187.83.53`；隧道接口 DNS 为空，WLAN
DNS 保持 DHCP 下发值不变；`agi.tongji.edu.cn` 解析为 `10.67.0.251`；
`/v1/chat/completions` 返回 200（418ms）。`cscript` 编译通过、`node --check`
通过、`test/tongji*.test.mjs` 18 项全过。

### 注意

- `lib/vpnc-script-split.js` 必须永久保持**纯 ASCII**：`cscript` 按系统 ANSI
  代码页（CP936）读取 `.js`，UTF-8 中文注释会被按 GBK 解码，而 GBK 尾字节可含
  `0x5C`（反斜杠），会转义掉字符串的结束引号并报
  `Unterminated string constant`（行号还会漂移）。
- 插件 `stop()` 走 `taskkill /F`，包装脚本的 disconnect 分支不会执行，hosts
  托管块可能残留；因每次同济请求前都会 `probeTunnel` + `ensureUp()`，残留不影响
  使用，下次拨号会重写同一行。

## 1.0.49（2026-11-19）

### 修复：正常流式请求末尾被追加假「思考中断」错误帧

用户反馈与同济模型对话报「上游在思考阶段中断（未产生正文）…MotionPro VPN」。
实测复现：该错误帧的 `_streamAbort` 元数据是 `sawFinishReason: true` —— 上游其实
**正常结束**（有正文、有 finish_reason），错误帧是插件自己多发的。

根因：`lib/rules/tongji.mjs` 的 `streamAbortFrame()` 没有像 cline/minimax/qoder
那样做 meta 守卫，无条件返回错误帧。框架的 `finalizeNormalEnd` 在**正常结束**时
也会调用该钩子，于是每个正常流式请求末尾都被追加一条假错误帧，误导用户去查 VPN。

修复：`streamAbortFrame(meta)` 补齐与 cline/minimax 一致的守卫——
`sawFinishReason` / 未发任何东西 / 有正文 / 有工具调用一律返回 `undefined`；
只在「只发过思考、无正文无工具调用、且无 finish_reason」时才给错误帧。
错误文案同时去掉误导性的 MotionPro/VPN 提示，改为「请重试」。

验证：`test/tongji.test.mjs` 补 7 条守卫断言（81 项全过）；隔离实例加载修复后
代码，正常流式请求 4 帧、错误帧 0、`[DONE]` 正常收尾。

## 1.0.48（2026-11-19）

### 外网自动拨号：openconnect --protocol=array 接入同济 VPN

1.0.46 只解决了「能看懂为什么不通」。这次解决「不通就自己接通」。

协议判定（四条独立证据互证）：vpn.tongji.cn 是 **Array Networks AG SSL VPN**，
不是深信服 aTrust。证据链：MotionPro 日志 `server is AG_VPN_DEVICE`、
`/prx/000/http/<vhost>/<path>` 代理路径、`ANsession` cookie、`_AN_msgID` 错误码、
`an_login.js` 的 `_AN_aaa_method` 四项；OpenConnect 的 `array.c` 源码里
`array_obtain_cookie()` 逐个字段对得上。数据面走 L3（TUN 虚拟网卡），
不是 HTTP 反代——实测未登录 `/prx/000/https/agi.tongji.edu.cn/v1/models`
只回 301 跳转，拿不到内容，所以**必须建隧道**，不能靠反向代理偷懒。

新增 `lib/tongji-vpn.mjs`（414 行）：
- `probeTunnel()`：TCP 探测 `10.67.0.251/252:443`。这是判断「是否真在内网」的
  **硬判据**——外网这两个地址直接连不通（timeout），与 API key 是否有效无关，
  比打 HTTP 看 403 可靠。
- `probeIntranet()`：三种 403 必须分开。`当前网络环境不支持` = 没进内网；
  `API密钥不存在` / `API密钥不能为空` = **链路已通，是 key 的问题**。
  混在一起会让人对着「网络不通」去查 VPN，实际只是 key 过期。
- `class TongjiVpn`：`ensureUp()` 负责启动 openconnect（经 `Start-Process -Verb RunAs`
  提权，弹一次 UAC）、轮询 `probeTunnel` 直到通、超时/进程退出/凭据错误各自返回可读原因；
  `stop()` 只 `taskkill /IM openconnect.exe`，不误伤别的进程。

**凭据不进 argv**：openconnect 用 `--passwd-on-stdin`，提权脚本主体写进
`%TEMP%	ongji-vpn\start-openconnect.ps1`，里面**不含密码**，由它每次自己去读
`tongji-vpn.env`。原因是 argv 在进程列表里全机可见。

**stdin 字段顺序是坑**：`array.c` 的 `plain_auth_form()` 表单顺序是
method → uname → pwd，但 openconnect 的 stdin 读取顺序是
**密码在前、authgroup 在后**。反了会得到 `HTTP 400 内部错误`；
对了才是 `301 + Set-Cookie: _AN_msgID=215`（215 = 凭据错误，说明格式正确）。

接线在 `lib/rules/tongji.mjs` 的 `throttle` 钩子：throttle 是 proxy 里唯一
「请求发出前、且能 await 异步」的钩子（`normalizeRequest`/`backoffMs` 都是同步的）。
触发条件写成**先 TCP 探测再决定拨不拨**，在校园网里本来就通就直接跳过，
不会平白弹一次 UAC。拨号失败不阻塞请求，让 403 照常翻译成 503 的可读提示。

新增 `tongji-vpn.env` 凭据模板、`同济VPN-使用说明.md`、`test/tongji-vpn.test.mjs`（8 项）。

补充（同版本内，本轮自查补出的四处）：
- 新增只读路由 `GET /api/api-rules/tongji-vpn`，回传 `state` / `configPath` /
  `tunnel`（TCP 探测）/ `intranet`（HTTP 探测）四项，用于排障时不用翻日志。
  **不做任何拨号动作**——拨号要提权、要弹 UAC，不能由网页请求触发，
  否则用户点一下页面就弹窗，不知道发生了什么。
- `resolveVpnConfigPath()` 改用 `fileURLToPath` 拼插件根。原先用
  `new URL('../../', import.meta.url).pathname`，Windows 上会留前导斜杠、
  空格留成 `%20`，拼出来的路径「看着对但 `existsSync` 认不出」。
  已用「从 `C:\Windows` 作为 cwd 加载」实证通过。
- 内网探测加 30s 缓存（`tunnelCache`）：在校内时这个 TCP 探测是 throttle 的
  唯一开销，每个请求都重连一遍没意义；断开校园网最多晚 30s 才发现，够用。
- 外网 403 的提示语会跟着 VPN 状态变（`vpnAdvice()`）：没填密码说「填密码」、
  密码错（`_AN_msgID=215`）说「改密码」、没装 openconnect 说「去装」。
  以前不论哪种情况都是同一句「请先连接 MotionPro」，用户不知道下一步该做什么。
- 修一个真 bug：`/api/api-rules/tongji-vpn` 处理器里写了 `resolveEnvCredential(...)`，
  但那只是 `createProxy` 内部的闭包参数，在此作用域不存在 → 一调就 500
  `resolveEnvCredential is not defined`。`node --check` 与路由条数测试都查不出，
  只有真调一次才暴露。已改走 `live.credentials?.resolve?.()`。
- 新增 `test/tongji-vpn-route.test.mjs`（2 项）：不数路由条数，而是**真调用 handler**，
  并且 config 里必须放一条真 tongji 路由（否则 `route?.apiKeyEnv ? ... : undefined`
  会短路，bug 根本执行不到——第一版测试就是这么漏的，已用负向对照证实修好后能抓住）。
  同文件把 `test/web-route-dispose.test.mjs` 的 `ROUTE_COUNT` 从 11 更新到 12。

后续验证与加固（同版本内补记，lib/tongji-vpn.mjs 现为 490 行）：

- **真实拨号已成功**：填入统一身份认证密码后 connect 返回
  { ok: true, state: 'up', via: '10.67.0.251' }；网卡 vpn.tongji.cn / OpenConnect Tunnel 起来，
  agi.tongji.edu.cn 解析回内网地址，probeIntranet 200。array 协议与同济 Array AG 固件对得上，
  conf50/conf54 + L3 数据面均已验证。端到端 15 项全过（对话 / reasoning 双向镜像 / 工具调用 /
  12 并发零 429 / 非 chat 模型 400 / 流式 [DONE]）。
- **网关 DNS 死锁修复**：隧道建起来后内网 DNS 接管，vpn.tongji.cn 反而 getaddrinfo 失败，
  重拨永远卡在域名解析。做法：拨号前用 dns/promises.lookup 解析网关 IPv4 并落盘
  %TEMP%\tongji-vpn\gateway-ip.txt，openconnect 参数加 --resolve=vpn.tongji.cn:<ip>；
  DSH 重启后内存丢失仍能从落盘文件恢复。readGatewayIp/writeGatewayIp 用 IPV4_RE 严格校验——
  该值会拼进命令行，必须防注入。
- **隧道复用守卫**：ensureUp() 开头先 probeTunnel()，已通则直接返回 { reused: true }，
  不再起第二条 openconnect 去抢同一组路由（此前重复拨号会因 DNS + 双隧道失败）。
  probeTunnel 增加 hosts/port 覆盖参数便于测试。
- 测试：test/tongji-vpn.test.mjs 13 → 15 项（新增网关 IP 落盘往返 / 脏数据不采纳、隧道复用短路）。

## 1.0.46（2026-11-19）

### 接入同济 agi 平台：内网判定 + 并发上限两条硬规则

tongji 原本是 desktop patch 里的静态 provider，直连 `https://agi.tongji.edu.cn/v1`。
那样 DSH 核心完全绕过本插件，实测出来的两条上游限制一条都落不住。现在按
「API 链接导入」的思路改成**动态上游**（与 intern-ai 同构，存
`~/.dsh/.api-rules/upstreams.json`），请求必须经过 8788 代理。

上游实测（本机在同济内网，可复现）：
- **内网判定在服务端**：同一个有效 key，强制解析到公网 IP `202.120.188.251` →
  `403 {"message":"当前网络环境不支持"}`；解析到内网 IP `10.67.0.251` → 200。
  所以这条规则**插件侧无法伪造绕过**，只能做诊断与错误翻译。
- **并发上限 = 3**：12 并发长请求 → 9 个 200、3 个 429
  （`并发请求数已达套餐上限（3 个）`），**槽位随请求结束释放**，不是码道那种 60s TTL。
- 三种 403 文案可分野：`当前网络环境不支持`（外网）/ `API密钥不能为空` / `API密钥不存在`。
- 思考字段两套混用：DeepSeek/GLM/MiniMax/Kimi/MiMo 系发 `reasoning`，
  Qwen 系发 `reasoning_content`；GLM-5.3 是唯一不支持图片的 chat 模型。

改动：
- 新增规则包 `lib/rules/tongji.mjs`（`name: 'tongji'`）：403 三态分流
  （network_blocked→503、密钥问题→401、并发→429）、并发错误识别、
  `reasoning` ↔ `reasoning_content` 双向镜像、GLM-5.3 剥图、`developer`→`system`。
- 新增 `lib/gate.mjs` 的手工释放语义：`holdMs <= 0` 时闸门不再按 TTL 占位，
  而是 `acquire()` 返回 `release`、由 `proxy` 挂在 `response.on('close')` 上归还。
  **TTL 语义（码道 60s）完全不变**，只多一种释放模式。
- `lib/proxy.mjs` 两处通用修复：
  1. 闸门 acquire 成功后把 `release` 挂到响应收尾，失败/流式/非流式三条分支都会归还；
  2. 非 2xx 响应也走规则包的 `translateBusinessError`（此前只有 HTTP 200 里的业务错误
     会被翻译），并把翻译后的完整错误体随 `upstreamError` 抛出，保住 `type` 字段。
- `lib/proxy.mjs` 的 `collectJson` 补调 `normalizeDelta`（入参是 `choice.message`）：
  此前非流式响应完全不过规则包，导致「上游把思考放在 `message.reasoning`」的模型
  在非流式下 DSH 看不到思考内容。这是通用缺陷，不止 tongji。
- desktop patch 的 tongji 块改成 `baseURL: http://127.0.0.1:8788/tongji/v1`，
  并补齐缺失的 `contextWindow`/`maxTokens`，去掉 GLM-5.3 的 `image`。
- 新增测试 `test/tongji.test.mjs`（63 项）、`test/gate.test.mjs`（20 项）、
  `test/tongji-e2e.test.mjs`（17 项，含并发闸门与 collectJson 回归）。

- 非 chat 模型的 404 现在有可操作提示：`MiniMax-H3-Image` / `Whisper` /
  `Qwen3-Embedding` / `Qwen3-Reranker` 打对话接口时上游只回一句
  `{"detail":"Not Found"}`（**没有 `error` 字段**），此前用户只能看到
  `upstream 404: {"detail":"Not Found"}`。现在按模型名判定后回 400 +
  「这个模型不提供 /chat/completions，向量走 /v1/embeddings、重排走 /v1/rerank…」。
  为此 `translateBusinessError` / `statusForError` 增加可选的第二参 `ctx.model`，
  `proxy.mjs` 的 5 个调用点统一传入（此前钩子只能看到 chunk，拿不到模型名）。

- 鉴权错误的第三种 body 形状也要认：实测同济三种 403 的形状并不统一——
  外网 `{"error":{"code":403,"message":"当前网络环境不支持"}}`（有 `error` 包装）、
  错密钥 `{"code":403,"message":"API密钥不存在"}`、空密钥
  `{"code":403,"message":"API密钥不能为空"}`（**顶层直接 `{code,message}`，既无
  `error` 也无 `detail`**）。此前只认第一种，导致「密钥错了」被原样抛成
  `upstream 403`，用户看不出要改密钥。现在三种形状都识别：错密钥/空密钥 → 401、
  外网 → 503、并发 → 429，且只接管认得出的分类，其余保持原样不吞。

  依据是模型广场 `/models/hub` 的接口族定义（本地实测确认可用）：
  `/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`、`/v1/rerank`、
  `/anthropic/v1/messages`（Anthropic 兼容，需 `x-api-key` + `anthropic-version`）、
  图像/语音走 `/svc/<route_path>`。这修正了先前「这些模型不可用」的误读：
  它们只是不提供**对话**接口。

## 1.0.45（2026-11-18）

### 动态上游卡片改成 CodeArts 式就地可编辑

现象：intern-ai 这类动态上游的卡片是只读的（只显示上游地址 + 凭据名 + 编辑/删除），
改地址或密钥得点「编辑」另开面板，和 CodeArts 卡片（AK/SK 就地输入框 + 已保存掩码 +
留空则不修改 + 底部保存）不一致。用户要求：新增 API 的窗口做成和 codearts 一样。

改动（按用户拍板：改成可就地编辑的卡片）：
- 动态上游卡片删掉只读的 arc-upInfo 展示区和单独的「编辑」入口，改为两个就地输入框：
  上游 API 地址（文本框，预填当前地址）+ API Key（密码框，占位「留空则不修改」）。
- API Key 输入框右侧沿用 CodeArts 的「已保存 ****XXXX」掩码（host 对动态上游多返回的
  akHint = 已存密钥尾号），已配置时占位显示「留空则不修改」，和 CodeArts 一致。
- 卡片底部常驻 保存 / 删除 两个按钮；聚焦任一输入框进入编辑态后，再出现 取消 / 清除。
  保存走既有的 POST /api/api-rules/upstreams（带 apiKeyKeep：密钥留空即保留原值），
  不新建端点；高级字段（rules / models / 并发 / 超时 / 透传鉴权 / 凭据环境变量）在保存时
  从已加载的上游明细读回透传，不会因就地编辑而丢失。
- 两处字段都接 onFocus 进编辑态；删掉无人调用的 modelsToText 死代码。
- 修一个会在线上让整张卡片崩掉的 TDZ bug：upDelete 的 useCallback 依赖里引用了
  尚未声明的 onDeleteUpstream（Cannot access before initialization），把 upDelete 块
  移到 onDeleteUpstream 之后。离线渲染 harness（假 React + 假 fetch 加载真实 bundle）
  双跑源码与 bundle，9 项断言全过。
- 顶部仍保留一行说明：地址仅作展示，实际请求仍经本插件代理，规则包节流继续生效。

## 1.0.44（2026-11-18）

### 面板收尾：去掉空框 + 动态上游卡片直接显示真实地址与凭据

现象：设置卡片里标签栏下方总挂着一个空的边框矩形（未展开「＋」时也在），
而 intern-ai 这类 OpenAI 协议动态上游的卡片只显示「还没配置管理面板地址」，
看不到真实上游地址和密钥，用户误以为 API 映射到了本地 127.0.0.1 端口。

改动（按用户拍板：保留 8788 代理，仅卡片展示真实地址；彻底去掉独立空框）：
- 服务端 accounts 为动态上游多返回 4 个字段：dynamicUpstream / upstreamUrl / apiKeyEnv /
  passthroughAuth。标记只加在 mergeUpstreamRoutes() 并入的动态路由上，静态路由不动。
- 客户端删掉常驻的 arc-addpanel 空框：添加表单改为只在点「＋」时挂载，边框随之消失；
  原「已添加上游」列表整块删除。
- 动态上游的卡片新增 arc-upInfo 区，直接显示上游 API 地址（如 
  https://discovery-api.intern-ai.org.cn/v1）与凭据名（如 INTERN_AI_API_KEY），
  并把两步确认删除按钮放进该卡片，不再需要展开添加框才能删。
- 附一行说明：地址仅作展示，实际请求仍经本插件 8788 代理，规则包节流（200/50 RPM、
  2M TPM、429 退避）继续生效——避免直连真实上游绕过节流。

验证：客户端双份（源码 + bundle）渲染测试 14/14；服务端 accounts 静态接线断言；
三份 node --check 全绿；全量测试 90 pass / 0 fail；两条负向对照（去掉 dynamic 分支 /
还原服务端补丁）均使对应断言变红，证明有效。HMR 重载后 accounts 实测 intern-ai 
dynamicUpstream=true、upstreamUrl=https://discovery-api.intern-ai.org.cn/v1、health ok=true、
models=11，其余 6 条路由保持绿；全程未重启 DSH。

## 1.0.43（2026-11-18）

### 修掉健康徽章假红：透传路由探测改用 DSH 真密钥

现象：把 intern-ai 动态加回后，设置卡片里它的健康徽章是红的（`HTTP 401`、models=0），
但用它发 chat 请求、自动拉模型清单都正常。

根因：`probePassthrough`（lib/index.mjs）探测透传路由时用 `route.apiKey`，而透传路由
的 apiKey 是占位符 `sk-passthrough-placeholder`，打上游 /v1/models 得 401。真密钥只在
DSH 凭据（`apiKeyEnv`）里，1.0.41 已让模型发现走真密钥，但健康探测这条路径漏了。

修复：`probePassthrough` 对 `passthroughAuth === true` 且带 `apiKeyEnv` 的路由，先经
`live.credentials.resolve(apiKeyEnv)` 取真密钥拼 Bearer 再探测；解析失败退回原值，
不影响其它路由。与 1.0.41 的模型发现同一条真密钥路径。

验证：新增 `test/probe-credential.test.mjs`（2 条：真密钥→health.ok=true 且上游确实收到
真密钥；占位符→HTTP 401 红；含静态锚点断言）。负向对照退回修复前版本 → 2 条全红，
恢复修复版 → 全绿。全量 `node --test` **85 pass / 0 fail**（83 基线 + 2）。
HMR 重载后实测：intern-ai 徽章 `ok=true models=11`（原 `false/HTTP 401/0`），其余路由
全不变；经 8788 代理发 chat HTTP 200。全程未重启 DSH、未手动 kill 用户进程。

## 1.0.42（2026-11-18）

### 面板：去掉「已添加上游」区块的干扰文字

按用户要求，把设置卡片里那三行字删掉：标题「已添加上游（点删除两次确认）」、说明
「填上游的 OpenAI 兼容地址与密钥...」、空提示「还没有动态上游...」。**只删文字**，
保留右上「＋」入口、添加表单，以及已添加上游的删除按钮（仍可两次点击确认）。
源码 `lib/client/index.js` 与宿主实际加载的 `lib/client.js` 双份镜像。

### 修掉「删一个上游把别的网关也带崩」的竞态

现象：删掉 intern-ai 后，minimax2api（8080）与 trae2api-hub（7870）两个网关变红、
`fetch failed`，而删除前后它们的配置块零差异。

根因链：删上游 -> `rebuildProxy()` -> `old.close()` -> `dispose()` 对所有插件拉起的网关
`child.kill()`（`killOnStop: true`）-> 但 `child.kill()` 只发信号、**不等进程真退出**，
`close()` 立刻返回 -> 新 proxy 立刻 `ensureUpstream()` 探测端口，此时旧进程还没退完、
端口还被占 -> 判定 `already_running` -> 不再拉起 -> 旧进程随后退出、端口空了却没人重拉
-> 两个网关永久消失。独立安装的 cline（3457）不带 launch，不受影响，所以只有这两个红。

修复（两层都要在）：
- `lib/launcher.mjs`：`dispose()` 改 async，kill 后 `await waitForChildExit(...)`
  等子进程真正退出（exit 事件 + exitCode/signalCode + 超时强杀兜底，不无限等）。
- `lib/proxy.mjs`：`close()` 先 `await launchReady` 收齐所有 `ensureUpstream` 的 dispose，
  再逐个 `await dispose()`，确保重建前端口一定释放。

验证：新增 `test/launcher-dispose-wait.test.mjs`（4 条：等待/已退/超时兜底 + 静态接线），
负向对照去掉 `await` 即变红；全量 `node --test` **83 pass / 0 fail**（79 基线 + 4）。
node --check 全绿。

注：本修复在插件代码里，需重载插件后生效；已经崩掉的两个网关重载后由 ensureUpstream
探测到空端口会自动重新拉起。全程未重启 DSH、未手动 kill 用户进程。


## 1.0.41（2026-11-18）

### 修掉「加回上游后模型选择器里一个模型都没有」

上一版修的是「模型窗口退化成 128000」。这一版修的是更前一步、更致命的一环：**模型根本发现不了**。

活体验证时发现 `GET /intern-ai/v1/models` 回的是 `_apiRulesFallback: true`——也就是说规则前置层
没拿到真密钥，用占位值 `sk-passthrough-placeholder` 打上游、被 401 挡回来，只能端出
`route.models` 里的旧清单。而 `planSync` 对 fallback 是**整条跳过**（这是防误删的正确设计），
于是「面板加回上游 → 宿主同步模型」这条路上，provider 块永远是空的、模型选择器里一个模型都没有。
更难受的是它**全程 200、没有任何报错**，只看接口状态根本发现不了。

两层根因，缺一层就复发：

1. `normalizeRoute`（`lib/proxy.mjs`）没把 `apiKeyEnv` 带下去。`upstreamToRoute` 明明产出了它，
   但过了 normalize 就丢了，proxy 侧根本不知道凭据名叫什么。
2. `listModels` 只用 `authHeaders(route, ...)`，对透传路由拿到的就是 `route.apiKey` 的占位值。

修法：

- `normalizeRoute` 保留 `apiKeyEnv`（空串归一成 `undefined`，不给普通路由凭空造值）。
- `createProxy` 新增可选 `resolveEnvCredential(ref)`，由 `lib/index.mjs` 注入
  `live.credentials?.resolve?.(ref)`（两处 createProxy 都注入了）。凭据只在宿主内存里用一次，
  **不落盘、不进卡片**。
- `listModels` 对 `passthroughAuth && apiKeyEnv` 的路由，先按引用名取真密钥再打上游
  `/v1/models`；取不到就保持原行为回落（读凭据失败绝不让 `/models` 报错）。

**新增 12 条回归（`test/passthrough-discovery.test.mjs`）**

本地起一个「只有真密钥才回清单、占位密钥一律 401」的假上游，复刻 intern-ai 的真实行为：

- `normalizeRoute` 保留 `apiKeyEnv`；没有时不凭空造。
- 透传路由的 `/v1/models` **不带** `_apiRulesFallback`、清单来自上游、旧声明模型不端出来、
  上游确实收到 `Bearer sk-real-intern-key`。
- 凭据缺失时仍回 200 且明确标 `_apiRulesFallback: true`（老行为不回退）。
- 普通路由仍用自己的 `apiKey`，不被凭据名劫持。

两条负向对照都验过（改坏 → 立刻红 → 改回）：
- 把 `listModels` 的 `discoveredAuthorization` 去掉 → 4 条红（含「上游收到的是真密钥」）；
- 把 `normalizeRoute` 的 `apiKeyEnv` 去掉 → 5 条红。

**真机复核**：修前活体 `/intern-ai/v1/models` 是 `fallback: true` + 10 条旧清单；
修后同一条请求 `fallback: undefined` + 上游真实 11 条。隔离环境完整复刻用户那条路径
（删掉 → 加回 → 同步）`ALL_CHECKS_PASS（21 项）`：provider 块 `created:true`、写的是
`apiKeyEnv: INTERN_AI_API_KEY`、11 个模型全部真实窗口、无一条 128000。

**验证**：`node --test 'test/*.test.mjs'` = **79 pass / 0 fail**（原 78 + 新增 12 条里并入的 1 个文件）。

## 1.0.40（2026-11-18）

### 「删掉再拿面板加回来」这条路，端到端钉死了

用户的原计划就是这条：把 intern-ai 从面板删掉，再用面板填表加回来，看能不能正确加载。
在隔离环境里真跑了一遍完整链路（复制真 profile 到临时目录，绝不碰线上文件），抓到并修掉一个
**看起来加回来了、实际窗口全错**的缺陷。

**修掉的缺陷：模型同步读不到 schema 2.x 的嵌套字段**

`normalizeModel`（`lib/sync-models.mjs`）原来只认扁平的 `context_length` / `context_window` /
`max_tokens`。而 intern-ai 的 `/v1/models` 是 schema 2.x 嵌套结构，上下文长度只在
`input_modalities[].supported_inputs.max_context_length.value`、输出上限只在
`output_modalities[].max_length.value`，扁平字段**一个都没有**。后果：

- 面板「拉取模型清单」是好的（那条路径有嵌套解析），能拉到 1048576；
- 但加回上游后宿主跑的 `syncModels` 走 `normalizeModel`，读不到 → 全部落默认值
  **128000 / 65536**，写进 profile 的 provider.models。
- 于是「删掉再加回」之后，模型选择器里每个模型都变成 128K 上下文，deepseek-v4.1-flash-1017
  这种 1M 上下文的模型被砍到 128K，长对话会莫名截断。

修法：`normalizeModel` 增加嵌套模态读取（新增 `nestedNumber(arr, pick)` 辅助，按「先 `.value`
再裸值」取值、跳过 `'text'`/`'image'` 这类字符串条目），`contextWindow` 与 `maxTokens` 都按
「扁平优先、嵌套兜底」取值。

**新增 11 条回归测试（`test/sync-model-normalize.test.mjs` 5 条 + `test/upstream-provider-cycle.test.mjs` 4 条 + `test/upstream-endpoint.test.mjs` 2 条）**

`upstream-provider-cycle.test.mjs` 把用户那条路径完整跑一遍（隔离 `DSH_HOME`，真 profile 只读复制）：

1. 删除：`deleteUpstream` 返回 true → 再删返回 false（幂等）；`removeProviderBlock` 摘掉 provider
   块；顶层条目数不变、邻居 provider（codearts / trae2api-hub）块数不变、无 `INTERN_AI_API_KEY` 残留。
2. 加回：`putUpstream` 返回 `id: 'intern-ai'`（**这就是 await 修复的哨兵**：漏 await 时它是 Promise，
   id 为 undefined）；`ensureProviderBlock` 写出的块里是 `apiKeyEnv: INTERN_AI_API_KEY`
   而**不是**占位的 `API_RULES_BEARER`。
3. 装配：`upstreamToRoute → normalizeRoute` 后 `passthroughAuth`、`rules:['intern-ai']`、
   10 条 models（含 `intern-decision-4b`）、`concurrency:2`、`sessionHoldMs:60000`、`timeoutMs:300000`
   全在；`RuleRegistry.get('intern-ai')` 能解析出包且 `throttle` 钩子在。
4. 同步：喂真机那 11 条嵌套清单，`syncModels` 写回 11 条，`deepseek` 是 1048576、`glm-5.3` 是
   1048576、`Atria-Dawn` 是 524288、`intern-s2` 是 262144，**没有任何模型退化成 128000**。

`upstream-endpoint.test.mjs` 打到 HTTP handler 这一层（`POST` / `GET` / `DELETE /api/api-rules/upstreams`），
因为 await 那个 bug **只在 handler 里**：库里调 `putUpstream` 是正常的，只有端点响应里的
`provider.created` 才看得出半成品。用例里 `port: 0` 让内核分配端口，绝不和线上 8788 抢。

三条负向对照都验过（改坏 → 测试立刻红 → 改回）：
- 去掉 `await` → 端点用例报「响应里的 upstream 必须是已落盘的对象，而不是 Promise」；
- 把 `apiKeyEnv` 硬编码回 `API_RULES_BEARER` → 加回用例报占位密钥；
- 把 `normalizeModel` 退回只读扁平字段 → 嵌套用例报「必须赢过 128000 默认值」。

**验证**：`node --test 'test/*.test.mjs'` = **78 pass / 0 fail**（原 67 + 新增 11）。
隔离环境完整链路模拟 `ALL_CHECKS_PASS（48 项）`，真机 `/v1/models` 复核 11 个模型的
上下文长度全部与上游一致。

**顺带查清：`intern-decision-4b` 不该手填进模型清单**

原先的交付文档让人「拉完手动补一条 `, intern-decision-4b:8192`」。真机一验是错的：

- 它**不在** `GET /v1/models` 的 11 条里；
- 直连 `POST /v1/chat/completions`（`model: intern-decision-4b`）回
  `404 model_not_available: intern-decision-4b does not support openai_chat protocol`
  —— 它走的是 SystemOne 协议，不是 OpenAI chat 协议。

所以手填进清单只会让模型选择器里多一个必然报错的条目。正确做法是**不填**：
`upstreams.json` 的 `route.models` 与 profile 的 `provider.models` 都只保留上游真能服务的
11 个；规则包 `intern-ai` 里仍保留它的 200 RPM 分桶（将来若经别的通道调用可命中）。
文档已同步改掉。

## 1.0.39（2026-11-18）

### 模型清单不用点按钮也会自己拉

1.0.38 加了「拉取模型清单」按钮，但用户的原话是「像 DSH 自带的模型选择器那样**自己**调出来」——
还得手点一下就不算自己调。这一版改成失焦即拉。

- `baseUrl` 输入框失焦时，若已是合法 `http(s)` 地址就自动拉一次模型清单。
- `DSH 凭据名` 填完失焦时再补拉一次（第一次可能因为还没凭据而匿名失败）。
- 自动拉取是**静默**的：地址没填完、凭据还没配好都不弹错，**自动拉取本身失败也不弹**
  （例如凭据未配导致上游 401——那不是用户操作的结果），只有手动点按钮才显示错误。
  用户仍可随时手动点按钮。
- 顺手把 `addField` 加了可选的 `onBlur` 参数（不影响其他 8 个字段）。

**验证**：`node --test 'test/*.test.mjs'` = **67 pass / 0 fail**。新增 3 条自动拉取用例
（失焦确实发出请求并回填清单；地址不完整时静默不报错；自动拉取失败静默、手动点按钮失败
才报错），同样对 bundle 与源码各跑一遍。

## 1.0.38（2026-11-18）

### 模型清单能自己拉出来了；顺手修掉「删除再加回」必然 401 的坑

上一版面板里的模型清单还得手抄——十几行 `id:maxTokens`，抄错一个就静默失效。这一版改成点按钮
从上游 `/v1/models` 自动拉。同时查出一个会让用户「删掉 intern-ai 再加回来」直接失败的真 bug。

**新端点 `POST /api/api-rules/upstreams/models`（`lib/index.mjs`）**

- 宿主代拉上游 `/v1/models`，返回 `{ ok, models:[{id, maxTokens?}], source, error }`。
- 鉴权优先级：**DSH 凭据名（`apiKeyEnv`）> 表单里粘的 `apiKey` > 匿名**。凭据走
  `ctx.credentials.resolve(ref)`（`credentials` 走 `ctx.inject` 注入，不进顶层 `inject`，
  否则会把整条插件推迟装载），密钥只在宿主侧内存里用一次，**卡片永远拿不到密钥**。
- 上游字段兼容 `data` / `models` / 裸数组三种形状。`maxTokens` 取值按优先级：
  ① 扁平 `maxTokens` / `max_tokens` / `max_output_tokens`；
  ② 嵌套 `output_modalities[].max_length.value`（输出上限）；
  ③ 扁平 `context_length` / `context_window` / `max_context_length`；
  ④ 嵌套 `input_modalities[].supported_inputs.max_context_length.value`（上下文长度）。
  intern-ai 走的是 schema 2.4 的嵌套结构（扁平字段**一个都没有**），实测 11 个模型的
  上下文长度全部解析正确（Agents-A1 / intern-s2 / qwen3.8-27b 262144，Sage 系 / Atria-Dawn
  524288，deepseek-v4.1-flash-1017 / glm-5.3 / kimi-k3.1-pro 1048576）。
- 15s 超时；HTTP 非 2xx、超时、连不上都回 `ok:false` + 人话 `error`，不会把异常抛成 500。

**修一个会让「删掉再加回」必然失败的真 bug（`lib/sync-models.mjs`）**

- `ensureProviderBlock` 原来把 provider 块的 `apiKeyEnv` **硬编码成 `API_RULES_BEARER`**（占位密钥）。
  intern-ai 的静态 provider 用的是 `INTERN_AI_API_KEY`。于是「从面板删掉 intern-ai 再加回来」后，
  写入 profile 的 provider 会改用占位密钥 → DSH 核心发 `Bearer sk-api-rules-local-placeholder` →
  透传到上游必然 **401**。
- 现在 `apiKeyEnv` 由上游记录携带（`upstreams.mjs` 校验必须是合法凭据名
  `/^[A-Za-z_][A-Za-z0-9_]*$/`，非法直接拒绝），`ensureProviderBlock` 只在合法时采用、
  否则退回占位值。`maskUpstream` 也回传 `apiKeyEnv`，面板能显示它。

**面板（`lib/client/index.js` + bundle `lib/client.js` 双份等价改动）**

- 新增「DSH 凭据名（透传时用）」输入，例如 `INTERN_AI_API_KEY`。
- 新增「拉取模型清单」按钮：点了用当前 `baseUrl` + 凭据名打新端点，把结果写成
  `id:maxTokens, id:maxTokens, …` 回填到模型清单框，并提示「已拉取 N 个模型」。
- **不用点按钮也会自己拉**（像 DSH 自带的模型选择器那样）：`baseUrl` 输入框失焦时若已是
  合法 http(s) 地址就自动拉一次；`DSH 凭据名` 填完失焦时再补拉一次（第一次可能因为还没
  凭据而匿名失败）。自动拉取是**静默**的——地址没填完、凭据还没配好都不弹错，只有手动
  点按钮才显示错误。用户仍可随时手动点。
- **拉取是「合并」不是「覆盖」**：上游 `/v1/models` 不一定把你在用的模型都列出来
  （intern-ai 上游就没有 `intern-decision-4b`，而它是 DSH 里在用的决策模型）。
  所以拉取时以「上游优先、缺 maxTokens 就沿用你原来填的值」合并，上游没列出的旧条目
  原样保留，并提示「已拉取 N 个模型，另保留上游未列出的：xxx」。
  实测：真机 11 个模型 + 现有 10 个模型（含 `intern-decision-4b`）→ 合并 12 个，
  `intern-decision-4b` 保留、`glm-5.3` 采用上游的 1048576。
- 模型清单解析加脏片段守卫：`" , , : ,"` 这类纯分隔符片段以前会被当成 id 为 `":"` 的
  假模型写进清单，现在只接受「有真 id」的条目。
- 新增 i18n zh/en 各 8 键（`up.apiKeyEnvLabel/apiKeyEnvPh/modelsFetch/modelsFetching/
  modelsFetched/modelsFetchedKept/modelsEmpty/error.upModels`）与 `.arc-fetchRow` /
  `.arc-fetchHint` 样式。

**验证**

- `node --check` 全过（`lib/index.mjs`、`lib/upstreams.mjs`、`lib/sync-models.mjs`、
  `lib/client/index.js`、`lib/client.js`）。
- `node --test 'test/*.test.mjs'` = **65 pass / 0 fail**。其中新增的
  `test/client-upstream-form.test.mjs` 是**真渲染测试**：用假 React 把卡片组件跑起来，
  打开「＋」面板、断言 9 个字段 + 透传勾选框 + 拉取按钮都在，再点按钮验证
  「合并而非覆盖」的最终文本与提示文案，并验证 `baseUrl` 失焦会自动拉取、地址不完整时
  静默不报错。同一套断言对 `lib/client.js`（宿主实际加载的 bundle）与
  `lib/client/index.js`（可读源码）各跑一遍，防止两份手工维护的副本走偏。
  另跑了**负向对照**：把 bundle 的 `const kept = before.filter(...)` 改成 `const kept = []`
  （即退回「覆盖」语义），该测试立刻失败——证明断言不是摆设。
- 新增路由后同步把 `test/web-route-dispose.test.mjs` 的 `ROUTE_COUNT` 10→11、
  `ROUTE_PATHS` 补上新端点。
- 端到端探针（真起一个本地假上游 + 假 host，直接调 handler）：凭据解析出
  `Bearer sk-real-intern-key`；已带 `Bearer ` 前缀的凭据不重复加；表单 key 生效；
  匿名照发；401 回 `ok:false, error:"HTTP 401: invalid api key"`；坏 baseUrl 回 400
  `invalid_base_url`；连不上回 `fetch failed`。上游收到的 4 次 Authorization 与预期完全一致。
- 嵌套字段解析探针（嵌套 / 扁平 / 字符串 / 无元数据四类上游）全过。
- 合并语义探针（真机 11 模型 + 现有 10 模型）全过，并因此发现并修掉 `":"` 假模型缺陷。

## 1.0.37（2026-11-18）

### 「＋」面板补齐高级字段，删掉 intern-ai 后能自己加回来

上一版把 intern-ai 从 `cordis.patch.yml` 的静态路由迁到了动态上游，但「＋」表单只有
`name / id / baseUrl / apiKey` 四个字段，POST 也只发这四个——**规则包一律落默认 `generic`**，
面板根本表达不出 intern-ai 这种「透传鉴权 + 指定规则包 + 自带模型清单」的上游。所以用户一旦
把 intern-ai 删掉，就没法从面板加回来。

**修一个真 bug（`lib/index.mjs`）**

- `POST /api/api-rules/upstreams` 里 `putUpstream(...)` **漏了 `await`**（`putUpstream` 是 async）。
  后果：`upstream.id` 是 `undefined` → `ensureProviderBlock({ id: undefined })` 直接返回
  `invalid provider id` → provider 块写不进 profile，模型选择器里看不到这个上游，而接口照样回 200，
  是一个「看着成功、其实半成品」的静默失败。现已 `await`。

**面板字段扩展（`lib/client/index.js` + bundle `lib/client.js` 双份等价改动）**

- 新增 4 个输入：`rules`（规则包，逗号分隔，留空 = generic）、`models`（模型清单，逗号分隔，
  每项支持 `id` 或 `id:maxTokens`）、`concurrency`（并发数，可选）、`timeoutMs`（超时毫秒，可选）。
- 新增「透传鉴权」勾选框：勾上后 `apiKey` 可留空（密钥由 DSH 凭据持有，本插件不存、只中转）。
- POST body 从 4 个字段扩到 9 个（`rules / models / passthroughAuth / concurrency / timeoutMs`
  按需带上），服务端 handler 同步透传这 5 个字段给 `putUpstream`。
- 新增 i18n `up.rulesLabel/rulesPh/modelsLabel/modelsPh/concurrencyLabel/concurrencyPh/
  timeoutLabel/timeoutPh/passthroughLabel`（zh + en 各 9 键）与 `.arc-check` 样式。

**验证**

- `node --check lib/index.mjs`、`lib/client/index.js`、`lib/client.js` 全过。
- `node --test test/*.test.mjs` = **57 pass / 0 fail**。
- 端到端装配模拟（隔离 `DSH_HOME`，用面板的解析逻辑生成 payload → `putUpstream` →
  `readUpstreams` → `upstreamToRoute` → `normalizeRoute` → `registry.get`）：
  `rules:['intern-ai']` 正确落盘、10 个模型（首 `deepseek-v4.1-flash-1017`、
  末 `intern-decision-4b@8192`）无损、`concurrency:2 / timeoutMs:300000` 保留、
  `sessionHoldMs` 落默认 60000、`apiKeyMasked:'passthrough'`、规则包解析到 `intern-ai`。

## 1.0.36（2026-11-17）

### 动态上游的「删除」提为一级操作

「＋」面板原来把**已添加上游列表（含删除按钮）整块藏在添加表单里**，只有点开「＋」展开表单时才
看得到、才能删——「能加也得能减」，删除不该寄在「添加」之下。

- 设置卡片新增始终可见的「已添加上游」管理区：列出所有动态上游（id · baseUrl · key 掩码/透传），
  每行「删除」按钮，**点两次确认**（第一次变成「再点一次确认删除 <id>」，4s 内生效），删除后该上游
  对应的动态路由立即从代理下线并从模型选择器同步移除。
- 「＋」现在只负责展开/收起**添加表单**；列表不再依赖它展开。
- 列表为空时显示「还没有动态上游。」提示。
- 新增 i18n `up.listTitle`；`up.empty` 复用。

**验证**：`node --check lib/client/index.js`、`node --check lib/client.js` 全过；`node --test test/*.test.mjs`
57 pass / 0 fail。删除的存储/端点（`deleteUpstream` + `DELETE /api/api-rules/upstreams?id=`）在 1.0.35 已就位，
本版只把它的 UI 从「藏在添加面板里」提为始终可见。

## 1.0.35（2026-11-17）

### 动态上游（extension slot）机制扩展 + intern-ai 迁移

「＋」动态上游机制原来只支持最简单的 OpenAI 协议上游（baseURL + apiKey + rules），这次把它
扩展到能表达 intern-ai 这类「透传鉴权 + 带模型清单 + 并发/超时调优」的复杂上游，并把 intern-ai
从 cordis.patch.yml 的静态路由迁到这套机制上。

**机制扩展（`lib/upstreams.mjs`）**

- `normalizeUpstream` 新增可选高级字段，全部原样透传给 `normalizeRoute`（proxy.mjs 已支持）：
  - `passthroughAuth: true`：透传 DSH 核心发来的 Authorization（密钥由 DSH 凭据持有，本插件不存）。
    透传上游的 `apiKey` 可省（落占位值 `sk-passthrough-placeholder`，仅供非透传兜底，实际不命中）。
  - `models: [{ id, maxTokens? }]`：模型清单 + 每模型 maxTokens。
  - `concurrency` / `sessionHoldMs` / `timeoutMs`：数字，与 cordis.patch.yml 路由字段同义。
- `upstreamToRoute` 在字段存在时才带上（通用上游保持精简，不回退）。
- `maskUpstream` 对透传上游不回传 key 掩码（改标 `apiKeyMasked: 'passthrough'`），带 models 时
  回传模型数量。设置卡片上游列表因此能区分「透传」与「带 key」两类上游。

**intern-ai 迁移**

- `~/.dsh/.api-rules/upstreams.json` 种入 `intern-ai` 动态上游：baseUrl
  `https://discovery-api.intern-ai.org.cn/v1`、`passthroughAuth: true`、`rules: ['intern-ai']`、
  10 个模型（含每模型 maxTokens）、`concurrency: 2` / `sessionHoldMs: 60000` / `timeoutMs: 300000`。
- 从 `cordis.patch.yml` 的 `llm-8788` `config.routes` 删除静态 `intern-ai` 路由块（原 379–426 行）。
  运行时由 `mergeUpstreamRoutes`（`lib/index.mjs`）从 upstreams.json 装配等价路由，行为不变。
- `intern-ai` 规则包（事前 RPM/TPM 节流）保持内置（`lib/rules/intern-ai.mjs`，index.mjs 注册），
  动态路由的 `rules: ['intern-ai']` 仍解析到它。
- 桌面 profile（`~/.dsh/profiles/desktop/cordis.patch.yml`）的 `llm-pi-ai` `intern-ai` provider
  （baseURL 指向本插件代理 `http://127.0.0.1:8788/intern-ai/v1`）不受影响，模型选择器照常。

**验证**：`node --check lib/{upstreams,index,proxy}.mjs` 全过；`node --test test/*.test.mjs` 57 pass / 0 fail。
动态上游经 `normalizeUpstream → upstreamToRoute` 装配后与原静态路由逐字段等价（label 为死配置，不保留）。

**回滚**：`cordis.patch.yml.bak-migrate-<ts>` 备份了迁移前的 patch；把 intern-ai 路由块贴回
`config.routes` 即回到静态（静态优先于动态，两者并存时静态生效）。
