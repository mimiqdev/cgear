# A25 工具目录、延迟发现与调用一致性（第 1 批）

**2026-12-23 主线校正**　未注册实例和已禁用实例均只允许查询能力。移除原先对空注册表的例外，forge 和 peer_handoff 测试显式注册隔离 Pi 适配器。新增未注册实例列举与调用断言。`cargo test --offline -p cgear-server --no-fail-fast -- --test-threads=1` 共 49 项通过。下文是独立分支的历史记录。

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）、本地基线 `ca2c5d5` 与 [review-runtime.md](review-runtime.md#L25)。本批仅修改 `crates/cgear-server/src/mcp.rs` 并新增隔离集成测试 `crates/cgear-server/tests/a25_tool_catalog_integration.rs`；不改共享契约、`schema.sql`、路线图、`cgear-core`、`cgear-workspace` 或既有测试。

## 上游与本地引用

- `T/apps/server/src/mcp/McpToolExposure.ts`：`MAX_RESULTS`（10）、`MAX_PROXY_SCHEMA_BYTES`（8_000）、`DIRECT_TOOLS` / `PROXY_DIRECT_TOOLS`、基于 `isEnabled` 的搜索过滤与响应字节预算裁剪。
- `T/apps/server/src/mcp/toolkits/toolSearch/tools.ts`：`query` 最大长度 500。
- `T/apps/server/src/mcp/McpInvocationContext.ts`：`hiddenFromSubagents`、`hiddenWithoutForge`、按每次请求读取运行状态。
- `T/apps/server/src/mcp/toolkits/pullRequests/tools.ts:508,522`：`watch_pull_request` 等监视工具标注 `hiddenFromSubagents`。
- `T/apps/server/src/mcp/McpHttpServer.ts`：`tools/list`、`tool_call`、`lookupForge` 及运行期可见性过滤。
- 本地基线：`C/crates/cgear-server/src/mcp.rs`（`McpSessionRegistry::resolve`、`OrchestratorMcpService`、`handle_mcp`、`tool_search`、`resolve_tool_call`、`schedule_task`、`pull_request_create`、`ci_logs`、`ci_rerun`、`watch_pull_request`）。

## 核查发现与本批改动

1. **单一工具元数据表与目录/调用一致性（`crates/cgear-server/src/mcp.rs`）**
   - 新增 `TOOL_SPECS`（唯一权威定义，含 `exposure`、`requires_mcp_instance`、`is_meta`、`hidden_from_subagents`、`search_aliases`），并由单测校验与 `EAGER_TOOL_NAMES`、`DEFERRED_TOOL_NAMES`、`TOOL_NAMES`、`all_tool_definitions()` 严格一一对应且无重复。
   - 新增 `ResolvedToolAccess` / `InstanceToolStatus`（`ready` / `disabled` / `mcp_unsupported` / `unregistered`），每次请求实时读取 DB 线程/运行记录与 `ProviderRegistry::get(&instance_id)` 内存状态（不缓存陈旧能力，不触发子进程探测）。
   - `tools/list`（新增 `OrchestratorMcpService::list_tools`）、`tool_search`、`tool_call` 与直接 `tools/call` 共用同一 `ensure_tool_available` 判定：
     - 当运行所属实例被禁用（`enabled == false`）或未声明 `capabilities.tools.supports_mcp_tools` 时，仅 `orchestrator_capabilities` 保留可见与可读，其余 18 个工具同步从 `tools/list` / `tool_search` 隐藏，并通过 `tool_call` 与直接 `tools/call` 一致返回 `isError: true`、`error.code == "tool_unavailable"`。
     - 当调用线程为委派子代理（`lineage.relationship_to_parent == Some(ThreadRelationship::Subagent)`）时，对齐上游 `hiddenFromSubagents` 隐藏并阻止 `watch_pull_request`，保留现有 C-Gear 委派工具（`delegate_task`、`task_status`、`task_cancel` 等）。
     - 未知工具名仍返回 JSON-RPC `-32602`（`tools/call`）或 `unknown_tool`（`tool_call`）。
   - `orchestrator_capabilities` 新增只读字段 `toolCatalog`（`instanceId`、`instanceStatus`、`isSubagent`、`eagerTools`、`deferredTools`、`unavailableTools`、`toolOverridesSupported: false`、`maxSearchResults: 10`、`maxProxySchemaBytes: 8000`），不破坏既有字段。

2. **延迟发现校验、别名与字节预算**
   - 导出 `MAX_TOOL_SEARCH_QUERY_CHARS = 500`、`MAX_TOOL_SEARCH_RESULTS = 10`、`MAX_PROXY_SCHEMA_BYTES = 8_000`；`tool_search` JSON schema 标注 `maxLength: 500` 并在服务端拒绝超长查询。
   - 将 `remind`/`reminder`/`reminders` 与 `pr`/`github`/`forgejo`/`forge` 别名收敛到 `TOOL_SPECS::search_aliases`（`+2` 分，精确名匹配仍为 `+100`，子串 `+3`，描述 `+1`）。
   - 对非空查询启用 `apply_tool_search_budget`：最多返回 10 条，超出 8_000 UTF-8 字节时对尾部条目降级为紧凑 `{name, description}`；若单条仍超预算则截断描述至 200 字符并附带 `(Truncated: exceeds response budget.)`。
   - 对空/省略查询继续返回当前可用的全部延迟工具及完整 schema，以保持现有 `server_integration.rs` 与 Pi 扩展契约兼容。

3. **会话刷新一致性（`McpSessionRegistry::resolve`）**
   - 在不并发持有两把锁的前提下，每次 `resolve` 向 SQLite 复核线程存在、未归档、`thread.active_run_id == Some(parent_run_id)`、`run.thread_id == parent_thread_id` 且 `run.status.is_active()`。
   - 若线程或运行的 `runtime_mode` 在 `prepare_run` 之后被收窄，立即按 `narrow_runtime_mode` 收窄返回的 `effective_runtime_mode`。
   - 若 DB 状态已失效且期间未被新运行覆盖，将原会话条目标记 `active = false` 并返回 `None`，避免过期令牌复活，也不误伤同一线程的新运行。

4. **跨项目 / 跨线程隔离修复**
   - 拆分 `ensure_thread_in_project` 与 `ensure_thread_accessible`（同项目 + 运行权限不高于当前会话上限）。
   - `ci_logs`、`watch_pull_request(list)` 增加同项目校验；`pull_request_create`、`ci_rerun`、`watch_pull_request(start|cancel)` 增加同项目与权限上限校验。
   - `watch_pull_request(cancel)` 在取消前校验 `watchId` 归属目标线程（禁止跨线程/跨项目劫持取消）。
   - `schedule_task` 禁止指定其他项目（`projectId`）或跨项目/更高权限线程（`threadId`）。

## 验证命令与结果

全部使用隔离临时目录、临时 SQLite DB、随机回环端口与假 `ProviderAdapter` / 假 CLI；未接触线上服务或数据库，未重启服务。

- `cargo test --offline -p cgear-server --lib mcp::tests -- --test-threads=1`：通过（3/3，0 warnings）。
  - `tool_specs_match_constants_and_definitions`
  - `tool_search_budget_caps_count_and_bytes`
  - `deferred_catalog_schema_bytes_report`
- `cargo test --offline -p cgear-server --test a25_tool_catalog_integration -- --test-threads=1`：通过（5/5，0 warnings）。
  - `instance_capability_gating_and_refresh_consistency`
  - `subagent_scope_hides_and_blocks_watch_tool_while_preserving_delegation`
  - `resolve_enforces_live_db_state_and_runtime_mode_narrowing`
  - `cross_project_and_thread_isolation_for_schedule_and_forge_tools`
  - `tool_search_query_validation_aliases_and_byte_budget`
- 既有回归测试（均为 `--offline --test-threads=1`）：
  - `cargo test --offline -p cgear-server --test server_integration -- --test-threads=1`：通过（1/1，0 warnings）
  - `cargo test --offline -p cgear-server --test forge_integration -- --test-threads=1`：通过（1/1，0 warnings）
  - `cargo test --offline -p cgear-server --test p5_settings_integration -- --test-threads=1`：通过（1/1，0 warnings）
  - `cargo test --offline -p cgear-server --test a22_handoff_integration -- --test-threads=1`：通过（4/4，0 warnings）
  - `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1`：通过（2/2，0 warnings）
- `node scripts/check-repo.mjs`：通过（5 structural checks, 0 violations）。

未执行项：未修改 NSH 前端，未运行 `nsh check`、`nsh test` 或 Web 打包；未运行全量工作区测试。

## 未覆盖项与剩余依赖（需协调者处理）

1. **缺失持久化工具覆盖契约（`thread.tool-overrides.set`）**：当前 `cgear-contracts`、`schema.sql` 与 `ProjectionStore` 均无按线程/项目的 MCP 工具可见性覆盖或禁用列表持久化结构，因此 `orchestrator_capabilities.toolCatalog.toolOverridesSupported` 显式报告为 `false`。补齐需协调者先定义共享契约与 schema。
2. **无法无探测区分“空注册表”与“实例已被删除”**：`cgear-core::ProviderRegistry` 目前未提供廉价只读的 `is_empty()` / `instance_ids()` 方法；为避免在 `registry.get(&id)` 返回 `None` 时触发 `list_descriptors()` 子进程探测，并兼容 `forge_integration` / `peer_handoff_integration` 等空注册表测试，当前将 `None` 视作 `unregistered`（放行并显式上报）。若需在非空注册表中拒绝已删除实例，请协调者在 `cgear-core/src/effect_worker.rs` 增加无副作用查询方法。
3. **按工作区 forge 探测隐藏 PR/CI 工具（上游 `hiddenWithoutForge`）**：现有 `server_integration.rs:793-825` 在非 Git 临时目录上断言 `tool_search({})` 返回全部 14 个延迟工具（含 `pull_request_create`、`ci_logs`、`ci_rerun`、`watch_pull_request`），因此本批未按 `detect_forge_remote` 隐藏 forge 工具。若要对齐上游行为，需协调者同步决策缓存超时策略与 `server_integration.rs` 断言。
4. **无状态 HTTP 不推送 `notifications/tools/list_changed`**：`/mcp` 仍为无状态 `POST` JSON-RPC，`initialize` 维持 `capabilities.tools.listChanged = false`；客户端在实例刷新后重新请求 `tools/list` / `tool_search` / `orchestrator_capabilities` 即可立即看到一致结果。
5. **缺失的工具组与元数据工具**：工作树状态/交接、线程元数据更新、项目/环境/附件/预览/Issue/设备/工作流等工具组及 `resolveAgentTools`（外部 MCP 服务器与技能覆盖）仍待后续批次与对应跨组接口。
6. **未验证 `tool_search` 空查询字节预算**：为兼容现有 `server_integration.rs` 要求空查询返回全部 14 个完整 schema，字节预算目前仅作用于非空查询；后续若将空查询也纳入 8_000 字节上限，需同步调整测试与 Pi 扩展提示。

2026-12-24 [B41](b41-import.md) 新增 cgear_thread_import。完整目录现为 5 个直接工具和 15 个延迟工具，子代理隐藏导入和 PR 监控，保留 13 个延迟工具。
