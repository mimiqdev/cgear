# A02 侧栏右键菜单 Web 修复（跨平台 `nsh/base` ContextMenu）

## 2026-12-23 联验修复记录

- 基线提交：`7cfce9e`（独立工作树分支 `mmq/d1f37166`）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）
  - `T/apps/web/src/components/Sidebar.tsx`：`handleProjectFolderContextMenu`（约 1414 行）通过 `api.contextMenu.show` 暴露项目动作；`handleMultiSelectContextMenu`（约 2999 行）根据选中线程集合构建批量菜单；`handleThreadContextMenu`（约 3345 行）在点中已选线程时切换到批量菜单，否则打开单线程菜单。
  - `T/apps/web/src/components/sidebar/SidebarThreadGroup.tsx`（约 457–596 行）：分组头菜单使用应用内菜单组件/`MenuPopup`，按指针位置展开，不在 Web 依赖原生桌面菜单。
  - `T` 的菜单项集合包含本移植尚未接入的 Snooze 子菜单、Settle、Unread、线程分组等；本次仅保留本地 A01–A04 已存在的动作，不引入旧版本垫片或新契约。
- 范围限制：仅修改 `src/ui/Sidebar.tsx`，新增专用菜单辅助 `src/ui/sidebarContextMenu.tsx`，新增专属测试 `src/ui/sidebarContextMenu.test.ts`、`src/ui/sidebarContextMenu.fixture.tsx`、`src/ui/sidebarContextMenu.test.tsx`，以及本记录。未修改共享契约、`schema.sql`、`src/runtime/*`、共享文档、`verify`、依赖或其他模块；未接触线上服务、真实配置或数据库，未重启服务，未委派子代理。

## 原实现问题核实（确认 Web 不可用）

基线 `src/ui/Sidebar.tsx` 共 5 处使用 `nsh/desktop` 的 `Menu.popup`：

- 批量已选集合菜单（`openBulkMenu`，1660 行）
- 侧栏顶栏「Reset sidebar width」菜单（1754 行）
- 项目菜单（`openProjectMenu`，3258 行）
- 分组菜单（`openGroupMenu`，3594 行）
- 单线程行菜单（`openThreadMenu`，3980 行）

NSH 0.11.0 Web 运行时在 `/home/mrtoniliu/.nsh/runtime/web/browser/scope.js:60` 与打包后的 `bootstrap.js:7174-7177` 将 `nsh/desktop` 的 `Menu` 覆盖为：

```js
Menu: { setApplicationMenu() {}, popup: () => Promise.resolve() }
```

因此 Web 中 `Menu.popup(...)` 被静默解析为空 Promise，既不抛错也不显示任何菜单；与 ChatHeader 联验发现的问题同类，确认需要修复，而不是仅提供「Web 可用」证据。

## 改动内容

### 1. 新增专用菜单辅助 `src/ui/sidebarContextMenu.tsx`

- 使用跨平台 `nsh/base` 的 `ContextMenu`、`MenuItem`、`MenuSeparator` 渲染（与 `RightPanel.tsx` 的现有用法一致），不再依赖 `nsh/desktop`。
- 统一菜单样式常量 `SIDEBAR_MENU_POPUP_CLASS`、条目/分隔线样式与 `SidebarMenuItems` 渲染组件；动作条目标题、禁用状态、destructive 属性与分隔线由纯函数构建，便于测试。
- 提供四类动作构建器，逐项保留现有动作、顺序、标签、计数与禁用条件：
  - `buildThreadMenuEntries`：`Select`、`Pin`/`Unpin`、`Snooze`/`Custom snooze`/`Unsnooze`/`Change snooze`、`Fork`、`Archive`/`Restore`、`Copy Thread ID`。
  - `buildBulkMenuEntries`：`Pin (N)`、`Unpin (N)`、`Snooze (N)`、`Unsnooze (N)`、`Fork (N)`、`Archive (N)`、`Restore (N)`、`Copy Thread IDs (N)`、`Delete (N)…`、`Select all visible (N)`、`Clear selection`，保留执行中禁用、不可见目标禁用与复制不随 busy 禁用的规则。
  - `buildProjectMenuEntries`：`New thread`、`New worktree thread`、`Copy path`、`Move project up/down`、`Always group by path` / `Use default grouping`（含 `separate` 覆盖的两项组合）、`Project settings…`、`Delete project…`。
  - `buildGroupMenuEntries`：`New thread`、`New worktree thread`、`Copy path`、`Move project up/down`、多成员 `Keep <env> (<id>) separate` / 单成员 `Keep separate`、可选 `Use default grouping`、`Project settings (env)…` / `Project settings…`、`Delete env project…` / `Delete project…`。
  - `buildSidebarHeaderMenuEntries`：`Reset sidebar width`。
- `resolveSidebarContextMenuOpen` 允许线程行忽略 `longPress` 打开请求；配合 `ContextMenu` 受控 `open` 状态，保留 A02 触屏长按进入选择模式而不弹出菜单。
- 所有可点击菜单项都有稳定的 `data-testid`：`sidebar-menu-<action-id>`。

### 2. 更新 `src/ui/Sidebar.tsx`

- 移除 `nsh/desktop` 的 `Menu` 导入及全部 `Menu.popup` 调用；改为 `nsh/base` 的 `ContextMenu` + `SidebarMenuItems`。
- 侧栏顶栏：用 `ContextMenu` 包裹现有顶栏 View（新增 `testID="sidebar-header"`），保留「Reset sidebar width」及其条件禁用；外层增加 `shrink-0` 保持原 52px 顶栏布局。
- 项目 / 分组头：`ContextMenu` 的 trigger 直接使用原有可聚焦的折叠 `Button`（`project-${id}` / `project-group-${domId}`），不新增 Tab 停靠点；外层行继续作为悬停区与外部右键回退入口（受控打开同一菜单），保持右键操作范围覆盖整行。菜单数据在打开时按当前项目/分组快照构建，动作仍作用于原环境/项目。
- 线程行：`ContextMenu` 的 trigger 直接使用原可聚焦线程行 View（`thread-${threadId}`），保留单击打开、修饰键选择、行重排防误点逻辑与焦点环；外层行作为状态区/悬停操作按钮的右键回退入口。右键已选行时动态切换到同一批量菜单；未选中行仍打开单线程菜单且不改变已选集合。
- 批量菜单：原 `openBulkMenu` 改为 `bulkMenuEntries` 计算值，仍基于 `resolveVisibleBulkTargets`、`summarizeBulkSelection`、`orderedVisibleKeys`，作用于当前可见选中目标；保留执行中禁用、删除确认弹窗、取消操作与选择清理。
- 焦点与 Escape：
  - trigger 保持原有可聚焦控件，因此键盘 Tab 顺序不变（A04 测试验证）；`ContextMenu` 自身负责键盘打开、项间移动、Escape 关闭并把焦点还给 trigger。
  - 菜单打开时记录 `rowMoveGuard.recordUserInput()`；关闭仅关闭菜单，不触发侧栏渐进式 Escape 清空选择（集成测试覆盖）。
- 线程行忽略 `ContextMenu` 的 `longPress` 打开原因，长按仍进入 A02 选择模式且不弹菜单。
- 默认状态不渲染任何菜单内容、批量栏或额外控件；关键布局帧与改前一致（见验证）。

## 可供 Chromium 复核的 `testID`

触发点：

- 侧栏顶栏：`sidebar-header`
- 线程行：`thread-${threadId}`（沿用既有 testID；跨环境相同原始 `threadId` 仍共享该值，复核建议使用唯一线程 ID 或先限定环境作用域）
- 项目折叠行：`project-${projectId}`
- 分组头：`project-group-${safeDomToken(groupKey)}`（例如路径分组 `safeDomToken("path:/srv/work/app")`）

菜单项：

| 菜单 | testID |
| --- | --- |
| 单线程 | `sidebar-menu-thread-select`、`sidebar-menu-thread-pin` / `sidebar-menu-thread-unpin`、`sidebar-menu-thread-snooze`、`sidebar-menu-thread-custom-snooze`、`sidebar-menu-thread-unsnooze`、`sidebar-menu-thread-change-snooze`、`sidebar-menu-thread-fork`、`sidebar-menu-thread-archive` / `sidebar-menu-thread-restore`、`sidebar-menu-thread-copy-id` |
| 批量已选 | `sidebar-menu-bulk-pin`、`sidebar-menu-bulk-unpin`、`sidebar-menu-bulk-snooze`、`sidebar-menu-bulk-unsnooze`、`sidebar-menu-bulk-fork`、`sidebar-menu-bulk-archive`、`sidebar-menu-bulk-restore`、`sidebar-menu-bulk-copy-ids`、`sidebar-menu-bulk-delete`、`sidebar-menu-bulk-select-all`、`sidebar-menu-bulk-clear` |
| 项目 | `sidebar-menu-project-new-thread`、`sidebar-menu-project-new-worktree`、`sidebar-menu-project-copy-path`、`sidebar-menu-project-move-up`、`sidebar-menu-project-move-down`、`sidebar-menu-project-group-by-path`、`sidebar-menu-project-use-default-grouping`、`sidebar-menu-project-settings`、`sidebar-menu-project-delete` |
| 分组 | `sidebar-menu-group-new-thread`、`sidebar-menu-group-new-worktree`、`sidebar-menu-group-copy-path`、`sidebar-menu-group-move-up`、`sidebar-menu-group-move-down`、`sidebar-menu-group-keep-separate` 或 `sidebar-menu-group-keep-separate-${safeDomToken(projectIdentityKey(envId, projectId))}`、`sidebar-menu-group-use-default-grouping`、`sidebar-menu-group-settings`、`sidebar-menu-group-delete` |
| 顶栏 | `sidebar-menu-reset-width` |

## 验证命令与结果

均在独立工作树与隔离内存/假网络下运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/sidebarContextMenu.test.ts src/ui/sidebarContextMenu.test.tsx` | 通过（7/7；纯动作构建 4 项 + 真实 Sidebar 集成 3 项） |
| `nsh test src/ui/sidebarOrganization.test.ts src/ui/sidebarOrganization.test.tsx src/ui/sidebarSelection.test.ts src/ui/sidebarSelection.test.tsx src/ui/sidebarSnooze.test.ts src/ui/sidebarSnooze.test.tsx src/ui/addProjectDialog.test.tsx src/ui/workspaceLayout.test.tsx src/ui/ui.test.tsx` | 通过（39/39；A01/A02/A04/A09 回归） |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `git diff --check` | 通过（无空白/冲突标记问题） |

覆盖要点：

- 单线程菜单：全部动作可见；右键不改变活动线程；复制 ID 作用于被右键线程；状态区外部右键回退仍作用于该行；Snooze 打开本地弹窗且零 RPC。
- 批量菜单：右键已选行打开批量菜单，右键未选行仍为单线程菜单且保留选集；跨环境复制与批量置顶精确路由到 `env-alpha`/`env-beta` 对应线程；Escape 只关闭菜单；Delete 打开确认弹窗且取消不发 RPC。
- 触屏长按：长按线程行进入选择模式并选中该行，不显示菜单。
- 项目/分组/顶栏：所有 A01/A04 动作可见；复制路径、项目设置、新建线程、分组设置、删除确认取消（零 RPC）、按成员拆分分组、顶栏重置宽度均按作用域生效；悬停操作区外部右键仍命中对应项目。
- 键盘焦点与 Tab 顺序（`platform: "web"`）：从搜索框 Tab 4 次到达项目按钮并 `Shift+F10` 打开菜单；Escape 后焦点回到项目按钮，Enter 仍可折叠/展开；Tab 3 次到达线程行，`Shift+F10` 打开/关闭后可再次打开，验证焦点恢复。
- 布局：与改动前 `layoutTree()` 对照，`sidebar-search`、`sidebar-project-scope`、`sidebar-new-thread`、`project-proj-a-work`、`new-thread-proj-a-work`、`new-worktree-thread-proj-a-work`、`thread-shared-thr` 的位置与尺寸完全一致；集成测试断言顶栏 279×52、项目行高 32、线程行高 36，默认无批量栏/菜单。

## 未覆盖项与剩余依赖

1. 未运行 Chromium 实机或打包 Web UI 复核；已提供上述 stable `testID`，建议在 Chromium 中验证右键触发、菜单定位、Escape/点击外部关闭、键盘 Shift+F10 与跨环境线程菜单作用域。
2. 仅验证 `nsh test` 的 Linux/Web 平台配置与 NSH 0.11.0 运行时；未在 macOS/Windows/Linux 原生窗口实机验证菜单外观与原生宿主焦点行为（由 `Menu.popup` 改为应用内跨平台菜单后视觉统一）。
3. 跨环境重复原始 `threadId` 的 `thread-${threadId}` testID 共享问题为既有设计，本次未改动既有 testID 约定；内部菜单动作以 `environmentId + threadId` 隔离并在集成测试中以不同 ID 覆盖。
4. 按任务要求未修改 `verify` 脚本与共享文档，未接触线上服务、数据库，未重启服务。

## 2026-12-24 主线验收

隔离 Chromium `drive.mjs --approval` 117 项通过。worktree-base 通过项目右键菜单打开新建工作树，sidebar-context 验证单行和批量右键菜单可见且 Escape 保留双行选择。未验证原生平台与物理触屏。
