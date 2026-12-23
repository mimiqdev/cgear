# A45 消息调度第 1 批：转引导选择校验、排队不污染活动线程与出队一致性（`cgear-core`）

## 2026-12-23 主线集成校正

活动轮引导只接受文本。若队列项有附件，服务端在取消之前拒绝转引导并保留原队列项。更新 phase2_resilience，验证显式移除附件后才可转引导。客户端也阻止带附件直接引导并提示改用队列。跟随线程选择的持久化仍待共享契约。

## 独立分支原始记录

以下保留集成前的验证范围与当时结论。

- 日期：2026-12-23
- 基线：`233e687`（独立工作树分支 `mmq/22001297`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A45 消息调度
- 审计来源：[review-runtime.md](review-runtime.md#L30)、[architecture.md](../architecture.md#会话恢复与排队选择2026-12-23-设计复核)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/Orchestrator.ts:queuedRunModelSelection` / `followsCurrentConversation`（`:1251-1275`）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:dispatchSteerIntoRun`（`:7701-7960`，目标运行状态校验、`selectionChanged`/`providerInstanceChanged` 与 `planSelectionTransition` 拒绝语义）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:dispatchQueuedMessagePromoteToSteer`（`:14119-14445`，先校验目标、命令与选择再取消排队）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:dispatchQueuedRunEdit`（`:14655-14815`）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:dispatchQueuedRunReorder` / `dispatchQueuedRunCancel`（`:14447-14650`）
  - `apps/server/src/orchestration-v2/Orchestrator.ts:9509-9519`（排队消息的显式选择仅在其运行启动时生效，不覆盖活动线程）
- 本批改动范围（未改共享契约、`schema.sql`、路线图、`effect_worker.rs`、`cgear-provider-*` 或 NSH 前端）：
  - `crates/cgear-core/src/orchestrator.rs`（队列相关路径）
  - `crates/cgear-core/tests/a45_queue_batch1.rs`（新增独立测试）
  - `docs/t3/audit/a45-batch1.md`（本记录）

## 根因与本批改动

### 1. `RunPromoteQueuedToSteer`：取消排队前校验目标、命令与显式选择

- **旧问题**：
  - `OutboxEffect::SteerTurn` 仅携带 `{ session_id, thread_id, run_id, text }`，不支持切换 provider 实例、模型或选项。旧实现未比较排队运行与活动运行/活动会话的选择，直接取消排队运行并发送 `SteerTurn`，导致显式 `provider_instance_id`、`model` 或 `options` 静默丢失，误用旧会话执行。
  - 旧实现先构造 `queued_run.status = Cancelled` 事件再检查活动目标与会话。
  - 目标运行仍为 `Queued`（尚未收到 `TurnStarted`）时，`status.is_active()` 为真，若已有旧会话则可能把引导误注入未启动的目标轮。
  - 缺少 `UserMessage` 时静默使用空字符串 `unwrap_or_default()`；排队中的 `/compact`、`/goal` 命令会作为普通文本被注入活动轮。
  - 线程变空闲时的回退分支取消原 `queued_run` 后新建第二个 `RunRecord` 和重复 `UserMessage`，且未同步 `thread.model_selection`/`thread.provider_instance_id`，也未按父线程和原运行收敛 `runtime_mode`。
- **新行为**：
  - 新增 `validate_queued_steer_selection`，复用 `crate::effect_worker::model_selections_equal`（顺序无关选项比较）：在取消排队前同时核对 `queued_run`、`target_run` 与活动 `provider_sessions` 记录（若存在 `session.model_selection`）的 `provider_instance_id`、`model` 与 `options`；同时核对 `target_run.provider_instance_id == session.provider_instance_id` 及 `queued_run.provider_instance_id == queued_run.model_selection.instance_id`。任一不匹配即返回 `CommandDecision::Reject`，不发出取消事件、不产生副作用，保留 `status = Queued`、`queue_order`、选择快照与附件。
  - 取消前额外校验：存在 `UserMessage` 正文；`target_run.status == RunStatus::Running`（`Queued` 目标拒绝并提示尚未运行）；无活动会话时拒绝并保留队列；无附件的 `/compact` 与 `/goal` 命令在活动轮存在时拒绝并保留队列；`thread.active_run_id` 缺失但存在其他 `Running` 运行时仍视为有活动目标，避免并发启动第二轮。
  - 空闲回退分支改为直接启动原 `queued_run`：保留原 `run_id`、单条 `UserMessage`、附件与显式选择，清理 `queue_order = None`，同步 `thread.model_selection` / `thread.provider_instance_id` / 收敛后的 `runtime_mode`。
  - 同一 `command_id` 重试（接受或拒绝、引导或空闲直启）均由 `EventSink::commit_command_with` 幂等重放；新 `command_id` 重试已提升或已取消的运行会拒绝。

### 2. `RunSendMessage` 排队时不覆盖活动线程选择

- **旧问题**：`has_active && queue_if_running` 入队时无条件用排队消息的 `model_selection` / `provider_instance_id` / `runtime_mode` 覆盖 `thread`，并清空 `thread.last_error`。这会污染仍在执行的活动轮，并导致随后省略 `model_selection` 的排队消息误继承前一条排队消息的显式覆盖。
- **新行为**：仅在 `!has_active`（立即启动）时更新 `thread.model_selection`、`thread.provider_instance_id`、`thread.runtime_mode` 与 `thread.last_error = None`；排队时仅记录在 `RunRecord` 快照上，并更新 `latest_run_id`、`latest_message_preview`、`item_count`、`updated_at`。

### 3. 出队与取消状态一致性（`RunStartQueued`、`QueueResume`、`TurnSettled`、`RunCancelQueued`）

- 新增 `effective_queued_runtime_mode`，在 `TurnSettled`、`RunStartQueued`、`QueueResume` 及 `RunPromoteQueuedToSteer` 空闲直启路径上统一按 `max_mode` -> `thread.runtime_mode` -> `parent.runtime_mode`（如为子线程）-> `queued_run.runtime_mode` 收敛权限，避免排队后调低权限被绕过。
- `TurnSettled`、`RunStartQueued`、`QueueResume` 启动排队运行时统一清除 `queue_order = None` 并同步 `thread.model_selection` / `thread.provider_instance_id` / `thread.runtime_mode`（`TurnSettled` 同时调用 `ProjectionStore::upsert_run` 持久化）。
- `RunStartQueued`、`QueueResume` 增加缺失 `UserMessage` 校验、`provider_instance_id == model_selection.instance_id` 校验及 `ThreadStatus::WaitingApproval` 活跃判断；`RunCancelQueued` 清除 `run.queue_order = None`。
- `RunEditQueued` 既有校验核对：空文本/活动/非排队/归档/交接锁定/栅栏拒绝，单改文本保留 `model_selection`、`provider_instance_id`、`attachments` 与 `queue_order`，`attachments: Some(...)` 替换附件，回执幂等重放。

### 4. A43 / A50 兼容核对

- A43：归档线程仍拒绝全部排队写操作；删除/归档顺序、迟到事件防护和 MCP 凭据撤销逻辑未改动。
- A50：排队运行启动后仍交由 `effect_worker::ensure_session_for_turn` 执行单次决策，跨实例切换照常生成 `[Context handoff from previous provider session]`，且 `model_selection` 精确透传至适配器。

## 验证命令与结果

全部测试仅使用内存 SQLite 与模拟适配器，未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

- `cargo test --offline -p cgear-core --test a45_queue_batch1 -- --test-threads=1`：`6 passed; 0 failed`（0.21s）
  - `queue_send_with_explicit_selection_does_not_clobber_active_thread_selection`
  - `promote_to_steer_rejects_mismatched_provider_model_or_options_and_preserves_queue`
  - `promote_to_steer_rejects_on_divergent_session_selection_not_running_target_or_command`
  - `promote_to_steer_on_idle_starts_queued_run_directly_without_duplication`
  - `edit_cancel_start_and_resume_preserve_invariants_and_idempotency`
  - `start_queued_syncs_selection_clears_queue_order_and_rejects_missing_message`
- `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`：`15 passed; 0 failed`（0.23s）
- `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`：`11 passed; 0 failed`（0.16s）
- `cargo test --offline -p cgear-core --test a50_transition_batch1 -- --test-threads=1`：`9 passed; 0 failed`（0.19s）
- `cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1`：`5 passed; 0 failed`（0.35s）
- `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：`6 passed; 0 failed`（7.38s）
- `cargo test --offline -p cgear-core --test orchestration_v2_alignment -- --test-threads=1`：`7 passed; 0 failed`（0.29s）
- `cargo test --offline -p cgear-core --test restart_continuation_integration -- --test-threads=1`：`8 passed; 0 failed`（0.30s）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

## 未覆盖项与剩余协议依赖（需协调者统一处理）

本批在不修改 `cgear-contracts`、`schema.sql`、`src/contracts.ts`、`cgear-core/src/effect_worker.rs` 与 NSH 前端的约束下完成核心防护。对齐上游完整 A45 仍需以下跨模块变更：

1. **跟随线程 vs 显式选择的持久化语义（协议依赖）**：
   - `RunRecord` / `TurnItem::UserMessage` / `schema.sql` 目前没有 `follows_thread_selection: bool` 字段；入队时省略 `model_selection` 的普通排队消息目前仍复制当时的 `thread.model_selection` 快照，之后在排队期间通过 `ThreadUpdate` 修改线程模型时，该消息不会动态跟随新选择，重启后也无法区分“显式指定当前模型”与“跟随线程选择”。
   - 需协调者同步更新 `cgear-contracts`、`schema.sql`、`projection.rs`、`src/contracts.ts` 与客户端发送/编辑逻辑：
     - 普通入队省略 `model_selection` 时记录 `follows_thread_selection = true`；
     - 启动或转引导前按 `follows_thread_selection` 解析有效 `ModelSelection`（跟随线程当前值 vs 固定快照）；
     - `RunEditQueued` 增加可选 `model_selection: Option<ModelSelection>`，仅改文本保留原跟随模式，显式改模型后固定并清除 `follows_thread_selection`。
2. **转引导携带选择与附件（`OutboxEffect::SteerTurn` / `ProviderSteerTurnInput`）**：
   - 当前 `SteerTurn` 与 `ProviderSteerTurnInput` 不含 `model_selection` 与 `attachments`（`phase2_resilience::queued_run_edit_reorder_and_promote_to_steer` 依赖带附件消息可接受转引导，本批未拒绝非空附件转引导）。若需在转引导时应用同会话切换（如 A50 的 `planSelectionTransition` `ApplyOnNextTurn`/`RestartSession`）或真正传递附件，需扩展共享契约与各适配器。
3. **自动完成运行保护与队列顺序契约**：
   - 上游以 `delegatedCompletion` / `notification` 标记自动唤醒消息并禁止编辑、重排与提升；当前 schema 未持久化该标记。
   - 重排命令当前仍为完整 `run_ids`（上游为 `runId/beforeRunId` 增量与 `queuePosition`）。
4. **其他未覆盖观察项**：
   - `RunSendMessage` 在存在活动轮时仍会立即执行 `/compact` 与 `/goal`，未将其入队；本批测试中直接写入排队记录以验证 `RunPromoteQueuedToSteer` 拒绝命令转引导。
   - `dispatch_with_origin` 中 `RunEditQueued` 附件卸载先于回执幂等检查执行（位于队列事务之外，未在本批改动）。
   - `edit_cancel_start_and_resume_preserve_invariants_and_idempotency` 观察到跨实例 handoff 摘要中仍包含已取消排队运行 `q2 initial` 的用户消息文本（`format_portable_context_digest` 未过滤已取消运行的条目，属 `effect_worker.rs`/handoff 范围，未在本批改动）。
   - `queue_held` 仍仅覆盖中断场景，未接入停用 provider、额度暂停、工作树准备中等完整原因集合；未跑 `cgear-core` 全量其余测试、其他 crate 测试、NSH 检查及真实 CLI（`pi`/`codex`/`agy`）端到端验收。
