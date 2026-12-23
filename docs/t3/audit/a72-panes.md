# A72/A74 NSH 终端原生画面、键盘、粘贴、尺寸与多窗格拆分（批次 1）

- **日期**：2026-12-24
- **本地基线**：`5c697b766c64b499611d105512ee6c9da7082612`（`5c697b7`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.10.1 (b799cb0)`；核实来源为已安装的 `nsh-base-0.10.1` / `nsh-core-0.10.1` Rust 源码与 `nsh/base` 生成类型
- **工作分支/目录**：独立任务工作树（提交见最终交付 SHA）
- **改动范围**：
  - `src/ui/TerminalTab.tsx`（重写终端页集成与多窗格交互）
  - `src/ui/terminalPanes.ts`（新增纯逻辑：窗格分组/拆分/激活/关闭/对账、按线程持久化、输出增量游标、标签）
  - `src/ui/terminalTheme.ts`（新增亮/暗 ANSI 与默认前景/背景映射）
  - `src/ui/terminalPanes.test.ts`（新增 7 项纯逻辑测试）
  - `src/ui/terminalTab.fixture.tsx`、`src/ui/terminalTab.test.tsx`（新增隔离无头 UI fixture 与 3 项交互测试）
  - `docs/t3/audit/a72-panes.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、`schema.sql`、其他 UI 文件、`src/ui/icons.tsx`、依赖清单、路线图与共享审计文档。未触碰或重启线上服务，未操作真实配置或数据库，未再委派子代理，未运行完整套件或浏览器/真实 PTY 集成。

## 1. 上游与框架源码依据

| 依据 | 关键语义 | 本批对齐方式 |
| --- | --- | --- |
| `T/packages/contracts/src/terminal.ts`（`TerminalAttachInput`、`TerminalWriteInput`、`TerminalResizeInput`、`TerminalSessionSnapshot`、`retainTerminalSnapshotHistory`、`terminalSequenceStateAfter`）；`T/apps/server/src/terminal/Manager.ts`（`open`、`streamSession`、`write`、`resize`、`attachStream`、`observeStream`、`clear`） | 上游提供 attach/observe/clear、按代次与序号续传、历史预算与解析器状态恢复。 | 本批不改契约与运行时；继续使用现有 `ClientRegistry` 的 `listTerminals`、`createTerminal`、`deleteTerminal`、`attachTerminal`、`detachTerminal`、`sendTerminalInput`、`resizeTerminal` 及 `EnvironmentStore.terminalBuffers` / `clearTerminalBuffer`，为协调者后续接入 A73 保留接口。 |
| `T/apps/web/src/types.ts:36`（`MAX_TERMINALS_PER_GROUP = 4`、`ThreadTerminalGroup`） | 每个拆分组合最多 4 个终端，组记录终端顺序与可选 `splitDirection: "vertical"`。 | `terminalPanes.ts` 使用同名常量与结构；拆分、上限禁用、组切换、活动 pane 选择规则与上游 `terminalUiStateStore.ts` 对齐。 |
| `T/apps/web/src/terminalUiStateStore.ts`（`upsertTerminalIntoGroups`、`normalizeTerminalGroups`、`splitThreadTerminal`、`newThreadTerminal`、`setThreadActiveTerminal`、`closeThreadTerminal`、`reconcileThreadTerminalSessionIds`、持久化） | 新终端进入新组；拆分加入当前活动组并更新方向；关闭活动 pane 选择同组相邻或剩余终端；按线程键持久化；与服务器会话列表对账。 | `terminalPanes.ts` 实现 `addTerminalAsNewGroup`、`addTerminalToActiveGroup`、`canSplitActiveGroup`、`activateTerminalInLayout`、`activateGroupInLayout`、`removeTerminalFromLayout`、`reconcileTerminalLayout`、`readTerminalLayout`/`writeTerminalLayout`。本地持久化键为 `cgear.ui.terminalLayouts`，按 `JSON.stringify([environmentId, threadId])` 隔离。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx`（`TERMINAL_PALETTES:272`、`terminalThemeFromApp:355`、`TerminalSplitPanes:1569`、`hasReachedSplitLimit:1941`、`confirmCloseTerminal:1993`） | 水平拆分并排（等分列）、垂直拆分堆叠（等分行）、超过 4 个禁用拆分并给出标签；超过一个终端显示右侧终端栏与分组头；运行中关闭确认；亮/暗 ANSI 调色板。 | `TerminalTab.tsx` 使用 flex 等分窗格（`flex-row` / `flex-col`）、`border-l` / `border-t` 分隔、活动 pane 边框与焦点；终端侧栏 `w-36`，分组头显示 `Single` / `Side by side` / `Stacked` 与数量；关闭运行中终端调用 `AlertDialog.show` 确认，取消保留、确认删除；`terminalTheme.ts` 对齐上游亮/暗 16 色 ANSI 列表，并用当前 NSH 主题 `foreground`/`background` 作为默认前景/背景。 |
| `T/apps/web/src/terminal/ghostty/host.ts` 与 `ThreadTerminalDrawer.tsx:GhosttyTerminalSurface` | 上游 Web 端用 libghostty WASM 表面承载画面与输入。 | C-Gear 的 NSH 应用不使用 Ghostty；改用真实 `nsh/base` `Terminal` 组件（见下节）。 |
| `nsh-base-0.10.1/src/term/mod.rs`、`emulator.rs`、`vt.rs`、`keys.rs`、`palette.rs` 与 `tests/base/term*.rs`；`nsh 0.10.1` 生成的 `nsh/base.d.ts`（`TerminalRef`、`TerminalProps`、`TerminalPalette`） | `Terminal` 组件自带 `VtEmulator`（`vte`）处理 16/256/24-bit 颜色、光标、宽字符、滚动区、备用屏幕、括号粘贴模式（DEC 2004）、应用光标键模式（DECCKM）、标题/响铃/设备查询；通过隐藏输入与键绑定发送原始按键、IME 组合与括号粘贴；`TerminalRef` 提供 `write`、`reset`、`text`、`focus`、`clearInput`；事件为 `onData`、`onResize`、`onTitleChange`、`onBell`；`readOnly` 显示输出但不聚焦、不发送输入；行区域 `selectable` 支持原生选择复制。 | 直接使用 `Terminal`，不在 UI 层再实现或 `stripAnsi`；输出经 `ref.write` 写入模拟器；`onData` 原样转发到 `registry.sendTerminalInput`（含设备查询回复）；`onResize` 转发到 `registry.resizeTerminal`；主题切换通过 `palette` 响应 `colorScheme()` 与 `token("foreground"/"background")`；退出或非运行会话切换为 `readOnly`。 |

## 2. 本批实质改动

### 2.1 原生终端画面、键盘、粘贴与尺寸

- 删除 `stripAnsi(buffer.output)` 纯文本显示与单行命令输入框，改用 `nsh/base` `Terminal`：
  - PTY 原始输出（含 ANSI 控制序列）直接写入模拟器，保留颜色、光标、备用屏幕、宽字符、滚动区与滚动历史。
  - 键盘、方向键、Tab、Esc、Ctrl+C、Enter、Backspace、功能键、Alt/Meta 及 IME 走 `Terminal` 原生输入路径，经 `onData` 发送到当前终端；程序查询（如光标位置报告）也会作为 `Data` 回发。
  - 原生粘贴（`app.paste`/系统粘贴）走 `Terminal` 的粘贴路径，自动把换行转为 `CR`，并在程序开启 DEC 2004 时包裹 `ESC[200~`…`ESC[201~`。
  - 容器或窗格尺寸变化由 `Terminal` 布局后触发 `onResize`（首次布局与稳定后的尺寸），去重后调用 `registry.resizeTerminal`，并更新终端列表中的 `cols×rows`；创建新终端时使用活动终端当前尺寸或 `80×24`，随后由原生 `onResize` 校正到实际窗格大小。移除了旧的易被覆盖的手动 Size 输入。
  - `onResize` 回调增加当前上下文与布局包含校验，避免旧终端卸载时的迟到事件误发到新线程/环境。
- 退出状态：监听现有 `EnvironmentStore` 的 `applyTerminalExit` 结果（`buffer.exited`/`exitCode`），在窗格底部显示 `Process exited (code N).` 并将 `Terminal` 置为 `readOnly`（隐藏输入、不可再写）；侧栏状态点与关闭确认据此判断运行/已退出。
- 主题映射：`terminalTheme.ts` 保存上游 `TERMINAL_PALETTES` 同值的亮/暗 16 色 ANSI；`TerminalTab` 响应 `registry.theme()` 同步 NSH `setColorScheme`，`Terminal` 的 `palette` 使用当前 `colorScheme()` 与 `token("foreground")`、`token("background")`，主题切换后实时更新。

### 2.2 多窗格拆分与持久化（A74）

- 新增 `terminalPanes.ts` 纯逻辑：
  - 组与终端规范化：去重、未知终端过滤、组 ID 唯一化、保持垂直方向标记；
  - `addTerminalAsNewGroup`：新终端建新组；`addTerminalToActiveGroup`：拆分新终端插入活动 pane 之后并设置整组方向（horizontal 删除方向标记，vertical 写入）；活动组达到 4 个时拒绝新增；
  - `canSplitActiveGroup`、`activateTerminalInLayout`、`activateGroupInLayout`、`removeTerminalFromLayout`（关闭活动 pane 优先选同组后一个、前一个、剩余列表对应位置）、`visibleTerminalIds`；
  - `reconcileTerminalLayout`：保留服务器仍报告的终端原有分组/顺序/方向/活动项，丢弃已不存在的陈旧终端，服务器新出现的终端追加为新组；
  - `readTerminalLayout` / `writeTerminalLayout`：按 `env+thread` 持久化，删除空布局时清理对应键，解析损坏 JSON/结构时回退空布局。
- `TerminalTab.tsx`：
  - 顶部工具栏保留 `Refresh`、`New terminal`，新增 `Split right`/`Split down` 与 `Close`；超过同组上限或正在创建/关闭确认时禁用拆分/关闭，`accessibilityLabel` 标明 `max 4 per group`；显示活动终端尺寸。
  - 终端侧栏在终端总数大于 1 时出现（宽 `w-36`，与上游一致）；存在多组或拆分时显示分组头（`Single` / `Side by side` / `Stacked` 与数量），点击分组头切到该组，点击终端行切换活动 pane，行内可单独关闭；保留原 `terminal-select-*`、`terminal-close-*`、`terminal-new`、`terminal-refresh` 测试 ID。
  - 窗格区按活动组渲染等分窗格（`flex-row` 或 `flex-col`），`min-w-0`/`min-h-0` 约束防止窄宽度溢出；每个窗格内层 `p-1` 与 `Terminal` 填满，活动 pane 边框高亮；点击原生终端表面或获得焦点会切换活动 pane，活动 pane 切换/创建/关闭后调用 `TerminalRef.focus()` 恢复键盘焦点。
  - 关闭运行中终端先弹出 `nsh/base` `AlertDialog`（`Close Terminal N?` / 说明会停止进程并清除历史 / `Cancel` 与 `Close terminal`）；已退出终端直接关闭；写操作均带上下文 epoch 校验，避免异步完成污染新线程/环境。
  - 切换线程/环境时重置列表、布局、错误、创建与关闭状态，取消在途列表请求（`AbortController`），分离所有旧终端；活动布局中全部终端（含非当前组）保持 attach，避免切换组时反复 detach/attach；卸载时 abort 列表并分离全部已附加终端。
  - 列表刷新与重挂载时先读取持久化布局，再与 `registry.listTerminals` 结果对账；UI 重启或切换线程返回时可恢复同线程的窗格分组、方向与活动项（前提是服务器仍返回相同终端 ID）。

### 2.3 输出同步与 A73 边界

- `planTerminalOutputSync` 以现有 `EnvironmentStore.terminalBuffers()` 的 `chunks`/`output` 为源，记录每窗格已写入的 `chunkCount`/`outputLength`：
  - 新 chunk 只追加一次，不重写旧输出；同一 buffer 重复观察产生空增量；
  - 终端更换、buffer 变 null、buffer 缩短时返回 `reset` 并重放当前全部 chunks（调用 `TerminalRef.reset()` 后写入）；
  - 仅 `output` 增长而 chunks 未增时按 output 长度差补写尾部。
- 明确未改运行时与契约：现有运行时重连时仍会由服务端把环形缓冲快照作为普通 `terminalOutput` 追加，`planTerminalOutputSync` 只能避免客户端本地重复重写已有 chunks，无法识别服务端重发的重复快照内容。A73 需要由协调者接入代次/序号、解析器状态、只读 `observe`、`clear`、重启与按预算裁剪，并替换/扩展该同步游标。

## 3. 专属测试与验证结果

以下命令均在独立工作树执行；测试只使用内存假 registry/存储与无头引擎，不连接线上服务、真实配置或 DB，不重启、不委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalPanes.test.ts` | 通过：**7 passed, 0 failed** |
| `nsh test src/ui/terminalTab.test.tsx` | 通过：**3 passed, 0 failed** |
| `nsh test src/ui/workspaceLayout.test.tsx` | 通过：**3 passed, 0 failed**（RightPanel/Workspace 回归） |
| `nsh test src/ui/logic.test.ts` | 通过：**7 passed, 0 failed** |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |

测试覆盖：

- `terminalPanes.test.ts`（7 项）：
  1. 分组、水平/垂直拆分、4 个上限拒绝与新建独立组、方向/标签；
  2. 活动 pane/组切换、关闭活动/非活动 pane 的后续选择与清空；
  3. 持久化布局与服务器 ID 对账（保留/丢弃/追加/空列表）；
  4. 按环境+线程存储隔离、损坏 JSON 与畸形结构清洗、空布局清理；
  5. 输出增量同步：首次、追加、重复观察、清空重置、清空后重放、缩短重置、更换终端、仅 output 增长；
  6. 终端数字后缀/回退标签；
  7. 亮/暗 ANSI 调色板与 token 覆盖/回退。
- `terminalTab.test.tsx`（3 项，隔离 fixture 使用真实 `ClientRegistry`/`EnvironmentStore` 与内存覆盖的终端方法）：
  1. 原生画面与输入：ANSI 颜色渲染且不显示原始转义、亮/暗主题切换更新 ANSI 绿色、增量输出不重复、备用屏幕进入/退出恢复主屏、键入字符、Enter/Up/Ctrl+C/Tab/Esc 原始按键、括号粘贴模式换行转换与标记、视口变化触发 PTY resize、进程退出显示并转为只读且关闭无需确认、关闭最后一个终端回到空态；
  2. 多窗格：创建至 4 个 pane、水平拆分后垂直拆分的堆叠布局、上限禁用及 `max 4` 无障碍标签、各窗格独立输出、点击原生终端表面与侧栏切换活动 pane 并转移键盘焦点、关闭运行中 pane 的取消/确认对话框且只删除该 pane、关闭活动后焦点落到相邻 pane、线程 B 独立布局、切回线程 A 与重挂载恢复持久化分组、切线程返回后输出不重复；
  3. 窄面板：4 个并排 pane 在 `390px` 视口下全部位于网格边界内且无溢出、侧栏不越界；第 5 个终端成为独立组，切回原组后仍受 4 个上限限制。

## 4. 未覆盖项、框架限制与剩余依赖

1. **A73 终由协调者接线（本批未改）**：现有契约/运行时缺只读 `observe`、`clear`、会话代次/逐帧序号、解析器状态快照、预算裁剪、`Lagged` 完整补发、按需重启与自动重启；服务端当前仍把环形缓冲快照作为普通输出重发，客户端无法消除该重复载荷。`TerminalTab` 的 `planTerminalOutputSync` 已按现有 `chunks`/`output` 做增量写入与清空/缩短重置，后续应由 A73 替换为代次/序号与解析器状态驱动，不需要本批更改共享契约。
2. **NSH `TerminalRef`/`VtEmulator` 限制**：组件只暴露 `write`/`reset`/`text`/`focus`/`clearInput`，未暴露选区文本、模式查询、程序化粘贴、链接命中或查找 API。因此可点击路径/URL 打开预览、选区加入聊天上下文（依赖 A29/A71 上下游契约）、上下文菜单中的 Copy/Paste/Select All、查找栏、字体族/字号设置与缩放、shell/cwd 创建选项均未在本批实现；原生选择复制与原生粘贴（含括号粘贴）可用，但粘贴中的图片/文件未映射为终端输入。
3. **关闭确认与设置**：当前对运行中终端始终使用 `AlertDialog` 确认，已退出终端立即关闭；未实现上游 `confirmTerminalClose` 设置项开关（C-Gear 设置模型与共享契约不在本批范围）。未实现终端 `terminal.*` 快捷键（split/new/close/cycle）与移动端键栏；共享键位目录未改动。
4. **A74 剩余差异**：窗格为等分 `flex-1`（与上游 `minmax(0,1fr)` 一致），无拖动分隔条改变比例；布局仅存于本地存储（按 `env+thread`），不跨设备同步；若服务器重启后终端 ID 不再存在，对账会丢弃陈旧 pane 并回到空态/剩余服务器终端，直到 A73 提供可恢复会话；工具栏位于顶部而非上游浮动叠层，视觉细节非逐像素一致。
5. **验证边界**：仅运行上述 NSH 无头测试、类型检查与结构检查；未运行真实 PTY/Chromium/Linux 宿主端到端、真实 `vim/top/htop`、移动端或全量 `nsh test`/Web 打包；未启动/重启线上服务或连接真实数据库，线上端到端验收留待协调者集成后进行。

## 主线集成 · 2026-12-24

在 `439907f` 基础上对齐 A73。按 `ThreadTerminalDrawer.tsx:writeTerminalOutputUpdate` 的 reset/append 区分语义，以替换快照身份和累计显示字符数驱动 TerminalRef，传输游标继续按 UTF-8 字节计数。等长替换重置画面，正常本地裁剪或合并块仅追加新输出。原独立测试中的按块数推算方法已删除。测试夹具使用真实 terminalOutput 帧结构。

`nsh check && nsh test` 472 项通过。隔离 Chromium `drive.mjs --approval` 新增 terminal-panes，通过 UI 新建并垂直拆分两个真实 PTY，分别输入 exit 3 与 exit 4，核验对应窗格的退出码。未实测物理 IME 与跨机器重连。服务端 A73 合入后的全量 Rust 工作区 357 项通过，忽略真实 Codex 探针 1 项。
