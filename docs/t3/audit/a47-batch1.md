# A47 命令输出订阅 · Batch 1（服务端订阅协议）

2026-12-23 主线补验。模块从 server/lib.rs 注册。截断后使用 replace 防止客户端积累过期行。NSH 按环境、线程、条目共享订阅，断线从最后消费序号续订，终态不重订。前端专项 2 项与服务端 7 项通过。隔离 Chromium --approval 验证模拟 Pi 命令展开后收到输出，收起后精确退订，见 command-output.png。仍依赖已投影的工具快照，未实现 ANSI 终端屏幕和独立非持久化尾部通道。下文保留分支基线。

- 日期：2026-12-23
- 基线：`fe99481`
- 上游参考：`/tmp/t3code@739704f1`
  - `apps/server/src/orchestration-v2/CommandOutputHub.ts`
  - `apps/server/src/orchestration-v2/CommandOutputHub.test.ts`
  - `packages/contracts/src/orchestrationV2.ts`（`subscribeCommandOutput`、`OrchestrationV2CommandOutputFrame`、`OrchestrationV2CommandOutputError`）
  - `apps/server/src/ws.ts`（`subscribeCommandOutput` 路由）
  - `packages/shared/src/commandOutput.ts`
  - `packages/shared/src/terminalOutput.ts`（`TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024`）
- 审计索引：[delivery-matrix.md](delivery-matrix.md) 阶段 2、[review-runtime.md#L32](review-runtime.md#L32)

## 改动范围

严格限制在协调者授权文件内，未修改 `cgear-core`、`cgear-server/src/lib.rs`、`src/runtime/` 或 `src/ui/`，未触及 schema 与跨组接口，未使用或分配 PTY。

1. `crates/cgear-contracts/src/rpc.rs`
   - 新增 `CommandOutputKind`（`"replace" | "append"`）。
   - `WsClientFrame` 新增 `SubscribeCommandOutput { threadId, itemId, afterSeq? }`、`UnsubscribeCommandOutput { threadId, itemId }`。
   - `WsServerFrame` 新增 `CommandOutput { threadId, itemId, seq, kind, text, truncated, running }`。
2. `src/contracts.ts`
   - 同步镜像 `CommandOutputKind`、`WsClientFrame` 与 `WsServerFrame` 对应变体。
3. `crates/cgear-server/src/command_output.rs`（由 `http_ws.rs` 通过 `#[path = "command_output.rs"] mod command_output;` 引入）
   - 目标校验：先通过 `ProjectionStore::get_thread_shell` 与 `ProjectionStore::get_turn_item_for_thread` 校验线程存在、条目属于该线程（防跨线程泄漏）且类型为 `TurnItem::ToolCall`；分别返回 `thread_not_found`、`command_not_found`、`invalid_command_item`。
   - 无竞态订阅：读取 `(head_seq, initial_text, initial_running)` 后，以 `after_seq = Some(head_seq)` 订阅现有 `orchestrator.subscribe_thread`，衔接重放与实时 `ItemUpserted` / `Snapshot`（快照缺条目时回退 `get_turn_item_for_thread`）。
   - 文本提取：覆盖 Codex 字符串、`{ content: [{ text }] }`、`{ stdout, stderr }`、ACP content 数组与 JSON 回退。
   - 有界尾部与增量编码（`CommandOutputEncoder`）：
     - 尾部上限 `64 * 1024` 字节（UTF-8 安全边界，截断时优先对齐换行）。
     - 运行态按 `100ms` 节流合并；单次增量 `<= 16 * 1024` 字节且非首次进入截断态时发送 `append`，否则发送 `replace`。
     - 每订阅者仅保留有界尾部状态（O(64 KiB)），不缓存完整大输出。
     - 终态（`Completed`/`Failed`/`Declined`/`Cancelled`）跳过节流立即发送权威 `replace`（`running: false`）并结束订阅任务。
   - 续传语义（`afterSeq`）：
     - 终态条目：无论 `afterSeq` 为何，立即发送一次 `replace`（`running: false`）并释放订阅。
     - 运行中且 `afterSeq == head_seq`（`head_seq > 0`）：以当前投影为基线，避免重复下发，后续仅推送新 `seq` 增量。
     - 运行中且 `afterSeq` 缺失、落后或超前：立即发送当前权威有界 `replace` 完成对齐。
   - 流中断处理：底层 `ThreadSubscription` 提前关闭时复查投影；已终态则补发终态 `replace`，线程消失报 `thread_not_found`，否则报 `command_stream_lost`（`retryable: true`）。
4. `crates/cgear-server/src/http_ws.rs`
   - 公开 `queue_frame`/`queue_error` 为 `pub(crate)`。
   - 在 `ws_loop` 中维护 `command_output_tasks: HashMap<(ThreadId, TurnItemId), JoinHandle<()>>`：
     - `SubscribeCommandOutput` 要求 `AuthScope::OrchestrationRead`（只读会话可订，与 `TerminalAttach` 的 `OrchestrationOperate` 区分），复用既有连接撤销/过期检查。
     - 校验通过后才替换同键旧订阅并清理已完成句柄，防止长连接句柄泄漏。
     - `UnsubscribeCommandOutput` 幂等取消对应任务；连接断开时统一 `abort`。
5. `crates/cgear-server/tests/a47_command_output_integration.rs`
   - 全程隔离临时目录与假 Codex CLI，零接触线上服务/DB。
   - 覆盖：真实假 Codex `item/commandExecution/outputDelta` 流式推送、线格式 JSON 字段核对、无 PTY 分配断言（`pty_manager.list_sessions` 为空）、多客户端一致（含只读会话）、取消订阅互不影响与幂等取消、精确游标/落后游标/超前游标/终态后重连、越权 `forbidden`、缺失线程 `thread_not_found`、跨线程条目 `command_not_found`、非工具条目 `invalid_command_item`、会话撤销 `session_revoked`、>64 KiB UTF-8 截断与 100ms 合并节流、终态立即冲刷。

## 验证命令与结果

- `cargo test --offline -p cgear-contracts -- --test-threads=1`：退出码 0（编译通过，0 tests）。
- `cargo test --offline -p cgear-server --lib command_output -- --test-threads=1`：退出码 0，`4 passed; 0 failed`（0 警告）。
  - `bounded_tail_is_utf8_safe_and_prefers_newlines`
  - `encoder_emits_replace_append_truncate_and_terminal`
  - `encoder_seed_baseline_avoids_duplicate_on_reconnect`
  - `extract_handles_provider_output_shapes`
- `cargo test --offline -p cgear-server --test a47_command_output_integration -- --test-threads=1`：退出码 0，`3 passed; 0 failed`。
  - `bounded_tail_truncation_coalescing_and_future_cursor_resync`
  - `live_codex_tool_output_multi_client_reconnect_and_unsubscribe`
  - `validation_permissions_cross_thread_isolation_and_revocation`
- `node scripts/check-repo.mjs`：退出码 0（5 structural checks, 0 violations）。
- `nsh check && nsh test`：退出码 0，`No type errors in src`，`203 passed, 0 failed`。

## 缺失适配器增量与未覆盖项

1. **适配器原始增量直通缺口（需协调者决定 `cgear-core` 与适配器接口变更）**
   - `crates/cgear-provider-codex/src/adapter.rs`：`item/commandExecution/outputDelta` 目前在适配器内累积完整 `open.output.push_str(delta)`，每次都以 `ProviderEvent::ToolCallUpdated { output: Some(Value::String(open.output.clone())) }` 写入 SQLite `events` 与 `turn_items`，大输出下会产生 O(N²) 持久化放大。尚未接入上游 `CommandOutputHub` 那样的非持久化实时增量通道。
   - `crates/cgear-provider-pi/src/adapter.rs`：`tool_execution_update` 仅输出快照式 `partialResult`，无独立原始增量流。
   - `crates/cgear-provider-antigravity/src/adapter.rs`：`tool_call_update` 仅输出快照式 `rawOutput` / `content`，无独立原始增量流。
   - 若后续引入非持久化 `CommandOutputHub`，需同步在 `cgear-core` 补齐 `withLiveOutput` 回填、`MAX_LIVE_COMMANDS`/`MAX_FINISHED_COMMANDS` 淘汰与溢出 `500ms` replace 退避。
2. **终端控制序列折叠未移植**
   - 本批按字节与 UTF-8 换行边界裁剪 `64 KiB` 尾部，未移植上游 `packages/shared/src/terminalOutput.ts` 的 ANSI/CSI 光标定位与 SGR 跨行样式重置（`appendTerminalOutputScreen` / `terminalOutputResumeText`）。
3. **客户端与能力位未接线**
   - `src/runtime/rpcClient.ts`、`src/ui/` 命令输出订阅面板及环境能力标志 `commandOutputStreaming` 均不在本批授权范围内，待后续批次接入与端到端 Web 验证。
