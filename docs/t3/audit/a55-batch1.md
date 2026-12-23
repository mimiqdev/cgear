# A55 Codex MCP 交互（第 1 批）

**2026-12-23 主线联调**　参照 739704f1 的 ComposerPendingApprovalActions.tsx 和 CodexMcpElicitation.ts，NSH 利用现有 input 中已筛选的 options、fields 判断可用授权范围、可选题和多选数量，持久选项仍需 full-access。表单可显式取消或拒绝。独立模拟 Codex CLI 与 NSH 测试验证了各自的输入输出，未进行真实 Codex 联调。--approval 6 步为模拟 Pi 双客户端回归。下文保留分支原始记录。

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）、本地基线 `2561c88` 与 [review-runtime.md](review-runtime.md#L40)。本批仅修改 `crates/cgear-provider-codex/` 内适配器和独立测试，并新增本记录；未修改共享契约、数据库 schema、`cgear-core`、`cgear-server` 或前端 UI。

## 上游对照与现有核实

- `T/apps/server/src/provider/CodexMcpElicitation.ts`：
  - `describeMcpElicitation`（`app_name`/`appName`/`app`/`target`/`tool_params`/`Allow ChatGPT to use (.+?)\?`/`connector_name`/`connectorName`/`serverName`，以及持久化选项标签与 `toMcpElicitationResponse` 可接纳性检查）。
  - `toMcpElicitationResponse`（`decline`/`cancel` 原样返回；`mode == "url"` 返回 `{ action: "cancel" }` 避免 Codex 浏览器插件将 `decline` 持久化为整站拒绝；`acceptForSession` / `acceptAlways` 携带 `_meta.persist`；必填项缺失则返回 `{ action: "cancel" }`）。
  - `persistableCodexMcpTool`（校验 `codex_approval_kind == "mcp_tool_call"`、`tool_name` 正则 `^[a-zA-Z0-9_-]{1,128}$`、`persist` 含 `"always"`、空表单与空 `required`）。
  - `mcpElicitationOffersSessionApproval` 与 `isApprovingSessionChoice`（驼峰分词、撇号剥离、否定词 fail-closed，`unblock_for_session` 通过而 `deny_for_session`/`dont_allow_session`/`abort_for_session` 等拒绝）。
- `T/apps/server/src/provider/CodexMcpElicitation.test.ts`：Safari 审批、Chrome 缺 session、`email` 必填拒绝、URL 取消、会话授权否定词矩阵。
- `T/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`（`mcpServer/elicitation/request` 处理，`7397–7563`）与 `T/packages/effect-codex-app-server/src/_generated/schema.gen.ts`（`McpServerElicitationRequestParams` / `McpElicitationSchema`：`form`、`openai/form`、`openaiForm`、`url` 四种模式）。
- 本地现有约束（只读核查）：
  - `crates/cgear-provider-codex/src/adapter.rs`：`handle_server_request` 原先未处理 `mcpServer/elicitation/request`，直接返回 `-32601 unsupported method`；`settle_active_turn` 取消待答请求时对未知方法发送 `{ decision: "cancel" }` 而非 `{ action: "cancel" }`。
  - `src/ui/logic.ts:187`：`isQuestionRequest` 将 `kind === "mcp-elicitation"` 无条件判定为问答模式；若以 `RuntimeRequestKind::McpElicitation` 发送空 `questions` 的审批请求，`src/ui/ApprovalBar.tsx` 会渲染自由文本兜底输入框而不是 Approve/Decline/Cancel 按钮（且 `src/ui/logic.test.ts:190` 锁定了该断言）。
  - `crates/cgear-core/src/orchestrator.rs:2723`：仅 `RuntimeRequestKind::UserInput` 会将委派任务标记为 `has_pending_question = true`，其余类型一律标记 `has_pending_approval = true`。
  - `crates/cgear-core/src/orchestrator.rs:2676`：`RuntimeRequestOpened.input` 会原样持久化到 SQLite `runtime_requests` 并下发客户端，因此适配器不得将原始 `params` / `_meta` / `requestedSchema` / `default` 写入 `input`。

## 本批改动

1. **`crates/cgear-provider-codex/src/elicitation.rs`（新增）**
   - 导出上游对等辅助函数：`describe_mcp_elicitation`、`to_mcp_elicitation_response`、`persistable_codex_mcp_tool`、`mcp_elicitation_offers_session_approval`。
   - 对 `acceptForSession` 与 `acceptAlways` 均执行 fail-closed 肯定词/否定词校验（比上游更严格，避免误选否定型持久化选项）。
   - 新增 `prepare_mcp_elicitation` 与 `PendingMcpElicitation::build_response`，将可由现有审批或问答准确表达的请求映射为现有契约：
     - **审批模式**（`RuntimeRequestKind::Permission`，空 `questions`）：
       - 空表单（`requestedSchema` 缺失/null 或空 `properties` + 空 `required`）。
       - 全部选项均为已知一次性同意 / 肯定型持久化 / 非同意决策且至少含一个一次性同意选项的单选枚举（可附带布尔持久化字段或带默认值的非必填辅助字段）。
       - 支持回送 `Accept`、`AcceptForSession`、`AcceptAlways`（仅当请求实际提供且通过 `to_mcp_elicitation_response` 校验时允许）、`Decline`、`Cancel`。
       - 若请求未提供某个持久化范围（例如仅提供 `once`/`always` 但收到 `AcceptForSession`），拒绝该响应且保留待答请求供重试。
       - 拒绝纯 `answers` 载荷，避免绕过审批决策。
     - **问答模式**（`RuntimeRequestKind::UserInput`）：
       - 单选字符串枚举（`enum` + 可选 `enumNames`，或 `oneOf: [{ const, title }]`）-> `allow_custom_answer: Some(false)`、`multi_select: false`、`option.value` 保存原始枚举值。
       - 多选数组枚举（`items.enum` 或 `items.anyOf: [{ const, title }]`，拒绝 `uniqueItems: false`）-> `allow_custom_answer: Some(false)`、`multi_select: true`；回送时校验去重、选项合法性以及 `minItems`/`maxItems`（必填且未设 `minItems` 时拒绝空数组）。
       - 布尔字段 -> `Yes` (`"true"`) / `No` (`"false"`) 单选，兼容 UI 字符串 `"true"`/`"false"`、JSON 布尔值及单元素数组，回送时统一转换为 JSON boolean。
       - 纯字符串字段（无 `format`/`pattern`/`minLength`/`maxLength`）-> `allow_custom_answer: Some(true)`、`multi_select: false`。
       - 支持通过 `ApprovalDecision::Cancel` / `Decline` 显式取消/拒绝；拒绝裸 `Accept`（及持久化 `Accept`），禁止以默认值自动同意；校验未知字段、缺失必填项、非法选项值并保留待答请求供重试。
   - **明确拒绝不支持的请求**（回送 `{ "action": "cancel" }`，不发 `RuntimeRequestOpened`）：
     - `mode == "url"` 及非 `form` / `openai/form` / `openaiForm` 模式。
     - `threadId` 与当前会话 `native_thread_id` 不匹配，或非空 `turnId` 与当前活跃 `native_turn_id` 不匹配（允许 `turnId: null` / 省略，与上游一致）。
     - 顶层不支持关键字（`allOf`/`anyOf`/`oneOf`/`not`/`if`/`then`/`else`/`patternProperties`/`dependentRequired`/`dependentSchemas`/`$defs`/`definitions`、`additionalProperties != false`）、`required` 引用不存在属性。
     - 字段级不支持类型或约束：`number`/`integer`、带 `format` 的字符串（如 `email`/`uri`/`date`/`date-time`）、`pattern`/`minLength`/`maxLength`/`minimum`/`maximum`/`multipleOf`、嵌套 `object`、非字符串枚举 `array`、空枚举、重复选项、`enum` 与 `oneOf` 冲突、`enumNames` 长度不匹配、`default` 类型或枚举越界、`minItems > options.len()` 或 `minItems > maxItems`。
   - **敏感字段保护与日志脱敏**：
     - 检测到 `writeOnly: true`、`sensitive: true`、`x-sensitive: true`、`x-secret: true`、`format: "password"`，或字段 key/`title`/`description` 命中敏感凭据词（按驼峰与分隔符分词，覆盖 `password`/`passwd`/`pwd`/`passphrase`/`secret`/`token`/`auth`/`authorization`/`bearer`/`credential`/`cookie`/`api key`/`access key`/`private key`/`client secret`/`session id`/`session token`/`otp`/`totp`/`mfa`/`oauth`/`jwt`/`cert`/`pem`/`ssn`/`cvv`/`cvc`/`pin` 等）时，直接以 `{ "action": "cancel" }` 拒绝，日志中连字段名、消息、默认值、`_meta` 均不输出。
     - 即使是非敏感请求，`RuntimeRequestOpened.input` 仅写入脱敏结构元数据（`mode`/`serverName`/`appName`/选项或字段类型列表），不透传原始 `params`、`_meta`、`requestedSchema`、`default` 或 URL。
   - **禁止自动同意**：在 `RuntimeMode::FullAccess` 下也绝不自动同意 MCP elicitation，一律交由用户决定（或按不支持/敏感拒绝）。

2. **`crates/cgear-provider-codex/src/adapter.rs`**
   - `PendingServerRequest` 增加 `mcp_elicitation: Option<PendingMcpElicitation>`（仅存脱敏后内存结构，不存原始 `_meta`）。
   - `handle_server_request` 接入 `"mcpServer/elicitation/request"` -> `handle_mcp_elicitation_request`；无活跃轮次时立即回送 `{ "action": "cancel" }`；拒绝时仅记录 `server_name`、`mode`、`code` 和安全 `reason`。
   - `respond_to_request` 改为在持有锁时先校验并构造响应，校验失败**不移除**待答记录（允许修正后重试），校验通过后原子移除并仅发送一次 JSON-RPC 响应，阻止并发/重复答复再次发往 Codex。
   - `settle_active_turn` 对取消中的 `"mcpServer/elicitation/request"` 回送 `{ "action": "cancel" }`（不再误发 `{ "decision": "cancel" }`）。

3. **`crates/cgear-provider-codex/src/lib.rs`**
   - 声明并重导出 `elicitation` 模块公开类型与函数。

4. **`crates/cgear-provider-codex/tests/codex_mcp_elicitation_test.rs`（新增）**
   - 仅使用隔离临时目录、假 Python Codex CLI 与自定义 `tracing::Subscriber`（无额外 `Cargo.toml`/`Cargo.lock` 改动）。
   - 覆盖上游辅助函数对等断言、`FullAccess` 不自动同意、`turnId: null`、审批五种决策、禁止未提供的持久化范围、布尔持久化字段、单选/多选/布尔/字符串问答转换与回送、非法输入保留待答并可重试、问答 Cancel/Decline、按 `request_id`/`native_request_id` 重复答复拦截、13 类不支持/敏感/跨线程轮次拒绝与日志金丝雀脱敏校验（`current_thread` 下断言实际捕获 `sensitive_field` 与 `unsupported_mode` 日志且零敏感串泄露）、中断取消与无活跃轮次取消。

## 契约 / 编排 / UI 缺口报告（需协调者处理）

1. **`RuntimeRequestKind::McpElicitation` 语义冲突**：`src/ui/logic.ts:190`（及 `src/ui/logic.test.ts:190`）将 `mcp-elicitation` 无条件判为 `isQuestionRequest == true`，导致空 `questions` 的审批请求在 `ApprovalBar.tsx` 误渲染文本输入框。本批在适配器层改用 `Permission`（审批）与 `UserInput`（问答）保证现有 UI/编排可用；后续若需保留独立 `mcp-elicitation` 标签，需同步修改 `logic.ts`、`logic.test.ts` 与 `orchestrator.rs:2723`。
2. **审批选项无法精确下发**：`RuntimeRequest` / `TurnItem::RuntimeRequest` 无 `options`、`appName`、`pushHooks` 字段。`ApprovalBar.tsx` 在 `full-access` 会话下会固定显示 `acceptForSession` 与 `acceptAlways`，无法隐藏请求未提供的持久化选项（本批已在适配器侧拒绝未提供的持久化决策并保留待答）。
3. **问答 UI 缺少取消/拒绝与可选/基数约束**：
   - `ApprovalBar.tsx` 问答模式当前没有 `Cancel`/`Decline` 按钮（适配器已支持经 RPC 回送）。
   - `UserInputQuestion` 缺少 `required`、`minItems`、`maxItems`、`default` 与类型字段（`number`/`integer`/`email`/`uri`/`date`/`date-time`），`ApprovalBar.tsx` 要求每道题必填后才能提交。
4. **项目级持久化授权缺失**：C-Gear 暂无 `codexMcpToolApprovals` 设置存储、撤销 API 与失败提示（上游 `CodexAdapter.ts`）；本批未保存任何授权记录，`persistable_codex_mcp_tool` 仅作为纯函数就绪。
5. **敏感输入与 URL 交互缺失**：若后续需要支持 `url` OAuth 或敏感凭据输入，需在共享契约与 UI 引入独立安全通道（禁止明文落盘 SQLite 与事件流，参考阶段暂缓项 B35）。
6. **自有 MCP 批准关联与超时策略**：上游 `mcpSessions.findApprovalRequest` / `answerApprovalRequests` 关联机制及独立超时取消策略尚未在 `cgear-core` / `cgear-server` 建立。

## 验证命令与结果

- `cargo test --offline -p cgear-provider-codex --test codex_mcp_elicitation_test -- --test-threads=1`
  - 结果：通过（`5 passed; 0 failed; 0 ignored`）。
- `cargo test --offline -p cgear-provider-codex --test codex_adapter_test -- --test-threads=1`
  - 结果：通过（`9 passed; 0 failed; 1 ignored`，忽略项为需真实 `codex` CLI 的 `real_codex_probe_status_and_list_models`）。

## 未覆盖项与剩余依赖

- 未运行 `cgear-core` / `cgear-server` 端到端链路测试与 NSH Web UI 交互测试（本批仅限 `crates/cgear-provider-codex/`）。
- 未连接真实 `codex` CLI 与线上 MCP 服务；未接触线上服务、数据库或重启脚本。
- 涉及 `src/ui/ApprovalBar.tsx`、`src/ui/logic.ts`、`cgear-contracts`、`cgear-core` 设置持久化及 `docs/t3/audit/delivery-matrix.md` / `ROADMAP.md` 状态更新，待协调者统一处理。
