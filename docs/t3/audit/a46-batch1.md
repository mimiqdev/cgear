# A46 批次 1：`cgear-core` 历史投影真实轮次分组、字节预算与分页稳定

2026-12-23 [A24.1 联动](a24-batch1.md)　按条数分页现与主分页共享人工轮次判定。只有独立人工消息或轮次起始的人工输入计数，同轮追加和代理回传不计数。保留原始轮次预算限制纯自动历史。覆盖分页只含追加消息和只含代理输入的情况。

- 日期：2026-12-23
- 基线：`0523b0c`（独立工作树分支 `mmq/43548ee8`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A46 历史读取
- 审计来源：`docs/t3/audit/review-runtime.md#L31`（子代理提交仅限 `cgear-core` 历史投影与分页读取、独立 Rust 测试；未修改 `orchestrator.rs`、`effect_worker.rs`、`cgear-contracts`、`schema.sql`、`cgear-server` 或前端代码）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/threadHistoryPaging.ts`：
    - `THREAD_HISTORY_PAGE_POLICY`（`maxUserTurns: 10`, `maxItems: 75`, `maxTurnItems: 500`, `maxEncodedBytes: 1_048_576`, `trimUnmatchedTurn: true`）
    - `THREAD_HISTORY_MAX_RAW_TURNS`（`150`）
    - `OLDER_THREAD_HISTORY_PAGE_POLICY`（`maxUserTurns: 40`, `maxItems: 150`, `maxTurnItems: 1_000`, `maxRawTurns: 300`, `maxEncodedBytes: 2 * 1_048_576`）
    - `THREAD_HISTORY_JUMP_PAGE_POLICY`（`maxItems: 4_000`, `maxEncodedBytes: 8 * 1_048_576`）
    - `isThreadHistoryUserTurn`、`threadHistoryTurnStarts`、`selectOlderTimelinePage`、`olderHistoryPagePolicy`

## 本批对照发现

对照上游 `threadHistoryPaging.ts` 与本地 `orchestrator.rs` 写入语义（仅只读核对，未改 `orchestrator.rs`）：

1. **旧实现将全部 `TurnItem::UserMessage` 误计为用户轮次**：
   - 人类引导消息（`steer_turn` / `promote_queued_to_steer`，同 `run_id` 且晚于首条输入）被误计为独立用户轮次，导致单轮含多条引导时提前截断并虚增 `user_turn_count`。
   - 代理/系统唤醒消息（委派完成唤醒、重启续跑、子代理初始提示，`created_by: Actor::Agent`）被误计为人类用户轮次，并错误地将无人类消息的纯代理线程从 `max_items`（75/150）切换到 `max_turn_items`（500/1000）。
2. **缺少 `maxRawTurns`（150 / 300）上限**：人类线程后续跟大量代理/系统唤醒轮时无法按上游规则在 150/300 原始轮次处收敛，冷启动也未据此触发 `trim_unmatched_turn`。
3. **缺少跨页前缀人类轮次判断与单轮引导归属**：
   - 仅检查当前候选窗口，未判断分页游标之前是否存在真实人类轮次（长单轮翻到旧页时无法稳定启用 `max_turn_items`）。
   - `SystemNote` 作为某轮首条输入时未计入原始唤醒轮，而独立或轮中 `SystemNote` 也不应计入任何轮次。
4. **跳转加载 `list_turn_items_until_item` 会切断人类轮次**：命中人类轮次内部条目（如工具调用或回复）时立即停止，未回溯到该轮首条人类 `UserMessage`；同时 `user_turn_count` 也误计了引导与代理消息。
5. **缺少校验线程归属的单条读取助手**：`get_turn_item` 仅按 `id` 查询，未按 `(thread_id, id)` 隔离，无法直接用于后续 `getTurnItem` 契约校验线程归属。
6. **预解析开销**：`list_turn_items_with_policy` 原先对最多 `max_rows + 1` 行全部做 JSON 反序列化与再序列化，即便前几条已触发字节预算或轮次上限。

## 本批改动

仅修改以下文件（未修改 `orchestrator.rs`、`effect_worker.rs`、`cgear-contracts`、`schema.sql`、`cgear-server`、`src/`、`phase2_resilience.rs` 或共享文档）：

- `crates/cgear-core/src/projection.rs`
  - 新增并导出常量 `THREAD_HISTORY_MAX_RAW_TURNS = 150`、`OLDER_THREAD_HISTORY_MAX_RAW_TURNS = 300`，以及内部跳转常量 `JUMP_THREAD_HISTORY_MAX_ITEMS = 4_000`、`JUMP_THREAD_HISTORY_MAX_ENCODED_BYTES = 8 * 1_048_576`、`RUN_ID_QUERY_CHUNK_SIZE = 400`。
  - 2026-12-23 主线集成时将原始轮次预算设为独立字段 `ThreadHistoryPagePolicy.max_raw_turns`，初始 150，旧页 300。裁剪开关仅控制裁剪。NSH `fetchThreadItemsPage` 与服务端 `GET /api/threads/{thread_id}/items` 支持可选 `maxRawTurns`，普通分页时限制在 1–300，定位查询按独立预算。
  - 按 `(thread_id, run_id, ordinal)` 与 `created_by` 实现 `classify_history_turn_item` 与 `load_first_input_ordinals`（按 400 个 `run_id` 分块查询 `item_type IN ('user_message', 'system_note')` 的 `MIN(ordinal)`，规避 SQLite 参数上限并跨页生效）：
    - 人类 `UserMessage`（`created_by == Actor::User`）且为该 `run_id` 首条输入（或 `run_id: None`）→ 同时计为 `user_turn` 与 `raw_turn`。
    - 共享已有 `run_id` 且晚于首条输入的 `UserMessage`（引导消息）→ 不计 `user_turn`，不计 `raw_turn`。
    - `Actor::Agent` / `Actor::System` 的 `UserMessage` 首条输入 → 仅计 `raw_turn`，不计 `user_turn`。
    - `SystemNote` 仅在作为某 `run_id` 首条输入时计 `raw_turn`；轮中或 `run_id: None` 均不计。
  - 新增 `has_earlier_user_turn(conn, thread_id, upper_ordinal)` 通过 SQLite `json_extract(payload_json, '$.createdBy') = 'user'` 判断游标之前是否存在真实人类轮次，决定启用 `max_turn_items` 还是保持 `max_items`，并改为按需懒解析行，命中预算/轮次上限即停。
  - 保留超大条目保底准入（`selected.is_empty()` 时始终至少准入 1 条）、`trim_unmatched_turn` 截断后重算 `encoded_bytes`、游标严格前进及基于 SQLite `ordinal` 的重启稳定性。
  - 更新 `list_turn_items_until_item`：复用同一 `classify_history_turn_item` 统计 `user_turn_count`；当目标条目属于人类发起的运行且位于首条人类 `UserMessage` 之后时，在跳转预算（4,000 条 / 8 MiB）允许范围内回溯补齐该轮首条 `UserMessage`；若回溯首条超字节预算则保留目标条目并置 `has_earlier_items = true` 供下一页继续读取；独立 `SystemNote`（`run_id: None`）仍精确停在目标条目。
  - 新增 `ProjectionStore::get_turn_item_for_thread(conn, thread_id, item_id)`，按 `(thread_id, id)` 隔离读取被预算裁剪的单条条目。
- `crates/cgear-core/src/lib.rs`
  - 重导出 `THREAD_HISTORY_MAX_RAW_TURNS` 与 `OLDER_THREAD_HISTORY_MAX_RAW_TURNS`。
- `crates/cgear-core/tests/a46_history_paging.rs`（新增 10 个独立 Rust 集成测试）：
  - `steers_and_mid_run_system_notes_do_not_inflate_user_turns_or_split_turn`
  - `cross_page_steer_is_not_misclassified_as_human_turn_start`
  - `agent_only_thread_uses_max_items_not_max_turn_items`
  - `raw_turn_budget_counts_agent_wakes_and_first_system_note_only`
  - `initial_policy_stops_at_150_raw_turns_and_trims_while_older_policy_allows_300`
  - `oversized_items_advance_without_deadlock_gap_or_duplication`
  - `long_single_human_turn_trims_cold_open_then_loads_rest_with_max_turn_items`
  - `jump_until_item_keeps_human_turn_whole_and_stops_at_standalone_target`
  - `jump_until_item_retains_target_when_turn_start_exceeds_jump_byte_budget`
  - `pagination_is_complete_and_stable_across_database_restart`

## 验证命令与结果

1. `cargo test --offline -p cgear-core --test a46_history_paging -- --test-threads=1`
   - 结果：`10 passed; 0 failed; 0 ignored; finished in 0.99s`
2. `cargo test --offline -p cgear-core --test phase2_resilience -- --test-threads=1`
   - 结果：`15 passed; 0 failed; 0 ignored; finished in 0.23s`
3. `node scripts/check-repo.mjs`
   - 结果：`✓ check-repo passed (5 structural checks, 0 violations)`
4. 说明：仅使用隔离临时目录与临时 SQLite 文件，未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启，未修改 NSH/TS/UI 文件。

## 未覆盖项与剩余依赖（需协调者统一处理）

以下能力当前协议、`schema.sql` 或跨组接口不承载，不在本批范围内：

1. **不透明游标契约（`cgear-contracts` / `src/contracts.ts` / `http_ws.rs` / 客户端）**：
   - 上游 `encodeThreadHistoryCursor` 携带 `snapshotSequence`、`sourceThreadId`、`sourceItemId`、`position`、`ordinal`、`inclusive`、`deferredTurn`、`deferredSubagents`；当前 `ThreadItemsPage` 仅承载 `earliestLoadedItemId`（条目 ID 字符串）。
2. **显式 `inputIntent` 字段（`cgear-contracts` / `orchestrator.rs`）**：
   - 当前 `TurnItem::UserMessage` 无 `turn_start` / `queued_turn` / `steer` / `promoted_queued_to_steer` 字段；本批在 `cgear-core` 内基于 `(thread_id, run_id, ordinal)` 与 `created_by` 推导。若未来允许在同一运行首条出现非输入型 `SystemNote`，建议补充显式 `inputIntent` 或独立 `Notification` 变体。
3. **独立 `getTurnItem` HTTP/RPC 契约（`cgear-contracts` / `cgear-server` / `src/runtime`）**：
   - 本批仅在 `ProjectionStore` 新增校验线程归属的 `get_turn_item_for_thread`，尚未暴露 HTTP/RPC 路由及前端按需补取超大被裁条目的调用。
4. **定位辅助与缺口游标（`cgear-contracts` / `projection.rs` / `Timeline.tsx`）**：
   - 缺上游 `hasEarlierUserMessage`、`detachedPrompt` + `historyGapCursor`（大单轮冷启动拆分首条 prompt 与尾部窗口之间的缺口游标）以及 `missingInterruptRequests` / `retainedInterruptRequestTurnItems` 依赖保留。
5. **延迟工作分组（`deferredWork` / `selectDeferredWorkPage`）**：
   - 当前 `TurnItem` 与 `turn_items` 表无折叠锚点元数据（`deferredWork`、`attemptId`/`attemptStatus`、`persistentOutput`），也无展开折叠组的分页协议。
6. **分叉继承与远端历史合并（A21 / `cgear-contracts` / `cgear-server`）**：
   - 当前 `turn_items` 仅存本地线程条目，无上游 `visibility: "local" | "inherited"`、`sourceThreadId`、`sourceItemId` 与跨环境只读历史分页路由（`PeerLinkThreadHistoryInput` / `PeerLinkThreadItemInput`）。
7. **初始快照统一有界投影（`buildBoundedThreadProjection`）**：
   - 上游对 `messages`、`plans`、`contextHandoffs`、`visibleTurnItems` 与 `turnItems` 做统一控制面预算预留与双倍字节计费；当前 C-Gear `ThreadDetail` 仅携带单一 `items` 数组，且未在 `cgear-core` 内接入 `get_thread_items` 以上的控制面预算预留。
9. **端到端验证未运行**：
   - 本批未启动 `cgear-server`、未打包 Web UI、未运行 NSH 测试或全量 Rust workspace 测试（留待集成批次）。
