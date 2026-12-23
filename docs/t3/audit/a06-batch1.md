# 阶段 3：跨环境前进后退、已删目标跳过、焦点恢复与 A09 抽屉交互（A06 第 1 批）

2026-12-23 主线集成补记。实测前进至末尾时原 DOM 焦点恢复方案失效。改由 Sidebar 持有按钮引用，在导航后选择仍可用的按钮。隔离 Chromium 验证 document.activeElement 回到后退按钮，Ctrl+[ 和 Ctrl+] 每次只移动一步。导航记录限当前应用会话。以下保留独立工作树记录。

- 日期：2026-12-23
- 基线：`51d62ed`（独立工作树分支 `mmq/195b9683`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L25`（A06 导航）与 `#L28`（A09 布局抽屉交互）
- 范围限制：仅修改 `src/runtime/registry.ts`、`src/ui/Workspace.tsx`，新增独立导航模块 `src/runtime/navigationHistory.ts`、测试 `src/runtime/navigationHistory.test.ts`、`src/ui/navigationHistory.fixture.tsx`、`src/ui/navigationHistory.test.tsx` 与本记录 `docs/t3/audit/a06-batch1.md`。未修改 `src/ui/Sidebar.tsx`、`src/ui/SettingsDialog.tsx`、`src/ui/RightPanel.tsx`、`src/ui/workspaceLayout.ts`、`src/runtime/environmentStore.ts`、`src/runtime/storage.ts`、`src/runtime/index.ts`、`src/contracts.ts`、`schema.sql`、`crates/*`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，简称 `T`）：
  - `T/apps/web/src/navigationHistory.ts`：前进/后退导航能力抽象与状态订阅（`canNavigateHistory`、`navigateHistory`）。
  - `T/apps/web/src/reopenClosedView.ts`：区分环境/快照未就绪（`!catalogReady` / `!shellLive`）与目标已删除，跳过失效项而不误删未加载项（`planNextReopen`）。
  - `T/apps/web/src/lib/workspaceFocus.ts`：按工作区区域记忆焦点来源、目标卸载或禁用后的焦点恢复（`createWorkspaceFocusController`、`canReturnFocusTo`）。
  - `T/apps/web/src/components/RightPanelSheet.tsx`：拦截长按 `Escape` 的 `repeat` 事件，避免关闭嵌套弹层后误关下层抽屉。
  - `T/apps/web/src/components/HistorySwipeNavigation.tsx`、`T/apps/web/src/closedViewStore.ts`、`T/apps/web/src/components/ReopenClosedViewShortcut.tsx`：触摸横滑导航、持久化关闭栈与跨视图重开快捷键（未在本批实现，见未覆盖项）。
- 本地基线 `51d62ed` 核查发现的具体缺陷：
  1. `src/runtime/registry.ts` 的 `goBack()` / `goForward()` 仅检查 `this.connections.has(entry.environmentId)`，不校验项目/线程是否已被删除；`canGoBack` / `canGoForward` 仅判断索引边界，导致前方/后方全是已删目标时按钮仍可点击且触发空跳或停在空视图。
  2. `src/runtime/registry.ts` 的 `forgetEnvironment` / `clearEnvironmentCredential` 在移除当前活动环境后，直接丢弃 `navHistory` 中尚存的有效历史目标并重置为 `(environments()[0], null, null)`。
  3. `src/ui/Workspace.tsx` 缺少跨环境前进/后退键盘快捷键（`Alt+Left/Right`、`Mod+[/]`）、历史跳转时的区域/控件焦点记忆与恢复、以及跳过已删目标后的可读提示。
  4. `src/ui/Workspace.tsx` 的 A09 抽屉交互存在多处细节缺陷：
     - 窄屏移动侧栏打开期间从侧栏点击 Settings / Pairing / Command Palette 未先收起抽屉，关闭弹窗后抽屉滞留遮罩。
     - `Escape` 监听未拦截 `event.repeat`，长按 `Escape` 关闭嵌套弹层可能误关下层抽屉或误触发 `runInterrupt`；`Mod+B` 在弹窗打开期间仍会切换侧栏。
     - `mobileSidebarOpen` 仅监听 `activeThreadId` 变化，切到 `threadId === null` 的其他环境/项目时抽屉不收起。
     - 窄屏在移动侧栏与检查器叠加层之间直接切换时，`focusOrigin` 可能采集到正在卸载的抽屉内部元素。
     - `onFocusOut` 直接同步清零 `sidebarFocusWithin` / `inspectorFocusWithin`，可能在点击容器内收起按钮前竞态丢失焦点状态。

## 改动内容

### 1. `src/runtime/navigationHistory.ts`（新增独立纯逻辑导航模块）

- 定义并导出 `MAX_NAVIGATION_HISTORY`（50）、`NavigationDirection`、`NavigationArea`、`NavigationTarget`、`NavigationFocusHint`、`NavigationHistoryState`、`NavigationTargetStatus`、`EnvironmentNavigationSnapshot`、`NavigationResolution`、`NavigationStep`、`NavigationEvent`、`NavigationShortcutEvent`、`NavigationShortcutContext`。
- 纯函数状态机与解析器：
  - `sameNavigationTarget`、`navigationTargetKey`、`createNavigationHistoryState`、`pushNavigationEntry`（连续去重、截断前进栈、上限 50）。
  - `resolveNavigationTarget`：区分 `missing-environment`、`pending`（快照未就绪不误跳）、`missing-thread`、`missing-project`、`valid`；若目标线程存活但已跨项目移动（A04），自动归一化为最新 `projectId` 避免误跳。
  - `findNavigationStep`：向指定方向扫描并跳过失效目标，记录 `skipped` 与 `skippedTargets`；在跳过失效项后避免落到与当前视图相同的无变化条目。
  - `pruneNavigationForEnvironment`、`pruneDeletedNavigationEntries`：安全清理并精确重算 `index`。
  - `serializeNavigationHistory`、`parseNavigationHistory`：供后续持久化复用的有界 JSON 编解码与坏数据恢复。
  - `resolveNavigationShortcutAction`：支持 `Mod+[`/`Mod+]` 与非编辑态 `Alt+ArrowLeft`/`Alt+ArrowRight`，屏蔽 `defaultPrevented`、弹窗、叠加抽屉、`citationEditorOpen`、`Shift` 及编辑态 `Alt+Arrow*`（保留 macOS 词跳转）。
  - `isEditableElementLike`、`detectNavigationFocusHint`、`createNavigationFocusMemory`（有界 64 条 LRU，支持按环境清理）与 `formatSkippedNavigationMessage`。

### 2. `src/runtime/registry.ts`（保留全部既有接口）

- 复用 `src/runtime/navigationHistory.ts`，保持 `NavigationEntry`、`canGoBack`、`canGoForward`、`goBack()`、`goForward()` 及所有选择方法签名不变。
- 将 `canGoBack`、`canGoForward` 改为基于 `findHistoryStep` 的响应式计算（订阅 `connectionsRevision`、`store.shellSeq`、`store.projects`、`store.threads` 与当前选中项），已删目标自动反映到可用状态。
- 新增 `lastNavigationEvent: Signal<NavigationEvent | null>`、`getNavigationSnapshot()`、`getNavigationEntryAt(direction)`、`pruneDeletedNavigationTargets()`。
- `forgetEnvironment` 与 `clearEnvironmentCredential` 在清理关联环境后，优先通过 `restoreSurvivingHistoryEntry()` 恢复历史栈中尚存的有效目标（包括线程上下文），无有效历史条目时才回退 `selectEnvironment(next.environmentId)`；同时清理引用已遗忘环境的 `lastNavigationEvent`。

### 3. `src/ui/Workspace.tsx`（跨环境导航快捷键、焦点恢复、已删提示与 A09 抽屉修复）

- **跨环境前进/后退与焦点恢复**：
  - 绑定 `keymap.bind("alt+left" / "alt+right")`（`when: "notEditing", repeat: false`）与 `keymap.bind("mod+[" / "mod+]")`（`when: "always", repeat: false`），并同步接入 `window.keydown`（微任务去重，防止双触发）。
  - 监听 `document` `focusin` 记忆每个 `(env, project, thread)` 的工作区焦点提示（遗忘环境时同步清除）；监听 `registry.lastNavigationEvent()`，在视图提交后的微任务内按“按钮未禁用保留连续点击焦点 → 按钮抵达边界切向反向按钮 → 目标记忆控件 → 活动线程输入框 `focusedEditor` → 侧栏/检查器开关兜底”恢复焦点，若弹窗或叠加抽屉打开或用户期间发生点击输入则取消过期恢复。
  - 当跳过已删目标（`event.skipped > 0`）时显示可关闭且 4s 自动消失的提示条（`workspace-nav-skipped-banner` / `workspace-nav-skipped-dismiss`）。
- **A09 抽屉交互修复**：
  - 新增 `closeOverlaysForDialog()`，从移动侧栏打开 Pairing / Command Palette / Settings / Handoff 时先收起抽屉（不抢弹窗焦点）。
  - `Escape` 全局监听新增 `event.repeat` 拦截；`keymap.bind("escape", ...)` 设置 `repeat: false`；`Mod+B` 在弹窗打开期间不触发。
  - 移动侧栏与检查器叠加层互切时，通过 `captureOriginOutside` 继承关闭方抽屉外的有效 `focusOrigin`，并清理 `inspectorMaximized`。
  - 移动侧栏自动关闭 `effect` 同时跟踪 `activeEnvironmentId`、`activeProjectId` 与 `activeThreadId`，切到 `threadId === null` 的其他项目/环境也能收起抽屉。
  - `onFocusOut`（NSH 零参数回调）改为经微任务对照 `document.activeElement` 更新 `sidebarFocusWithin` / `inspectorFocusWithin`，消除容器内按钮点击时的失焦竞态；桌面 `setSidebarOpen(false)` 同步检查容器当前包含的 `activeElement`。

### 4. 新增测试

- `src/runtime/navigationHistory.test.ts`（4 项）：纯导航栈去重/截断/上限/跳过已删目标/跨项目移动归一化/避免跳过后空跳、`pending` 安全态与序列化恢复、快捷键与编辑态/弹窗/叠加层门禁与 LRU 焦点记忆、`ClientRegistry` 跨环境前进后退/跳过已删线程与项目/显式裁剪/遗忘环境恢复存活历史条目。
- `src/ui/navigationHistory.fixture.tsx` + `src/ui/navigationHistory.test.tsx`（2 项）：基于真实 `Workspace` + `Sidebar` + `RightPanel` + `ClientRegistry` 与隔离内存存储/假网络，验证：
  - 跨环境 `Alt+Left`、`Mod+[`、`Mod+]` 与侧栏 `sidebar-nav-forward` 跳过已删线程、展示并关闭 `workspace-nav-skipped-banner`。
  - `390px` 窄屏移动侧栏在切换至空项目（`threadId === null`）、按 `Escape`、打开检查器叠加层前后的状态与遮罩行为，以及从移动侧栏点击 `open-settings` 打开设置后抽屉自动收起且关闭设置后主区无遮挡。

## 验证命令与结果

以下命令均在本独立工作树内以隔离假数据/内存存储运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/runtime/navigationHistory.test.ts` | 通过（4/4，35ms） |
| `nsh test src/ui/navigationHistory.test.tsx` | 通过（2/2，572ms） |
| `nsh test src/runtime/smoke.test.ts` | 通过（25/25，1.5s） |
| `nsh test src/ui/workspaceLayout.test.ts` | 通过（6/6，10ms） |
| `nsh test src/ui/workspaceLayout.test.tsx` | 通过（3/3，739ms） |
| `nsh test src/ui/assistantCitations.test.tsx` | 通过（2/2，592ms；含既有无头警告 `warn reveal: view 90 is not laid out`） |
| `nsh test src/ui/subagents.test.tsx` | 通过（3/3，803ms） |
| `nsh test src/ui/proposedPlan.test.tsx` | 通过（2/2，623ms） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，494ms） |

（本批未修改 Rust crates、schema 或共享契约，故未运行 `cargo test`。）

## 发现与修正记录

- 首轮 `nsh check` 捕获到 NSH `ViewProps.onFocusOut` 签名为零参数 `() => void`，已将 `handleContainerFocusOut` 改为无参微任务检查 `captureDomActiveElement()` 与 `container.contains(active)`。
- 首轮 `src/runtime/navigationHistory.test.ts` 中断言 `forgetEnvironment(ENV_B)` 后 `lastNavigationEvent` 为 `null`，经核查最后一次导航事件发生于 `ENV_A` 内部，已修正为验证 `forgetEnvironment(ENV_B)` 保留 `ENV_A` 事件、`forgetEnvironment(ENV_A)` 将其清空。
- 首轮 `src/ui/navigationHistory.test.tsx` 证实 `390px` 窄屏移动侧栏遮罩正确拦截了对底层 `toggle-inspector` 的点击，以及 `pairAndConnect` 会压入初始环境入口导致返回到 `thr-nav-a1` 后 `back=true`；已补齐 `/checkpoints` 假响应并按真实行为完善 `Mod+[`/`Mod+]`、`Escape` 抽屉关闭与 `open-settings` 闭抽屉验证。

## 未覆盖项与剩余依赖

- **未在本批实测**：
  - 真实打包 Web UI + 隔离 `cgear-server` + Chromium 下的 `document.activeElement` 焦点落点实机验证（含侧栏 `sidebar-nav-back` / `sidebar-nav-forward` 抵达边界时的反向回焦、`Alt+Left/Right` 与 `Mod+[/]` 跨环境切焦、长按 `Escape` repeat、以及 `elementFromPoint` 抽屉遮罩点击命中）。
  - `src/runtime/registry.ts` 暂未将 `navigationHistory` 自动持久化到 `nsh` `Storage`（模块已提供 `serializeNavigationHistory` / `parseNavigationHistory` 纯函数，后续若协调者决定持久化策略可在不破坏现有测试的前提下接入 `storage.ts`）。
  - `Sidebar.tsx` 未在本次修改范围内：侧栏按钮本身仍直接调用 `props.registry.goBack()` / `goForward()`，当前通过 `Workspace.tsx` 监听 `registry.lastNavigationEvent()` 自动完成提示与焦点恢复；若需为按钮补充下一目标 tooltip 或快捷键提示，由协调者后续安排。
  - A06 `review-ui.md` 中其余项（浏览器 URL / 深链 / 草稿路由、全局跨视图关闭栈快捷键与持久化、`HistorySwipeNavigation` 横滑手势）以及 A09 线程独立窗口（`ThreadPopoutHost`）与 `SettingsDialog` 面板动画设置入口仍待后续批次处理。
- **契约 / 跨组接口说明**：无需修改 `src/contracts.ts`、`schema.sql`、Rust 后端、`Sidebar.tsx`、`SettingsDialog.tsx`、`RightPanel.tsx`、`workspaceLayout.ts` 或 `storage.ts`。
