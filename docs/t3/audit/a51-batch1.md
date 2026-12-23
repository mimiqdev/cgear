# A51 额度恢复第 1 批：延迟/重置时刻解析、资格校验与幂等重试（`cgear-core`）

## 2026-12-23 主线集成校正

对照上游 Orchestrator.ts 的 usageLimitContinuationOfRunId 处理，将唤醒时的资格校验放入 RunSendMessage 提交事务，避免检查后队列变化仍然续跑。复用工作区 chrono 替代手写日历算法。先解析 RFC 3339 绝对时间，防止 retry-after 将年份当作秒数。绝对重置时刻可超过 600 秒，已测 42 秒与两小时的解析值，未进行两小时实等。相对延迟仍按 5 至 600 秒处理。A51 三项及 orchestration_v2_wave2 六项通过。进程重启后恢复定时器仍待实现。

## 独立分支原始记录

以下记录保留集成前的实现与验证范围。

- 日期：2026-12-23
- 基线：`7c0321c`（独立工作树分支 `mmq/addc1ea1`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A51 额度恢复
- 审计来源：[review-runtime.md](review-runtime.md#L36)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:makeSweep`
  - `apps/server/src/orchestration-v2/usageLimitRecovery.ts:limitRecoveryCommand`、`MAX_OVERDUE_ARM_MS`
  - `apps/server/src/orchestration-v2/ProjectionStore.ts:getLimitRecoveryCandidates`（`:7212-7396`）
- 本批改动范围（未改共享契约、`schema.sql`、`orchestrator.rs`、`projection.rs`、压缩或 `StartTurn` 区域、已有测试、`src/` 与路线图）：
  - `crates/cgear-core/src/effect_worker.rs`（仅额度恢复函数 `classify_usage_limit_retry_secs`、`extract_retry_delay_secs`、`maybe_schedule_usage_limit_retry` 及专属辅助函数）
  - `crates/cgear-core/tests/a51_usage_limit_batch1.rs`（新增独立测试）
  - `docs/t3/audit/a51-batch1.md`（本记录）

## 根因与本批改动

### 1. 延迟与重置时刻解析（`classify_usage_limit_retry_secs` / `extract_retry_delay_secs`）

- **旧问题**：
  - 仅按 `unit_part.starts_with('m') && !unit_part.starts_with("ms")` 判断分钟，导致 `retry in 30 more seconds`、`retry after 10 messages` 等非分钟词被误乘 60；
  - 忽略小时单位（`h`/`hr`/`hrs`/`hour`/`hours`），`try again in 2h` 被当成 `2s`（钳制为 `5s`），引发过早重试；
  - 不支持复合时长（如 `1m 30s`）、毫秒字段（`retry_after_ms`、`retryDelayMs` 等）及 `resets in`/`reset in` 文案；
  - 未解析 RFC 3339 重置时刻（`resetAt`/`reset_at`/`resets at`/`try again at`/`retry-after`），且已过期重置窗口仍会按默认 30s 启动重试循环。
- **新行为**：
  - 保留 `pub fn classify_usage_limit_retry_secs(&str, Option<&str>) -> Option<u64>` 签名及 `5..=600` 秒钳制、默认 `30s` 契约；内部委派 `classify_usage_limit_retry_secs_at(..., now_epoch_secs)`。
  - 新增 `RetryDelayUnit`、`duration_unit_multiplier_secs`、`parse_duration_secs`：按完整 ASCII 字母单位词匹配 `ms`/`s`/`m`/`h` 及其常见写法，支持复合时长累加，拒绝未知单位词避免误判；优先匹配 `*_ms` 毫秒字段，新增 `resets in`/`reset in`。
  - 新增 `extract_reset_at_epoch_secs` 与 `parse_rfc3339_epoch_secs_prefix`（无新增 crate 依赖，纯整数历法换算，支持 `Z` 与 `±HH:MM` 偏移及非零小数秒向上取整 1s）：
    - 未来重置时刻按 `reset - now` 钳制到 `5..=600`；
    - 已过期重置时刻（`reset <= now`）返回 `None`，避免过期窗口触发重试循环；
    - 无法解析的重置文案回退默认 `30s`。

### 2. 资格校验与不绕开 A45（`is_usage_limit_retry_eligible`）

- **旧问题**：`maybe_schedule_usage_limit_retry` 仅在记备注与唤醒前检查 `archived_at`、`is_handoff_locked`、`active_run_id`、`status == Error` 与 `latest_run_id`，未检查：
  - `thread.queue_held`（A45 队列暂停）；
  - 待审批/待答请求（`pending_request_count > 0` 或 `ProjectionStore::count_pending_requests > 0`）；
  - 目标 `failed_run` 是否仍存在、属于该线程、`status == RunStatus::Failed` 且 `thread.provider_instance_id == failed_run.provider_instance_id`；
  - 是否存在任何 `Running`、`Queued` 运行或 `ordinal > failed_run.ordinal` 的后续运行（含人工取消的排队替换项）；
  - 子代理父线程是否已删除或归档，以及对应 `delegated_task` 是否已处于 `Cancelled`/`Completed`/`ResultAvailable`。
- **新行为**：
  - 统一抽出 `is_usage_limit_retry_eligible(conn, thread_id, failed_run_id)`，在落盘重试备注前与 `tokio::time::sleep` 到点后复用同一判定。
  - 已删除、已归档、交接锁定、`queue_held`、有待处理请求、provider 实例已切换、存在活动/排队项或后续运行（含已人工取消的排队替换项）、父线程已归档/删除或委派任务已终态/有结果时，均拒绝自动启动，不绕开 A45。

### 3. 幂等重试（`usage_limit_resume_command_id` & `maybe_schedule_usage_limit_retry`）

- **旧问题**：
  - 同一 `failed_run_id` 收到重复 `TurnFailed` 事件时，未检查该运行是否已记过重试备注，会写入两条备注并派生两个定时器；
  - 定时器到点时使用随机 `CommandId::generate()`，无法利用 `command_receipts` 做命令级去重。
- **新行为**：
  - 新增确定性命令 ID `limit-resume:{thread_id}:{failed_run_id}`（`usage_limit_resume_command_id`）。
  - `is_usage_limit_retry_eligible` 先检查 `ProjectionStore::get_command_receipt`；若该 `command_id` 已有回执则跳过记备注与派发。
  - `maybe_schedule_usage_limit_retry` 落盘前新增同 `failed_run_id` 的重试备注去重（`already_scheduled_for_run`），同时保留原有线程级 `MAX_USAGE_LIMIT_RETRIES = 2` 上限。
  - 派发仍走 `RunSendMessage`（`created_by: Actor::Agent`、`creation_source: CreationSource::Server`、`model_selection: None`、`queue_if_running: false`）；若被拒绝或报错则记录日志，不再静默丢弃。

## 验证命令与结果

仅使用内存 SQLite 与假 `ProviderAdapter`，未接触线上服务或 DB，未重启服务，未改 `src/` 因此未运行 NSH 检查/测试。

- `cargo test --offline -p cgear-core --test a51_usage_limit_batch1 -- --test-threads=1`：`3 passed; 0 failed`（21.40s）
  - `classifier_parses_units_compound_ms_hours_and_reset_timestamps`：覆盖毫秒字段与单位、小时/分钟/复合时长、`resets in`/`reset in`、非分钟 `m` 词防误判、`0s` 钳制、非限流拒绝、未来 UTC 与 `+08:00` 偏移重置时刻、过期重置时刻拒绝、不可解析重置文案回退。
  - `eligibility_and_idempotency_guards_prevent_spurious_retries`：并行验证 13 个场景：
    - 重复 `TurnFailed` 事件仅记录 1 条备注并仅启动 1 次重试；
    - 睡眠期间删除线程不重试；
    - 睡眠期间归档线程不重试；
    - 睡眠期间 `queue_held = true` 不重试；
    - 失败时存在排队项不记备注不重试，且人工 `RunCancelQueued` 取消该替换排队项后仍不自动重试原失败运行；
    - 落盘备注后出现 `ordinal > failed_run.ordinal` 且已人工取消的排队替换项不重试；
    - 睡眠期间插入待处理 `RuntimeRequest` 不重试；
    - 睡眠期间进入 `Offered` 交接锁定不重试；
    - 睡眠期间 `ThreadUpdate` 切换 `provider_instance_id` 不重试（旧实例与新实例均不触发）；
    - 睡眠期间子代理父线程归档不重试；
    - 睡眠期间委派任务标记 `Cancelled` 不重试；
    - 睡眠期间用户发送新消息替代后不再重试；
    - 预置 `limit-resume:{thread_id}:{failed_run_id}` 命令回执时不记备注不重试。
  - `retry_cap_stops_after_max_usage_limit_retries`：连续限流失败在达到 `MAX_USAGE_LIMIT_RETRIES = 2` 后停止继续记备注或派发第 4 轮。
- `cargo test --offline -p cgear-core --test orchestration_v2_wave2 item12_compact_digest_and_usage_limit_classifier_and_auto_retry -- --test-threads=1`：`1 passed; 0 failed`（5.13s）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

## 未覆盖项与剩余依赖（需协调者统一处理）

本批在不修改 `cgear-contracts`、`schema.sql`、`orchestrator.rs`、`projection.rs`、`src/` 与路线图的约束下完成。完整对齐上游 A51 仍需：

1. **持久化恢复候选与重启唤醒（schema/契约依赖）**：当前重试定时器仍为进程内 `tokio::spawn`，服务重启后会丢失；上游 `ProjectionStore` 与 `UsageLimitRecoveryWorker` 基于持久化的 `limitRecovery`（`runId`/`resetAt`/`autoResume`/`requestId`）、`snoozedUntil`、`lastErrorClass`/`usageLimitResetAt` 扫描并计算 `getLimitRecoveryWakeAt`、`MAX_OVERDUE_ARM_MS`（24h），支持跨重启恢复与超过 `600s` 的真实重置时刻等待。
2. **设置项与 UI（契约/设置/前端依赖）**：缺 `autoResumeLimitedThreads`、`snoozeLimitedThreads` 设置、按线程取消/稍后处理控制与 `limitRecovery` 状态展示。
3. **TOCTOU 窗口（`orchestrator.rs` 范围）**：唤醒后先在 DB 锁内检查 `is_usage_limit_retry_eligible`，释放锁后再调用 `RunSendMessage`（`queue_if_running: false`）。若在该极短窗口内插入排队项但尚未改变 `thread.active_run_id`，`RunSendMessage` 本身不会拒绝排队项并存；长期应在 `orchestrator.rs` 增加专用的额度续跑命令/校验（对齐上游 `usageLimitContinuationOfRunId`）并在同一事务内校验。
4. **全局重试上限口径与拒绝回执**：本批保留线程级 `MAX_USAGE_LIMIT_RETRIES = 2` 备注计数，尚未区分“已成功恢复后的新一轮限流”；且若某次 `limit-resume:{thread_id}:{failed_run_id}` 首次尝试因并发竞态落盘为 `Rejected` 回执，本批不会自动重新武装同一 `failed_run_id`。
5. **未运行项**：未跑 `cgear-core` 其余测试集、其他 crate 测试、`nsh check`/前端测试及真实 CLI（`pi`/`codex`/`agy`）端到端验收；也未单独构造 `thread.lineage` 父线程被删除（仅覆盖父线程归档与委派任务取消）及真实 `RunSendMessage` 触发 `delegated_task` 完成/有结果态的用例。
