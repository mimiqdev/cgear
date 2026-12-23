# A48 批次 1：`cgear-core` 裁剪后旧游标、空日志与订阅中途裁剪有界恢复

- 日期：2026-12-23
- 基线：`37b111b`（独立工作树分支 `mmq/387e0fba`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A48 事件存储维护
- 审计来源：`docs/t3/audit/review-runtime.md#L33`（仅限 `crates/cgear-core/src/{streams,event_sink,projection}.rs` 与独立测试；未引入新的清理策略，未修改 `cgear-contracts`、`schema.sql`、`cgear-server`、`src/` 或其他任务文件）
- 前置基线：A46（`cc7686c`）、A43（`2f4354b`）、A17（`37b111b`）已合入
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/ws.ts`（`1701-1770` 线程重放裁剪边界检查与读后复检；`2114-2118` shell 重放读后复检）
  - `apps/server/src/orchestration-v2/ShellStream.ts`（`48` `SHELL_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024`；`74-89` 游标位于高水位时免快照及按字节预算回退）
  - `apps/server/src/orchestration-v2/ThreadStream.ts`（`33-42` `THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576`、`isThreadReplayRawPayloadSafe`）
  - `apps/server/src/ws.test.ts`（`2873-2936` 游标低于裁剪边界回退快照；`3536-3545` 读中途裁剪复检；`3587` 游标位于高水位且低于裁剪边界时跳过快照）
  - `apps/server/src/orchestration-v2/ProjectionMaintenance.ts`（参照语义边界，未引入其时间窗/分批/清理策略）

## 本批核查与修正发现

1. **全量裁剪或外部删除后 `latest_seq` 回退为 `0`**：
   - 旧实现 `ProjectionStore::latest_seq` 仅查询 `COALESCE(MAX(sequence), 0) FROM events`。若所有事件行被删除（如直接调用 `prune_old_events(tx, 0, now)` 或外部清理），`latest_seq` 会回退为 `0`，低于 `events_pruned_through_seq` 和 SQLite `AUTOINCREMENT` 高水位；随后快照、`Synchronized` 与同序号临时 `TextDelta` 均会携带错误 `seq: 0`，导致客户端丢弃流式增量或拒绝快照。
   - 同时 `prune_old_events` 在传入负 `retention` 时 `head - retention` 会超过 `head`，可能把 `events_pruned_through_seq` 推到 `head` 之后。
2. **高水位游标在 `pruned_through_seq > head` 时的误快照，以及空日志被裁剪后的误同步**：
   - 旧实现 `streams.rs` 使用 `s <= head && s >= pruned`：
     - 对齐上游 `ws.ts:1714` 与 `ShellStream.ts:74`：当 `head > 0 && cursor == head` 时没有遗漏事件，即使 `pruned_through_seq > head` 也应返回 `Synchronized { seq: head }` 而非全量快照。
     - 当 `head == 0 && cursor == 0 && pruned_through_seq > 0`（空日志但已有裁剪水位）时必须回退快照，不能误判为新鲜空日志。
3. **订阅读取与快照缺少单一 WAL 读事务、读后复检及 `head_seq` 对齐**：
   - 旧实现 `ShellStream::subscribe` 与 `ThreadStream::subscribe` 在同一 `Mutex<Database>` 下执行多条独立 `SELECT`，面对另一 SQLite 连接的并发 WAL 裁剪时可能读到撕裂视图；且快照分支返回了之前读取的 `head` 而非 `snap.seq` / `detail.seq`。
   - 改为在 `TransactionBehavior::Deferred` 读事务内完成 `latest_seq`、`pruned_through_seq`、重放统计、范围读取、读后 `pruned_through_seq` 复检（`should_fallback_after_prune_recheck`）与快照读取；快照分支始终使用 `snap.seq` / `detail.seq` 作为订阅 `head_seq`。
4. **重放缺少原始字节预算与 shell SQL 过滤**：
   - 旧实现仅按事件数量（`MAX_SHELL_REPLAY_GAP = 1_000` / `MAX_THREAD_REPLAY_GAP = 256`）限制重放，单条超大工具输出可能放大内存占用；且 `ShellStream` 读取了全部事件再在 Rust 中丢弃非 shell 事件。
   - 新增 `ProjectionStore::read_replay_stats`（按 `LENGTH(CAST(payload_json AS BLOB))` 统计条数与字节数）与 `ProjectionStore::read_shell_events_range`（SQL 过滤 5 类 shell 事件），并定义 `MAX_SHELL_REPLAY_RAW_BYTES = 8 MiB` 与 `MAX_THREAD_REPLAY_RAW_BYTES = 1 MiB`；超预算时回退权威快照。`read_events_range` 原签名与语义保持不变。
5. **订阅中途 `Lagged` 恢复的缺口与已删除线程处理**：
   - 旧实现 `resync_snapshot()` 返回 `None` 时会吞掉 `Lagged` 并继续转发后续事件，可能静默跳过缺口；对于已在 `Lagged` 期间被删除的线程（A43），`ThreadSubscription` 会返回 `None` 后继续挂起在广播循环中。
   - 改为维护 `needs_resync`（未完成快照重同步前绝不转发后续增量，且在 `try_recv`/`recv` 中重试）及 `ThreadSubscription::closed`（`get_thread_detail` 返回 `Ok(None)` 时立即终止订阅并返回 `None`）。

## 本批改动

仅修改/新增以下文件（`event_sink.rs` 经核查已满足先提交后发布与原子裁剪语义，且自动受益于 `latest_seq` 修正，未做无谓改动；未修改 `lib.rs`、`cgear-contracts`、`schema.sql`、`cgear-server` 或前端文件）：

- `crates/cgear-core/src/projection.rs`
  - `latest_seq` 改为 `MAX(COALESCE((SELECT MAX(sequence) FROM events), 0), COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0))`。
  - `prune_old_events` 将 `cutoff` 钳制为 `head.saturating_sub(retention).min(head)`（不改变 `retention >= 0` 的既有清理策略）。
  - 新增 `read_replay_stats` 与 `read_shell_events_range`。
- `crates/cgear-core/src/streams.rs`
  - 新增 `MAX_SHELL_REPLAY_RAW_BYTES`、`MAX_THREAD_REPLAY_RAW_BYTES`、`classify_cursor`、`should_fallback_after_prune_recheck` 及 2 个纯函数单元测试。
  - `ShellStream::subscribe` 与 `ThreadStream::subscribe` 改用 `TransactionBehavior::Deferred` 一致读快照，补齐字节预算判断、shell SQL 过滤、读后裁剪水位复检、`snap.seq`/`detail.seq` 对齐 `head_seq`。
  - `ShellSubscription` 与 `ThreadSubscription` 的 `resync_snapshot` 使用 `DEFERRED` 读事务，增加 `needs_resync` 缺口防护与 `head_seq.max(snap.seq)`；`ThreadSubscription` 在线程已删除时通过 `ThreadResync::Deleted` 置 `closed = true` 并终止订阅。
- `crates/cgear-core/tests/a48_event_store_recovery.rs`（新增 8 个独立集成测试）：
  - `fresh_empty_log_handles_cursors_and_pruned_empty_log`
  - `stale_cursor_resyncs_snapshot_and_boundary_cursor_replays_cleanly`
  - `cursor_at_positive_head_skips_snapshot_even_when_pruned_passed_head`
  - `full_prune_preserves_monotonic_latest_seq_and_same_seq_text_deltas`
  - `mid_subscription_prune_and_lag_recovery_stay_bounded_and_independent`
  - `deleted_thread_during_replay_and_lag_respects_a43_semantics`
  - `replay_raw_byte_budget_bounds_thread_replay_without_false_shell_snapshot`
  - `materialized_replay_survives_prune_and_wal_concurrent_prune_stays_consistent`

## 保留不变量

- 独立过滤：`ShellStream` 仅输出 5 类 shell 事件，`ThreadStream` 仅输出目标 `thread_id` 事件。
- 全局序号：`events.sequence` 单调递增，全量裁剪后仍由 `sqlite_sequence` 保持高水位。
- 同序号 `TextDelta`：`*seq >= self.head_seq` 放行，全量裁剪与 `Lagged` 快照恢复后仍连续可达。
- A43 删除语义：`ThreadDeleted` 在 shell 重放中输出 `ThreadRemoved`，快照中省略；已删除线程的 `ThreadStream::subscribe` 在所有游标下返回 `Ok(None)`；`Lagged` 期间被删除的线程终止订阅。
- 未引入任何新的清理或保留策略，未接触真实库或线上服务。

## 验证命令与结果

1. `cargo test --offline -p cgear-core --lib streams::tests -- --test-threads=1`
   - 结果：`2 passed; 0 failed; 0 ignored; finished in 0.00s`
2. `cargo test --offline -p cgear-core --test a48_event_store_recovery -- --test-threads=1`
   - 结果：`8 passed; 0 failed; 0 ignored; finished in 0.71s`
3. `cargo test --offline -p cgear-core --test a46_history_paging -- --test-threads=1`
   - 结果：`10 passed; 0 failed; 0 ignored; finished in 1.01s`
4. `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`
   - 结果：`11 passed; 0 failed; 0 ignored; finished in 0.17s`
5. `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`
   - 结果：`4 passed; 0 failed; 0 ignored; finished in 0.31s`
6. `node scripts/check-repo.mjs`
   - 结果：`✓ check-repo passed (5 structural checks, 0 violations)`
7. 说明：全部测试仅使用内存 SQLite 与自动清理的隔离临时目录，未接触 `~/.local/share/cgear/cgear.db` 或线上服务，未重启。

## 未覆盖项与剩余依赖（需协调者统一处理）

1. **A48 清理策略与维护 API（超出本批“不引入新的清理策略”范围）**：
   - 时间窗/分批事务裁剪（上游 `RETAINED_EVENT_HISTORY = 1 day`、`PAGE_SIZE = 50`）。
   - 流头 / `thread.created` / 运行中 `run.updated` / `promptSequence` 锚点保护。
   - `command_receipts` 回收策略、已删除线程内容/外部残留（附件、工作树、终端、计划任务）清理。
   - `reclaimableBytes`、增量 `vacuum` 与维护预览/执行 HTTP/RPC 接口（`cgear-contracts`、`cgear-server`）。
2. **`next_stream_version` 在整条流被裁空后的表现**：
   - 当前按 `MAX(stream_version)` 计算，若某低频线程的全部事件被裁空，下一次写入会重新从 `1` 开始；不违反唯一约束也不影响全局 `sequence` 游标比较。若未来需要跨裁剪保持严格单调 `stream_version`，需结合流头保护或持久化水位（涉及清理策略或 schema）。

## 2026-12-23 主线集成

补测超过 8 MiB 的多字节项目事件，确认只返回最新项目快照。故障注入复现了广播积压后快照读取失败、无新事件时永久等待的问题。列表和线程的异步订阅现从 50 ms 开始退避，最长间隔 2 秒，成功前不消费后续帧。临时占用 SQLite 事务后释放，无需新事件即可收到两份快照。独立测试从 9/10 恢复至 10/10。

同一 DEFERRED 读事务内的二次查询仍使用同一快照。并发 WAL 裁剪的一致性由读事务保证，二次查询无法观测其他连接在事务中途提交的裁剪。实际裁剪和读取失败只在 Rust 隔离库验证。
