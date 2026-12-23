# A54 Codex 回退（第 1 批）

## 2026-12-23 主线集成

对照 T3 `739704f1` 的 `CheckpointRollbackService.ts`，接入 [NSH 二次确认](a54-confirm-batch1.md)、共享 Rust 适配器接口、编排器和当前数据库结构。以下独立分支记录保留当时的接线缺口。

- 快照在回合结束时捕获。保留目标轮，按 `provider_turn_bindings.dispatch_order` 验证其后实际派发的轮次。仅恢复最新快照时无需修改原生历史。存在活动运行、待答请求、未完成捕获、归档或交接锁时拒绝。
- 先执行 Git 安全预检。跨轮恢复要求相同实例、可用的 Codex 活动会话和准确的原生线程与轮次。分页核对完整后缀，首次执行时原生历史意外缩短也拒绝。确认原生回退后才恢复文件。
- `checkpoint_recovery` 保存待核对或待恢复文件的边界。回复丢失时仅重试允许原生历史已到达目标。文件失败后重试同一检查点只恢复文件。恢复期间阻止新消息、交接和空闲压缩。跨系统操作无法原子提交，原生结果不明且活动会话丢失时仍可能阻塞，尚无自动重建流程。
- 成功后保留可查时间线，`list_context_items` 过滤已回退运行的条目。命令入口同步提交回执和提示，HTTP 入口沿用原接口。未验证真实 Codex CLI、断电恢复及完整跨进程回退。
- 回归入口为 `cgear-core/tests/a50_resume_handle.rs` 的 `checkpoint_rewind_uses_real_turn_bindings_and_retries_only_the_failed_stage` 和 `cgear-provider-codex/tests/codex_revert_test.rs` 的 `shared_rewind_checks_the_exact_native_suffix_before_mutation`，均在 `crates/` 下。

## 独立分支记录

对照上游 T3 Code `739704f1`（以下简称 `T`）、本地基线 `45e16a4` 与 [review-runtime.md](review-runtime.md#L39)。本批仅修改 `crates/cgear-provider-codex/` 并新增本记录；未修改共享契约 `cgear-contracts`、数据库 `schema.sql`、`cgear-core`、`cgear-server` 或前端 UI，也未触及 `delivery-matrix.md` / `ROADMAP.md`。

## 上游对照

- `T/apps/server/src/provider/CodexThreadRevert.ts`：
  - `revertCodexThread`：按 `sortDirection: "desc"`、`itemsView: "summary"` 分页扫描 `thread/turns/list`，`limit = min(remaining, 100)`，检测重复游标，定位第 `numTurns` 轮作为 `beforeTurnId`，调用 `thread/revert`。
  - `revertCodexThreadAfterTurn`：按 `limit = min(expectedRevertedTurns + 1, 100)` 扫描至 `keptTurnId`，以紧邻其后的较新轮次作为 `beforeTurnId` 回退（容忍未记录的 Codex 中间轮次）；若 `keptTurnId` 已是最新轮次则调用 `thread/read { includeTurns: false }` 幂等返回；若未找到 `keptTurnId` 则拒绝且不调用 `thread/revert`。
  - `revertCodexThreadFromKnownTurns`：按 `limit = 100` 扫描至所有已知原生 turn 均命中或游标耗尽，从命中的最旧已知 turn 作为 `beforeTurnId` 回退；上游在全部未命中时降级为 `thread/read`（本批通过 `MissingKnownTurnsPolicy` 显式区分 `Reject` 与 `ReadOnlyIfAlreadyReverted`）。
- `T/apps/server/src/provider/CodexThreadRevert.test.ts`：跨页边界查找、`kept` 跨页与未记录中间轮次、缺失 `kept` 拒绝、`fromKnownTurns` 重试只读。
- `T/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`：
  - `readCodexThreadHistoryMetadata`（1346–1367）：读取 `thread/read { includeTurns: false }` 的 `historyMode`、`status.type`、`cwd`。
  - `resolveCodexRollbackTurns`（1369–1397）与 `terminalTurnsAfterBoundary`（1254–1266）：校验目标归属与存在性，仅统计终态且具 `nativeTurnRef` 的后续轮次。
  - `rollbackThread`（11163–11360）：拒绝 `historyMode !== "paginated"`、`notLoaded` 时按 `excludeTurns: true` 恢复线程、按 `keptNativeTurnId` 分派 `AfterTurn` 或 `FromKnownTurns`、无任何原生轮次 ID 时明确拒绝。
- `T/packages/effect-codex-app-server/src/_generated/schema.gen.ts`：
  - `V2ThreadRevertParams`（1044–1057）：`{ threadId, beforeTurnId }`；仅修改持久化对话历史，不回退本地文件。
  - `V2ThreadRevertResponse`（17425–17450）：`{ thread, turnsBackwardsCursor?, itemsBackwardsCursor? }`；`thread.turns` 固定为空数组。
  - `V2ThreadHistoryMode`（6443）、`V2ThreadStatus`（6540）：`legacy | paginated` 与 `notLoaded | idle | systemError | active`。
- `T/apps/server/src/orchestration-v2/CheckpointRollbackService.ts`（450–560）：先执行 `session.rollbackThread(...)`，成功后才恢复文件（`checkpoints.restore`），最后在线程命令锁内校验 `activeProviderThreadId` 未变并原子写入回退事件。

## 本地核心 checkpoint 语义核查（只读）

核查范围：`crates/cgear-core/src/orchestrator.rs`（464–505、747–849）、`crates/cgear-core/src/persistence/schema.sql`（73–95、244–256）、`crates/cgear-contracts/src/adapter.rs`。

1. **`runs` 表缺 `native_turn_id` 持久化**：`schema.sql:73` 的 `runs` 表无 `native_turn_id` 列；`orchestrator.rs:2382`、`2771`、`3112` 在消费 `ProviderEvent::TurnStarted / TurnSettled / TurnFailed` 时均丢弃了 `native_turn_id: _`。因此核心当前无法构造精确的 `CodexKnownTurn` 列表。
2. **`execute_checkpoint_rollback` 仅做本地文件回退**：
   - `orchestrator.rs:749–849` 检查活跃 run、目标 run 存在、checkpoint 状态为 `Captured`、`workspace_root` 存在，然后执行 `engine.check_rollback_safety` 与 `engine.rollback`，最后通过 `sink.write_internal_with` 追加一条 `TurnItem::SystemNote`。
   - 未调用任何 provider 原生回退；文件回退后原生 Codex 线程仍保留被回退轮次上下文。
   - 未将后续 runs/turn items 标记为已回退，也未更新 `provider_sessions.native_thread_id` 或会话头状态。
3. **锁与回执时序**：`orchestrator.rs:464` 在 `execute_checkpoint_rollback` 释放 `command_lock` 后再调用 `commit_command_checked`；且 `execute_checkpoint_rollback` 先执行 `engine.rollback` 再写 SQLite `SystemNote`，若 DB 写入失败则文件已被改动。
4. **`open_session` 重启回退隐患**：`crates/cgear-provider-codex/src/adapter.rs:640–664` 在 `thread/resume` 报 rollout 缺失时会静默回退到 `thread/start` 生成新 `native_thread_id`；本批未改动 `open_session`，但新提供的 `rollback_native_thread` 在任何情况下都不会回退到 `thread/start`。

## 本批改动

1. **`crates/cgear-provider-codex/src/revert.rs`（新增）**
   - 明确错误枚举 `CodexRevertError`：`InvalidRequest`、`SessionClosed`、`ThreadBusy`、`ThreadIdMismatch`、`ForeignTurn`、`UnknownTargetTurn`、`TargetTurnIdMismatch`、`MissingNativeTurnIds`、`TurnNotFound`、`UnknownKnownTurns`、`InsufficientTurns`、`UnsupportedHistoryMode`、`ThreadNotLoaded`、`RepeatedCursor`、`InvalidPayload`、`Rpc(CodexRpcError)`。
   - 明确类型：`CodexThreadHistoryMode`、`CodexThreadHistoryMetadata`、`CodexKnownTurnStatus`、`CodexKnownTurn`、`CodexRollbackTarget`、`MissingKnownTurnsPolicy`（默认 `Reject`）、`CodexRollbackThreadInput`、`CodexRevertStrategy`、`CodexRollbackPlan`、`CodexRevertResult`、`CodexRollbackThreadOutput`。
   - 纯规划函数 `resolve_codex_rollback_plan`：
     - 拒绝空 `expected_native_thread_id`、跨线程 `ForeignTurn`、重复 `run_id` / `ordinal` / `native_turn_id`、空 `native_turn_id`、未知目标 `run_id`、目标 `expected_native_turn_id` 不匹配。
     - 拒绝活跃目标轮次或目标后的活跃轮次（`Queued | Running` -> `ThreadBusy`）。
     - 目标有 `native_turn_id` 且后续存在终态原生轮次 -> `AfterTurn`（跳过无原生 ID 的失败轮次计算分页提示 `expected_reverted_turns`）。
     - 目标为 `ThreadStart` 或目标无 `native_turn_id` -> 若后续有原生 ID 则选 `FromKnownTurns`，否则报错 `MissingNativeTurnIds`；若无终态后续轮次则选 `NoOp`。
   - 低层 RPC 函数（直接复用 `CodexRpcConnection::request_with_timeout`）：
     - `read_thread_history_metadata`：校验 `thread/read` 返回的 `thread.id`、`historyMode`、`status.type`、`cwd`。
     - `resume_thread_for_revert`（`pub(crate)`）：仅在 `status=notLoaded` 且调用方显式允许时发送 `thread/resume { excludeTurns: true, ... }`，严格校验返回 `thread.id` 一致，绝不回退 `thread/start`。
     - `revert_codex_thread`：按轮数跨页扫描；`num_turns == 0` 做校验后的 `thread/read` no-op；历史轮次不足时明确拒绝 `InsufficientTurns`（不静默少回退）；检测重复游标、重复 turn ID 及分页上限（1024 页）。
     - `revert_codex_thread_after_turn`：按 `kept_turn_id` 跨页查找；已为最新时做校验后的 `thread/read` no-op；缺失时明确拒绝 `TurnNotFound` 且不发 `thread/revert`。
     - `revert_codex_thread_from_known_turns`：拒绝空列表；按 `MissingKnownTurnsPolicy` 处理全部未命中（默认 `Reject`）；返回 `matched_known_turn_ids`、`missing_known_turn_ids` 及含未记录新轮次的实际 `reverted_turn_count`。
   - 所有 `thread/read`、`thread/resume`、`thread/revert` 均校验返回 `thread.id == expected_thread_id`；`thread/revert` 额外校验 `thread.turns` 若存在则必须为空数组或 `null`。

2. **`crates/cgear-provider-codex/src/adapter.rs`**
   - `SessionState` 新增 `rollback_in_flight: Arc<AtomicBool>` 与可取消安全的 `RollbackInFlightGuard`（`Drop` 复位）。
   - `start_turn` 在持锁检查时若 `rollback_in_flight` 为真则返回 `TurnStartFailed`，防止与回退竞态。
   - 新增 `CodexProviderAdapter::rollback_native_thread(&self, input: CodexRollbackThreadInput) -> Result<CodexRollbackThreadOutput, CodexRevertError>`：
     - 不修改共享 `ProviderAdapter` trait。
     - 在会话锁内校验未关闭、`thread_id` 与 `expected_native_thread_id` 一致、无 `active_turn`、无 `pending_requests`、无并发 rollback，并原子置位 `rollback_in_flight`。
     - 总是先调用 `thread/read` 核对线程身份与空闲状态（包括 `NoOp`）。
     - 实际回退前强制要求 `historyMode == Paginated`；`notLoaded` 且未允许恢复时拒绝 `ThreadNotLoaded`，允许时按 `excludeTurns: true` 恢复并复核身份、`status != active`、`loaded` 与 `historyMode`。

3. **`crates/cgear-provider-codex/src/lib.rs`**
   - 声明并重导出 `revert` 模块公开类型与函数。

4. **`crates/cgear-provider-codex/tests/codex_revert_test.rs`（新增）**
   - 仅使用隔离临时目录与假 Python `codex app-server`，覆盖：
     - `resolve_plan_validates_turns_and_selects_strategy`：跨线程 turn、未知目标、目标 native ID 错配、重复 native ID、目标后活跃轮次、缺失原生 ID、跳过无原生 ID 失败轮次、`ThreadStart` 策略。
     - `low_level_revert_by_count_pages_and_guards`：跨页定位、`InsufficientTurns` 拒绝不发 `thread/revert`、重复游标、重复 turn ID。
     - `low_level_revert_after_turn_handles_pages_noop_missing_and_identity`：跨页与未记录中间轮次、最新轮次幂等 no-op、缺失 `kept` 拒绝、`thread/revert` 返回错配 `thread.id` 拒绝、非空 `thread.turns` 拒绝。
     - `low_level_revert_from_known_turns_and_missing_policy`：跨页回退与部分命中审计字段、空输入拒绝、全未命中时 `Reject` vs `ReadOnlyIfAlreadyReverted`。
     - `adapter_rollback_native_thread_happy_path_and_resume`：已加载分页线程回退、`notLoaded` 拒绝与显式 `resume_if_not_loaded` 恢复（`excludeTurns: true`）、`thread/resume` 返回错配 `thread.id` 拒绝且不发 `thread/revert`。
     - `adapter_rollback_rejects_legacy_busy_mismatch_and_remote_errors`：`legacy` 历史模式拒绝、`thread/read` 返回 `active` 拒绝、会话 `native_thread_id` 错配、活跃 turn 拒绝、远端 JSON-RPC 错误原样透传、`NoOp` 仍核对 `thread/read` 身份、已关闭会话拒绝。
     - `adapter_rollback_in_flight_blocks_concurrent_start_and_rollback_then_releases`：回退阻塞在 `thread/read` 期间并发 `rollback_native_thread` 与 `start_turn` 均被拒绝，结束后 `start_turn` 恢复可用。

## 给协调者的接线接口、前置条件与失败一致性要求

1. **需协调者补充的共享变更**：
   - `crates/cgear-core/src/persistence/schema.sql`：`runs` 表增加 `native_turn_id TEXT`（及可选 `rolled_back_at` / 状态或回退标记，按现有“仅支持当前 schema”原则直接改 `schema.sql` 并同步本地开发 DB）。
   - `crates/cgear-core/src/orchestrator.rs`：在 `TurnStarted` / `TurnSettled` / `TurnFailed` 事件处理中持久化 `native_turn_id`（当前 2382/2771/3112 行直接丢弃）。
   - `crates/cgear-contracts/src/adapter.rs`：`ProviderAdapter` 若需统一多服务商回退接口，可参考 `CodexRollbackThreadInput` / `CodexRollbackThreadOutput` / `CodexRevertError` 设计 `rollback_thread` 与能力位（如 `can_rollback_conversation`）。
   - 若要区分重启后 `open_session` 是否因 rollout 缺失新建了原生线程，需协调者决定是在 `open_session` 返回结构中显式标记 `resumed_as_new_thread` 还是在核心对比请求与返回的 `native_thread_id`。
2. **接线前置条件**：
   - 调用 `rollback_native_thread` 前，编排层必须持有线程命令锁，确认无活跃 run、无待处理审批/问答请求、并确认目标 `run_id` 及其之后待回退的轮次属于同一 `thread_id` 且无 `Queued | Running` 状态提交到 Codex。
   - 若重启后 `native_thread_id` 发生变化，严禁将旧 `native_thread_id` 或旧 `known_turns` 传入新线程。
   - 仅在 `resume_if_not_loaded: true` 且 `resume_cwd` / `resume_model` / `resume_runtime_mode` 来自该线程已保存的设置时恢复 `notLoaded` 线程。
3. **失败一致性要求（对齐上游 `CheckpointRollbackService.ts`）**：
   - **顺序**：`check_rollback_safety`（只读） -> `adapter.rollback_native_thread`（原生历史回退） -> `engine.rollback`（工作区文件恢复） -> 同一事务写入 SQLite（标记回退轮次/系统记录、更新会话头元数据）。
   - **阻止部分恢复**：原生回退失败（未知目标、忙碌、`legacy`、身份错配、`ThreadNotLoaded`、远端错误）时必须**立即中止**，不得调用 `engine.rollback` 也不得修改 DB 投影或宣称回退成功。
   - **幂等重试**：使用 `AfterTurn` 策略时，若原生回退成功但后续文件恢复或 DB 写入失败，重试时 `kept_native_turn_id` 已为最新，会走 `thread/read` 幂等 no-op；使用 `FromKnownTurns` 时，仅应在确认属于“已部分回退的重试”场景下显式传 `MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted`，首次回退必须使用 `Reject`。
   - **未覆盖的跨进程边界**：子代理（subagent）终止与后台 unified-exec 终端终止尚未在 `cgear-provider-codex` 跟踪；若后续 Codex 支持在该会话内派生独立原生子代理线程，接线时需先中断关联子代理再执行回退（参照 `T/CodexAdapter.ts:11195–11294`）。

## 验证命令与结果

- `cargo test --offline -p cgear-provider-codex --test codex_revert_test -- --test-threads=1`
  - 结果：通过（`7 passed; 0 failed; 0 ignored`；零编译警告）。
- `cargo test --offline -p cgear-provider-codex --test codex_adapter_test -- --test-threads=1`
  - 结果：通过（`9 passed; 0 failed; 1 ignored`，忽略项为需真实 `codex` CLI 的 `real_codex_probe_status_and_list_models`）。
- `cargo test --offline -p cgear-provider-codex --test codex_mcp_elicitation_test -- --test-threads=1`
  - 结果：通过（`5 passed; 0 failed; 0 ignored`）。

## 未覆盖项与剩余依赖

- 未运行 `cgear-core` / `cgear-server` / NSH UI 端到端回退测试，也未触及 `src/` 或其他 crate。
- 未连接真实 `codex` CLI 验证线上 `thread/read`、`thread/turns/list`、`thread/revert` 的实际返回格式与错误码。
- 未在测试中单独构造“无活跃 turn 但仍有 `pending_requests`”的场景（该分支已在 `adapter.rs` 检查，但在正常生命周期中 pending 请求随活跃 turn 结算而清空）。
- 待协调者接线：`schema.sql` `runs.native_turn_id`、`orchestrator.rs` 事件持久化与 `execute_checkpoint_rollback` 事务一致性、`ProviderAdapter` 契约与能力位、`delivery-matrix.md` / `ROADMAP.md` 状态更新。
