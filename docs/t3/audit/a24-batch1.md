# A24 委派回执第 1 批：原子结果投递、重启恢复、去重与队列保护（`cgear-core`）

## 2026-12-24 · A24.3–6 本地联合验收

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/Orchestrator.ts` 18442–18564 与 [时间线归组](a24-timeline.md)。

- Offered 或 Transferring 时释放邮箱认领，同一出箱项按 250 ms 至 32 s 指数退避。解除交接锁后继续。Released 不自动重试。
- 未被工作进程领取的唤醒在重启时暂停。适配器拒收且尚未启动时保留原轮次，核实后用 Resume queue 恢复。用户显式中断会处置该轮尚未确认的唤醒。
- 临时 SQLite 子进程在模拟适配器收到消息并写下标记、尚未返回时被测试父进程终止。重开后该运行中断，任务保留 claimed，线程提示未确认，重复请求不会生成第二个唤醒。请核实子线程结果。此测试不证明外部 CLI 和数据库之间能严格做到恰好一次。
- `cargo test --offline -p cgear-core --test a24_delegated_delivery_batch1 --test phase1_restart_receipts --test a45_queue_batch1 --test restart_continuation_integration --test phase2_resilience -- --test-threads=1` 通过 54 项。未测试跨机回传与真实 CLI 断管。

## 2026-12-24 · A24.3 本地完成结果五态持久化

参照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 下 `apps/server/src/orchestration-v2/Orchestrator.ts` 17536–17689、18442–18482 与 `apps/web/src/components/chat/ProviderSubagentBar.tsx`。保留 C-Gear 的直接引导和出箱机制。

- 任务的可选 `completionDelivery` 随事件投影到 `delegated_completion_delivery`，按 task_id 关联。完成或失败为 pending，绑定唤醒或引导时为 claimed，适配器接受后为 delivered。后二者携带 runId。父线程读取结果为 acknowledged，携带 observedByRunId。显式处置为 disposed。静默结果也可等待主动读取。
- 邮箱 delivered 只说明已安排投递。旧有 observedByParentRunId 也可能指向尚未启动的唤醒。投递标签优先使用新状态。引导失败后将认领交给后续运行，明确读取或处置阻止重新排队。适配器成功返回后，在同一事务中结算出箱和仍由该运行认领的成员。C-Gear 以适配器接受作为投递边界，T3 在交付轮结算时还会判定取消与重试。
- 新增落盘测试，依次重开临时数据库检查三项结果从 pending 到共享 claimed，再分别确认、处置、投递。模拟适配器只启动一次且只含剩余结果。另测直接引导、引导回退及成功和失败混合投递后的共同 runId。
- Rust 离线串行测试 89 项。核心 a24_delegated_delivery_batch1、a45_queue_batch1、a49_compaction_batch1、orchestration_v2_alignment、phase1_restart_receipts、phase2_resilience、restart_continuation_integration 共 68 项，persistence::tests 1 项。服务端 server_integration、phase1_approval_race、a25_tool_catalog_integration 共 15 项，cli_headless 的 doctor 过滤 5 项。通过 cargo check --offline --workspace --tests 和 nsh check。NSH 的 subagents、timelineNotifications 逻辑与组件及 delegatedNotification 逻辑共 25 项通过。
- 本批未执行浏览器、真实 CLI、线上重启或历史回填。适配器拒绝启动后的认领释放、取消重排、外部接受后写库前硬杀、远端共享结果仍需验证和补齐。

## 2026-12-24 · A24.3 本地结果确认与排队唤醒撤回

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 下 `apps/server/src/orchestration-v2/Orchestrator.ts` 4470–4640 和 `apps/server/src/mcp/OrchestratorMcpService.ts` 830–860、4208–4240。

- `task_status` 处理已入队的终态任务及失败结果。进度查询、已处置任务和非所属线程不产生新的确认。失败仍保留 Failed，切换唤醒策略不会再次安排已确认的失败结果。
- `cgear_thread_read` 对本地直属子线程检查返回页、任务轮次和终态。成功要求非空、已结束的助手正文，失败要求非空错误正文。空页不确认。未覆盖远端共享结果、仅工具结果和单独的停止原因。
- 同一事务处理确认或处置、邮箱和待启动唤醒。按任务 ID 重建剩余提示及状态，单项恢复发送者，最后一项移除时取消排队运行并保留消息历史。已经生成 StartTurn 的提示保持不变。
- 离线串行 Rust 回归通过。cgear-core 的 a24_delegated_delivery_batch1、a45_queue_batch1、orchestration_integration、phase1_restart_receipts、phase2_resilience 共 47 项，cgear-server 的 server_integration、a25_tool_catalog_integration 共 6 项。隔离 MCP 测试使用模拟 Pi。未改 schema，完整五态持久化及撤回过程崩溃恢复待验。

## 2026-12-24 · A24.4 排队回执合并与调度

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/Orchestrator.ts`、`QueuedRunOrder.ts` 和 `apps/web/src/components/chat/MessagesTimeline.tsx`。

- 父线程和派发轮次均相同才允许原地追加。保留排队运行与消息 ID、原有顺序和每项结果正文，聚合状态优先显示失败，其次取消。合并后由任务 ID 列表标明来源，侧栏入口打开子代理列表。
- 合并正文超过 96,000 字节时另行投递。已生成 StartTurn 的消息即使仍为 queued 也不再改写。直接引导、已启动的唤醒及不同父轮分别处理。
- 队列位置仅在各类内部比较。完成通知、提问通知和普通消息的队首按请求时间交错，时间相同时依次优先。手动重排只改变普通消息的相对次序。
- `cargo test --offline -p cgear-core --test a24_delegated_delivery_batch1 --test a45_queue_batch1 --test phase1_restart_receipts --test phase2_resilience --test orchestration_v2_alignment -- --test-threads=1` 通过 48 项。并发成功与失败两份结果仅启动一次模拟适配器，同一提示包含两份正文。另测已发启动指令保护和人工重排。
- 通过 `nsh check`、42 项 NSH 定向测试（按用例去重）和 Web 打包。首次 Chromium 联验中跨线程搜索目标被部分遮挡，复跑通过。增加开线程后两次滚动采样周期内的贴底保护和一次最近边缘校正，再次打包运行 `node .agents/skills/verify/scripts/drive.mjs --approval` 通过 71 项。隔离服务和模拟 Pi 证据在 `.agents/skills/verify/.evidence/2026-12-23T16-09-34-280Z-9776a5f4-8b3e-4d23-b6df-e241567490b9/delegated-cohort.png`。
- 完整五态投递、自动唤醒后的助手回复归入原父轮、合并后各投递阶段崩溃恢复及真实 CLI 尚待验收。

## 2026-12-23 · P0 A24.2 通知来源与缩略导航

上游 `739704f19f2800bba80974f4b0fb28f8ecee43d6`，参照 `packages/provider-core/src/server/notification.ts`、`apps/server/src/orchestration-v2/Orchestrator.ts` 和 `apps/web/src/components/chat/timelineMinimapItems.ts`。

- 存储和模型仍保留完整输入。Rust 与 TS 在 `user_message` 上共享可选的 `notification`。服务端投递完成结果时写入 `delegated_task` 与 taskIds、parentRunId、status，提问或审批写入 `delegated_question` 与 taskId、requestId、requestKind。客户端发送命令不接受这项元数据。引导失败排队、排队转引导和交接保留来源。
- 提问命令按父线程与请求标识去重，拒绝不记为投递成功。恢复时按线程、请求 ID 与待执行出箱行复位孤立认领。完整投递状态机及投递失败后的重新调度留给 A24.3。
- `src/runtime/delegatedNotification.ts` 提供不携带原始正文的通知投影，要求代理作者、服务端来源、发送线程与结构化标记。A37 已接人工轮次判定。主时间线接入与合并仍待 A24.5，未在 UI 推断旧消息类型。引导失败时库中可同时存在引导记录与排队记录，显示层仍需处理重复。
- `cargo check --offline --workspace --tests` 通过。A24.1 下列四组加 `--test phase2_resilience` 共 48 项通过。覆盖完成与失败、提问、排队重发和恢复时邮箱复位。通过 `nsh check`、`nsh test src/runtime/delegatedNotification.test.ts` 及 A37 的 `timelineMinimap.test.ts`、`timelineMinimap.test.tsx` 共 12 项。未打包、重启或实测真实 CLI 和浏览器。

## 2026-12-23 · P0 A24.1 发送者与 A46 分页

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。上游 `packages/provider-core/src/server/notification.ts` 将带来源的消息投影为通知，`apps/web/src/components/chat/timelineMinimapItems.ts` 依赖投影后的角色。保留实际交给模型的原文与来源，后续在读模型中区分通知，避免用文本前缀猜测。上游 `apps/server/src/orchestration-v2/QueuedRunOrder.ts` 按各通道队首的请求时间交错调度。`apps/web/src/components/chat/MessagesTimeline.logic.ts` 的唤醒合并要求归属匹配，不能越过新的用户轮次。

本批 `startTurn` 取本轮首条输入的发送线程，`steerTurn` 按已落库的 itemId 核对线程、轮次与会话，再传递对应作者和来源。引导失败后按条目生成确定性回退命令，保留作者与发送线程，来源为服务端。委派消息遵守队列暂停并跳过斜杠命令解析。发布前须先让旧服务处理完旧格式的待执行及执行中 `steerTurn`，新出箱结构以 itemId 取代 text，未提供旧格式读取。本批未重启服务。

隔离验证通过 `cargo test --offline -p cgear-core --test a24_delegated_delivery_batch1 --test a46_history_paging --test orchestration_v2_alignment --test a45_queue_batch1 -- --test-threads=1`（33 项）、`cargo check --offline --workspace` 和 `nsh check`。假适配器验证父子双向发送者和失败回退。真实 CLI、结构化通知、合并唤醒及界面折叠待验。

**2026-12-23 主线集成校正**　委派唤醒回执的 result_sequence 取本事务末条事件序号。MCP 查询进行中的子任务不再提前标记结果已观察。a24_delegated_delivery_batch1 的 9 项测试和 p5_settings_integration 均通过。多子任务合并仍待验证。

以下保留独立工作树的历史记录。

- 日期：2026-12-23
- 基线：`5a58de3`（独立工作树分支 `mmq/22eb3d8a`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A24 委派回执
- 审计来源：[review-runtime.md](review-runtime.md#L24)、[ROADMAP.md](ROADMAP.md) 核心可靠性第 5 项；承接历史修订 `cf4598e` 与 `7925b64`
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/Orchestrator.ts`：
    - `planDelegatedCompletionDelivery`（`:17521-17695`，含 `:17546-17561` 归档/删除丢弃、`:17566` 仅原始派发轮活跃时抑制 `settled_only`）
    - `dispatchDelegatedTaskWakePolicy`（`:12786-12895`，含 `:12835-12855` 终态任务仅在原始派发轮仍活跃时切 `always` 重规划）
    - `dispatchDelegatedTaskCompletionDeliveryResolution`（`:4450-4560`，含 `:4531-4549` 幂等重放）
  - `apps/server/src/orchestration-v2/QueuedRunOrder.ts`（`LANES = ["completion", "notification", "message"]`、`queuedRunsInDeliveryOrder`）
- 本批改动范围（未改共享契约、`schema.sql`、`projection.rs`、额度恢复、压缩、通用队列逻辑、`mcp.rs`、`src/`、已有测试或路线图）：
  - `crates/cgear-core/src/orchestrator.rs`（仅委派结果投递相关函数：`DelegatedResultDeliveryOutcome`、`mark_delegated_task_delivered_by`、`deliver_delegated_result`、`TurnSettled`/`TurnFailed` 委派收尾分支、`DelegatedTaskUpdateWakePolicy`、`DelegatedTaskDisposeNotification` 及 4 个本地辅助函数）
  - `crates/cgear-core/src/effect_worker.rs`（仅 `reconcile_interrupted_state` 孤儿 `claimed` 邮箱复位与 `OutboxEffect::DeliverDelegatedResult` 执行分支）
  - `crates/cgear-core/tests/a24_delegated_delivery_batch1.rs`（新增独立集成测试，9 项）
  - `docs/t3/audit/a24-batch1.md`（本记录）

## 核对结论与修复内容

### 1. 重启/崩溃丢失 `claimed` 邮箱条目（结果丢失）

- **根因**：`effect_worker.rs` 原先在 `reconcile_interrupted_state` 中把 `running` 态的 `deliverDelegatedResult` 复位回 `pending`，却把 `notification_mailbox` 中已置为 `claimed` 的 `delegated_task` 记录留在 `claimed`。重启重试时 `claim_notification_for_source` 只查 `pending`，返回 `None` 后静默结束，结果永久丢失。
- **修复**：
  - `reconcile_interrupted_state` 在存在 `pending`/`running` 的 `deliverDelegatedResult` outbox 行时，将对应的 `source_kind = 'delegated_task'` 孤儿 `claimed` 记录复位为 `pending`。
  - `deliver_delegated_result` 使用确定性 `command_id`（`deliver-delegated:{parent_thread_id}:{task_id}:{entry.id}`）和确定性 `wake_run_id`（`run_del_{entry.id}`），并把“邮箱标记 `delivered` + 写入父轮引导/消息 + 写入回执 + 更新任务 `work_state`/`observed_by_parent_run_id`”收敛进同一 SQLite 事务。

### 2. 投递忽略 `RunSendMessage` 拒绝与竞态（结果丢失 / 幽灵观察者 / 处置后仍唤醒）

- **根因**：
  - 原 `effect_worker.rs` 调用 `claim_notification_for_source` 后释放 DB 锁，再异步查询活跃会话并派发 `RunSteer`/`RunSendMessage`，与 `dispose`、改策略、`task_status` 观察存在 TOCTOU 窗口，可能导致已处置/已消费/已改静默的结果仍唤醒父线程。
  - 原 `effect_worker.rs` 丢弃 `RunSendMessage` 返回的 `CommandReceipt`，当父线程被交接锁定或归档拒绝时，仍把邮箱标为 `delivered`、将任务置为 `Completed`，并写入一个不存在的 `observed_by_parent_run_id`。
- **修复**：
  - 在 `Orchestrator::deliver_delegated_result` 内统一持有 `command_lock` 并在单事务内重新校验邮箱状态、任务状态、`should_wake_for_result`（含 `settled_only` 仅检查原始 `parent_run_id` 是否活跃）、父线程存在性、归档与交接锁。
  - 任务不存在、已取消、受策略抑制（含原始父轮活跃时的 `settled_only` 与 `silent`）、已处置或父线程已归档/删除时，直接把邮箱标为 `dismissed` 并返回 `Skipped`，不伪造 `Completed` 或 `observed_by_parent_run_id`（归档行为对齐上游 `Orchestrator.ts:17546-17561`）。
  - 任务已是 `Completed` 或已有同 `command_id` 的 `Accepted` 回执时，仅确保邮箱为 `delivered` 并返回 `Skipped`，避免重复唤醒。
  - 父线程受交接锁临时阻塞时，把 `claimed` 释放回 `pending` 并返回错误，不丢失结果也不伪造观察者；解锁后可再次投递一次。
  - 引导路径仅在 `!queue_held`、`status == Running`、传入的 `steerable_session_id` 与 DB 活跃会话一致且活跃运行未终态时才执行 `SteerTurn`；否则回退为新建/排队唤醒运行。

### 3. `TurnSettled` / `TurnFailed` 重复入队与取消复活

- **根因**：子运行结束分支未检查 `task.child_run_id` 是否匹配、未排除已 `Cancelled`/`Completed` 任务，也未校验邮箱是否已有待处理或同 `childRunId` 已投递记录。
- **修复**：
  - 仅在 `task.child_run_id` 为空或等于当前 `run_id`、且任务非 `Cancelled`/`Completed` 时更新任务终态。
  - 邮箱 `payload_json` 记录 `childRunId`；经 `has_delegated_result_notification` 阻止重复 `pending`/`claimed` 或同 `childRunId` 已 `delivered` 记录入队（重启续跑产生的新 `child_run_id` 仍可正常投递）。

### 4. 改策略、处置与观察一致性

- `mark_delegated_task_delivered_by` 在 `ResultAvailable -> Completed` 时同步 `dismiss` 该任务尚待处理的 `delegated_task` 邮箱行，保留首个 `observed_by_parent_run_id`。
- `DelegatedTaskDisposeNotification` 重复处置时保留首次 `notification_disposed_at` 与 `updated_at`，并幂等清理残留 `pending`/`claimed` 邮箱行。
- `DelegatedTaskUpdateWakePolicy`：
  - 切到 `Silent` 或当前受抑制的 `SettledOnly` 时，清理残留 `pending`/`claimed` 邮箱行。
  - 对照上游 `Orchestrator.ts:12835-12855`，终态 `ResultAvailable`/`Failed` 任务（非 `Cancelled`）在未处置、父线程未归档、**原始 `parent_run_id` 仍活跃**且邮箱无 `pending`/`claimed`/`delivered` 记录时，切到 `OnComplete` 会重新入队一次投递；原始父轮已结束或已投递过则不补发不重复。

### 5. `settled_only` 与用户队列优先

- 保留 `7925b64` 语义：`settled_only` 仅在原始 `parent_run_id` 仍未终态时抑制唤醒（可查结果、原轮结束后不自动补发）；原轮结束后父线程进入后续轮次时，迟到结果仍经邮箱投递（可引导则引导后续轮次并记录后续 `run_id`；不可引导则排队在后续轮次之后）。
- `deliver_delegated_result` 不再在 `parent_thread.queue_held == true` 时绕过暂停直接启动唤醒轮；此时以 `Queued` 入队并保留 `queue_held`，恢复队列后按顺序先执行既有用户排队消息，再执行自动唤醒。
- 当父线程正在运行且已有排队用户消息时，后到达的委派唤醒排在用户消息之后。

## 验证命令与结果

仅使用内存 SQLite 与假 `ProviderAdapter`，未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

- `cargo test --offline -p cgear-core --test a24_delegated_delivery_batch1 -- --test-threads=1`：`9 passed; 0 failed`（0.42s）
  - `settled_only_suppresses_original_run_and_does_not_replay_on_settle`
  - `settled_only_late_result_queues_behind_non_steerable_subsequent_parent_run`
  - `restart_recovers_orphaned_claimed_notification_and_deduplicates_retries`
  - `handoff_locked_and_archived_parents_never_forge_delivery`
  - `dispose_observation_and_policy_changes_stay_consistent_and_idempotent`
  - `cancelled_task_and_existing_receipt_prevent_resurrection_or_duplicate_wake`
  - `delegated_delivery_respects_queue_held_and_existing_user_queue_priority`
  - `delegated_delivery_queues_behind_user_message_when_parent_is_running`
  - `failed_child_delivery_keeps_failed_work_state_and_records_observer_run`
- `cargo test --offline -p cgear-core --test restart_continuation_integration --test phase2_resilience --test orchestration_v2_alignment --test orchestration_integration --test a49_compaction_batch1 -- --test-threads=1`：`43 passed; 0 failed`（零编译警告）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

## 未覆盖项与剩余依赖（需协调者统一处理）

以下项目涉及共享契约、`schema.sql`、队列模块、MCP 层或外部环境，本批未改，建议协调者按下列证据排期：

1. **默认唤醒策略差异（契约/行为口径）**：C-Gear 默认仍为 `OnComplete`（`orchestrator.rs`/`mcp.rs`），上游 `/tmp/t3code` 默认 `settled_only`；变更默认会影响现有 MCP 调用与测试预期。
2. **持久化 `completionDelivery` 状态机与同父运行多子任务 cohort 合并（契约/Schema 依赖）**：当前表仅 `work_state`、`observed_by_parent_run_id`、`notification_disposed_at`；缺上游 `completionDelivery`（`pending`/`claimed`/`delivered`/`acknowledged`/`disposed` + `observedByRunId`）、显式 `delegated_task.completion-delivery.acknowledge` 命令及同父运行多结果合并（`delegatedCompletion` cohort）。需在 `cgear-contracts`、`schema.sql`、`projection.rs` 统一建模。
3. **自动唤醒先于用户入队时的队列优先（队列模块依赖）**：本批按范围未改 `find_next_queued_run`。当前 `runs` 为单车道 `(queue_order, ordinal)`；若父线程运行中且不可引导，**自动唤醒先入队、用户消息后入队**时，仍会先执行自动唤醒。上游 `QueuedRunOrder.ts` 通过 `completion`/`notification`/`message` 三车道与请求时间交错解决，并禁止手工编辑/重排自动完成运行，需配合 A45 队列契约改造。
4. **`mcp.rs:task_status` 过早记录 `observed_by_parent_run_id`**：`crates/cgear-server/src/mcp.rs:896` 在任务仍处于 `Working` 时也会调用 `mark_delegated_task_observed`，混淆了“进行中查进度”和“终态结果确认”，建议后续结合 `completionDelivery` 区分。
5. **瞬时失败自动重试退避与 `notifyDelegatedQuestion`**：交接锁解除后目前不会由 `effect_worker` 自动重新捞起已 `failed` 的 `deliverDelegatedResult` outbox 行（仅保留邮箱 `pending` 以防丢失，需后续重投递触发或退避调度）；`notifyDelegatedQuestion` 尚未接入本次原子投递与 `claimed` 复位。
6. **未运行项**：未跑 `cgear-core` 其余测试、`cgear-server` / 其他 crate 测试、`nsh check` / 前端测试、远端/共享结果（`sharedRemoteResult`）及真实 CLI（`pi`/`codex`/`agy`）端到端验收。
