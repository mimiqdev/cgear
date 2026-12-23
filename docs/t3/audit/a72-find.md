# A72 终端查找：活动窗格快照命中、计数与上下文行

- **日期**：2026-12-24
- **本地基线**：`24ba90b6771d3385956606d943a01cc6bd1893d6`（`24ba90b`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **工作树/分支**：独立任务工作树（`mmq/dcd0ca3d`）；提交见最终交付报告，本文件随该提交
- **改动范围**：
  - `src/ui/terminalFind.ts`（新增纯逻辑：命中扫描、上/下一个循环、计数格式、刷新后命中位置对账、上下文窗口与长行截断）
  - `src/ui/TerminalTab.tsx`（活动窗格查找栏、显式快照与刷新、命中上下文行、只读观察者可用、上下文/代次/清屏隔离、键盘与焦点恢复）
  - `src/ui/terminalFind.test.ts`（新增 6 项纯逻辑测试）
  - `src/ui/terminalTab.fixture.tsx`（新增查找输出与追加输出夹具按钮）
  - `src/ui/terminalTab.test.tsx`（新增 2 项隔离无头 UI 测试；因工具栏新增 Find 按钮，仅更新既有 A74 侧栏/窗格 Tab 序号断言）
  - `docs/t3/audit/a72-find.md`（本记录）
- **未改动范围**：`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、共享键位配置（`src/ui/keybindings.ts` 等）、`src/ui/terminalPanes.ts`、`src/ui/terminalContext.ts`、`src/ui/terminalTheme.ts`、其他 UI 模块、共享文档（`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 等）、验证脚本与依赖。未触碰线上服务、真实配置或数据库，未重启，未再委派子代理。

## 1. 上游与 NSH 能力核对

| 依据 | 关键语义 | 本批处理 |
| --- | --- | --- |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:576-585,1192-1195,1403-1436,1444-1462` | 查找栏状态含 `open/focusId/query/matches/active`；查询变化时 `findMatches(query)`，默认激活**最新命中**（`matches.length - 1`，靠近提示符）；上/下一个按 `row/index` 重查并回绕；关闭清空查询/匹配并清终端选区，焦点回终端；终端区域捕获 `isTerminalFindShortcut`（所在环境为 Cmd+F 或 Ctrl+Shift+F）。 | 未注册任何全局/共享快捷键；在工作栏增加 `Find` 按钮（`terminal-find-open`）打开查找栏。查询变化默认激活最后一个命中；上/下一个按钮与 Enter/Shift+Enter 回绕；关闭清空状态并在仍为当前终端时把焦点还给活动终端（只读观察回退到窗格）。 |
| `T/apps/web/src/components/FindBar.tsx:25-115` | `FindBar` 根为 `role="search"`、`aria-label="Find in terminal"`；输入 `maxLength=200`；计数 `active/total`（空查询为空、无结果 `0/0` 且用 destructive 色）；`aria-live="polite"`；上/下一个在 0 命中时禁用；输入 Enter 下一步、Shift+Enter 上一步，Escape 从输入或按钮关闭；打开/快捷键重聚焦并全选查询。 | NSH 查找栏对齐标签与文案：`Find in terminal`、`Previous match`、`Next match`、`Close find`、`maxLength=200`、计数 `liveRegion="polite"`、无结果 `0/0` 红色及空状态。已有查询时再次点 Find 重聚焦并 `setSelection(0, query.length)`。 |
| `T/packages/terminal-ghostty/src/surface.ts:618-621,1278-1335` | `TerminalFindMatch` 为 `{row,index}`；`findMatches` 选择整个回滚与屏幕文本，逐行按 `threadSearch` 规则计数；不跨软换行；`revealMatch` 将命中行滚入视口并以终端选区高亮；`clearFindCache`/`clearSelection` 退出。 | NSH 无对应原生查找/滚动/选区/高亮 API，因此按任务回退为**明确标示的冻结内存快照**：`TerminalRef.text()` 取活动窗格逐行文本，拆为可寻址行；仅渲染当前命中及其上下文窗口，不重绘整份快照，不移动终端视口，也不伪造原生高亮。 |
| `T/packages/shared/src/threadSearch.ts:1-155`、`T/apps/web/src/components/chat/threadFind.ts:66-74` | 命中忽略大小写、折叠弯引号/部分 Unicode、按空白运行折叠；`formatThreadFindCount` 输出 `active+1/total`，无命中 `0/0`。 | `terminalFind.ts` 移植同一套纯文本命中扫描与计数语义；命中模型带 `row/index/offset/length` 供上下文定位。 |
| `nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5729-5742`；只读核对 `nsh-base-0.10.1/src/term/mod.rs:129-155` | `TerminalRef` 只有 `node`、`write`、`reset`、`text(): Promise<string>`、`focus`、`clearInput`。`text()` 逐行 `trim_end` 返回屏幕与回滚文本。没有 `findMatches`/`revealMatch`/滚动到行/选区高亮 API；`Terminal` 无程序化查找接口。 | 快照捕获调用活动窗格 `TerminalRef.text()`，经既有 `terminalContextSnapshotLines` 去尾空行后存入内存信号；栏内明确显示 `Captured snapshot · N lines · not live history` 与 `Refresh snapshot` 按钮。`Refresh snapshot` 重新读取当前可访问输出并按 `row/index` 保留原命中（消失时取其后最近命中，否则最后一个）。 |

## 2. 本批实质改动

### 2.1 纯逻辑（`src/ui/terminalFind.ts`）

- 命中扫描 `findTerminalMatches` / `searchTerminalFind`：逐行、非重叠、忽略大小写、弯引号/Unicode 折叠与空白归一；空查询返回空结果；结果默认激活最后一个命中（最新）。
- 导航与计数：`stepTerminalFindIndex` / `stepTerminalFindResult` 双向回绕；`formatTerminalFindCount` 与上游一致输出 `active/total`、无命中 `0/0`。
- 刷新对账 `reconcileTerminalFindResult`：按原命中的 `row/index` 保持位置；若被移除则选其后最近命中，否则回到最后命中；空查询/无命中归零。
- 上下文窗口 `buildTerminalFindContext`：仅在当前命中 `row` 的半径 2（最多 5 行）内返回带一基行号的上下文；活动行拆成 `before/matched/after` 供内联高亮；长行按 `maxChars=240` 居中窗口并带省略号，窗口边界避开 UTF-16 代理对；非活动上下文行同样限长。参数校验空匹配/越界返回空数组。

### 2.2 终端页交互与隔离（`src/ui/TerminalTab.tsx`）

- **入口与焦点**：工具栏末尾新增 `Find`（`terminal-find-open`，`Find in terminal`），空态/无读权限禁用；只读观察者有 `terminal:read` 即可用。打开后输入自动聚焦；再次点 Find 重聚焦并全选已有查询。未新增任何全局或共享键位，也不绑定 T3 的 Cmd+F/Ctrl+Shift+F。
- **查找栏**：`terminal-find-bar` 为 `role="search"`，内含输入、命中计数 `terminal-find-count`、上/下一个（`terminal-find-previous`/`terminal-find-next`，0 命中禁用）、关闭（`terminal-find-close`）、快照说明 `terminal-find-snapshot` 与刷新（`terminal-find-refresh`）。快照文本明确标注 `Captured snapshot · N lines · not live history`，捕获中显示 `Capturing snapshot…`；刷新按钮带 `Refresh terminal output snapshot` 无障碍名。
- **命中定位与避免全量渲染**：只渲染当前命中前后最多 5 行上下文（`terminal-find-context`、`terminal-find-context-line-{行号}`），活动行高亮并用嵌套 `Text` 标出命中片段；不把整份快照行树渲染进终端页，也不重置/重放终端输出。
- **键盘语义**：Input 的 Enter 提交走 `onSubmit` 下一步；NSH 原生输入会吞掉编辑键，故仅在查找输入/查找栏聚焦期间以 `keymap.bind` 临时处理 `shift+enter`（上一步）与 `escape`（关闭），焦点离开或查找栏关闭即解绑清理；不注册常驻/全局快捷键。焦点在查找栏按钮上时 Escape 同样关闭；关闭恢复焦点到活动终端（只读回退窗格）。
- **冻结快照与刷新**：打开查找时异步调用当前活动窗格 `TerminalRef.text()`，捕获环境、线程、上下文 epoch、终端 ID/标签与 `sessionGeneration`；期间若上下文变化或 token 过期则丢弃结果。查找只读内存快照，不向 PTY 调用 `sendTerminalInput`/`write`，也不因选择命中的按键向前台 shell 发键。新输出不自动进入快照，直到用户按 `Refresh snapshot`。
- **隔离与清理**：校验 effect 在切换活动窗格、切换线程/环境、终端移除/读权限撤销、会话代次变化（含 A73 共享清屏/重启/替换）时立即关闭并清空查询、快照、命中与错误；上下文切换 effect 与组件卸载亦取消在途读取和提交定时器。关闭用户主动查找不误伤 A29 上下文档板；保留 A29 快照范围/草稿、A73 输出同步/代次、A74 窗格/焦点/比例全部逻辑。

### 2.3 测试夹具

- `src/ui/terminalTab.fixture.tsx` 新增 `fix-find-output-1`（6 行含 3 处大小写混合 `needle`）、`fix-find-more`（追加第 7 行命中）与 `fix-find-output-2`（另一窗格标记），用于验证冻结快照、刷新与窗格隔离；未改变原终端/网络/存储桩语义。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存网络 stub、假 registry/终端方法、内存存储与 NSH 无头引擎；未连接线上服务、真实配置或数据库，未重启，未委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalFind.test.ts src/ui/terminalTab.test.tsx src/ui/terminalPanes.test.ts src/ui/terminalContext.test.ts` | 通过：**42 passed, 0 failed**（6 + 18 + 12 + 6） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

覆盖行为：

- `terminalFind.test.ts`（6 项）：逐行与同段多次命中、忽略大小写、弯引号/空白折叠、Unicode 组合与 `İ`；空查询/无结果；默认最新命中、计数 `3/3`/`0/0`、前后回绕；刷新保留当前命中/消失回退/新增尾部命中；上下文半径行号与邻居、越界与空匹配；长行截断省略号、匹配片段保留与代理对安全。
- `terminalTab.test.tsx` 新增 2 项：
  1. **冻结快照查找、导航与无 PTY 输入**：先确认 Ctrl+Shift+F 不会打开查找栏（未注册全局键位）；打开查找后显示 `Captured snapshot · 6 lines · not live history`；输入 `needle` 默认最后命中 `3/3`，只渲染活动行及半径邻居（第 2 行不显示）；Previous/Next 与回绕计数、上下文行内容正确；再次点 Find 后 Enter 下一步、Shift+Enter 上一步；追加第 7 行后查找结果仍为旧快照 `3/3`/6 行，点 `Refresh snapshot` 后变 7 行且保持 `3/4`，Next 到新行 `4/4`；无结果 `0/0`、禁用导航、隐藏上下文；从输入及 Tab 聚焦按钮后 Escape 均可关闭并恢复终端焦点；整个查找/刷新/键盘过程 `fix-inputs` 不增加任何 PTY 输入，关闭后终端可继续接收按键。
  2. **切窗格/线程/环境/代次/清屏/撤权清理与只读观察**：查找打开时拆分窗格使活动终端变化即关闭；切线程 B 关闭并清查询，切回线程 A 重新打开为空查询/新快照；切环境 B 关闭；`fix-clear` 换代后关闭，重新打开快照为 0 行且无命中；只读观察下可打开、输入、计数与 Previous 导航且无 PTY 输入；撤销 `terminal:read` 后查找栏关闭。
- 既有回归：`terminalTab.test.tsx` 原 16 项（A29 快照范围/跨环境草稿、A73 重连/清屏/观察、A74 工具栏键盘、窗格键盘、侧栏焦点/关闭、末终端回焦、窄窗格、拖拽比例/重置/双击、键盘微调）全部通过；仅因工具栏新增 Find 按钮更新侧栏/窗格 Tab 序号断言（11→12、12→13、15→16、6→7）。`terminalPanes.test.ts` 12 项与 `terminalContext.test.ts` 6 项全部通过。

## 4. 未覆盖项、NSH 能力不足与剩余依赖

1. **DELAY · A72 终端原生查找滚动与高亮（NSH 0.11.0）**
   - 受影响行为：上游 T3 终端查找可对实时回滚/屏幕文本搜索，逐次 `revealMatch` 滚动命中行到视口并选区高亮；C-Gear 当前只能显示冻结快照和上下文行片段，不移动真实终端视口，也不高亮终端原生字符。
   - 上游参考：`ThreadTerminalDrawer.tsx:1403-1436`、`FindBar.tsx`、`packages/terminal-ghostty/src/surface.ts:1278-1335`。
   - 复现：`nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5729-5742` 中 `TerminalRef` 仅暴露 `node/write/reset/text/focus/clearInput`；只读核对 `nsh-base-0.10.1/src/term/mod.rs:129-155` 亦仅有 `text()` 返回整段文本。没有查找、滚动到行、选区或高亮接口；调用 `text()` 的结果不会随输出自动更新，必须显式刷新。
   - 建议框架修复：为 `Terminal`/`TerminalRef` 增加原生查找 API（返回命中行/列及滚动次数）、`reveal(row, start, end)`/选区高亮接口、可订阅的文本变化或变更版本号，以及可选择的实时快照读取；或开放可滚动/可高亮的虚拟列表数据供应用定位。
   - 重测条件：升级到提供上述能力的 NSH 后，验证实时新增输出自动进入结果、上下一个会滚动并高亮命中、清除/换代后失效、只读观察仍不写 PTY，并重跑本文件与 `terminalFind.test.ts`/`terminalTab.test.tsx`。共享 `docs/t3/coverage.md` 的全局 DELAY 记录按任务范围约束未修改，待协调者合并。
2. **原生输入键位限制**：NSH `Input` 不会把 Enter 等编辑键作为 `onKeyDown` 上报给应用（`src/.nsh/types/nsh/types.d.ts:1117` 说明），故 Shift+Enter 与 Escape 采用既有的聚焦作用域 `keymap.bind`（仅输入/查找栏聚焦期间存在，失焦/关闭清理）而非永久全局键位；未在真实桌面/浏览器验证所有平台键位映射。T3 的 Cmd+F/Ctrl+Shift+F 终端查找快捷键按任务要求不新增，只能通过工具栏 Find 按钮进入；A74 的终端输入聚焦后无法纯键盘退出到工具区限制仍然存在。
3. **快照与上下文边界**：查找仅针对调用时 `TerminalRef.text()` 的可访问输出，受 NSH `Terminal` 默认回滚上限与组件当前状态影响，不冒充完整历史；冻结期间新输出不更新，需手动刷新。上下文行只显示半径 2 行、每行最多 240 字符的片段，不提供全文高亮或终端视口滚动；命中不跨行；刷新后若原命中消失按后一个/最后命中回落。未测试超大 `text()` 性能、真实 PTY 输出节流、剪贴板/触屏、多设备或物理 IME 下的查找栏输入。
4. **验证边界**：仅运行定向 NSH 无头测试、类型检查、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium 隔离驱动、Rust `cargo test` 或真实 PTY/多设备集成；未实际验证像素级外观、滚动/焦点动画与屏幕阅读器朗读。

## 主线集成 2026-12-24

隔离 Chromium 的 `drive.mjs --approval` 115 项通过。terminal-find 在两个真实 PTY 退出后搜索活动窗格的特有文本，检查一次命中、上下文未串窗格和 Escape 关闭。
