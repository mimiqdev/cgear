# 阶段 2：子代理面板（A41 第 1 批）

2026-12-23 线程关系入口调整。直接对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/chat/` 下的 `PanelLayoutControls.tsx`、`ThreadDetailsPanel.tsx`、`ThreadRelationshipsControl.tsx` 与 `ThreadSubagentsPanel.tsx`。C-Gear 采用弹出式详情。右上角方框菜单展示当前环境的父线程、直接分叉及活跃子代理，Previous agents 默认折叠，Subagents 打开完整列表。移除按轮和父轮不在当前页时的两类时间线任务卡。审批栏保留。未扩展远端关系与工作流协议。

`nsh check`、`nsh test`（394 项）与隔离 Chromium `node .agents/skills/verify/scripts/drive.mjs --approval`（64 项）通过。验证任务不占时间线、侧栏打开与停止、历史折叠及分叉往返。证据 `2026-12-23T15-22-53-187Z-0b35a3cd-63cb-4535-b7dd-5bfe7387038c/thread-details.png`。

2026-12-23 主线集成补验（以下保留分支记录）。主视图与侧栏共用状态栏。按客户端隔离停止锁，优先显示当前运行信息。实测侧栏打开子线程、主视图显示 effort、返回父线程、双击停止仅派发一次且服务端任务已取消。保留 C-Gear 子线程跟进输入，工作流分组与远端子代理未覆盖。 使用隔离 Chromium 和模拟 Pi，运行 `node .agents/skills/verify/scripts/drive.mjs --approval`，证据目录 `2026-12-23T12-54-04-271Z-f7087acd-5312-4f77-9194-f18b2156e733`。

- 日期：2026-12-23
- 基线：`baba9d1`（独立工作树分支 `mmq/8a4a7365`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L53`（A41 子代理面板）
- 范围限制：仅修改 `src/ui/SubagentsTab.tsx`，新增 `src/ui/subagents.ts`、`src/ui/SubagentStatusBar.tsx`、`src/ui/subagents.test.ts`、`src/ui/subagents.fixture.tsx`、`src/ui/subagents.test.tsx` 及本记录 `docs/t3/audit/a41-batch1.md`。未修改 `src/ui/Timeline.tsx`、`src/ui/Workspace.tsx`、`src/ui/ApprovalBar.tsx`、`src/ui/RightPanel.tsx`、`src/ui/icons.tsx`、`src/runtime/*`、`.agents/skills/verify/*`、`src/contracts.ts`、`schema.sql`、Rust crate 或 `docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、路线图等共享文档。保持 `SubagentsTab.tsx` 既有导出签名（`SubagentsTab`、`SideThreadPane`、`summarizeSubagents`、`isSubagentStatusActive`、`SubagentDisplayStatus`、`SubagentListEntry`、`SubagentSummary`）与 `RightPanel.tsx` 完全兼容。未接触线上服务或数据库，未重启服务，未再委派。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，简称 `T`）：
  - `T/apps/web/src/components/chat/ThreadSubagentsPanel.tsx`：层级缩进与导轨（depth 上限 3）、状态摘要底栏（`summarizeSubagentStatuses`）、子计数、分支差异展示、`Stop` / `Open in main view` 行操作与 `focus-visible` 焦点环、`resolvePanelSubagentStopTarget`。
  - `T/apps/web/src/components/chat/SideThreadPane.tsx`：`SubagentPaneHeader`（`Back to subagents`、状态/耗时、`Stop`、`Open in main view`、`Close`）、基于真实 `lineage.parentThreadId` 查找归属父线程的委派记录。
  - `T/apps/web/src/components/chat/ProviderSubagentBar.tsx` + `ReadOnlyComposerBar.tsx`：展示模型、推理 effort、运行态可访问播报及 `Open parent`。
  - `T/apps/web/src/components/chat/threadSubagentsPanel.logic.ts`：区分委派停止目标与普通中断目标、耗时输入结构。
- 本地基线（`baba9d1`）及委派/审批协议对照：
  - `crates/cgear-core/src/orchestrator.rs::OrchestrationCommand::DelegatedTaskCancel`（`:7080-7140`）与 `stop_delegated_task`（`:7618-7678`）：**原子取消委派任务 + 中断/取消子运行 + 清空 `has_pending_approval` / `has_pending_question` + 置 `task.status/work_state = Cancelled`**，并在任务已终态时拒绝重复取消。
  - `crates/cgear-core/src/orchestrator.rs::OrchestrationCommand::RunInterrupt`（`:5751-5835`）：仅中断子线程运行，**不会更新 `delegated_tasks` 行，也不会清除 `has_pending_approval` / `has_pending_question`**。
  - 原 `src/ui/SubagentsTab.tsx` 存在以下缺口与缺陷：
    1. 列表与侧栏停止按钮均直接派发 `runInterrupt`，导致取消活跃委派任务后任务记录与审批标记残留；
    2. 停止锁仅为组件局部 `stoppingId`/`stopping` 且在 `finally` 立即复位，列表 ↔ 侧栏切换或服务端事件到达前连点可重复派发取消；切线程后失败报错会串到新视图；
    3. 未区分 `hasPendingApproval` / `hasPendingQuestion` 与 `workState`（`waiting_for_children`、`result_available`、`queued`、`interrupted`）；未展示推理 effort、耗时、真实子代层级与 A24 回执/唤醒策略；
    4. `SideThreadPane` 仅查当前 `activeThreadId` 下的 `delegatedTasks`，缺少 `SubagentStatusBar` 与 `Open parent`；
    5. 行操作缺乏键盘焦点环、`Open in main view` 入口及列表上下/首尾键导航。

## 改动内容

### 1. 新增纯逻辑与防重追踪模块 `src/ui/subagents.ts`

- **进度与审批状态（保持 A24、A36 语义，不臆造 workflow 数据）**：
  - `resolveSubagentAttentionKind`、`resolveSubagentDisplayStatus`、`resolveSubagentProgressLabel`、`subagentStatusPillMeta`：区分 `Needs approval`（`Approval`）、`Needs input`（`Input`）、`Waiting on children`、`Queued`、`Running`、`Result ready`（`Ready`）、`Completed`（`Done`）、`Failed`、`Cancelled`、`Interrupted`、`Idle`。对外仍保留 `status: "waiting_approval"` 与 `RightPanel.tsx` 兼容。
  - `wakePolicyLabel`（仅非默认 `settled_only` → `On settle`、`silent` → `Silent`）与 `deliveryNoteForTask`（仅基于真实 `observedByParentRunId` / `notificationDisposedAt` 显示 `Delivered`、`Dismissed`、`Observed · dismissed`）。
  - `summarizeSubagents`：按真实 `lineage.parentThreadId` + `relationshipToParent === "subagent"` 递归收集后代（`visited` 环保护），记录 `depth`（视图缩进上限 3）、`childCount`、与根父线程不同的 `workspace.branch`、基于 `RunRecord`/`DelegatedTaskRecord` 的真实 `startedAt`/`completedAt`（无时间戳返回 `null`，不臆造），以及状态摘要统计（`waitingApprovalCount`、`waitingQuestionCount`、`resultReadyCount`、`failedCount`、`cancelledCount`）。
  - 同时修复一处实测发现的同步问题：`EnvironmentStore` 收到侧栏 `threadEvent: threadUpdated` 时只更新 `detail.thread` 而非 `store.threads()`；`summarizeSubagents` 与 `SubagentCancelTracker.prune` 现合并比较 `detail.thread` 与 `store.threads()` 中较新的 `updatedAt`，确保侧栏终态即时生效。
  - 不生成任何虚构的 workflow 分组、阶段或远端标记。
- **模型与 effort 解析**：
  - `resolveSubagentModelMeta` 复用 `./logic::findModelInfoForSelection`、`thinkingLabel` 与 `./modelPickerOptions::resolveModelOptionsState` / `PRIMARY_EFFORT_OPTION_IDS`；当目录暂无该模型但 `modelSelection.options` 显式携带 effort 参数时回退显示其标签；未声明且未设置时返回 `null`，不臆造默认 `"Off"`。
- **取消协议对齐与防重/切线程隔离**：
  - `resolveSubagentStopTarget`：当委派任务非终态且子线程尚未进入不同 `activeRunId` 的后续轮次时返回 `delegatedTask`（派发 `delegatedTaskCancel`）；对无委派任务记录的 subagent 线程、任务已终态但子线程仍有新活跃运行或已进入后续轮次的子线程返回 `run`（派发 `runInterrupt`）；否则返回 `null`。不在本面板添加竞争性审批按钮，审批/回答统一交由 `ApprovalBar`（保持 A36 单次尝试去重语义）。
  - `SubagentCancelTracker`：按 `(environmentId, taskId/runId)` 与 `(environmentId, childThreadId)` 跨列表/侧栏共享锁；`inFlight` 与 `accepted` 期间均禁止重复取消，仅在权威状态到达终态或切换到新 `runId`/`taskId` 时由 `prune` 释放；失败时清锁并按 `contextKey`（`envId\0parentId` 或 `envId\0pane:subId`）隔离错误，避免切换线程/环境后串显。
- **打开父线程解析**：
  - `findOwnerTaskForChild` 按 `childShell.lineage.parentThreadId` 优先、再回退 `fallbackParentThreadId` 查找真实归属委派任务。
  - `resolveOpenParentAction` 返回 `callback` / `main` / `already-active` / `null`，避免主视图已是父线程时静默无响应。

### 2. 新增状态条组件 `src/ui/SubagentStatusBar.tsx`

- 参照上游 `ProviderSubagentBar.tsx` 与 `ReadOnlyComposerBar.tsx`，置于 `SideThreadPane` 的 `Timeline` 与 `ApprovalBar`/`ChatComposer` 之间（保留 C-Gear 子线程可交互输入与审批能力）。
- 展示模型名、推理 effort、多服务商时的 provider 名称、状态徽标、真实耗时、A24 非默认唤醒/投递说明及可访问综合播报（`accessibilityLabel`）。
- 提供 `Open parent` 按钮（含 `focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring` 与清晰 `accessibilityLabel`）；无自定义回调且主视图已打开该父线程时禁用并显示 `Parent active`。

### 3. 更新 `src/ui/SubagentsTab.tsx`

- 新增可选非破坏 props：`onOpenParent?: (parentThreadId: ThreadId) => void`、`cancelTracker?: SubagentCancelTracker`。
- `SubagentsListView`：
  - 顶栏显示总数、`waiting`/`running` 计数，以及当当前主线程本身为 subagent 时的 `Parent` 跳转按钮；底栏显示 `formatSubagentSummaryFooter` 状态摘要。
  - 存在活跃项时按 1s 定时器刷新真实耗时，无活跃项或卸载时清理定时器。
  - 行内展示真实缩进导轨（最多 3 层）、`childCount`、状态徽标（补齐 `taskStatus` 与 `threadStatus` 参数以正确区分 `Interrupted`/`Cancelled`/`Queued`）、耗时、角色/摘要、模型与 effort、差异分支、A24 `wakePolicy`/`deliveryNote`。
  - **操作按钮常驻可见**（无 hover 隐藏），包含 `Stop`（锁定期间禁用并显示 `Stopping…`）与 `Open in main view`，全部配备 `focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring` 和语义化 `accessibilityLabel`。
  - 聚焦任意行按钮后通过 NSH `keymap.bind(..., { when: "notEditing" })` 支持 `ArrowDown`/`ArrowUp`/`Home`/`End` 移动真实焦点（`ViewRef.focus()`），切线程或行消失时清空聚焦状态。
  - 所有操作在触发时校验当前 `environmentId`（列表停止校验 `parentThreadId`）并快照目标，防止切换后误操作。
- `SideThreadPane`：
  - 使用 `findOwnerTaskForChild`、`resolveSubagentModelMeta`、`resolveSubagentStopTarget` 与共享 `SubagentCancelTracker`，接入 `SubagentStatusBar` 及错误横幅 `Dismiss` 操作（按 `(envId, pane:subId)` 隔离）。
  - 保持 `<Timeline>` → `<SubagentStatusBar>` → `<ApprovalBar>` → `<ChatComposer>` 顺序与现有订阅语义。

### 4. 新增测试

- `src/ui/subagents.test.ts`（13 项纯逻辑测试）：模型/effort 解析与缺失回退、`delegatedTaskCancel` vs `runInterrupt` vs `null` 选择、嵌套层级/环保护/分支差异/审批与提问区分/A24 说明/底栏摘要、`SubagentCancelTracker` 跨视图去重与错误隔离及终态释放、`resolveOpenParentAction`、`formatSubagentElapsed`。
- `src/ui/subagents.fixture.tsx` + `src/ui/subagents.test.tsx`（3 项无头 NSH Web UI 测试，隔离假网络，无真实服务或 DB）：
  1. 模型、effort、审批/Ready 徽标、嵌套层级、`On settle`、`wt/a`、常驻操作按钮、侧栏 `SubagentStatusBar`、`Parent active` 与嵌套子代理 `Open parent`（主视图跳转及自定义回调）；
  2. 活跃委派任务派发 `delegatedTaskCancel`（带 `parentThreadId`/`taskId`）、列表→侧栏切换期间保持锁定防重复取消、终态解锁、裸子线程失败重试派发 `runInterrupt` 且报错不串到 `parent-2` 或 `env-b`、切回 `parent-1` 保留报错并可重试至 `Interrupted`；
  3. `Tab` 进入列表后 `ArrowDown`+`Enter` 打开 `Nested Checker`、`End`+`Enter` 打开 `Completed Helper`、`Home`+`Enter` 打开 `Approval Helper`。

## 验证命令与结果

初跑发现并修复 3 处问题：
1. `src/ui/subagents.ts` 中 `.find` 回调内 TS 联合类型收窄（捕获 `taskTarget` 后通过 `nsh check`）。
2. `EnvironmentStore` 侧线程 `threadUpdated` 只更新 `detail.thread` 未更新 `threads()`，导致列表与 `prune` 滞后；已在 `summarizeSubagents` 与 `prune` 中按 `updatedAt` 合并取较新值。
3. `SubagentsListView` 传给 `subagentStatusPillMeta` 遗漏 `taskStatus`/`threadStatus`，导致中断运行误显示为 `Cancelled`；已补齐字段与传参。

复跑全部通过：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/subagents.test.ts`：`✓ 13 tests: 13 passed, 0 failed (40ms)`
- `nsh test src/ui/subagents.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (783ms)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (461ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未改动 Rust 代码，未运行 `cargo test`；未执行 `nsh package` Web 打包或真实 Chromium E2E。

## 未覆盖项与剩余依赖（需协调者统一处理）

1. **Workflow / 阶段分组与整体停止（B43 / 契约与后端依赖）**：当前 `src/contracts.ts` 与 `orchestrator.rs` 无 `workflow`、`phases`、`workflowName` 或 `stopWorkflow` 命令；待后端与契约建立后，再在 `SubagentsTab.tsx` 接入阶段折叠与整组停止，本批未臆造任何 workflow 数据。
2. **远端子代理行与跨机只读打开（A20/A21 / 契约依赖）**：`DelegatedTaskRecord` 尚无上游 `remoteChild` 关联字段，无法在子代理面板直接渲染远端机器标记或跨环境跳转。
3. **Provider 原生只读子代理状态条（契约/UI 决策）**：上游 `ProviderSubagentBar` 仅在 `provider_native` 只读线程替代输入栏；C-Gear 当前子代理侧栏统一保留 `ChatComposer` 以支持直接跟进。若后续区分只读原生子代理，需协调者统一调整契约、`Workspace` 与 `SubagentsTab`。
4. **主视图打开子线程时的状态条 / `RightPanel` 显式 `onOpenParent` 接线**：`RightPanel.tsx` 未在本次修改范围内；当前侧栏 `Open parent` 已可通过既有 `onOpenInMainView` 回退跳转父线程，主视图全屏查看子线程时若需显示 `SubagentStatusBar` 需后续在 `Workspace`/对话主视图接线。
5. **真实 Chromium 视觉、焦点环、窄宽布局与 live WS/SQLite E2E**：本批仅完成无头 `nsh/test`（`platform: "web"` + 假 HTTP）验证；需协调者集成后在隔离服务 + Chromium 中实测焦点环可见性、长标题/窄栏排版、以及与 `ApprovalBar` 联动的真实 `delegatedTaskCancel` 清审批流程。
6. **共享文档同步**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`ROADMAP.md` 等共享文档由协调者统一维护，本批未修改。
