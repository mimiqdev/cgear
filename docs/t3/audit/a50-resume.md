# A50 核心原生恢复句柄修复记录

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）与本地基线 `7925b640b37ac5b8d1fdfeeb0777e3a967bb4dff`。本轮仅修复 `crates/cgear-core` 中的原生恢复句柄来源、隔离与 `native_turn_id` 污染问题；不修改协议（`crates/cgear-contracts`）、数据库 schema（`schema.sql`）或 provider 适配器。

## 上游对照

- `T/packages/provider-core/src/server/driver.ts`：`ProviderContinuationIdentity` 定义为 `{ driverKind, continuationKey }`，默认键 `defaultProviderContinuationIdentity` 为 `${driverKind}:instance:${instanceId}`。
- `T/apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts`：`decideProviderSessionTransition` 在续接判定中严格要求 `current.driver === target.driver` 且 `current.continuationIdentity.continuationKey === target.continuationIdentity.continuationKey`，不兼容时返回 `create_with_handoff` 而非跨实例复用原生会话。
- `T/packages/contracts/src/orchestrationV2.ts` 与 `T/apps/server/src/orchestration-v2/ProviderTurnStartService.ts`：原生会话句柄保存在独立的 `providerThread.nativeThreadRef`（含 `driver`、`nativeId`、`strength`）上，与单轮 `nativeTurnId` 严格分离；重启/恢复读取目标 `providerThread` 的 `nativeThreadRef`，而不是在 thread shell 上覆盖写入 turn id。
- `T/apps/server/src/orchestration-v2/RestartContinuation.ts`：恢复时同时校验 `providerSession.providerInstanceId === run.providerInstanceId`、`providerSession.driver === providerThread.driver` 与 `nativeThreadRef.driver === providerThread.driver`。

## 根因与修复

### 旧行为（问题）

1. `crates/cgear-core/src/orchestrator.rs` 在 `ProviderEvent::TurnStarted`、`TurnSettled`、`TurnFailed` 三个分支把 `native_turn_id` 写入了 `thread.active_provider_thread_id`。
2. `crates/cgear-core/src/effect_worker.rs` 的 `OutboxEffect::StartTurn` 用 `thread.active_provider_thread_id` 作为 `resume_native_thread_id` 传给 `ensure_session` / `adapter.open_session`，导致实际恢复时传入的是 turn id（如 `turn-...`），而不是 `open_session` 返回并持久化在 `provider_sessions.native_thread_id` 中的原生会话 ID。
3. `crates/cgear-core/src/projection.rs` 的 `ProjectionStore::get_latest_provider_session` 按 `ORDER BY updated_at DESC, rowid DESC LIMIT 1` 排序；若旧会话 `s1` 在新会话 `s2` 创建后收到延迟的 `SessionClosed`（会刷新 `updated_at`），`s1` 会排到 `s2` 前面导致误回退。

### 新行为

1. **`crates/cgear-core/src/orchestrator.rs`**：移除 `TurnStarted`、`TurnSettled`、`TurnFailed` 中 `native_turn_id -> thread.active_provider_thread_id` 的写入（仅保留 `ThreadCompact` / `apply_compaction` 的 `active_provider_thread_id = None` 与创建/fork/handoff/delegate 时的 `None`）。
2. **`crates/cgear-core/src/effect_worker.rs`**：
   - 新增纯函数 `resolve_resume_native_thread_id(latest_session, target_driver, target_instance_id, transition, has_pending_compaction)`。
   - `StartTurn` 仅从 `latest_session`（`get_latest_provider_session`，包含 `starting`/`ready`/`running`/`waiting`/`stopped`/`error` 全状态）读取 `native_thread_id`，且要求 `transition` 为 `Reuse` / `SwitchModelInSession` / `RestartAndResume`、`session.driver == target_driver`、`session.provider_instance_id == run.provider_instance_id`，并对空白字符串做 `trim` + 非空过滤。
   - 若 `latest_session` 与当前 `(driver, instance)` 不兼容（含同 driver 不同实例、以及切回曾使用过的旧实例），`transition` 为 `CreateWithHandoff`，返回 `None`，不跨实例复用、不向更旧记录回退，并保留上下文交接摘要注入。
   - 若 `latest_session` 自身兼容但 `native_thread_id` 为 `None` 或空白，返回 `None`，不向更旧的同实例会话回退。
   - 若存在待消费的压缩摘要（`find_pending_compaction_note` 为 `Some`），返回 `None`，确保 `ThreadCompact` / 自动压缩后的下一轮开启新会话并注入 `[Context summary from previous compaction]`，而非误恢复压缩前的 `stopped` 会话。
   - `ensure_session` 持久化 `adapter.open_session` 返回值时同步做 `trim` + 非空归一化（空白存为 `None`）。
3. **`crates/cgear-core/src/projection.rs`**：`get_latest_provider_session` 改为 `ORDER BY created_at DESC, rowid DESC LIMIT 1`，防止旧会话延迟关闭时覆盖新会话成为最新记录。
4. **fork / handoff 兼容性**：
   - `ThreadFork` 创建子线程时 `active_provider_thread_id = None` 且无 `provider_sessions` 记录；首轮 `is_fork_first_turn` 仍注入 `[Forked conversation history]`，后续轮次从 fork 自身新建的 `provider_sessions.native_thread_id` 恢复。
   - peer handoff 接收端创建线程时 `active_provider_thread_id = None` 且无本地 `provider_sessions` 记录；首轮打开新会话，后续轮次从本地会话记录恢复。

## 现有消费者与测试核对

对全仓 `active_provider_thread_id` / `activeProviderThreadId` 检索结果：

- `crates/cgear-contracts/src/orchestration.rs` 与 `src/contracts.ts`：字段保留未改（符合不改协议约束）；UI 测试夹具（`src/ui/logic.test.ts`、`src/runtime/ws-fake.test.ts`、`src/runtime/smoke.test.ts`）均为 `null`。
- `crates/cgear-server` 与 `crates/cgear-provider-*`：无读写消费者。
- `crates/cgear-core/tests/p5_foundation_integration.rs`：原断言把 `TurnStarted.native_turn_id` 写入 `active_provider_thread_id` 视为预期，已改为断言 `native_turn_id` 不会污染 `active_provider_thread_id` 且 `ThreadCompact` 正常产生摘要笔记。
- `crates/cgear-core/tests/phase2_resilience.rs`：`maybe_idle_compact_honors_idle_window_and_pending_requests` 原断言用 `active_provider_thread_id.is_some()` 判断尚未压缩，已改为断言 `active_provider_thread_id.is_none()` 且尚无 `Context compacted` 系统笔记。
- `crates/cgear-core/tests/orchestration_v2_wave2.rs`：`item9_provider_switch_clears_native_id_and_injects_context_handoff` 保持不变，仍通过（同时证明陈旧的 `threads.active_provider_thread_id` 不会被跨 provider 传递）。

## 新增回归测试

新增 `crates/cgear-core/tests/a50_resume_handle.rs`，全部用例走真实 `Orchestrator -> EffectWorker(StartTurn) -> ProviderSessionManager::ensure_session -> FakeResumeAdapter`，不手工种恢复 ID：

1. `start_turn_resumes_native_thread_id_not_turn_id_across_recycle_and_restart`：验证 `open_session` 返回的 `native-thread-a-1` 与 `TurnStarted`/`TurnSettled` 的 `native_turn_id` 不同时，live 模式下 `runtime_mode` 变更触发 `RestartAndResume` 与重建 `EffectWorker`（`stopped` 会话）后都传递 `native-thread-a-1`，且 `threads.active_provider_thread_id` 始终为 `None`。
2. `start_turn_resumes_error_session_and_ignores_turn_failed_native_turn_id`：验证 `TurnFailed.native_turn_id` 不污染 `active_provider_thread_id`，以及真实 `open_session` 创建的会话在 `status = 'error'` 时仍按 `driver + instance` 恢复其 `native_thread_id`。
3. `start_turn_isolates_same_driver_instances_and_never_falls_back_to_older_session`：验证同 driver（`Codex`）双实例 `inst-a` -> `inst-b` -> `inst-a` 切换时，不跨实例复用且切回时不回退到更旧的 `inst-a` 会话记录，并注入上下文交接摘要。
4. `start_turn_after_compaction_opens_fresh_session_with_summary`：验证 `ThreadCompact` 关闭旧会话后下一轮传 `native_thread_id: None` 并注入 `[Context summary from previous compaction]`，重启后再下一轮恢复压缩后新建的 `native-compact-2`。
5. `start_turn_does_not_fall_back_on_late_close_or_blank_latest_native_id`：验证旧会话 `s1` 收到带未来时间戳的延迟 `SessionClosed` 时不会压过新会话 `s2`；最新兼容会话返回空白 `native_thread_id`（存为 `None`）时不会回退到更旧的 `s1`。

## 已验证命令与结果

- `cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1`：通过（5/5）
- `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：通过（6/6）
- `cargo test --offline -p cgear-core --test p5_foundation_integration -- --test-threads=1`：通过（3/3）
- `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`：通过（15/15）
- `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`：通过（4/4）
- `cargo test --offline -p cgear-core --test orchestration_v2_alignment -- --test-threads=1`：通过（7/7）
- `cargo test --offline -p cgear-core --test p2b_state_machines -- --test-threads=1`：通过（5/5）
- `cargo test --offline -p cgear-core --test restart_continuation_integration -- --test-threads=1`：通过（8/8）

## 剩余差距

1. **适配器级 `planSelectionTransition` 与选项级分类**：当前仍以 `supports_model_switch_in_session` 布尔值近似，未对齐上游 `ProviderAdapter.planSelectionTransition` 的四类结果（下轮应用/重启续接/带交接新会话/拒绝及原因）。
2. **`nativeThreadRef.strength` 与 `continuationKey` 来源**：当前 `ProviderContinuationIdentity` 硬编码为 `(driver, instance_id)`，未由适配器实例声明共享或自定义 `continuationKey`（如同一账户多实例共享），也未区分 `strong` / `weak` 引用强度。
3. **协议与 schema 中的遗留字段**：`threads.active_provider_thread_id` / `ThreadShell.activeProviderThreadId` 因本轮不改协议与 schema 仍保留且不再由 `native_turn_id` 写入，后续可在协议/schema 清理批次统一移除或重构为明确的只读投影。
4. **损坏原生线程自动重建**：上游 `ProviderTurnStartService` 在 `providerThread.status === "error"` 时对非 live 会话走 `opensFreshSession` 清空损坏的原生 ID；本轮按需求在 `status = 'error'` 时保留恢复尝试，若底层 provider 会话确已失效，仍依赖适配器内部回退逻辑或后续单独对齐坏会话恢复策略。
5. **跨 crate 端到端与 UI/服务验证**：本轮未修改也未运行 `cgear-provider-*`、`cgear-server` 或 NSH UI；真实 CLI（`pi`/`codex`/`agy`）的恢复与重启验收需在独立测试环境补测。

## 集成结果（2026-12-23）

主线 `450f239` 集成 `d87234e`，保留 A56 打开会话前的文件检查。与 A22 一起复跑 Rust 全工作区 124 项通过。隔离 release 进程重启仅验证 Goal 续跑，原生句柄参数通过模拟适配器验证，真实 CLI 仍待验收。
