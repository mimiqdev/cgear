# 阶段 2：提议计划卡片与安全保存冲突确认（B33 第 1 批）

2026-12-23 主线修订。首次保存改用 createOnly，替代下文分支的空文件摘要方案。缺失文件按底层 NotFound 返回 404。文件系统以同目录临时文件硬链接发布，目标存在则报告冲突，不支持硬链接时写入失败。确认覆盖继续使用 expectedSha256 乐观检查。Rust 验证已有空文件与并发创建。隔离 Chromium --approval 使用模拟 Pi 的计划标签，验证创建后再次保存提示冲突，取消后读回摘要未变。驱动等待关闭动画卸载输入框后再次打开。尚无结构化计划生命周期。

- 日期：2026-12-23
- 基线：`fe99481`（独立工作树分支 `mmq/08a47f25`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-extensions.md#L16`（B33 提议计划卡片）
- 范围限制：仅修改 `src/ui/Timeline.tsx`，新增独立逻辑与组件 `src/ui/proposedPlan.ts`、`src/ui/ProposedPlanCard.tsx`，专属测试 `src/ui/proposedPlan.test.ts`、`src/ui/proposedPlan.fixture.tsx`、`src/ui/proposedPlan.test.tsx`，以及本审计记录 `docs/t3/audit/b33-batch1.md`。未修改 `src/contracts.ts`、`crates/*`、`schema.sql`、`src/runtime/*`、`src/ui/Workspace.tsx`、`src/ui/ChatComposer.tsx`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-extensions.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/server/scripts/record-codex-app-server-replay-fixture.ts:59`、`T/apps/server/testkit/fixtures/proposed_plan/codex_transcript.ndjson:19`：Plan mode 指令约定完整提议计划包裹在独占行的 `<proposed_plan>` 与 `</proposed_plan>` 标签内。
  - `T/apps/web/src/components/chat/ProposedPlanCard.tsx`：卡片头部 `Plan` 徽章、标题解析、流式/可折叠长计划（`> 900` 字符或 `> 20` 行）、展开/折叠按钮、引用回跳（`citationJumpKey`）单次自动展开（用户手动折叠后不强行重开）、操作菜单及保存到工作区弹窗。
  - `T/apps/web/src/proposedPlan.ts`：`buildCollapsedProposedPlanPreviewMarkdown`、`buildProposedPlanMarkdownFilename`（含 UTF-8 240 字节截断与 Windows 保留名 `-plan` 处理）、`normalizePlanMarkdownForExport`。
  - `T/packages/shared/src/proposedPlanText.ts`：`proposedPlanTitle`、`proposedPlanTitleMarkdown`、`displayedPlanMarkdown`（剔除首标题及紧随其后的冗余 `Summary` 标题）、`planCodeFenceOpenAfterLine`（折叠截断在围栏代码块内时补齐闭合围栏）。
  - `T/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:5705`：完成的提议计划保持 `active` 状态直到被实施动作消费；流式期间为 `draft`。
- 本地基线（`fe99481`）：
  - `crates/cgear-contracts/src/orchestration.rs:321` / `src/contracts.ts:837`：`TurnItem` 无独立 `proposed_plan` 变体，无服务端计划产物状态表。
  - `crates/cgear-contracts/src/permissions.rs:40` / `src/contracts.ts:44,823`：`InteractionMode` 为 `"default" | "plan"`，`RunRecord.interactionMode` 记录单轮权威模式。
  - `crates/cgear-server/src/workspace_api.rs:1015`（`post_file_write`）、`crates/cgear-workspace/src/filesystem.rs:212`（`write_file`）：已提供基于 `expected_sha256` 乐观并发校验的原子文件写入接口（文件不存在时 `current_sha256` 为空字节 SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`；哈希不匹配时保留原文件并返回 `{ conflict: true, sha256, diskContent }`），鉴权要求 `AuthScope::OrchestrationOperate`；`get_file_read` 鉴权要求 `AuthScope::OrchestrationRead`，不存在返回 `404`。
  - `src/runtime/registry.ts:1902,1918`：已暴露 `registry.readFile(envId, threadId, path)` 与 `registry.writeFile(envId, threadId, request)`；但 `ClientRegistry` 尚未向 UI 暴露当前会话 `scopes`。

## 改动内容

### 1. 新增纯逻辑模块 `src/ui/proposedPlan.ts`

- **权威 Plan 模式判定 `isPlanModeTurn`**：当 `run` 已加载时严格取 `run.interactionMode === "plan"`；若 `item.runId !== null` 但 `run` 缺失则返回 `false`（防止切换线程模式后回溯误判旧消息）；仅在 `runId === null` 时回退读取 `threadInteractionMode === "plan"`。
- **严格计划块拆分 `splitAssistantMessagePlanSegments`**：
  - 仅在 `isPlanMode === true` 且包含 `<proposed_plan>` 时解析；默认模式与普通 Markdown（`# Plan`、编号步骤等）原样保留。
  - 要求 `<proposed_plan>` 与 `</proposed_plan>` 独占行（允许最多 3 个前导空格与行尾空白），忽略围栏代码块（`` ``` `` / `~~~`）与缩进代码块内的标签及行内提及；计划内部嵌套围栏中的 `</proposed_plan>` 不会提前闭合。
  - `streaming === true` 时未闭合标签渲染为 `draft` + `streaming: true` 实时卡片；`streaming === false` 时未闭合或空白标签退回普通 Markdown，不误判。
  - 支持同一助手消息内多个 `<proposed_plan>` 块按 `planIndex` 顺序穿插普通 Markdown 段落。
  - 不伪造服务端状态：时间线内流式态传 `"draft"`，闭合完成态传 `"active"`；卡片同时接受 `"draft" | "active" | "completed" | "superseded"` 供独立测试与后续服务端接线。
- **标题、正文剥离、折叠与导出辅助**：
  - `proposedPlanTitle` / `proposedPlanTitleMarkdown`：处理 UTF-8 BOM 与 `\r`/`\r\n`/`\n` 换行，跳过围栏与缩进代码块内的 `#`，支持 ATX 与 setext 标题，解码基础转义与 HTML 实体（保留行内代码字面内容，空白标题返回 `null`）。
  - `displayedPlanMarkdown` / `stripDisplayedPlanMarkdown`：剥离已在卡片头部展示的首标题及紧随其后的冗余 ATX/setext `Summary` 标题。
  - `canCollapseProposedPlan`（`> 900` 字符或 `> 20` 行）、`buildCollapsedProposedPlanPreviewMarkdown`（默认 10 行可见内容）、`planCodeFenceOpenAfterLine`（折叠截断在围栏内时补齐闭合围栏并保留引用前缀缩进）。
  - `buildProposedPlanMarkdownFilename`（支持 Unicode 标题、240 字节 UTF-8 截断、Windows 保留名后缀 `-plan`）、`normalizePlanMarkdownForExport`。
- **保存路径与冲突判定辅助**：
  - `EMPTY_FILE_SHA256`（对应服务端 `sha256_hex(b"")`）。
  - `validatePlanSavePath`：拦截空路径、NUL 字节、绝对/盘符路径、尾部 `/` 目录路径与 `..` 越界。
  - `isWorkspaceFileNotFoundError`：仅将明确 404 或非 400/401/403/5xx 的 `no such file` / `not found` 视为不存在，避免鉴权/网络/路径错误被误当成“可新建写入”。
  - `proposedPlanStatusMeta`、`buildPlanCitationJumpKey`。

### 2. 新增独立组件 `src/ui/ProposedPlanCard.tsx`

- T3 风格卡片：头部显示 `Plan` 徽章、状态徽章（`Draft`/`Active`/`Completed`/`Superseded`）、流式 `Streaming` 徽章、可选中标题，以及复制（异步成功后瞬时勾号反馈并清理定时器）、引用（可选 `onQuotePlan`）和保存（仅在提供 `onReadFile` + `onWriteFile` 时显示，流式/未闭合/空内容禁用）按钮。
- 正文统一复用 A38 `TimelineMarkdown`（保留代码换行/复制、Mermaid/SVG `Source only` 回退、HTML `Preview` 与隔离弹窗、外链安全校验与内嵌图片拦截）。
- 支持长计划默认折叠预览与 `Expand plan` / `Collapse plan` 切换；接收 `citationJumpKey` 在每次新的 A39 引用回跳命中时自动展开一次，用户手动折叠后不强行重开。
- **防无确认覆盖的安全保存弹窗**（`<Dialog>` 内预览 `<Scroll>` 使用固定 `style={{ height: 112 }}` 满足 `dialog-flex-scroll-height`）：
  1. 提交前先执行 `validatePlanSavePath` 本地校验。
  2. 执行 `onReadFile(normalizedPath)` 预检：若文件已存在（含 **0 字节空文件**与二进制文件，防止其与 `EMPTY_FILE_SHA256` 碰撞），立即中止写入并展示冲突确认框（路径、大小、`sha256` 前缀、只读内容预览）。
  3. 仅当预检明确返回文件不存在时才调用 `onWriteFile({ path, content, expectedSha256: EMPTY_FILE_SHA256 })`；非不存在错误（如 403/400/500/离线）直接报错中止。
  4. 若并发创建导致服务端返回 `{ conflict: true, sha256, diskContent }`，同样进入冲突确认框。
  5. 用户点击 `Overwrite file` 仍强制携带刚确认过的 `expectedSha256`；若确认期间磁盘再次变动，则重新提示最新冲突而非静默覆盖。编辑路径输入框会自动清除过期冲突状态。保存期间锁定输入、关闭与 Escape。

### 3. 最小改动接入 `src/ui/Timeline.tsx`

- 仅对 `AssistantMessageRow` 接入 `isPlanModeTurn` + `splitAssistantMessagePlanSegments` + `ProposedPlanCard`；保留外层 `assistant-source:` `testID`（A39 选区来源）、`copy-assistant-*`、`quote-assistant-*`、`fork-from-run-*`、时间戳与用量页脚。
- 新增 `activeCitationExpand` 状态：在 `requestedCitation` 命中助手消息时调用 `buildPlanCitationJumpKey` 记录展开键，避免 `onClearRequestedCitation()` 同步清空导致子卡片错过自动展开；切换线程/环境时重置。
- 新增 `planSaveDialogOpenCount` 计数信号并在 `onGlobalKeyDown` 与 `keymap.bind("escape", closeSearch)` 中让位，避免关闭保存弹窗时误关线程搜索栏或选区引用条。
- 复用既有 `props.registry.readFile` / `props.registry.writeFile` 接线保存；`workspaceRoot` 优先取 `thread.workspace.rootPath`，回退 `project.workspaceRoot`，仅作弹窗路径说明。

### 4. 新增专属测试

- `src/ui/proposedPlan.test.ts`（6 项纯逻辑测试）：覆盖权威模式判定、默认模式与普通 Markdown/行内标签/围栏例子的防误判、流式未闭合/完成未闭合/空标签/嵌套围栏/多计划、标题解码与 `Summary` 剥离及 BOM/裸 `\r`、折叠预览与围栏补齐及 Unicode/保留名文件名、路径校验/404 严格识别/状态与引用回跳键。
- `src/ui/proposedPlan.fixture.tsx` + `src/ui/proposedPlan.test.tsx`（2 项无头 NSH UI 测试）：
  1. 独立 `ProposedPlanCard`：流式 `Draft`/`Streaming` 且禁用 `Save` -> 完成长计划折叠 -> 展开与 A38 HTML 预览弹窗 -> 折叠 -> A39 `citationJumpKey` 自动展开（手动折叠后不重开，新激活键再展开） -> 复制与引用 -> 越界路径本地拦截 -> 403 预检中止零写入 -> 0 字节已有文件触发冲突确认 -> 改路径清空冲突 -> 404 后并发 `conflict: true`（校验 `expectedSha256 === EMPTY_FILE_SHA256`） -> 双重冲突二次确认后成功保存。
  2. 完整 `<Timeline>` 集成：同线程默认模式标签与计划模式普通 Markdown 不触发卡片 -> 计划模式 `<proposed_plan>` 正常渲染卡片并保留 `copy-assistant-a-plan`/`quote-assistant-a-plan` -> 引用计划并通过 `requestedCitation` 自动展开并打开 A38 HTML 预览 -> 搜索开启期间 `Escape` 仅关闭保存弹窗不关搜索 -> 经模拟 HTTP `/files/read` + `/files/write` 验证冲突确认并带精确 `expectedSha256` 覆盖 -> 切换默认模式线程无计划卡片。

## 验证命令与结果

初跑发现 3 处问题：`proposedPlan.test.ts` 一处测试断言漏写了行内代码中的 `*`；`proposedPlan.fixture.tsx` 使用了旧字段/方法名（`local`、`setThreadDetail`、`applyShellSnapshot` 与缺失 `updatedAt`）；`proposedPlan.test.tsx` 误用不存在的 `app.close()` 与 `app.type(..., { clear: true })`，并需先关闭弹窗再点夹具工具栏切换场景。修复后全部通过：

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/proposedPlan.test.ts`：`✓ 6 tests: 6 passed, 0 failed (11ms)`
- `nsh test src/ui/proposedPlan.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (629ms)`
- `nsh test src/ui/markdownExtensions.test.ts`：`✓ 6 tests: 6 passed, 0 failed (12ms)`
- `nsh test src/ui/markdownExtensions.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (373ms)`
- `nsh test src/ui/assistantCitations.test.ts`：`✓ 5 tests: 5 passed, 0 failed (10ms)`
- `nsh test src/ui/assistantCitations.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (740ms)`
- `nsh test src/ui/timelineMinimap.test.ts`：`✓ 7 tests: 7 passed, 0 failed (11ms)`
- `nsh test src/ui/timelineMinimap.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (734ms)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (588ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与真实 Chromium E2E；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

1. **服务端结构化计划契约与投影（跨组依赖）**：当前 `crates/cgear-contracts/src/orchestration.rs` 与 `src/contracts.ts` 的 `TurnItem` 尚无 `proposed_plan` 变体，`schema.sql` 无计划产物状态表（`draft`/`active`/`completed`/`superseded`），各 provider 适配器（Codex `item.type === "plan"`、Pi、Antigravity）也未输出结构化计划事件。本批仅按上游 `<proposed_plan>` 标记 + `RunRecord.interactionMode === "plan"` 做前端识别与展示，未伪造 `completed`/`superseded` 或 `hasActionableProposedPlan` 状态；完整对齐需协调者统一规划契约、schema、投影与 provider 接线。
2. **只读会话预判禁用保存按钮（跨组依赖）**：`ClientRegistry` 当前将配对会话 `scopes` 保存在私有 `connections` 内，未向 UI 暴露 `hasScope("orchestration:operate")`。目前由服务端 `post_file_write` 严格拒绝 403，前端弹窗展示错误并中止写入；如需像上游 `AuthFilesystemWriteScope` 一样提前禁用按钮，需协调者在 `src/runtime/registry.ts` 暴露只读能力检查。
3. **文件下载与“实施此计划”（Implement Plan）动作**：NSH 当前未提供统一跨平台文件下载能力（未接入浏览器 Blob 下载），且缺少服务端计划消费/状态流转契约（`sourceProposedPlan`），本批未实现“下载为 Markdown”与“实施此计划”动作，仅交付复制与安全工作区保存。
4. **Chromium 浏览器实测与细分交互**：需在集成后用隔离 Chromium 验证真实 `TextView` 选区跨计划卡片与普通文本的引用偏移、RTL 标题方向与截断、`navigator.clipboard.writeText` 系统剪贴板写入、保存弹窗与线程搜索/A39 评论弹窗叠加时的 Escape 优先级及关闭后焦点恢复。
5. **共享文档**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-extensions.md`、`docs/t3/audit/ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一维护，本批未修改。

2026-12-24 后续[文件保存联测](a71-save.md)已将单摘要字段替换为 ifRevisions。计划新建仍使用 createOnly，确认覆盖仅提交刚刚查看的版本。以上保留原批次记录。

2026-12-24 [A70 可选读取](a70-batch1.md)替换预检中的错误字符串与 404 判定，明确缺失时才尝试排他新建。
