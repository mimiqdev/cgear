# 阶段 1 审批作用域与命令回执防冲突修复（第 1 批）

**2026-12-23 主线更新**　冲突已按类型区分，HTTP 返回 409，HTTP 和 WS 的错误码均为 `command_id_conflict`，不可重试。跨线程及同线程跨请求的 HTTP 冲突已实测。以下 500 为集成前记录。

- 日期：2026-12-23
- 基线：`fc459e1`（独立工作树分支 `mmq/a47308f8`）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1（A18 / A42 / A36）· 针对 `docs/t3/audit/phase1-approval-batch1.md` 前两项差距
- 范围限制：仅修改 `crates/cgear-core/src/event_sink.rs`、`crates/cgear-core/src/orchestrator.rs`、`crates/cgear-server/tests/phase1_approval_race.rs`（仅对应两项测试）与本审计记录；未修改 schema、共享契约、`http_ws.rs`、provider 失败处理、委派、重启、路线图或其他任务文件。

## 上游与本地引用对照

- 上游 `T`：
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:463-474`：`OrchestratorCommandIdConflictError`（提示原线程与目标线程不匹配）。
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:19376-19386`、`19718-19726`：重放回执与并发提交命中旧回执时校验 `receipt.threadId === dispatchThreadId`，不匹配即返回冲突错误，不覆盖原回执。
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:13599-13616`：`dispatchRuntimeRequestRespond` 对实时会话请求调用 `refuseAboveDispatchModeLimit`，校验提问轮次的运行模式是否超过调用方上限。
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:13639-13650`、`T/apps/server/src/orchestration-v2/CommandPolicy.ts:23-26`、`T/apps/server/src/ws.ts:3294`：`acceptAlways` 涉及持久化项目审批时要求 `CanRememberProjectApproval`（上游由 `AuthSettingsWriteScope` 提供）。
- 本地基线 `fc459e1`：
  - `docs/t3/audit/review-runtime.md#L18`（A18 配对授权）
  - `docs/t3/audit/phase1-approval-batch1.md`（第 1、2 项差距复现；第 3 项投递失败不在本批范围）
  - `crates/cgear-server/src/settings_api.rs:229-247`（`require_path_admin`）与 `crates/cgear-server/src/handoff.rs:121`：C-Gear 现有特权配置检查以 `RuntimeMode::FullAccess` 为门槛。
  - 三个 provider 对 `AcceptForSession` 与 `AcceptAlways` 均按会话级/持久自动放行处理：`crates/cgear-provider-pi/src/adapter.rs:1014`（写入 `session_approvals`）、`crates/cgear-provider-codex/src/adapter.rs:287`（映射 `acceptForSession`）、`crates/cgear-provider-antigravity/src/models.rs:391`（映射 `allow_always`）。

## 改动内容

1. **`crates/cgear-core/src/event_sink.rs`**
   - 新增 `EventSink::commit_command_checked(command_id, verify_existing, build)`：在同一个 SQLite 事务内命中既有 `command_receipts` 时先调用 `verify_existing(tx, &existing)`；返回 `Err` 则自动回滚，不修改原回执、不写入事件或 outbox、不广播。
   - 保留 `commit_command_with` 并委托到 `commit_command_checked`，兼容所有既有调用点。

2. **`crates/cgear-core/src/orchestrator.rs`**
   - 命令回执防冲突校验（`CommandReceiptExpectation`、`verify_existing_command_receipt`、`find_recorded_runtime_request_id`）：
     - 在 `dispatch_internal` 的 `CheckpointRollback`（执行 git 回滚前预检及 3 处提交点）、工作区准备失败拒绝点及主 `commit_command_checked` 提交点统一接入校验。
     - 校验 `command_type`、`aggregate_kind` 与 `aggregate_id`（覆盖跨线程/跨项目及 `ThreadFork` / `ThreadMergeFork` 在拒绝与提交间的合理 `aggregate_id` 差异）。
     - 对已 `accepted` 的 `RuntimeRequestRespond` 额外按 `command_id` 读取 `events` 表中 `runtimeRequestUpdated`（若已被裁剪则回退检查 `effect_outbox` 的 `respondRuntimeRequest`），校验 `request_id` 一致；同线程不同 `request_id` 复用同一 `command_id` 时返回冲突错误且不改写原回执。
     - 保留同一请求同 `command_id` 重试幂等：无论决定载荷是否一致、原回执为 `accepted` 或 `rejected`，均原样返回原缓存回执。
   - `RuntimeRequestRespond` 权限与模式上限校验（在 `req.status != RequestStatus::Pending` 检查之后、修改请求状态之前）：
     - 按提问所属 `run.runtime_mode`（无 run 时回退 `thread.runtime_mode`）执行 `target_mode.is_above(max_mode)` 校验，超限则 `Reject` 且保持请求为 `pending`。
     - 当 `decision` 为 `AcceptForSession` 或 `AcceptAlways` 且 `max_mode != RuntimeMode::FullAccess` 时 `Reject` 且保持请求为 `pending`（在协调者将 `AuthScope::AccessWrite` 透传进 `Orchestrator` 前，沿用 `settings_api.rs` / `handoff.rs` 的 `FullAccess` 门槛）。

3. **`crates/cgear-server/tests/phase1_approval_race.rs`**
   - 更新 `approval_edge_cases_cross_request_command_id_and_mode_ceiling`：
     - 5a：跨线程复用 `cmd-edge-shared-id` 返回冲突错误（当前 `http_ws.rs` 映射为 `500 dispatch_failed`），原线程重试同 `command_id`（即使改传 `decline`）仍返回原 `accepted` 回执，`thread_2` 请求保持 `pending` 且 provider 收到 0 次答复。
     - 5a-bis：同线程跨请求复用已 `accepted` 的 `cmd-edge-admin-2` 返回冲突错误（含两个 `request_id`），新请求保持 `pending` 且 provider 收到 0 次答复，原请求重试仍返回原 `accepted` 回执。
     - 5b：`ApprovalRequired` 受限会话发送 `acceptAlways` 与 `acceptForSession` 均返回 `200` + `rejected`（错误信息含对应决策与 `full-access`），原 `rejected` 回执同 ID 重试幂等，请求保持 `pending`；随后 `FullAccess` 会话 `acceptAlways` 成功并双端收敛。
     - 5b-bis：`ApprovalRequired` 受限会话对 `full-access` 线程发起单次 `accept` 返回 `200` + `rejected`（错误信息含 `full-access` 与 `approval-required`），请求保持 `pending`。
   - 未改动 `provider_delivery_failure_marks_request_resolved_without_failure_event` 及其他 4 个既有测试。

## 验证命令与结果

全部测试均使用隔离临时目录、临时 SQLite DB、回环随机端口与假 Pi CLI，未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启。

- `cargo test --offline -p cgear-server --test phase1_approval_race -- --test-threads=1`：通过（`6 passed; 0 failed; 0 ignored; finished in 1.77s`，零警告）。
- `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`：通过（`4 passed; 0 failed; 0 ignored; finished in 0.30s`）。
- `cargo test --offline -p cgear-core --test p2b_state_machines -- --test-threads=1`：通过（`5 passed; 0 failed; 0 ignored; finished in 0.11s`）。
- `cargo test --offline -p cgear-core --test a48_event_store_recovery -- --test-threads=1`：通过（`10 passed; 0 failed; 0 ignored; finished in 1.04s`）。
- `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`：通过（`11 passed; 0 failed; 0 ignored; finished in 0.17s`）。
- `node scripts/check-repo.mjs`：通过（`5 structural checks, 0 violations`）。
- 未运行项：未修改 `src/`、`src/contracts.ts` 或 Web UI，未运行 `nsh check`、`nsh test`、Web 打包或全量工作区 `cargo test`。

## 未覆盖项与剩余依赖

- **需协调者确认/后续处理的跨组接口或 schema 项**：
  1. **同线程 `rejected` 或已裁剪无 outbox 的 `accepted` `RuntimeRequestRespond` 跨请求复用 `commandId`**：当前 `command_receipts` 表无 `request_id` / `target_id` / 负载指纹列。本批不改 schema、不解析脆弱的报错字符串，仅对仍存在于 `events`（`runtimeRequestUpdated`）或 `effect_outbox`（`respondRuntimeRequest`）的 `accepted` 回执强制校验 `request_id`。若需对 `rejected` 及被裁剪且无活动会话的历史回执也做到 100% 精确拦截，需协调者决定是否在 `command_receipts` 增加目标标识列（schema 变更）。
  2. **`command_id_conflict` 错误码与 HTTP 状态码**：`crates/cgear-server/src/http_ws.rs` 不在本批可改文件内，目前将 `Orchestrator::dispatch_*` 返回的 `Err` 统一映射为 HTTP `500` / `code: "dispatch_failed"` / `retryable: true`（WS 同理）。后续可由协调者引入类型化冲突错误并映射为 HTTP `409 Conflict`、`retryable: false`。
  3. **`CanRememberProjectApproval` / `AuthScope::AccessWrite` 细粒度授权**：当前 `Orchestrator::dispatch_with_origin` 不接收调用方 `AuthScope`，因此本批保守要求 `max_mode == RuntimeMode::FullAccess` 才能授予 `AcceptForSession` / `AcceptAlways`。若后续需允许非 `FullAccess` 但具备 `AccessWrite` 权限的会话记住项目审批，需协调者在 `http_ws.rs` 与 `Orchestrator` 公共签名中透传该能力位（对齐 `T/ws.ts:3294`）。
- **本批未覆盖**：
  - `phase1-approval-batch1.md` 第 3 项（provider 投递失败及会话缺失时的失败事件与重试语义）。
  - 服务进程在 `RuntimeRequestRespond` 入库后、outbox 投递前崩溃重启路径。
  - 真实 Pi / Codex / Antigravity CLI、跨机器 peer-link 远端审批（A21）与 NSH UI 审批交互（A36）。
  - `ThreadFork` 在 `Rejected` 状态下仅记录 `source_thread_id`，不改 schema 无法区分同源不同 `new_thread_id` 的冲突复用。
