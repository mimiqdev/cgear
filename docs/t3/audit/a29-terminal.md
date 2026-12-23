# A29 终端上下文：快照行范围选择、预览与草稿追加（批次 1）

- **日期**：2026-12-24
- **本地基线**：`a9cd39d9075cc9ab2aa66c9e6bf1c14b7f636514`（`a9cd39d`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **工作分支/目录**：独立任务工作树（最终提交见交付报告；本文件随该提交）
- **改动范围**：
  - `src/ui/terminalContext.ts`（新增纯逻辑：快照分行、手动行范围解析与校验、空白边界裁剪、64,000 字符截断、标签/引用格式化、保留原草稿的追加）
  - `src/ui/TerminalTab.tsx`（注册各窗格 `TerminalRef`；活动终端“Add to chat”快照面板、行范围输入、预览、显式确认追加到环境+线程草稿、上下文/窗格/失效保护）
  - `src/ui/terminalContext.test.ts`（新增 6 项纯逻辑测试）
  - `src/ui/terminalTab.fixture.tsx`、`src/ui/terminalTab.test.tsx`（新增第二环境、确定性输出、种子草稿与 2 项隔离无头 UI 测试，并扩展网络 stub）
  - `docs/t3/audit/a29-terminal.md`（本记录）
- **未改动范围**：`src/ui/ChatComposer.tsx`、`src/ui/RightPanel.tsx`、`src/ui/primitives.tsx`、`src/ui/terminalPanes.ts`、`src/ui/terminalTheme.ts`、`src/runtime/`、`src/contracts.ts`、`crates/`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 及其他任务文件。未触碰线上服务、真实配置或数据库，未重启，未委派，未运行完整套件或浏览器/真实 PTY 集成。

## 1. 上游与 NSH 核对

| 依据 | 关键语义 | 本批处理 |
| --- | --- | --- |
| `T/apps/web/src/lib/terminalContext.ts`（全文件） | `TerminalContextSelection` 含 `terminalId`、`terminalLabel`、`lineStart`、`lineEnd`、`text`；`formatTerminalContextLabel` 生成 `Terminal N line X` / `lines X-Y`；`normalizeTerminalContextText` 归一 CRLF 并去首尾换行；`isTerminalContextExpired` 以规范化后正文为空判定。 | `src/ui/terminalContext.ts` 对齐这些类型与函数语义；同时提供本仓库可用的快照行范围解析、预算截断与 Markdown 引用格式化。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:198,420,459,892–936,999` | `terminalSelectionLineRange` 根据选区起始行与逐行文本，把首尾空行从范围中排除；`readSelectionAction` 从 Ghostty 选区读取文本和行列坐标；上下文菜单 `Add to chat` 仅在当前选区存在且可写权限时回调 `onAddTerminalContext`。 | NSH 无选区坐标，因此以 `TerminalRef.text()` 的完整快照为源，在面板中逐行手填起止行（`autoFocus`/Tab/Enter 可完成）。范围校验与 `terminalSelectionLineRange` 一致：选中范围内首尾空行不计入 `lineStart`/`lineEnd`，全空范围报错拒绝；仅用户点击“Add to composer”后调用 `registry.setDraft` 追加，不发送消息。 |
| `T/packages/contracts/src/composerContext.ts:42,123–132`、`T/apps/web/src/composerDraftStore.ts:1086–1135,4219–4255`、`T/apps/web/src/components/chat/ChatComposer.tsx:4751–4790` | 终端上下文记录文本上限 `COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS = 64_000`；草稿插入会规范化线程、校验终端 ID/标签、按终端/行范围/正文去重，并在 composer 内形成可移除/预览 chip 与 `t3-context://` 引用。 | 共享 composer 契约与 `ChatComposer` 不在本批范围。本批将选中正文截断到同一 64,000 字符上限（含 `\n… truncated …` 标记，且不切断 UTF-16 代理对），以 Markdown 引用块追加到现有草稿并原样保留原草稿前缀；不实现 composer 侧 chip/去重/回跳。 |
| NSH 0.11.0 生成的 `nsh/base.d.ts` `TerminalRef` | `write`、`reset`、`text(): Promise<string>`、`focus`、`clearInput`；`text()` 返回屏幕与滚动历史的逐行文本，未暴露原生选区文本或行列坐标（保留原 `docs/t3/coverage.md` 的 DELAY A29 记录）。 | `TerminalTab` 为每个 `TerminalPane` 注册 `TerminalRef`，打开面板时调用活动窗格的 `text()` 取快照并拆行；仅在内存信号中保存快照供预览，不写入存储、草稿、事件日志或契约字段。 |

## 2. 本批实质改动

### 2.1 快照模型与安全边界（`terminalContext.ts`）

- `terminalContextSnapshotLines(text)`：归一 CRLF 后拆分；去掉尾部空行（屏幕光标下方空白行），保留内部空行与前导空行。
- `resolveTerminalContextSelection(snapshot, startRaw, endRaw)`：
  - 拒绝空快照、非正整数（空串、小数、负数等）、超出 `1..总行数`、起始行大于结束行、选中范围全为空白；
  - 对选中范围去掉首尾空白行并相应收缩 `lineStart`/`lineEnd`，正文保持原始行内容；
  - 正文截断到 `TERMINAL_CONTEXT_TEXT_MAX_CHARS`（64,000）并返回 `truncated` 与截断前字符数；截断点避开孤立高代理项。
- `formatTerminalContextLabel` 对齐上游标签格式；`formatTerminalContextQuote` 按正文中反引号最长连续串动态选择至少 3 个反引号的围栏，防止摘录破坏引用块。
- `appendTerminalContextToDraft(existingDraft, selection)`：
  - 仅把选中摘录拼成引用块追加，原草稿逐字符保留为前缀（包括尾随空格与换行）；
  - 按原草稿结尾补足空行分隔：无换行补 `\n\n`、单换行补 `\n`、已有 `\n\n` 不再补；
  - 空草稿直接写入引用块；不写整份终端快照。

### 2.2 终端页交互与隔离（`TerminalTab.tsx`）

- `TerminalPane` 在 `Terminal` ref 挂载时向父级注册（卸载/替换时按 API 身份安全注销）`TerminalRef`，不改变既有输出同步、输入、缩放、主题、退出与关闭行为。
- 工具栏新增 `Add to chat`（`testID="terminal-context-open"`，无障碍名 `Add terminal snapshot to composer draft`）；无活动终端、读取快照中或追加中禁用。
- 点击后异步读取**当前活动窗格**的 `TerminalRef.text()`，捕获时的环境 ID、线程 ID、上下文 epoch、终端 ID、终端标签与快照行一起锁定到 `TerminalContextPanelState`；等待或打开期间切换线程/环境/终端则用 token 与 `isCurrentContext` 丢弃结果。
- 面板（`terminal-context-panel`）：
  - 显示来源终端与总行数（`terminal-context-source`）；
  - “Start line” / “End line” 原生 `Input`（`terminal-context-start`/`end`，带无障碍标签、`autoFocus`、聚焦全选）与实时校验/错误（`terminal-context-range-error`）；
  - 实时标签与正文预览（`terminal-context-range-label`、`terminal-context-preview` 只展示选中摘录）；超过上限时显示 `terminal-context-truncated` 警告；
  - 操作顺序位于输入与预览之后：`Cancel` 与显式 `Add to composer`（`terminal-context-insert`），仅在范围有效且非追加中时启用。键盘路径为：打开后焦点落在起始行 → Tab 到结束行并覆盖输入 → Tab 到 Cancel/Add → Enter 确认。
- 显式确认时再次核对当前环境/线程/epoch 与捕获的终端仍存在；使用 `registry.getDraft(capturedEnv, capturedThread)` 读取当前草稿，计算追加结果后调用 `registry.setDraft(capturedEnv, capturedThread, nextDraft)`。仅更新草稿；不调用发送接口、不向 PTY 注入输入、不自动发送。
- 切换环境/线程、卸载组件或切换窗格快照源导致的上下文变化会重置面板、取消在途读取（递增 token）、清空注册表；活动窗格切换不改变已捕获快照绑定的终端 ID/标签，面板仍显示原窗格来源，确认也只写入捕获的环境/线程。
- 不把终端快照写入 `localStorage`、持久化布局或 registry；只有确认后的选中摘录随草稿经既有 `setDraft` 持久化路径保存。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存 stub 网络、假 registry 终端方法和 NSH 无头引擎；不连接线上服务、真实数据库或真实 PTY，不重启、不委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `nsh test src/ui/terminalContext.test.ts` | 通过：**6 passed, 0 failed** |
| `nsh test src/ui/terminalTab.test.tsx` | 通过：**5 passed, 0 failed**（原有 3 项 + 新增 2 项） |

覆盖的行为：

- `terminalContext.test.ts`（6 项）：
  1. 快照 CRLF 归一、尾部空行裁剪、内部/前导空行保留、空正文归一；
  2. 手动范围校验：非法/空/小数/0、越界、起止倒置、全空范围报错；空白边界行收缩并保持正确 `lineStart`/`lineEnd`；
  3. 超过 64,000 字符截断到上限并带标记、保留代理对边界、恰好上限不截断；
  4. `Terminal N line X` / `lines X-Y` 标签与空文本过期判定；
  5. 引用块仅包含选中摘录，正文反引号围栏长度安全递增；
  6. 空草稿与多种结尾（无换行、单换行、双换行、尾随/缩进空格）下追加均逐字符保留原草稿前缀。
- `terminalTab.test.tsx` 新增 2 项：
  1. 快照行范围：创建终端并输出 4 行含反引号与 `secret unselected` 的内容；打开面板后自动聚焦起始行，Tab 到结束行键入 `2`，实时预览只含第 1–2 行且标签为 `Terminal 1 lines 1-2`；输入框回车不追加且保持原草稿；Tab/Tab/Enter 经显式按钮确认后草稿追加引用块，原草稿前缀保留、不含未选中的第 3/4 行、无终端输入日志变化、NSH storage 不含未选中正文；越界与倒置范围显示错误且插入禁用，Cancel 不写入。
  2. 窗格/线程/环境隔离：环境 A 线程 A 中双窗格分别输出；捕获活动 `Terminal 2` 后切到 `Terminal 1` 面板仍锁定 `Terminal 2`，确认只写入环境 A 线程 A 且含窗格 2 摘录；切换线程 B 自动关闭面板且不写任一线程；切到环境 B 创建终端、输出并确认，仅环境 B 草稿获得摘录，环境 A 线程 A/B 草稿保持不变；返回环境 A 线程 A 草稿仍保持。

## 4. 未覆盖项、框架限制与剩余依赖

1. **NSH 0.11.0 缺少选区坐标（DELAY 仍在）**：`TerminalRef.text()` 只能取整屏与滚动历史文本，无法读取原生选区的文本/行列，也无法在终端上下文菜单中接管鼠标选区。本批用“活动窗格快照 + 手动行范围输入”提供可用路径；保留 `docs/t3/coverage.md` 已有 DELAY A29 记录，待框架提供 `getSelection()`（文本、逻辑行号、滚动基准）后再补原生选区路径并复测重复行、宽字符和跨滚屏选区。
2. **Composer 侧结构化终端上下文未实现**：本批不修改 `ChatComposer`、`RightPanel`、共享契约或 composer 草稿存储，因此没有上游的 `TerminalContextRecord`、`terminalContexts` 草稿数组、去重、chip 预览/移除、跳回终端、过期 chip 标记和 `t3-context://` 内联引用；追加的是带终端标签与行范围的 Markdown 引用块。原草稿保留与通过 `registry.setDraft` 的持久化/线程切换恢复沿用现有 composer 草稿机制。
3. **快照冻结语义**：面板打开后快照保存在内存中不随新输出刷新；预览与最终追加的就是该份冻结快照。关闭终端、切换窗格所属线程/环境会使面板失效并丢弃，确认时还会再次检查环境/线程/epoch/终端存在，避免把旧行号或旧快照写入错误目标。若需要引用最新输出，需关闭面板后重新打开捕获。
4. **验证边界**：仅运行上述 NSH 无头测试、类型检查与结构检查；未进行真实 Chromium/PTY 用户路径、剪贴板复制、物理键盘/IME 或跨设备验证，未运行全量 `nsh test`/Rust 测试/Web 打包。截断警告的 UI 渲染路径由纯逻辑测试覆盖上限计算，未在无头终端里实际生成 >64,000 字符的输出进行界面断言。

## 2026-12-24 主线集成

合入 1724471。隔离 Web 的 drive.mjs --approval 共 87 项通过。terminal-context 用两个真实 PTY 分别输出不同标记，确认现有草稿前缀保留，仅追加活动窗格标记。无头验证部分行、取消、跨环境切换与无 PTY 输入。随后补测 setDraft 先发布内存再写盘的失败路径，已发布时关闭面板并提示检查草稿，避免再次确认重复追加。最终 nsh check、nsh test 495 项及 Web 打包通过。最后一项失败分支仅做无头验证。NSH 原生鼠标选区与结构化上下文仍未完成。
