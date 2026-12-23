# 阶段 1 联合验证：双客户端审批竞态、重发回执与断线重连（第 1 批）

2026-12-23 主线联测发现两个客户端读取快照之间检查点从 pending 转为 failed，临时目录未初始化 Git。测试等待检查点结算后再比较两份完整详情，保留全部断言，phase1_approval_race 9 项复测通过。

**2026-12-23 集成复测**　[回执与权限](approval-scope-batch1.md)、[投递失败](approval-delivery-batch1.md)合并后，phase1_approval_race 共 9 项通过。以下 3 项差距是基线复现记录。已拒绝回执缺少请求 ID，无法区分同线程不同请求复用该 ID。真实服务商断管和跨机器审批仍待测。

- 日期：2026-12-23
- 基线：`5a58de3`（独立工作树分支 `mmq/305f9880`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · `docs/t3/audit/ROADMAP.md` 阶段 1 验收条件（A18 / A42 / A36）
- 范围限制：仅新增 `crates/cgear-server/tests/phase1_approval_race.rs` 与本审计记录；未修改生产代码、共享契约、schema、跨组接口、路线图或其他任务文件。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）：
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:473`：跨线程复用 `commandId` 时拒绝回放（提示原线程与目标线程不匹配）。
  - `T/apps/server/src/orchestration-v2/Orchestrator.ts:13546-14025`：`dispatchRuntimeRequestRespond`（`:13566` 非 `pending` 拒绝；`:13610` `refuseAboveDispatchModeLimit` 校验会话模式上限；`:13639-13650` `acceptAlways` 且带项目作用域时校验 `CanRememberProjectApproval`；`:14003` outbox effect ID 为 `effect:${command.commandId}:runtime-request.respond:${command.requestId}`）。
  - `T/apps/server/src/orchestration-v2/EffectWorker.ts:536-570` 与 `Orchestrator.ts:14025`：`runtime-request.respond` 最终投递失败后派发 `runtime-request.delivery.fail`（`commandId: ${effect.commandId}:delivery-failed`），在时间线留存投递失败事实。
- 本地基线 `5a58de3`：
  - `docs/t3/audit/review-runtime.md#L18`（A18 配对授权）、`#L27`（A42 线程状态同步）、`docs/t3/audit/review-ui.md#L48`（A36 审批）。
  - `crates/cgear-core/src/orchestrator.rs:5747-5928`：`OrchestrationCommand::RuntimeRequestRespond`（`:5757` 校验 `fenced link origin`；`:5773` 校验 `req.thread_id != thread_id`；`:5782` 校验 `req.status != RequestStatus::Pending`；`:5902-5916` 仅在存在活动 provider session 时入队 `OutboxEffect::RespondRuntimeRequest`）。
  - `crates/cgear-core/src/event_sink.rs:212-221`：`get_command_receipt(tx, command_id)` 命中即直接返回已存回执，未核对 `aggregate_id` / `command_type` / 请求负载。
  - `crates/cgear-core/src/effect_worker.rs:2510-2538` 与 `:2085-2127`：`RespondRuntimeRequest` 在 `session_manager.get_active(thread_id)` 为 `None` 时静默返回 `Ok(EffectOutcome::Completed)`；`respond_to_request` 返回错误时单次失败结算 `effect_outbox.status = 'failed'`，不重试且不向线程发投递失败事件。
  - `crates/cgear-core/src/streams.rs:34-48`：`classify_cursor` 区分 `UpToDate` / `Replay` / `Snapshot`。
  - `crates/cgear-provider-pi/src/adapter.rs:982-1040` 与 `:1449-1474`：`respond_to_request` 从 `pending_requests` 原子移除请求后发送 `extension_ui_response`；`confirm` 的 `acceptForSession`/`acceptAlways` 会写入 `session_approvals`（按 `approval_key` 自动放行）。
  - `crates/cgear-server/src/http_ws.rs:316-369`（`post_rpc_dispatch`）、`:773-819`（`SubscribeShell`/`SubscribeThread`）、`:821-835`（`WsClientFrame::DispatchCommand`）。

## 新增测试与验证结果

全部用例均运行于隔离临时目录、临时 SQLite DB、回环随机端口（`127.0.0.1:0`）及真实 Axum HTTP/WS 服务 + `EffectWorker` + 假 CLI（`fake-pi-approval`）或受控故障适配器（`FailingRespondAdapter`），经真实 `create_invite` + `POST /api/pairing/exchange` 配对出两个及以上独立合成客户端。未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启。

| 用例 | 覆盖场景 | 核心断言 | 结果 |
|---|---|---|---|
| `concurrent_ws_approval_from_two_clients_executes_once_and_converges` | 双客户端通过各自 WS 经 `Barrier` 并发审批同一请求（`accept` vs `decline`） | 恰好 1 个 `accepted` + 1 个 `rejected`（`"already resolved"`）；`command_receipts` 与内联回执一致；`effect_outbox` 仅 1 行 `succeeded` 且 `attempt_count = 1`；假 Pi CLI 日志仅收到 1 次 `extension_ui_response`（结算后另等 200ms 无迟到重复）且 `confirmed` 匹配胜方决定；双端收到完全相同的 `requestUpdated` WS 帧且最终 `GET /api/threads/{id}` 完全一致 | 通过 |
| `concurrent_http_approval_and_resends_preserve_receipts_and_single_delivery` | 双客户端经 HTTP `/api/rpc/dispatch` 并发审批 + 同 `commandId` 同/异负载重发 + 败方回执重发 + 新 `commandId` 重复审批 | 仅 1 胜 1 败；胜方同 `commandId` 经 HTTP 重发及经 WS 以相反决定重发均返回原缓存 `accepted` 回执；败方同 `commandId` 经 HTTP/WS 重发均返回原缓存 `rejected` 回执；双端以新 `commandId` 重投均返回 `rejected`（`"already resolved"`）；provider 仍仅收到 1 次答复，`effect_outbox` 仅 1 行，双端 `ThreadDetail` 一致 | 通过 |
| `disconnect_reconnect_replay_and_stale_retry_converge_single_delivery` | 客户端 B 断线 → 客户端 A 审批后立刻断线 → 双端用新 WS ticket 重连按 `afterSeq: pending_seq` 补漏 → B 发过期新命令、A 重试原 `commandId`、B 以 `afterSeq: latest_seq` 重订阅 | B 按精确到达顺序补齐严格递增、无重复的缺失事件（含 resolved `requestUpdated` 与 `idle` `threadUpdated`），`synchronized` 序号等于 `latest_seq`；B 的过期新 `commandId` 返回 `rejected`；A 重连重试原 `commandId` 返回原缓存 `accepted` 回执；`afterSeq == latest_seq` 不重复回放快照或事件；provider 仅收到 1 次答复，双端 `ThreadDetail` 一致 | 通过 |
| `a18_scope_revocation_and_fenced_origin_during_approval_race` | 竞态中混入只读会话（HTTP/WS）、已撤销会话（HTTP）、错配 `fenced link origin` 请求头 | 只读会话 HTTP 返回 `403 forbidden`、WS 返回 `error.code = "forbidden"`；已撤销会话返回 `401 session_revoked`；错配 `fenced link origin` 返回 `200` + `rejected`（`"fenced link origin"`）；三者均未触发 provider 答复；随后合法会话 `decline` 成功，provider 仅收到 1 次 `confirmed: false`，管理与只读双端 `ThreadDetail` 一致 | 通过 |
| `approval_edge_cases_cross_request_command_id_and_mode_ceiling` | 边界问题复现：跨线程/跨请求复用 `commandId`；`RuntimeMode::ApprovalRequired` 会话发送 `acceptAlways` | 固化并复现两项与上游的真实差距（见下节）；确认不会因跨线程误复用回执而错误投递到目标线程 provider；确认双端最终状态一致 | 通过（差距已复现） |
| `provider_delivery_failure_marks_request_resolved_without_failure_event` | 故障适配器 `respond_to_request` 固定返回 `RequestResponseFailed` | 固化并复现第三项真实差距（见下节）：`command_receipt` 为 `accepted`、`effect_outbox` 为 `failed`（`attempt_count = 1`），但请求停留在 `approved` 且线程无失败信号，新 `commandId` 重试被拒 | 通过（差距已复现） |

### 已确认的真实问题与复现证据（未改生产代码）

1. **跨线程/跨请求复用 `commandId` 静默返回旧回执**（`crates/cgear-core/src/event_sink.rs:212-221`，对比上游 `T/Orchestrator.ts:473`）
   - 复现：`approval_edge_cases_cross_request_command_id_and_mode_ceiling`（5a）。先在 `thread_1`/`req_1` 上以 `cmd-edge-shared-id` 批准，再在 `thread_2`/`req_2` 上用同一 `cmd-edge-shared-id` 发起 `decline`。
   - 实测结果：HTTP 返回 `200`，回执 `status == "accepted"` 且 `aggregateId == "thread-edge-1"`（并非 `thread-edge-2`），`req_2` 仍保持 `pending`，`native-edge-2` 收到 0 次答复。
   - 影响：客户端若误复用 `commandId` 会收到伪成功回执且目标请求未被处理；当前仅靠客户端保证全局唯一 `commandId`。

2. **`RuntimeRequestRespond` 未校验会话 `max_runtime_mode` 与 `acceptAlways` 权限**（`crates/cgear-core/src/orchestrator.rs:5747-5820`，对比上游 `T/Orchestrator.ts:13610`、`13639-13650`）
   - 复现：`approval_edge_cases_cross_request_command_id_and_mode_ceiling`（5b）。仅具备 `RuntimeMode::ApprovalRequired` 上限的会话对 `thread_2`/`req_2` 发送 `decision: "acceptAlways"`。
   - 实测结果：返回 `200` + `status == "accepted"`，假 Pi CLI 收到 `confirmed: true`。
   - 影响：A18 受限运行模式会话可在审批时绕过上限并授予 `acceptAlways` / `acceptForSession`（Pi 适配器会写入 `session_approvals` 自动放行后续同键请求）。

3. **provider 投递失败时请求仍标为 `approved`，无失败事件且无法重试**（`crates/cgear-core/src/effect_worker.rs:2510-2538`、`2085-2127`，对比上游 `T/EffectWorker.ts:536-570` 与 `Orchestrator.ts:14025`）
   - 复现：`provider_delivery_failure_marks_request_resolved_without_failure_event`。`FailingRespondAdapter::respond_to_request` 固定返回 `RequestResponseFailed("simulated provider transport error")`。
   - 实测结果：`command_receipt` 为 `accepted`；`effect_outbox` 单次执行后标为 `failed`（`attempt_count == 1`，`last_error` 含上述错误）；但 `GET /api/threads/{id}` 中请求项为 `approved`、`decision == "accept"`、`thread.pendingRequestCount == 0`、`thread.status == "running"`、`thread.lastError == null`；以新 `commandId` 重试返回 `rejected`（`"already resolved"`），`respond_calls` 仍为 1。
   - 静态另见 `crates/cgear-core/src/effect_worker.rs:2517-2520`：当 `session_manager.get_active(thread_id)` 为 `None` 时，`RespondRuntimeRequest` 静默返回 `Ok(EffectOutcome::Completed)`（未测，仅供后续修复参考）。

## 验证命令与结果

- `cargo test --offline -p cgear-server --test phase1_approval_race -- --test-threads=1`：通过（`6 passed; 0 failed; 0 ignored; finished in 1.70s`，零警告）。
- 重复性检查（连续 3 次 `cargo test --offline -p cgear-server --test phase1_approval_race -- --test-threads=1`）：全部通过（`1.68s` / `1.70s` / `1.67s`）。
- `node scripts/check-repo.mjs`：通过（`5 structural checks, 0 violations`）。
- 未运行项：未修改 NSH 前端或 `src/contracts.ts`，未运行 `nsh check`、`nsh test`、Web 打包或全量工作区 `cargo test`。

## 未覆盖项与剩余依赖

- **协调者待决策/待修（涉及生产代码与/或共享契约）**：
  - `event_sink.rs:212` 是否补齐 `commandId` 跨聚合/跨命令类型冲突校验（对齐上游 `Orchestrator.ts:473`）。
  - `RuntimeRequestRespond` 是否补齐 `caller_max_mode` 上限及 `acceptAlways` / `acceptForSession` 权限校验（A18）。
  - `RespondRuntimeRequest` 投递失败及会话缺失时是否新增类似上游 `runtime-request.delivery.fail` 的失败事件/状态（涉及契约与 UI 展示）。
- **本批未覆盖的场景**：
  - 服务进程在 `RuntimeRequestRespond` 已入库但 outbox 尚未投递前崩溃重启（`recover_on_startup` 对 `respondRuntimeRequest` 标 `failed` 并取消 pending 请求的路径）。
  - 真实 Pi / Codex / Antigravity CLI、真实双机网络丢包、跨机器 peer-link 远端审批（A21）与 NSH 客户端 UI 层的审批卡片竞态/状态合并（A36）。
  - `UserInput`（问答）与 `feedback`（拒绝原因）在双端竞态下的行为与 A36 `pushHooks` 结构化字段。
  - `afterSeq` 落于 `events_pruned_through_seq` 之前的裁剪回退快照路径（已有 A48 单独测试）。
