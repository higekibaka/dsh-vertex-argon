# Gemini 4 Adapter（dsh-vertex-argon）发版状态与验证账本（v2.7.0）

- **用户工程版本**：`2.7.0`（展示品牌名 **Gemini 4 Adapter**，底层包名保持 `dsh-vertex-argon`），以 [package.json](<../../package.json>) 为准。
- **声明兼容**：DSH `>=0.2.0-rc.2`；Node.js `^22.19.0 || >=24.0.0`。以 [package.json](<../../package.json>) 为准。
- **本轮范围**：`v2.7.0` 在 Gemini Developer API 与 Vertex AI 两个通道中增加 Gemini Helium。正式基础型号仅 `gemini-helium`；本地 `-google` 后缀不发给上游。
- **前版范围**：`v2.6.3` 修正 DSH 0.3 RC1 的图片请求参数。GenerateContent 补全已解析的单图预算；Interactions 同步声明硬上限与编码目标，保留旧版字段。
- **前版验证状态**：2026-12-13，Windows + Node.js `v24.12.0` + DSH 0.3 RC1，兼容性专项 28/28 通过。用相同测试对照 `v2.6.2`：全量 767 项，失败从 72 项降至 50 项，新增失败 0 项，跳过 0 项。剩余为界面、签名回放、错误响应和生命周期等既有用例，不能据此宣称全量通过。未向云端模型发请求。
- **历史结果**：`v2.6.2` 的 `store: false` 修复在 2026-12-12 当时的环境下曾通过 830 项离线测试；与本轮宿主和测试集合不同。

## v2.7.0：Gemini Helium（2026-12-19，Asia/Shanghai）

- 目标：在 `5b6824e`（2.6.3）基础上新增双端 Helium，仅用正式型号，保留旧模型原有路由。正式型号与资料见[主文档](<../../README.md#gemini-helium型号与配置>)。以下插件回归使用离线请求替身；单独的官方 API 直测见下节。
- 环境：Windows、Node.js v24.12.0、DSH 0.3.0-rc.3、pi-ai 1.9.0。用同一套更新后的测试和夹具在独立源码副本中对比，旧版仅同步测试。
- 初次接入全量：旧版 776 项中通过 713、失败 63；新版通过 726、失败 50。两边退出码均为 1，跳过和取消均为 0。逐项比对失败用例名，减少 13 项，新增 0 项。首个旧版差异为仅声明 Google Helium 时列出 `gemini-4-carbon` 而非 `gemini-helium-google`。
- 新版首个失败是 `client-conversation.test.mjs` 未识别宿主静态模块表和启动边界；其余既有失败涉及宿主界面、错误响应、生命周期和签名回放等。**全量未通过**。
- 专项：23/23 通过，退出码 0，未跳过。覆盖原生和适配器入口、配置切换、双端双协议的实际序列化、五档与诊断、历史隔离、并行调用逆序回传、显式视频切片、图片预算与双语说明。

```sh
node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none --test-reporter=tap test/*.test.mjs
node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none --test-reporter=tap --test-name-pattern="Helium|installGemini4PiAiPatch covers|abort, config|all eight active|UI copy, locales|Neon configs|GenerateContent E2E|Interactions E2E|gate matrix|all Hydrogen and Neon|auto-detects google" test/adapter.test.mjs test/protocol-adapter.test.mjs test/client.test.mjs test/compatibility-0.2.1.test.mjs test/file-slicing-protocol.test.mjs test/mid-conversation.test.mjs
```

### 线上核验：Gemini Developer API 双 ID（2026-12-19 00:09，Asia/Shanghai）

直接访问 `generativelanguage.googleapis.com/v1beta`，使用同一凭据，未经过适配器的别名转换，也未跟随重定向。仅核验上游身份，不代表桌面插件端到端实测。

- `models.list` 实际同时列出两条记录。`models.get` 均为 HTTP 200；各 12 个字段中只有 `name`、`displayName`、`description` 不同，均未提供 `baseModelId`。两者 `version` 均为 `3.0`，输入上限 1,048,576，输出上限 65,536，支持 `generateContent`、`countTokens`、`batchGenerateContent`。
- 分别以两个原始 ID 调一次 `:generateContent`。相同提示 `Reply with only the digit 7.`，`thinkingLevel=MINIMAL`、`maxOutputTokens=64`、`store=false`，均为 `standard`。

| 请求 ID | HTTP | 响应 `modelVersion` | 输出 / 终止原因 | 输入 / 输出 token |
|---|---|---|---|---|
| `gemini-helium` | 200 | `gemini-helium` | `7` / `STOP` | 42 / 2 |
| `gemini-4-helium` | 200 | `gemini-helium` | `7` / `STOP` | 42 / 2 |

据服务端版本回执，两个名称在此次 GenerateContent 调用中解析为同一个模型版本。

### 双端交叉核验：Gemini API 和 Vertex AI（2026-12-19 00:15～00:16，Asia/Shanghai）

延续上面的同一提示、`minimal` 和 64 token 上限，直连官方 REST 接口，每组每个原始 ID 各一次，不通过插件改名或自动重试。Gemini API 使用 `v1beta` 和 `Api-Revision: 2026-05-20`；Vertex AI 使用同一项目的应用默认凭据（ADC）、`global`、`v1beta1`，不加该版本头。两端 Interactions 均设 `stream=false`、`store=false`、`background=false`。

| 接口 | 请求 ID | HTTP | 服务端模型字段或错误 | 总 token |
|---|---|---|---|---:|
| Gemini Interactions | `gemini-helium` | 200 | `model=gemini-helium` | 44 |
| Gemini Interactions | `gemini-4-helium` | 200 | `model=gemini-helium` | 57 |
| Vertex GenerateContent | `gemini-helium` | 200 | `modelVersion=gemini-helium` | 44 |
| Vertex GenerateContent | `gemini-4-helium` | 404 | `NOT_FOUND` | 未报告 |
| Vertex Interactions | `gemini-helium` | 200 | `model=gemini-helium` | 44 |
| Vertex Interactions | `gemini-4-helium` | 400 | `invalid_request`，不支持该型号 | 未报告 |

成功请求均返回 `7`，输入 42、可见输出 2 token。Gemini Interactions 带 `4` 的一次另有 13 个思考 token，说明 `minimal` 并非完全关闭思考；单次差异不能说明两种拼法成本或性能不同。两轮 6 次成功推理共报告 277 token，不含计数请求。

另用同一提示核验 Vertex `countTokens`：`v1` 与 `v1beta1` 均为正式 ID HTTP 200（8 token）、带 `4` 的 ID HTTP 404（`NOT_FOUND`）。计数与生成用量口径不同，不据此推定 `v1` 的生成权限。

**结论**：Gemini Developer API 在这两种协议中接受带 `4` 的名称；该 Vertex 项目不接受。因此插件只保留正式型号，不做兼容映射。仅对本次凭据和端点负责，不能推断共享配额、永久别名或相同权重。未改桌面配置，未做限流压测。

### 仅保留正式型号（2026-12-19）

用更新后的相同测试对比移除别名前后。776 项中通过 719 → 726、失败 57 → 50，均无跳过或取消，退出码均为 1。新增的 7 项差异均为带代际数字的输入或回放不再匹配；剩余 50 项失败名称与错误类型无变化。

## 1. 生产文件边界

发布白名单以 [package.json](<../../package.json>) 的 `files` 为唯一来源，不用静态模块总数替代实际清单。现行职责如下：

| 分类 | 生产文件 |
|---|---|
| 入口与运行时 | [index.js](<../../index.js>)、[client.js](<../../client.js>)、[runtime.js](<../../runtime.js>) |
| 注册与资源 | [cordis.patch.yml](<../../cordis.patch.yml>)、[icon.svg](<../../icon.svg>)、[zh.json](<../../locale/zh.json>)、[en.json](<../../locale/en.json>) |
| 模型注册与连接 | [adapter.js](<../../adapter.js>)、[google-connection.js](<../../google-connection.js>)、[service-level.js](<../../service-level.js>) |
| GenerateContent 与签名 | [generate-content.js](<../../generate-content.js>)、[google-signatures.js](<../../google-signatures.js>) |
| Interactions 引擎 | [interactions.js](<../../interactions.js>)、[interaction-adapter.js](<../../interaction-adapter.js>)、[interactions-input.js](<../../interactions-input.js>)、[interaction-image.js](<../../interaction-image.js>)、[interaction-transport.js](<../../interaction-transport.js>) |
| Interactions 状态与查询 | [interaction-state.js](<../../interaction-state.js>)、[interaction-lifecycle.js](<../../interaction-lifecycle.js>)、[interaction-query.js](<../../interaction-query.js>) |
| 结构化输出与文件切片 | [structured-output.js](<../../structured-output.js>)、[bounded-json.js](<../../bounded-json.js>)、[files-transport.js](<../../files-transport.js>)、[file-slicing.js](<../../file-slicing.js>)、[file-slicing-tool.js](<../../file-slicing-tool.js>) |
| 基本诊断与响应证据 | [diagnostics.js](<../../diagnostics.js>)、[diagnostic-store.js](<../../diagnostic-store.js>)、[response-store.js](<../../response-store.js>)、[request-association.js](<../../request-association.js>) |
| Inspector 服务与工具 | [inspector-service.js](<../../inspector-service.js>)、[inspector-tool.js](<../../inspector-tool.js>) |
| 发行文档 | [主文档](<../../README.md>)、[CHANGELOG.md](<../../CHANGELOG.md>)、[LICENSE](<../../LICENSE>) |

开发测试、工程文档与临时测试缓存不属于生产运行模块。已退役的定价、模态用量及范围概览模块不再发布。

## 2. 本轮离线验证清单

执行入口：`npm test`；必须在 [offline-guard.mjs](<../../test/offline-guard.mjs>) 下运行，并由 [host-loader.mjs](<../../test/host-loader.mjs>) 复用已有依赖。禁止真实外网，不安装依赖。以下为覆盖范围，实际执行结果见下方：

- **双官方通道与密钥隔离**：六活跃模型 ID（Carbon / Hydrogen / Neon × Vertex / Gemini API）注册、`gemini-4-argon` 废弃移除选择器且历史调用自动兼容路由至 `gemini-4-carbon`、全系 GenerateContent 无条件剥离显式 `cachedContent` / `cached_content`、出站工具声明规范 JSON Schema 键序排序、配置热更新、密钥轮换、两协议请求实际地址与鉴权；Gemini API 与 Vertex 之间不泄漏凭据。
- **流内错误与退避**：HTTP 200 错误帧、响应头/Google details/消息延时解析、`200ms` 余量、超过 `60s` 立即失败。
- **阶段超时**：首包/思考/转换 `180s`、可见流 `120s`；测试用毫秒覆盖验证阻塞连接、迭代、JSON 解析、逐跳清理、用户取消及消费方暂停。
- **安全重试与恢复**：零已交付无 token 的 `retry-initial` 至多 3 次重试，关闭 `longDecode` 仍有效；已交付无 token 不重试；已有检查点尾段回滚；首检查点前实时交付。
- **仅思考 STOP**：最多一次 `thinking-dropout-heal`；有 token 续写、无 token 回放思考及签名后追加指定续答请求；安全拦截不自愈。
- **诊断与存储**：请求级 11 Token 字段、每 hop 五 Token 字段；Interactions 接受 `usage.initial_input_tokens` 权威/兜底首跳上下文水位；旧记录读兼容、新记录写严格，不重写旧磁盘；输入水位与累计用量分开。
- **Inspector**：Debug 请求列表/摘要/12 列轨迹（含纯前端计算的缓存命中率与逐跳命中率，不修改持久化 Schema）/响应分页/完整 JSON；删除范围概览调用和权限依赖；Operations 权限、范围切换与异步竞态、全局锁释放确认；按 `route` 显示官方通道名。
- **工具与云端查询**：只保留 `list`、`detail`、`response`、`query`、`query-response`；本地会话隔离；已知云端 ID 查询不生成、不取消、不执行工具，仍仅 Google/Vertex。
- **既有回归**：Interactions 后台状态与恢复、签名回放、结构化输出、真实宿主控制器与组件生命周期、发布白名单。

### 最终实测结果（2026-10-25，Asia/Shanghai）

- **环境**：Windows，Node.js `v24.12.0`；复用本机已安装依赖，未下载依赖。
- **完整测试**：`npm test` 退出码 `0`。37 个测试文件全部通过；失败、取消、跳过、待办均为 0。
- **离线边界**：测试脚本先加载 [offline-guard.mjs](<../../test/offline-guard.mjs>)，再加载 [host-loader.mjs](<../../test/host-loader.mjs>)；外网禁止，只允许测试自身创建的临时回环服务。Windows 受限子进程曾返回 `EPERM`，最终命令按用户确认获单次放行，守卫未变更。
- **重点覆盖**：流式恢复 113 项；反代路由 33 项（该通道已在 1.6.4 本轮删除）、协议适配 20 项；客户端 110 项；发布去重 8 项。其余覆盖诊断存储兼容、只读工具、后台恢复、签名与结构化输出等既有功能。
- **2026-10-26 协议与死锁修复补记**：新增并验证 2026-05-20 独立生命周期事件与终态守卫、同会话僵尸锁有界非流式对账（`failed`/`cancelled`/`404` 清理、未回放终态保留句柄并放行新提示词）、流内错误保守探针、Interactions `Retry-After` 退避与诊断记录、首跳输入水位采集窗口、GenerateContent 看门狗伪进展防护（有界签名集合去重、空思考/空工具帧拦截）、蛇形 `thought_signature` 兼容及 `0.2.1-rc.3` 宿主前端静态模块表引导边界兼容。逐文件离线回归共 37 个测试文件、667 项断言：36 个文件（666 项）全部通过；唯一失败项为 [publish-workflow.test.mjs:144](<../../test/publish-workflow.test.mjs#L144>) 的 CLI 子进程 `spawnSync` 在当前 `workspace-write` 沙盒下因管道限制返回 `EPERM`（与既有第 45 行说明一致）。
- **2026-10-28 / 2026-11-09 历史补记（反代通道，已在 1.6.4 本轮整体删除）**：当时新增过反代专用的 Flash 模型与推理档位 1:1 上游映射，并把 `generateContentHistory(options, model)` 的跨模型降级从「同通道」扩展到「跨模型」；随后又把反代与 `googleProtocol`、`vertexProtocol`、`googleServiceTier`、`vertexServiceTier` 解耦，固定走 `generate-content` 与 `standard`。同时把非长解码模式下的 `streamIdleTimeoutMs` 由 `300000ms` 调大至 `1200000ms`（`STREAM_READ_TIMEOUT_MS`，本轮保留）。当时还确认 `--test-isolation=none` 会把全部测试文件放进同一进程、共享 `globalThis.fetch` 替身而互相污染，因此历史回归按「每个测试文件单独一个 node 进程」执行。上述反代模型 ID、常量、函数、三项配置与设置卡片本轮全部删除；跨模型历史降级逻辑保留，改由 Argon ↔ Carbon、Vertex ↔ Gemini API 使用。
- **2026-11-11 反代分支删除（Gemini API + Vertex AI 双官方通道）**：删除整条 Antigravity 反代分支——`PROXY_MODEL` / `PROXY_FLASH_MODEL` / `PROXY_MODELS` / `PROXY_MODEL_NAMES` / `FLASH_UPSTREAM_MODEL` / `PROXY_API_KEY_ENV` / `DEFAULT_PROXY_BASE_URL`、`isProxyModel` / `proxyUpstreamBaseModel` / `resolveProxyUpstreamModel` / `normalizeProxyBaseUrl`、三项 `proxy*` 配置（配置由 16 项降为 **13 项**）、设置页反代卡片与中英文案、`__ANTIGRAVITY_API_KEY__` 传递标记，以及 `ArgonAdapter` / `interaction-adapter` 中的全部反代特判。保留：Argon/Carbon 四模型 ID、`officialUpstreamModel` 上游映射、`generateContentHistory` 的跨模型历史降级（改由 Argon ↔ Carbon、Vertex ↔ Gemini API 使用）、`google-connection` 的通用 `baseURL` 与官方 `apiKeyEnv` 支持。测试迁移：删除 `test/proxy-route.test.mjs`，把「官方通道凭据隔离」「显式 Key / 官方 `apiKeyEnv` 顺序 / 自定义网关 URL」「跨模型签名工具历史降级（Carbon ↔ Carbon、Argon → Carbon、Gemini Argon → Gemini Carbon）」以及「过期签名 codec 整轮文本降级、`[:thinking:]`/伪工具尾清洗、`MALFORMED_FUNCTION_CALL` 后 `VALIDATED` → `AUTO` 退避」共 8 项通用回归完整迁入 [adapter.test.mjs](<../../test/adapter.test.mjs>)；[client.test.mjs](<../../test/client.test.mjs>) 重置断言改为 13 次写并新增「设置页无 proxy* 残留」用例；[client-debug.test.mjs](<../../test/client-debug.test.mjs>) 改为按官方 `route` 断言通道名；[diagnostics.test.mjs](<../../test/diagnostics.test.mjs>) fixture 模型改为 `gemini-4-argon-google`。
- **本轮离线实测（2026-11-11，Asia/Shanghai）**：环境 Windows + Node.js `v24.12.0`，复用已有依赖，未联网、未安装。命令：`node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs`。结果：**36 个测试文件，636 项测试，635 通过，0 失败，1 跳过**；跳过项为 [publish-workflow.test.mjs:144](<../../test/publish-workflow.test.mjs#L144>)（`workspace-write` 沙盒拒绝子进程 `EPERM`，测试显式 `skip` 并写明原因，不伪装通过）。为让该聚合命令真正可用，同期修正了测试间的全局状态污染：`adapter` / `generate-content-errors` / `protocol-adapter` 三个文件的模块级 `globalThis.fetch` 替身改为每个测试内安装与恢复，`gemini-gc-tier` 摘除自己安装的 SDK 原型补丁，`adapter` / `generate-content-errors` 在测试结束摘掉生产代码常驻的 ApiClient 补丁；修正前同一命令为 683 项、54 项失败。
- **2026-11-11 增补：适配器边界 `max` → `high` 收敛与 Gemini 4 Carbon 文案**：
  - **改动清单**：[adapter.js](<../../adapter.js>) 新增并导出 `narrowMaxReasoning(options)`（`reasoning` / `reasoningEffort` 大小写不敏感命中 `max` 时改写为 `high`），`gemini4StreamSimple` 先把 `max` 归一为 `high` 再查 `thinkingLevelMap`（`DEFAULT_THINKING_MAP.max` 仍为 `null`），`ArgonAdapter.prepareCall` 的 Interactions 与 GenerateContent 两个分支都套上收敛，使绕过 `agent/request` 直接调用 `adapter.stream` / `prepareCall().stream` 的路径（如顾问插件）同样收敛；[interaction-adapter.js](<../../interaction-adapter.js>) 与 [interactions-input.js](<../../interactions-input.js>) 同步归一 `options.reasoningEffort`。[package.json](<../../package.json>) `keywords` 在 `gemini-4-argon` 后增补 `gemini-4-carbon`，版本保持 `1.6.4`；[adapter.js](<../../adapter.js>) 四条写死 Argon 的错误消息改为涵盖 Gemini 4（含 Carbon）字样；[client.js](<../../client.js>) 中英 `subtitle` 点出 Argon / Carbon 双通道。[locale/zh.json](<../../locale/zh.json>) 与 [locale/en.json](<../../locale/en.json>) 的 `meta.description` 经核对已同时提及 Argon 与 Carbon，未改动。[DECISIONS.md](<DECISIONS.md>) 补述收敛生效的两处边界。
  - **新增用例**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 新增 2 项（`narrowMaxReasoning` 单测；`gemini-4-carbon` / `gemini-4-carbon-google` 在默认档位 `low` 下经 `adapter.stream` 与 `prepareCall().stream` 传 `max` 均落 `HIGH`，`minimal` / `off` / `xhigh` 仍在发包前拒绝），并把原「`max` / `off` / `xhigh` 前置拒绝」用例修正为「`off` / `minimal` / `xhigh` 前置拒绝」；[protocol-adapter.test.mjs](<../../test/protocol-adapter.test.mjs>) 新增 1 项 Interactions 同路径断言（`generation_config.thinking_level` 为 `high`，路由 Vertex / Gemini API 均验证）。
  - **离线回归（逐文件单进程，权威口径）**：为避免 `--test-isolation=none` 单进程聚合时各文件的 `globalThis.fetch` 替身互相污染，本轮以 `Get-ChildItem test/*.test.mjs` 循环，每个文件单独执行 `node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none <file>`。结果：**36 个测试文件全部退出码 0**；补齐 3 项通用回归后合计 **642 项测试，641 通过，0 失败，1 跳过**。跳过项仍为 [publish-workflow.test.mjs:144](<../../test/publish-workflow.test.mjs#L144>) 的 CLI 子进程 `spawnSync` 在 `workspace-write` 沙盒下返回 `EPERM`（第 150 行显式 `skip` 并写明原因，不伪装通过）。
  - **聚合复核（补充口径）**：同轮单进程聚合命令 `node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs` 同样退出码 0（**642 项、641 通过、0 失败、1 跳过**），未观察到跨文件替身污染。
  - **重新打包**：旧包先备份为 `O:\AI\dsh\.tmp\dsh-vertex-argon-1.6.4.backup.tgz`；用捆绑 pnpm 入口 `pnpm/bin/pnpm.cjs pack`（本工程无 lifecycle 脚本，未联网、未安装依赖）重新生成 [dsh-vertex-argon-1.6.4.tgz](<../../dsh-vertex-argon-1.6.4.tgz>)。`tar -tf` 核验清单 32 个文件，与 [package.json](<../../package.json>) 的 `files` 白名单完全一致，不含 `test/`、`docs/`、`promo-video/`、`.tmp/`；包内 `package.json` 版本仍为 `1.6.4`。
  - **桌面安装与哈希复核（1.6.4 阶段）**：按用户授权经 `plugin_manager`（`remove_bundle` → `install_bundle`）将新版 `dsh-vertex-argon-1.6.4.tgz` 热应用至桌面 profile（`applied`，零告警）；独立审查核验 `package.json#files` 展开的 31 个生产文件与 `C:\Users\38987\.dsh\profiles\desktop\node_modules\dsh-vertex-argon` 对应文件 SHA256 100% 一致，`package.json` JSON 语义完全一致。
- **2026-11-11 v2.0.0 品牌升级与文档重写补记（路线 A · Gemini 4 Adapter）**：
  - **改动范围**：将 [package.json](<../../package.json>) 版本由 `1.6.4` 升至 `2.0.0`（避免与 npm 已公开的旧 `1.6.4` 冲突，并体现移除反代通道的破坏性精简）；将 [zh.json](<../../locale/zh.json>)、[en.json](<../../locale/en.json>)、[adapter.js](<../../adapter.js>)、[client.js](<../../client.js>)、[interaction-adapter.js](<../../interaction-adapter.js>)、[interaction-state.js](<../../interaction-state.js>)、[inspector-tool.js](<../../inspector-tool.js>)、[index.js](<../../index.js>)、[diagnostic-store.js](<../../diagnostic-store.js>) 的展示标题与用户可见文案统一升级为 **Gemini 4 Adapter** / **Gemini 4 诊断**（底层 `dsh-vertex-argon`、`google-vertex-argon`、`local-vertex-argon`、`argon_inspect` 与 `vertex_argon_*` 存储域 100% 保持不变）；面向开源读者重写 [README.md](<../../README.md>)，并在 [CHANGELOG.md](<../../CHANGELOG.md>) 增补 `[2.0.0] - 2026-11-11` 章节。
  - **离线实测与预检**：Node.js `v24.21.0` 单进程聚合测试运行 36 个测试文件：**642 项测试，641 通过，0 失败，1 跳过**（跳过项仍为沙盒内 `publish-workflow.test.mjs:144` 子进程 `EPERM`）；`git diff --check` 退出码 0；捆绑 pnpm 预检打包 `O:\AI\dsh\.tmp\dsh-vertex-argon-2.0.0.tgz` 共 32 个归档条目，与 `package.json#files` 完全一致。
- **2026-11-12 增补：Gemini 4 Hydrogen 双官方通道支持（Vertex AI + Gemini API）**：
  - **改动清单**：[adapter.js](<../../adapter.js>) 新增并导出 `HYDROGEN_MODEL = 'gemini-4-hydrogen'` 与 `GOOGLE_API_HYDROGEN_MODEL = 'gemini-4-hydrogen-google'`；`isGoogleApiModel` 纳入 Gemini API 变体，`officialUpstreamModel` 优先映射 Hydrogen；`detectPiAiArgonRoutes` 在显式路由分支、`configEditor` 自动探测分支（`/^(?:models\/)?gemini-4-hydrogen\b/i`）与统一兜底返回（异常与无 `configEditor`）补齐 `hasVertexHydrogen` / `hasGoogleHydrogen`，并纳入 `hasVertex` / `hasGoogle` 聚合与 `hasVertexArgon` 默认回退（`!hasGoogle && !hasVertexCarbon && !hasVertexHydrogen`）；`createArgonAdapter().getProfiles()` 缓存键加入 `vh` / `gh`，按探测结果注册两条 Hydrogen 路由（规格与 Carbon 一致：`1048576` / `65536` / `['text','image']` / 原样 `DEFAULT_THINKING_MAP`）。`DEFAULT_THINKING_MAP` 未改动，`off` / `minimal` / `xhigh` 依旧前置拒绝，`max` 仍由 `narrowMaxReasoning` 收敛为 `high`。[client.js](<../../client.js>) 中英 `subtitle` / `step1` / `route`，[zh.json](<../../locale/zh.json>)、[en.json](<../../locale/en.json>)、[package.json](<../../package.json>)（`description` 与 `keywords`，版本保持 `2.0.0`）、[README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[DECISIONS.md](<DECISIONS.md>) 与本文档同步为双通道六模型。
  - **新增用例**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 新增 2 项（六模型完整目录与 Hydrogen 规格、两条 GenerateContent 路由与非法档位拒绝；显式路由与两处兜底分支的 Hydrogen 标记及 Argon 回退），跨模型签名用例由 3 组扩至 6 组（新增 Hydrogen ↔ Hydrogen 保留、Hydrogen → Carbon 与 Gemini Carbon → Gemini Hydrogen 剥离并降级为文本）；[protocol-adapter.test.mjs](<../../test/protocol-adapter.test.mjs>) 的 Interactions 路由循环由 4 模型扩至 6 模型，并新增「Hydrogen 同模型保留原生历史、Argon/Carbon 历史降级为文本」用例。
  - **离线实测（2026-11-12，Asia/Shanghai）**：Node.js `v24.21.0`，命令 `node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs`。结果：**36 个测试文件，650 项测试，649 通过，0 失败，1 跳过**；跳过项仍为 [publish-workflow.test.mjs:150](<../../test/publish-workflow.test.mjs#L150>) 在 `workspace-write` 沙盒下子进程 `EPERM` 的显式 `skip`（不伪装通过）。本轮无真实上游请求，不声明云端 live 验证或已安装。
  - **宿主升级兼容修复（不属于 Hydrogen 逻辑）**：宿主 `@deepseek-ai/dsh-client-*` 升至 `0.2.2-rc.2` 后，其 bundle 收尾写作 `return module.exports}});`（无分号），[host-internals.mjs](<../../test/host-internals.mjs>) 原先只按 `return module.exports;` 定位插入点，导致 11 项客户端用例在装载真实宿主模块时断言失败；改为按标记本体 `return module.exports` 定位后恢复通过，其余行为未变。
- **2026-11-13 增补：Gemini 4 Hydrogen 开放 XHigh 第四档（按模型分集）**：
  - **改动清单**：[adapter.js](<../../adapter.js>) 新增并导出 `HYDROGEN_LEVELS = ['low','medium','high','xhigh']`、`isHydrogenModel()`、`levelsForModel()`、`thinkingLevelMapFor()` 与 `HYDROGEN_THINKING_MAP`；`gemini4StreamSimple` 按目标模型校验档位（Hydrogen 四档、Argon/Carbon 严格三档），宿主 `max` 在 Hydrogen 上收敛为 `xhigh`、其余模型收敛 `high`；`narrowMaxReasoning(options, modelId)` 与 `ArgonAdapter.prepareCall` 同步传模型；Hydrogen 出站前剥离 `cachedContent` / `cached_content`（官方不支持显式缓存）；`ensureGemini4Capabilities` 与六模型目录按 ID 挂载对应映射。[interactions-input.js](<../../interactions-input.js>) 的 `buildInteractionRequest` 同样按模型分集，并对 Hydrogen 拒绝 `minimal`。[diagnostic-store.js](<../../diagnostic-store.js>) 的 `thinkingLevel` 枚举与 [diagnostics.js](<../../diagnostics.js>) 的合法集合扩为 `LOW/MEDIUM/HIGH/XHIGH`，不再把 XHIGH 静默吞成 MEDIUM。[client.js](<../../client.js>) 中英 `reasoningHint` 补充 Hydrogen 额外支持 XHigh 的说明；[AGENTS.md](<../../AGENTS.md>) 写入按模型分集的合同。
  - **新增/更新用例**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 的 Hydrogen 规格断言改为四档映射与 `efforts` 含 `xhigh`，并新增 `xhigh → thinkingConfig.thinkingLevel = 'XHIGH'` 的真实出站断言；`minimal` / `off` 仍必须零请求拒绝。
  - **离线实测（2026-11-13）**：`node --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs` → **650 项，649 通过，0 失败，1 跳过**（跳过项仍是 publish-workflow 在 workspace-write 沙盒下子进程 EPERM 的显式 `skip`）。本轮无真实上游请求，不声明云端 live 验证或已安装。
- **2026-11-19 v2.2.0 增补：Gemini 4 Neon 双官方通道接入与 Interactions `xhigh` 漏口修复**：
  - **改动清单**：[adapter.js](<../../adapter.js>) 新增并导出 `NEON_MODEL = 'gemini-4-neon'`、`GOOGLE_API_NEON_MODEL = 'gemini-4-neon-google'`、`isNeonModel()` 与 `supportsXhighReasoning()`（保留 `isHydrogenModel`）；`isGoogleApiModel`、`officialUpstreamModel`、`levelsForModel`、`thinkingLevelMapFor`、`narrowMaxReasoning`、`detectPiAiArgonRoutes`（新增 `hasVertexNeon`/`hasGoogleNeon` 并同步 `hasVertexArgon` 空回退条件 `!hasGoogle && !hasVertexCarbon && !hasVertexHydrogen && !hasVertexNeon`）、`createArgonAdapter().getProfiles()`（缓存键加 `vn`/`gn`，挂载 `{ ...HYDROGEN_THINKING_MAP }` 成八模型矩阵）与 `gemini4StreamSimple`（四档放行、`max → xhigh`、剥离 `body`/`cleanConfig` 的 `cachedContent`/`cached_content`）统一按 `supportsXhighReasoning` 分集。[index.js](<../../index.js>) 的 `agent/request` 钩子改用 `supportsXhighReasoning(proposed?.model)`。[interaction-adapter.js](<../../interaction-adapter.js>)（`assertInteractionOptions`）与 [interactions-input.js](<../../interactions-input.js>)（`buildInteractionRequest`）同步按模型放行 Hydrogen/Neon `['low','medium','high','xhigh']` 与 `max → xhigh`，Argon/Carbon 保持三档与 `max → high`。[package.json](<../../package.json>) 升至 `2.2.0` 并增补 `gemini-4-neon` 关键词，同步更新 [client.js](<../../client.js>)、[zh.json](<../../locale/zh.json>)、[en.json](<../../locale/en.json>)、[README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[CHANGELOG.md](<../../CHANGELOG.md>)、[README.md](<README.md>) 与 [DECISIONS.md](<DECISIONS.md>)。
  - **新增用例**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 新增八模型探测与 `gemini-4-neon`/`gemini-4-neon-google` 规格、GenerateContent `xhigh` / `max → xhigh` / `minimal`+`off` 零请求拒绝、`cachedContent`/`cached_content` 剥离、显式与空兜底及仅 Neon 路由、`narrowMaxReasoning` 与 `agent/request` 钩子、原生 `google/gemini-4-neon` 补丁、以及 8 组 Neon 跨/同模型签名历史降级；[protocol-adapter.test.mjs](<../../test/protocol-adapter.test.mjs>) 扩为八模型 Interactions 端到端路由、Neon 同/跨模型 Interactions 历史回放与降级、以及 Hydrogen 与 Neon 全部四模型在 `adapter.stream` / `prepareCall().stream` 与 `assertInteractionOptions` / `buildInteractionRequest` 下 `xhigh` / `max → xhigh` 与 `minimal`/`off` 拒绝用例。
  - **离线实测（2026-11-19，Asia/Shanghai，Node.js `v24.21.0`，`--test-isolation=none`）**：
    - **不带 `NODE_PATH` 原命令**（`O:\DeepSeekHarness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe --experimental-transform-types --import ./test/offline-guard.mjs --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs`）：**36 个测试文件，605 项测试，595 通过，10 失败，0 跳过**；全部 10 项失败均为 [host-internals.mjs:37](<../../test/host-internals.mjs#L37>) 的 `hostReactRuntime()` 因原 Windows 兜底路径 `O:/AI/kt/outdoor-gear-landing/node_modules` 已随工作区归档移除而抛出 `Error: Real React and react-dom/server are required for offline UI tests`（涉及 7 个 `client-*.test.mjs` 文件与 `client.test.mjs` 3 项，遵循不硬编码本机路径进仓库、不偷偷安装依赖原则保持 `test/host-internals.mjs` 原样）。
    - **挂载本机既有 React `19.2.0` `NODE_PATH`**（`$env:NODE_PATH='C:\Users\38987\.codex\visualizations\2026\09\29\01a0ece4-6c1d-7701-b60a-9cdec1fd18ba\ciel-prototype\node_modules'`）：**36 个测试文件，664 项测试，664 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。本轮未联网、未安装依赖、未执行 `git commit` / `git push` 或修改桌面 profile，不声明云端 live 验证。
- **2026-11-19 v2.2.1 增补：8 模型严格解析、`prepareCall` 目标冻结、双字段校验、完整原生补丁与跨轮 `toolCallId` FIFO 隔离**：
  - **改动清单**：[interactions-input.js](<../../interactions-input.js>) 新增并导出 `resolveOfficialGemini4Model` 与 `resolveGemini4ReasoningLevel`；`buildInteractionRequest` 缺省 `settings.upstreamModel` 时直接解析 `options.model`（冲突或非官方模型抛错），并使用 per-`toolCallId` FIFO 队列与位置后继未认领检索隔离跨轮复用 `toolCallId`；`generateContentHistory` 与 [google-signatures.js](<../../google-signatures.js>) 的 `createGoogleSignatureBridge` 同步改为 per-`toolCallId` FIFO 队列消费。[adapter.js](<../../adapter.js>) 复用统一解析器修正 `isGoogleApiModel`（支持 `models/` 前缀与大小写）与 `officialUpstreamModel`（非空未知 ID 抛 `UNKNOWN_MODEL`），收紧 `detectPiAiArgonRoutes` 为 `$` 结尾排除 `-preview`；加固 `narrowMaxReasoning` 与 `ArgonAdapter.prepareCall` / `stream` 的 `(provider, model)` 冻结与双字段检查；`gemini4StreamSimple` 二次核验 `thinkingLevelMap` 映射结果并无副作用浅拷贝剥离 `httpOptions.extraBody.cachedContent` / `cached_content`；`installGemini4PiAiPatch` 为预声明模型补齐 `thinkingLevelMap`、并包裹与恢复 `piProvider.stream` 及 `PiAiAdapter.prototype.prepareCall` / `stream`。[interaction-adapter.js](<../../interaction-adapter.js>) 同步前置 `officialUpstreamModel` 检查与双字段校验。[package.json](<../../package.json>) 升至 `2.2.1`，同步更新 [CHANGELOG.md](<../../CHANGELOG.md>)、[README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[README.md](<README.md>) 与 [DECISIONS.md](<DECISIONS.md>)。
  - **新增回归**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 新增 4 组（官方 8 模型严格解析与 `-preview` 路由排除、`narrowMaxReasoning`/`prepareCall` 冻结与双字段冲突拒绝、原生全套补丁与 `httpOptions.extraBody` 缓存剥离/原型恢复、GC 跨轮复用 `toolCallId`）；[protocol-adapter.test.mjs](<../../test/protocol-adapter.test.mjs>) 新增 2 组（Interactions 模型解析/`prepareCall` 冻结/双字段拒绝、跨轮复用 `toolCallId` FIFO 与未完成调用检出）；[signature-only.test.mjs](<../../test/signature-only.test.mjs>) 新增 `createGoogleSignatureBridge` FIFO 队列隔离用例；[plugin-lifecycle.test.mjs](<../../test/plugin-lifecycle.test.mjs>) 扩展 `PiAiAdapter.prototype.prepareCall` / `stream` 与 `provider.stream` 恢复与惰性检查。
  - **离线实测（2026-11-19，Asia/Shanghai，挂载本机既有 React `19.2.0` `NODE_PATH`）**：**36 个测试文件，671 项测试，671 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。本轮未联网、未安装依赖、未执行 `git commit` / `git push` 或修改桌面 profile。
- **2026-11-20 `v2.3.1` 发版补记（Carbon / Neon Tool Retrieval 放开与 `service_unavailable` 流内错误恢复修复）**：
  - **改动清单**：[interactions-input.js](<../../interactions-input.js>) 将 `TOOL_RETRIEVAL_FAMILIES` 扩展为 `new Set(['argon', 'carbon', 'hydrogen', 'neon'])`，在官方 Gemini API Interactions `v1beta` 下向 Carbon 与 Neon 开放 Tool Retrieval（保持 Vertex AI、GenerateContent 与显式 `/v1/interactions` 自定义网关自动回退全量加载边界不变）；[interaction-lifecycle.js](<../../interaction-lifecycle.js>) 将 `RECOVERABLE_STREAM_ERROR_CODES` 补齐 `'service_unavailable'` 及同源限流/配额瞬态码 `'rate_limit_exceeded'`、`'too_many_requests'`、`'quota_exceeded'`，确保流内 `{ type: 'error', error: { code: 'service_unavailable' } }` 识别为 `recoverableStreamError: true`、不设置 `remoteTerminalError`、退出原因为 `'read-interrupted'` 且不误取消远端后台任务；同步更新 [package.json](<../../package.json>)（`2.3.1`）、[CHANGELOG.md](<../../CHANGELOG.md>)、[client.js](<../../client.js>)（中英文 `toolRetrievalHint`）、[README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[docs/implementation/README.md](<README.md>)、[DECISIONS.md](<DECISIONS.md>) 与本文档（[locale/zh.json](<../../locale/zh.json>) 与 [locale/en.json](<../../locale/en.json>) 经核对已覆盖四模型及工具按需检索，未改动）。
  - **更新与新增用例**：[tool-retrieval.test.mjs](<../../test/tool-retrieval.test.mjs>) 扩展 Carbon / Neon 在 Gemini API Interactions `v1beta` 下启用 Tool Retrieval、`toolUpdate: 'addition-only'`、过滤 deferred `tool-addition` 与端到端 `LlmRuntime` 覆盖，并强化 Vertex AI 与显式 `/v1/interactions` 回退断言；[client.test.mjs](<../../test/client.test.mjs>) 补充 `v1beta` 与 `/v1/interactions` 文案断言；[interactions.test.mjs](<../../test/interactions.test.mjs>) 新增 `service_unavailable` 及同源瞬态流内错误恢复、重试耗尽保留后台句柄（`read-interrupted` / 零 `/cancel`）及无状态不重发 `POST` 用例。
  - **离线实测（2026-11-20，Asia/Shanghai，Node.js `v24.12.0`，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**37 个测试文件，736 项测试，736 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。
- **2026-11-24 `v2.3.2` 发版补记（Issue #7 冻结/只读第三方 Provider 防护与 PR #6 同模型无签名 `toolCall` 降级兜底）**：
  - **改动清单**：[adapter.js](<../../adapter.js>) 在 `installGemini4PiAiPatch` 中新增 `canAssignProviderProp(obj, prop)` 沿原型链检查 `stream` 与 `streamSimple` 可写性（拦截 `Object.freeze`、只读属性、getter-only 与不可扩展对象的继承方法），将赋值包进 `try/catch` 并在第二步失败时回滚第一步（继承遮蔽 `delete`、自有属性还原）杜绝半补丁与污染 `patchedProviders`，同时为 `removeOwner` 还原逐属性加 `try/catch` 防御；[google-signatures.js](<../../google-signatures.js>) 在 `createGoogleSignatureBridge` 新增 `hasUnsignedToolTurn`，对同模型（`same === true`）首个 `toolCall` 缺失或含非 base64 `thoughtSignature` 的历史回合走既有 `unsigned(...)` 回合边界降级（严守并行调用 1:1 签名边界，绝不跨 part 复制签名）；同步更新 [package.json](<../../package.json>)（`2.3.2`）、[CHANGELOG.md](<../../CHANGELOG.md>)、[docs/implementation/README.md](<README.md>)、[DECISIONS.md](<DECISIONS.md>) 与本文档。
  - **新增用例**：[adapter.test.mjs](<../../test/adapter.test.mjs>) 新增 Issue #7 冻结/只读/getter-only/抛错 setter 回滚/不可扩展原型链/混合 snapshot 端到端与卸载前冻结回归用例（61/61）；[signature-only.test.mjs](<../../test/signature-only.test.mjs>) 新增 4 组同模型无签名/非 base64 降级、并行 1:1 签名不复制验证、首无次有降级及 pending 报错回归用例（44/44）。
  - **离线实测（2026-11-24，Asia/Shanghai，Node.js `v24.12.0`，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**37 个测试文件，741 项测试，741 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。
- **2026-11-24 `v2.4.0` 发版补记（Gemini API 显式文件切片，Interactions + GenerateContent 双协议）**：
  - **新增模块**：[files-transport.js](<../../files-transport.js>)（原始 REST 8 MiB 分块续传、`GET`/`ACTIVE` 轮询、`DELETE`、同源与资源名强校验、拒绝 Vertex 保留环境变量名、无原始错误回显）、[file-slicing.js](<../../file-slicing.js>)（PDF/Office/表格/音视频 MIME 与参数校验、双协议序列化、纯内存有界会话与 48h 去重注册表、引用计数共享取消、`revokeConsent()`、随机 `sliceId` 1:1 绑定与 6 切片活跃窗口卸载）、[file-slicing-tool.js](<../../file-slicing-tool.js>)（按需热注册的延迟工具 `argon_slice_file`，fail-closed 路径映射、权威路由与 `/v1/interactions` 门控、单句柄定长哈希与 finalize 前摘要防 TOCTOU）。
  - **集成改动**：[index.js](<../../index.js>) 新增第 15 项 `volatile` 配置 `allowGeminiFilesApi`（默认 `false`）、热注册/卸载 `argon_slice_file` 与异常配置提前 `revokeConsent()`；[adapter.js](<../../adapter.js>) 接入 GenerateContent `functionResponse.parts` + `$ref` 动态授权注入并绑定请求 `configured.baseUrl`；[interaction-adapter.js](<../../interaction-adapter.js>) 与 [interactions-input.js](<../../interactions-input.js>) 接入 Interactions `function_result.result` 动态授权注入、`/v1/interactions` 门控与 per-`call_id` FIFO 工具检索降级保护；[client.js](<../../client.js>)、[locale/zh.json](<../../locale/zh.json>)、[locale/en.json](<../../locale/en.json>) 补齐设置页开关、15 项重置与双语说明；[package.json](<../../package.json>) 升至 `2.4.0` 并在 `files` 白名单增补 3 个新模块，同步更新 [CHANGELOG.md](<../../CHANGELOG.md>)、[README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[docs/implementation/README.md](<README.md>)、[DECISIONS.md](<DECISIONS.md>) 与本文档。
  - **跨族独立审查与新增测试**：新增 [files-transport.test.mjs](<../../test/files-transport.test.mjs>)、[file-slicing.test.mjs](<../../test/file-slicing.test.mjs>)、[file-slicing-tool.test.mjs](<../../test/file-slicing-tool.test.mjs>)、[file-slicing-protocol.test.mjs](<../../test/file-slicing-protocol.test.mjs>) 并更新 [adapter.test.mjs](<../../test/adapter.test.mjs>)、[client.test.mjs](<../../test/client.test.mjs>)、[plugin-lifecycle.test.mjs](<../../test/plugin-lifecycle.test.mjs>)。经两轮 GPT-6.2 Astra（`xhigh`）独立只读审查及总工 Triage 全部必改项闭环。
  - **离线实测（2026-11-24，Asia/Shanghai，Node.js `v24.12.0`，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**41 个测试文件，782 项测试，782 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。本轮未联网、未发真实上游请求。
- **2026-12-05 `v2.4.1` 发版补记（插件详情页内联设置、30 天诊断/响应 TTL 与循环导入消除）**：
  - **改动清单**：[client.js](<../../client.js>) 与 [package.json](<../../package.json>) 将设置面板由 `settings.section` 迁移至 `plugins.bundle.config`（`key: 'dsh-vertex-argon'`）并新增 `@deepseek-ai/dsh-client-ui-plugin-manager` 注入；[diagnostic-store.js](<../../diagnostic-store.js>) 与 [response-store.js](<../../response-store.js>) 新增 30 天 TTL 自动过期清理并在启动/附加、写入与读取时剔除超期记录；[interactions-input.js](<../../interactions-input.js>)、[adapter.js](<../../adapter.js>) 与 [interaction-adapter.js](<../../interaction-adapter.js>) 消除模块间循环导入；[package.json](<../../package.json>) 升至 `2.4.1`，同步更新 [CHANGELOG.md](<../../CHANGELOG.md>)、[README.md](<../../README.md>)、[docs/implementation/README.md](<README.md>)、[DECISIONS.md](<DECISIONS.md>) 与本文档，并更新 [adapter.test.mjs](<../../test/adapter.test.mjs>)、[client.test.mjs](<../../test/client.test.mjs>)、[diagnostic-store.test.mjs](<../../test/diagnostic-store.test.mjs>) 与 [response-store.test.mjs](<../../test/response-store.test.mjs>)。
  - **离线实测（2026-12-05，Asia/Shanghai，Node.js `v24.12.0`，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**41 个测试文件，787 项测试，787 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。本轮未联网、未发真实上游请求。
- **2026-12-05 `v2.5.0` 发版补记（路线 B：Interactions `v1beta` 原生 mid-conversation `system_input` 与 `added_tools` / `removed_tools` 热更新）**：
  - **改动清单**：[interactions-input.js](<../../interactions-input.js>) 新增并导出 `supportsInteractionsMidConvoUpdate()` 与 `serializeInteractionFunctionTool()`，重构 `buildInteractionRequest()` 的 mid-convo 分支（双层基线切分、P1～P6 消息分段、增量工具状态机、`system_input` 合并定位、请求尾部 `<system-reminder>` 防 `400` 兜底、顶层与 `added_tools` 零重叠切分），修复 `degradeToolSearchInputSteps()` 透传 `system_input`、`downgradeToolChoiceToAuto()` 保留合法 `system_input`、`generateContentHistory()` 剥离 `developer` 工具变更块；[interactions.js](<../../interactions.js>) 流式状态机把 `system_input` 与 `user_input` 对等处理；[adapter.js](<../../adapter.js>) 三处在 `supportsInteractionsMidConvoUpdate` 为真时同时声明 `systemPromptUpdate: 'in-history'` 与 `toolUpdate: 'in-history'`，并在 `getProfiles()` 缓存键补入 Gemini 侧 `apiVersion`；[client.js](<../../client.js>) 更新中英 `toolRetrievalHint` 文案。[package.json](<../../package.json>) 升至 `2.5.0`，同步更新 [README.md](<../../README.md>)、[AGENTS.md](<../../AGENTS.md>)、[docs/implementation/README.md](<README.md>)、[DECISIONS.md](<DECISIONS.md>)、[CHANGELOG.md](<../../CHANGELOG.md>)（`[2.5.0] - 2026-12-05`）与本文档。
  - **新增/更新用例**：新增 [mid-conversation.test.mjs](<../../test/mid-conversation.test.mjs>) 21 项（门控矩阵与 `getProfiles` 缓存失效、首轮前置系统提示与中途合并且每轮至多 1 条、顶层基线保留已删工具与中途新增严格剔除（除先删后增原地替换外零重叠）、同轮先删后增原地替换与纯工具变更省略 `content`、`tool_search` + `defer_loading` 共存与 `argon_slice_file` 热开关双路径、工具循环中途与请求绝对尾部防 `400` 兜底、降级函数与 `store: true` 回放保真、文档同步；以及 review 返工补测：P1-1 孤儿/降级 tool 回执形态、P1-2 native `tool_search` 引用提升正反向、P1-4 显式 `toolChoice` 提升与禁止静默降级、P1-5 auto 模式 `totalTools` 统一口径、Vertex AI 旧路径 `toolChoice` 零回归）；更新 [tool-retrieval.test.mjs](<../../test/tool-retrieval.test.mjs>) 与 [client.test.mjs](<../../test/client.test.mjs>) 的 `in-history` 门控断言与文案词表。
  - **离线实测（2026-12-05，Asia/Shanghai，Node.js `v24.12.0`，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：回灌源目录并升版至 `2.5.0` 后实测：**42 个测试文件，808 项测试，808 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。
  - **真机端到端 4 幕实测（2026-12-05，Asia/Shanghai，用户授权实机验收）**：通过真实 `@deepseek-ai/dsh-llm` `LlmRuntime` + `ArgonAdapter` + `projectToolUpdates('in-history')` 直连真实 `https://generativelanguage.googleapis.com/v1beta/interactions`（`gemini-4-hydrogen-google`，`store: false`，`interactionsToolRetrieval: 'explicit'`）：
    - **Scene 1（Turn 1 基线）**：HTTP `200`（2.42s），能力声明 `systemPromptUpdate: 'in-history'` & `toolUpdate: 'in-history'`，顶层 `tools` 含 `tool_search` + 初始三工具（`argon_inspect` 延迟加载），`cacheReadTokens: 2,949`。
    - **Scene 2（Turn 2 中途规则 + 删 `issue_refund` / 增 `create_escalation_ticket`）**：HTTP `200`（5.18s），顶层 `system_instruction` 与顶层 `tools` 与 Turn 1 100% 字节一致，原位发出含 `removed_tools` / `added_tools` 的 `system_input`，模型准确调用 `create_escalation_ticket({"order_id":"7788"})`，`cacheReadTokens: 2,949`。
    - **Scene 3（Turn 3 `function_result` + 绝对尾部 `developer` 规则 · E2 防 `400` 兜底）**：HTTP `200`（2.67s），顶层 `system_instruction` 与 `tools` 仍 100% 字节一致，尾部规则自动降级为 `<system-reminder>` `user_input`（零 `400`），模型正确消化工单回执并输出 `[TAIL_SAFE_OK]`，`cacheReadTokens: 3,116`。
    - **Scene 4（Turn 4 历史 `system_input` 回放 + 初始延迟工具 `argon_inspect` 检索）**：HTTP `200`（2.65s），顶层 `system_instruction` 与 `tools` 仍 100% 字节一致，服务端走 `tool_search_call` → `tool_search_result` 检出并调用 `argon_inspect({"action":"list"})`，`cacheReadTokens: 6,686`。
    - **另附协议探针核验**：同日对 `v1beta/interactions`（`store: false`）执行 11 项协议边界探针，实证 `gemini-4-argon` 同获 HTTP `200` 支持、验证 `function_result` 后悬空 `system_input`（E2）与顶层/`added_tools` 重复声明（E5）确为 `HTTP 400`。
- **2026-12-06 `v2.6.0` 发版补记（Gemini 4 隐式缓存全栈加固、Inspector 命中率展示与 `gemini-4-argon` 全面弃用）**：
  - **变更范围**：（a）全系 Gemini 4 模型 GenerateContent 无条件剥离显式 `cachedContent` / `cached_content`；（b）Interactions 接入 `usage.initial_input_tokens` 权威/兜底首跳上下文水位；（c）Interactions（顶层 `tools` + `system_input.added_tools`）与 GenerateContent 出站工具声明确定性规范 JSON Schema 键序排序（`canonicalizeJsonKeys`，含 `properties` 键序）；（d）Inspector Debug 纯前端缓存命中率展示（请求摘要、水位与 12 列 hop 轨迹）及 `gemini-4-argon` 全面废弃（活跃目录精简为 6 模型，宿主仅配置 `gemini-4-argon` 时自动启用同通道 Carbon，旧 Argon 调用自动路由至 `gemini-4-carbon` 并在 GenerateContent 保留 Carbon 生成回合的原生签名与工具连续性，保留包名/路由 ID/工具名/存储域不变）。详细条目见 [CHANGELOG.md](<../../CHANGELOG.md>) 的 `[2.6.0] - 2026-12-06` 节。
  - **独立跨家族只读复核与离线全量回归（2026-12-05 / 2026-12-06，离线零外网，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**42 个测试文件，825 项测试，825 通过，0 失败，0 跳过**（后端 33 个文件 692 项 + UI 与发布工作流 9 个文件 133 项）；`git diff --check` 退出码 `0`。
  - **本地打包安装与真机端到端实时验收（2026-12-06，Asia/Shanghai，用户授权实机验收）**：通过 `pnpm pack` 生成 35 项白名单归档 `dsh-vertex-argon-2.6.0.tgz` 并经 `dsh plugin --profile desktop add` 装入桌面 Profile（`package.json` JSON 语义与 11 个核心生产文件 SHA-256 与源码仓 100% 一致），直接加载已安装模块直连真实 `https://generativelanguage.googleapis.com` 完成 4 幕实测：
    - **Scene 1（6 模型目录与旧 Argon 原生配置兼容）**：仅含 `gemini-4-argon` 的纯 Google 原生配置经 `listModels('google-vertex-argon')` 自动启用 `['gemini-4-carbon-google']`，无 `gemini-4-argon` / `gemini-4-argon-google` 残留、无误回退 Vertex。
    - **Scene 2a（Carbon GenerateContent 无条件剥离显式缓存 + Schema 规范键序）**：向 `gemini-4-carbon-google` 注入顶层/`config`/`extraBody` 伪 `cachedContent`/`cached_content` 与乱序工具参数 `{ z_code, a_code }`，实测出站全部剥离、`parametersJsonSchema.properties` 规范为 `['a_code', 'z_code']`（`required` 数组顺序保持 `['z_code', 'a_code']`），真实上游返回 HTTP `200`（`OK_CARBON`）。
    - **Scene 2b（旧 `gemini-4-argon-google` 自动路由 Carbon 两轮工具循环保真）**：Turn 1 自动路由至 `gemini-4-carbon` 并触发 `lookup_badge({"badge_id":"B-42"})`；Turn 2 模拟真实 DSH 宿主 `BlockAssembler` 与 `source.model = 'gemini-4-argon-google'` + `replayState.response.model = 'gemini-4-carbon-google'` 续传工具回执，真实上游 HTTP `200`，出站 `contents` 100% 保留原生 `functionCall` 与 `thoughtSignature`（零文本降级），模型准确回复 `VERIFIED_GOLD`。
    - **Scene 3 & 4（Interactions `v1beta` 乱序工具 Schema 隐式缓存命中 + `initial_input_tokens` 实证 + UI 命中率计算）**：对 `gemini-4-hydrogen-google`（`store: false`）交替传入乱序工具参数键，实测出站 `tools` JSON 100% 字节一致；真实 SSE `interaction.completed` 返回 `initial_input_tokens: 9144`、`total_input_tokens: 9144`、`total_cached_tokens: 7095`（精确符合 Gemini 4 的 2,050-token 尾部重算窗口，`9144 - 7095 = 2049`），适配器诊断准确落账 `reportedCacheTokens: 7095 / reportedInputTokens: 9144`，对应 `client.js` 命中率展示 `77.6%`。
- **2026-12-10 `v2.6.1` 发版补记（中途 `<system-reminder>` 原位锚定防缓存失效 & Interactions 嵌套网络错误码透出）**：
  - **变更范围**：（a）[interactions-input.js](<../../interactions-input.js>) 抽离 `flushPendingAsFallbackReminder()` 并在工具循环中紧贴后续 `assistant` 前与绝对尾部按时间原位锚定 `<system-reminder>`，消除每步拖移至尾部导致的连续前缀缓存击穿，同时维护真实服务端工具基线状态与去重公告，严守三条 HTTP 400 红线；（b）[interaction-transport.js](<../../interaction-transport.js>) 在 `transportError()` 中复用白名单 `fetchErrorCodes(error)` 递归提取 Node.js `fetch()` 深层 `cause` / `AggregateError.errors` 网络错误码并透出到 `wrapped.code` 与默认报错文案（如 `Google Interactions fetch failed (ECONNRESET).`），杜绝笼统回退为 `ARGON_INTERACTIONS` 且绝不回显原始上游消息或非白名单码；（c）同步 [AGENTS.md](<../../AGENTS.md>)、[README.md](<../../README.md>)、[CHANGELOG.md](<../../CHANGELOG.md>)、[package.json](<../../package.json>)（`2.6.1`）与实现文档。详细条目见 [CHANGELOG.md](<../../CHANGELOG.md>) 的 `[2.6.1] - 2026-12-10` 节。
  - **离线全量回归（2026-12-10，Asia/Shanghai，离线零外网，挂载本机既有 React `19.2.0` `NODE_PATH`，`--test-isolation=none`）**：**42 个测试文件，829 项测试，829 通过，0 失败，0 跳过**；`git diff --check` 退出码 `0`。
- **发布清单预检（上一轮，当时未生成发布包）**：`npm pack --dry-run --json --ignore-scripts --cache .tmp/npm-cache` 退出码 0，清单 32 个文件；不包含退休模块、测试、工程缓存或宣传视频。仅预检，未生成发布包、安装或发布。
- **差异检查**：`git diff --check` 退出码 0；保留用户原有版本/兼容范围改动及未跟踪的宣传视频内容。
- **工具定义开销**：同一真实宿主首轮组装测试的固定估算由 542 降至 503 tokens（减少 39）；这不是 Google CountTokens 测量。
- **验证限度**：本轮没有新增 live 上游请求，也未将本地改动安装进运行中的 Web GUI。SDK、组件和真实宿主控制器的离线回归不冒充云端或已安装页面验收。

## 3. 历史云端实测：奥德赛七号全年舰长日志

> 本节继承 v1.5.0 的历史记录，仅用于保留已知长解码证据。文档同步没有重新发起请求、没有逐篇重审输出，不作为 v1.6.0、Carbon 模型或本轮恢复机制的新增 live 验证。

- **历史测试会话**：`session-73653d49-2d3a-4525-9891-32fd3ff62850`。
- **消息**：`b3acabdf-77c9-4b01-9883-ede0f11e5ce3`，`settlementSeq: 19`。
- **诊断记录 ID**：`f911d0c5-fe7a-43ca-b205-5d2202105a41`。
- **模型与路由**：`google-vertex` / `gemini-4-argon` / `generate-content`；`v1beta1`，`thinkingLevel: LOW`，`configuredMaxTokens: 131072`。
- **历史服务层级**：请求 `priority`，观测 `standard`，来源 `traffic-type`。

| 历史阶段 | HTTP / 耗时 | 输入 Token | 输出 Token | 结束原因 |
|---|---|---|---|---|
| Hop 1 | `200` / `961,781ms`，`1,291` 流式块 | `52,737` | `65,536` | `CONTINUATION`，有效 token |
| Hop 2 | `200` / `476,132ms` | `118,274` | `33,449` | `STOP` |

单回合输出 **98,985 tokens**，总耗时 **1,437,917ms**（约 23 分 58 秒），`hopCount: 2`、`continuationCount: 1`、`reconnectCount: 0`、`outcome: done`。输入水位 `52,737`，累计输入 `171,011`，累计总量 `269,996`。

历史记录描述完整输出 `DAY 001` 至 `DAY 365` 的全年日志与状态台账，并覆盖每周维护、月末报告和长期锚定事件。该内容结论来自原有账本，而非本轮独立复验。

## 4. npm 发布去重规则

- `.github/workflows/publish.yml` 仅由 `v*` 标签推送触发，标签必须与 `package.json` 的版本一致；main 推送、Release 发布及手动 dispatch 不再触发上传。
- 所有版本共用一个 concurrency 锁，`cancel-in-progress: false`；保留 OIDC Trusted Publishing、provenance 和现有最小权限，不新增 token。
- `.github/scripts/publish.mjs` 直接查询官方注册表。只有明确的 HTTP 404 才允许一次上传，网络、权限、服务端错误或异常响应均阻断上传；已公开版本须与当前提交的 `gitHead` 一致才跳过。
- 上传成功后继续持锁查询公开状态，最多 21 次、间隔 15 秒、每次请求超时 10 秒。暂存 E409 只进入同一只读查询流程，不重传，也不直接当作成功。
- 查询超时或来源不一致会明确失败；其他上传错误也不自动重试。先核查注册表、压缩包及来源证明，再决定是否需要人工处理；不要通过重传或删除版本来消除错误。已发布的 1.5.2、1.5.3 保持不变。
- 离线回归：`node --import ./test/offline-guard.mjs --test test/publish-workflow.test.mjs`。测试注入模拟注册表、上传与等待操作，不执行真实 npm 上传，也不访问外网；同时纳入现有 `npm test`。
- 此修复不改写旧标签中的历史工作流；不要重跑旧发布任务。只有包含修复的新提交及其后续版本标签使用新逻辑。
