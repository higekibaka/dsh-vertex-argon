# Gemini 4 Adapter（`dsh-vertex-argon`）维护与发版说明

维护前先读文档再核源码；展示名 **Gemini 4 Adapter**，包名 `dsh-vertex-argon`，版本与宿主兼容（`>=0.2.0-rc.2`）见 [package.json](<package.json>)。依次查：[实现架构](<docs/implementation/README.md>)、[协议合同](<docs/implementation/DECISIONS.md>)、[验证账本](<docs/implementation/STATUS.md>)。

## 工程边界
- **纯插件**：仅用 DSH 公开 `llm`/`storageDomain`/`typert`/`settings`/`tools`/Web Client Slots，不改宿主源码/归档/profile。
- **本地与离线**：未授权不装插件/下依赖/发真实请求；单测必先载 [offline-guard.mjs](<test/offline-guard.mjs>) 再载 [host-loader.mjs](<test/host-loader.mjs>)，测试数据实际日志。
- **并行与发包**：按认领范围先读后改不越界；**严禁在审查循环打 Tag 发包**，定稿经总工 Triage 后只打一次 `v*` 正式发 npm，再升桌面 Profile 实测。

## 不得破坏的合同
- **双通道四款模型、八个入口**：Vertex（`gemini-4-{carbon,hydrogen,neon}` 与 `gemini-helium`，`route=google-vertex`）与 Gemini API（`gemini-4-{carbon,hydrogen,neon}-google` 与 `gemini-helium-google`，`route=google-generative-ai`）。Helium 仅接受正式型号 `gemini-helium`，不设置带代际数字的别名；`-google` 仅作本地路由区分。`gemini-4-argon*` 已废弃移出目录/选择器（空默认切 `gemini-4-carbon`，旧调用自动兼容路由至 `gemini-4-carbon` 保持三档思考与安全降级）；保留 `dsh-vertex-argon`/`local-vertex-argon`/`google-vertex-argon`/`argon_inspect`/`argon_slice_file`/`vertex_argon_*`。
- **思考档位与出站规范**：Helium 支持 `minimal/low/medium/high/xhigh`（模型默认 `high`，`max->xhigh`，拒 `off`，诊断保留 `MINIMAL`）；`hydrogen*`/`neon*`（`supportsXhighReasoning`）支持 `low/medium/high/xhigh`（默认 `high`，`max->xhigh`，拒 `minimal`/`off`）；Carbon 与历史 Argon 严限三档（`max->high`），`xhigh` 发包前即报 `UNSUPPORTED_REASONING_EFFORT`（GenerateContent）或校验错（Interactions）。全系 GenerateContent 出站必剥离顶层/`config`/`httpOptions.extraBody` 的 `cachedContent`/`cached_content`；Interactions（`tools`/`system_input.added_tools`）与 GenerateContent（`functionDeclarations[].parameters`/`parametersJsonSchema`）工具 Schema 必做确定性键序排序（保数组序、不改原对象、防循环/深度越界）。上游 ID 由 `officialUpstreamModel` 决定；Gemini Key 与 Vertex Key 严格隔离不回退。
- **GenerateContent 韧性**：首检查点前实时交付；零已 `yield` 分片才允许初始重试；保逐跳超时、服务端等待建议、尾段回滚与至多一次仅思考 STOP 自愈。
- **Interactions 韧性与 Tool Retrieval**：
  - 非 2xx 仅取白名单归一化码与 `RetryInfo`，**禁将上游 `error.message` 拼入对外错误或诊断**；流式分阶段看门狗 `180s/180s/180s/120s`，瞬态码白名单（`service_unavailable`/`too_many_requests`/`rate_limit_exceeded`/`quota_exceeded` 等）置 `recoverableStreamError: true`、不置 `remoteTerminalError`、退出 `'read-interrupted'` 不误取消远端任务。
  - 无状态 `retry-initial`（`store: false && !interactionsBackground`，≤3 次）仅限 `create` 建连阶段（`408/429/5xx`/超时），收到 `200 text/event-stream` 或 `store: true`/后台模式禁重发 `POST`。`tool_choice: 'validated'` 遇未建单 `400`（非 `MODEL_NOT_FOUND`）退 `'auto'` 并剥离 `tool_search`/`defer_loading`/`short_description` 重试 1 次。用量接受合法非负安全整数 `usage.initial_input_tokens` 作首跳水位（禁 `total_input_tokens` 覆盖）。
  - 仅支持 DSH 本地 `function`（含 `mcp__*`）与服务端 `{"type":"tool_search"}`（发包前拒远端 `mcp_server` 与 `execution:"client"`）。`interactionsToolRetrieval` 与 `v1beta` 热更新（`systemPromptUpdate: 'in-history'`、`toolUpdate: 'in-history'`→`system_input`+`added_tools`/`removed_tools`）在 Gemini API `v1beta` 四款活跃模型（含 Argon 兼容）生效；`interactionsToolRetrieval:'off'` 只关检索不关 `in-history`；Vertex 与显式 `/v1/interactions` 回退全量加载与顶层 `system_instruction`。
  - **三条 HTTP 400 红线（静态+单测双锁）**：①`system_input` 紧贴 `user_input` 前且每轮 ≤1 条（禁单发或跟 `function_result` 后）；②除同 step 先 `removed_tools` 再 `added_tools` 原地替换外，`added_tools` 名称不得同时在顶层 `tools`（含 `defer_loading`）；③顶层 `tools` 持续保留首轮基线工具，`removed_tools` 必为 `[{type:'function',name}]`。
- **Files API 切片（`allowGeminiFilesApi`，第 15 项 `volatile`，默认 `false`）**：仅开放 Gemini API 四款活跃模型（`*-google` 含 Argon 兼容；Vertex/显式 `/v1/interactions` 拒；禁拿 Vertex 环境变量作 Developer Key）。关闭时不注册 `argon_slice_file`/不上传/不注入；撤销即 `revokeConsent()` 停在途上传并停注入。单句柄校验防 TOCTOU、分块 `<=8 MiB`、并发 `4`、按 `(principalHash,endpointBase,sha256,mimeType)` 48h 去重、`sliceId` 1:1 绑定、单会话 ≤6 活跃切片超窗卸载；日志纯文本 JSON（不增 `storageDomain`）。
- **诊断、存储与诚信**：诊断只留基本 Token/请求摘要/hop/响应证据（不恢复费用/模态账本）；缓存命中率仅在 `client.js` 展示层算，不改持久化 Schema；保留 Debug/Operations 与双通道 `query-response`。存储读兼容剔旧字段、写严格不改旧盘；原始响应默认不捕、关开关不清空。历史实测必标来源，无实测证据禁称已发布/安装/通过。
