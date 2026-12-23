# A75 右侧标签管理（独立工作树记录）

- **日期**：2026-12-24
- **本地基线**：`5c697b766c64b499611d105512ee6c9da7082612`（`5c697b7`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/RightPanel.tsx`
  - `src/ui/workspaceLayout.ts`
  - `src/ui/rightPanelTabs.ts`（新增独立纯逻辑模块）
  - `src/ui/rightPanelTabs.test.ts`（新增 7 项纯逻辑测试）
  - `src/ui/rightPanelTabs.fixture.tsx`（新增隔离 UI fixture）
  - `src/ui/rightPanelTabs.test.tsx`（新增 4 项 NSH 无头 UI 测试）
  - `src/ui/workspaceLayout.test.ts`、`src/ui/workspaceLayout.fixture.tsx`（既有 `workspaceLayout` 专属测试：适配按上下文持久化格式与 A09 fixture 种子）
  - `docs/t3/audit/a75-tabs.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、`src/ui/Workspace.tsx`、`src/ui/Sidebar.tsx`、`src/ui/icons.tsx`、`src/ui/primitives.tsx`、依赖与锁文件、`.agents/skills/verify/`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/coverage.md` 及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派子代理。

## 1. 上游与本地依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/RightPanelTabs.tsx:RightPanelTabs`、`:selection`、`:selectedSurfaces`、`:onActivateTab`（约 1306–1335、1640–1650 行） | Shift-click 选择从当前活动标签到点击标签的闭区间；再次 Shift-click 活动标签取消选择；活动标签、上下文或首尾标签失效时清除选择；非 Shift 点击清空选择并激活 | `rightPanelTabs.ts:rightPanelSelectionIds`、`shiftClickSelection` 与 `RightPanel.tsx` 的 `selection` 信号；选择作用域使用环境+父线程上下文键，视觉与无障碍状态同步 |
| `T/apps/web/src/components/RightPanelTabs.tsx:tabSortingStrategy`、`:SortableTabList`（约 977–1045 行）及 `T/apps/web/src/rightPanelStore.ts:moveSurface`、`:moveSurfaces`（约 1534–1562 行） | 多选标签整体拖动；`moveSurfaces` 按源/目标相对位置插入整组，保持组内顺序；目标在移动集合内为空操作 | `rightPanelTabs.ts:moveRightPanelSurfaces` 与 NSH 原生 `dragValue`/`canDrop`/`onDragOver`/`onDrop`；选中组拖动，非选中标签拖动前清除选择，目标高亮与跨溢出自动滚动 |
| `T/apps/web/src/components/RightPanelTabs.tsx:handleTabContextMenu`（约 1515–1630 行） | 标签右键菜单：选中标签显示 `Close selected tabs`，否则 `Close`；`Close others`、`Close to the right`、`Close all`；禁用条件按标签数与位置（末标签禁用 Close to the right） | 使用 `nsh/base` 的 `ContextMenu`/`MenuItem` 绘制菜单，动作与禁用条件对齐；线程标签额外保留 `Open in main view` |
| `T/apps/web/src/components/RightPanelTabs.tsx:handleTabAuxClick`（约 1629–1635 行） | 鼠标中键关闭单个标签 | 标签行 `onAuxClick` `button === "middle"` 关闭该标签（不批量关闭） |
| `T/apps/web/src/components/RightPanelTabs.tsx` 滚动条、滚轮与滚动箭头（约 1343–1375、1670–1715、1930–1970 行） | 溢出时显示左右箭头；垂直滚轮转横向滚动（Ctrl+滚轮与横向输入不被消费）；活动标签变化时滚入视野 | `RightPanel.tsx` 以 `onLayout`/`onScroll` 维护视口/内容宽度与偏移；溢出时渲染 `Scroll tabs left/right` 箭头；内容行 `onWheel` 平移横向偏移；活动标签通过 `reveal({ horizontal: "nearest" })` 滚入视野 |
| `T/apps/web/src/components/RightPanelTabs.tsx` 拖拽自动滚动 | 指针靠近标签条左右边缘时随拖动自动横向滚动 | 根据标签 `onLayout` 与 `onDragOver` 位置计算指针视口坐标，在 28px 边缘区内定时滚动（24px/30ms），离开/放下停止 |
| `T/apps/web/src/components/RightPanelTabs.tsx` 键盘与焦点 | 标签键盘导航（Home/End、方向键）与关闭活动标签后焦点转移 | `RightPanel.tsx:handleTabKeyDown` 实现左右方向键循环、Home/End、Shift+方向键扩展选择；关闭活动标签后焦点转到相邻标签；保留 `autoFocusOnMount` |
| `T/apps/web/src/rightPanelStore.ts:closeSurfaces`、`:closeOtherSurfaces`、`:closeSurfacesToRight`、`:closeAllSurfaces`（约 1490–1532 行）与订阅关闭记录 | 批量关闭保留剩余标签顺序；活动标签关闭时按位置回退（Close to right 回退到锚点，Close others 激活锚点）；关闭项按“非活动在前、活动最后”记录，重开时活动项先恢复 | `rightPanelTabs.ts:closeRightPanelSurfaces` 与 `RightPanel.tsx:closeSurfaceIds`；关闭栈每上下文持久化，批量关闭后可逐个或一次全部重开 |
| `T/apps/web/src/closedViewStore.ts`、`T/apps/web/src/reopenClosedView.ts:planNextReopen` | 关闭项按目标去重、保留最近记录；重开跳过仍打开或已失效视图 | `rightPanelTabs.ts:planReopenRightPanelSurface`、`reopenAllRightPanelSurfaces`；线程标签仅在其父线程仍有效时恢复 |
| `T/apps/web/src/rightPanelStore.ts` 持久化（`:partialize`、`:migrate`、`byThreadKey` 键） | 按线程键保存标签顺序、活动标签与关闭历史 | `workspaceLayout.ts:createRightPanelSessionCache` 与 `{ byContext }` 映射；按 `JSON.stringify([environmentId, threadId])` 隔离环境和线程；仅持久化内置表面，`thread:<subagentId>` 保留在会话内存中 |

本地只读/未改依据：`src/ui/RightPanel.tsx` 原实现仅单标签激活/关闭/重开与单全局内置布局；`src/ui/workspaceLayout.ts` 原 `createRightPanelSessionCache` 按上下文缓存但只把当前线程内置布局写回全局键；`src/ui/Workspace.tsx` 复用 `Workspace` 传入的 `panelSessionCache`。

## 2. 本批实质改动

### 2.1 新增纯逻辑模块 `src/ui/rightPanelTabs.ts`

- **选择**：`rightPanelSelectionIds` 对齐上游“活动标签为锚点、闭区间、作用域匹配”规则；`shiftClickSelection` 处理点击活动标签取消选择。
- **移动**：`moveRightPanelSurfaces` 完全采用上游 `moveSurfaces` 的插入索引（源在目标前则插入目标后，否则插入目标前），组内顺序稳定；`moveRightPanelSurfacesByStep` 支持整组向左/右移动一格；`adjacentRightPanelSurfaceId` 支持方向键循环。
- **拖拽载荷**：`createRightPanelDragPayload` 为选中组携带全部选中 ID，否则仅携带自身；`parseRightPanelDragPayload` 校验类型、拖动 ID、去重并拒绝空/非法值。
- **批量关闭**：`closeRightPanelSurfaces` 支持关闭选中/其他/右侧/全部；记录关闭栈时先非活动项、后活动项，过滤已打开的回退 `Changes`，去重并截断到 `MAX_CLOSED_SURFACES=10`；支持 `forcedActiveId`（Close others）与 `fallbackActiveId`（Close to right），并返回是否关闭面板。
- **重开**：`planReopenRightPanelSurface` 从关闭栈末尾弹出，跳过仍在打开或不可用标签；`reopenAllRightPanelSurfaces` 按原关闭栈顺序重开全部可用标签并激活最后恢复项。
- **滚动**：`clampRightPanelTabScrollOffset` 与 `resolveTabDragAutoScrollDirection` 提供溢出滚动与拖拽边缘滚动方向纯计算。

### 2.2 `src/ui/workspaceLayout.ts`

- **按上下文持久化**：`RIGHT_PANEL_SURFACES_STORAGE_KEY`（`cgear.ui.rightPanelSurfaces`）改为当前格式：
  ```json
  {
    "byContext": {
      "[\"env-a\",\"thread-a\"]": {
        "surfaces": [{ "id": "changes", "kind": "changes" }],
        "activeSurfaceId": "changes",
        "closedSurfaces": []
      }
    }
  }
  ```
  不保留旧单全局格式读取或迁移；`sanitizePersistedRightPanelSurfacesByContext` 丢弃非法条目并限制最多 `MAX_PERSISTED_RIGHT_PANEL_CONTEXTS = 64` 个上下文（最近写入保留）。
- **新增函数**：`rightPanelContextKey`、`sanitizePersistedRightPanelSurfacesByContext`、`toPersistedRightPanelSurfacesState`、`readPersistedRightPanelSurfacesByContext`、`readRightPanelSurfacesForContext`、`writeRightPanelSurfacesForContext`。
- **`createRightPanelSessionCache`**：`load` 按上下文读取独立持久化布局（无记录回退默认 `Changes`）；`save` 在内存按上下文保存完整会话（含 `thread:<subagentId>`），持久化仅保留内置标签并更新该上下文的映射条目，同时维护内存 LRU 上限 64；`contextKey === null` 不读写共享全局布局。
- **A41 隔离保持**：持久化层继续只接受内置表面（`changes`/`files`/`subagents`/`terminal`/`peers`），子代理线程标签永不落盘；跨线程/跨环境不会看到其他上下文的标签、顺序、活动项或关闭栈。

### 2.3 `src/ui/RightPanel.tsx`

- **选择与批量操作**：
  - 标签由 `nsh/base Tabs` 包裹的 `role="tab"` 视图承载（保留 `inspector-tab-*` testID 与 `accessibilityState.selected`）；Shift-click 区间选择并显示选中底色/环；活动标签与选择变更时校正选择；Escape 清除选择且不关闭面板。
  - 右键菜单使用 `nsh/base ContextMenu`，菜单项：线程标签 `Open in main view`；`Close selected tabs`/`Close`；`Close others`；`Close to the right`；`Close all`。
  - 中键 `onAuxClick` 关闭单个标签；关闭按钮仍只关闭当前标签。
  - `Close all` 与关闭最后标签仍回到 `Changes` 并调用 `props.onClose?.()`；批量关闭/关闭右侧/关闭其他使用上游活动回退规则并聚焦新活动标签。
- **成组移动与自动滚动**：
  - 每个标签作为 NSH 原生拖放源/目标：`dragValue` 携带选中组或单标签载荷；`onDragOver` 更新目标高亮并按指针视口位置启停边缘自动滚动；`onDrop` 调用纯逻辑整组重排。
  - 新增 `Alt+Shift+ArrowLeft/Right` 键盘重排整组/当前标签（上游未定义此快捷键，用于补足复核中的“键盘重排”缺口），以及方向键/Home/End 导航、Shift+方向键扩展选择。
- **溢出滚动**：
  - 标签条内容行监听 `onWheel`（忽略 Ctrl，按行/点换算 delta，横向优先）并调用 `ScrollRef.scrollTo`；仅溢出时显示左右滚动箭头（`right-panel-tab-scroll-left/right`），按视口宽度 75%（至少 120px）滚动；活动标签或溢出状态变化时 `reveal` 到可见范围。
- **重开与持久化接线**：
  - 保留 `nsh/base Menu` 加号入口（`right-panel-add-surface`）及全部 `right-panel-add-*` 项；关闭项菜单保留 `Reopen closed tab`，并在多于一个关闭项时提供 `Reopen all closed tabs`。
  - 切换线程/环境时加载对应上下文布局、重置选择/悬停/焦点/自动滚动并保存新上下文；状态变更持续保存到 `sessionCache`。
- **保持不变**：`requestedFilePath`/`requestedSubagent` 自动打开、子代理侧线程 pane、Changes 文件计数、Subagent 徽章、Peers 面板、最大化/关闭/重置宽度入口、现有 A09 `autoFocusOnMount` 行为。

### 2.4 既有专属测试适配

- `src/ui/workspaceLayout.test.ts`：更新持久化断言到 `readRightPanelSurfacesForContext` / `writeRightPanelSurfacesForContext`，明确验证不同线程与同线程 ID 不同环境的隔离，以及仅内置标签落盘。
- `src/ui/workspaceLayout.fixture.tsx`：A09 `a09-seed-tabs` 适配新 `{ byContext }` 格式，并为 A/B 两个线程分别写入相同种子，保持 A09 切线程用例语义不依赖全局共享。

## 3. 专属测试

### `src/ui/rightPanelTabs.test.ts`（7 项纯逻辑测试）

1. 选择范围：活动标签锚点、正反向范围、作用域不匹配、活动变化、缺失结束标签、点击活动标签取消。
2. 成组/键盘移动：单标签左右移动、整组前后插入、目标在组内/缺失空操作、整组步进边界、方向循环。
3. 拖拽载荷：选中组/单标签构造、去重、拒绝非法/空/不含拖动 ID 的载荷。
4. 批量关闭：选中/全部/活动及相邻标签/关闭默认标签/关闭其他/关闭右侧/关闭栈去重与上限；活动回退与关闭面板标记。
5. 重开：后进先出、跳过已打开与不可用线程标签、全部重开顺序与去重。
6. 滚动：偏移钳位与拖拽边缘方向（左右边缘、已达边界、无溢出）。
7. 持久化隔离：内存保留子代理标签；持久化仅内置标签；线程 A/B、环境 B 同线程 ID 互不覆盖；新缓存重新加载；存储 JSON 不含 `thread:`；非法上下文映射清理。

### `src/ui/rightPanelTabs.fixture.tsx` + `src/ui/rightPanelTabs.test.tsx`（4 项 NSH 无头 UI 测试）

fixture 使用真实 `ClientRegistry`、内存存储与假网络/空文件终端 peer 桩，直接挂载 `RightPanel`，无真实服务、数据库或文件系统。

1. **多选/成组拖动/批量关闭重开/加号菜单**：打开 4 个标签，Shift 选择区间并验证选中状态；拖动选中标签整组重排；右键菜单显示 `Close selected tabs` 并批量关闭；通过 `nsh/base` 加号菜单逐个重开；验证 Escape 清除选择且保留活动标签。
2. **上下文关闭与中键**：`Close to the right`（活动在右侧时回退锚点）、`Close others`（激活锚点）、未选中标签显示 `Close`、`Close all` 回到 Changes 并触发 `onClose`、`Reopen all closed tabs`、中键仅关闭单个标签、随后重开；无子代理线程标签泄漏。
3. **跨线程持久化与子代理隔离**：线程 A 重排/关闭/激活后，线程 B 从默认布局开始并建立不同布局；切回 A/B 保留各自内存状态；重挂载（新缓存）后恢复各自顺序、活动项与关闭栈；子代理标签仅父线程内存有效，切换线程不泄漏、重挂载不恢复、存储 JSON 不含子代理标签。
4. **溢出滚动/滚轮/显出/键盘重排/拖拽自动滚动**：320px 窄右栏打开 5 个标签；验证左右箭头禁用/启用与点击滚动；垂直滚轮转横向并往返；End/Home 键盘导航将边缘标签滚入视野；`Alt+Shift+ArrowRight` 重排当前标签；`dragAndHold` 贴近右边缘等待后内容自动左移并验证放下。

## 4. 验证命令与结果

仅在独立工作树运行 NSH 检查/测试与结构检查；未修改 Rust crate 或共享契约，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做浏览器/Chromium 或全量测试。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/rightPanelTabs.test.ts` | **7 passed, 0 failed** |
| `nsh test src/ui/rightPanelTabs.test.tsx` | **4 passed, 0 failed** |
| `nsh test src/ui/workspaceLayout.test.ts` | **6 passed, 0 failed** |
| `nsh test src/ui/workspaceLayout.test.tsx` | **3 passed, 0 failed**（A09 工作区/右栏回归） |
| `nsh test src/ui/ui.test.tsx` | **1 passed, 0 failed** |
| `node scripts/check-repo.mjs` | 通过（`5 structural checks, 0 violations`） |

## 5. 未覆盖项与剩余缺口

1. **真实浏览器/Chromium 与全量回归**：本轮只做 NSH 无头隔离测试；未验证真实 Chromium 的上下文菜单定位/层级、指针拖动视觉、触摸长按、滚动惯性、焦点环与读屏；未运行全量 `nsh test`、Web 打包或协调者集成验收。
2. **表面类型范围**：本地右栏仍只有内置 `changes/files/subagents/terminal/peers` 与 `thread:<subagentId>`；上游浏览器预览、独立文件/PR/issue/device/workflow 标签及其右键项（Keep open/Rename/Copy path/Duplicate/Mute 等）不在范围内。
3. **关闭栈与快捷键**：关闭栈每线程保留 `MAX_CLOSED_SURFACES=10`（上游全局 `closedViewStore` 为 20），且只在本右栏 `+` 菜单重开；未接入全局 `view.reopenClosed`（Mod+Shift+T）快捷键、非面板视图恢复或跨路由重开。`Reopen all closed tabs` 为本批补的批量重开入口，激活最后恢复项。
4. **键盘重排快捷键**：`Alt+Shift+ArrowLeft/Right` 是补足复核项的本地约定，上游 `RightPanelTabs` 无对应快捷键，也未加入共享 keybindings 设置/契约（范围限制）。
5. **拖动视觉与触碰**：使用 NSH 原生 `dragValue`（4px 阈值）替代 dnd-kit 的 6px 阈值、整组平移 transform 与 `restrictToHorizontalAxis` 物理约束；仅提供目标高亮与整组重排结果，无拖动预览/插入线动画，触摸长按拖动未单独验证。
6. **持久化边界**：按线程持久化的仅是内置标签的开关/顺序/活动项/关闭栈；子代理线程标签按 A41 仍只存在当前会话内存。存储映射提升到 64 个上下文后按最近写入淘汰，未提供用户清理入口。

## 2026-12-24 主线集成

合入独立提交 `2658af6` 后保留 A40 的文件行号参数。主线 `nsh check && nsh test` 462 项通过。隔离 Chromium 驱动 `drive.mjs --approval` 的 `panel-tab-range` 用 Shift 点击选中 Files 和 Peers，右键关闭选中标签，再经加号菜单全部重开，验证 Changes 保留。文件草稿与选区恢复、冲突确认同场通过。拖动与溢出仍需真实指针单独复核。

## 2026-12-24 全局重开

核对 T3 Code `739704f1` 的 packages/shared/src/keybindings.ts、apps/web/src/closedViewStore.ts、reopenClosedView.ts 和 components/ReopenClosedViewShortcut.tsx。新增可配置的 view.reopenClosed。Mod+Shift+T 按最近关闭顺序回到原环境与原线程，展开收起的检查器并聚焦对应标签。批量关闭优先恢复活动项。上限 20，终端不进入全局历史。子线程与预览仅在内存记录，重开预览不恢复地址。原加号菜单仍按线程工作。

无头验证跨线程恢复、空历史、加载等待、已删除目标跳过、遗忘环境、20 项上限和持久化边界。浏览器或系统可能保留默认组合，可在设置中改键。独立文件或 PR 资源恢复仍依赖对应标签模型。

隔离 Chromium 的 panel-reopen 通过。中键关闭 Peers 后按 Control+Shift+T，Peers 重新出现且 Files 保留。真实浏览器保留快捷键的情况仍需按宿主验证。

## 2026-12-24 成组拖动实测

复核同一上游提交的 `apps/web/src/components/RightPanelTabs.tsx` 中 Shift 选择和拖动结束逻辑。隔离 Chromium 的 `panel-tab-drag` 从 Changes、Files、Peers 三个标签开始。以 Peers 为活动项，Shift 点击 Files，鼠标按下 Files 并分 20 步移到 Changes 后松开。实际顺序为 Files、Peers、Changes。随后右键批量关闭选中两项、全部重开以及中键关闭和快捷键重开均通过。未覆盖溢出边缘滚动和触屏长按。

## 2026-12-24 标签栏溢出与拖动滚动

复核 T3 Code `739704f1` 的 `RightPanelTabs.tsx:1344,1684`，使用包含箭头的整条标签栏宽度判断是否溢出。原逻辑只量取箭头之间的宽度，三个标签从 320px 放宽至 360px 后仍显示箭头。新增回归先复现失败，修正后 NSH 类型检查、右栏 12 项和布局 10 项通过。

隔离 Chromium 的 `panel-tab-auto-scroll` 在溢出的标签栏里按住 Preview 拖到左边缘，在松开前测量 Files 的屏幕位置，验证向右移动超过 20px。无头测试覆盖右边缘。未验触屏长按。
本次隔离 Web 验证 101 项通过，证据目录 `2026-12-23T18-36-33-092Z-2b536ae0-6505-4033-ad2e-df2e07f8cb4e`。
