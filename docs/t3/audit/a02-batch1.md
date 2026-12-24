# 阶段 3：侧栏多选、范围选择、触屏入口与批量操作（A02 第 1 批）

## 2026-12-23 主线集成复测

独立提交 `3a618c3` 接入 `7ee70f2` 后，Chromium 首测 Ctrl 点击直接切换了线程。NSH 0.10.1 的 `base.d.ts` 中 Button.onPress 签名为 `() => void`，而 `types.d.ts` 的 View.onPress 提供 PressEvent。主线将线程行改为 `View role="button"` 并在同一行处理点击与长按，保留键盘焦点环。下文为独立分支记录，原嵌套 Button 方案已替换。

`nsh check`、`nsh test` 296 项、隔离打包及 `node .agents/skills/verify/scripts/drive.mjs --approval` 36 步通过。Linux Chromium 验证 Ctrl 选择当前行与另一行，取消删除后未发送删除命令且双选保留，清空后 Shift 范围置顶并从服务端读回两个 pinnedAt。证据目录为 `2026-12-23T13-58-48-167Z-a53f3c12-3e60-4694-bd43-f411e4296510`。macOS、物理触屏、原生右键和像素级行位移仍待验证。

## 独立分支记录

- 日期：2026-12-23
- 基线：`4c08682`（独立工作树分支 `mmq/cb8d4134`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L21`（A02 多选操作）
- 范围限制：仅新增独立选择模块 `src/ui/sidebarSelection.ts` 与专属测试 `src/ui/sidebarSelection.test.ts`、`src/ui/sidebarSelection.fixture.tsx`、`src/ui/sidebarSelection.test.tsx`，修改 `src/ui/Sidebar.tsx`，以及本审计记录 `docs/t3/audit/a02-batch1.md`。未修改 `src/runtime/*`、`src/ui/SettingsDialog.tsx`、`src/ui/Workspace.tsx`、`src/contracts.ts`、`schema.sql`、`crates/*`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/threadSelectionStore.ts`：`useThreadSelectionStore`（`toggleThread`、`rangeSelectTo`、`removeFromSelection`、`clearSelection`、`hasSelection`）与 `getThreadKeysToDeselectAfterDelete`。
  - `T/apps/web/src/components/Sidebar.tsx`：`handleThreadClick`（`isModClick`、`event.shiftKey`）、`handleMultiSelectContextMenu`、`handleThreadContextMenu`（命中选中项时切换批量菜单）。
  - `T/apps/web/src/components/Sidebar.shiftGuard.ts`：`createSidebarShiftGuard`（`MOVED_ROW_PRESS_DELAY_MS = 500`、`OWN_INPUT_WINDOW_MS = 500`）。
- 本地基线（`4c08682`）：
  - `src/ui/Sidebar.tsx` 原仅支持单行点击打开、单行 Pin / Fork / Archive / Copy Thread ID 与单行右键菜单；无多选状态、区间选择、触屏选择入口或批量操作，也无行位移动后的按压防误触。
  - `src/runtime/registry.ts::forkThread` 在创建分叉后会调用 `selectEnvironmentProjectThread` 跳转焦点；批量 Fork 直接走现有 RPC 命令 `dispatchChecked(registry, environmentId, { type: "threadFork", sourceThreadId, newThreadId })`，在不改 `runtime` 的前提下避免连跳活动线程污染 A06 导航历史。
  - 现有契约与 `ClientRegistry` 不含批量置顶/归档/删除/分叉事务端点、不含 `markThreadUnread`、不含 Snooze 与 Settle 能力；本批严格只使用现有 API（`togglePinThread`、`threadArchive`、`threadUnarchive`、`threadFork`、`threadDelete`、剪贴板复制）。

## 改动内容

### 1. 新增独立模块 `src/ui/sidebarSelection.ts`

- **跨环境防碰撞键**：复用 `sidebarOrganization.ts` 的 `threadIdentityKey(environmentId, threadId)` 与 `safeDomToken`，所有选择集合、锚点、可见映射、执行结果和选择框 `testID`（`thread-select-${domId}`）均以 `(environmentId, threadId)` 元组隔离，避免跨环境重复原始 `threadId` 串选或误操作。
- **选择与范围算法**：
  - `isSelectionModPress`：镜像上游，macOS 使用 `modifiers.platform`（Cmd），其他平台使用 `modifiers.control`（Ctrl）。
  - `toggleThreadSelection`：支持 `seedOpenThread`（桌面 Cmd/Ctrl 点击首次多选时纳入当前可见的活动线程）与显式切换（触屏勾选框/长按只切换被点击行，不隐式带上其他线程）。
  - `rangeSelectThread`：严格沿 `orderedVisibleKeys`（已筛选、搜索、作用域限定并排除折叠项目/分组的可见顺序）计算正反向范围；若旧锚点不可见或不存在，仅选中目标行并重置锚点，绝不纳入不可见线程。
  - `selectAllVisibleThreads`、`removeFromSelection`、`getThreadKeysToDeselectAfterDelete`、`reconcileSelectionWithVisible`。
- **可见项单一真源**：`buildOrderedVisibleThreadEntries` 统一支持 A01 的 `separate`（按环境）和 `repository_path`（按路径聚合）两种分组模式，以及项目排序、搜索、状态筛选、项目作用域、折叠状态，供范围选择、全选、对账和批量执行共用。
- **批量摘要、剪贴板消歧与反馈**：
  - `resolveVisibleBulkTargets` 与 `filterTargetsForBulkAction` 严格限制操作对象为当前可见目标，按状态筛选出 `pin` / `unpin` / `archive` / `unarchive` 目标集合并记录 `skippedKeys`。
  - `formatThreadIdsForClipboard`：仅当选集中存在跨环境重复原始 `threadId` 时自动加 `${environmentId}:${threadId}` 前缀消歧，否则保留纯 ID 换行输出。
  - `formatHiddenDeselectedNotice` 与 `formatBulkOperationFeedback`：明确反馈成功/失败/跳过/取消数量及前两条失败原因（超过 2 条显示 `(+N more)`）。
- **可取消、逐项重校验的顺序执行器**：`executeBulkThreadAction` + `createBulkCancelToken`：
  - 启动前与每一项派发前均重新查询 `getVisibleByKey()`；若目标因折叠、筛选或并发删除变为不可见，直接跳过并计入 `skippedKeys`，禁止静默操作不可见目标。
  - 每一项派发前检查 `cancelToken.isCancelled`；用户点击取消后，不再派发后续项目并归入 `cancelledKeys`；已发出请求照常结算真实结果。
  - 单项失败不中断后续项目，最终保留失败与取消项供重试或核对。
- **行重排按压防误触**：`createRowMoveGuard`（镜像上游 `Sidebar.shiftGuard.ts`），无 DOM `offsetTop` 依赖，基于可见键索引序列判断非用户输入引发的后台重排（500ms 窗口内忽略被移动行的误按压；初始空列表填充与用户操作窗口内重排不拦截）。

### 2. 更新 `src/ui/Sidebar.tsx`

- **保持 A01/A04/A06/A09 默认界面与 Tab 序列**：未进入选择模式且选集为空且无进行中批量任务时，不渲染批量栏、不渲染行勾选框、不新增顶栏按钮。
- **多入口（含触屏）**：
  - `sidebar-project-scope` 弹出菜单内新增 `Select threads` / `Done selecting`（`sidebar-scope-select-mode`）。
  - `ThreadRow` 内容 `<View>` 挂载 `onLongPress`（配合 NSH `pickPress` 仅监听长按时将普通点击透传给外层 `<Button>`，长按进入选择模式并选中当前行）。
  - 单行右键菜单新增 `Select`；对已选中行右键时弹出批量上下文菜单（Pin / Unpin / Fork / Archive / Restore / Copy Thread IDs / Delete… / Select all visible / Clear selection）。
  - 选择模式激活后每行左侧渲染可点击/可读屏的勾选框（`thread-select-${domId}`，带 `accessibilityState={{ checked }}`），行本身点击改为切换或范围选择而不导航打开线程；同时隐藏行内悬停快捷按钮防止触屏误触。
- **批量操作栏与反馈横幅**（适配 `280px` 移动抽屉宽度）：
  - `sidebar-bulk-bar` 展示选中计数（或实时进度 `Archiving 1/3`）、`All`（`sidebar-bulk-select-all`）、`Range`（`sidebar-bulk-range-toggle`，方便触屏在无 Shift 键时完成从锚点到下一行的范围选择）、`Clear`/`Done`（`sidebar-bulk-clear`）以及按现有 API 动态显示的批量按钮：`Pin (N)`、`Unpin (N)`、`Fork (N)`、`Archive (N)`、`Restore (N)`、`Copy IDs`、`Delete (N)`。
  - 执行期间展示 `Cancel`（`sidebar-bulk-cancel`）并立即进入 `Cancelling…` 状态。
  - `sidebar-bulk-feedback` 固定在 `<Scroll>` 之外，确保任何滚动位置下都能立即看到隐藏自动取消勾选警告、部分失败原因、跳过数与取消结果，并支持 `Dismiss`。
- **破坏性删除确认弹窗**：`DeleteThreadsDialog`（`delete-threads-dialog`）展示删除数量、跨环境数量、最多 5 条目标预览及明确提示；点击 `Cancel`（`delete-threads-cancel`）不发送任何 RPC 且保留选集；确认时仅执行确认瞬间的可见目标并在执行期支持逐项重校验与中途取消。
- **渐进式 Escape 快捷键**：仅在存在选择模式/范围模式/选集/进行中任务且无弹窗/Popover 打开时，通过 `keymap.bind("escape", ..., { when: "notEditing", repeat: false })` 绑定；按顺序处理：退出 `rangeMode` → 请求取消进行中批量任务 → 清空选集并退出选择模式。未激活选择态时完全不绑定 Escape，保护 A06 移动抽屉/检查器关闭与时间线搜索行为。
- **对账与保护**：
  - `orderedVisibleKeys()` 变化时自动驱动 `rowMoveGuard.updateOrder` 与 `reconcileSelectionWithVisible`；被折叠/筛选/作用域/删除隐藏的选中项立即移除并在非批量执行期间显示警告横幅。
  - 全部搜索、筛选、分组、排序、折叠及选择动作均调用 `rowMoveGuard.recordUserInput()`。

### 3. 新增专属测试

- `src/ui/sidebarSelection.test.ts`（8 项）：修饰键平台判定、跨环境重复 ID 隔离与活动线程种子切换、正反向范围与隐藏锚点防护、对账清理与删除后去选、双分组模式可见项计算、剪贴板重复 ID 前缀消歧、批量执行器部分失败/中途取消/执行中动态隐藏跳过、行重排防误触时间窗。
- `src/ui/sidebarSelection.fixture.tsx` + `src/ui/sidebarSelection.test.tsx`（4 项）：真实 `<Sidebar>` + 双模拟环境（`env-alpha` / `env-beta`，均含 `shared-thr`），验证：
  1. 作用域菜单触屏入口进入选择模式、重复 `shared-thr` 独立切换、`Copy IDs` 前缀消歧、折叠项目后触屏 `Range` 自动跳过隐藏行、折叠/筛选隐藏已选项时明确提示并取消勾选、渐进式 `Escape`。
  2. 批量 `Archive` 部分失败（`env-alpha` 拒绝 `Thread is locked`，`env-beta` 接受）展示精确错误并仅保留失败线程选中。
  3. 批量 `Fork` 不劫持活动线程（保护 A06 导航）、删除确认弹窗 `Cancel` 零 RPC 且保留选集、借助 fixture 延迟队列验证删除进行中点击 `Cancel` 仅发出 1 次 RPC 并报告 `Cancelled delete: 1 succeeded, 1 remaining`。
  4. `390px` 视口 / `280px` 侧栏宽度下批量操作栏全量按钮可见且可用。

## 调试中捕获并修复的问题

1. `Button`（`nsh/base`）类型不暴露 `onLongPress`：按 `/home/mrtoniliu/.nsh/runtime/web/nsh.js::pickPress` 规则将 `onLongPress` 放在 `<Button>` 内部的内容 `<View>` 上（该 `<View>` 仅监听长按，单击自动透传外层 `<Button>`）。
2. `executeBulkAction` 中 `case "copyIds"` 因前面已提前 `return` 被 TypeScript 收窄报错，已删除不可达分支。
3. 折叠原锚点后若仅剩 1 条可见选中项，`Range` 按钮曾因 `anchorKey === null` 被禁用：调整为 `disabled={selectedCount() === 0}`，并在用户显式点击 `Range` 时将当前首个可见选中项设为可见锚点（`reconcileSelectionWithVisible` 仍严格清理隐藏锚点）。
4. 初始用 `window.addEventListener("keydown")` 在 `nsh/test` 中收不到 `app.keyboard.press("Escape")`（probe 显示 `last-key:none`）：改为与 `Workspace.tsx` / `Timeline.tsx` 一致的 `keymap.bind("escape", ..., { when: "notEditing", repeat: false })` 动态绑定并移除多余 window 监听。
5. `nsh/test` 中 `POST /api/rpc/dispatch` 的 `req.body` 为 JSON 字符串，以及在 fixture 中按仓库惯例（参考 `checkpointRollback.fixture.tsx`）通过可控延迟队列测试进行中取消。

## 验证命令与结果

均在独立工作树与隔离内存/假网络下运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/sidebarSelection.test.ts` | 通过（8/8，44ms） |
| `nsh test src/ui/sidebarSelection.test.tsx` | 通过（4/4，1.8s） |
| `nsh test src/ui/sidebarOrganization.test.ts`（A01 回归） | 通过（6/6，43ms） |
| `nsh test src/ui/sidebarOrganization.test.tsx`（A01 回归） | 通过（2/2，382ms） |
| `nsh test src/ui/navigationHistory.test.tsx`（A06 回归） | 通过（2/2，571ms） |
| `nsh test src/ui/addProjectDialog.test.tsx`（A04 回归） | 通过（4/4，5.5s） |
| `nsh test src/ui/workspaceLayout.test.tsx`（A09 回归） | 通过（3/3，765ms） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，513ms） |

## 未覆盖项与剩余依赖

1. **未包含上游 A03 / 非现有 API 批量项**：`Snooze`、`Settle`、`Mark unread`、批量标题重新生成、线程分组（`group`/`ungroup`）及服务端原子批量 RPC 端点当前不存在于 `src/contracts.ts` / `ClientRegistry` / 服务端，若需纳入需由协调者先扩展共享契约与后端接口（另：若希望批量 `Fork` 复用 `registry.forkThread`，需协调者在 `runtime` 增加 `selectAfterFork?: boolean` 参数）。
2. **仅纯逻辑测试但未在真实浏览器实测的交互**：
   - `onPress` 的 Cmd/Ctrl+Click 与 Shift+Click 修饰键分发（`nsh/test` 无修饰键点击 helper，目前通过 `sidebarSelection.test.ts` 纯函数测试 + 触屏 Range/勾选框 UI 测试覆盖，待 Web/Chromium 实机点验）。
   - `onLongPress` 真实触屏长按 500ms 触发、原生/Web 右键菜单 `Menu.popup` 实际弹出及 `menu` 点击回调。
   - `rowMoveGuard` 仅覆盖键索引序列变化，未接入浏览器 DOM `offsetTop` 像素级位移检测（NSH 跨平台抽象限制，详见 `Sidebar.shiftGuard.ts` 对照）。
   - `localStorage` / Web 打包与真实读屏、Linux 原生窗口、以及 `cgear-server` E2E 联调未在本批执行。
3. **本批未修改 Rust 代码**，未运行 `cargo test`；共享文档（`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md`、`coverage.md`）留由协调者统一更新。

2026-12-24 更新。侧栏现有[本机稍后提醒](a03-batch1.md)及[批量结算与重新打开](a43-settlement.md)，仍逐项派发。
