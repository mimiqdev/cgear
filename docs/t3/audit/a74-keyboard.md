# A74 终端多窗格键盘可达性与焦点恢复（批次 2）

- **日期**：2026-12-24
- **本地基线**：`dbe40058a654d89c5be2e60df157333e002beba3`（`dbe4005`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`；已核对仓库生成的 `src/.nsh/types/nsh/base.d.ts` 与机器上可读的 `nsh-base-0.10.1` 源码（终端键位实现未见公开的焦点退出 API）
- **工作树/分支**：独立任务工作树 (`mmq/39c5b7d3`)；提交见最终交付报告
- **改动范围**：
  - `src/ui/TerminalTab.tsx`
  - `src/ui/terminalPanes.ts`
  - `src/ui/terminalPanes.test.ts`
  - `src/ui/terminalTab.fixture.tsx`
  - `src/ui/terminalTab.test.tsx`
  - `docs/t3/audit/a74-keyboard.md`（本记录）
- **未改动范围**：`src/ui/keybindings.ts`、`src/ui/Workspace.tsx` 等共享键位配置与调度、其他 UI 文件、`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、路线图、覆盖表及其他任务文档。未触碰线上服务、真实配置或数据库，未重启服务，未再委派子代理。

## 1. 上游与框架源码依据

| 依据 | 关键语义 | 本批对齐方式 |
| --- | --- | --- |
| `T/packages/shared/src/keybindings.ts:72,77-83,164-165` | 默认绑定：`terminal.toggle`=`mod+j`；`terminal.split`=`mod+d`；`terminal.splitVertical`=`mod+shift+d`；`terminal.new`=`mod+n`；`terminal.close`=`mod+w`；`terminal.previous`/`next`=`ctrl+alt+[`/`]`（非 macOS）或 `cmd+shift+[`/`]`（macOS），多带 `when: terminalFocus`。 | 按任务约束**未**在 C-Gear 共享键位配置注册这些全局快捷键，也不新增未注册的全局快捷方式；改用可聚焦工具栏按钮、侧栏/窗格本地键盘导航完成同等操作。 |
| `T/apps/web/src/components/chat/useChatTerminalActions.ts:182-209,417-460` | `splitTerminal`/`createNewTerminal` 在操作后 `focusTerminal` 到新终端；`closeTerminal` 后 `focusActiveDrawerTerminal`；`terminal.previous/next` 调 `cycleThreadTerminal`；`terminal.new/split/close` 按 `terminalFocusOwner` 分发并检查写权限。 | C-Gear `TerminalTab` 的 New/Split 将焦点请求指向新终端；Close 成功后指向相邻活动终端，关闭最后一个后回到 New 按钮；Prev/Next 按钮按 T3 顺序循环并聚焦目标终端。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:1186-1215`（`handleBeforeKey`）、`:1569-1664`（`TerminalSplitPanes`）、`:1655-1770`（`TerminalSidebarGroup`）、`:2160-2290`（工具栏/侧栏） | 终端焦点下方的查找/关闭/拆分/新建/切换快捷键由终端前置处理交还应用，不发给 shell；窗格 `onPointerDownCapture` 激活窗格；侧栏分组头与终端行可点击/键盘按钮，关闭按钮带快捷键说明；4 个同组上限禁用拆分。 | 终端隐藏输入聚焦时不注册任何拦截键，所有 `Tab`/方向键/`Esc`/`Ctrl` 组合继续进入 PTY（见第 4 节实测）；只有窗格 chrome（非终端输入）和侧栏按钮聚焦时处理本地导航键；窗格/侧栏使用原生 `Button`/可聚焦 `View` 语义与 `accessibilityLabel`。 |
| `T/apps/web/src/lib/cycleThreadTerminal.ts:7-54` | 按 `terminalIds` 顺序对分组排序（组 rank 取组内 terminal 在 `terminalIds` 中最早的位置），拼接各组 `terminalIds`，循环前后移动并聚焦目标。 | `terminalPanes.ts:terminalIdsInCycleOrder`、`cycleTerminalInLayout` 与 `TerminalTab.tsx:cycleTerminalFocus` 实现同一显示顺序和两端回绕。 |
| `T/apps/web/src/lib/terminalFocus.ts:81-160,268-295` | 焦点请求按线程保存、最新请求覆盖旧请求；视口隐藏/无权限时保留待处理；用户输入取消待处理；线程进入时恢复上次终端/输入框焦点。 | C-Gear 以 `TerminalFocusRequest`（环境 ID+线程 ID+上下文 epoch+目标类型/ID）作为待处理焦点；只在当前上下文、布局仍含目标时执行；等待窗格/终端 API 注册（`refsRevision`）；switching thread/env 清空请求与 refs。 |
| `T/apps/web/src/components/settings/KeybindingsSettings.tsx`、`src/ui/keybindings.ts`（A12 录制与输入保护） | 录制期间全局键位解除绑定；IME 组合、`keyCode 229`、`Process`/`Dead`/`Unidentified`、非 macOS `AltGraph`、重复键与编辑区输入不得被快捷键抢占。 | 未新增全局监听或 `keymap.bind`；新增纯函数 `isProtectedTerminalKeyEvent` 拒绝 `isComposing`、`repeat`、`defaultPrevented`、任意修饰键（control/alt/shift/platform/altGraph）及空/`Process`/`Dead`/`Unidentified` 键；本地处理仅在窗格 chrome 或侧栏焦点范围内，且不接管文本/终端输入。 |
| `nsh-base-0.10.1/src/term/mod.rs:493-513`、`term/keys.rs:85-111`；`nsh 0.11.0` 生成 `src/.nsh/types/nsh/base.d.ts:5729-5742` | `Terminal` 在聚焦时用 `on_key_with(..., for_focus: true)` 绑定 `Tab`→`\t`、`Shift+Tab`→`ESC[Z`、`Esc`/`Enter`/方向键/控制键/功能键并发送到 PTY；`TerminalRef` 只有 `node/write/reset/text/focus/clearInput`，`focus()` 在只读时被忽略，没有不抢占 shell 的按键焦点退出接口。 | 保留真实终端键位；只读观察窗格通过可聚焦窗格容器承载焦点；实际操作终端聚焦时的键盘出口缺口记为 NSH 能力不足（第 4 节），不改框架源码。 |

## 2. 本批实质改动

### 2.1 `src/ui/terminalPanes.ts` 纯逻辑

- 新增 `terminalIdsInCycleOrder(state)`、`cycleTerminalInLayout(state, currentId, direction)`：与 T3 `cycleThreadTerminal` 相同的分组显示顺序（按组内最早终端在 `terminalIds` 的位置排序）与跨组前后回绕；无终端或当前 ID 不在布局时返回 `null`。
- 新增 `adjacentVisibleTerminalId(state, currentId, direction)`：只在当前活动分组可见窗格间前后回绕，供窗格 chrome 方向键使用。
- 新增输入保护与键位映射纯函数：
  - `terminalSidebarNavigation(event)`：`ArrowUp`/`ArrowDown`/`Home`/`End` → `previous`/`next`/`first`/`last`；
  - `terminalPaneKeyAction(event, splitDirection)`：水平拆分响应左右方向键、垂直拆分响应上下方向键，另有 `Home`/`End` 与 `Enter`/空格进入终端；
  - `isProtectedTerminalKeyEvent`（模块内部）：忽略 IME 组合、重复键、已消费事件、修饰键组合及 `Process`/`Dead`/`Unidentified`/空键，确保不抢占 shell/IME 输入。

### 2.2 `src/ui/TerminalTab.tsx` 键盘可达性与焦点恢复

- **焦点请求与恢复**
  - 以 `TerminalFocusRequest` 保存环境/线程/epoch/目标类型与终端 ID，`effect` 在 refs 注册信号或布局变化时解析请求；过期上下文、已移除终端或当前线程切换会丢弃请求，避免异步完成污染新上下文。
  - 新建/拆分成功后请求聚焦新终端；关闭成功后聚焦相邻活动终端；关闭最后一个终端后聚焦 `New terminal` 按钮（只读/无操作权限时回退 Refresh）。
  - 终端无操作权限或进程已退出（只读）时，不调用会被 `Terminal` 忽略的 `focus()`，改为聚焦目标窗格容器，使观察者保留键盘位置。
  - 关闭确认取消时按触发来源恢复焦点到 `Close active terminal` 按钮或对应侧栏关闭按钮；确认关闭仍走上述相邻终端/New 聚焦路径。
  - 列表加载/重连对账后，若活动终端仍为运行中且可操作，像原有挂载行为一样聚焦活动终端；只读观察不主动抢焦点。
- **窗格 chrome 与跨窗格焦点**
  - 窗格根节点设为 `focusable`、`role="group"`、`accessibilityLabel="{Terminal N} pane"` 与 `accessibilityState.selected`，显示 `focus-visible` 焦点环；注册 pane ref 供只读回退。
  - 仅通过 `onFocus`/`onBlur` 标记窗格自身焦点，`onKeyDown` 只在窗格 chrome 自身聚焦时响应 `terminalPaneKeyAction`；终端隐藏输入聚焦后 `chromeFocused` 为 false，不拦截 shell 的方向键/Enter/空格/IME 键。
  - 窗格 chrome 上方向键（按拆分布局）在可见窗格间移动并保持窗格焦点；`Home`/`End` 到首/尾可见窗格；`Enter`/空格请求进入该窗格终端（只读观察或无操作权限时不发送输入）。
- **新建/拆分/关闭工具栏键盘操作**
  - 工具栏保留既有操作顺序与 testID，新增 `Prev`（`terminal-previous`）与 `Next`（`terminal-next`）按钮，带 `Previous terminal pane`/`Next terminal pane` 无障碍名；两个按钮按 T3 显示顺序跨所有分组循环并聚焦目标。同组 4 个上限仍禁用 Split 按钮。
  - Refresh 与 New terminal 改为原生 `Button`（保持原 UiButton 样式）以持有 ref，供关闭最后终端后恢复焦点；Close active 与侧栏 Close 同样使用带 ref 的原生 `Button`，保留原 testID/文案/禁用条件。
- **侧栏键盘导航与 Tab 顺序**
  - 侧栏容器放在网格之前并在外层使用 `flex-row-reverse` 保持视觉上仍在右侧（布局位置不变），使 Tab 顺序先经过所有工具栏与侧栏按钮，再到窗格容器与终端输入，避免键盘用户在到达侧栏前先落入终端输入陷阱。
  - 侧栏根视图 `onKeyDown` 响应 `terminalSidebarNavigation`：`ArrowUp`/`ArrowDown` 在分组头与终端选择按钮间循环移动，`Home`/`End` 到首尾；分组头/终端选择按钮带 `selected` 状态与焦点环，关闭按钮 wrapper 记录焦点键使方向键在关闭按钮上不误触导航。
  - 侧栏选择和分组切换继续在可操作时聚焦目标终端，在只读观察时聚焦目标窗格 chrome；保留 `terminal-select-*`/`terminal-close-*`/`terminal-group-*` 等既有 testID。
- **A73/A29 行为保持**
  - 未改输出同步游标、历史清屏、显式重启、sessionGeneration/代次校验、只读观察重配、缺失会话提示或上下文快照范围/草稿追加逻辑。
  - 仅移除 `TerminalPane` 内原“每次 active 变化自动 `api.focus()`”的效果，改为上述集中式请求，避免窗格 chrome 键盘导航被自动终端聚焦抢走；所有原创建/选择/关闭路径显式请求等价焦点。

### 2.3 测试夹具

- `src/ui/terminalTab.fixture.tsx` 新增 `fix-focus-anchor` 按钮与 `fix-focus-anchor-input` 输入框（挂载后 `autoFocus`），为无头测试提供确定的键盘 Tab 入口；不改变任何生产组件行为或网络/终端桩语义。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存假 registry/存储、固定网络 stub 与 NSH 无头引擎；未启动/重启服务，未连接真实数据库，未运行 Rust 测试或 Chromium/真实 PTY 端到端。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalPanes.test.ts src/ui/terminalTab.test.tsx` | 通过：**23 passed, 0 failed**（10 纯逻辑 + 13 无头 UI） |
| `nsh test src/ui/terminalContext.test.ts` | 通过：**6 passed, 0 failed**（A29 快照/范围/草稿回归） |
| `nsh test src/ui/keybindings.test.ts` | 通过：**6 passed, 0 failed**（A12 快捷键与录制保护回归） |
| `nsh test src/ui/workspaceLayout.test.ts` | 通过：**6 passed, 0 failed** |
| `nsh test src/ui/workspaceLayout.test.tsx` | 通过：**4 passed, 0 failed** |
| `nsh test src/ui/logic.test.ts` | 通过：**7 passed, 0 failed** |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 无空白错误 |

测试覆盖：

- `terminalPanes.test.ts`（新增 3 项，共 10 项）：
  1. 跨分组循环顺序（按组内最早 terminal 在 `terminalIds` 的 rank 排序、成员保持组内顺序）、前后回绕、空布局/未知 ID 返回 `null`；
  2. 仅活动分组可见窗格前后循环、未知当前 ID 的边界行为；
  3. 窗格方向/Home/End/Enter/空格映射，以及 IME 组合、重复键、已消费事件、所有修饰键/AltGraph、`Dead`/`Process`/`Unidentified`/空键被拒绝。
- `terminalTab.test.tsx`（新增 4 项，共 13 项）：
  1. **工具栏键盘创建/拆分/关闭**：空态 Tab 到 New 创建并验证新终端获得输入焦点；输出/生成后 Tab 到 Split right、Split down 创建并验证各窗格垂直布局和焦点；Tab 到 Close 触发确认框，Cancel 后焦点回到 Close 按钮（回车可再次打开），确认关闭后焦点落到相邻终端并可继续输入。
  2. **跨窗格循环与输入保护**：工具栏 Next/Prev 按显示顺序循环并聚焦目标；窗格 chrome 方向键只移动窗格焦点（不向 PTY 写入 CSI 序列），Enter 后才进入终端；终端聚焦时 `Ctrl+D`/`Ctrl+N`/`Ctrl+W` 与 `ArrowLeft` 全部到达 PTY (`\u0004`/`\u000e`/`\u0017`/`\u001b[D`)，未新建/拆分/关闭终端（证明未注册 T3 全局快捷键、未抢占 shell 键）。
  3. **侧栏键盘与关闭恢复**：侧栏 `ArrowDown` 在终端选择按钮间移动、Enter 聚焦目标终端；侧栏单终端关闭按钮可 Tab 到达，取消恢复焦点到该按钮并再次回车确认；确认关闭非活动终端后焦点恢复到仍活动的相邻终端并可输入。
  4. **最后终端焦点回退与只读观察**：关闭最后一个终端后焦点落到 New 按钮，直接回车创建下一终端；`fix-observe` 权限下工具栏 Next 与窗格方向键切换 `accessibilityState.selected` 而不产生任何 PTY 输入，侧栏方向键同样只切换窗格焦点不写输入。

## 4. 未覆盖项、真实 NSH 能力不足与剩余依赖

1. **NSH 终端聚焦后的键盘出口限制（真实能力证据，DELAY）**
   - 证据：仓库生成的 `nsh 0.11.0` 类型 `src/.nsh/types/nsh/base.d.ts:5729-5742` 显示 `TerminalRef` 仅含 `node/write/reset/text/focus/clearInput`，没有 `blur` 或焦点退出接口；`focus()` 在 `readOnly` 时被忽略。机器上可读的 `nsh-base-0.10.1/src/term/mod.rs:493-513` 在终端聚焦时通过 `on_key_with(..., for_focus: true)` 绑定键位，`term/keys.rs:85-111` 把 `tab` 编码为 `\t`、`shift+tab` 为 `ESC[Z`，并包含 `escape`、`enter`、方向键、控制键及功能键。
   - 复现（本批无头测试，NSH 0.11.0）：终端输入获得焦点后按 Tab 记录 `term-1:"\t"`，按 ArrowLeft 记录 `term-1:"\u001b[D"`，按 Ctrl+D/N/W 记录 `\u0004`/`\u000e`/`\u0017`，没有新建/拆分/关闭动作；因此可在终端输入聚焦时用 Tab/方向键/全局快捷键离开 shell 的路径不存在，除非抢占 shell/IME 键或新增未注册全局快捷键，而这两者均被本任务禁止。本批通过可聚焦窗格 chrome、侧栏与工具栏按钮及焦点恢复，让键盘用户在进入终端输入**之前**可遍历所有窗格、控制与关闭操作；进入 shell 后离开仍需指针点击其他区域或宿主级焦点命令。
   - 建议框架修复：为 `Terminal` 增加可选的、由应用声明的非 PTY 焦点退出键/能力（例如 `focusExitKeys` 或允许焦点作用域绑定在不发送给 PTY 的情况下处理指定键），或提供 `TerminalRef.blur()`/`onFocusExit` 与可选 Tab 焦点移交；由协调者在 A12 共享键位配置中登记 `terminal.*` 后即可映射 T3 快捷键。
   - 重测条件：升级到含该能力的 NSH 版本后，在终端聚焦状态验证 `Tab`/配置组合键可释放焦点、方向键/Enter/IME 仍全部进入 PTY，并复跑本文件与 `terminalTab.test.tsx`、`keybindings.test.ts`。
2. **未注册 T3 全局快捷键与移动端键栏**：本批未修改 `src/ui/keybindings.ts`/`Workspace.tsx`，因此 T3 的 `terminal.toggle`/`terminal.split`/`terminal.splitVertical`/`terminal.new`/`terminal.close`/`terminal.previous`/`terminal.next` 默认键位没有新增为 C-Gear 全局绑定，工具栏也不显示快捷键提示；`terminal.toggle` 继续依赖现有右栏标签键盘/指针入口。移动端终端键栏（Ctrl/Esc/Tab 等）未实现。
3. **物理密钥/IME/宿主差异**：纯函数测试覆盖 `isComposing`/修饰键/重复/Dead 等保护，无头 UI 测试覆盖 Enter/Space/方向键与 shell 控制键到达 PTY；未实测真实中文/日文 IME 组合、macOS Option/Cmd 字符、触摸长按、真实浏览器焦点环外观与屏幕阅读器朗读。`Terminal` 在物理键盘下的 `Tab` 键仍按 NSH 语义发送给 PTY。
4. **其他 A74/A73 缺口**：窗格仍为等分 flex 布局，无拖动分隔条改变比例；布局仍只按本地 `env+thread` 持久化；终端历史与服务重启后恢复、原生选区/结构化上下文（A29）、可点击链接/查找/字号缩放等沿用既有记录，不在本批范围。
5. **验证边界**：仅 NSH 无头测试、类型检查、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium 驱动器、Rust `cargo test` 或真实 PTY 集成，未启动/重连/重启线上服务，未读写本地数据库。

## 2026-12-24 主线集成

合并 581aa8c。隔离 Chromium 中拆分两个真实 PTY 后仅使用 Prev 和 Next 切换输入，分别执行命令并观察到不同退出码，后续摘录仍来自第二个窗格。NSH 520 项及 Chromium --approval 96 项通过。此项没有验证从 shell 输入态用键盘退出，限制见 coverage.md。
