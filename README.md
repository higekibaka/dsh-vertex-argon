# Gemini 4 Adapter

![Gemini 4 Adapter](<icon.svg>)

**面向 [DeepSeek Harness](<https://github.com/deepseek-ai/deepseek-harness>) 的 Google 官方双通道（Vertex AI + Gemini Developer API）Gemini 4 适配器，原生支持 Carbon、Hydrogen、Neon 和 Helium 四款模型、最多八个入口（已废弃的 `gemini-4-argon` 自动兼容路由至 `gemini-4-carbon`）、GenerateContent / Interactions 双协议、65K+ 多跳长解码与请求级诊断。**

- **当前版本**：`2.7.0`（[CHANGELOG.md](<CHANGELOG.md>)）
- **npm 包名**：`dsh-vertex-argon`（保留既有包名、官方通道路由与本地存储域 ID，官方通道用户可直接原地升级；`2.0.0` 已移除 `1.6.x` 非官方反代通道）
- **运行要求**：DSH `>=0.2.0-rc.2`，Node.js `^22.19.0 || >=24.0.0`（见 [package.json](<package.json>)）
- **图片输入**：DSH 0.3 RC1 下，GenerateContent 按 20 MiB Base64 总预算分摊 20 份，单图预览上限为 768 KiB；Interactions 仍按长边 2048 像素、单图 1 MiB 处理，不改变已保存的原图。

[快速开始](<#快速开始>) · [双官方通道与八个模型入口](<#双官方通道与八个模型入口>) · [GenerateContent 长解码](<#generatecontent长解码与四项韧性机制>) · [Interactions 韧性、mid-conversation 热更新与 Tool Retrieval](<#interactions韧性加固原生-mid-conversation-热更新与-tool-retrieval>) · [Gemini API 文件切片](<#gemini-api-显式文件切片>) · [配置速查](<#完整配置15-项>) · [诊断与工具](<#gemini-4-诊断与-argon_inspect-工具>) · [长解码实测参考](<#历史实测参考奥德赛七号全年舰长日志>)

---

## 核心特性

- **双官方通道 × 八个模型入口（Argon 已废弃兼容）**：同时接入 Google Cloud **Vertex AI**（`gemini-4-carbon` / `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-helium`）与 **Gemini Developer API**（`gemini-4-carbon-google` / `gemini-4-hydrogen-google` / `gemini-4-neon-google` / `gemini-helium-google`），两通道凭据与网关严格隔离，绝不暗中互借或静默回退。`gemini-4-argon` / `gemini-4-argon-google` 已从活跃目录与选择器移除，历史会话或直接调用将自动兼容路由至 `gemini-4-carbon`。
- **65K+ 多跳长解码与流自愈**：单跳上限 `65,536` tokens，最大输出预算可达 `1,048,576`（最多 32 跳）；首个检查点前实时流式输出，支持检查点尾段回滚续传、逐跳四阶段超时看门狗、零交付首包重试、仅思考结束单次续答自愈，以及 `MALFORMED_FUNCTION_CALL` 后 `VALIDATED` → `AUTO` 工具模式自动退避。
- **前缀缓存保护与确定性协议**：全系 Gemini 4 模型在 GenerateContent 出站前无条件剥离显式 `cachedContent` / `cached_content`（覆盖顶层、`config` 与 `httpOptions.extraBody`）；Interactions（顶层 `tools` 与 `system_input.added_tools`）与 GenerateContent（`functionDeclarations[].parameters` / `parametersJsonSchema`）出站工具声明统一执行确定性规范 JSON Schema 键序排序（保持数组顺序、不修改调用方对象），避免外部/MCP 工具参数键序抖动击穿前缀缓存；Interactions 用量观测支持官方 `usage.initial_input_tokens` 作为权威/兜底首跳上下文水位（即使跨跳仅在终态事件上报用量也不丢失，且绝不用累计 `total_input_tokens` 覆盖上下文水位）。
- **Interactions 协议、韧性加固、原生 mid-conversation 热更新与 Tool Retrieval**：支持前台流式及显式授权后的云端后台执行；内置 `creating` 预写防重计费锁、`last_event_id` 断点续读、`2026-05-20` 独立生命周期事件兼容、同会话历史死锁非流式对账、逐跳分阶段看门狗、无状态建连阶段重试、`validated` → `auto` 400 自动退避、非 2xx 安全白名单错误提取、多态步骤/内容块带签名回放；面向 Gemini API 四款活跃模型（Carbon / Hydrogen / Neon / Helium，含旧 Argon 兼容路由）同时提供 `systemPromptUpdate` / `toolUpdate: 'in-history'` 原生 mid-conversation `system_input` + `added_tools` / `removed_tools` 热更新，以及服务端 Tool Retrieval（`tool_search` + `defer_loading`）。
- **签名保真与跨模型安全降级**：完整保留并回放 `thoughtSignature` / `thought_signature`（含无文本独立签名块）；Carbon（及历史 Argon 兼容路由）原生映射 `low` / `medium` / `high` 三档（`max` 收敛为 `high`），Hydrogen / Neon 额外放行 `xhigh` 第四档（`max` 收敛为 `xhigh`，永不下发 `thinkingBudget`），Helium 在此基础上再支持 `minimal`；在 Carbon ↔ Hydrogen ↔ Neon ↔ Helium、历史 Argon 会话或跨通道切换时自动将旧工具历史安全降级为文本记录并清洗污染块。
- **Gemini API 显式文件切片（双协议对等）**：默认关闭；显式开启 `allowGeminiFilesApi` 后热注册延迟工具 `argon_slice_file`，支持在 Gemini API 官方四款活跃模型（`*-google`）的 Interactions（`v1beta`）与 GenerateContent 双协议下对 PDF、Microsoft Office / OpenDocument 文档、电子表格、视频与音频按页码/表格范围/时间窗/内容层/分辨率切片读取，仅按所切片段计费，支持 48h 去重复用与 6 切片活跃窗口自动卸载；Vertex AI 通道不受影响。
- **Gemini 4 诊断面板与只读工具**：在右侧栏、会话详情页与单条回复底部提供请求摘要、基础 Token 水位与纯前端计算的**缓存命中率**（首跳 `reportedCacheTokens / reportedInputTokens`、多跳累计 `billedCachedTokens / billedPromptTokens` 与逐跳 `cachedTokens / promptTokens`，严格区分首跳上下文水位与跨跳累计用量，不修改持久化 Schema）、12 列逐跳轨迹、分页原始响应证据、云端 Interaction ID 只读查询与全局恢复锁管理，并向智能体提供延迟加载的只读工具 `argon_inspect`。

---

## 快速开始

### 1. 安装插件

在 DSH 对话中直接请求安装：

```text
请用 plugin_manager 的 install_bundle 安装 dsh-vertex-argon
```

或通过宿主 CLI 安装到桌面 Profile：

```sh
dsh plugin --profile desktop add dsh-vertex-argon
```

### 2. 声明模型入口

在 DSH「**设置 → 模型**」的原生 `Google` 或 `Google Vertex AI` 供应商下添加 `gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-neon` 或 `gemini-helium`，插件会自动识别并在模型选择器中暴露 **Gemini 4 Adapter** 分组下的对应入口（按声明显示，最多 8 个；`gemini-4-argon` 已废弃并移出选择器，历史会话与旧调用将自动兼容路由至 `gemini-4-carbon`）。

### 3. 配置官方凭据

凭据统一按 DSH `credentials` → `launchEnvironment` → `process.env` 顺序解析；若凭据服务报错将直接失败，不会偷偷回退到旧环境变量。

- **Vertex AI（ADC 模式）**：配置 `GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_CLOUD_PROJECT`（或 `GCLOUD_PROJECT`）与 `GOOGLE_CLOUD_LOCATION`。
- **Vertex AI（Express 模式）**：配置 `GOOGLE_CLOUD_API_KEY`。
- **Gemini Developer API**：配置 `GOOGLE_API_KEY` 或 `GEMINI_API_KEY`（或宿主模型设置中指定的 `apiKeyEnv`）。

---

## 双官方通道与八个模型入口

底层 Provider ID 为 `google-vertex-argon`，模型选择器分组显示为 **Gemini 4 Adapter**（实现见 [adapter.js](<adapter.js>) 与 [google-connection.js](<google-connection.js>)）。

| 官方通道 | 活跃模型 ID | 上游基础模型 | 协议/诊断 `route` | 协议与服务层级配置 |
|---|---|---|---|---|
| **Vertex AI** | `gemini-4-carbon` | `gemini-4-carbon` | `google-vertex` | `vertexProtocol` / `vertexServiceTier` |
| **Vertex AI** | `gemini-4-hydrogen` | `gemini-4-hydrogen` | `google-vertex` | `vertexProtocol` / `vertexServiceTier` |
| **Vertex AI** | `gemini-4-neon` | `gemini-4-neon` | `google-vertex` | `vertexProtocol` / `vertexServiceTier` |
| **Vertex AI** | `gemini-helium` | `gemini-helium` | `google-vertex` | `vertexProtocol` / `vertexServiceTier` |
| **Gemini API** | `gemini-4-carbon-google` | `gemini-4-carbon` | `google-generative-ai` | `googleProtocol` / `googleServiceTier` |
| **Gemini API** | `gemini-4-hydrogen-google` | `gemini-4-hydrogen` | `google-generative-ai` | `googleProtocol` / `googleServiceTier` |
| **Gemini API** | `gemini-4-neon-google` | `gemini-4-neon` | `google-generative-ai` | `googleProtocol` / `googleServiceTier` |
| **Gemini API** | `gemini-helium-google` | `gemini-helium` | `google-generative-ai` | `googleProtocol` / `googleServiceTier` |

> **`gemini-4-argon` 废弃与兼容说明**：`gemini-4-argon` 与 `gemini-4-argon-google` 已全面废弃并从活跃模型目录、模型选择器及路由自动探测中移除，空路由兜底与默认上游模型均切换为 `gemini-4-carbon`。为保证旧会话平滑衔接，若历史对话或外部调用仍传入 `gemini-4-argon` / `gemini-4-argon-google`，适配器将自动兼容路由至 `gemini-4-carbon`（维持 `low` / `medium` / `high` 三档思考与安全跨模型历史降级）。底层包名 `dsh-vertex-argon`、Host 注册名 `local-vertex-argon`、Provider ID `google-vertex-argon`、工具名 `argon_inspect` / `argon_slice_file` 以及存储域 `vertex_argon_*` 均保持不变。

### Gemini Helium：型号与配置

在原生供应商下填写 **`gemini-helium`**，不用写 `models/` 或 `-google`。只配置 Google 就只增加 Gemini API 入口；两个供应商都配置会各增加一个。`-google` 是本插件区分通道的后缀，不发给 Google。

- **正式名称**：[正式发布说明](<https://aistudio.google.com/docs/changelog#12-18-2026>)、[模型规格](<https://aistudio.google.com/docs/models/gemini-helium>)和 [Vertex AI 模型页](<https://docs.cloud.google.com/gemini/platform/models/gemini/helium>)均以 `gemini-helium` 为准。插件不接受带 `4` 的 Helium 拼法，旧配置请改为正式型号；不影响 Hydrogen。
- **双端实测（2026-12-19）**：Gemini Developer API 的两种协议都将两种拼法解析为 `gemini-helium`，但 Vertex AI（同一项目、`global`、`v1beta1`）只接受正式 ID，另一拼法分别返回 404、400。插件不尝试换名重发。
- **思考**：会话可选 `minimal`、`low`、`medium`、`high`、`xhigh`。模型默认 `high`，插件设置或请求指定档位时以指定值为准。`minimal` 不等于关闭；`off` 仍拒绝，`max` 映射为 `xhigh`。
- **协议与区域**：两通道均可选 GenerateContent 和 Interactions。输入、思考、输出共用 1,048,576 token，默认单段上限 65,536；插件原有长解码和存储授权限制不变。仅隐式缓存。[云端指南](<https://docs.cloud.google.com/gemini/platform/models/guides/gemini-helium>)列出 `global`、`us`，不含 `eu`，还需项目具备访问资格；插件不自动改区。
- **附件**：沿用原有文件授权。按[迁移指南](<https://aistudio.google.com/docs/whats-new-gemini-helium>)，未指定处理方式的 PDF 默认只用渲染页图；同步视频的自动处理取决于 SDK 和请求形式，后台 Interactions 省略处理方式时为静态。插件通过 GenerateContent 发送带时间段、帧率或内容层的 Helium 视频切片时，显式指定 `STATIC`，避免与自动处理冲突。

### 跨模型切换与历史清洗规则

- **同模型连续对话**：完整保留原生 `thoughtSignature` / `thought_signature` 与 `functionCall` / `functionResponse` 签名回放。
- **跨模型或跨通道切换（如 Carbon ↔ Hydrogen ↔ Neon ↔ Helium、历史 Argon 会话切换、Vertex ↔ Gemini API）**：出站前自动将含推理或工具调用的旧回合降级为纯文本记录（剔除旧思考块，将已完成工具调用转为角色安全的文本摘要，未完成调用直接拦截），避免因底层摘除跨模型签名而发出裸 `functionCall` 或孤立 `functionResponse`。
- **原生入口兼容保护与确定性出站**：插件同时为宿主原生 `google` 与 `google-vertex` 适配器中的 Gemini 4 模型注入 GenerateContent 思考档位映射、采样参数剥离、全系显式 `cachedContent` / `cached_content` 剥离、工具声明规范 JSON Schema 键序排序与签名回放保护。

---

## GenerateContent：长解码与四项韧性机制

Gemini Developer API 的 GenerateContent 请求会显式发送 `store: false`，包括续传和重试；插件不会向 Vertex AI 添加该字段。此行为与 Interactions 的存储许可分开。

开启 `longDecode` 后，Vertex AI 使用 `v1beta1`，Gemini API 使用 `v1beta`（实现见 [generate-content.js](<generate-content.js>)，完整契约见 [协议合同](<docs/implementation/DECISIONS.md>)）。关闭 `longDecode` 仅停用跨跳续传与仅思考自愈，首包零交付重试和阶段看门狗依然生效。

1. **流内错误识别与服务端退避**：HTTP `200` 的 SSE 流中若出现顶层 `{ error }` 同样按流内故障处理。自动解析 `Retry-After`、Google `details` 中的 `retryDelay` / `quotaResetDelay` 及错误文本等待提示，叠加 `200ms` 余量后与指数退避取较大值；若服务端要求等待超过 `60s` 则立即失败，避免无意义长挂起。
2. **逐跳四阶段独立超时看门狗**：首包等待（`initial-ttft`）、思考流（`thinking`）、思考转正文/工具（`transition`）各 `180s`，可见正文或工具流滑动超时 `120s`。每跳持有独立 `AbortController`；仅真实生成进展会刷新超时预算，空心跳帧、空思考帧、无名工具块及重复签名均不会续命，且下游暂停消费不会消耗上游等待计时。
3. **首检查点前实时流式与检查点回滚恢复**：在取得首个 `32,768` token 检查点前实时向界面 `yield` 分片，零缓冲延迟；若在 `yield` 任何分片前遇可恢复中断，支持无 token 的 `retry-initial`（最多重试 3 次）。一旦取得 `continuationToken` 检查点，断流时自动丢弃未确认尾段并从最近检查点续传（同一检查点无进展最多重试 3 次）。
4. **仅思考结束（STOP）单次自愈**：当某一跳输出了思考内容却未产出任何可见文本或工具调用便以 `STOP` 结束（且非安全拦截）时，自动触发至多一次 `thinking-dropout-heal`——有检查点则直接续写，无检查点则携带原签名思考追加续答提示完成本轮输出。

---

## Interactions：韧性加固、原生 mid-conversation 热更新与 Tool Retrieval

Interactions 协议除云端后台恢复（`creating` 预写锁、`last_event_id` 断点续读与非流式僵尸锁对账）外，同步内置四项协议韧性机制、Interactions `v1beta` 原生 mid-conversation 系统提示与工具热更新，以及 Google Tool Retrieval 按需工具检索能力（完整契约见 [协议合同](<docs/implementation/DECISIONS.md>)）：

### 四项韧性加固

1. **非 2xx 安全结构化错误提取**：对非 2xx 响应体做有界 JSON 解析（64 KiB），严禁将上游任意 `error.message` 原文拼入对外错误或脱敏诊断；仅提取受白名单校验的归一化错误码（如 `INVALID_ARGUMENT`、`RESOURCE_EXHAUSTED`）与 HTTP 状态码，并解析 `error.details` 中的 `RetryInfo` / `retryDelay` 参与退避；开启 `retainRawResponses` 时将原始错误 JSON 记入受控响应仓。
2. **流式分阶段滑动看门狗**：对齐 GenerateContent 阶段预算（`initial-ttft` / `thinking` / `transition` 各 `180s`，`streaming` `120s`），每跳持有独立 `AbortController`，仅在等待上游连接或迭代期间计时（下游暂停消费不消耗预算），且仅在首次阶段推进、非空文本、具名 `function_call`/`tool_search_call`、有界集合新签名、新 `event_id` 检查点或终态事件时刷新预算。
3. **无状态建连阶段重试**：当 `store: false` 且未开启后台执行（`!interactionsBackground`）时，仅在 **`create` 请求建立阶段** 遇到可恢复错误（如 HTTP `408`/`429`/`5xx` 或建连超时等未建连瞬态网络错误，且服务端建议等待 `<= 60s`）才重发 `create`（至多 3 次，诊断标记 `retry-initial`）；一旦已收到 HTTP `200 text/event-stream` 响应头进入流阶段，断流不再重发 `create` POST；`store: true` 或后台模式下同样严禁重发，避免重复计费。
4. **`validated` → `auto` 400 自动退避与多态步骤回放**：含工具请求默认使用 `tool_choice: 'validated'`；若未显式指定 `toolChoice` 且首次 `create` 远端未建单前直接返回 HTTP `400`（排除 `MODEL_NOT_FOUND`），自动退避为 `'auto'` 并同步剥离服务端 `tool_search` 与所有 `defer_loading` / `short_description` 重试 1 次（`retry-original`）。状态机同时完整保留 `tool_search_call`、`tool_search_result`、`processing_call`、`processing_result` 与 `image`/`audio`/`document`/`video` 非文本块及签名用于无状态回放，且不向宿主发送伪造工具调用。

### 原生 mid-conversation 系统提示与工具热更新（`in-history`）

在 Gemini API + Interactions `v1beta` 下，本适配器对官方四款活跃模型（Carbon / Hydrogen / Neon / Helium，含旧 Argon 兼容路由至 Carbon）同时声明 `systemPromptUpdate: 'in-history'` 与 `toolUpdate: 'in-history'`：宿主会把首轮之后的 `system` / `developer` 消息以 `system_input` 步骤下发，并把工具增删编码为 `added_tools` / `removed_tools`。首轮（首条 `user` 之前）的系统提示仍归顶层 `system_instruction`；首条 `user` 之后相邻的多条 `system` / `developer` 会合并为唯一 1 条紧贴对应 `user_input` 之前的 `system_input`，工具循环中途的变更延后到下一处合法 `user_input` 前合并；请求绝对尾部没有后续 `user` 时不再冒发悬空 `system_input`，而是把文本与移除提示放入尾部 `<system-reminder>` `user_input`，并把全新工具安全提升进顶层 `tools`。出站顶层 `tools` 与 `system_input.added_tools` 的 JSON Schema 统一按确定性键序规范化排序（保持数组顺序、不改动调用方对象），避免外部/MCP 工具参数键序抖动导致前缀缓存失效。三条上游 HTTP `400` 红线由静态切分与离线单测双锁死：每轮至多 1 条且必须紧贴 `user_input` 之前；除同一 step 先删后增的原地替换外，`added_tools` 中的工具名不与顶层 `tools` 重叠；顶层 `tools` 持续保留首轮基线（含已进入 `removed_tools` 的工具），且 `removed_tools` 必须为 `[{ type: 'function', name }]` 对象数组。`interactionsToolRetrieval: 'off'` 只关闭服务端 `tool_search` / `defer_loading` / `short_description`，不关闭 `in-history` 热更新；Vertex AI、GenerateContent 与显式锁定 `/v1/interactions` 的网关不声明这两个字段，完整保持旧全量加载与顶层 `system_instruction` 路径。

### Tool Retrieval 三档模式与模型/通道适用矩阵

本适配器仅支持 DSH 本地 `function` 工具（含宿主桥接的 `mcp__*` 函数工具）与服务端 `{"type": "tool_search"}`；显式传入原生远端 `mcp_server` 工具或客户端模式 `execution: "client"` 的 `tool_search` 均会在发包前直接拒绝。`interactionsToolRetrieval` 支持三档配置（默认 `explicit`）：

- **`off`（关闭）**：剥离输入工具上的 `deferLoading` / `shortDescription`，按常规全量声明发送。
- **`explicit`（按工具声明延迟 · 默认）**：仅对显式声明 `deferLoading: true` 的工具（如只读工具 `argon_inspect`）输出 `defer_loading: true`，并在存在延迟工具时于 `tools` 首位自动注入唯一服务端 `{"type": "tool_search"}`；宿主侧由 `systemPromptUpdate` / `toolUpdate: 'in-history'` 保留延迟标记与工具热更新语义，中途新增的延迟工具通过 `system_input.added_tools` 下发并带 `defer_loading`，不再写入 `system_instruction`。
- **`auto`（自动延迟外部与 MCP 工具）**：除显式 `deferLoading: true` 外，当工具总数 `>= 2` 时对未显式设 `deferLoading: false` 的外部/MCP/插件长尾工具自动标记 `defer_loading: true`。

| 官方通道 `route` | 协议 | 活跃模型 | Tool Retrieval 行为 |
|---|---|---|---|
| `google-generative-ai` | `interactions`（`v1beta`） | `gemini-4-carbon-google` / `gemini-4-hydrogen-google` / `gemini-4-neon-google` / `gemini-helium-google` | 支持（向宿主声明 `systemPromptUpdate` / `toolUpdate: 'in-history'` 原生 `system_input` 热更新；`explicit` / `auto` 另注入服务端 `tool_search`；`off` 保留 `in-history` 但剥离 `tool_search` / `defer_loading` / `short_description`；若自定义网关 URL 显式锁定 `/v1/interactions` 非 `v1beta`，则自动回退常规全量模式） |
| `google-vertex` | `interactions` | 全部四款模型 | 本插件仍全量加载工具，未启用 Vertex 的预览版检索 |
| 任一官方通道 | `generate-content` | 全部八个入口 | 不适用（Google Tool Retrieval 仅 Interactions `v1beta` 支持） |

---

## Gemini API 显式文件切片

开启设置项 `allowGeminiFilesApi`（默认关闭）后，插件热注册延迟工具 **`argon_slice_file`**（`deferLoading: true`），面向 **Gemini Developer API 四款活跃模型（`*-google`）** 在 **Interactions（`v1beta`）** 与 **GenerateContent** 双协议下原生支持服务端文件切片：

- **支持格式与切片维度**：
  - **文档与幻灯片**（`.pdf` / `.docx` / `.doc` / `.dotx` / `.odt` / `.pptx` / `.ppt` / `.odp`）：`startPage`、`endPage`、`contentLayers`（`page_text` / `page_image`）、`resolution`（`low` / `medium` / `high` / `ultra_high`）。
  - **电子表格**（`.xlsx` / `.xls` / `.ods`）：`sheetIndex`、`visibleCells`（A1 区域如 `"A1:H50"`）、`contentLayers`（`data` / `formulas` / `visual`）、`resolution`（开启 `visual` 时）。
  - **视频**（`.mp4` / `.mpeg` / `.mpg` / `.mov` / `.avi` / `.flv` / `.webm` / `.wmv` / `.3gp`）：`startOffset`、`endOffset`、`fps`（`0 < fps <= 24`）、`contentLayers`（`frames` / `audio` / `transcript`）、`resolution`（含 `frames` 时）。
  - **音频**（`.wav` / `.mp3` / `.aiff` / `.aac` / `.ogg` / `.flac` / `.m4a`）：`startOffset`、`endOffset`。
- **隐私与安全护栏**：
  - 仅 Gemini API 官方活跃模型（`*-google`，含旧 Argon 兼容路由）生效；Vertex AI、非 Gemini 4 模型与显式 `/v1/interactions` 网关均前置拒绝，绝不读取 Vertex 保留环境变量名。
  - 会话日志仅落盘纯文本 JSON 摘要；本地文件采用单句柄定长校验与 `<= 8 MiB` 分块续传防 TOCTOU，按 `(principalHash, endpointBase, sha256, mimeType)` 48h 内去重复用；关闭开关后立即中止在途上传并停止新请求注入；单会话保留最近 6 个活跃切片，更早或过期切片自动降级为文本提示。

---

## 完整配置：15 项

以下为 [index.js](<index.js>) 定义的全部实时生效配置（UI 设置面板见 [client.js](<client.js>)）：

| 分组 | 配置项 | 默认值 | 取值范围与说明 |
|---|---|---|---|
| 基础与生成 | `showInModelPicker` | `true` | 是否在会话模型选择器中显示 **Gemini 4 Adapter** 分组 |
| 基础与生成 | `reasoning` | `medium`（UI 设置页）/ 未配置时 Hydrogen、Neon 与 Helium 模型默认 `high` | 默认思考档位：`low` / `medium` / `high`（Hydrogen、Neon 与 Helium 会话内支持 `xhigh`，仅 Helium 支持 `minimal`） |
| 基础与生成 | `maxTokens` | `65536` | `1`–`1048576`；超过 `65,536` 需启用长解码；协议请求上限支持至 `1,048,576`（`configuredMaxTokens` 仍为宿主压缩预留 `131,072` 空间） |
| 基础与生成 | `contextWindow` | `1048576` | `1`–`1048576`；供 DSH 本地预算与上下文压缩计算使用 |
| 基础与生成 | `longDecode` | `true` | 控制 > 65,536 输出上限、GenerateContent 检查点续传与仅思考自愈 |
| 协议与服务层级 | `googleProtocol` | `generate-content` | `generate-content` / `interactions`（仅作用于 Gemini API） |
| 协议与服务层级 | `vertexProtocol` | `generate-content` | `generate-content` / `interactions`（仅作用于 Vertex AI） |
| 协议与服务层级 | `googleServiceTier` | `standard` | `standard` / `flex` / `priority`（仅作用于 Gemini API） |
| 协议与服务层级 | `vertexServiceTier` | `standard` | `standard` / `flex` / `priority`（受下方能力矩阵约束） |
| 协议与服务层级 | `vertexPaygoOnly` | `false` | 仅为 Vertex AI GenerateContent 附加 PayGo 共享池请求头 |
| Interactions 后台、工具检索与文件切片 | `allowInteractionStorage` | `false` | 允许向 Google 发送 `store: true` 云端存储许可（后台模式前置条件） |
| Interactions 后台、工具检索与文件切片 | `interactionsBackground` | `false` | 启用 Interactions 云端后台执行与断点恢复 |
| Interactions 后台、工具检索与文件切片 | `interactionsToolRetrieval` | `explicit` | `off` / `explicit` / `auto`；仅 Gemini API + Interactions `v1beta` 下的四款活跃模型（Carbon / Hydrogen / Neon / Helium）生效；三档都保留 `systemPromptUpdate` / `toolUpdate: 'in-history'` 门控，`off` 只关闭 `tool_search` 与 `defer_loading` / `short_description`；Vertex AI 与显式锁定 `/v1/interactions` 的自定义网关自动回退全量加载 |
| Interactions 后台、工具检索与文件切片 | `allowGeminiFilesApi` | `false` | 显式授权将本地文件上传至 Google Files API（云端托管最长 48 小时）并热注册 `argon_slice_file` 工具；仅 Gemini API 官方活跃模型（`*-google`）生效，覆盖 Interactions（`v1beta`）与 GenerateContent 双协议 |
| 诊断与高级 | `retainRawResponses` | `false` | 允许本地留存解析后的上游 JSON 响应帧（关闭不影响既有记录） |

### 服务层级与 Vertex PayGo 能力矩阵

[service-level.js](<service-level.js>) 在发包前执行组合预检；不受支持的组合直接以 `ARGON_SERVICE_TIER_UNVERIFIED` 拒绝，绝不静默篡改用户所选层级或协议。

| 通道 `route` | 协议 | 支持的服务层级 | `vertexPaygoOnly` |
|---|---|---|---|
| `google-generative-ai` | `generate-content` | `standard` / `flex` / `priority` | 不适用 |
| `google-generative-ai` | `interactions` | `standard` / `flex` / `priority` | 不适用 |
| `google-vertex` | `generate-content` | `standard` / `priority` | 支持（`X-Vertex-AI-LLM-Request-Type: shared`） |
| `google-vertex` | `interactions` | 仅 `standard` | 不支持 |

---

## Gemini 4 诊断与 `argon_inspect` 工具

可通过右侧栏 **Gemini 4 诊断**、对话顶栏视图 **Gemini 4 详情** 或每条助手回复下方的详情图标打开面板。诊断记录经 [request-association.js](<request-association.js>) 精确绑定到最终 `messageId` 与 `settlementSeq`。

### Debug 面板：单请求全链路证据

- **请求摘要**：请求 ID、官方通道（`Vertex AI` / `Gemini API`）、协议、思考档位、结果状态、失败类别、总耗时、末跳结束原因、消息关联状态与**缓存命中率**（多跳时同步展示累计缓存命中率）。
- **Token 水位与缓存命中率**：清晰拆分单次上下文水位（`reportedInputTokens` / `reportedCacheTokens` / `outputTokens` / `thoughtsTokens` / `totalTokens`，Interactions 优先识别官方 `usage.initial_input_tokens`）与多跳累计观测计数（`billedPromptTokens` / `billedCachedTokens` / `billedOutputTokens` / `billedThoughtsTokens` / `billedToolTokens` / `billedTotalTokens`），并在前端纯展示层直接基于已有字段计算首跳缓存命中率（`reportedCacheTokens / reportedInputTokens`）与多跳累计命中率（`billedCachedTokens / billedPromptTokens`），分母为 `0`/缺失/异常时显示 `—`，不改持久化 Schema，不做虚构计费估算。
- **12 列 Step / Hop 轨迹明细**：逐跳展示 `hopIndex`、`trigger`、`status`、`streamErrorStatus`、`errorPhase`、`backoffDelayMs`、`chunkCount`、`hasCheckpoint`、`finishReason`、`errorCodes`、`durationMs` 以及纯前端计算的逐跳缓存命中率（`cachedTokens / promptTokens`）。
- **原始响应与完整 JSON**：开启留存授权后可按帧、按字符分页检视上游 JSON 片段，并查看完整的 `locator` 与脱敏诊断对象。

### Operations 面板：云端查询与恢复锁管理

- **按 ID 查询云端状态**：使用当前通道凭据对已知 Cloud Interaction ID 发起一次只读 `GET`，不会恢复生成、取消任务或执行云端返回的工具调用。
- **全局防重复创建保护**：集中展示本地后台任务的恢复状态；当历史后台创建结果未知（`creating` / `unknown`）时阻止重复扣费请求，支持用户在核实后手动确认解除本地拦截。

### 只读智能体工具 `argon_inspect`

由 [inspector-tool.js](<inspector-tool.js>) 注册（默认 `deferLoading: true`，不占用常规对话首轮上下文），仅读取当前会话诊断或执行显式只读查询：

| `action` | 说明 | 主要参数 |
|---|---|---|
| `list` | 列出当前会话保留的请求摘要 | `messageId?`、`limit?`（1–50） |
| `detail` | 分页读取单条请求的诊断详情与逐跳轨迹 | `requestId`、`offset?`、`limit?`（1–10） |
| `response` | 按帧与字符偏移分页读取本地留存的上游 JSON | `requestId`、`index?`、`offset?`、`length?` |
| `query` | 使用官方通道当前凭据单次只读查询云端 Interaction ID | `route`、`id` |
| `query-response` | 分页读取 `query` 返回的临时查询结果 | `queryId`、`offset?`、`length?` |

---

## 存储与隐私说明

- `vertex_argon_diagnostics`：保留最近 200 条脱敏结构化诊断记录，不含对话正文或密钥；读取旧版本历史记录时自动兼容剔除已退役字段，不改写旧磁盘文件。
- `vertex_argon_responses`：默认关闭；显式开启 `retainRawResponses` 后最多保留 20 条记录（总上限 64 MiB，单条上限 16 MiB / 16,384 帧）。留存内容为解析后的上游 JSON（可能含敏感正文、图片数据与签名），请按不可信数据审慎对待。
- `vertex_argon_interactions`：保存 Interactions 后台模式的预写创建锁与断点恢复游标。

---

## 历史实测参考：奥德赛七号全年舰长日志

> 以下数据采集自 `v1.5.0` 在 Vertex AI `gemini-4-argon` 上的真实长解码运行记录（诊断 ID：`f911d0c5-fe7a-43ca-b205-5d2202105a41`），用于展示跨 `65,536` 单跳上限的多跳续写表现；工程架构与离线回归详情见 [验证账本](<docs/implementation/STATUS.md>)。

任务要求单回合连续生成 `DAY 001` 至 `DAY 365` 的全年舰长日志，完整维持每日状态、每周维护、月末报告与第 100 / 200 / 215 / 300 / 365 天的锚定事件。

| 实测指标 | 记录值 |
|---|---|
| 通道 / 模型 / 协议 | `google-vertex` / `gemini-4-argon` / `generate-content`（`v1beta1`） |
| 思考档位 / 输出预算 | `LOW` / `131,072`（长解码开启） |
| 请求 / 观测服务层级 | `priority` → `standard`（来源：`traffic-type`） |
| Hop 1 | HTTP `200` · `961,781 ms` · `1,291` 块 · 输入 `52,737` / 输出 `65,536` · `CONTINUATION` |
| Hop 2 | HTTP `200` · `476,132 ms` · 输入 `118,274` / 输出 `33,449` · `STOP` |
| 单回合总输出 / 总耗时 | **98,985 tokens** / **1,437,917 ms**（约 23 分 58 秒） |
| 首跳输入水位 / 累计输入 / 累计总量 | `52,737` / `171,011` / `269,996` |
| 总跳数 / 异常重连次数 | `2` / `0` |

---

## 本地开发与离线测试

仓库内部架构说明见 [实现架构](<docs/implementation/README.md>)，协议边界见 [协议合同](<docs/implementation/DECISIONS.md>)，协作规范见 [AGENTS.md](<AGENTS.md>)。

```bash
# 标准离线测试（自动复用本机已有 DSH 依赖，全程拦截真实外网请求）
npm test

# 显式指定宿主目录运行
DSH_TEST_HOST_ROOT=/path/to/deepseek-harness npm test

# Windows 受限沙盒禁止子进程命名管道时，使用单进程聚合运行
node --experimental-transform-types --import ./test/offline-guard.mjs \
  --import ./test/host-loader.mjs --test --test-isolation=none test/*.test.mjs
```

测试套件先经 [offline-guard.mjs](<test/offline-guard.mjs>) 封锁除测试自建 IPv4 回环外的全部网络访问，再由 [host-loader.mjs](<test/host-loader.mjs>) 与 [host-internals.mjs](<test/host-internals.mjs>) 加载真实宿主模块与匹配版本的 React 进行端到端离线核验。

## 与 billion-context 配合提示

较早版本的代理网关可能重排消息或丢弃独立签名块（参考 [Issue #3159](<https://github.com/ranxianglei/billion-context/issues/3159>) / [PR #3167](<https://github.com/ranxianglei/billion-context/pull/3167>)、[Issue #3158](<https://github.com/ranxianglei/billion-context/issues/3158>) / [PR #3162](<https://github.com/ranxianglei/billion-context/pull/3162>)）。搭配自定义网关时请开启对应上游透传支持；本插件的双官方通道凭据隔离规则不受自定义 `baseURL` 影响。

## License

[MIT](<LICENSE>) © [hgk](<https://github.com/higekibaka>)

[![powered by dsh](<https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white>)](<https://github.com/deepseek-ai/deepseek-harness>)
