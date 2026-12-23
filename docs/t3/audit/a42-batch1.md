# A42 批次 1：客户端双流同步防回退与删除墓碑（`EnvironmentStore`）

- 日期：2026-12-23
- 基线：`ef79c7b`（独立工作树分支 `mmq/4ff14fd5`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A42 线程状态同步
- 审计来源：`docs/t3/audit/review-runtime.md#L27`（仅限客户端 `EnvironmentStore` 流同步不变量；服务端未读/排序命令不在本批范围内）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/client-runtime/src/state/shellReducer.ts`（`applyShellStreamEvent`、`applyShellStreamEventsWithStatus`：同序号忽略、按快照与事件序列推进）
  - `packages/client-runtime/src/state/environmentShells.ts`（`removedAt: ReadonlyMap<ThreadId, number>` 记录线程删除序号，权威快照重置；仅在非重放时观察服务端时钟）
  - `packages/client-runtime/src/state/threadStream.ts`（`applyThreadStreamItem`：`item.sequence <= state.sequence` 忽略；保留分片历史游标）
  - `packages/client-runtime/src/state/environmentThreads.ts`（`setDeleted` 与 `deleted` 终态阻止迟到事件/增量/重新加载覆盖已删除线程；`applyEventsLocked` 合并应用增量并保护并发历史合并）

## 服务端序号定义核对

核对本地服务端源码（未修改协议或服务端）：

1. `crates/cgear-core/src/persistence/schema.sql:186-197`：`events.sequence` 为单库全局 `INTEGER PRIMARY KEY AUTOINCREMENT`，另有 `(aggregate_kind, stream_id, stream_version)` 唯一约束。
2. `crates/cgear-core/src/projection.rs:200,272,627`：`latest_seq(conn)` 返回 `MAX(sequence)`；`get_shell_snapshot` 与 `get_thread_detail` 均将 `seq` 设为 `latest_seq(conn)`。`get_shell_snapshot` 仅包含 `archived_at IS NULL` 的线程。
3. `crates/cgear-core/src/streams.rs` 与 `crates/cgear-server/src/http_ws.rs:652,680`：`ShellSubscription` 与每个 `ThreadSubscription` 在独立 `tokio::spawn` 任务中发送帧，两流之间可能乱序到达。
4. `crates/cgear-core/src/event_sink.rs:389` 与 `crates/cgear-core/src/streams.rs:157`：`TextDelta` 为临时帧，不写 `events` 表，携带当前 `latest_seq(conn)`，服务端按 `*seq >= self.head_seq` 转发；多条连续流式增量合法共享同一 `seq`。
5. `crates/cgear-core/src/orchestrator.rs:688,728,817,868,912,959,1233,1443`：线程元数据变更（包括 A22 显式接管解除 `fenced`）均更新 `thread.updated_at`。
6. `applyPeerThreadMessage` 消费远端环境事件，其 `seq` 与本地 `shellSeq` / `threadSeqMap` 完全无关。
7. HTTP `adoptHandoff`（`registry.ts:1601` -> `reconcileThreadShell`）返回 `ThreadShell` 但不带流 `seq`。

结论：本批实现**不假设 `shell` 与 `thread`（或远端 `peerThread`）流序号可直接比较**。仅在同一流内比较 `seq`；跨流与 HTTP `ThreadShell` 合并沿用领域字段比较 `shouldApplyReconciledThread`（`updatedAt` -> `linkOrigin.fenced` -> `handoff.updatedAt`）；线程删除墓碑 `removedThreadShellSeq` 仅在 `shell` 流内与 `shell.seq` 比较，在 `thread` 流和 `reconcileThreadShell` 中仅检查是否存在未清除的删除标记。

## 本批改动

仅修改以下文件（未修改 `registry.ts`、协议、schema、服务端或其他任务文件）：

- `src/runtime/environmentStore.ts`
  - 新增实例级私有状态（均在 `reset()` 清空，无模块级可变状态，保证多环境隔离）：
    - `hasShellSnapshot: boolean`
    - `threadSnapshotIds: Set<ThreadId>`
    - `peerThreadSnapshotKeys: Set<string>`
    - `removedThreadShellSeq: Map<ThreadId, number>`
    - `reconciledThreadShells: Map<ThreadId, ThreadShell>`
  - **同序号重复快照防护**：
    - `shell` 流在已收到过快照（`hasShellSnapshot === true`）且 `msg.seq === currentSeq` 时忽略重复 `snapshot`，避免覆盖 A22 `reconcileThreadShell` 结果、复活同序号删除的线程或制造无谓刷新。首次 `snapshot`（含 `seq: 0` 或先前仅收到 `threadUpserted` 尚未收到快照的情况）仍正常接受。
    - `thread` 与 `peerThread` 流在对应 `hasSnapshot === true` 且 `msg.seq === currentSeq` 时忽略重复 `snapshot`，避免清空 `prependEarlierItems` 分页历史、累积中的 `textDelta` 或 A22 接管状态；首次 `snapshot`（含 `seq: 0` 或仅由 `threadUpdated` 水合过但尚未收到快照的情况）仍正常接受。
    - `clearThreadCache`、`clearPeerThreadCache`、`removeThreadFromCache`、`reset` 同步清理对应快照标记。
  - **跨流乱序与 A22 HTTP 接管对账防护**：
    - `updateCachedThreadShell` 增加 `shouldApplyReconciledThread(detail.thread, thread)` 守卫，防止迟到的 `shell` `threadUpserted` / `snapshot` 将较新的 `detail.thread` 回退。
    - `applyStreamMessage` 在 `snapshot` 与 `threadUpdated`（含首次水合）合并时用 `shouldApplyReconciledThread` 保留较新的 `ThreadShell`。
    - `reconcileThreadShell` 记录待 WS 吸收的 `reconciledThreadShells`；当后续 `shell` `threadUpserted` 或 `snapshot` 早于该 HTTP 响应时仅推进 `shellSeq` 并保留已对账行（且不误标未读）；待更新的 WS 行到达后清除该记录；无待处理 HTTP 对账时，正常 `shell` `threadUpserted` 仍允许主机时钟回拨场景按 `shell.seq` 推进。
  - **删除墓碑防复活**：
    - `threadRemoved`、`projectRemoved` 及 `shell` `snapshot` 省略的线程均写入 `removedThreadShellSeq`（取最大 `shell.seq`）并清理 `reconciledThreadShells`、`threadDetails`、`threadSeqMap`、`threadSnapshotIds` 与未读标记。
    - 存在活跃墓碑时，`applyThreadMessageTo` 与 `reconcileThreadShell` 均丢弃迟到消息，不复活已删除线程；`shell` `snapshot` 忽略 `msg.seq <= removedSeq` 的条目；当 `shell` 收到 `msg.seq > removedSeq` 的 `threadUpserted` 或含该线程的 `snapshot` 时清除墓碑并恢复同步。
    - 墓碑仅作用于本地线程，不影响同 ID 的远端 `peerThread` 或其他环境的 `EnvironmentStore`。
  - **临时增量与路由一致性**：
    - `applyTextDelta` 在已有 `assistant_message` / `reasoning` 条目且 `streaming === false` 时忽略同序号迟到增量，不再追加文本或将 `streaming` 改回 `true`；流式条目仍可正常按 `seq >= currentSeq` 追加。
    - `applyStreamMessage` 在 `detail === undefined` 且 `msg.type === "synchronized"` 时不再伪造空 `ThreadDetail`。
    - `applyThreadMessageTo` 与 `applyPeerThreadMessage` 通过 `inferThreadId` 拒绝 `threadId` 不匹配的错路由帧。
- `src/runtime/streamSync.test.ts`（新增 7 个 NSH 测试用例，覆盖上述全部故障路径及修复前失败复现）。

## 验证命令与结果

1. **修复前复现（红）**：
   - 命令：`nsh test src/runtime/streamSync.test.ts`
   - 结果：`error 7 tests: 0 passed, 7 failed (14ms)` — 全部 7 个用例在修复前按预期复现失败：
     - 同序号重复 `shell` 快照将 A22 `fenced` 回退为 `true`
     - 同序号重复 `thread` 快照丢失 `item-1`（分页历史）、`stream-1`（增量）并回退 `fenced`
     - 跨流迟到 `shell` `threadUpserted` 将 `detail.thread.title` 从 `"v5"` 回退为 `"v2"`
     - 迟到 `shell` `threadUpserted` 将待吸收 A22 `reconcileThreadShell` 回退为 `fenced: true`
     - `threadRemoved` 后迟到 `thread` 增量重新水合已删除线程
     - 已定稿条目（`streaming: false`）被同序号 `textDelta` 追加 `" ghost"`
     - 未水合线程仅收到 `synchronized` 时伪造空 `ThreadDetail`

2. **修复后验证（绿）**：
   - 命令：`nsh check`
   - 结果：`✓ No type errors in src`
   - 命令：`nsh test src/runtime/streamSync.test.ts && nsh test src/runtime/handoffAdopt.test.ts && nsh test src/runtime/ws-fake.test.ts && nsh test src/runtime/smoke.test.ts`
   - 结果：
     - `src/runtime/streamSync.test.ts`：`7 passed, 0 failed (14ms)`
     - `src/runtime/handoffAdopt.test.ts`：`2 passed, 0 failed (30ms)`
     - `src/runtime/ws-fake.test.ts`：`6 passed, 0 failed (1.4s)`
     - `src/runtime/smoke.test.ts`：`25 passed, 0 failed (1.5s)`
   - 命令：`node scripts/check-repo.mjs`
   - 结果：`✓ check-repo passed (5 structural checks, 0 violations)`

3. **未接触项**：未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启，未修改 `crates/` 或 `registry.ts`。

## 未覆盖项与剩余依赖

- **服务端 A42 核心缺口（需协议/schema/服务端协调）**：
  - 服务端 read/visit 水位与 `thread.mark-unread` 命令、置顶/活跃列表顺序持久化、跨设备未读实时同步。当前 `unreadThreadIds` 仍为客户端本地内存信号。
- **跨流新建线程与迟到 `shell` 快照的理论边界**：
  - 若新建线程的 `thread.snapshot` 在其 `shell.threadUpserted` 之前到达，而同时一条更早的 `shell.snapshot`（不含该线程）后到，由于客户端不比较跨流 `seq`，该线程会被临时从 `threadDetails` 清除并写入快照省略墓碑，直到对应的 `shell.threadUpserted`（`seq > removedSeq`）到达清除墓碑。若需彻底区分“新线程尚未进壳快照”与“已删除线程”，需协调者决定是否引入显式删除标记/独立线程删除事件协议。
- **分页历史与迟到 HTTP 分页响应 / 新 `snapshot`**：
  - `msg.seq > currentSeq` 的较新权威 `snapshot` 仍按服务端有界窗口替换 `items`（与上游 `environmentThreads.ts` 一致）；若 `registry.ts` 发起的历史分页请求跨越了更新的 `snapshot` 才返回，需要 `registry.ts` 或 A46 不透明游标机制做请求代际校验（本批不改 `registry.ts`）。
- **已归档线程在重连快照中被省略**：
  - `get_shell_snapshot` 仅返回未归档线程，因此离线归档后的线程在重连快照中会被视为省略并写入墓碑；后续取消归档会发送更高 `shell.seq` 的 `threadUpserted` 并自动清除墓碑。若未来增加独立归档列表与归档流，需按新契约区分归档与删除。
- **实时服务端/Web UI 端到端验证**：
  - 本批仅在隔离 NSH 单元测试中验证 `EnvironmentStore`，未启动服务端、未打包 Web UI、未运行全量 `cargo test` 或 `nsh test` 其他 UI 文件。
