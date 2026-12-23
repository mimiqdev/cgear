# 阶段 1：审批投递失败一致性与有条件显式重试（第 1 批）

**2026-12-23 主线更新**　派发前若数据库无活动会话，直接拒绝并保留待答请求。若数据库仍有活动记录而内存会话已丢失，出箱投递失败并取消该请求。两种情况已在 phase1_approval_race 中分别断言。

- 日期：2026-12-23
- 基线：`fc459e1`（独立工作树分支 `mmq/0416318a`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · 针对 `docs/t3/audit/phase1-approval-batch1.md` 第 3 个实测差距（provider 投递失败与无活动会话假成功）
- 范围限制：仅修改 `crates/cgear-core/src/effect_worker.rs`（`OutboxEffect::RespondRuntimeRequest` 分支）、`crates/cgear-core/src/orchestrator.rs`（新增 `record_runtime_request_delivery_failure` 方法）、`crates/cgear-server/tests/phase1_approval_race.rs`（实际路径位于 `cgear-server`，仅调整 `FailingRespondAdapter` 与 provider 失败相关测试）及本审计记录。未修改 command receipt、权限、重启、委派逻辑、共享契约、`schema.sql`、跨组接口、路线图或其他任务文件。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）：
  - `T/apps/server/src/orchestration-v2/EffectWorker.ts:536-570`：`runtime-request.respond` 最终投递失败后派发 `runtime-request.delivery.fail`（记录失败时若自身出错仅记警告，不吞没原投递错误）。
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:939-940`、`14020-14075`：`dispatchRuntimeRequestDeliveryFail` 对未删除线程写入确定性 ID `turn-item:runtime-request-delivery-failure:${requestId}` 的失败条目。
- 本地基线 `fc459e1`：
  - `docs/t3/audit/review-runtime.md#L18`（A18 配对授权）、`#L27`（A42 线程状态同步）、`docs/t3/audit/review-ui.md#L48`（A36 审批）。
  - `docs/t3/audit/phase1-approval-batch1.md` 第 3 个实测差距：`RespondRuntimeRequest` 在 `session_manager.get_active(thread_id)` 为 `None` 时静默返回 `Ok(EffectOutcome::Completed)`；在 `adapter.respond_to_request` 拒收后仅把 `effect_outbox` 标为 `failed`，但请求停留在 `approved`、`thread.pending_request_count == 0`、`thread.last_error == None`，且新 `commandId` 重试被拒。
  - 本地三个真实适配器（`cgear-provider-pi/src/adapter.rs:982-1040`、`cgear-provider-codex/src/adapter.rs:941-990`、`cgear-provider-antigravity/src/adapter.rs:1583-1635`）均在发送前从 `pending_requests` 移除请求；缺失请求时返回 `RequestResponseFailed("no pending ...")`，会话关闭时返回 `SessionClosed`。
- 语义说明：上游在投递失败后保留已记录答案并仅展示错误条目；本批在不改动 `RuntimeRequestRespond` 命令、契约与 schema 的前提下，按任务要求实现有条件显式重试：仅当错误可重试、同一活动会话仍在线且线程/运行仍处于活动状态时将请求回退为 `pending` 并恢复 `waiting_approval`（允许新 `commandId` 显式重试）；其余情况收敛为 `cancelled`，严禁静默自动重发，严禁复活终态或已归档线程。

## 改动摘要

1. `crates/cgear-core/src/effect_worker.rs`（`OutboxEffect::RespondRuntimeRequest` 分支）：
   - `session_manager.get_active(thread_id)` 返回 `None` 时不再返回 `Ok(EffectOutcome::Completed)`，改为记录不可重试投递失败并返回 `Err`，使 `effect_outbox` 结算为 `failed`（`attempt_count = 1`，无自动重发）。
   - 活动内存会话 `active_session_id` 与 outbox 记录的 `session_id` 不一致时，拒绝跨会话误投递，按不可重试失败记录并返回 `Err`。
   - `adapter.respond_to_request` 拒收时，将 `SessionClosed` 以及错误消息含 `no pending`、`unsupported`、`not found`、`already resolved`、`session closed` 的 `RequestResponseFailed` 归为不可重试，其余错误视为可重试，并重新校验同一 `session_id` 是否仍活跃，随后调用 `Orchestrator::record_runtime_request_delivery_failure` 并返回原错误。
   - 失败记录自身若报错仅记 `warn!`，仍返回原投递错误以结算 outbox。

2. `crates/cgear-core/src/orchestrator.rs`（新增 `Orchestrator::record_runtime_request_delivery_failure`）：
   - 在 `command_lock` 下经 `self.sink.write_internal_with` 原子提交，保证请求、条目、线程与待答数一致。
   - 幂等与归属守卫：线程/请求不存在、跨线程不匹配、请求已为 `pending` 或 `decision/feedback/answers` 与失败的 outbox 尝试不匹配时直接无操作。
   - 终态保护：线程处于活动状态仅指 `archived_at.is_none()` 且 `status` 为 `Running | WaitingApproval`；运行活动指 `req.run_id` 与 `thread.active_run_id` 匹配且 `!run.status.is_terminal()`；会话活动指调用方确认在线且 DB `provider_sessions` 活跃行与 `effect_session_id` 匹配。
   - 已处于 `cancelled` 的请求绝不复活；仅当是用户显式 `Cancel` 响应投递失败时补写不可重试的 `TurnItem::Error`，若是因运行失败/中断/重启已被取消的请求则保持原状。
   - 其余状态（`approved | denied | answered`）：
     - 满足 `can_retry && thread_is_active && run_is_active && session_is_active` 时，将 `RuntimeRequest` 与对应 `TurnItem::RuntimeRequest` 原子回退为 `pending`（清空 `decision/feedback/answers/answered_by/resolved_at`），重算 `pending_request_count` 与 `item_count`，置 `thread.status = WaitingApproval` 与 `thread.last_error = Some(message)`，写入 `TurnItem::Error { retryable: true }`。
     - 否则收敛为 `cancelled`（清空 `decision/feedback/answers/answered_by`，置 `resolved_at = Some(now)`），重算 `pending_request_count` 与 `item_count`；活动线程在 `remaining == 0` 且处于 `WaitingApproval` 时回到 `Running`（运行仍活）或 `Idle` 并更新 `last_error`；终态/已归档线程保持 `status` 不变且不覆盖已有 `last_error`（仅在 `None` 时补填），写入 `TurnItem::Error { retryable: false }`。
   - 使用确定性 ID `turn-item:runtime-request-delivery-failure:{request_id}` 与 `code: "runtime_request_delivery_failed"`（对齐上游），由 `ProjectionStore::upsert_turn_item` 原地更新避免重复错误条目。

3. `crates/cgear-server/tests/phase1_approval_race.rs`（仅 provider 失败相关测试）：
   - 扩展 `FailingRespondAdapter` 支持 `with_fail_count`、`with_error_message`、`with_gate`（`Barrier` 同步，修复初跑 `Notify` 唤醒竞态）与 `emit_turn_failed`。
   - 将原差距复现测试替换为 4 个修复验证用例（其余 5 个已有测试未动）：
     - `provider_delivery_failure_reopens_pending_and_allows_explicit_retry`
     - `provider_delivery_without_active_session_fails_without_fake_success`
     - `provider_delivery_failure_non_retryable_error_cancels_request`
     - `provider_delivery_failure_does_not_resurrect_terminal_thread`

## 验证命令与结果

- 初跑：`cargo test --offline -p cgear-server --test phase1_approval_race -- --test-threads=1`（零警告，7 passed / 2 failed，均为新增测试夹具问题）：
  - `provider_delivery_failure_does_not_resurrect_terminal_thread`：`Notify::notify_waiters()` 先于 `notified().await` 触发导致超时；已改为 `Barrier::new(2)`。
  - `provider_delivery_without_active_session_fails_without_fake_success`：`close_session` 同步把 DB `provider_sessions` 标为 `closed`，导致基线 `orchestrator.rs:5901`（本批后 `:6087`）未入队 outbox；测试已改为在关闭内存会话后恢复 DB 陈旧活跃行以精确覆盖 `effect_worker.rs` 无活动会话分支，并把该派发边界列为剩余依赖。
- 复跑（隔离临时目录、临时 SQLite DB、回环随机端口与假 CLI/故障适配器，未接触线上服务或 DB，未重启）：
  - `cargo test --offline -p cgear-server --test phase1_approval_race -- --test-threads=1`：通过（`9 passed; 0 failed; 0 ignored; finished in 2.14s`，零警告）。
  - `node scripts/check-repo.mjs`：通过（`5 structural checks, 0 violations`）。
  - `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`：通过（`4 passed; 0 failed; 0 ignored; finished in 0.31s`，零警告）。
- 未运行项：未修改 NSH 前端或 `src/contracts.ts`，未运行 `nsh check`、`nsh test`、Web 打包或全量工作区 `cargo test`。

## 未覆盖项与剩余依赖

- **协调者待处理（超出本批允许文件范围）**：
  - `crates/cgear-core/src/orchestrator.rs:6087`（基线 `fc459e1` `:5901`）：`RuntimeRequestRespond` 在派发时若 DB `provider_sessions` 已无活动行，仍将请求标为 `approved` 且不入队 `RespondRuntimeRequest` outbox effect（未改，需协调者在 `RuntimeRequestRespond` 分支决定拒绝还是记录投递失败）。
  - 重试成功或 `TurnSettled` 后不会自动清除此前失败写入的 `thread.last_error`（涉及 `RuntimeRequestRespond` / `TurnSettled`）。
  - 委派子线程上的审批投递失败未同步 `delegated_tasks.has_pending_approval` / `has_pending_question`（按要求未改委派逻辑）。
  - `phase1-approval-batch1.md` 第 1、2 个实测差距（跨线程复用 `commandId`、`RuntimeRequestRespond` 模式上限与 `acceptAlways` 权限）仍由独立批次处理。
- **本批未实测的场景**：
  - 真实 Pi / Codex / Antigravity 进程在发送中途断管后的端到端表现（注：真实适配器在发送前已移除 `pending_requests`，显式重试若再进适配器将命中 `"no pending ..."` 并收敛为 `cancelled`）。
  - 内存会话 `session_id` 不匹配分支（代码已实现守卫，但未单写独立测试）、`threadInterrupt` 与 `archived_at.is_some()` 并发场景、用户显式 `Cancel` 投递失败场景。
  - NSH 客户端 UI 对 `retryable: true` 错误条目与回退为 `pending` 的审批卡片交互展示（A36）。
  - 跨机器远端审批（A21）与进程重启恢复路径。
