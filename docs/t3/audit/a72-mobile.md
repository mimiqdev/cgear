# A72/A74 移动端触屏按键栏、修饰组合与清理

- **日期**：2026-12-24
- **本地基线**：`b4b9de3acc3d92e032f4248da569aa22c82dbb07`（`b4b9de3`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`；已核对仓库生成的 `src/.nsh/types/nsh/base.d.ts`（`TerminalRef` / `TerminalProps`）、`src/.nsh/types/nsh/index.d.ts`（`windowSize`、`platform.idiom`、`Clipboard`）与机器上可读的 `nsh-base-0.10.1/src/term/mod.rs`（`clear_input` 实现及注释）
- **工作树/分支**：独立任务工作树（`mmq/78315d9c`）；本文件与实现同提交，提交 SHA 见最终交付报告
- **改动范围**：
  - `src/ui/TerminalTab.tsx`（窄触摸布局按键栏、修饰锁存、粘贴/清理、焦点与上下文保护）
  - `src/ui/terminalMobileKeys.ts`（新增纯逻辑：宿主平台推断、按键动作表、修饰解析、粘贴编码、设备回复识别、布局与可见性判定）
  - `src/ui/terminalMobileKeys.test.ts`（新增 8 项纯逻辑测试）
  - `src/ui/terminalMobileKeys.fixture.tsx`（新增专属隔离无头 UI fixture）
  - `src/ui/terminalMobileKeys.test.tsx`（新增 3 项隔离无头 UI 测试）
  - `docs/t3/audit/a72-mobile.md`（本记录）
- **未改动范围**：`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、`src/ui/keybindings.ts`、`src/ui/Workspace.tsx`、`src/ui/terminalPanes.ts`、`src/ui/terminalFind.ts`、`src/ui/terminalContext.ts`、`src/ui/terminalTab.fixture.tsx`、`src/ui/terminalTab.test.tsx`、其他 UI 模块、共享文档（`docs/t3/coverage.md`、`docs/t3/architecture.md`、`docs/t3/audit/ROADMAP.md` 等）、验证脚本与依赖。未引入旧版本垫片或兼容分支；保留 Direct-IP 配对与现有服务/草稿业务。未触碰线上服务、真实配置或数据库，未重启、未再委派子代理。

## 1. 上游与框架源码依据

| 依据 | 关键语义 | 本批对齐方式 |
| --- | --- | --- |
| `T/apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:601-627` | T3 移动端按键栏顺序：`↑ ↓ ← → esc`、宿主平台修饰键（macOS：`cmd`→meta、`ctrl`→ctrl；其他：`ctrl`→ctrl、`alt`→meta）、`tab`、`clear`、`~ \| / -`。 | `terminalMobileKeyActions(hostPlatform)` 输出同一顺序、标签与原始字节；宿主平台按 T3 的 `inferHostPlatform` 规则从环境名称/标签推断（`mac/macbook/mac mini/imac/darwin`、`windows/win`、`linux/ubuntu/debian`，未知回退非 mac）。 |
| `T/apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:697-722,827-842` | 待定修饰一次性锁存：下一次按键或输入消耗并清除；再次点同一修饰取消、点另一修饰替换；非修饰工具栏操作先 `resetInput()`；`clear` 清空修饰并调用清理。 | `pendingMobileModifier` 单值锁存；修饰按钮切换/替换；按键、原生输入、清理与粘贴消费或清除锁存；非修饰动作先调用 `TerminalRef.clearInput()`；清理沿用既有确认与代次校验。 |
| `T/apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:844-849,1111-1122`；`T/apps/mobile-nitro/src/features/terminal/ThreadTerminalScreen.tsx:395-414,525-535` | 按键栏附带 Paste 与 Dismiss keyboard；粘贴先清输入与待定修饰；粘贴走系统剪贴板读取。 | 提供 `Paste` 按钮（`Clipboard.readText()`，先清锁存并清隐藏输入，异步结果按目标/代次 token 校验）；未照搬原生 `KeyboardStickyView`/Dismiss 收起整条栏的交互（见第 4 节）。 |
| `T/apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:638,1066-1126` | 上游仅当 `canOperateTerminal` 且软键盘可见时显示粘在键盘上方的按键栏；移动端将按键栏放在底部，水平滚动展示，修饰/清理标签大写，触摸目标至少 44pt。 | C-Gear 在窄布局或移动平台 idiom（`width < 768` 或 `idiom` 为 `phone`/`pad`/`mac`）且可操作、活动终端存在且未退出时，在终端页底部显示 `terminal-mobile-keys` 工具栏；只读观察者、已退出、空态不显示；按钮高 40pt + `hitSlop` 2 达到 44pt，修饰/清理大写，`flex-wrap` 保证 390px 下所有按键都在视口内可点。桌面宽度保持原布局不渲染。 |
| `T/packages/client-runtime/src/mobileTerminalInput.ts:1-71` 与 `mobileTerminalInput.test.ts` | `resolveModifiedTerminalInput`：Ctrl 字母/控制标点/数字 2–8 映射、方向键 `ESC[1;5A..D`（ctrl）与 `ESC[1;3A..D`（meta）、其余 meta 前缀 `ESC`、mac `meta+v` / 非 mac `ctrl+v` 走粘贴而 mac `ctrl+v` 转发原始 `0x16`；`encodeTerminalPaste` 去除危险控制字节并把 LF/CRLF 规范为 CR。 | `src/ui/terminalMobileKeys.ts` 原样移植这些纯函数与边界语义；测试覆盖上游用例并补充 `unknown` 平台与设备回复识别。 |
| `nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5728-5776`；`nsh-base-0.10.1/src/term/mod.rs:153-155,469-474,1226` | `TerminalRef` 提供 `write/reset/text/focus/clearInput`；`clearInput()` 明确为“应用自行向程序发键的按键栏”清空隐藏输入，避免输入法残留组合；`Terminal.onData` 同时包含用户输入与模拟器对程序查询的答复；`readOnly` 不聚焦且不发送输入；`Terminal` 无当前 composition 状态查询或 `blur`。 | 发键栏动作与原生输入消费修饰时调用活动终端 `clearInput()`；`isTerminalDeviceReply` 识别 CSI 答复（`R/n/c`）使其原样通过且不消耗锁存修饰；不新增全局/窗口 `keymap` 监听，不拦截终端或查找输入的硬件键/IME 键。 |

## 2. 本批实质改动

### 2.1 纯逻辑（`src/ui/terminalMobileKeys.ts`）

- 类型与常量：`TerminalHostPlatform`（`mac/linux/windows/unknown`）、`TerminalPendingModifier`（`ctrl/meta`）、`TerminalMobileKeyAction`（`send/modifier/clear`）、`TERMINAL_MOBILE_KEYBAR_BREAKPOINT = 768`。
- `inferTerminalHostPlatform(label)`：对齐上游 `inferHostPlatform` 的标签匹配顺序与回退；用于在现有 `EnvironmentDescriptor`/已保存环境显示名没有 OS 字段的情况下选择 mac 或非 mac 修饰键。
- `terminalMobileKeyActions(hostPlatform)`：固定 T3 按键顺序与标签；mac 提供 `cmd`/`ctrl`，其他平台提供 `ctrl`/`alt`，附无障碍名与原始字节。
- `resolveTerminalModifiedInput` / `encodeTerminalPaste`：移植上游 Ctrl 控制码、带修饰方向键、meta 前缀、宿主粘贴组合与换行/危险控制字节清洗。
- `isTerminalDeviceReply(data)`：识别 `ESC[` 开头、以 `R/n/c` 结尾的模拟器查询答复，避免锁存修饰被设备答复消耗或前缀污染。
- `isNarrowTouchTerminalLayout` / `shouldShowTerminalMobileKeys`：结合视口宽度（`< 768`）、平台 idiom（`phone/pad/mac`）与 `canOperate`、活动终端存在、未退出等条件决定显示；纯函数可在无头测试中直接验证。

### 2.2 终端页交互与保护（`src/ui/TerminalTab.tsx`）

- **窄触摸布局与桌面保持**：新增 `terminalHostPlatform`、`mobileKeyActions`、`mobileKeyBarVisible`、`mobileKeysDisabled` 计算值；底部 `terminal-mobile-keys` 为 `role="toolbar"`，包含 `terminal-mobile-key-{up,down,left,right,esc,ctrl|cmd,alt,tab,clear,tilde,pipe,slash,dash}` 与 `terminal-mobile-paste`；修饰按钮使用 `selected` 与主色态并显示 `terminal-mobile-modifier-status` 锁存提示。宽桌面（≥768 且桌面 idiom）不渲染，既有桌面工具栏、焦点顺序与测试保持不变。
- **按键与修饰**：`handleMobileKeyAction` 处理修饰切换、普通发送、粘贴与清理；每个非修饰动作先校验当前环境/线程/上下文 epoch/活动终端/运行状态，再按需 `clearInput()`，消耗单次修饰并调用 `resolveTerminalModifiedInput`，最终走 `sendTerminalInputNow` 统一校验 `canOperate`、布局成员、上下文与退出状态；发送后在不处于 Find/上下文面板时恢复终端焦点，避免按钮抢焦点导致软键盘/后续键入落到按钮上。
- **原生输入组合与 IME**：`handleInput` 对活动终端上锁存的修饰（非设备答复）应用同一解析，消耗后 `clearInput()`；设备答复原样发送且不消耗锁存；`clearInput()` 同时保护隐藏输入中正在组合的输入法文本。`TerminalPane` 增加卸载 `disposed` 标记，丢弃切窗格/环境重挂载后迟到的 `onData`/`onResize`。
- **清理**：按键栏 `clear` 键不直接绕过既有业务，而是清空锁存/隐藏输入后调用 `requestHistoryAction("clear")`，保留现有确认对话框、权限、活动终端/代次校验与所有查看端清屏语义；确认或取消均清理移动端意图。
- **粘贴**：`pasteTerminalClipboard` 捕获目标（环境/线程/epoch/终端/代次），先清锁存与隐藏输入并聚焦终端，读取 `Clipboard.readText()` 后再次校验 token 与目标仍有效，再以 `encodeTerminalPaste` 规范化发送；切换窗格/线程/环境、清屏换代、撤权、退出或卸载会递增 token 并丢弃迟到结果，读取失败显示现有错误横幅；粘贴按钮在读取期间显示 `Pasting…` 并禁用重复触发。
- **清理边界与切窗格/环境保护**：`resetMobileKeyIntent` 清空锁存并取消在途粘贴；effect 以 `环境 + 线程 + 活动终端 + 代次 + 可见性 + 可操作 + 退出 + 关闭确认` 为键，在任一变化时重置；显式切窗格/组、创建/拆分/关闭、打开 Find/上下文面板、清屏/重启与关闭确认路径也同步重置。只读观察者（`canOperate` 为假）与已退出终端不显示按键栏，处理器仍保留二次守卫；不注册任何全局快捷键，不修改共享键位。
- **A72 Find / A29 引用保持**：未改 Find 搜索/快照逻辑与上下文范围/草稿追加逻辑；打开 Find/上下文面板仅重置移动端锁存与在途粘贴；按键栏动作在 Find/上下文面板存在时不会额外把焦点从面板抢回终端；Find 输入与上下文行输入继续由原有 `keymap.bind`/IME 保护路径处理，窄布局下新增测试验证两者仍可用。

### 2.3 专属测试与 fixture

- `src/ui/terminalMobileKeys.test.ts`（8 项）：宿主平台推断；mac/非 mac 动作顺序、标签、字节与无障碍名；Ctrl 控制码/方向键/meta 前缀/宿主粘贴组合；粘贴编码危险控制字节与 CR 归一；设备回复与方向键区分；窄宽/idiom/操作/活动/退出可见性判定。
- `src/ui/terminalMobileKeys.fixture.tsx`：独立内存注册表、网络 stub、双环境（Linux 主机 A 与 Mac 主机 B）、双线程、内存布局存储、可控终端输出/退出/权限/剪贴板；显示日志与草稿以验证无输入/无引用副作用，不连接真实服务/配置/DB。
- `src/ui/terminalMobileKeys.test.tsx`（3 项）：
  1. 窄布局显示、960px 隐藏/恢复；全部常用键与符号原始字节；Ctrl/Alt 修饰锁存、二次取消、替换、与原生键盘输入组合（含不残留裸字符）；设备光标查询答复不消耗锁存；剪贴板粘贴 CR 编码；清理取消不写输入并清锁存，确认走既有代次校验且不产生 PTY 输入。
  2. 切窗格、切线程、切环境（含宿主平台从非 mac 切换为 mac 的 `cmd/ctrl` 按键表与切回）、撤权/恢复、已退出时按键栏与锁存清理；退出/切换不写 PTY 输入。
  3. 窄布局下保留 A72 Find（快照/计数/导航/关闭且不写 PTY）与 A29 终端上下文引用（快照源、预览、确认追加草稿且不写 PTY），随后按键栏仍可发送 Esc。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存假 registry/网络 stub、固定终端方法、内存存储与 NSH 无头引擎；未触碰线上服务、真实配置或数据库，未重启，未委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalMobileKeys.test.ts src/ui/terminalMobileKeys.test.tsx src/ui/terminalTab.test.tsx src/ui/terminalPanes.test.ts src/ui/terminalContext.test.ts` | 通过：**47 passed, 0 failed**（8 新纯逻辑 + 3 新无头 UI + 18 既有终端 UI + 12 既有窗格纯逻辑 + 6 既有上下文纯逻辑） |
| `nsh test src/ui/terminalFind.test.ts src/ui/keybindings.test.ts` | 通过：**12 passed, 0 failed**（A72 查找纯逻辑与共享键位/IME 录制回归） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

既有回归：`terminalTab.test.tsx` 原 18 项（含 A72 Find/清屏清理、A29 快照与隔离、A73 只读/重连/退出/清屏、A74 键盘/焦点/侧栏/分隔条/比例与窄 390px 布局）全部通过；`terminalPanes.test.ts` 12 项与 `terminalContext.test.ts` 6 项全部通过；原有 fixture/test 文件未被修改。

## 4. 未覆盖项、框架限制与剩余依赖

1. **软件键盘显隐与原生摆位（对照差异）**：上游 T3 移动端只在软键盘可见时显示粘在键盘上方的 `KeyboardStickyView`，并提供 Dismiss keyboard 收起按键栏、Show keyboard 浮动按钮及 Android/iOS 原生焦点处理；C-Gear 无原生移动宿主，本批按“窄触摸布局”持久显示底部按键栏（视口 `< 768` 或 `platform.idiom` 为 `phone/pad/mac`），未实现软键盘高度联动、收起整条栏、重新弹出键盘按钮或 Android EditText 焦点特殊逻辑；也未按真实 `pointer: coarse` 媒体能力隐藏桌面窄窗的按键栏。需要协调者按阶段 4 移动宿主方案补充原生键盘可见性与 `InputAccessoryView`/粘性定位。
2. **粘贴串行、分块与括号模式限制**：T3 使用 `createTerminalPasteSession` 对写入分块、排队并在 Ctrl+C/Ctrl+D 时取消/跳过队列；本批粘贴在一次 `sendTerminalInput` 中发送整个编码文本，未分块/排队（读取期间禁用按键栏，切换/撤权/换代会取消迟到结果），也未向已启用 DECSET 2004 的程序包裹 `ESC[200~`/`ESC[201~`（与上游 `mobileTerminalInput.ts:68` 注释一致，NSH 未暴露括号粘贴模式状态）；未覆盖图片/文件粘贴、超长剪贴板节流、真实 iOS/Android 剪贴板权限提示或只读/退出竞态下的服务端回执。后续可在不新增共享契约的前提下为按键栏粘贴加入安全分块队列。
3. **IME 与焦点边界**：NSH `Terminal` 不暴露当前 composition 状态或 `resetInput` 之外的输入法接口；本批依赖 `TerminalRef.clearInput()` 在发键/消费修饰前清空隐藏输入，并对模拟器答复做保守识别；未实测真实中文/日文/韩文输入法组合期间点按按键栏、硬件键盘 Option/Cmd 字符或移动软键盘候选栏交互。为避免抢占 IME/查找输入，Find 或上下文面板打开时按键栏动作不恢复终端焦点，若用户此时点按按键栏，之后需重新点终端才能继续原生键入（发送与粘贴本身仍定向活动终端）。
4. **宿主平台推断限制**：当前共享 `EnvironmentDescriptor`/环境存储不含逐环境 OS 字段，`inferTerminalHostPlatform` 只能按 T3 的标签启发式从环境名称推断 mac/windows/linux，未知或自定义命名回退为非 mac（`ctrl`/`alt`）；未改共享契约/schema，因此未接入权威平台字段。若后续契约加入 host OS，应移除该启发式并补直接映射测试。
5. **清理与重启范围**：`clear` 键复用现有 `requestHistoryAction("clear")`（确认框、代次、跨查看端清空），不提供上游移动端可能的一键无确认清屏；`restart` 仍由工具栏在已退出状态提供；未测试真实服务器清屏往返、重启或跨设备同步。未实现 T3 `terminal.*` 全局快捷键或任何新键位绑定，终端输入聚焦后的键盘焦点退出仍沿用 A74 DELAY 记录。
6. **验证边界**：仅运行上述 NSH 类型检查、定向无头/纯逻辑测试、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium 驱动、Rust `cargo test` 或真实 PTY/物理触屏/真实移动端/屏幕阅读器验收；未验证像素外观、长按振动、横向滚动/换行视觉细节或多点触控下的焦点环。未改动共享文档；需要协调者将本记录摘要合并到 `docs/t3/coverage.md`、`docs/t3/architecture.md`、`docs/t3/audit/delivery-matrix.md` 并执行集成验收。

## 主线联合验证

2026-12-24 隔离 NSH 0.11.0 类型检查、全量 585 项测试和 Web 打包通过。Chromium drive.mjs --approval 120 项通过。真实 PTY 会话中缩窄到 390px，在右栏点 Ctrl 和两次左方向键，核对同一终端依次收到修饰及普通方向序列。恢复桌面宽度后继续验证窗格拆分与输出。仅核对浏览器发出的输入帧，未使用物理触屏或系统软键盘。
