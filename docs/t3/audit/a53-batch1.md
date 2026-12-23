# A53 Pi 原生会话第 1 批：续接句柄一致性、显式错误与单次结算（`cgear-provider-pi`）

**2026-12-23 主线联调**　隔离 verify 中的模拟 Pi 为不同进程生成独立 sessionFile 并记录 --session。服务进程重启后仅显式 Goal 复用自己的原始路径，普通消息没有再次交付。另用本机 Pi 1.10.0 在临时 HOME 和会话目录以 --offline --mode rpc 禁用扩展、技能、模板、主题和上下文文件，向新会话及指定合成 JSONL 会话分别发送 get_state。新会话提供 sessionFile，续接路径及 sessionId 均符合预期。未向真实模型发消息。下文保留分支原始记录。

- 日期：2026-12-23
- 基线：`2561c88`（独立工作树分支 `mmq/e2b8cb11`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · A53 Pi 原生会话
- 审计来源：[review-runtime.md](review-runtime.md#L38)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/provider-pi/src/server/adapter.ts`
    - `openSession` / `stateSessionFile`（`L459-L494`）：相对 `sessionFile` 按 `cwd` 解析为绝对路径
    - `registerThread` / `get_state` / `sessionFile`（`L3899-L3986`）：`switch_session` 只接受持久化文件路径，不把展示用 `sessionId` 当作续接句柄；`get_state` 缺少 `sessionFile` 时直接报协议错误
    - `clearNativeQueue`（`L1966-L1979`）：Pi < 0.84.4 不支持 `clear_queue`，清空失败非致命，但 `abort` 必须执行且核对当前轮次归属
    - `interruptTurn`（`L4571-L4625`）：终止/中断与结算串行化，不波及非活跃或已切换轮次
    - `handleSessionEvent`（`L2495-L2506`、`L2882-L2906`）：仅对已打开的 `toolCallId` 路由完成事件；`agent_end`/`agent_settled` 与 `willRetry` 不提前或重复结算
    - `tool_execution_end` 状态映射（`L1525-L1531`）：`isError` 在中断/原生中止下映射为取消而非失败
  - `packages/provider-pi/src/server/capabilities.ts`：诚实能力声明（`exposesNativeTurnId: false`）
  - `packages/provider-pi/src/server/fakePi.testkit.ts`：`agent_end` 含 `willRetry`、`agent_settled` 终态与 `sessionFile` 响应形状
- 本批改动范围（未修改共享契约、`schema.sql`、其他 crate、前端或路线图；未引入未接线的回退/压缩/分叉 API）：
  - `crates/cgear-provider-pi/src/adapter.rs`
  - `crates/cgear-provider-pi/src/rpc.rs`（仅将 `summarize_pi_error` 调整为 `pub(crate)` 供 `adapter.rs` 复用）
  - `crates/cgear-provider-pi/tests/pi_adapter_test.rs`（补全既有假 Pi `get_state` 用例中缺失的 `sessionFile` 字段）
  - `crates/cgear-provider-pi/tests/a53_native_session_test.rs`（新增独立 fake Pi RPC 验收测试）
  - `docs/t3/audit/a53-batch1.md`（本记录）

## 改动摘要

### 1. 原生续接句柄与返回记录一致性
- 新增 `normalize_lexical_path`、`resolve_session_file`、`session_files_match`：
  - 将 `get_state.sessionFile` 与传入的 `native_thread_id` 按 `cwd` 做词法归一化与相对路径解析（不强制磁盘存在，兼容假 Pi 虚拟路径）。
  - 续接核对时先比较归一化路径；若不相等且双方在磁盘上存在，再比较 `canonicalize` 结果以兼容符号链接。
- `open_session` 杜绝错误回退：
  - 传入空白或含 NUL 的 `native_thread_id` 在启动子进程前即返回 `SessionOpenFailed`。
  - 删除原本 `get_state` 失败后 `.ok()` 吞错并回退到 `sessionId`、`input.native_thread_id` 或 `input.session_id` 的逻辑。
  - `get_state` 返回成功时必须包含非空 `sessionFile`，否则终止子进程并报错（明确区分仅返回展示用 `sessionId` 的情形）。
  - 续接场景下若 Pi 返回的 `sessionFile` 与请求句柄不一致（例如缺失文件被静默新建会话），终止子进程并返回包含请求与实际路径的 `SessionOpenFailed`。
  - 启动前与入表前均校验 `session_id` 未被占用，避免覆盖存活会话并泄漏子进程。

### 2. 会话缺失或不支持时明确报错
- `open_session` 在 `get_state` 返回 RPC 错误、超时、协议异常或子进程提前退出时终止子进程，返回带原因的 `SessionOpenFailed`，不留下半开会话。
- `interrupt_turn` 保持对旧版 Pi 不支持 `clear_queue` 的容错（`abort` 成功仍返回 `Ok(())`）；当 `clear_queue` 遇到传输关闭时跳过无意义等待；当 `abort` 返回不支持/失败/超时/断连时，仅对目标 `run_id` 执行一次本地中断结算（传输存活时同步向 Pi 发送取消待答 UI 请求），并返回 `Err(InterruptFailed(...))` 供上层（如 `effect_worker`）强关异常会话。
- `response(prompt)` 失败时复用 `rpc::summarize_pi_error`，保留结构化 JSON 错误对象详情而非退回泛化文案。
- `start_turn` 在调用 `apply_selection`（`set_model`/`set_thinking_level`）之前先检查会话未关闭、无活跃轮次及附件合法性，避免被拒请求污染当前会话模型/思考设置。

### 3. 结束、中断与迟到事件单次结算
- `settle_active_turn` 演进为 `settle_active_turn_for_run(expected_run_id, override_failure, send_cancel_to_pi, late_terminals)`：
  - 按 `expected_run_id` 校验归属，避免并发结算或迟到错误误杀下一轮。
  - 引入 `LateTerminalExpectation`（`ExpectNone` / `ExpectSettled` / `ExpectEndAndSettled`）及 `SessionState` 的 `pending_stale_end`、`pending_stale_settled`、`stale_prompt_ids`：
    - `agent_end` 若带 `willRetry: true` 且未被中断/中止，不提前结算。
    - 正常 `agent_end` 结算后标记 `pending_stale_settled = true`，防止紧随其后的迟到 `agent_settled` 在下一轮 `agent_start` 前误结算新轮次。
    - `abort` 失败本地结算后标记 `pending_stale_end`、`pending_stale_settled` 并将未响应的 `cgear-prompt-*` 移入 `stale_prompt_ids`，隔离上一轮迟到的 `response`/`agent_end`/`agent_settled`。
    - 新轮次出现 `agent_start` / `turn_start` / assistant `message_start` 时清除陈旧标记。
- `interrupt_turn` 在 `await clear_queue` 返回后复检 `active_turn.run_id == input.run_id`，若旧轮次已在途结算则不再向新轮次发送 `abort`。
- `tool_execution_end` 不再为未知或已关闭的 `toolCallId` 伪造 `TurnItemId` 发出重复/迟到完成事件；`isError: true` 且 `native_aborted` 时映射为 `ToolCallStatus::Cancelled`。
- `handle_rpc_record` 与 `handle_extension_ui_request` 在 `closed_emitted == true` 后直接丢弃缓冲迟到记录；`run_event_pump` 退出时仅在 `Arc::ptr_eq` 匹配当前句柄时才从 `sessions` 移除，避免旧泵误删同 `session_id` 的重开会话。

## 验证命令与结果

均在隔离临时目录与假 Pi RPC CLI 下执行；未接触线上服务或数据库，未重启服务，未改 `src/` 故未跑 NSH 检查。

- `cargo test --offline -p cgear-provider-pi --test pi_adapter_test -- --test-threads=1`
  - 结果：`ok. 11 passed; 0 failed`（0.23s），编译零警告。
- `cargo test --offline -p cgear-provider-pi --test a53_native_session_test -- --test-threads=1`
  - 结果：`ok. 6 passed; 0 failed`（0.75s），编译零警告。
  - 覆盖用例：
    - `open_session_resolves_relative_session_file_and_accepts_matching_symlink_resume`
    - `open_session_rejects_missing_session_file_errors_mismatch_and_duplicates`
    - `will_retry_defers_settlement_and_late_agent_settled_and_tools_cannot_corrupt_next_turn`
    - `interrupt_handles_unsupported_clear_queue_and_unsupported_abort_cleanly`
    - `interrupt_skips_abort_when_turn_finishes_during_clear_queue`
    - `start_turn_does_not_mutate_model_when_rejected_and_close_suppresses_old_pump`
- `node scripts/check-repo.mjs`
  - 结果：`✓ check-repo passed (5 structural checks, 0 violations)`

## 未覆盖项与剩余依赖（需协调者统一处理）

本批严格限制在 `crates/cgear-provider-pi/` 内，未引入未接线的跨 crate 接口。完整核销 A53 仍需以下协调工作：

1. **原生压缩 / 回退 / 分叉接线（共享契约 + `cgear-core`）**：
   - `crates/cgear-contracts/src/adapter.rs` 与 `provider.rs` 尚未声明 `compact_session`、`rollback_thread`、`fork_thread`、会话头校验结果及相应能力位（`can_rollback_conversation` / `can_fork_thread` / `supports_native_compaction`）。
   - 上游 `prepareCompaction` / `rollbackThread` / `forkThread` 需要 `cgear-core` 编排层同步接入并发屏障、检查点回退一致性与本地策略回退，再由 `cgear-provider-pi` 实现。
2. **会话运行期切换 `sessionFile` 同步（`adoptLiveSessionFile`）**：
   - 上游允许扩展在回合中通过 `ctx.newSession` 迁移到新 `sessionFile`，并通过 `provider_thread.updated` 写回数据库。当前 `ProviderEvent` 无原生会话句柄更新事件，需协调者在契约与 `effect_worker` 层补齐后再由适配器上报。
3. **`InteractionMode::Plan` 不支持判定**：
   - 上游 Pi 适配器在 `openSession` 直接拒绝 `interactionMode === "plan"`；当前 C-Gear 契约与 UI 未声明 `supports_plan_mode`，其他适配器亦未统一拦截，因此本批暂未单方面拒绝，待协调者统一策略。
4. **未运行项**：
   - 未运行 `cgear-server` / 全工作区测试（已核对 `server_integration.rs`、`phase1_approval_race.rs` 的假 Pi `get_state` 均返回 `sessionFile: "/tmp/fake-session.jsonl"`，`a52_provider_settings_integration.rs` 仅调用 `list_models` 不调用 `open_session`）。
   - 未运行真实 `pi` CLI 端到端验收；本批仅通过假 Pi RPC 验收。
