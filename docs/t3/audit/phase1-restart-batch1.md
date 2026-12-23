# 阶段 1 重启、命令回执与 Goal 续跑验证（`cgear-core`）

**2026-12-23 主线集成校正**　对照 T3 739704f1 的 ProviderRuntimeRecoveryService.ts 与本仓库 T3_CODE_SCOPE.md。普通用户运行中断后不自动重发，确定尚未认领的原消息保留原 ID 并暂停排队。用户恢复后按原顺序执行。显式活动 Goal 和合格的委派任务独立判断。适配器不支持重启恢复时不传旧句柄，改用上下文交接。更新后的 phase1_restart_receipts 共 7 项磁盘重开测试通过。A51 额度定时器仍不跨进程保存。

以下保留独立工作树的历史记录。

- 日期：2026-12-23
- 基线：`5a58de3ac21bbf17278ed2f20eb529ec8d4eb53c`（独立工作树分支 `mmq/994241b8`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · `ROADMAP.md` 阶段 1 验收条件及 A45/A49/A50/A51 联动
- 审计来源：[review-runtime.md](review-runtime.md)、[a45-batch1.md](a45-batch1.md)、[a49-batch1.md](a49-batch1.md)、[a50-transition-batch1.md](a50-transition-batch1.md)、[a51-batch1.md](a51-batch1.md)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts`（`reconcileProjection`、`rewindUnacceptedRuns`、用户提示重启续跑须有关机未认领 resend 标记且在 5 分钟内、`MAX_USER_RESEND_AGE_MS`）
  - `apps/server/src/orchestration-v2/RestartContinuation.ts`（`restartContinuationRun`、`continueRestartedRun`、`MAX_CONTINUATION_CHAIN`）
  - `apps/server/src/orchestration-v2/restartSteerPrompt.ts`（`restartSteerPrompt`）
- 本地对照实现（只读，未修改）：
  - `crates/cgear-core/src/effect_worker.rs`（`ProviderRuntimeRecoveryService`、`reconcile_interrupted_state`、`continue_interrupted_threads_on_startup`、`MAX_RESTART_RESENDS`、`MAX_RESTART_RESUME_AGE_SECS`、`MAX_AUTO_RESUME_GOAL_ITERATIONS`、`resolve_resume_native_thread_id_from_parts`、`maybe_schedule_usage_limit_retry`）
  - `crates/cgear-core/src/orchestrator.rs`（`enqueue_restart_continuation`、`TurnSettled` Goal 续跑与 `queue_held`/排队优先级）
  - `crates/cgear-core/src/event_sink.rs`（`commit_command_with` 命令回执幂等重放）
  - `crates/cgear-core/src/persistence/mod.rs`（磁盘 SQLite `Database::open` WAL 模式）
  - `crates/cgear-core/tests/restart_continuation_integration.rs`（既有内存 DB 续跑测试）
  - `crates/cgear-core/tests/orchestration_v2_alignment.rs`（`item7_restart_preserves_queued_user_runs_and_durable_outbox_effects`）
- 本批改动范围（仅新增以下两文件，未改任何生产代码、共享契约、schema、路线图或其他任务文件）：
  - `crates/cgear-core/tests/phase1_restart_receipts.rs`
  - `docs/t3/audit/phase1-restart-batch1.md`

## 相对既有 `restart_continuation_integration.rs` 的新增覆盖

既有 `restart_continuation_integration.rs` 仅使用 `Database::open_in_memory()`，且多数场景未启动 `EffectWorker`、未记录适配器真实 `start_turn`/`open_session` 调用次数。本批全部改用隔离临时目录中的磁盘 SQLite（`Database::open`，跨多代 `Orchestrator` + `EffectWorker` 关闭重开，模拟真实关机与无关机硬崩溃/运行时终止）及共享记录状态的假 `ProviderAdapter`，重点覆盖：

1. **命令回执跨重开幂等重放**：已接受（已完成、进行中、排队中）与已拒绝（运行中 `RunStartQueued`）命令，在优雅关机重开恢复前、恢复并结算后分别用原 `command_id`（含篡改后的 payload）重放，核对回执与 `result_sequence` 一致、无新增 run/event/outbox 记录、适配器 `start_turn` 次数严格等于唯一执行轮次。
2. **普通未完成运行（崩溃 vs 陈旧关机）与 A45 队列顺序**：
   - 无 `recover_on_shutdown` 硬崩溃：活动运行 + `q1`/`q2` 并经 `RunReorderQueued` 重排为 `[q2, q1]`；重开后 `q2`/`q1` 保持 `Queued` 且 `queue_order` 持久保留，重放 `RunReorderQueued` 幂等；`worker` 按 `[r1, r_cont, q2, q1]` 执行，4 次运行对应 4 次真实交付，再重开调用 `recover_on_startup` 为 0 中断 0 续跑。
   - 陈旧优雅关机（`interrupted_at` 早于 300s 窗口）：重开与启动 `worker` 后普通运行保持 `Interrupted`、`sq1` 保持 `Queued`（交付数保持 1），显式 `QueueResume` 后才交付 1 次并验证 `QueueResume` 回执重放幂等。
   - 未到达适配器的 `Queued` 活动运行（`active_run_id` 已指向该 run）与用户手动 `RunInterrupt(hold_queue: true)` 的隔离行为。
3. **显式 `/goal` 续跑与普通会话分开验收**：同一磁盘 DB 下并行对比普通线程、完成后带 `<!-- GOAL_COMPLETE -->` 的 Goal、继续迭代后完成的 Goal、达到 `iterations = 20` 上限的 Goal、已 `Paused` 的 Goal、以及带用户排队消息的 Goal，分别核对运行数、适配器实际交付数、续跑 prompt 是否包含 `Active goal:`、Goal 状态/迭代次数、原 `/goal` 命令回执重放以及再次重开的幂等性。
4. **A49 压缩摘要单次消费（磁盘重开）**：
   - 压缩后未发送下一轮即重开：重放 `ThreadCompact` 回执不重复写压缩备注；`r2` 注入摘要 1 次、`r3` 不再注入。
   - `r2` 的 `startTurn` 已在 `effect_outbox` 标记 `succeeded` 后硬崩溃：重开续跑 `r_cont` 不再重复注入，跨重启总注入次数严格为 1。
5. **A50 会话停止与恢复句柄（磁盘重开，独立运行时硬终止）**：硬终止 gen1（不执行 `EffectWorker::shutdown`）后确认重开前 `provider_sessions` 仍有非 `stopped` 行，经 `recover_on_startup` 全部置为 `stopped`，随后验证 `can_resume_after_restart = true` 与 `false` 两个实例的 `open_session` 入参与交付次数。
6. **A51 额度恢复定时器（磁盘重开，独立运行时硬终止）**：在独立单线程 Tokio 运行时触发 `Rate limit exceeded; retry after 5s` 并等待重试备注落盘后，通过 `shutdown_background()` 取消分离的 `tokio::spawn` 定时器，重开磁盘 SQLite 并等待 5.5s（超过原 5s 窗口）核对真实行为，再验证手动发送新消息可恢复。

## 验证命令与结果

仅使用 `std::env::temp_dir()` 下带 UUID 的隔离临时目录（测试结束自动清理）与假 `ProviderAdapter`，未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

- 最终命令：`cargo test --offline -p cgear-core --test phase1_restart_receipts -- --test-threads=1 && node scripts/check-repo.mjs`
- 结果：**`7 passed; 0 failed; 0 warnings`（6.24s）**，`check-repo` 通过（5 项结构检查，0 违规）。
  - `disk_reopen_replays_accepted_and_rejected_command_receipts_without_extra_deliveries` ... `ok`
  - `ordinary_unfinished_run_crash_vs_stale_shutdown_and_a45_queue_order` ... `ok`
  - `ordinary_unstarted_active_run_and_manual_interrupt_queue_held_across_reopen` ... `ok`
  - `explicit_goal_restart_continuation_separate_from_ordinary_threads` ... `ok`
  - `disk_reopen_a49_compaction_summary_consumed_once` ... `ok`
  - `disk_reopen_a50_stops_sessions_and_records_native_resume_handle_behavior` ... `ok`
  - `disk_reopen_a51_usage_limit_timer_does_not_survive_process_restart` ... `ok`

### 调试过程说明（均为测试假设修正，非生产缺陷）

1. 首次编译报错 `E0609: no field prompt on type ProviderStartTurnInput`，改为 `input.message.text`。
2. 首轮运行 2 项失败：
   - `ordinary_unfinished_run_crash_vs_stale_shutdown_and_a45_queue_order`：未调用 `RunReorderQueued` 前 `queue_order` 为 `None`（按 `ordinal` FIFO 排序）。改为显式执行 `RunReorderQueued([q2, q1])` 并校验重排顺序及回执重放持久化后通过。
   - `disk_reopen_a50_stops_sessions_and_records_native_resume_handle_behavior`：`EffectWorker::shutdown()` 会调用 `session_manager.shutdown_all()` 将会话正常关闭为 `stopped`，因此先改为独立线程 + `rt.shutdown_background()` 模拟硬崩溃；第二次运行超时是因为 gen1 等待条件误用了 `thread.status == Running`（入队即置位，尚未调用 `start_turn`），导致 `TurnScript::Hold` 未被 gen1 消费而误挂住了 gen2 续跑。改为等待 `runs` 中存在 `RunStatus::Running` 后通过。

## 实测确认的缺口与上游语义差异（未改生产代码，供协调者决策）

1. **A50：`can_resume_after_restart` 未参与恢复句柄判定**
   - 位置：`crates/cgear-core/src/effect_worker.rs:380-425`（`resolve_resume_native_thread_id_from_parts`）。
   - 实测：适配器声明 `can_resume_after_restart: false` 时，重启后 `open_session` 仍会收到数据库保存的 `native_thread_id`（本批测试已断言当前观测值并加注释说明）。
   - 注：当前三个真实适配器（`cgear-provider-pi`、`cgear-provider-codex`、`cgear-provider-antigravity`）均声明 `can_resume_after_restart: true`，但若后续接入不支持重启恢复的适配器或需严格遵循契约，应由协调者在 `effect_worker.rs` 补上该能力门控。
2. **A51：额度重试定时器不跨进程重启存活**
   - 位置：`crates/cgear-core/src/effect_worker.rs:2960-3068`（`maybe_schedule_usage_limit_retry` 使用分离的 `tokio::spawn` 内存定时）。
   - 实测：gen1 运行时中止后重开磁盘 SQLite 并等待 5.5s（超过原 5s 窗口），`recover_on_startup` 返回 `interrupted_runs = 0, continued_threads = 0`，线程保持 `Error`，运行数与交付数保持 1；手动发送新用户消息可正常恢复（运行数 2，交付数 2）。需协调者统筹 `schema.sql` / 契约持久化 `limitRecovery` 候选与扫描器。
3. **普通未完成运行重启策略与上游 `ProviderRuntimeRecoveryService.ts` 的差异**
   - **无 `recover_on_shutdown` 的硬崩溃**：C-Gear `reconcile_interrupted_state` 在 `Startup` 阶段写入当前时间 `interrupted_at`，紧接着 `continue_interrupted_threads_on_startup` 会对普通活跃线程立即自动续跑；上游仅在关机阶段预先留下 5 分钟内未认领 resend 标记时才自动重发用户提示，否则留待人工确认。
   - **从未到达适配器的活跃运行**：当 `r1` 仍为 `Queued`（`active_run_id == Some(r1)`、`start_turn` 尚未执行）时硬崩溃，C-Gear 将 `r1` 标为 `Interrupted` 并新建合成续跑（prompt 为 `Note: cgear-server restarted...`，原始用户文本未单独投递）；上游 `rewindUnacceptedRuns` 会将其回卷并置 `queueHeld: true` 保留原提示。
4. **A45 队列暂停与重启耦合**：`continue_interrupted_threads_on_startup` 未检查 `thread.queue_held`。常规命令路径下用户手动 `RunInterrupt(hold_queue: true)` 不会写入 `"interrupted by server restart"`，因此本批测试确认手动中断的线程不会被误续跑；但若后续出现 `queue_held = true` 与重启中断原因并存的边界状态，需明确优先级。

## 未覆盖项与剩余依赖

- 未测试真实 OS 进程 `SIGKILL` 对未检查点 SQLite WAL 尾部的恢复（本批为进程内关闭重开与独立 Tokio 运行时 `shutdown_background()`）。
- 未测试 `start_turn` 被适配器接受但 `effect_outbox.status` 尚未更新为 `'succeeded'` 前的崩溃窗口（A49 窄竞态）。
- 未测试 `cgear-server` HTTP/WS 层面的端到端命令回执重放、双客户端并发审批、受限交接重启、多子任务委派合并且并发失败、以及真实 CLI（`pi`/`codex`/`agy`）。
- A45 动态跟随线程选择、增量重排契约、自动完成运行不可编辑，以及 A49 后台预制摘要、提示缓存到期窗口、A51 持久化 `limitRecovery` 均依赖协调者统一变更共享契约/schema。
- 本批未更新 `delivery-matrix.md`、`coverage.md` 或 `ROADMAP.md`，也未运行 `cgear-core` 其余测试集、其他 crate 测试或 NSH 检查/测试。
