# A74 终端多窗格分隔条、比例持久化与键盘微调（批次 3）

- **日期**：2026-12-24
- **本地基线**：`1ea647a36dcbdeb485bbbd28465460f0e1f24dc3`（`1ea647a`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`；核对仓库生成的 `.nsh/types/nsh/base.d.ts` 中 `ResizablePanelGroup` / `ResizablePanel` 契约，并只读参考机器上的 `nsh-base-0.10.1/src/resizable/` 实现与 `/tmp/nsh-docs/element_resizable.md`
- **工作树/分支**：独立任务工作树（提交见最终交付报告；本文件随该提交）
- **改动范围**：
  - `src/ui/terminalPanes.ts`
  - `src/ui/TerminalTab.tsx`
  - `src/ui/terminalPanes.test.ts`
  - `src/ui/terminalTab.test.tsx`
  - `docs/t3/audit/a74-resize.md`（本记录）
- **未改动范围**：`src/ui/terminalTab.fixture.tsx`、`src/ui/terminalContext.ts`、`src/ui/terminalTheme.ts`、`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、共享键位配置与其他 UI 文件、路线图、覆盖表、`docs/t3/audit/a74-keyboard.md` 及其他任务文档。未触碰线上服务、真实配置或数据库，未重启，未再委派子代理，未运行完整套件、Web 打包或真实 PTY/Chromium 端到端。

## 1. 上游与框架核对

| 依据 | 关键事实 | 本批处理 |
| --- | --- | --- |
| `T/apps/web/src/types.ts:36-44`、`T/apps/web/src/terminalUiStateStore.ts` | 上游 `ThreadTerminalGroup` 只有 `id`、`terminalIds`、`splitDirection?`，按线程键持久化；没有每窗格比例字段。 | 在本地 `TerminalGroup` 增加可选 `paneFractions?: number[]`，继续使用既有 `cgear.ui.terminalLayouts` 存储键与 `[environmentId, threadId]` 作用域；默认等分归一为不写字段，保持旧布局/现有断言形状。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:1569-1646`（`TerminalSplitPanes`） | 截至 `739704f1`，上游同组多窗格是 `repeat(n, minmax(0, 1fr))` 的等分 grid，没有可拖动窗格分隔条、比例状态或每窗格尺寸恢复入口。 | 记录该差异：本批是按任务要求新增的 C-Gear 扩展，不是逐行移植上游窗格分隔条；保持上游同组 2–4 窗格、水平/垂直方向、分组与关闭语义不变。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:1998-2044`、`T/apps/web/src/components/preview/RightPanelResizeHandle.tsx`、`T/apps/web/src/hooks/useResizeDrag.ts` | 上游抽屉高度/右栏宽度拖动都是按下后按轴拖动、受限最小值、释放时提交偏好；右栏手柄具备 separator 角色与键盘焦点样式。 | 窗格分隔条改用 NSH 内置 `ResizablePanelGroup` / `ResizablePanel`（与本地 `Workspace.tsx` 同一原生原语）：拖动在核心帧循环中受限移动，释放时报告尺寸；手柄为 `adjustable` 角色，可聚焦并带 hover/active/focus-visible 指示线。 |
| `nsh 0.11.0` `ResizablePanelGroupProps` / `ResizablePanelProps`（`.nsh/types/nsh/base.d.ts`）；`nsh-base-0.10.1/src/resizable/panel.rs`、`resize_handle.rs`、`state.rs`（只读） | `ResizablePanel` 的 `size` 为轴向上的期望点数；所有面板都有 `size` 时按比例分享剩余/收缩空间；`onResize({ sizes })` 在拖动结束、双击重置、键盘步进与无障碍动作后报告可见面板尺寸；桌面非 macOS 上聚焦手柄方向键按 10 点步进，屏幕阅读器 `increment`/`decrement` 也按 10 点；双击手柄清除拖拽覆盖并恢复声明尺寸。 | `TerminalTab` 将当前活动组渲染为按 `splitDirection` 的 `ResizablePanelGroup`，每个可见窗格包在一个 `ResizablePanel` 中，使用 `paneFractions * 1000` 作为声明尺寸、`minSize={100}`（即最小比例 10%）；拖动结束将报告尺寸归一回 `paneFractions` 并持久化。 |
| `nsh-base-0.10.1/src/term/mod.rs:493-513,1138-1230`、`keys.rs` | 终端输入聚焦后键位通过 `for_focus` 发给 PTY（含 Tab、方向键、带修饰方向键与 IME 组合）；`TerminalRef` 无 blur/焦点退出接口（A74 键盘 DELAY 仍保留）。 | 不新增全局键盘监听，不修改共享键位，不拦截终端输入；窗格键盘微调只在窗格 chrome 自有焦点时处理 `Shift+方向键`（终端输入聚焦时 `chromeFocused` 为 false），并拒绝 IME 组合、重复键、已消费事件和额外修饰键。 |

## 2. 本批实质改动

### 2.1 比例模型与纯逻辑（`src/ui/terminalPanes.ts`）

- `TerminalGroup.paneFractions?: number[]` 保存同一组各窗格的相对比例；仅长度与成员一致、全部有限正数、归一后非等分时保留，等分时删除字段（恢复默认等分形状）。最小比例 `TERMINAL_PANE_MIN_FRACTION = 0.1`（对应 `TERMINAL_PANE_MIN_SIZE = 100` 与 `TERMINAL_PANE_RESIZE_SCALE = 1000`）；损坏/越界输入按最小比例水填充归一或回退等分；比例持久化到既有按环境+线程键的 `cgear.ui.terminalLayouts`，读写与损坏 JSON 清洗路径复用原实现。
- 新增/更新纯函数：
  - `normalizeTerminalLayout` / `normalizedTerminalGroups` / `terminalLayoutsEqual` / `sanitizeTerminalLayout`：过滤无效/重复/陈旧窗格时同步剔除并重归一对应比例；比较布局时纳入比例。
  - `addTerminalInMode`：向已有自定义比例组拆分时，保留已有窗格的相对比例并缩放腾出 `1 / 新窗格数` 给新窗格，新窗格插入活动窗格之后；移除或迁出窗格时剔除对应比例并重归一，组变为单窗格时删除比例。
  - `removeTerminalFromLayout`、`reconcileTerminalLayout`：关闭/服务器对账丢弃窗格后保留剩余窗格相对比例；全部失效回空布局。
  - `terminalPaneFractions`、`terminalPaneSizes`、`hasCustomTerminalPaneFractions`、`terminalPaneFractionsFromSizes`、`updateTerminalGroupPaneFractions`：在比例、NSH 点尺寸与布局状态间转换；接近等分（容差 0.5%，覆盖像素布局取整）归为默认等分。
  - `adjustTerminalPaneFractions(group, terminalId, action, step=0.05)`：键盘按当前活动窗格放大/缩小 5% 比例，优先从右侧相邻窗格取/给，末位窗格从左邻取/给，邻格到达最小/最大比例时尝试另一侧，全部受限返回 `null`。
  - `terminalPaneResizeKeyAction(event, splitDirection)`：仅接受 `Shift+Arrow`（水平 `→` 放大 / `←` 缩小；垂直 `↓` 放大 / `↑` 缩小），拒绝 `isComposing`、`repeat`、`defaultPrevented`、除 Shift 外的修饰键/AltGraph，以及空键/`Process`/`Dead`/`Unidentified`。

### 2.2 终端页交互、分隔条与焦点保持（`src/ui/TerminalTab.tsx`）

- 活动组窗格区改为 `ResizablePanelGroup`（`axis={splitDirection()}`、`testID="terminal-pane-grid"`、`handleAccessibilityLabel="Resize terminal panes"`、`handleClass` 指示线、`handleThumbClass` 轻量握柄），每个可见终端包一个 `ResizablePanel`（`size` 来自已声明比例快照，`minSize={100}`）。移除了原 `border-l`/`border-t` 窗格边线，改由分隔条本身绘制 1 点边界线；活动窗格保留细内环高亮。
- 拖动/键盘/无障碍调整结束由 `ResizablePanelGroup.onResize({ sizes })` 将物理尺寸归一回 `paneFractions`，验证环境/线程上下文与尺寸长度后经 `commitLayout` 写入该环境+线程布局；不发送 shell/PTY 文本输入，终端自身 `onResize` 仍走既有权限、代次与布局校验后才调用 `resizeTerminal`。
- 声明比例快照 `declaredPaneState` 以「上下文 + 组 ID + 成员 + 方向」为键，仅在进入该组/该线程/环境或成员变化时从持久化布局初始化；拖动结束后不覆盖声明基准，因此 NSH 双击分隔条可把被拖窗格恢复为声明基准（首次进入/等分状态下即恢复等分，并同步清除自定义比例）。显式 `Reset sizes` 按钮（`testID="terminal-reset-pane-sizes"`，仅在活动组有自定义比例时渲染）将声明基准重置为等分并用比例刻度的内部切换强制 NSH 刷新被拖覆盖，同时清除持久化比例。默认等分时不渲染该按钮，因此既有 A74 键盘 Tab 顺序与焦点恢复断言保持不变。
- 键盘微调：
  - 窗格 chrome 自有焦点时 `Shift+方向键` 调整当前活动窗格比例（`terminalPaneResizeKeyAction` → `adjustTerminalPaneFractions` → 更新声明快照与持久化布局），焦点留在窗格 chrome，不向 PTY 注入输入。
  - NSH 分隔条本身在桌面非 macOS 上可聚焦，聚焦后方向键按 10 点步进并通过同一 `onResize` 路径保存；屏幕阅读器可对 `ResizablePanel` 手柄执行增/减动作。
  - 终端输入聚焦时 `chromeFocused` 为 false，且无全局键位监听；Tab、方向键、Shift+方向键与 IME 组合继续由 NSH `Terminal` 送往 shell（A74 焦点陷阱限制仍按既有 DELAY 记录，不在本批更改框架）。
- 保留 A73/A29/A74：输出游标/历史清屏/按需重启/只读观察与上下文快照面板逻辑未改；A74 的新建/拆分/关闭焦点请求、窗格 chrome 普通方向键/Home/End/Enter、侧栏导航与关闭回焦、只读观察焦点均保持。

### 2.3 测试

- `src/ui/terminalPanes.test.ts` 新增 2 项（共 12 项）：
  1. 自定义比例的归一/序列化/按环境线程持久化、等分还原、加入第三窗格保持原比例并给新窗格 1/3、关闭/对账重归一、单窗格清除比例、损坏比例钳位或回退等分；
  2. `adjustTerminalPaneFractions` 放大/缩小、末位窗格从左邻取/给、最小比例边界拒绝、无效输入/单窗格返回 `null`；`terminalPaneResizeKeyAction` 水平/垂直映射与 IME/重复/已消费/额外修饰键/Dead/Process/Unidentified/空键保护。
- `src/ui/terminalTab.test.tsx` 新增 3 项（共 16 项）：
  1. **拖动、重置与按环境线程恢复**：两窗格等分后拖动分隔条改变宽度与比例且无 PTY 输入、输出不重复、复位按钮出现；线程 B 独立自定义、切回线程 A 恢复比例且输出仍只有一份；重挂载恢复；在自定义组内拆分/关闭第三窗格保持相对比例；环境 B 独立比例并在切回环境 A/B 时分别恢复；`Reset sizes` 恢复等分、隐藏按钮且重挂载后保持等分；线程 B 仍保留其反向比例；
  2. **键盘微调与输入隔离**：分隔条具备 `adjustable` 角色与标签；终端输入聚焦时 `Shift+ArrowLeft` 与 IME 组合不改变窗格比例、输入仍到达 PTY；窗格 chrome `Shift+ArrowRight/Left` 增减当前窗格比例、不产生 PTY 输入并显示/隐藏重置按钮；进入 shell 后方向键与 IME 仅送到 PTY 且布局不变；
  3. **双击重置**：拖动后用同位置两次按压分隔条，窗格恢复声明等分基准并隐藏重置按钮。
- 既有测试回归：`terminalPanes.test.ts` 原有 10 项、`terminalTab.test.tsx` 原有 13 项（含 A72/A73 重连/清屏/重启/观察、A74 键盘/侧栏/关闭回焦、A29 快照范围/跨环境隔离）全部通过；`terminalContext.test.ts` 6 项通过。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存存储/假 registry/网络 stub 与 NSH 无头引擎；未连接线上服务、真实配置或数据库，未重启，未委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |
| `nsh test src/ui/terminalPanes.test.ts src/ui/terminalTab.test.tsx src/ui/terminalContext.test.ts` | 通过：**34 passed, 0 failed**（12 纯逻辑 + 16 无头 UI + 6 上下文纯逻辑） |

## 4. 未覆盖项、框架限制与剩余依赖

1. **上游基线无窗格分隔条可比对**：`/tmp/t3code @ 739704f1` 的 `TerminalSplitPanes` 仍是等分 grid，没有比例模型、拖动分隔条或重置入口。本批按任务要求以 NSH 原生可调整面板实现同组 2–4 窗格比例调整，保留上游分组/方向/关闭行为；分隔条视觉（1 点指示线 + hover/active/focus 样式）是 C-Gear 自绘，未做逐像素 T3 对照。
2. **键盘可达性与 A74 DELAY**：
   - 已验证键盘微调路径是窗格 chrome 的 `Shift+方向键`（无需离开 A74 的焦点顺序即可到达），以及 NSH 手柄本身的 `adjustable` 角色/标签与拖动/双击；无头测试未能通过 `press` 或 Tab 把焦点送入 NSH 内部手柄（手柄渲染在所有面板之后，终端隐藏输入仍是 Tab 陷阱的一部分），因此「手柄聚焦后方向键 10 点步进」和屏幕阅读器增/减动作只按框架文档核对，未在无头或真实桌面完成实机验证。若需键盘直接聚焦分隔条，需要后续调整 DOM/焦点顺序或等 NSH 提供可编程手柄焦点入口。
   - A74 既有 DELAY 仍成立：NSH 0.11.0 `TerminalRef` 没有 blur/焦点退出键，终端输入聚焦后 Tab 仍发送制表符，不能纯键盘退出 shell；本批没有新增全局快捷键或抢占 shell/IME 输入。
3. **双击重置与显式重置语义**：默认等分或首次进入的组双击分隔条恢复等分；若从已保存的非等分比例重挂载/切回，声明基准就是恢复后的比例，此时双击恢复该声明基准，而工具栏 `Reset sizes` 才是始终清除自定义比例回到等分的入口。`Reset sizes` 仅在存在自定义比例时渲染；出现时会在工具栏末尾增加一个可聚焦按钮，使之后的侧栏/窗格 Tab 序号相对默认布局后移一位，但未开启自定义比例时既有 A74 序号完全不变。
4. **持久化边界**：比例沿用本地 `localStorage`（`cgear.ui.terminalLayouts`），按环境+线程隔离，不跨设备/服务端同步；服务端重启或会话丢失时 `reconcileTerminalLayout` 丢弃失效窗格并重归一剩余比例，不恢复已不存在的终端会话（沿用 A73 记录）。只读观察者可拖动本地窗格比例并持久化本地布局，但受权限限制不会向服务端发送 `resizeTerminal`。
5. **验证边界**：只运行上述 NSH 类型检查、结构检查、空白检查与 34 项无头/纯逻辑测试；未运行完整 `nsh test`、Web 打包、Chromium 驱动器、Rust `cargo test` 或真实 PTY/触屏/物理 IME/真实桌面窗口测试；未实际验证像素/动画/触摸拖拽手感与 macOS（这些平台上 NSH 手柄 Tab 焦点行为与 Linux/Windows 不同）。

## 2026-12-24 主线集成

合入 `3d8c320`，复核 T3 Code `739704f1` 的 `ThreadTerminalDrawer.tsx:1601`。T3 采用等分网格，可调比例是 C-Gear 扩展。打包 Web 在 Chromium 创建两个真实 PTY 后，拖动竖向分组的分隔条 60px，终端区域高度从 372/372px 变为 432/312px，点击 Reset sizes 恢复 372/372px。随后用 Prev 和 Next 在两个终端分别输入命令，观察到不同退出码。真实浏览器未验证分隔条键盘聚焦或物理 IME。
NSH 全量 535 项、隔离 Chromium 105 项通过，证据目录 `2026-12-23T18-44-21-142Z-7ae3411a-dd37-45d2-987b-9863c13ca5bf`。
