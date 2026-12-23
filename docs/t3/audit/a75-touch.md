# A75 右侧标签触屏与窄栏操作

- **日期**：2026-12-24
- **本地基线**：`fa6551359588c4dfcc0f6103001415d175911416`（`fa65513`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **改动范围**：
  - `src/ui/RightPanel.tsx`
  - `src/ui/rightPanelTabs.ts`
  - `src/ui/rightPanelTabs.test.ts`
  - `src/ui/rightPanelTabs.test.tsx`
  - `src/ui/rightPanelTabs.fixture.tsx`
  - `docs/t3/audit/a75-touch.md`（本记录）
- **未改动范围**：`src/ui/workspaceLayout.ts`、`src/ui/Workspace.tsx`、`src/ui/Sidebar.tsx`、`src/ui/icons.tsx`、`src/ui/primitives.tsx`、`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、依赖与锁文件、`.agents/skills/verify/`、共享文档（包括 `docs/t3/audit/a75-tabs.md`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`）及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未运行完整 `nsh test`、Web 打包或真实 Chromium/物理触屏。

## 1. 上游与本地实际行为核对

`T/` = `/tmp/t3code` @ `739704f1`。

| 依据 | 上游行为 | 本地核对结果与本批处理 |
| --- | --- | --- |
| `T/apps/web/src/components/RightPanelTabs.tsx:onActivateTab`（约 1641–1653 行）、`:RightPanelTab`（约 1210–1236、1264–1272 行） | 选择范围只由 `onClick` 的 `event.shiftKey` 触发，锚点为当前活动标签；无触屏选择入口或选择态工具条。右键通过 `handleTabContextMenu` 调用 `api.contextMenu.show`。 | 本地 `RightPanel.tsx` 同样只有 Shift-click/Shift+方向键扩展范围；`nsh/base ContextMenu` 触屏长按可打开标签菜单，但菜单没有进入多选或触屏切换选择的入口，390px 触屏无法在无物理 Shift/右键时选择任意一组标签。新增仅窄栏（面板宽度 ≤ 460px）可见的 `Select tabs` 菜单项、触屏选择态与选择工具条。 |
| `T/apps/web/src/components/RightPanelTabs.tsx:SortableTabList`（约 1001–1045 行）、`tabSortingStrategy`（约 977–997 行） | 使用 dnd-kit `PointerSensor`（`activationConstraint.distance: 6`）整组拖动，拖动未选中标签前清空选择。 | 本地使用 NSH 原生 `dragValue`/`onDragOver`/`onDrop`。触屏长按拖动时 ContextMenu 长按与拖动会同时触发，并在松手后留下菜单；选择态下 `ContextMenu` 被禁用/忽略长按，进入拖动目标时也会关闭菜单。触屏选择态点击标签只切换选择、不激活；`Close selected` 复用既有 `closeSurfaceIds` 与关闭栈。 |
| `T/apps/web/src/components/RightPanelTabs.tsx:handleTabContextMenu`（约 1515–1635 行） | 选中标签显示 `Close selected tabs`，否则 `Close`；`Close others`、`Close to the right`、`Close all`；末标签禁用 `Close to the right`。 | 保留所有原菜单项和桌面右键/Shift 行为；窄栏额外提供 `Select tabs`。触屏选择态下工具条直接复用现有批量关闭（`Close selected`）与清空，`Close others/right/all` 仍在普通态长按菜单中。 |
| `T/apps/web/src/components/RightPanelSheet.tsx`（第 14–35 行）、`T/apps/web/src/hooks/useRightPanelSheetLayout.ts`（第 12–33 行）、`T/apps/web/src/rightPanelLayout.ts:1`、`T/apps/web/src/components/chat/ChatRightPanel.tsx` | 窗口 ≤ 980px 时右栏改为 sheet；≤ 760px 时 sheet 宽 `min(88vw, 24rem)`，tab 条内容与交互没有触屏专用多选。 | 本地 `Workspace.tsx`/`workspaceLayout.ts` 已有 ≤ 460px 全宽 overlay drawer；本批按范围不改外壳，只让 `RightPanel` 以自身实测宽度 ≤ 460px 识别窄栏并启用 `Select tabs`，桌面宽栏默认布局与 Tab 顺序不变。 |
| `T/apps/web/src/components/RightPanelTabs.tsx` 顶部 `shouldOpenDefaultBrowserProfileFromMenuClick`（第 216–218 行） | 触屏点击浏览器默认 profile 子菜单不直接打开默认 profile。 | 本地右栏新增表面菜单没有浏览器 profile 子菜单；保留现有 `+` 菜单行为，不做无关移植。 |
| `T/apps/web/src/components/RightPanelTabs.browser.test.tsx`（第 276–301 行） | 回归覆盖：指针按住关闭按钮移动超过拖动阈值后仍能关闭标签（`#19079`）。 | 本地关闭按钮在未激活/未悬停/未选中时 `opacity-0`，但在触屏上仍可被命中；探测/回归确认点击未激活标签隐藏关闭区会误关闭。新增 `pointer-events-none` 使其点击穿透到标签行，改为激活/选择标签；长按标签或关闭区只打开菜单，不激活、不关闭。 |

### 1.1 本批复现并补齐的真实缺口

1. **390px 触屏没有多选入口**：本地窄栏 `ContextMenu` 长按菜单只有 `Close`/`Close others`/`Close to the right`/`Close all`，无 Shift/右键时无法选择一组标签后成组拖动或批量关闭。复现：在 390px 面板打开 Files、Peers，长按 Files 只有关闭项，点击其他标签只会切换活动标签。
2. **触屏长按拖动留下菜单**：修复前在 NSH 触屏语义下对标签长按拖动 `hold: 650` 会一边移动标签一边打开并残留 ContextMenu；松手后菜单仍在，存在随后误点批量关闭的风险。修复后窄栏普通拖动和选择态拖动都会在拖动目标时关闭菜单，选择态下长按不再触发菜单。
3. **隐藏关闭区仍可触屏误关闭**：未激活标签隐藏的 16px 关闭按钮仍接收指针；点击其区域会直接关闭标签。修复后隐藏态关闭按钮不接收指针，点击落到标签行执行激活/切换选择。
4. **已等价项补回归**：本地长按标签原本不会激活标签、长按关闭按钮原本不会关闭标签；新增回归锁定这些行为及拖动后的活动标签/关闭计数不变。

## 2. 本批实现

### 2.1 纯逻辑（`src/ui/rightPanelTabs.ts`）

- 新增 `toggleRightPanelSelection(selectedIds, surfaceId)`：触屏选择态切换单个标签成员，不依赖活动标签锚点。
- 新增 `pruneRightPanelSelection(selectedIds, availableIds)`：关闭标签或上下文变化时剔除失效/重复 id，保持选择顺序。
- 原有 Shift 区间、成组移动、关闭栈、重开、滚动纯逻辑保持不变。

### 2.2 `src/ui/RightPanel.tsx`

- **窄栏判定与选择态**：根节点 `onLayout` 记录实际宽度；`panelWidth <= 460` 时在标签右键/长按菜单末尾显示 `Select tabs`（`testID="right-panel-tab-menu-select"`）。选择单标签进入触屏选择态；点击任意标签只切换成员，不改变活动标签、不触发内容切换。
- **选择工具条**：仅触屏选择态渲染（不影响桌面默认布局和 Tab 顺序），位于标签栏下方：
  - `testID="right-panel-selection-bar"`
  - `testID="right-panel-selection-count"`（`N selected`）
  - `testID="right-panel-selection-close"`（`Close selected tabs`，调用既有 `closeSurfaceIds(selectedIds())` 与关闭栈）
  - `testID="right-panel-selection-clear"`（`Clear tab selection`）
- **不误激活/误关闭**：
  - `ContextMenu` 改为受控 `open={tabMenuId() === surface().id}`；触屏选择态下 `disabled` 且忽略 `reason === "longPress"`，使长按可进入拖动而不弹菜单。
  - 拖动经过目标/放下（`handleTabDragOver`/`handleTabDrop`）关闭残留菜单；拖动未选中标签会清空选择。
  - 隐藏态标签关闭按钮增加 `pointer-events-none`，仅视觉/指针隐藏，不改变桌面 Tab 顺序和焦点能力。
  - 切换上下文、打开/激活请求、Escape、键盘方向键/Home/End 非扩展选择、全部重开均清理触屏选择；选择失效自动裁剪并关闭选择工具条。
- **保持**：桌面默认宽栏不渲染 `Select tabs` 与选择工具条；原有 Shift-click、Ctrl/右键菜单、中键关闭、Alt+Shift 键盘重排、溢出滚动/滚轮/自动滚动、按线程持久化、Direct-IP 与当前业务不变。

### 2.3 测试与夹具

- `src/ui/rightPanelTabs.fixture.tsx`：新增 `a75-panel-390` 按钮把隔离面板设为 390px；保留 `a75-panel-fit` 等既有入口。
- `src/ui/rightPanelTabs.test.ts`：新增 1 项纯逻辑测试（切换任意标签、去重、剔除已关闭 id）；共 8 项纯逻辑测试。
- `src/ui/rightPanelTabs.test.tsx`：新增 2 项 390px 触屏 UI 测试（在 NSH 无头 `platform: "ios"` 下使用长按/长按拖动语义，无真实服务/数据库/文件系统）：
  1. **390px 触屏选择、成组拖动与批量关闭**：长按 Files 打开菜单且不激活/不关闭；进入 `Select tabs` 后点 Peers 得到 2 selected 且仍停留在 Changes；长按拖动 Files 到 Changes 使 `files,peers,changes` 整组重排且不残留菜单、不误激活/关闭；`Close selected` 关闭 Files/Peers 保留 Changes，并用既有 `+` 菜单重开全部。
  2. **长按/隐藏关闭区防误操作**：点击未激活 Files 的隐藏关闭区会激活 Files 而不是关闭；长按标签和长按关闭区只打开菜单，不激活、不关闭；清除选择后普通点击恢复激活；普通触屏长按拖动重排后无残留菜单、活动标签与关闭计数不变。
- 既有 5 项桌面/溢出/持久化 UI 测试与 7 项纯逻辑测试未改断言并通过。

## 3. 验证命令与结果

在独立工作树执行，仅使用内存存储、假 registry/网络桩与 NSH 无头引擎；未连接线上服务、真实配置或数据库，未重启，未委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/rightPanelTabs.test.ts src/ui/rightPanelTabs.test.tsx` | 通过：**15 passed, 0 failed**（8 纯逻辑 + 7 无头 UI） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

## 4. Chromium 触屏验证 testID 与步骤

在 390×844 触摸模拟（`hasTouch: true`、`isMobile: true`）的隔离 Web 包中验证，勿连接线上服务或真实配置：

- **testID**：
  - `workspace-inspector-panel` / `inspector-overlay` / `inspector-overlay-drawer` / `toggle-inspector`
  - `right-panel-tab-strip`、`inspector-tab-changes`、`inspector-tab-files`、`inspector-tab-peers`
  - `inspector-tab-close-files` 等 `inspector-tab-close-<id>`
  - `right-panel-add-surface`、`right-panel-add-files`、`right-panel-add-peers`
  - `right-panel-tab-menu-close`、`right-panel-tab-menu-close-others`、`right-panel-tab-menu-close-right`、`right-panel-tab-menu-close-all`、`right-panel-tab-menu-select`
  - `right-panel-selection-bar`、`right-panel-selection-count`、`right-panel-selection-close`、`right-panel-selection-clear`
  - `right-panel-reopen-all`
- **步骤**：
  1. 390×844 触摸模式打开工作区，展开右栏（`toggle-inspector` / 窄屏 overlay）。经 `right-panel-add-surface` 打开 Files、Peers，激活 Changes。
  2. 长按 `inspector-tab-files` 约 600ms：断言菜单出现 `right-panel-tab-menu-select` 等项；Changes 内容仍显示，标签与 `closed:0` 未变。
  3. 点击 `right-panel-tab-menu-select`：断言 `right-panel-selection-bar` 出现且 `right-panel-selection-count` 为 `1 selected`；点 `inspector-tab-peers` 变为 `2 selected`，Changes 仍为活动内容。
  4. 在 `inspector-tab-files` 上按住约 650ms 后拖到 `inspector-tab-changes` 再松手：断言标签顺序变为 Files、Peers、Changes，拖动中/后无 `right-panel-tab-menu-close`，未激活其他标签、未关闭标签。
  5. 点击 `right-panel-selection-close`：Files/Peers 消失、Changes 保留、选择工具条消失；点 `right-panel-add-surface` → `right-panel-reopen-all` 恢复两标签。
  6. 再次进入选择态后点 `right-panel-selection-clear`：工具条消失，普通点按标签恢复激活内容。
  7. 未激活 Files 时点击其右侧隐藏关闭区（或 `inspector-tab-close-files` 位置）：Files 被激活/选中而不关闭；长按标签或关闭区只打开菜单，不激活、不关闭。
  8. 将面板恢复桌面宽栏（>460px）：菜单不再出现 `right-panel-tab-menu-select`，默认无选择工具条；Shift-click 区间选择、右键批量关闭、原 Tab 顺序与默认布局保持。

## 5. 未覆盖项与剩余缺口

1. **仅验证 NSH 无头触屏语义**：未运行真实 Chromium/物理触屏，上述 Chromium 步骤待集成阶段实机复核；真实浏览器长按阈值、popover 定位/层级、触摸滚动惯性与安全区未实测。
2. **上游无触屏多选可逐行对齐**：`739704f1` 没有触屏多选入口；本批为 C-Gear 窄栏扩展，不是上游逐像素移植。
3. **入口范围**：`Select tabs` 只在面板实测宽度 ≤ 460px 的标签菜单显示，避免桌面默认菜单/布局变化；宽屏触屏设备需使用桌面 Shift/键盘选择或缩窄窗口。选择态下不重复放置 `Close others/right/all` 按钮，退出选择态后可继续使用普通长按菜单；选择态下右键菜单被禁用，由工具条承担批量关闭。
4. **选择态仅支持逐标签切换**：未实现触屏拖选或滑动手势范围选择；如需连续多选需逐个点按（或桌面 Shift 范围）。
5. **未覆盖真实辅助技术与多窗口/远程场景**：未验证 TalkBack/VoiceOver 朗读、系统长按菜单与浏览器保留手势；未运行全量测试、Web 打包或 Rust 测试。

## 2026-12-24 主线集成

隔离 Chromium 以 390×844、hasTouch 和独立浏览器上下文复用临时配对。长按 Files 700 ms，选择 Files 和 Peers 时 Changes 保持显示，关闭两项后通过加号菜单同时重开。首次在同一窗口切换尺寸后五个标签仍能排下，桌面溢出用例无法触发。最终分开触摸与桌面上下文，触摸点击等待目标稳定，保留原桌面拖动和滚动断言。NSH 全量 673 项、Web 打包和隔离 Chromium 146 项均通过，证据包含 panel-touch.png。尚未用物理触屏验证拖动。
