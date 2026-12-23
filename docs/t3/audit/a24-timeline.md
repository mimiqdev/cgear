# 阶段 1：A24 时间线委派通知与用户消息分流（第 1 批）

## 2026-12-24 · A24.5–6 归组与跨线程定位

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/client-runtime/src/state/subagentRuntime.ts` 125–152 与 `apps/web/src/components/chat/MessagesTimeline.logic.ts` 1253–1328。只有所有来源任务同属可见的人工父轮、自动唤醒已完成并有完整回复且没有跨过其他提问时，才将回执收至原轮次。原文可展开，回复顺序和引用 ID 保留。失败、提问与缺少父轮的回执保留独立显示。

跨线程定位等待上下文重置完成，避免新请求的滚动定时器被旧线程清除。`nsh check` 和通知、缩略导航、引用、计划、Markdown、队列的 12 个测试文件共 55 项通过。隔离 Chromium `drive.mjs --approval` 72 项通过，含 `delegation-fold` 与 `search-jump`。

2026-12-24 [合并回执](a24-batch1.md)以多个任务 ID 标识来源，点开进入子代理列表。单条回执仍直达对应子线程。

## 2026-12-24 主线集成与复测

- `cargo check --offline --workspace --tests`、`nsh check` 通过。核心 A24、A45、A51、phase2_resilience、orchestration_v2_alignment 共 41 项通过。增加标题快照后重跑其中 A24 和 orchestration_v2_alignment 17 项通过。NSH 通知、队列、缩略导航、输入隔离、引用、提议计划、Markdown、布局及子代理面板共 47 项通过，引用测试仍有既有 reveal 布局警告。
- `cargo build --release --offline --bin cgear`、`nsh package . --target web -o .nsh/out/web` 后运行 `node .agents/skills/verify/scripts/drive.mjs --approval`。初测回执首行包含内部 ID，改为保存投递时标题。两次跨线程检索定位被初始滚动干扰，对照上游 `MessagesTimeline.tsx` 的恢复顺序，在请求跳转期间禁用贴底更新，延迟 32ms 无动画定位。复测 70 项通过，证据目录 `.agents/skills/verify/.evidence/2026-12-23T16-00-06-822Z-152d3bc3-77db-495f-b7de-22cad309af62/`。实际浏览器用隔离服务和模拟 Pi，未重启开发服务。


独立提交 `99d24fd` 基于 A24.2 之前的版本。主线保留 A37 人工轮次判定。时间线按代理、服务端和发送线程区分更新与人工输入。状态和标题使用投递时保存的 `notification`，不根据正文推断。没有结构化来源的代理更新只展示首行，不推断状态。连续多条成功回执仅在原父轮一致时默认合并成可展开的一行，混合失败、取消或待答请求的组保持逐行可见。搜索命中时展开组及正文。工作台从回执打开右侧子线程，父线程保持选中。

对照上游 `739704f1` 的 `MessagesTimeline.logic.ts` 与 `RightPanelSurfaceContent.tsx`。本批仅收起连续成功通知，尚未按全部任务的派发归属合并助手回复，也不改变实际唤醒次数。

- 日期：2026-12-23
- 基线：`a72532927120cbbc55392022abff2ec27e9856a2`（独立工作树分支 `mmq/c700eea9`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A24 委派回执（时间线展示分流）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/provider-core/src/server/notification.ts`：`backgroundWorkNotification`、`delegatedCompletionNotification`、`notificationTurnItem`（把 `user_message` 派生为结构化 `notification`，保留 `source/outcome/summary/threads/detail`，移除原用户消息字段）
  - `apps/web/src/components/chat/MessagesTimeline.logic.ts`：notification 作为独立 work/response boundary；连续 wake 折叠、`createSubagentWakeMatcher`、`isStandaloneNotification`、`resolveUserMessagePresentation` 归属分流
  - `packages/client-runtime/src/state/subagentRuntime.ts`：`createSubagentWakeMatcher`、子代理活跃/终态判定与历史回传关联
  - `packages/client-runtime/src/userMessage.ts`：用户消息归属（`agent`/`t3code`/`automation`/`guest`）
  - `apps/web/src/components/chat/TimelineWorkEntryRow.tsx`、`V2LifecycleRow.tsx`：紧凑 notification 行、单行摘要、展开详情、打开子线程入口与结果状态
- 审计来源：`docs/t3/audit/review-runtime.md` A24 行（`settled_only`、投递与回执差距）、`docs/t3/audit/review-ui.md` A37/A41 相关行
- 范围限制：仅修改 `src/ui/Timeline.tsx`、`src/ui/timelineMinimap.ts`，新增独立辅助/测试 `src/ui/timelineNotifications.ts`、`src/ui/timelineNotifications.test.ts`、`src/ui/timelineNotifications.fixture.tsx`、`src/ui/timelineNotifications.test.tsx` 及本记录。未修改 `src/contracts.ts`、`schema.sql`、Rust crate、依赖、`src/ui/Workspace.tsx`、`ChatHeader.tsx`、`RightPanel.tsx`、`ThreadRelationshipsControl.tsx`、`timelineMinimap` 的 UI 组件、路线图或其他任务文件；未接触线上服务、真实配置或数据库，未重启服务，未再委派。

## 核对结论与实现

### 1. 基于可靠元数据分流（不靠文本判断、不篡改历史）

C-Gear 当前 `TurnItem` 契约没有上游 `notification`/`OrchestrationV2Notification` 字段，历史表只持久化原始 `user_message`。新增 `src/ui/timelineNotifications.ts` 只在读取时派生展示结构，不回写或修改任何条目：

- `isSubagentReturnMessage(item)` 的判定条件严格为已持久化元数据：
  - `item.type === "user_message"`
  - `item.createdBy === "agent"`
  - `item.creationSource === "server"`
  - `item.senderThreadId` 存在且非空白
- 该判定自然排除：
  - 人类消息（`createdBy: user`），即使正文完全伪装成委派回执；
  - MCP 派发给子线程的原始任务（`creationSource: "mcp"`，`senderThreadId` 指向父线程）；
  - 目标/定时任务/PR/额度恢复等无 `senderThreadId` 的 `agent/server` 自动消息；
  - `provider` 来源消息与非 `user_message` 条目。
- `deriveDelegationNotification` 仅输出结构化对象：`id`、`threadId`、`runId`、`childThreadId`、`createdAt`、原样 `text`、单行 `preview` 与附件列表。完全不读取 `ThreadDetail.delegatedTasks` 的当前 `workState/status/summary/hasPendingQuestion`，避免把当前任务状态冒充历史；不基于文本内容判断来源或结果。

### 2. 时间线展示与交互（`src/ui/Timeline.tsx`）

- 新增 `delegation_notifications` 时间线分段，仅合并“连续”的委派回传；中间出现用户消息、助手回复、推理/工具组时断开。
- 不再用右侧用户气泡渲染委派回传：左侧紧凑 notification 行，默认单行（`bot` 图标 + 原文首个非空行预览 + 展开箭头），不写入用户消息分组。
- 连续回传位于同一紧凑分组容器，显示 `N agent updates` 计数；每条回传仍各自占一行可见，不折叠隐藏，因此失败、取消、待答问题等原始首行内容默认可见。
- 点击行展开完整原文：按原始行逐行渲染（不截断文本），同时展示附件名；再次点击收起。展开状态仅为本地组件瞬态，切换环境/线程时重置。
- 每行提供独立“打开子线程”按钮（`externalLink`）：默认调用 `registry.selectThread(childThreadId)` 切到子线程；`TimelineProps` 新增可选 `onOpenThread` 供后续 `Workspace`/侧栏集成改为打开检查器或侧线程。MCP 原始任务在子线程中仍按普通用户气泡显示。
- 保留并扩展搜索/定位：
  - `turnItemSearchText` 原本覆盖 `user_message.text`，回传原文（含展开体内的后续行）仍可被 `mod+f` 搜索；
  - 搜索/`requestedItemId` 跳转到回传时自动展开该行，并保留逐条 `itemRefs`、搜索命中和当前命中的高亮环；
  - `requestedItemId` 命中与分页加载逻辑保持原有行为。
- 未改动右上角线程关系入口（`ChatHeader`/`ThreadRelationshipsControl`）；在无头夹具中与 `Timeline` 并存并验证仍展示 `Subagents (N)`。
- 用户消息行补充 `testID="timeline-user-message-<id>"` 以便无头断言分流，不改变既有外观和交互。

### 3. 人工缩略导航排除委派回传（`src/ui/timelineMinimap.ts`）

- `deriveTimelineMinimapItems` 跳过 `isSubagentReturnMessage` 条目，只保留人工/非回传 `user_message` 轮次。
- `resolveFinalAssistantTextForTurn` 不再在子代理回传处截断：回传后的最终助手文本仍归入前一轮缩略预览，与上游 notification 作为独立行、不属于用户消息轮次的行为一致。

### 4. 新增测试

- `src/ui/timelineNotifications.test.ts`（4 项纯逻辑测试）：
  1. 元数据判定矩阵：正常回传、空正文/附件回传、人类伪装文本、`agent/mcp` 子线程原始任务、`agent/server` 无 sender、`provider`、空 sender、助手/推理条目；
  2. 派生结构字段、首行预览回退、附件与原文保留、输入不变；
  3. 连续回传分组边界（用户/助手/推理分隔）与源数组不变；
  4. 缩略导航排除回传、跨回传保留助手预览、单人工轮次加多条回传仍只计 1 轮。
- `src/ui/timelineNotifications.fixture.tsx` + `src/ui/timelineNotifications.test.tsx`（2 项无头 NSH Web 测试，隔离配对响应、内存 store，无真实服务/DB）：
  1. 验证用户气泡与引用按钮保留；回传不是用户气泡；连续 4 条紧凑分组且 `[failed]`、`[cancelled]`、`pending question` 默认可见；单条回传独立分组；当前任务状态（`STALE-TASK-STATE-*`/`Current title`）不泄漏；伪装文本人类消息仍是气泡；展开/收起完整原文；右上角线程关系入口仍显示 `Subagents (5)`；人工气泡引用回调正常；
  2. 验证搜索展开体内文本（`1 / 1`）并自动展开；`requestedItemId` 跳转展开目标回传；单人工轮次 + 2 条回传时缩略导航隐藏；切换线程隔离展开状态；打开子线程后切到 `t-child-1`，MCP 原始任务仍为气泡并显示子线程助手回复。

## 验证命令与结果

仅使用无头 NSH 与隔离内存快照，未接触线上服务或数据库；未改 Rust 代码，未运行 `cargo test`；未执行 `nsh package` 或真实 Chromium E2E。

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/timelineNotifications.test.ts`：`✓ 4 tests: 4 passed, 0 failed (8ms)`
- `nsh test src/ui/timelineNotifications.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (369ms)`
- `nsh test src/ui/timelineMinimap.test.ts`：`✓ 7 tests: 7 passed, 0 failed (9ms)`
- `nsh test src/ui/timelineMinimap.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (712ms)`
- `nsh test src/ui/markdownExtensions.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (380ms)`
- `nsh test src/ui/proposedPlan.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (718ms)`
- `nsh test src/ui/assistantCitations.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (809ms)`（含既有 `warn reveal: view 90 is not laid out`，与改动无关）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

## 未覆盖项与剩余依赖（需协调者统一处理）

1. **结构化 notification 历史契约（共享契约/后端依赖）**：上游在服务端把通知持久化为 `notification` 条目并携带 `source/outcome/summary/threads/detail`（`notification.ts:notificationTurnItem`、`OrchestrationV2Notification`），C-Gear 历史仍只有无结构 `user_message`。因此本批无法在不解析文本、不误用当前 `delegatedTasks` 状态的前提下结构化输出 `completed/failed/cancelled/updated/question` 徽标或通知分组结果；失败/取消/问题目前依靠原始首行与完整原文保持可见。后续需在 `cgear-contracts`/`schema.sql`/`orchestrator.rs` 持久化对应结构，再在 `timelineNotifications.ts` 切换到结构化字段。
2. **打开子线程的最终宿主入口**：当前默认 `registry.selectThread` 在主视图切到子线程，`Workspace`/`RightPanel` 尚未接线；已在 `TimelineProps` 留出可选 `onOpenThread`，协调者集成时可改为打开右上角线程/检查器面板，同时保留现有右上角入口。
3. **待答问题/审批的独立可操作控件**：本批只保证子代理提问回传行默认可见并可展开原文；回答/审批仍走既有 `ApprovalBar`/审批卡（等待审批子线程），未在通知行内嵌回答表单。
4. **真实浏览器视觉与长标题截断**：未运行 `nsh package` 或隔离 Chromium；单行预览在超长任务标题场景下可能先截断尾部状态文本（完整原文可在展开后查看），紧凑分组间距、悬停/焦点态与窄侧栏表现待真实浏览器验收。
5. **真实 WS/SQLite 端到端**：无头夹具使用隔离 HTTP 配对响应与内存 store 快照，未连接真实服务或 SQLite；真实服务推送历史快照、分页与切线程订阅待协调者集成验证。
