# A72 终端链接：NSH 能力核对与 Find 上下文明示链接入口

- **日期**：2026-12-24
- **本地基线**：`799efe3769dff5461960751b8fb3b0b99043186e`（`799efe3`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`，已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **工作树/分支**：独立任务工作树（`mmq/ce7f0013`）；提交见最终交付报告，本文件随该提交
- **改动范围**：
  - `src/ui/terminalLinks.ts`（新增纯逻辑：http(s) URL 与安全工作区相对文件路径提取、校验、标签格式化）
  - `src/ui/TerminalTab.tsx`（可选 `onOpenFile(path, line?)` 属性；Find 命中上下文每行附明确链接按钮；仅显式点击打开外链或回调文件；快照/权限/代次/焦点隔离）
  - `src/ui/terminalLinks.test.ts`（新增 4 项纯逻辑测试）
  - `src/ui/terminalTab.fixture.tsx`（新增安全/不安全链接输出夹具、链接打开记录与文件回调记录，未改变原终端/网络/存储桩语义）
  - `src/ui/terminalTab.test.tsx`（新增 1 项隔离无头 UI 测试；原有 19 项测试保持不变并全部通过）
  - `docs/t3/audit/a72-links.md`（本记录）
- **未改动范围**：`src/ui/terminalFind.ts`（无需修改，现有快照/上下文纯逻辑保持原样）、`src/contracts.ts`、`src/runtime/`、`crates/`、`schema.sql`、共享键位、其他 UI 模块（含 `RightPanel.tsx`、`Workspace.tsx`、`Timeline.tsx`、`primitives.tsx`）、共享文档（`docs/t3/coverage.md`、`docs/t3/architecture.md`、`docs/t3/audit/ROADMAP.md` 等）、验证脚本与依赖。未引入旧版本垫片或兼容分支；未触碰线上服务、真实配置或数据库，未重启、未再委派子代理。

## 1. 上游与 NSH 原生能力核对

| 依据 | 关键语义 | 本批处理 |
| --- | --- | --- |
| `T/packages/terminal-ghostty/src/links.ts:19-173` | `extractTerminalLinks` 从终端行提取 `url` 与 `path`：URL 仅 `https?://`，支持括号/方括号平衡与尾标点收缩；路径支持引号、空格、绝对/主目录/Windows 路径、`file://`、`:line:col`、`(line,col)`、`line N` 等；`resolveTerminalLinkTarget` 将位置与 URI 解析到绝对路径；`collectWrappedTerminalLinkLine` 按 `isWrapped` 拼接软换行；`isTerminalLinkActivation` 判断 Cmd/Ctrl 点击。 | 只移植安全子集：合法 `http(s)` URL 与**安全工作区相对**文件路径（可带 `:line[:column]`、`(line,column)`、`line N`）。不链接 `file://`、绝对路径、`/` 开头、`~` 主目录、Windows 盘符/反斜杠/UNC、`..` 越出、控制字符或其他 scheme。上游 `terminal-links.test.ts` 中的纯文本匹配样例已核对；本批按约束收窄 URL/路径范围。当前 NSH `text()` 不提供软换行元数据，暂不重建跨物理行链接。 |
| `T/packages/terminal-ghostty/src/surface.ts:320,641-643,1011,1854,2694-2748,2819` | Ghostty 表面对单元格命中链接，支持鼠标悬停/点击、`onLinkActivate`、`canActivateLink`/`validateLink` 异步校验、候选 fallback 链接、`refreshLinkActivation`。 | NSH `Terminal` 无链接命中、悬停、点击回调或单元格/软换行接口，**不能原地点击**；回退到现有 Find 命中上下文中的显式按钮入口，不伪造终端内高亮或点击。 |
| `T/apps/web/src/components/ThreadTerminalDrawer.tsx:593-648,760-815,1240-1295` | 终端链接权限与打开路径：URL 走预览或系统浏览器；文件路径要求 `orchestration:operate` 与 `filesystem:read`，打开前校验文件/目录存在，打开首选编辑器；键位/权限变化会刷新可激活状态。 | `TerminalTab` 的 Find 上下文链接对 `http(s)` 走既有 Web `globalThis.open(url, "_blank", "noopener,noreferrer")`（与 `ChatHeader`/`Timeline` 现有外链路径一致）；文件路径仅在 `canOperate()`（`orchestration:operate`）且提供 `onOpenFile` 时显示并调用回调。未调用 PTY 输入、未执行命令、未读取文件系统、未写草稿。 |
| `T/apps/web/src/terminal-links.test.ts:1-129`、`T/packages/shared/src/fileLinks.ts:3-220` | 覆盖 URL 尾标点/括号/Unicode、路径位置后缀和绝对/空格路径样例；`splitFilePathPosition` 支持 `:line[:column]`、`#L`、范围并限制正行号。 | 本仓库 `terminalLinks.ts` 对齐正行号与 `:line[:column]`/`(line,column)`/`line N` 语义，但 `normalizeWorkspaceRelativePath` 严格拒绝绝对、主目录、盘符、反斜杠、scheme、`..`、空段和控制字符；`onOpenFile` 仅接收归一化后的相对路径和可选的正整数行号。 |
| `nsh 0.11.0` 生成的 `src/.nsh/types/nsh/base.d.ts:5729-5779` | `TerminalRef` 仅有 `node`、`write`、`reset`、`text(): Promise<string>`、`focus`、`clearInput`；`TerminalProps` 只有 `scrollback`、字体/行高、`cursor*`、`sendComposing`、`readOnly`、`palette`、`onData`、`onResize`、`onTitleChange`、`onBell`。没有 `onLinkPress`、`onLinkActivate`、链接命中/校验、选区、滚动到行或高亮接口；`TextView`/`Link` 的链接能力不适用于 `Terminal` VT 组件。 | 核实为**无原生原地链接能力**；保留 `docs/t3/coverage.md` 既有 DELAY 记录（本批按范围未改共享文档），在专属记录中补充 DELAY 与复测条件。 |
| `src/.nsh/types/nsh/index.d.ts:395-396`、`nsh.json` | NSH 提供 `openUrl(url)`（需 `openUrl` capability；会拦截 `javascript:`/`data:`/`file:` 等）。当前 `nsh.json` 未声明 `openUrl`，本批范围禁止改配置/依赖。 | 外链使用本仓库既有 `globalThis.open` 外链路径，无新 capability；无 `globalThis.open` 的宿主会显示错误提示而不静默执行。原生 `openUrl` 接入留作协调者/宿主能力缺口。 |

## 2. 本批实质改动

### 2.1 纯逻辑（`src/ui/terminalLinks.ts`）

- `extractTerminalLinks(line)`：按出现顺序返回显式链接候选（带 `start/end` 与目标字段）。
  - URL：仅匹配 `http(s)://`，支持 T3 同类括号/方括号平衡、尾标点 `.,:;!?*` 收缩和 Unicode 边界；`isSafeTerminalHttpUrl` 用 `URL` 复核协议、非空主机、无凭据、无空白/控制字符。`javascript:`、`data:`、`file:`、`ftp:`、坏端口、带用户名/密码的 URL 均不生成链接。
  - 文件路径：仅接受归一化后位于工作区内的相对路径；拒绝绝对路径、`~`、盘符、反斜杠、空段、`..` 段、冒号、控制字符及超过 1024 字符的路径。支持 `src/app.ts:42`、`:42:7`、`src/app.ts(42,7)`、`src/app.ts on line 3`、引号内带空格路径以及 `File "main.py", line 12` 这类位置后缀；无行号的裸文件名不链接（避免把 `Node.js` 等正文当成文件），带路径的扩展名文件与带行号的裸文件名可链接。
  - 拒绝越界/危险样例：`/etc/passwd:1`、`~/secret.ts:1`、`../secret.ts:1`、`src/../secret.ts:1`、`C:\repo\a.ts:3`、`src\a.ts:3`、`//host/share/a.ts:3`、`file:///repo/a.ts:3`、`s3://bucket/key.ts:3`、`src/app.ts:0`、`src/app.ts:42:0`、`src//app.ts:42`；与 URL 重叠的路径片段不重复生成文件链接。
- `formatTerminalLinkLabel(link)`：URL 显示原文，文件显示 `path` 或 `path:line[:column]`（只用于 UI 标签，不改写回调路径）。
- `normalizeWorkspaceRelativePath(raw)`：统一去掉 `./`/内部 `.` 段并返回纯相对 POSIX 路径；回调前再次调用并复核 `path === link.path`，防止旧/篡改目标。

### 2.2 终端页 Find 上下文链接入口（`src/ui/TerminalTab.tsx`）

- `TerminalTabProps` 新增可选 `onOpenFile?: (path: string, line?: number) => void`，不修改共享契约、`RightPanel` 或 `Workspace`；协调者可在 `RightPanel` 将既有 `onOpenFile` 传入 `TerminalTab` 接上 `FilesTab`/RightPanel。未提供回调时文件链接入口不显示，避免死入口；`http(s)` 外链仍可用。
- **明确入口**：Find 命中上下文（活动行及半径 2 邻居）渲染后，在每行下增加 `terminal-find-links-{行号}` 区域，每个链接为独立 `Button`（`terminal-find-link-{行号}-{序号}`），带外链/文件图标、可见目标文本与无障碍名 `Open link <url>` / `Open file <path>`。链接仅在用户显式点击/键盘激活按钮时触发；打开查找、输入查询、渲染上下文、刷新快照、切换命中均不会自动打开或触发回调。
- **快照与代次隔离**：链接从已捕获的 `findSnapshot.lines[line.lineIndex]` 原始行提取，不由实时输出推导；新增输出不改变已有链接，按 Refresh snapshot 后才重算。点击时复核 `findTarget() === target`、`findSnapshot() !== null`、`isFindTargetCurrent(target)`（包含环境、线程、context epoch、活动窗格、终端存在、`sessionGeneration`、`canRead`），旧目标/换代/撤权/切线程/切环境/清屏后的点击直接丢弃。
- **权限与回调**：文件链接入口及点击处理均要求 `canOperate()`（`orchestration:operate`）且有 `onOpenFile`；只读 `terminal:read` 观察者仍可查看和打开 `http(s)` 外链，但不显示/不触发文件链接。点击文件链接调用 `onOpenFile(归一化相对路径, 正整数行号或 undefined)`，不传绝对路径、不读文件系统、不执行脚本/命令、不向 PTY 写输入。
- **焦点与原有行为**：链接按钮位于 Find 查找栏内；按下不关闭查找栏、不清空查询/快照/命中计数；Escape 仍在查找输入/查找栏聚焦时关闭并恢复活动终端焦点（只读回到窗格），终端输入恢复原路径。保留 A29 上下文快照/草稿追加、A72 查找/移动键/字号、A73 输出代次/重连/只读、A74 窗格/侧栏焦点与比例全部逻辑；未把任何终端内容写入 `setDraft`、Storage 或会话持久化。
- **错误提示**：当前宿主缺少 `globalThis.open` 时在现有 `actionError` 提示 `Opening links is unavailable in this environment.`，不抛异常、不自动重试。

### 2.3 夹具与测试

- `src/ui/terminalTab.fixture.tsx`：新增 `fix-find-links`（一行含 `https://example.com/docs?q=1.` 与 `src/app.ts:42`、一行包含查询 `needle` 与 `src/ui/TerminalTab.tsx:120:8`、一行含 `/etc/passwd:1`/`../secret.ts:7`/`javascript:alert(1)` 应无入口）、`fix-find-links-more`（刷新前不应出现的新链接）；夹具记录显式外链打开与 `onOpenFile` 回调到 `fix-opened-links`/`fix-opened-files`，并在 cleanup 恢复 `globalThis.open`。原网络/存储/权限/草稿夹具逻辑未改。
- `src/ui/terminalLinks.test.ts`：4 项覆盖 URL/路径提取、正行号/列号与引号/空格/route/Unicode/T3 位置后缀、拒绝危险路径和凭据 URL、标签格式化。
- `src/ui/terminalTab.test.tsx` 新增 1 项：验证链接入口显示但未点击前 `openedLinks`/`openedFiles` 为空；点击外链只调用一次且不写 PTY/草稿；点击文件回调得到归一化路径和行号；上下文行内非法样例无按钮；新输出未刷新前链接不进入快照，刷新后才出现；链接点击后仍可 Escape 关闭查找并恢复终端按键；只读观察者只可打开外链、不可打开文件链接且全程无 PTY 输入、无草稿变化。

## 3. 专属测试与隔离验证

以下命令均在独立工作树执行，仅使用内存网络 stub、假 registry/终端方法、内存存储与 NSH 无头引擎；未连接线上服务、真实配置或数据库，未重启，未再委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/terminalLinks.test.ts src/ui/terminalFind.test.ts src/ui/terminalTab.test.tsx src/ui/terminalPanes.test.ts src/ui/terminalContext.test.ts` | 通过：**48 passed, 0 failed**（terminalLinks 4 + terminalFind 6 + terminalTab 20 + terminalPanes 12 + terminalContext 6） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

覆盖行为摘要：

- `terminalLinks.test.ts`（4 项）：URL 尾标点/平衡括号/方括号/Unicode/无凭据限制；安全相对文件路径的普通/带列/带括号/`line N`/引号空格/route/Unicode/裸文件名规则；拒绝绝对、主目录、父级穿越、盘符、反斜杠、UNC、`file://`/`s3://`、空段与零行号。
- `terminalTab.test.tsx` 新增 1 项：从冻结 Find 快照生成显式链接入口；未点击不打开；URL 与文件回调精确值；非法行无入口；刷新前后隔离；Escape 关闭和焦点恢复；只读观察者链接权限；全部过程 PTY 输入与现有草稿不变。
- 既有回归：`terminalTab.test.tsx` 原 19 项全部通过（含 A29/A72/A73/A74 全部原有用例，未修改原断言）；`terminalFind.test.ts` 6 项、`terminalPanes.test.ts` 12 项、`terminalContext.test.ts` 6 项通过。

## 4. 未覆盖项、NSH 能力不足与剩余依赖

1. **DELAY · A72 终端原生原地可点击链接（NSH 0.11.0）**
   - 受影响行为：上游 T3 的 Ghostty 表面可按单元格命中 URL/文件链接，悬停显示候选、Cmd/Ctrl 点击经校验后激活、可依赖换行拼接与 `fallback` 候选；当前 C-Gear 只能在 Find 命中上下文中显示独立按钮，不能在终端原画面内悬停/点击链接，也不能重建跨物理软换行的链接。
   - 上游参考：`T/packages/terminal-ghostty/src/links.ts:19-173`、`T/packages/terminal-ghostty/src/surface.ts:320,641-643,1011,1854,2694-2748,2819`、`T/apps/web/src/components/ThreadTerminalDrawer.tsx:593-648,760-815,1240-1295`、`T/apps/web/src/terminal-links.test.ts`。
   - 复现：`nsh 0.11.0 (02c8f4f)` 生成类型 `src/.nsh/types/nsh/base.d.ts:5729-5779` 中 `TerminalRef` 仅 `node/write/reset/text/focus/clearInput`，`TerminalProps` 仅输出/尺寸/字体/光标/调色板/事件，无链接命中、悬停、点击、软换行或选区 API；因此 Find 外显式入口是当前可用回退。
   - 建议框架修复：为 `Terminal` 增加链接命中/悬停/点击回调（含行列或 buffer 行号与候选 fallback）、提供软换行行重组与滚动/选区/高亮接口，并允许应用控制链接激活校验与权限刷新；或提供可订阅的屏幕/回滚结构化行数据（含 wrap 标记）。
   - 重测条件：升级提供上述能力的 NSH 后，验证原画面内悬停/点击 URL 与相对路径、文件存在/权限异步校验、候选 fallback、软换行链接、只读观察者不写 PTY、切换窗格/线程/环境/代次后旧链接失效，并重跑本文件、`terminalLinks.test.ts` 与 `terminalTab.test.tsx`。共享 `docs/t3/coverage.md` 的全局 DELAY 记录按本任务范围未修改，待协调者合并。
2. **外链宿主能力**：当前 `nsh.json` 未声明 `openUrl` capability，且本批禁止改配置/依赖，因此 `http(s)` 外链沿用现有 `globalThis.open(..., "_blank", "noopener,noreferrer")` Web 路径；原生宿主没有 `globalThis.open` 时只显示错误提示，不会调用系统浏览器。建议后续由协调者评估在 `nsh.json` 添加受控 `openUrl` capability（仍仅允许 `http/https`）或在宿主层提供安全外链回调，再复测原生桌面/移动宿主；不改变当前 Direct-IP/配对与现有外链行为。
3. **文件路径边界与集成**：`TerminalTab` 仅新增可选 `onOpenFile(path, line?)`；协调者尚未把 `RightPanel`/`Workspace` 的 `onOpenFile` 传入，所以当前实际产品页面默认不显示文件链接按钮（夹具和直接传入回调的调用方可见）。文件链接只做客户端安全形状/相对路径校验，不检查文件是否存在、不校验符号链接/真实路径，也不解析相对终端 `cwd`（只接受工作区相对路径）；这些留给 `RightPanel`/`FilesTab` 的既有权限和读取错误处理。未支持裸无行号文件名、unquoted 空格路径、绝对路径、`~`、`file://`、软换行拼接和 OSC 8 显式 URI；不提供“在终端原地点击”或选中文本右键菜单。
4. **验证边界**：仅运行上述定向 NSH 无头测试、类型检查、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium 隔离驱动、Rust `cargo test` 或真实 PTY/多设备集成；未实际验证像素级链接按钮外观、真实浏览器弹窗拦截、原生宿主 `globalThis.open`、物理 IME/触屏和屏幕阅读器朗读。`terminalLinks.ts` 只做纯逻辑和无头 UI 验证，未调用任何系统命令或访问真实文件/数据库。

## 2026-12-24 主线集成

RightPanel 已传入打开文件回调，点击后复用 FilesTab 的工作区读取和行定位。隔离 Chromium 驱动通过 154 项，其中 terminal-find-source 验证重启后的真实 PTY 打印 ./a72.txt:2，点击 Find 中的按钮后编辑器选区起点落在第二行。NSH 全量 687 项通过。未验证外部浏览器弹窗与原生宿主。
