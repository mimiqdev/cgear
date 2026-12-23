# A50 会话切换第 1 批：单次决策与并发重建隔离（`cgear-core`）

- 日期：2026-12-23
- 基线：`37b111b`（独立工作树分支 `mmq/076a72d6`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A50 会话切换
- 审计来源：[review-runtime.md](review-runtime.md#L35)、[a50-resume.md](a50-resume.md)、[a43-batch1.md](a43-batch1.md)、[a52-batch1.md](a52-batch1.md)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts:decideProviderSessionTransition`（五分支切换策略与拒绝语义）
  - `apps/server/src/orchestration-v2/ProviderSwitchService.ts:ProviderSwitchServiceV2.plan`（优先以实际存活会话及其协商能力做判定）
  - `packages/provider-core/src/server/selectionTransition.ts:ProviderSelectionTransitionPlan`、`acpSelectionTransition`、`turnScopedSelectionTransition`（四类选择变更计划接口）
  - `packages/provider-core/src/server/driver.ts:ProviderContinuationIdentity`、`defaultProviderContinuationIdentity`（驱动派生的 `continuationKey`）
- 本批改动范围（未修改共享契约、`schema.sql`、其他 crate、NSH 前端或路线图）：
  - `crates/cgear-core/src/effect_worker.rs`
  - `crates/cgear-core/src/lib.rs`（导出 `SessionAcquisition`）
  - `crates/cgear-core/tests/a50_transition_batch1.rs`（新增独立测试）
  - `docs/t3/audit/a50-transition-batch1.md`（本记录）

## 根因与修复

### 旧行为（问题）

1. **`StartTurn` 与 `ensure_session` 两次独立判定**：
   - `execute_effect(OutboxEffect::StartTurn)` 先读数据库 `get_latest_provider_session` 和 `registry.get`，并用**目标适配器**的 `supports_model_switch_in_session` 调用 `decide_session_transition`，据此决定是否注入 `[Context handoff ...]` 与 `resume_native_thread_id`。
   - 随后 `ProviderSessionManager::ensure_session` 第二次调用 `registry.get`，在锁内改用**内存存活会话 `ActiveSession`** 及其**旧适配器**能力再调用一次 `decide_session_transition`，且无法把最终决策回传给 `StartTurn`，导致提示词注入、恢复句柄、会话复用与实际执行可能分叉（A52 刷新前后能力变化尤为明显）。
2. **压缩后存活会话尚未关闭的竞态**：
   - `apply_compaction` 将 `CloseSession` 投入 Control 通道异步执行；若下一轮 `StartTurn` 先于 `CloseSession` 抵达，`ensure_session` 看到仍存活的压缩前会话会直接走 `Reuse`，把压缩摘要发送进旧会话而非开启新会话。
3. **并发 `open_session` 竞态盲目采纳赢家**：
   - `ensure_session` 在 `open_session` 返回后重新加锁，只要 `map.get(thread_id)` 为 `Some(existing)` 就直接关闭自己的会话并返回 `existing`，未核对 `existing` 的 `driver`、`provider_instance_id`、`model_selection`、`runtime_mode`、`cwd` 或是否强制新建（压缩），可能向调用方返回其他实例或过期选择的会话。
4. **`SwitchModelInSession` 落库与内存顺序**：
   - 旧实现先改内存 `model_selection` 再 `let _ = db.transaction(...)` 忽略落库错误，DB 失败时会造成内存与 SQLite 状态不一致。

### 新行为

1. **单次决策入口（`ensure_session_for_turn` + `ensure_session_internal`）**：
   - `StartTurn` 仅调用一次 `registry.get(&run.provider_instance_id)` 获取目标快照 `target_registered`，并透传给 `ProviderSessionManager::ensure_session_for_turn`；不再在 `StartTurn` 内调用 `decide_session_transition` 或 `resolve_resume_native_thread_id`。
   - `ensure_session_for_turn` 与既有 `ensure_session`（签名保持不变，兼容直接调用方）共用 `ensure_session_internal`。
   - 在 `self.sessions` 锁内一次性完成：线程可接受校验（A43）、`run` 非终态校验（`turn_context` 场景）、待消费压缩笔记读取、`live` 存活会话存在时以 `ActiveSession`（含新记录的 `native_thread_id`）及旧会话持有适配器能力为权威状态；无存活会话时才在锁内读取 `get_latest_provider_session`（消除 TOCTOU）并使用单次捕获的 `target_registered` 能力。
   - `decide_session_transition` 在整条 `StartTurn` 链路中只执行一次；返回值 `SessionAcquisition` 直接驱动 `StartTurn` 构造 `[Context handoff ...]`、`[Forked conversation history]` 或 `[Context summary from previous compaction]`，并保证 `start_turn` 使用同一 `adapter` 快照。
   - `ActiveSession` 新增归一化后的 `native_thread_id: Option<String>`，抽离 `normalize_native_thread_id` 与 `resolve_resume_native_thread_id_from_parts`，保留空白过滤与不回退旧会话语义（A50）。
2. **压缩期间强制新建会话**：
   - `has_pending_compaction` 为 `true` 时，即便压缩前会话仍在 `self.sessions` 存活，也不走 `Reuse` 或 `SwitchModelInSession`，而是先释放锁关闭旧会话，再以 `native_thread_id = None` 开启新会话，并保留 `is_provider_switch = false` 以便注入 `[Context summary from previous compaction]`。
3. **并发重建防误用**：
   - `open_session` 返回后重新加锁发现并发赢家 `existing` 时，仅在 `!has_pending_compaction`、`stale_session_id != Some(existing.session_id)` 且 `active_session_matches_request`（精确匹配 `driver`、`provider_instance_id`、`model_selection`（选项顺序无关）、`runtime_mode`、`cwd`）时关闭自身重复会话并采纳赢家。
   - 否则关闭自身新开会话（无泄漏）、保留赢家不被覆盖，并返回明确冲突错误（`"concurrent session transition replaced session for thread ..."`），杜绝误用其他实例、过期选择或未知时序的压缩前会话。
4. **`SwitchModelInSession` 一致性与 A52/A43 语义保留**：
   - `SwitchModelInSession` 改为先持久化 `update_provider_session_model` 并在失败时传播错误，成功后才更新内存 `model_selection`。
   - `Reuse` 与 `SwitchModelInSession` 始终返回旧会话持有的 `Arc<dyn ProviderAdapter>`（A52）。
   - `Reject` 在移除或关闭旧存活会话之前返回，不误杀健康旧会话。
   - 关闭旧会话、`open_session` 均在 `self.sessions` 锁外执行；打开后入库前重检线程未删除/未归档（A43）以及 `run` 未进入终态（若已终态则关闭新会话并返回 `Ok(None)`，避免误报 `TurnFailed`）。
   - 锁顺序保持 `self.sessions` -> `orchestrator.db()`，无锁反转。

## 跨模块兼容核对

- **A50（`a50_resume_handle.rs`）**：原生句柄来自 `provider_sessions.native_thread_id` / `ActiveSession.native_thread_id`（非 `native_turn_id`），`error` 状态会话恢复、同驱动多实例隔离、压缩摘要新会话、延迟 `SessionClosed` 与空白句柄不回退全部保持通过。
- **A43（`a43_thread_lifecycle.rs`）**：删除/归档期间释放 `self.sessions` 锁防死锁、打开在途被删/归档时关闭迟到会话不泄漏、归档跳过排队 `StartTurn` 不报 `TurnFailed` 全部保持通过。
- **A52（旧会话持有适配器）**：`Registry` 刷新替换后，`Reuse` 与 `SwitchModelInSession` 均保留旧会话持有的 `v1` 适配器与能力；需重启（如 `runtime_mode` 变更或 `v1` 不支持会话内切模型）时关闭 `v1` 并用单次捕获的 `v2` 打开新会话并继承原生句柄。
- **直接调用方兼容**：`ProviderSessionManager::ensure_session` 签名未改；`item11_session_manager_recycles_on_runtime_mode_or_cwd_change` 中调用方传入的 `input.native_thread_id` 在 `RestartAndResume` 时仍保留，在 `CreateWithHandoff` 时清空。

## 验证命令与结果

- `cargo test --offline -p cgear-core --test a50_transition_batch1 -- --test-threads=1`：`8 passed; 0 failed`（0.18s）
  - `single_decision_uses_live_session_capabilities_across_a52_refresh`（覆盖 `v1=true/v2=false` 与 `v1=false/v2=true` 两向刷新）
  - `start_turn_keeps_held_adapter_on_reuse_after_a52_refresh`
  - `pending_compaction_forces_fresh_session_even_when_pre_compaction_session_is_live`
  - `concurrent_ensure_session_never_adopts_different_instance_or_stale_selection`（覆盖跨实例、过期选择、完全相同目标采纳三子场景）
  - `concurrent_compaction_turn_does_not_adopt_racing_session`
  - `unavailable_target_rejects_without_closing_live_session`
  - `ensure_session_for_turn_uses_single_registry_snapshot_and_skips_terminal_run`
  - `switch_model_in_session_persists_db_and_keeps_native_handle`
- `cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1`：`5 passed; 0 failed`（0.35s）
- `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`：`11 passed; 0 failed`（0.17s）
- `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：`6 passed; 0 failed`（7.38s）
- `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`：`15 passed; 0 failed`（0.23s）
- `cargo test --offline -p cgear-core --test orchestration_v2_alignment -- --test-threads=1`：`7 passed; 0 failed`（0.29s）
- `cargo test --offline -p cgear-core --test restart_continuation_integration -- --test-threads=1`：`8 passed; 0 failed`（0.29s）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 全部测试仅使用内存 SQLite 与模拟适配器；未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

## 未覆盖项与后续接口建议（需协调者统一处理）

本批在不修改 `cgear-contracts` / `schema.sql` / `cgear-provider-*` 的前提下完成单次决策与并发隔离。对齐上游完整 A50 仍需以下跨 crate 接口：

1. **适配器级四类 `planSelectionTransition`（建议置于 `crates/cgear-contracts/src/adapter.rs`）**：
   - 新增枚举：
     ```rust
     #[derive(Debug, Clone, PartialEq, Eq)]
     pub enum ProviderSelectionTransitionPlan {
         ApplyOnNextTurn,
         RestartSession,
         CreateWithHandoff,
         Reject { reason: String },
     }
     ```
   - 在 `ProviderAdapter` 上新增默认或显式方法 `plan_selection_transition(&self, current: &ModelSelection, target: &ModelSelection, session_capabilities: &ProviderCapabilities) -> ProviderSelectionTransitionPlan`（默认可先按 `session_capabilities.sessions.supports_model_switch_in_session` 映射或按上游 `decideProviderSessionTransition` 在未分类时返回 `Reject`）。
   - 各适配器（`cgear-provider-pi`、`cgear-provider-codex`、`cgear-provider-antigravity`）分别实现 `turn_scoped` / `acp` 分类规则。
   - `cgear-core::effect_worker::ProviderSessionTransitionInput` 对应增加 `selection_transition: Option<ProviderSelectionTransitionPlan>`，并在同实例 `selection_changed` 时严格对齐上游四类分支与 `None -> Reject` 规则。
2. **驱动派生 `continuation_key`（建议置于 `crates/cgear-contracts/src/adapter.rs`）**：
   - 在 `ProviderAdapter` 上新增 `fn continuation_identity(&self) -> ProviderContinuationIdentity`（或 `fn continuation_key(&self) -> String`，默认返回 `format!("{:?}:instance:{}", self.driver(), self.instance_id())` 风格）。
   - 使同一账户/配置目录（如 Codex home 或共享凭据组）可声明一致的 `continuation_key`，而不同账号/隔离实例即使同 driver 也严格隔离。
   - 在 `provider_sessions` 表（`schema.sql`）或 `ProviderSessionRecord` 中可选持久化 `continuation_key` 与协商后的会话能力快照，以便重启后仍可按当时身份与能力准确判定 `CreateWithHandoff` / `RestartAndResume` / `Reject`。
3. **本批其他未覆盖项**：
   - 未触及 `cgear-server` / `cgear-provider-*` / NSH 前端，未跑全工作区测试及真实 CLI（`pi`/`codex`/`agy`）端到端验收。
   - 并发冲突返回错误后暂未在 `OutboxEffect` 层自动重试；若协调者后续希望冲突时重新入队，需结合 A45 队列与幂等策略统筹。

## 主线集成（2026-12-23）

新增归属校验。排队运行即使尚未终结，也必须等到成为当前线程的 active_run_id 才能请求会话。跨线程运行、请求线程与目标不一致、目标适配器与模型实例不一致均无法借用会话。覆盖排队和其他线程运行不打开会话，以及错误请求不产生副作用。9 项切换回归包含在 105 项核心测试中。显式适配器选择计划及跨实例兼容键仍待实现。
