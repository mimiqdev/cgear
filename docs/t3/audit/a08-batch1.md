# 阶段 3：后台完成/失败/审批/输入通知、四模式与权限提示、去重/已读清理/稍后抑制及提前唤醒（A08 第 1 批）

2026-12-23 集成补记（原提交 `66a2a8e`，上游 `739704f1`）。设置和侧栏共用本机偏好，已移除旧布尔存储。窗口焦点改读 NSH 生命周期。实测点击应用内提醒打开审批但不答复，开关聚焦时捕获 Esc 关闭铃铛菜单，未发送中断。观察仍依赖侧栏挂载，未实测系统权限、声音及多设备。 `nsh check`、`nsh test` 357 项、隔离 Chromium `drive.mjs --approval` 52 项通过。证据目录 `2026-12-23T14-27-17-342Z-7e4d4f46-191e-4bce-bb90-7c93779b4465`。下文保留独立批次记录。

- 日期：2026-12-23
- 基线：`dc4191a`（独立工作树分支 `mmq/3bc5a337`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L27`（A08 通知）
- 范围限制：仅新增 `src/ui/threadNotifications.ts`、`src/ui/ThreadNotificationsControl.tsx`、`src/ui/threadNotifications.test.ts`、`src/ui/threadNotifications.fixture.tsx`、`src/ui/threadNotifications.test.tsx` 与本记录 `docs/t3/audit/a08-batch1.md`，修改 `src/ui/Sidebar.tsx`。未修改 `src/ui/SettingsDialog.tsx`、`src/ui/Workspace.tsx`、`src/runtime/*`、`src/contracts.ts`、`schema.sql`、`crates/*`、`src/ui/icons.tsx`、`src/ui/primitives.tsx`、`src/ui/sidebarSnooze.ts`、`.agents/skills/verify/*` 或共享审计/路线图文档；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/threadNotifications.ts`：`NOTIFICATION_MODE_LABELS`、`hasNotificationSound`、`hasDesktopNotifications`、`threadNotificationTag`（FNV-1a 64-bit 16 位十六进制标签）、`setNotificationBadge`、`unlockNotificationAudio`、`playNotificationSound`（同声道防爆音合并）。
  - `T/apps/web/src/components/ThreadNotificationCoordinator.logic.ts`：`createThreadNotificationGate`、`isSnoozedForNotification`。
  - `T/apps/web/src/components/ThreadNotificationCoordinator.tsx`：`startThreadNotifications`（后台观察、重连暂停、同线程标签替换、已读/归档/范围外/删除/忘记环境清理、窗口聚焦清角标、应用内提示与系统通知分流、`notificationsOnlyWhenNeeded`）。
  - `T/apps/web/src/components/settings/NotificationSettings.tsx`：四模式选择、HTTPS/不可用/拒绝权限提示与“仅声音仍可用”引导。
- 本地基线（`dc4191a`）：
  - `src/ui/Sidebar.tsx` 仅有一个布尔开关（`loadNotificationsEnabled` / `saveNotificationsEnabled`）与 `running -> idle|error` 轮询，无标签去重、无角标、无音效、无审批/输入分级、无应用内提示、无权限拒绝说明、无与 A03 稍后状态的联动。
  - `src/contracts.ts::ThreadShell` 不含 `pendingRequestId`、`pendingRequestKind` 或 `notificationMode` 设置；`src/runtime/environmentStore.ts` 通过 `getThreadDetail(threadId)` 暴露已加载线程的 `pendingRequests` 与 `delegatedTasks`。

## 改动内容

### 1. 新增 `src/ui/threadNotifications.ts`

- **本机偏好存储与显式启用门禁**：
  - 使用独立键 `THREAD_NOTIFICATIONS_STORAGE_KEY = "cgear.ui.threadNotifications"` 经 NSH `Storage` 串行化持久化 `{ mode, inAppEnabled, onlyWhenNeeded }`（默认全关：`mode: "off"`, `inAppEnabled: false`, `onlyWhenNeeded: false`）。
  - 严格校验并丢弃损坏 JSON / 非法枚举值；存储抛错时安全降级。
  - **显式启用约束**：默认 `"off"` 时零调用 `Notification`、`Notification.requestPermission()`、`AudioContext` 与 `setBadge`。仅在用户显式点击启用对应模式或手势解锁时才调用系统通知或音频能力。
- **四模式与权限提示**：
  - `off`（Off）、`notifications`（Notifications only）、`sound`（Sound only）、`notifications-and-sound`（Notifications with sound）。
  - `applyNotificationModeChange` 在用户手势中检查 `unsupported` / `insecure`（非 HTTPS）/ `denied` / `default` / 抛错，返回与上游一致的可操作提示（说明可继续使用 `Sound only`），拒绝在权限未授时静默切入桌面通知模式。
- **可注入能力适配器（`NotificationCapabilities`）**：
  - 默认浏览器实现 `createBrowserNotificationCapabilities` 惰性访问 `Notification`、Web Audio API（`completion` 与 `input` 双槽独立合成提示音并带 `playingUntil` 突发合并）、`<canvas>` favicon 红点角标（归零时恢复原始图标）、`document.visibilityState`/`hasFocus()` 与 `window.focus()`。
  - 未提供 DOM/Web API 的宿主（如无头 NSH / Linux 原生环境）全部安全降级不抛错。测试完全通过模拟能力注入验证。
- **真实四类事件与去重门禁**：
  - `buildThreadNotificationObservation` 结合 `ThreadShell` 与 `store.getThreadDetail(threadId)`：
    - `completion`（`Thread completed`）：已加载 `latestRun.status === "completed"` 或壳级 `running -> idle`。
    - `failed`（`Thread failed`）：`status === "error"` 或已加载 `latestRun.status === "failed"`。
    - `approval`（`Approval needed`）：已加载非 `user-input` 的待处理请求、`delegatedTasks.hasPendingApproval`，或未加载详情时的壳级 `waiting_approval` / `pendingRequestCount > 0`。
    - `input`（`Input needed`）：已加载 `kind === "user-input"` 的待处理请求或 `delegatedTasks.hasPendingQuestion`。
  - `createThreadNotificationGate`：
    - 首次见到线程仅建立基线，不补发通知。
    - 按 `requestId` 去重，同一待处理请求不重复触发。
    - 壳级 `waiting_approval` 先行触发后，同请求详情水合不再双响；后续出现新 `requestId` 仍正常触发。
    - `archived` 与 `subagent` 线程不发通知。
  - **A03 稍后抑制与提前唤醒**：
    - 复用 A03 `isEffectivelySnoozedLocal` 与 `threadIdentityKey`。
    - 稍后期间的完成通知会被抑制并记为已处理；记录最近稍后时间窗，使到期瞬间才到达的迟到完成更新仍被抑制，不补发旧提醒。
    - 稍后期间出现的 `approval`、`input` 以及 A03 判定为新故障（`updatedAt > snoozedAt`）的 `failed` 会提前唤醒并发出通知；`snoozedAt` 之前的旧错误保持抑制。
  - **协调器 `createThreadNotificationCoordinator`**：
    - 同线程 FNV-1a 标签替换旧系统通知并维持角标计数；Windows 环境按上游逻辑追加递增后缀防止系统丢弃点击。
    - 点击系统通知或应用内提示均聚焦窗口、关闭关联提示、更新角标并跳转目标 `(environmentId, projectId, threadId)`。
    - 已读清理：打开线程、`isThreadUnread` 由 `true -> false`、归档、移出项目作用域、从快照删除、忘记环境或关闭对应开关时自动关闭系统通知与提示并重算角标。
    - 重连保护：环境 `connectionState !== "connected"` 时保留既有待处理通知、提示与门禁状态，重连恢复后刷新基线而不重放已见状态。
    - `onlyWhenNeeded` 仅静音已完成轮次的桌面通知与提示音，保留失败/审批/输入提醒与用户显式开启的应用内提示（与上游一致）。
    - 应用内提示按线程标签原地去重，最多保留 4 条；完成提示 10s 自动消失，失败/审批/输入保持至打开、已读或手动关闭。

### 2. 新增 `src/ui/ThreadNotificationsControl.tsx`

- `ThreadNotificationsControl`：侧栏底栏铃铛触发器（保留 `testID="sidebar-toggle-notifications"`），带未读通知数角标（`sidebar-notifications-badge`）。打开 `Popover` 提供：
  - 权限状态标签（`Allowed` / `Blocked` / `HTTPS required` / `Unavailable` / `Not asked`）与 `Clear` 按钮。
  - 四模式 `radiogroup`（`notification-mode-off` / `notifications` / `sound` / `notifications-and-sound`）。
  - 权限拒绝 / 非 HTTPS / 不可用时的 `role="alert"` 内联提示（`notification-permission-message`）。
  - `In-app alerts`（`notification-in-app-toggle`）与 `Only when needed`（`notification-only-needed-toggle`）开关。
  - 明确标注 `This device only. Settings sync is not yet connected.`。
- `ThreadNotificationToasts`：侧栏底栏上方的紧凑应用内提示栈（`role="status"`, `notification-toast-stack`），不修改 `Workspace.tsx` 即可提供可用的 `Open` 与关闭按钮。

### 3. 修改 `src/ui/Sidebar.tsx`

- 移除旧布尔 `loadNotificationsEnabled` / `saveNotificationsEnabled` 与 `previousThreadStatuses` / `notifyBackgroundThread` 实现。
- 新增可选注入属性 `notificationStorage`、`notificationCapabilities`（复用 `nowProvider` 与 A03 同源时钟）。
- 挂载时加载偏好但不请求权限或创建音频上下文；`cleanup` 时释放协调器与定时器。
- 仅在 `hasNotificationSound(mode)` 时注册 `pointerdown` / `keydown` 音频解锁监听；监听 `window` `focus` 执行 `handleWindowFocus()`。
- 订阅 `onEnvironmentForgotten` 清理被移除环境的通知、提示与门禁状态。
- 响应式 `effect` 同步所有环境的连接状态、线程列表、`getThreadDetail`、`isThreadUnread`、活动线程、项目作用域及 A03 `snoozeState().entries` 到协调器。

### 4. 新增测试

- `src/ui/threadNotifications.test.ts`（7 项）：四模式与标签哈希、存储默认值与损坏/抛错降级、权限拒绝/非 HTTPS/异常/授权/仅声音模式、门禁去重与壳到详情水合及稍后抑制/新故障唤醒、迟到完成窗口抑制、协调器全流程（默认零调用、四模式、已读清理、同线程替换、点击跳转、聚焦提示去重、重连暂停保持状态、忘记环境、`onlyWhenNeeded`、稍后抑制与提前唤醒）、无 DOM/AudioContext 宿主安全降级。
- `src/ui/threadNotifications.fixture.tsx` + `src/ui/threadNotifications.test.tsx`（2 项）：模拟能力与隔离存储挂载真实 `Sidebar`，验证：
  1. 默认零权限请求/零音频解锁/零角标，拒绝态点击显示 `role="alert"` 提示，授权后切至 `notifications-and-sound` 解锁音频并持久化，后台完成触发通知+完成音+角标 1，稍后线程完成被抑制，稍后线程新错误提前唤醒并触发失败通知+角标 2+提示音，点击通知关闭并跳转到对应线程。
  2. 聚焦态显式启用应用内提示后，后台 `user-input` 请求展示 `"Input needed"` 提示而非系统通知，点击 `Open` 清除提示并切换线程。

## 调试中捕获并修复的问题

1. **重连时误清状态**：单元测试捕获到 `observe()` 原先在环境处于 `reconnecting` 时将未加入 `liveKeys` 的线程判定为已删除，误关待处理提示并清空门禁状态。已改为保留 `reconnectingEnvs` 中环境的既有通知、提示与门禁状态。
2. **UI 测试假端口 WS 重试**：假 HTTP 端口无真实 WebSocket 服务，`pairAndConnect` 的后台 supervisor 异步将 `connectionState` 切为 `reconnecting`，恰好验证了重连保护逻辑。测试 fixture 中已在 `pairAndConnect` 后停止该假连接的 supervisor 重试循环，使连接态保持确定性 `"connected"`。

## 验证命令与结果

均在独立工作树与隔离内存/假网络中执行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/threadNotifications.test.ts` | 通过（7/7，47ms） |
| `nsh test src/ui/threadNotifications.test.tsx` | 通过（2/2，359ms） |
| `nsh test src/ui/sidebarSnooze.test.tsx`（A03 回归） | 通过（3/3，2.1s） |
| `nsh test src/ui/sidebarSelection.test.tsx`（A02 回归） | 通过（4/4，1.7s） |
| `nsh test src/ui/sidebarOrganization.test.tsx`（A01 回归） | 通过（2/2，409ms） |
| `nsh test src/ui/navigationHistory.test.tsx`（A06 回归） | 通过（2/2，603ms） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，558ms） |

## 需协调者统一处理的接线点与剩余依赖

1. **`src/ui/SettingsDialog.tsx`**：接入 `ThreadNotificationsControl`（或复用 `threadNotifications.ts` 的偏好与 `applyNotificationModeChange`）作为设置页 Notifications 分区入口，使设置页与侧栏铃铛共享同一份状态源。
2. **`src/ui/Workspace.tsx`**：如需将应用内提示提升为全局右上/右下浮动层而非侧栏底栏上方，可将 `ThreadNotificationToasts` 与协调器实例提升至 `Workspace`。
3. **`src/runtime/storage.ts`**：可在 `cleanupEnvironmentLocalStateUnlocked` 中按需清理/移除已废弃的 `cgear.notificationsEnabled` 旧键；当前 `Sidebar.tsx` 已不再读写该旧键（忘记环境时的通知运行态清理由 `onEnvironmentForgotten` 完成）。
4. **`src/contracts.ts` / `crates/cgear-contracts` / 服务端**：
   - 未打开过的后台线程目前 `ThreadShell` 仅含 `status: "waiting_approval"` 与 `pendingRequestCount`，不含 `pendingRequestId` / `pendingRequestKind`。如需在不拉取线程详情的情况下精确区分 `approval` 与 `input` 并跨排队运行去重，建议协调者在 `ThreadShell` 补齐可选字段。
   - 如需跨设备同步通知偏好或与服务端已读/访问时间戳（`lastVisitedAt`）联动，以及多窗口协调与独立弹窗焦点感知，需协调者统一设计共享契约与运行时接线。
   - 额度限制（`limited`）与后台监控唤醒宽限期（`RELEASED_COMPLETION_GRACE_MS`）待服务端契约具备对应字段后补充。
5. **待实机验证项**：真实浏览器 HTTPS/HTTP 权限弹窗与拒绝提示、真实 Web Audio 声音播放与自动播放解锁、favicon 角标绘制、桌面原生宿主通知与点击唤起窗口、真实读屏 `role="alert"` / `role="status"` 播报，以及 `.agents/skills/verify/` 端到端驱动脚本。
6. **未修改 Rust 代码与共享文档**：未运行 `cargo test`；`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md`、`coverage.md` 留由协调者统一更新。
