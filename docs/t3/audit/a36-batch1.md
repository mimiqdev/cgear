# 阶段 2：审批栏防重复、失败重试、并发收敛、切线防误答与权限门控（A36 第 1 批）

**2026-12-23 主线联调**　nsh check、nsh test 全部 96 项通过。使用独立 Web 包运行 `node .agents/skills/verify/scripts/drive.mjs --approval`，两个 Chromium 会话各提交一次，代理在两个 WS 帧均到达后放行，实测一份 accepted、一份 rejected，两个审批卡均消失，线程恢复 idle，模拟 Pi 收到一次答复。6 步通过，证据目录 2026-12-23T11-58-01-829Z-ccb1324f-7b6d-4a07-83bc-2ce5a0c4db6f。真实 CLI、物理双机、pushHooks 专用展示仍未验收。以下为独立批次记录。

- 日期：2026-12-23
- 基线：`ca2c5d5`（独立工作树分支 `mmq/1262c613`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L48`（A36 审批）
- 范围限制：仅修改 `src/ui/ApprovalBar.tsx`，新增 `src/ui/approvalBar.fixture.tsx`、`src/ui/approvalBar.test.tsx` 与本审计记录。未修改 `src/contracts.ts`、schema、服务端 Rust 代码、跨组接口、路线图或其他任务文件，未新增任何协议字段。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）：
  - `T/apps/web/src/components/chat/ComposerPendingApprovalActions.tsx`：按权限门控持久化审批选项（`option.scope !== "project" || canRememberApproval`）；提交期间禁用全部审批按钮并在触发前二次校验 `disabled || isResponding || !canRespond`。
  - `T/apps/web/src/components/chat/TimelinePendingApprovalRow.tsx`：区分可响应态（`responseCapability === "live"`）与禁用态，按 `respondingRequestIds` 防重复。
  - `T/apps/web/src/components/chat/ChildThreadApprovals.tsx`：子线程审批卡片以 `[environmentId, threadId, requestId]` 作为复合 key，绑定目标 `environmentId` 与 `threadId` 派发，独立跟踪 `responding` / `error` 并用 `role="alert"` 展示失败信息。
  - `T/apps/web/src/components/chat/PushHooksApprovalDetails.tsx`：`pushHooks` 专用审批详情展示（本批未修改契约，留作未覆盖项）。
- 本地基线 `ca2c5d5`：
  - `docs/t3/audit/review-ui.md#L48`（A36 审批）、`docs/t3/audit/phase1-approval-batch1.md`、`docs/t3/audit/approval-delivery-batch1.md`、`docs/t3/audit/approval-scope-batch1.md`。
  - `crates/cgear-core/src/orchestrator.rs:6543-6626`：`RuntimeRequestRespond` 校验请求归属、非 `pending` 拒收（`"already resolved"`）、轮次模式上限（`target_mode.is_above(max_mode)`）以及持久批准要求 `max_mode == RuntimeMode::FullAccess`。
  - `crates/cgear-core/src/orchestrator.rs:1134-1310`：`record_runtime_request_delivery_failure` 在可重试投递失败时将请求回退为 `pending`，并写入确定性 ID `turn-item:runtime-request-delivery-failure:{request_id}`（`code: "runtime_request_delivery_failed"`）的 `TurnItem::Error`。
  - `src/runtime/environmentStore.ts:588-598`：`requestUpdated` 对非 `pending` 状态立即从 `pendingRequests` 移除；`getThreadDetail` 读取 `detailsRevision()`。
  - `src/runtime/storage.ts:16-87`：`SavedEnvironment` 携带 `maxRuntimeMode`，不含 `scopes`。

## 改动内容

### `src/ui/ApprovalBar.tsx`

1. **同请求防重复与跨重挂载锁**
   - 引入按 `ClientRegistry` 隔离的 `WeakMap<ClientRegistry, ApprovalTracker>`，以 `${environmentId}\0${threadId}\0${requestId}` 唯一标识请求状态（不引入全局跨测试状态，Workspace 与 SubagentsTab 同显同一请求时亦共享同一把锁）。
   - `updateAttemptState` 以不可变对象拷贝 `{ ...prev }` 更新 `tracker.entries` 并递增 `revision`（首轮 `nsh test` 实际捕获了原地修改对象引用导致 NSH `Object.is` `computed` 不更新的缺陷，已修复）。
   - 在 `inFlight`（提交中）、`awaitingSync`（服务端返回 `accepted` 但尚未收到 `requestUpdated` 移除）与 `stale`（服务端已拒收为 `already resolved` / `not found` / `does not belong to thread`）状态下均禁用动作按钮并阻止派发；切走线程再切回仍保持锁定状态。

2. **失败可见、幂等重试与服务端投递失败回退**
   - 直接调用 `props.registry.dispatchCommand` 并按错误类型分类（`classifyDispatchFailure` / `classifyRejectedReceipt`）：
     - 不确定的传输/超时/5xx/408/429 失败保留 `pendingCommandId`（绑定 `payloadKey`），点击 Retry 或重试相同载荷复用同一 `commandId` 保障服务端单次执行；更换决定或备注时自动生成新 `commandId`。
     - 服务端已记录的 `rejected` 回执、4xx 明确拒绝与 `command_id_conflict` 清空 `pendingCommandId`，可重试类错误（如无活动会话）重试时使用新 `commandId`。
     - 权限拒绝与终态拒收（`"already resolved"` / `"not found"` / `"does not belong to thread"`）不显示 Retry 按钮。
   - 失败时保留已输入的 decline `feedback` 与问答草稿；将原函数式渲染替换为响应式 `RequestErrorRow` 组件，确保错误文本与 Retry 可用态随信号变化即时更新。
   - 读取既有 `TurnItem::Error`（ID `turn-item:runtime-request-delivery-failure:{requestId}`，无新增协议字段）：在审批卡片内直接展示服务端投递失败提示；当收到更新的投递失败条目时自动解除 `awaitingSync`，允许用户显式重试（发送新 `commandId`）。

3. **并发审批后卡片收敛**
   - 将委派子线程待审批列表 `childEntries` 从 `setInterval(..., 200)` 轮询改为纯 `computed()`（依赖 `store.getThreadDetail()` 的 `detailsRevision`），`requestUpdated` 到达后父/子审批卡片均立即收敛消失。
   - 修正 `unloadedChildTasks` 判断：仅在 `environmentStore.getThreadDetail(task.childThreadId) === null` 时显示 `"Loading details…"`，避免子线程已收敛但 `delegatedTask.hasPendingApproval` 尚未更新时残留占位横幅。
   - 当前线程/子线程的请求从 `pendingRequests` 移除且非 `inFlight` 时清理对应 `tracker` 记录，使后续由服务端投递失败重新打开的请求干净呈现。

4. **切换线程/环境不误答**
   - 主卡片与子卡片的 `<Each>` key 均包含 `environmentId` 与 `threadId`（子卡片另含 `taskId`），避免不同线程或环境存在相同 `requestId` 时复用组件实例导致备注/草稿/状态泄漏。
   - `RequestCard` 在挂载时固化不可变的 `targetEnvironmentId`、`targetThreadId`、`targetRequestId`，并在 `cleanup` 中标记 `disposed`。
   - `canDispatchNow()` 在派发前核验当前活动环境、`isTargetValid()`、目标 store 中该请求仍存在且为 `pending`，以及未超出权限上限；`onJump` 与占位横幅跳转亦校验活动环境一致。

5. **低权限不提供持久批准与上限门控**
   - 从响应式的 `props.registry.environments()`（回退 `getConnection(targetEnvironmentId)?.saved`）读取 `callerMaxMode`（默认 fail-closed 为 `"approval-required"`）。
   - 仅当 `callerMaxMode === "full-access"` 时在 More 菜单中渲染 `"Always allow this session"`（`acceptForSession`）、`"Always allow"`（`acceptAlways`）及分隔线；低权限（`approval-required` / `auto-accept-edits` / `auto`）仅保留 `"Cancel"`，并在 `dispatchAttempt` 内做防御性二次拦截。
   - 按 `orchestrator.rs:6592-6611` 口径计算提问轮次的 `requestRuntimeMode`（优先匹配 `run.runtimeMode`，回退 `thread.runtimeMode`）；超出 `callerMaxMode` 时显示警告横幅（`approval-mode-limit-{id}`）并禁用全部操作按钮与问答提交。

### `src/ui/approvalBar.fixture.tsx` 与 `src/ui/approvalBar.test.tsx`

新增 6 个隔离 UI 用例（使用模拟 HTTP 网络与独立 `ClientRegistry`，无真实服务或 DB）：
1. `same-request dedup holds in-flight lock across thread switches and locks after accept until requestUpdated`
2. `visible failure preserves note, retries idempotently on 5xx, uses fresh commandId after rejected receipt and delivery failure`
3. `concurrent approval loss hides Retry and both parent and child cards converge immediately`
4. `switching threads and environments with identical request IDs never leaks notes or mis-answers`
5. `lower permission hides persistent approvals and blocks above-ceiling requests while full-access shows all options`
6. `question request retries idempotently on 500 and converges on requestUpdated`

## 验证命令与结果

- 初跑：`nsh check && nsh test src/ui/approvalBar.test.tsx`
  - 捕获 `ApprovalTracker` 的 `Signal<number>` 类型注解问题（已改导入 `Signal`）与 `approvalBar.fixture.tsx` 3 处枚举/字段名拼写（已修正为 `subagent`、`RunRecord` 完整字段、`working`）。
  - 首轮运行暴露 1 个真实 UI 缺陷（`updateAttemptState` 原地变更引用导致 `computed` 不更新，卡片卡在 `"Submitting…"`），已改为不可变拷贝。
  - 首轮同时暴露测试 1 `nsh/test` 网络桩阻塞 `app.press` 导致 15s 超时（已改为 fixture 内延迟 `dispatchCommand` 门控并保留真实 HTTP 桩）、测试 5 复用同一 `requestId` 与同 `seq: 2` 快照被 `EnvironmentStore` 正常去重（已改为独立 `req-perm-{code}` 与递增 `seq`），以及禁用按钮断言需用 `rejects.toThrow(/disabled/i)`。
- 复跑：
  - `nsh check && nsh test src/ui/approvalBar.test.tsx && node scripts/check-repo.mjs`：通过
    - `✓ No type errors in src`
    - `✓ Bundled src/ui/approvalBar.fixture.tsx (248538 B in 26.4 ms)`
    - `✓ 6 tests: 6 passed, 0 failed (2.0s)`
    - `✓ check-repo passed (5 structural checks, 0 violations)`
  - `nsh test src/ui/ui.test.tsx`：通过（`✓ 1 test: 1 passed, 0 failed (719ms)`）
- 未运行项：未修改 Rust 代码，未运行 `cargo test`、Web 打包或线上服务/浏览器 E2E。

## 未覆盖项与剩余依赖

- **协议/契约依赖（需协调者处理，未擅自改动）**：
  - 上游 `PushHooksApprovalDetails` 对应的 `pushHooks` 结构化字段仍不在 `src/contracts.ts` 的 `RuntimeRequest` 中（A36 后续批次）。
  - 若需支持非 `full-access` 但具备 `AuthScope::AccessWrite`（上游 `CanRememberProjectApproval`）的会话记住项目审批，需协调者先在 `SavedEnvironment` / `Orchestrator` 中透传对应权限位，再放宽 `ApprovalBar` 的 `canGrantPersistent` 判断。
  - 当前 `ApprovalTracker` 仅按 `(environmentId, threadId, requestId)` 建键；若未来支持同 `environmentId` 在线重配对并复用同一 `requestId` 的测试/服务端语义，可考虑在 `registry` 层暴露或通知会话切换清理。
- **本批未覆盖的验证场景**：
  - 真实 `cgear-server` WebSocket 断线重连补漏与 UI `ApprovalBar` 的联合端到端验证（双客户端并发点击浏览器按钮）。
  - `SubagentsTab` 与主视图 `Workspace` 同时渲染同一子线程审批卡片时的实际 DOM 联合交互验证（共享 `WeakMap` 锁已实现）。
  - 真实 Pi / Codex / Antigravity 断管后 `runtime_request_delivery_failed` 的端到端流转。
  - 问答卡片（A35）的快捷键、附件、折叠与无回答 Dismiss（属 A35 范围）。
  - 跨机器远端审批（A21）在 `ApprovalBar` 中的专门路由与只读提示。
