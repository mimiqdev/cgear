# A23 分叉合回第 1 批：关系/忙碌/归档保护、稳定区间与增量摘要单次注入（`cgear-core`）

2026-12-23 主线集成。Rust 全量通过，含合回专项 9 项。仍以系统备注和出箱状态判断消费。检查点选择、独立交接记录与真实 CLI 未验收。

- 日期：2026-12-23
- 基线：`fe99481`（独立工作树分支 `mmq/6295dfad`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · A23 分叉合回
- 审计来源：[review-runtime.md](review-runtime.md#L23)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/Orchestrator.ts`：`dispatchThreadMergeBack`（`:7431-7615`：分叉关系、目标归档/删除、活动或排队运行、其他分叉待合回阻断、源运行完成态、同分叉覆盖待合回）、`dispatchMessage`（`:9990-10060`、`:11000-11080`：合回待消费与增量注入）
  - `apps/server/src/orchestration-v2/ContextHandoffService.ts`：`prepareForkDelta`（`:556-625`）、`makeForkDeltaSummary`（`:269-290`）
  - `apps/server/src/orchestration-v2/ContextHandoffDelivery.ts`：`deliverContextHandoffs`（单次投递与防重语义）
- 本批改动范围（未修改 `projection.rs`、`lib.rs`、`schema.sql`、`cgear-contracts`、其他 crate、UI、共用测试或路线图）：
  - `crates/cgear-core/src/orchestrator.rs`
  - `crates/cgear-core/src/effect_worker.rs`
  - `crates/cgear-core/tests/a23_merge_fork_batch1.rs`
  - `docs/t3/audit/a23-batch1.md`（本记录）

## 根因与本批改动

### 1. 共享合回笔记协议与消费判定（`orchestrator.rs` + `effect_worker.rs`）

- 将 `list_succeeded_start_turn_run_ids` 从 `effect_worker.rs` 上移为 `orchestrator.rs` 的 `pub(crate)` 函数，避免 SQL 重复。
- 抽离 `pub(crate) fn is_note_consumed_after(...)`，由 A49 `find_pending_compaction_note` 与 A23 `find_pending_merge_fork_note` 共同复用：
  - 仅在 `items[idx + 1..]` 出现 `AssistantMessage`、无 `run_id` 的 `UserMessage`，或所属运行已启动/`Running`/`Completed`/位于 `effect_outbox.startTurn(status='succeeded')` 且非 `Cancelled` 的 `UserMessage` 时判定为已消费。
  - 若 `current_run_id` 已在 `succeeded_start_turn_run_ids` 且非 `Cancelled`，直接返回 `None`，防止崩溃恢复后重复注入。
  - 无对应 `SystemNote` 前缀时跳过 `runs` 与 `effect_outbox` 查询，保留 A49 快速路径。
- 新增 `MERGE_FORK_NOTE_PREFIX = "Merged fork "`、`format_merge_fork_note` 与 `parse_merge_fork_source_thread_id`：
  - 标题使用 `serde_json::to_string` 写入首行，并从右侧以 `"\" ("` 切分解析源 `fork_thread_id`，避免标题包含引号、括号、逗号或换行造成误判。
  - 保持既有 `"Merged fork \"...\" (...):\n..."` 格式兼容现有测试与 UI。

### 2. `ThreadMergeFork` 关系、目标状态与并发保护（`orchestrator.rs`）

基于既有 `OrchestrationCommand::ThreadMergeFork` 契约加强前置校验，任一失败均以 `CommandDecision::Reject` 返回且不产生部分写入：

- **分叉关系与项目边界**：
  - 要求 `fork.lineage.parent_thread_id` 存在且 `fork.lineage.relationship_to_parent == Some(ThreadRelationship::Fork)`（拒绝独立线程与 `Subagent` 委派子线程）。
  - 拒绝自合回以及 `target_thread_id` 与真实父线程不一致的请求。
  - 要求 `fork.project_id == target.project_id`。
- **目标归档、忙碌与锁定保护**：
  - 拒绝已归档目标（`check_thread_not_archived`）与交接锁定目标（`check_handoff_mutation_lock`）。
  - 拒绝 `Running` / `WaitingApproval`、`active_run_id.is_some()`、存在待答 `runtime_requests`（含反规范化计数过期为 0 的情形）或存在任何活动/排队运行（`r.status.is_active()`）的目标线程。
- **跨分叉待合回冲突与同分叉覆盖**：
  - 目标存在来自**其他分叉**且尚未被下一轮消费的 `Merged fork ` 笔记时拒绝，并提示先在目标线程发送消息消费。
  - 同一分叉再次合回时允许覆盖（最新笔记生效），目标下一轮仅注入最新一份增量摘要，不重复注入被覆盖的旧笔记。

### 3. 稳定区间切片与结构化增量摘要（`orchestrator.rs`）

- **稳定区间校验**：
  - 指定 `source_run_id` 时，必须存在于分叉线程且 `status == RunStatus::Completed`（拒绝 `Queued`/`Running`/`Failed`/`Interrupted`/`Cancelled`）。
  - 指定 `source_item_id` 时，若该条目所属 `run_id` 存在，对应运行必须存在且 `status == RunStatus::Completed`。
  - 同时指定 `source_run_id` 与 `source_item_id` 时，严格要求 `item.run_id == Some(source_run_id)`（修复旧版 `item.run_id == None` 被放行的问题）。
  - 两者均未指定时，若分叉存在活动/排队运行则拒绝；若分叉仅有非 `Completed` 运行、无显式 `summary` 且无新增可摘要条目则拒绝，避免静默合回空结果。
- **脏数据与继承历史隔离**：
  - 仅纳入 `status == RunStatus::Completed` 且 `ordinal <= target_ordinal_cutoff` 的运行条目（`source_item_id` 单独指定且归属某运行时同样应用 `ordinal` 截断，防止乱序高序号运行泄漏）。
  - 指定 `source_run_id` 时排除 `run_id: None` 条目；未指定 `source_run_id` 时基于 `(kind, created_at, text/tool)` 签名排除从父线程通过 `fork_turn_item` 克隆的 `run_id: None` 继承条目，避免重复回灌父历史，同时保留分叉自身新增的 `run_id: None` 条目。
- **增量摘要格式**：
  - 新增 `build_merge_fork_delta_body` 与 `summarize_merge_fork_item`，输出 `Covered fork runs: <from>-<to>` 与有界的 `User` / `Assistant` / `Tool` 增量行（上限 `16` 条、`8,000` 字节，超限从尾部保留并注明省略条数；显式 `summary` 仍保留 `16,000` 字节上限）。

### 4. 目标下一轮可靠注入与 A49/A50 互操作（`effect_worker.rs` + `orchestrator.rs`）

- **A49 互操作**：
  - 在 `compaction_blocker_reason` 中加入 `find_pending_merge_fork_note_in_db` 检查，目标存在未消费合回增量时阻断手动（`/compact`、`ThreadCompact`）、自动（`TurnSettled`）和空闲（`maybe_idle_compact`）压缩（直接落实 [a49-batch1.md](a49-batch1.md) 遗留的第 3 项）。
  - 若压缩笔记先产生、合回增量后到达：下一轮仍按 A49 开启全新会话（`native_thread_id = None`），同时注入 `[Context summary from previous compaction]` 与 `[Context handoff from merged fork]`，并在交付后一次性消费两者。
- **A50 互操作与单次消费**：
  - `execute_effect(OutboxEffect::StartTurn)` 使用 `sections: Vec<String>` 统一组装提示词，在 `Reuse`、`SwitchModelInSession`、`RestartAndResume`（保留原生句柄）、`CreateWithHandoff`（跨实例切换，保留可移植历史摘要）以及 `is_fork_first_turn` 全部路径下均注入 `[Context handoff from merged fork]`。
  - 排队后续运行、`open_session` 失败、未启动即取消的排队运行以及 `open_session` 期间被中断（`StartSkipped`）均不会吞掉合回增量。
  - 适配器已接受 `start_turn` 且 `effect_outbox` 结算为 `succeeded` 后、在 `TurnStarted` 到达前进程崩溃重启时，恢复后的下一轮不会重复注入合回增量。
  - 未消费合回与 `command_id` 回执在 SQLite 重启后保持幂等。

## 验证命令与结果

全部验证仅使用内存 SQLite、隔离临时目录（`std::env::temp_dir()` 随机子目录，结束即删）及假 `ProviderAdapter`；未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

```bash
cargo test --offline -p cgear-core --test a23_merge_fork_batch1 -- --test-threads=1 && \
cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1 && \
cargo test --offline -p cgear-core --test a49_compaction_batch1 -- --test-threads=1 && \
cargo test --offline -p cgear-core --test a50_transition_batch1 -- --test-threads=1 && \
cargo test --offline -p cgear-core --test a50_resume_handle -- --test-threads=1 && \
node scripts/check-repo.mjs
```

结果（`cgear-core` 库与测试均零警告）：

- `a23_merge_fork_batch1`：`9 passed; 0 failed`（0.33s）
  - `merge_fork_enforces_fork_relationship_and_project_boundary`
  - `merge_fork_rejects_archived_busy_queued_pending_request_and_handoff_lock`
  - `merge_fork_validates_stable_range_excludes_parent_history_and_unstable_runs`
  - `merge_fork_rejects_failed_only_fork_without_explicit_summary`
  - `merge_fork_injects_latest_delta_once_on_reuse_and_ignores_queued_followup`
  - `failed_open_cancelled_queued_and_interrupted_open_do_not_swallow_merge_delta`
  - `a49_interop_compaction_blocked_while_merge_pending_and_both_inject_when_compacted_first`
  - `a50_interop_provider_switch_and_model_switch_preserve_merge_delta`
  - `restart_preserves_idempotency_resumes_native_with_pending_merge_and_dedups_delivered`
- `phase2_resilience`：`15 passed; 0 failed`（0.34s）
- `a49_compaction_batch1`：`9 passed; 0 failed`（0.64s）
- `a50_transition_batch1`：`9 passed; 0 failed`（0.22s）
- `a50_resume_handle`：`6 passed; 0 failed`（0.42s）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

注：首次编译时 `orchestrator.rs` 存在 1 条 `used_bytes` 未使用赋值警告，已删除；首次运行 `a23_merge_fork_batch1` 时测试辅助查询误写 `ORDER BY id DESC`（`effect_outbox` 主键列为 `effect_id`），改为 `ORDER BY rowid DESC` 并显式断言 SQL 错误后全部通过。

## 未覆盖项与剩余跨模块依赖

以下能力需修改 `cgear-contracts`、`src/contracts.ts`、`schema.sql`、`projection.rs`、`cgear-server` 或 NSH 前端，留待协调者统一处理：

1. **带标签的 `sourcePoint` 契约（`run` / `checkpoint` / `latest_stable`）**：当前 `ThreadMergeFork` 仍为扁平 `sourceRunId`/`sourceItemId`，尚未支持按 `checkpointId` 或 `latest_stable`（带检查点的最新完成运行）合回。
2. **持久化 `context_transfers` 表与状态投影**：当前依赖 `turn_items` + `runs` + `effect_outbox` 推导待消费/已消费/被覆盖状态；缺少独立记录表以持久化 `basePoint`、`sourcePoint`、`targetRunId`、`status`（`pending`/`consumed`/`superseded`）和 `consumedAt` 并支持跨线程状态查询。
3. **MCP 线程合回工具（上游 `t3_thread_transfer`）**：需在 `cgear-server/src/mcp.rs` 新增工具及权限映射。
4. **UI 区间选择器（`src/ui/ChatHeader.tsx`）**：需配合契约扩展支持条目、检查点与最近稳定点选择，并展示待合回状态与冲突提示。
5. **其他边界说明**：
   - 未专门构造 `TurnSettled` 触发自动压缩的独立测试（共享 `compaction_blocker_reason` 已在 `manual` 与 `idle` 用例覆盖，且 `a49_compaction_batch1` 回归通过）。
   - 未覆盖适配器已接受 `start_turn`、但 `effect_outbox` 尚未写入 `succeeded` 前进程被硬杀的极端崩溃窗口（与 A49 边界相同）。
   - 未运行 `cgear-core` 其余测试文件、其他 crate 测试、`nsh check`/`nsh test` 及真实 CLI 端到端验收；`delivery-matrix.md` 与 `coverage.md` 未在本分支改动。
