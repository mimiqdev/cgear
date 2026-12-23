# A49 上下文压缩第 1 批：压缩资格校验、全量会话关闭与 `StartTurn` 摘要单次消费（`cgear-core`）

## 2026-12-23 主线集成校正

新增 interrupted_open_keeps_summary_for_the_next_delivered_turn，修复前复现会话打开期间中断导致摘要丢失。StartTurn 若在实际调用适配器前被跳过，以 StartSkipped 结算为 failed 并记录原因，不产生额外 TurnFailed。无压缩记录时跳过运行历史及出箱成功记录查询。A49 共 9 项通过，包括该中断用例和已成功交付后重启的去重用例。尚未覆盖适配器接受后、出箱结算前进程崩溃的窗口。

## 独立分支原始记录

以下记录保留集成前的实现与验证范围。

- 日期：2026-12-23
- 基线：`7c0321c`（独立工作树分支 `mmq/d60d0a45`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A49 上下文压缩
- 审计来源：[review-runtime.md](review-runtime.md#L34)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/BackgroundCompaction.ts`（`shouldPrepareBackgroundCompaction`、`invalidatesBackgroundCompaction`、`backgroundCompactionMatches`、`providerThreadUsageByRun`、`backgroundCompactionApplyReason`）
  - `apps/server/src/orchestration-v2/IdleCompaction.ts`（`idleCompactionWindow`：归档/删除、最新非未启动取消运行、待答请求、待合并分叉、后台未完成工具调用、provider 实例与模型匹配）
  - `apps/server/src/orchestration-v2/IdleCompactionService.ts`（`compactWhenDue`）
- 本批改动范围（未改共享契约、`schema.sql`、`src/contracts.ts`、路线图、额度恢复、队列处理区域、既有测试或 NSH 前端）：
  - `crates/cgear-core/src/orchestrator.rs`（压缩相关函数与资格校验）
  - `crates/cgear-core/src/effect_worker.rs`（`list_succeeded_start_turn_run_ids`、`find_pending_compaction_note` 及 `StartTurn` 压缩摘要注入段落）
  - `crates/cgear-core/tests/a49_compaction_batch1.rs`（新增独立集成测试）
  - `docs/t3/audit/a49-batch1.md`（本记录）

## 根因与本批改动

### 1. 统一压缩资格校验（`COMPACTION_NOTE_PREFIX` / `CompactionTrigger` / `compaction_blocker_reason`）

- **手动压缩（`RunSendMessage` 的 `/compact` 与 `OrchestrationCommand::ThreadCompact`）**：
  - 旧问题：`/compact` 分支位于 `has_active` 检查之前，在途运行或待答请求存在时仍会直接执行 `apply_compaction` 并关闭活动会话；`ThreadCompact` 缺少 `check_handoff_mutation_lock`、活动/排队运行与待答请求校验。
  - 新行为：两条路径统一调用 `compaction_blocker_reason(tx, &thread, CompactionTrigger::Manual)`，拒绝归档、交接锁定、`Running`/`WaitingApproval`、存在 `active_run_id`、存在待答 `runtime_requests`（即使 `pending_request_count` 过期为 0）及存在 `Queued`/`Running` 运行的线程；允许在无活动/排队运行且无待答请求的 `Interrupted`/`Error` 线程上执行恢复性手动压缩。
- **自动压缩（`TurnSettled`）**：
  - 旧问题：仅检查 `Idle` / `active_run_id` / `archived_at` / 交接锁，未检查 `list_pending_requests`、活动/排队运行（例如 `queue_held == true` 时结算后仍留有 `Queued` 运行）、`expects_delegated_wake` 及未完成的后台 `ToolCall`；且 `.unwrap_or(false)` 吞掉 DB 错误。
  - 新行为：改为单次读取 `SettingsStore::get_server_settings(tx)?`，在 `auto_compact_idle_minutes.unwrap_or(0) == 0` 且阈值 `> 0` 时调用 `compaction_blocker_reason(tx, &thread, CompactionTrigger::Auto)?` 与 `needs_auto_compaction(tx, &thread_id, threshold)?` 并传播错误；后台 `ToolCall` 检查限定在最近一次压缩之后的 `Pending`/`InProgress` 项，且忽略已进入 `Failed`/`Interrupted`/`Cancelled` 的旧运行残留工具调用，避免历史崩溃永久阻塞自动压缩。
- **空闲压缩（`maybe_idle_compact`）**：
  - 旧问题：只看最后一个 `Completed` 运行而未看真正最新运行（若后续运行失败或中断仍会压缩）；未检查 `provider_instance_id` / `model_selection.model` 是否与最新完成运行一致；未检查 `expects_delegated_wake` 与在途工具调用；尾部非压缩 `SystemNote` 依赖 `items.last()` 检查。
  - 新行为：复用 `compaction_blocker_reason(tx, &thread, CompactionTrigger::Idle)?`；按上游 `IdleCompaction.ts` 忽略未启动的 `Cancelled` 排队运行后取最新运行，要求其为 `Completed`、具备 `completed_at`（且满足 `auto_compact_idle_minutes`）、且 `provider_instance_id` 与 `model_selection.model` 仍与线程当前选择一致；移除冗余 `items.last()` 检查，交由 `needs_auto_compaction` 处理。

### 2. `needs_auto_compaction` 与 `apply_compaction`

- `needs_auto_compaction` 统一使用 `COMPACTION_NOTE_PREFIX`；判断“压缩后是否出现新对话轮次”时，仅计入 `AssistantMessage`、无 `run_id` 的 `UserMessage` 或所属运行已 `Completed` 的 `UserMessage`（避免未启动或已取消的排队消息误触发重压）；`cutoff_ordinal` 仅统计 `started_at.is_some()` 或 `Completed` 的压缩前运行，避免未启动排队项推进截止序号。
- `apply_compaction` 由 `get_active_provider_session`（`LIMIT 1`）改为调用既有的 `list_non_stopped_provider_session_ids`，为重建或竞态后残留的所有非 `stopped` 会话均发出 `OutboxEffect::CloseSession`。

### 3. `find_pending_compaction_note` 与 `StartTurn` 摘要仅消费一次

- **旧问题**：
  1. `find_pending_compaction_note` 仅检查 `items[idx + 1..]` 是否存在任意 `run_id != current_run_id` 的 `UserMessage`/`AssistantMessage`：若 `r2` 尚未执行 `StartTurn` 时已入队 `r3`，则 `r2` 与 `r3` 会互相判为已消费，导致摘要永久丢失；已取消但未启动的排队运行或 `open_session` 失败的运行也会吞掉摘要。
  2. 不检查 `effect_outbox` 中已成功完成的 `startTurn` 记录：若 `r2` 已在 `adapter.start_turn` 成功注入摘要并落盘 `effect_outbox.status = 'succeeded'`，但在 `TurnStarted` 到达前发生进程重启/恢复（`r2` 变为 `Interrupted` 且 `started_at == None`），重建后的 `r3` 或重试的 `r2` 会再次判为未消费、打开新会话并重复注入摘要。
  3. `execute_effect(StartTurn)` 在 `is_provider_switch` 或 `is_fork_first_turn` 分支中直接用 `format_portable_context_digest`（跳过 `SystemNote`）覆盖 `effective_prompt`，静默丢弃 `pending_compaction_note`。
- **新行为**：
  - 新增 `list_succeeded_start_turn_run_ids`，查询 `effect_outbox` 中该线程 `effect_type = 'startTurn' AND status = 'succeeded'` 的 `runId`（首轮测试实测抓出 `settle_outbox_effect` 写入的是 `'succeeded'` 而非 `'completed'`，已修正）。
  - `find_pending_compaction_note(items, runs, succeeded_start_turn_run_ids, current_run_id)`：
    - 若 `current_run_id` 已在 `succeeded_start_turn_run_ids` 且运行非 `Cancelled`，直接返回 `None`；
    - `items[idx + 1..]` 中，`AssistantMessage` 或无 `run_id` 的 `UserMessage` 视为已消费；带 `run_id` 的 `UserMessage` 仅在未知运行、`started_at.is_some()`、`status` 为 `Running`/`Completed`，或位于 `succeeded_start_turn_run_ids` 且非 `Cancelled` 时视为已消费；
    - 尚未启动的 `Queued` 后续运行、未启动的 `Cancelled` 运行与 `open_session` 失败（`Failed`、`started_at == None`、未在 `succeeded_start_turn_run_ids`）的运行均不吞掉摘要。
  - `execute_effect(StartTurn)` 中在 `resume_native_thread_id.is_none()` 时，即便走 `is_provider_switch` 或 `is_fork_first_turn`（含 `digest == None` 的空历史切换），也保留并追加 `[Context summary from previous compaction]\n{compaction_note}`，确保摘要消费一次且不丢失。
  - 不修改 `turn_items.run_id`，避免破坏 A46 历史分页中 `classify_history_turn_item` 对首条 `UserMessage` 的轮次归类。

## 验证命令与结果

全部验证均使用内存 SQLite 与假 `ProviderAdapter`，未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

- `cargo test --offline -p cgear-core --test a49_compaction_batch1 -- --test-threads=1`：`8 passed; 0 failed`（0.47s）
  - `manual_compaction_rejects_inflight_queued_pending_request_and_handoff_lock`
  - `apply_compaction_closes_all_non_stopped_provider_sessions`
  - `auto_compaction_on_settle_skips_held_queue_delegated_wake_and_active_tool`
  - `idle_compaction_checks_latest_run_model_match_delegated_wake_and_trailing_notes`
  - `start_turn_consumes_compaction_summary_once_even_with_queued_followup`
  - `start_turn_after_restart_does_not_reinject_when_prior_start_turn_completed`
  - `failed_open_and_cancelled_queued_run_do_not_swallow_compaction_summary`
  - `provider_switch_and_fork_first_turn_preserve_and_consume_compaction_summary_once`
- `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`：`15 passed; 0 failed`（0.24s）
- `cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1`：`5 passed; 0 failed`（0.34s）
- `cargo test --offline -p cgear-core --test a50_transition_batch1 -- --test-threads=1`：`9 passed; 0 failed`（0.19s）
- `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：`6 passed; 0 failed`（7.36s）
- `cargo test --offline -p cgear-core --test p5_foundation_integration -- --test-threads=1`：`3 passed; 0 failed`（0.04s）
- `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`：`11 passed; 0 failed`（0.17s）
- `cargo test --offline -p cgear-core --test a45_queue_batch1 -- --test-threads=1`：`6 passed; 0 failed`（0.21s）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

注：首次运行 `a49_compaction_batch1` 时 `start_turn_after_restart_does_not_reinject_when_prior_start_turn_completed` 超时，定位到 `effect_outbox.status` 完成值为 `'succeeded'` 而非 `'completed'`；修正 `effect_worker.rs` 与测试查询后全量重跑通过。

## 未覆盖项与剩余跨模块依赖

以下能力需修改 `cgear-contracts`、`schema.sql`、`cgear-provider-*`、`cgear-server` 或路线图，留待协调者统一规划处理：

1. **后台预制压缩与来源失效（`BackgroundCompaction.ts`）**：无后台预制摘要服务、副本快照、来源校验（会话/模型/原生头/线程版本变化失效）及 `does_not_fit` 判定。
2. **提示缓存到期窗口与 provider 粒度空闲压缩策略（`IdleCompaction.ts`）**：当前 `TokenUsage` 合同无 `promptCacheExpiresAt`、`autoCompactThreshold` 字段，`ServerSettings` 也无按 provider 的空闲压缩模式开关。
3. **待合并分叉（`contextTransfers` `merge_back`）阻断**：当前 schema 无待处理的 `context_transfers` 记录表，压缩资格尚无法按上游阻断待合并分叉。
4. **原生 provider 压缩续接（A53 Pi 等）**：摘要仍为本地最近消息截取/用户文本并关闭会话后重开，未对接 adapter 原生 `/compact` 与压缩后上下文占用回传。
5. **其他边界说明**：
   - `effect_worker.rs:2131-2146` 若在 `open_session` 期间遭遇 `RunInterrupt`（将运行标为 `Interrupted`）而非取消，`execute_effect` 仍返回 `Ok(())` 导致该条 `startTurn` 出箱行标为 `succeeded`；本批未改动 worker 主循环返回契约，该窄竞态需后续与 `effect_worker` 错误/跳过状态建模一起收敛。
   - 未运行 `cgear-core` 其余测试文件、其他 crate 测试、`nsh check` / `nsh test` 及真实 CLI（`pi`/`codex`/`agy`）端到端验收；`delivery-matrix.md` 与 `coverage.md` 未在本分支改动。
