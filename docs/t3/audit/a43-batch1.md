# A43 批次 1：线程删除清理顺序、会话防泄漏与归档恢复一致性（`cgear-core`）

- 日期：2026-12-23
- 基线：`0523b0c`（独立工作树分支 `mmq/6eb16641`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A43 线程生命周期
- 审计来源：`docs/t3/audit/review-runtime.md#L28`（本批仅改 `crates/cgear-core/src/orchestrator.rs`、`crates/cgear-core/src/effect_worker.rs` 的线程生命周期相关函数及独立测试；未改 `ProviderRegistry`、`projection.rs`、共享契约、`schema.sql`、路线图或其他任务文件）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/ThreadDeletion.ts:planThreadDeletion`（取消活动/排队运行、取消待答请求、处置委派完成 cohort、分离所有 `status !== "stopped"` 的会话包括 `error` 会话、记录删除清理副作用）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:18852-18935`（`thread.delete` 加锁规划、级联与取消未决 effect）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:5500-5555`（`thread.archive` 拒绝重复归档与活动委派任务；`thread.unarchive` 拒绝未归档线程；拒绝在归档线程上 pin/settle/snooze 等变更）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:6859-7080`（`thread.archive` 取消 `queued`/`preparing` 运行、取消待答请求、分离活动会话）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:19455-19560`（命令回执幂等重放与并发锁序列化）

## 发现与本批改动

### 1. `ThreadDelete` 活动会话 FK 冲突与清理顺序（`orchestrator.rs` / `effect_worker.rs`）

- **根因**：`projection.rs` 对 `ThreadDeleted` 执行硬删除（`DELETE FROM threads` + `ON DELETE CASCADE`），且 `Database::open` 启用 `PRAGMA foreign_keys = ON`。原 `ThreadDelete` 在同一事务中既发 `ThreadDeleted` 又往 `effect_outbox` 插入引用 `thread_id` 的 `OutboxEffect::CloseSession`，导致删除任何带活动会话的线程必定触发 SQLite 外键约束失败；同时活动运行、排队运行、待答请求、子线程关联委派任务均未在删除前发送取消事件，内存 `streaming_buffers` 也未清理。
- **修复**：
  - 新增 `pub(crate) struct ThreadSessionCloser`（仅持有 `Weak<AsyncMutex<HashMap<ThreadId, ActiveSession>>>`，无 `Arc` 循环引用，即便 `EffectWorker` 未调用 `shutdown()` 也不泄漏），由 `EffectWorker::start` 注册到 `Orchestrator`。
  - `ThreadDelete` 事务内严格按以下顺序发出事件（全部在 `ThreadDeleted` 执行硬删除之前提交，确保投影更新与外键有效）：
    1. 取消全部活动与排队运行（`RunUpdated`，`status = Cancelled`、`queue_order = None`、`completed_at = Some(now)`）；
    2. 调用 `cancel_pending_requests_for_thread` 取消全部待答请求及对应 `TurnItem::RuntimeRequest`；
    3. 若被删线程是未终态委派子线程，在 `ThreadDeleted`（级联删除 `delegated_tasks` 行）之前向父线程发出 `DelegatedTaskUpdated`（`status = Cancelled`、`work_state = Cancelled`、`has_pending_approval = false`、`has_pending_question = false`）；
    4. 收集全部 `status != 'stopped'` 的会话 ID（含 `error` 会话，与上游一致）及待中断的运行 ID；
    5. 发出 `ThreadDeleted`（不再向 `effect_outbox` 插入注定失败的 `CloseSession` 行）。
  - 提交成功且非回执重放时，在 `command_lock` 内清空 `streaming_buffers`，释放 `command_lock` 后再异步执行 `ThreadSessionCloser::interrupt_and_close_thread`（带 `INTERRUPT_TIMEOUT` 超时，避免慢 CLI 阻塞其他线程），中止对应 `ProviderEventIngestor`。
  - 无 `EffectWorker` 场景下（如直接调用 `Orchestrator::dispatch`）删除带 DB `provider_sessions` 记录的线程同样成功。

### 2. `ProviderSessionManager::ensure_session` 释放全局锁防死锁与竞态防泄漏（`effect_worker.rs`）

- **根因**：原 `ensure_session` 在 `adapter.open_session` 期间长期持有 `self.sessions` 互斥锁，且打开前/后未重检线程是否已被删除或归档。本批新增测试 `archived_thread_skips_queued_start_turn_without_error` 当场复现了真实死锁：`ThreadArchive`/`ThreadDelete` 释放 `command_lock` 后调用 `interrupt_and_close_thread` 等待 `self.sessions` 锁，而 `ensure_session` 持锁等待慢 `open_session` 返回；此外若线程在 `open_session` 期间被删除或归档，新拉起的 provider 会话会因落库失败或状态过期而泄漏，并触发误报 `TurnFailed`。
- **修复**：
  - `ThreadSessionCloser::interrupt_and_close_thread` 在 `!force_close_any && session_ids.is_empty()` 时直接返回。
  - `ensure_session` 仅在检查/移除旧条目和插入新条目时持有 `self.sessions` 锁，在锁外关闭旧会话并调用 `adapter.open_session`。
  - 打开前调用 `ensure_thread_accepts_session`（拒绝已删除或已归档线程，若 `map` 中仍有残留旧会话一并关闭并标 `stopped`）；打开后重新加锁：若已有其他并发任务插入新会话则关闭当前会话并返回已有会话；若 DB 校验发现线程已删除或已归档（或写 `provider_sessions` 失败），立即带超时关闭新打开的会话并返回错误，不插入 `map`。
  - `execute_effect(OutboxEffect::StartTurn)` 在打开前检查 `thread.archived_at.is_some()`，在 `ensure_session` 返回后重检线程未删未归档且运行非终态（否则关闭新会话并返回 `Ok(())`），并在错误分支重检资格，避免对并发删除/归档的线程误报 `TurnFailed`。

### 3. 重复/并发删除与迟到事件防护（`orchestrator.rs`）

- 相同 `command_id` 重试删除/归档依赖 `EventSink` 回执重放（`already_applied == true`），不重复清理缓冲或关闭新会话。
- 不同 `command_id` 并发删除由 `command_lock` 序列化：恰好一个 `Accepted`，其余 `Rejected`（`thread ... not found`）。
- 并发 `ThreadArchive` 与 `ThreadDelete` 由 `command_lock` 序列化，终态一致为已删除。
- 迟到 `ProviderEvent` 防护：
  - `ToolCallUpdated` 与 `ToolCallCompleted` 新增 `get_thread_shell` 存在性检查，避免对已删除线程写入 `turn_items` 触发 FK 失败。
  - `SessionClosed` 在 `UPDATE provider_sessions` 后检查线程是否存在，不再对已删除线程发出 `TurnItemUpserted`。
  - `ingest_delta` 在刷新异性缓冲与记录新增量/发送临时 `TextDelta` 前均检查线程存在性，若已删除则清理 `streaming_buffers` 并直接返回。
  - `TurnStarted` 在 `thread.archived_at.is_some()` 时直接忽略，避免归档后将状态拉回 `Running`。
  - `RuntimeRequestOpened` 在 `thread.archived_at.is_some()` 时直接忽略，避免归档后重新产生待答审批卡片。
  - `TurnSettled` 在归档状态下仍允许收尾在途运行、取消残留请求并通知父委派任务，但跳过推广下一条排队运行、跳过 `/goal` 自动续跑与自动压缩（`TurnFailed` 同理允许收尾在途运行，`maybe_schedule_usage_limit_retry` 已有归档跳过逻辑）。

### 4. 归档与恢复一致性（`orchestrator.rs`）

- `ThreadArchive`：
  - 已归档线程（不同 `command_id`）返回 `Rejected`；存在活动委派任务时返回 `Rejected`（与上游一致）。
  - 取消所有非 `active_run_id` 的排队后续运行（`status = Cancelled`、`queue_order = None`、`completed_at = Some(now)`），清除 `queue_held = false`。
  - 说明：按上游 `Orchestrator.ts:6861-6863`（仅取消 `queued`/`preparing`）及仓库既有回归测试 `restart_continuation_integration.rs:654` 断言，保留 `active_run_id` 本身不在此处取消，交由后续关机恢复、`TurnSettled`/`TurnFailed` 或 `ThreadUnarchive` 处理。
  - 取消全部待答 `runtime_requests` 及对应条目，`pending_request_count = 0`；若 `status == WaitingApproval`，恢复为 `Running`（有 `active_run_id`）或 `Idle`。
  - 事务内将所有非 `stopped` 的 `provider_sessions` 标记为 `stopped`，并在释放 `command_lock` 后异步中断/关闭活动会话（仅匹配快照 `session_ids`，避免误杀快速恢复后的新会话）。
  - 删除 `restart_recovery_state` 并清空 `streaming_buffers`。
- `ThreadUnarchive`：
  - 未归档线程返回 `Rejected`。
  - 因 `ThreadArchive` 已停止所有会话且 `StartTurn` 会跳过归档线程，恢复时若仍存在未终态的孤立 `active_run_id`，将其标为 `Interrupted`（`error = "Thread was archived."`）、清空 `active_run_id`、将 `Running`/`WaitingApproval` 复位为 `Idle`，保证恢复后的线程可立即发送新消息而不被卡死。
- 归档线程写保护：拒绝 `RunSendMessage`、`RunSteer`、`QueueResume`、`RunStartQueued`、`RunPromoteQueuedToSteer`、`RunEditQueued`、`RunReorderQueued`、`ThreadCompact`、`DelegatedTaskCreate` 以及 `ThreadUpdate(pinned = Some(true))`（允许重命名等元数据更新，与上游一致）。

## 验证命令与结果

1. 新增测试套件（`crates/cgear-core/tests/a43_thread_lifecycle.rs`，11 个用例）：
   - 命令：`cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`
   - 覆盖：
     - `delete_thread_with_active_session_and_live_run_cleans_up_in_order`（验证 FK 无错误、事件日志 `runUpdated -> runtimeRequestUpdated -> threadDeleted` 顺序、线程流/壳流事件、`interrupt_turn` 与 `close_session` 调用、DB 级联归零、排队 run2 未启动）
     - `delete_thread_with_error_status_session_closes_live_runtime`
     - `delete_child_thread_notifies_parent_delegated_task_cancelled`
     - `delete_forked_source_preserves_fork_history`
     - `duplicate_and_concurrent_deletes_are_consistent`
     - `late_provider_events_after_delete_are_ignored_without_fk_errors`
     - `delete_while_open_session_in_flight_closes_late_session_without_leak`
     - `archive_unarchive_consistency_and_guards`
     - `concurrent_archive_and_delete_are_serialized_and_consistent`
     - `archived_thread_skips_queued_start_turn_without_error`
     - `delete_thread_without_worker_succeeds_even_with_active_db_session`
   - 结果：`11 passed; 0 failed`（0.17s）。（首次运行中 `archived_thread_skips_queued_start_turn_without_error` 暴露测试 `Notify::notify_waiters` 竞态及 `ensure_session` 持锁死锁，修复后全部通过。）
2. 既有回归测试：
   - `cargo test --offline -p cgear-core --test restart_continuation_integration -- --test-threads=1`：`8 passed; 0 failed`（0.28s）
   - `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`：`4 passed; 0 failed`（0.30s）
   - `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`：`15 passed; 0 failed`（0.24s）
   - `cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1`：`5 passed; 0 failed`（0.35s）
   - `cargo test --offline -p cgear-core --test orchestration_v2_alignment -- --test-threads=1`：`7 passed; 0 failed`（0.28s）
   - `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：`6 passed; 0 failed`（7.37s）
   - `cargo test --offline -p cgear-core --test p2b_state_machines -- --test-threads=1`：`5 passed; 0 failed`（0.11s）
   - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
   - 未触及项目：未运行 NSH 检查/测试（未改 `src/`），未运行全量 workspace 测试，未接触线上服务或 DB，未重启服务。

## 后续需求单列（超出本批文件范围，需协调者统筹）

### 涉及磁盘文件、终端、分叉与外部资源清理
- **附件与文档提取缓存清理**：删除线程后清理磁盘附件与 A56 提取正文 sidecar（本批严禁删除任何磁盘文件）。
- **工作树与共享工作树占用检查**：删除/结算线程时检查 `worktreeUsedByOtherThread`，决定是否清理独立工作树及运行结算脚本（本批严禁删除工作树）。
- **终端与预览清理**：`terminal.cleanup`、`preview.cleanup` 与 `scheduled-tasks.cleanup`（上游 `ThreadDeletion.ts`）。
- **委派子线程级联删除**：上游 `liveDeletionCascadeIds` 在删除父线程时级联删除子代理线程（保留分叉线程）；当前 SQLite 仅级联删除 `delegated_tasks` 行而 `threads.parent_thread_id` 为 `ON DELETE SET NULL`，父线程删除后运行中的子线程成为孤儿线程（本批仅保证了删除子线程时通知父线程）。
- **分叉引用与来源读取**：当前分叉历史在源线程删除后仍可读取且 `parent_thread_id = NULL`，但仍缺上游 `forkedFrom` 快照与分叉来源失效标记。

### 涉及共享契约、`schema.sql`、`projection.rs` 与其他模块
- **软删除墓碑与增量事件协议**：当前 `projection.rs` 对 `ThreadDeleted` 执行硬删除且 `ThreadStreamMessage` 无 `ThreadDeleted` 变体（`thread_message_from_event` 返回 `None`），若需与上游对齐 `deletedAt` 墓碑及 `thread-content.purge` 异步维护，需协调者修改 `schema.sql`、`cgear-contracts` 与 `projection.rs`。
- **自动收尾 / 稍后处理 / 结算命令（A43 其余范围）**：`thread.settle`、`thread.unsettle`、`thread.snooze`、`thread.unsnooze`、`thread.auto-settle.set`、`ThreadSettlementService` 及对应 UI/设置项。
- **项目删除级联会话清理**：`ProjectDelete` 目前未在删除项目时关闭其下各线程的活动 provider 会话。
- **MCP 凭据撤销**已在主线集成时补齐，见下文。
- **归档列表与客户端同步（A42 协调）**：`get_shell_snapshot` 仍仅返回未归档线程，独立归档视图与重连区分归档/删除需配合 `projection.rs` 及 A42 协议。

## 2026-12-23 集成验证

对照 `ThreadDeletion.ts:242`，在归档、删除事务提交后、释放命令锁前同步撤销线程 MCP 授权，使用弱引用避免循环持有。服务端准备授权时在同一数据库锁内核验未归档线程和当前活动运行并登记授权。即使未启动 EffectWorker 也执行撤销。新增服务端用例验证归档、恢复后新运行、删除和迟到请求。

`cargo test --offline -p cgear-core -- --test-threads=1` 84 项通过，服务端 `a22_handoff_integration`、`peer_handoff_integration`、`a52_provider_settings_integration` 共 10 项通过。release 隔离 API 驱动 16 项通过，含目标恢复后的归档、重复归档拒绝、恢复、删除回执重放与详情 404。证据 `2026-12-23T10-50-12-124Z`。未验证磁盘资源回收。
