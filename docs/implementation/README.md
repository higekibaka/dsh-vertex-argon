# Gemini 4 Adapter（dsh-vertex-argon）实现架构与模块边界（v2.7.0）

本目录描述当前本地工程；实现合同见 [DECISIONS.md](<DECISIONS.md>)，本轮验证与历史实测分开记录于 [STATUS.md](<STATUS.md>)。文档更新不表示插件已安装、已发布或新增了云端验证。

## 1. 插件与宿主边界

- 展示品牌名 **Gemini 4 Adapter**（诊断面板显示为 **Gemini 4 诊断** / **Gemini 4 diagnostics**）；底层 npm 包名保持 `dsh-vertex-argon`，Host 注册名 `local-vertex-argon`，Provider ID `google-vertex-argon`。
- 当前工程版本 `2.7.0`，支持 DSH `>=0.2.0-rc.2`；Node.js `^22.19.0 || >=24.0.0`。元数据以 [package.json](<../../package.json>) 为准。
- 仅使用宿主公开的 `llm`、`storageDomain`、`typert`、`settings`、`tools` 与 Web Client Slots，不修改宿主源码、已安装归档或 profile。
- `installGemini4PiAiPatch` 同时守护原生 `google` / `google-vertex` 的 `PiAiAdapter.prototype.prepareCall` / `stream`、`piProvider.stream` / `streamSimple` 与已声明 Gemini 4 模型的 `thinkingLevelMap`；不引入隐式辅助模型请求。

## 2. 双官方通道、八个模型入口、两种协议路由

| 活跃模型 | 连接目标 | `route` | 配置来源 |
|---|---|---|---|
| `gemini-4-carbon` / `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-helium` | Vertex AI | `google-vertex` | `vertexProtocol` / `vertexServiceTier` |
| `gemini-4-carbon-google` / `gemini-4-hydrogen-google` / `gemini-4-neon-google` / `gemini-helium-google` | Gemini API | `google-generative-ai` | `googleProtocol` / `googleServiceTier` |

`ACTIVE_MODELS` 同时用于原生配置探测与目录生成；Helium 仅按 `gemini-helium` 探测，不兼容带代际数字的拼法。八个模型入口由两条官方通道派生：Carbon、Hydrogen、Neon 与 Helium 共用通道配置，上游基础模型 ID 由 `officialUpstreamModel` 决定（`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-neon` 或 `gemini-helium`，空默认回退 `gemini-4-carbon`）。已废弃的 `gemini-4-argon` / `gemini-4-argon-google` 不再出现在活跃目录、选择器或自动探测中；历史调用经 `officialUpstreamModel` 自动兼容路由至 `gemini-4-carbon` 并保持安全跨模型历史降级。诊断 `route` 只取 `google-vertex` 与 `google-generative-ai`，Inspector 直接按 `route` 显示官方通道名；云端 ID 查询也只覆盖这两个官方通道。

```mermaid
flowchart TD
    U[DSH 模型选择] --> V[Vertex AI 通道：Carbon / Hydrogen / Neon / Helium]
    U --> G[Gemini API 通道：Carbon / Hydrogen / Neon / Helium]
    V --> P[显式协议与服务层级校验]
    G --> P
    P --> GC[GenerateContent 长解码与四项恢复机制]
    P --> IA[Interactions 状态机与后台恢复]
    GC --> D[请求诊断与基本 Token 计数]
    IA --> D
    D --> R[可选上游 JSON 捕获]
    D --> UI[Inspector Debug / Operations]
    R --> UI
    D --> T[argon_inspect 只读工具]
```

## 3. 生产模块职责

### 入口与配置

- [index.js](<../../index.js>)：15 项 `volatile` 配置（含 `interactionsToolRetrieval` 与默认关闭的 `allowGeminiFilesApi`）、存储域、Typert 服务、请求关联事件、文件切片注册表生命周期与延迟加载工具注册（`argon_slice_file` 仅在 `allowGeminiFilesApi: true` 时热注册）。配置完整表见 [主文档](<../../README.md#完整配置15-项>)。
- [client.js](<../../client.js>)：设置页面（含 Interactions 工具按需检索三档控制、Gemini Files API 文件切片上传显式授权开关与 15 项默认重置）、右侧栏/会话主视图/回复快捷入口，以及 **Debug / Operations** 两个工作区（Debug 展示层基于已有 Token 字段计算首跳、多跳累计与逐跳缓存命中率，12 列 hop 轨迹）；不挂载范围聚合仪表盘。
- [runtime.js](<../../runtime.js>)：从现有宿主解析 `@deepseek-ai/*`、`@earendil-works/pi-ai`、`@google/genai`、`zod` 等依赖。

### 路由、连接与服务层级

- [adapter.js](<../../adapter.js>)：按声明注册最多八个模型入口（Carbon / Hydrogen / Neon / Helium × 双通道；空路由兜底切至 Carbon，历史 Argon 调用自动路由至 `gemini-4-carbon`）、配置快照与缓存失效（纳入 `interactionsToolRetrieval`、`googleProtocol` 与 Gemini 侧 Interactions `apiVersion`）、凭据解析、`supportsInteractionsMidConvoUpdate` / `supportsInteractionsToolRetrieval` 能力门控（在 Gemini API + Interactions `v1beta` 的四款活跃模型下同时声明 `systemPromptUpdate: 'in-history'` 与 `toolUpdate: 'in-history'`，`off` 档仍保留该声明）、全系 GenerateContent 无条件剥离显式 `cachedContent` / `cached_content`、出站 GenerateContent 工具声明规范 JSON Schema 键序排序，以及原生适配器补丁。Gemini API Key 与 Vertex Key 各自独立解析，互不回退。
- [google-connection.js](<../../google-connection.js>)：创建 `GoogleGenAI` 与 Interactions 传输；显式 Key 覆盖、环境键与自定义 `baseURL` 支持官方通道隔离。
- [service-level.js](<../../service-level.js>)：既有服务层级/PayGo 能力矩阵与真实回执提取；两条官方通道各自使用自己的矩阵，不互相沿用。

### GenerateContent 与签名

- [generate-content.js](<../../generate-content.js>)：`continuationToken` 多跳引擎；HTTP 200 内联错误与服务端延时、分阶段超时、零已交付分片的初始重试、仅思考 STOP 一次自愈。每跳独立取消与清理；首检查点前实时输出，检查点后仅提交确认段，恢复时丢弃未提交尾段。
- [google-signatures.js](<../../google-signatures.js>)：仅含 `thoughtSignature` / `thought_signature` 的空 `Part` 保真回放。

### Interactions 与后台恢复

- [interactions.js](<../../interactions.js>)：流式状态机、逐跳分阶段滑动看门狗（`180s/180s/180s/120s`）、后台轮询、`last_event_id` 断点续读，以及 `tool_search_call` / `tool_search_result` / `processing_call` / `processing_result` 与多模态内容块原样带签名回放。
- [interaction-adapter.js](<../../interaction-adapter.js>)：适配请求、无状态（`store: false && !background`）`create` 建连阶段重试（`retry-initial`，收到 HTTP `200 text/event-stream` 后不再重发）、`validated` → `auto` 400 单次退避（`retry-original`）、受控原始错误响应捕获、诊断与基本 Token 用量（支持 `usage.initial_input_tokens` 权威/兜底首跳上下文水位）。
- [interactions-input.js](<../../interactions-input.js>) / [interaction-image.js](<../../interaction-image.js>)：历史消息（含旧 Argon 会话安全跨模型降级）、DSH 本地 `function` 工具（含宿主桥接 `mcp__*` 函数）与服务端 Tool Retrieval（`off` / `explicit` / `auto`，发包前拒绝原生远端 `mcp_server` 与客户端 `execution: "client"` `tool_search`，对非支持模型/通道及显式 `/v1/interactions` 网关剥离 `deferLoading`）、出站 `tools` 与 `system_input.added_tools` 确定性规范 JSON Schema 键序排序、Interactions `v1beta` 原生 mid-conversation 热更新（双层基线切分、`system_input` 定位与合并、`added_tools` / `removed_tools` 增量状态机、请求尾部 `<system-reminder>` 防 `400` 兜底，以及 `degradeToolSearchInputSteps` / `downgradeToolChoiceToAuto` / `generateContentHistory` 的降级透传）、图片等请求转换；删除诊断模态账本不等于删除多模态输入支持。
- [interaction-transport.js](<../../interaction-transport.js>)：`create` / `get` / `cancel` 传输、SSE 解析、非 2xx 有界 JSON 白名单安全错误提取（不回显原始 `error.message`）与 `RetryInfo` 延时解析。
- [interaction-state.js](<../../interaction-state.js>) / [interaction-lifecycle.js](<../../interaction-lifecycle.js>)：`creating` 预写锁、恢复状态、轮询生命周期。
- [interaction-query.js](<../../interaction-query.js>)：已知 Cloud Interaction ID 的只读单次 `GET`，仅 Google/Vertex。

### 结构化输出与文件切片

- [structured-output.js](<../../structured-output.js>) / [bounded-json.js](<../../bounded-json.js>)：严格 JSON Schema 校验、字节/深度/节点边界与双协议格式转换，不新增独立付费命令。
- [files-transport.js](<../../files-transport.js>) / [file-slicing.js](<../../file-slicing.js>) / [file-slicing-tool.js](<../../file-slicing-tool.js>)：面向 Gemini API 官方四款活跃模型（`*-google`，含旧 Argon 兼容路由）的显式授权文件切片闭环——原始 REST 8 MiB 分块续传与 `PROCESSING → ACTIVE` 轮询（同源及资源名校验、拒绝 Vertex 保留环境变量名、无原始错误回显）、PDF/Office/表格/音视频参数校验与双协议序列化、纯内存有界会话/去重注册表（48h 钳制、单会话最多 6 活跃切片卸载、`sliceId` 1:1 绑定、引用计数共享取消与 `revokeConsent()` 即时中止），以及按需热注册的延迟工具 `argon_slice_file`。

### 诊断与 Inspector

- [diagnostics.js](<../../diagnostics.js>)：请求生命周期、11 项请求级 `tokenUsage`、每跳五项 Token 计数、故障阶段与恢复轨迹。
- [diagnostic-store.js](<../../diagnostic-store.js>)：严格新写入、窄范围旧字段读取兼容、环形缓冲与持久化；不改写历史磁盘记录。
- [response-store.js](<../../response-store.js>)：用户显式同意后的上游 JSON 响应捕获与字符分页，不是恢复检查点。
- [request-association.js](<../../request-association.js>)：跨请求克隆传递标记，精确绑定 `messageId` / `settlementSeq`，不能确认时放弃关联。
- [inspector-service.js](<../../inspector-service.js>) / [inspector-tool.js](<../../inspector-tool.js>)：请求列表、详情、响应与只读云端查询；工具动作保留 `list`、`detail`、`response`、`query`、`query-response`。

公开定价、模态诊断账本、范围概览聚合模块已退役，不再列入生产模块或对外功能。基本 Token 计数、逐跳错误、响应证据与完整 JSON 保留。

## 4. 持久化存储域

| 存储域 | 内容与边界 |
|---|---|
| `vertex_argon_diagnostics` | 最近 200 条且 30 天内（TTL）请求诊断；输入水位与跨跳累计用量分开；启动、写入与读取时自动清理超期记录；读取历史时移除退役字段，但不回写旧文件 |
| `vertex_argon_responses` | `retainRawResponses: true` 才捕获新响应；最多 20 条、总计 64 MiB、单条 16 MiB、30 天 TTL 自动过期清理；关闭不清空未过期旧记录 |
| `vertex_argon_interactions` | 后台创建锁与已知任务的恢复游标；未知创建不自动重发 |

## 5. 离线测试与依赖边界

`npm test` 先加载 [offline-guard.mjs](<../../test/offline-guard.mjs>)，再加载 [host-loader.mjs](<../../test/host-loader.mjs>)。只允许测试进程自行创建的临时 IPv4 回环服务，禁止真实外网。Windows 受限沙盒禁止子进程时可改用 `--test-isolation=none` 同进程聚合执行：每个测试文件自行安装并恢复 `globalThis.fetch` 替身与 SDK 原型补丁，两种执行方式结果一致。测试数量与最终通过结果由负责人依据当轮日志补充到 [STATUS.md](<STATUS.md>)。

加载器保留 Node 正常解析，再按显式 `DSH_TEST_HOST_ROOT`、相邻源码树、desktop profile、已有解包依赖回退；最后可只读复用本机 ASAR，将需要的包缓存到仓库临时目录。路径/链接/文件偏移/完整性须校验，完整包原子发布给并发进程；不下载依赖，不修改宿主或 profile。

[host-internals.mjs](<../../test/host-internals.mjs>) 提供真实控制器/工厂和 ESM 产物选择，发行版缺源码时仅附加测试所需内部符号导出。SSR 与被测工厂共用匹配版本的真实 React；缺依赖应明确报告，不偷偷安装或换用模拟实现。
