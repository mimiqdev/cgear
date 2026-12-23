# 阶段 3：窄屏叠加抽屉、双向缩放、焦点恢复与布局偏好保留（A09 第 1 批）

2026-12-23 主线集成补记。按 JSON 数组键隔离环境和线程的右栏标签与关闭栈，切换时重验子线程归属。NSH 快捷键处理抽屉 Escape。隔离 Chromium 实测 390px 侧栏及检查器开关、恢复桌面宽度。下文保留独立工作树原始记录。

- 日期：2026-12-23
- 基线：`adaa0d3`（独立工作树分支 `mmq/3dbed9cd`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L28`（A09 布局）
- 范围限制：仅修改 `src/ui/Workspace.tsx`、`src/ui/RightPanel.tsx`，新增 `src/ui/workspaceLayout.ts`、`src/ui/workspaceLayout.test.ts`、`src/ui/workspaceLayout.fixture.tsx`、`src/ui/workspaceLayout.test.tsx` 与本记录 `docs/t3/audit/a09-batch1.md`。未修改 `src/ui/Sidebar.tsx`、`src/ui/ChatComposer.tsx`、`src/ui/Timeline.tsx`、`src/runtime/*`、`.agents/skills/verify/*`、`src/contracts.ts`、`schema.sql`、`crates/*`、`src/ui/icons.tsx`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，简称 `T`）：
  - `T/apps/web/src/components/ui/sidebar.tsx`：`SIDEBAR_MOBILE_QUERY = "(max-width: 767px)"` 独立移动侧栏开关；收起 offcanvas 侧栏时调用 `moveFocusOutOfCollapsingSidebar` 避免焦点掉回 `body`。
  - `T/apps/web/src/rightPanelLayout.ts`：窄屏切换 `popover` / `inline` 右栏模式（`max-width: 980px`），窄屏通过 `T/apps/web/src/components/RightPanelSheet.tsx` 以叠加抽屉承载，避免挤压聊天列。
  - `T/apps/web/src/components/preview/PreviewPanelShell.tsx`：记忆进入面板前的焦点来源 `focusOrigin`，关闭或卸载后按“有效来源 → 面板开关”顺序回焦（`returnFocus`）。
  - `T/apps/web/src/panelAnimations.ts` 与 `T/packages/contracts/src/settings.ts`：`DEFAULT_PANEL_ANIMATION_DURATION_MS = 0`（范围 `0–400`），尊重 `prefers-reduced-motion: reduce`。
  - `T/apps/web/src/components/ThreadPopoutHost.tsx`：线程独立窗口宿主（本批不实现，见未覆盖项）。
- 本地基线 `adaa0d3` 核查发现的具体缺陷：
  1. `Workspace.tsx` 侧栏 `ResizablePanel.onResize` 只写 `localStorage`，未调用 `sidebarWidth.set(clamped)`，导致拖拽侧栏后 `inspectorFits()` 与 `rightPanelMaxWidth()` 持续按旧宽度计算。
  2. `Workspace.tsx` 右栏最大宽度依赖 `window.innerWidth` 监听而非响应式 `windowSize().width`，在无 `window` 的宿主上恒回退到 `1008px`。
  3. 桌面端 `desktopSidebarOpen` 与 `desktopInspectorOpen` 未持久化；窄屏 `1440 → 1024 → 1440` 缩窄自动收起检查器后覆盖了桌面打开状态，且窄屏手动打开检查器或移动侧栏时仍在 `ResizablePanelGroup` 内联占位，挤压聊天列（`390px` 下发送与审批受影响）。
  4. `Workspace.tsx` 关闭检查器/移动侧栏未记录和恢复焦点；`Escape` 全局监听未优先关闭打开的叠加层或检查 `event.defaultPrevented`，叠加层打开期间按 `Escape` 可能误发 `runInterrupt`。
  5. `Workspace.tsx` 在 `inspectorOpen()` 为 `false` 时直接卸载 `<RightPanel>`，导致已打开标签、激活标签与 `closedSurfaces` 在收起/重开或窄屏切换时全部丢失；`RightPanel.tsx` 非激活标签的关闭按钮在仅键盘聚焦时保持 `opacity-0`，关闭激活标签后也未将焦点转移至相邻标签。
  6. `Workspace.tsx` 拖拽右栏若在窗口收窄钳位时触发 `onResize`，可能用受限宽度覆盖用户更宽的桌面偏好。

## 改动内容

### 1. `src/ui/workspaceLayout.ts`（新增纯逻辑与存储辅助模块）

- 保留既有存储键 `cgear.ui.sidebarWidth`、`cgear.ui.rightPanelWidth`，新增 `cgear.ui.sidebarOpen`、`cgear.ui.rightPanelOpen`、`cgear.ui.panelAnimationDurationMs`、`cgear.ui.rightPanelSurfaces`；全部读写均支持注入 `WebStorageLike`，对损坏值、非有限数字与抛错存储安全降级。
- 实现响应式纯函数 `computeWorkspaceLayout`、`doesInspectorFitInline`、`resolveRightPanelMaxWidth`、`resolveOverlaySidebarWidth`、`resolveOverlayInspectorWidth`、`resolveEffectiveViewportWidth`：
  - `< 768px`（`SIDEBAR_NARROW_BREAKPOINT`）进入 `compact` 模式，隐藏内联侧栏，移动侧栏仅以叠加抽屉显示。
  - 当视口不足以容纳 `max(1000, 内联侧栏 + 偏好右栏宽度 + 360px 聊天列)` 时，检查器自动切换为 `overlay` 模式并在缩窄切换时自动收起，保留用户桌面 `desktopInspectorOpen` 偏好；`>= 460px` 保留至少 `40px` 背景遮罩，`< 460px` 铺满视口避免挤压。
  - 宽屏恢复时保留用户桌面关闭偏好；若在窄屏显式打开检查器叠加层后再放大至桌面宽度，自动提升为内联打开。
- 实现 `clampPanelAnimationDurationMs`（`0–400`，默认 `0`）、`resolvePanelAnimation` 与 `readPrefersReducedMotion` / `observePrefersReducedMotion`。
- 实现 `resolveEscapeOverlayAction`（弹窗/引用编辑器 > 移动侧栏叠加层 > 检查器叠加层 > 运行中断候选）。
- 实现 `captureDomActiveElement`、`isElementFocusableOutside`、`restoreWorkspaceFocus`（按“连接且位于关闭面板外的来源 → fallback testID → 编辑器”回焦，在无 DOM 宿主上安全回退编辑器）。
- 实现 `createRightPanelSessionCache` 与 `sanitizePersistedRightPanelSurfaces`：内存按 `envId:threadId` 上下文保留完整标签与关闭历史（含 `thread:<subagentId>`），持久化层**仅**保存内置标签（`changes`/`files`/`subagents`/`terminal`/`peers`），防止 A41 子代理标签跨线程或跨会话泄漏。

### 2. `src/ui/Workspace.tsx`

- 接入 `workspaceLayout.ts`，增加可选 `storage` 与 `viewportWidthOverride` props 供隔离测试驱动双向缩放（默认仍走 `localStorage` 与 `windowSize()`/`window.innerWidth`）。
- 修复侧栏 `onResize` 同步更新 `sidebarWidth`；为右栏 `onResize` 增加窄窗钳位保护，避免覆盖更宽桌面偏好。
- 将窄屏移动侧栏和窄屏检查器改为绝对定位叠加抽屉（`mobile-sidebar-overlay` / `inspector-overlay` + 可点击背景遮罩），同一时刻至多挂载一个 `<Sidebar>` 和一个 `<RightPanel>` 实例，避免重复 `testID`、重复通知监听与挤压底层聊天/审批列。
- 使用 `untracked` 修复线程切换/断点切换 `effect` 的自触发陷阱（已由新建 UI 测试实测捕获并修复）。
- 切换/关闭面板与叠加层时记录焦点来源并经 `queueMicrotask` 恢复焦点；`Escape` 优先遵循 `event.defaultPrevented` 和 `resolveEscapeOverlayAction`，不再误中断运行中线程。
- 完整保留 `Timeline`、`MainSubagentStatus`、`ApprovalBar`、`PendingAssistantCitationBar`、`ChatComposer`、`ChatHeader`、`CommandPalette`、`SettingsDialog`、`PairingDialog`、`HandoffDialog` 全部联动与既有 `testID`，保护 A31/A39/A41/B33 既有契约。

### 3. `src/ui/RightPanel.tsx`

- 接入 `createRightPanelSessionCache`：收起/重开及 `inline ↔ overlay` 切换保留标签、激活项与关闭栈；线程切换与初始化仍过滤非当前父线程的 `thread:<subagentId>` 标签，保护 A41 线程隔离。
- 跟踪 `focusedTabId`（`onFocusIn`/`onFocusOut`），使键盘聚焦到标签或关闭按钮时显示关闭按钮；保存 `tabRefs`，关闭当前激活标签且仍有剩余标签时将焦点移至新的激活标签；叠加层打开挂载时按 `autoFocusOnMount` 聚焦激活标签（经 `cleanup` 保护已卸载状态）。
- 在 `overlay` 模式下省略重复左边框；当提供 `onResetWidth` 时在 `+` 菜单末尾追加 `Reset panel width`，不增加工具栏图标。

### 4. 新增测试

- `src/ui/workspaceLayout.test.ts`（6 项）：宽度/动画钳位、`reduced-motion`、合法/损坏/抛错存储恢复、双向缩放布局计算（1440/1024/768/390/宽侧栏/桌面关闭偏好）、`Escape` 优先级、右栏持久化与 A41 子代理标签隔离、焦点恢复顺序。
- `src/ui/workspaceLayout.fixture.tsx` + `src/ui/workspaceLayout.test.tsx`（3 项）：基于真实 `Workspace` + `RightPanel` + `ApprovalBar` + `ChatComposer` 与隔离内存存储/假网络，验证 `1440 → 1024 → 768 → 390 → 1024 → 1440` 双向缩放、冷启动 `390px`、移动侧栏与检查器叠加层、审批卡片保持可见、桌面关闭偏好与内置标签跨重挂载保留、关闭激活标签回退相邻标签、窄屏叠加检查器放大至 `1440px` 自动提升为内联、以及切线程自动关闭移动侧栏。

## 验证命令与结果

以下命令均在本独立工作树内以隔离假数据/内存存储运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/workspaceLayout.test.ts` | 通过（6/6，10ms） |
| `nsh test src/ui/workspaceLayout.test.tsx` | 通过（3/3，715ms） |
| `nsh test src/ui/composerImagePreview.test.tsx`（A31） | 通过（2/2，523ms） |
| `nsh test src/ui/assistantCitations.test.tsx`（A39，含 Workspace 联动） | 通过（2/2，587ms） |
| `nsh test src/ui/subagents.test.tsx`（A41） | 通过（3/3，815ms） |
| `nsh test src/ui/proposedPlan.test.tsx`（B33） | 通过（2/2，703ms） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，476ms） |

## 发现与修正记录

- 首轮运行 `src/ui/workspaceLayout.test.tsx` 时捕获到 `Workspace.tsx` 移动侧栏自动关闭 `effect` 直接读取 `mobileSidebarOpen()` 导致打开即关闭的自触发缺陷；已用 `untracked` 与显式 `lastMobileThreadId` / `lastCompact` 比较修复，同步保护了 `lastInspectorMode` 切换 `effect`。
- `src/ui/workspaceLayout.test.ts` 中 `resolveOverlaySidebarWidth(240, 280)` 初稿期望值误写为 `180`，已按“超窄 `240px` 视口铺满 `240px`”语义更正断言。
- 无头 `nsh test` 中 `assistantCitations.test.tsx` 输出既有警告 `warn reveal: view 90 is not laid out`（非本批改动引入），全部断言通过。

## 未覆盖项与剩余依赖

- **未在本批实测**：
  - 真实打包 Web UI + 隔离 `cgear-server` + Chromium 下的 `elementFromPoint` 双向缩放点击命中与截图（`node .agents/skills/verify/scripts/drive.mjs --composer` 属于主线/协调者集成步骤，本批禁止修改 `verify` 且不接触打包/服务）。
  - 真实浏览器 DOM 下 `document.activeElement` 在 `Escape`、`Mod+B`、`inspector-close`、背景遮罩关闭和标签关闭后的实机焦点落点（无头 `nsh test` 不提供 `document.activeElement` 与原生视口拖拽）。
  - Linux 原生窗口、鼠标拖拽 `ResizablePanel` 手柄与 `prefers-reduced-motion` 系统偏好实时切换。
  - A09 `review-ui.md` 中列出的**线程独立窗口**（`ThreadPopoutHost` / `threadPopoutStore`，涉及路由与宿主多窗口能力）以及 `SettingsDialog` 中的面板动画时长滑块（需协调者决定是否纳入设置页批次并扩展共享设置契约）。
- **契约 / 跨组接口说明**：无需修改 `src/contracts.ts`、`schema.sql`、Rust 后端、`Sidebar.tsx`、`ChatComposer.tsx`、`Timeline.tsx`、`runtime/` 或 `verify/`。若后续需要把 `panelAnimationDurationMs` 接入 `ServerSettings` 或在 `SettingsDialog` 提供调节入口，由协调者统一安排。
