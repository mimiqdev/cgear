# A54 检查点回退二步确认（批次 1）

2026-12-23 联合回归校正。并发构建时，两项测试的 120 ms 计时器在弹窗显示前切换线程。测试现以夹具按键在确认弹窗或请求已发出后触发切换，再显式交付迟到回复。4 项连续复测三轮通过。未改变生产回退行为。

2026-12-23 主线已接入 [Codex 回退](a54-batch1.md)。下文记录独立 UI 测试范围，尚未进行真实 CLI 与浏览器联合回退。

日期：2026-12-23
分支：`mmq/4ae3e8e3`
本地基线：`45e16a4`
上游参考：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
范围限定：仅改 `src/ui/ChangesTab.tsx`、独立 UI fixture/test 与本记录，未修改共享契约、schema、后端 crate、`delivery-matrix.md` 或 `ROADMAP.md`。

## 1. 上游与本地依据

- 上游 UI：
  - `apps/web/src/components/chat/ChatOverlayHosts.tsx`（`RevertConfirmHost`）：显式 `<AlertDialog>` 二步确认、取消按钮与破坏性确认操作。
  - `apps/web/src/components/chat/useTimelineRewind.ts`（`useTimelineRewind`）：运行/忙碌阻止回退、调用前先弹出确认框。
  - `apps/web/src/components/chat/TimelineUserMessageRow.tsx`（`RevertUserMessageButton`）：回退进行中或工作期间禁用入口。
  - `apps/web/src/components/chat/chatViewSend.ts`（`rewindToMessage`）：失败回传错误信息，不静默吞掉。
- 本地审计：`docs/t3/audit/review-runtime.md` A54 行（Codex 回退：明确提示回退范围、阻止部分恢复/失败一致性与会话状态说明）。
- 现有本地 API（未变更）：
  - `src/runtime/registry.ts`：`ClientRegistry.rollbackCheckpoint(env, threadId, runId)`
  - `src/runtime/rpcClient.ts`：`rollbackCheckpoint`（`POST /api/threads/{threadId}/checkpoints/{runId}/rollback`，失败抛出 `RpcHttpError`）
  - `crates/cgear-server/src/workspace_api.rs`：`post_checkpoint_rollback`（403/404/409/500 错误映射）
  - `crates/cgear-core/src/orchestrator.rs`：`execute_checkpoint_rollback`（检查 `active_run_id` 与 `RunStatus::is_active()` 即 `queued`/`running`）、`check_handoff_mutation_lock`（`released`/`offered`/`transferring` 锁定，`adopted`/`cancelled`/`failed` 解锁）。

## 2. 本批改动

- `src/ui/ChangesTab.tsx`：
  - 沿用现有 `checkpoint-rollback-${checkpoint.id}` 入口和 `props.registry.rollbackCheckpoint(env, tid, checkpoint.runId)` API，将原本点击即触发改为打开模态 `<Dialog>`（`testID="checkpoint-rollback-dialog"`）二步确认；`<Dialog>` 置于根 `<View>` 末尾（全部 `<Scroll class="flex-1">` 之后），满足 `check-repo.mjs` `dialog-flex-scroll-height` 规则。
  - 确认框明确说明：工作区文件将恢复到该检查点（可能撤销该 Run 之后的改动），若当前会话支持，目标之后的原生会话历史也可能回退，本地时间线历史记录保留。
  - 取消（`checkpoint-rollback-cancel` / 关闭图标 / 外部关闭）不发送请求并清空错误状态。
  - 禁用与原因说明覆盖：
    - 检查点未完成：`pending`、`failed`（保留原有 `checkpoint.error` 显示）。
    - 线程忙碌：`status === "running"`、`status === "waiting_approval"`、`activeRunId !== null`，以及当前线程详情 `runs` 中存在 `queued` 或 `running` 运行。
    - 线程归档：`archivedAt !== null`（徽章 `Archived`）。
    - 交接锁定：`handoff.status` 为 `offered`（`Handoff pending`）、`transferring`（`Handoff active`）或 `released`（`Read-only`）；终态 `adopted`（未加锁）、`cancelled`、`failed` 不误禁用。
    - 已有回退进行中：其余检查点行禁用并提示等待当前回退完成。
    - 确认框打开期间若目标检查点消失/变态或线程变为忙碌/归档/交接锁定，实时禁用确认按钮并展示 `checkpoint-rollback-blocked-reason`，不发送请求。
  - 防双击与切线程/环境误答：
    - 增加同步 `rollbackInFlight` 锁、`rollingBackId` 状态与 `rollbackGeneration` 世代号；确认进行中禁用确认与取消按钮。
    - 切换线程或环境时重置 `pendingRollback`、`rollingBackId`、`rollbackError`、`rollbackSuccess`、`rollbackInFlight` 并递增 `rollbackGeneration`。
    - 请求返回或报错时再次核对 `rollbackGeneration`、当前 `environmentId` 与 `threadId`，丢弃过期响应，避免污染新线程/环境或误触发 `refresh()`。
  - 拒绝与失败展示：使用 `RpcHttpError` 按 403/409/404/其它状态在确认框内 `checkpoint-rollback-error` 展示可理解的拒绝或失败原因；成功后关闭确认框并在检查点区展示 `checkpoint-rollback-success`（说明本地时间线历史已保留）。
- `src/ui/checkpointRollback.fixture.tsx` & `src/ui/checkpointRollback.test.tsx`：
  - 独立 fixture 与 4 条 NSH UI 测试，覆盖：
    1. 未完成（`pending`/`failed`）禁用并解释且不弹窗；点击已捕获检查点弹窗含范围与历史保留说明；取消零请求；403/409/404 错误提示展示；重试成功关闭弹窗并提示本地历史保留。
    2. `running`、`queued`、`waiting_approval`、`archived`、`offered`、`transferring`、`released` 全部禁用并显示对应徽章与原因；`adopted` 允许打开确认框。
    3. 确认框打开后后台切换线程会自动关闭且零请求；回退请求挂起时双击确认只发起 1 次调用且确认/取消均禁用。
    4. 回退请求在途中切换线程后的迟到 409 拒绝不会泄露错误或刷新目标线程；切换环境后的迟到成功不会泄露成功提示或刷新目标环境；确认框打开期间线程变为运行中会实时禁用确认并展示警告且零请求。

## 3. 验证命令与结果

- `node scripts/check-repo.mjs`：通过（`5 structural checks, 0 violations`）。
- `nsh check`：通过（`No type errors in src`）。
- `nsh test src/ui/checkpointRollback.test.tsx`：4/4 通过（1.9s；4 条用例全绿）。
- 未触碰线上服务、数据库或重启脚本；未运行 Rust 测试（未修改 `crates/`）。

## 4. 未覆盖项与剩余依赖

- 未修改共享契约、后端回退接口及路线图状态；Codex 原生 `rollbackThread` 接入、失败阻止部分恢复及回退后原生会话一致性仍由协调者处理。
- 尚未基于真实 `cgear-server` + 假 Codex CLI 进行端到端联调（验证原生会话与检查点回退后的完整 UI/时间线一致性）。
- 未覆盖后端未来可能新增的细粒度字段（例如按检查点动态上报 `supportsConversationRollback` 或精确返回哪些仓库/会话未回退）。若后续需要区分“仅文件回退 / 文件+原生会话回退 / 不支持原生回退”选项，需先更新 `src/contracts.ts` 与后端接口。
- 未运行全量 `nsh test` 套件或打包/浏览器视觉验证（`nsh package` / `/verify`），留待集成阶段统一执行。
