# 阶段 2：助手文本引用来源保留、评论编辑与回跳（A39 第 1 批）

2026-12-23 主线补验（下文保留独立分支记录）。实测搜索期间引用助手回复、保存评论、点击回跳及移除。搜索在评论弹窗打开期间让出 Escape。原版 clearComposer 已保护当前线程，主线进一步按引用对象身份清理发起线程的已发送版本，保留在途新编辑。回跳的精确字符位置与发送途中换线程尚未在 Chromium 验证。 隔离 Chromium 使用 `node .agents/skills/verify/scripts/drive.mjs --approval`，证据目录 `2026-12-23T13-03-59-213Z-7526f7da-47b1-4d73-b866-0801b66c297b`。

- 日期：2026-12-23
- 基线：`1c0d722`（独立工作树分支 `mmq/11d2c1da`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L51`（A39 消息引用）
- 范围限制：仅修改 `src/ui/Timeline.tsx`、`src/ui/Workspace.tsx`，新增独立逻辑/组件 `src/ui/assistantCitations.ts`、`src/ui/AssistantCitation.tsx`，专属测试 `src/ui/assistantCitations.test.ts`、`src/ui/assistantCitations.fixture.tsx`、`src/ui/assistantCitations.test.tsx`，以及本审计记录 `docs/t3/audit/a39-batch1.md`。未修改 `src/ui/ChatComposer.tsx`、`src/runtime/*`、`.agents/skills/verify/*`、`src/contracts.ts`、`schema.sql`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、路线图或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/packages/contracts/src/assistantCitations.ts`：`AssistantCitation` 结构（`version: 1`、`environmentId`、`threadId`、`messageId`、`text`、`comment?`、`start`、`end`、`prefix`、`suffix`）与长度上限（正文 8,000、评论 8,000、前后文 32、ID 4,096）。
  - `T/packages/shared/src/assistantCitations.ts`：`createAssistantTextSelector`、`findAssistantCitationText`、`withAssistantCitationComment`、`assistantCitationLabel`、`formatAssistantCitationHref` / `parseAssistantCitationHref`、`serializeAssistantCitation`、`assistantCitationsToPlainText`、`splitsSurrogatePair`。
  - `T/apps/web/src/components/chat/assistantCitationCommentDismissal.ts`：`assistantCitationCommentChanged`、`resolveAssistantCitationCommentDismissal`。
  - `T/apps/web/src/components/chat/AssistantCitationChip.tsx`、`AssistantCitationCommentEditor.tsx`：引用 chip、点击回跳源消息、评论编辑、超长校验、未保存更改放弃确认（`Discard` / `Keep editing`）。
  - `T/apps/web/src/lib/assistantTextSelection.ts`：从 DOM 选区定位所属 `assistant-source` 节点并捕获带前后文偏移的引用。
- NSH 0.10.1 只读查证：
  - `~/.nsh/runtime/web/nsh.js:4806`：`props.testID` 在 Web 宿主映射为 `el.dataset.testid`，用于助手消息 DOM 选区来源归属。
  - `/tmp/nsh-docs/element_dialog.md`、`/tmp/nsh-docs/element_input.md`：`<Dialog closeOnEscape={false} closeOnBackdropPress={false} onCancel={...}>` 与 `<Input multiline submitBehavior="submit" onSubmit={...} onKeyDown={...}>` 支持 `Enter` 保存、`Shift+Enter` 换行及 `Escape` 触发放弃确认。
- 本地基线（`1c0d722`）：
  - `src/ui/Timeline.tsx`：`selectionQuote` 仅保存纯文本字符串；`quote-assistant-${id}` 截断至 400 字符且丢弃消息来源。
  - `src/ui/Workspace.tsx`：`pendingQuote` 为单一 `{ text, author } | null`，切线程直接清空且无来源元数据与评论编辑能力。
  - `src/ui/ChatComposer.tsx`（只读兼容）：接收 `pendingQuote?: { text: string; author: string } | null` 与 `onClearQuote?: () => void`，发送与暂存时通过 `formatQuotedPrefix` 生成 `> ` 引用前缀。

## 改动内容

### 1. 新增纯逻辑模块 `src/ui/assistantCitations.ts`

- 定义 `AssistantCitation`、`AssistantTextSelector`、`AssistantCitationJumpRequest`、`AssistantCitationSourceStatus`（`available` / `changed` / `missing` / `cross-page`）及与上游一致的上限常量。
- 实现 `createAssistantTextSelector`、`createAssistantCitationFromMessage`、`createAssistantCitationFromSelection`、`findAssistantCitationText`，支持 UTF-16 代理对安全截断、空白归一化、重复片段上下文消歧、渲染态 Markdown 剥离标记后的回退匹配。
- 实现跨平台无 `URL`/`URLSearchParams` 依赖的 `formatAssistantCitationHref` / `parseAssistantCitationHref` / `serializeAssistantCitation`（协议前缀 `cgear-citation://v1/`，严格校验路径段、字段集、重复键、无 hash、非负整数偏移与长度上限）。
- 实现评论辅助：`withAssistantCitationComment`、`validateAssistantCitationComment`（8,000 字符上限）、`assistantCitationCommentChanged`、`resolveAssistantCitationCommentDismissal`、`assistantCitationLabel`、`assistantCitationExcerptPreview`。
- 实现兼容 `ChatComposer` 的投影：`assistantCitationToPlainText`（无评论返回原文，有评论拼接 `\nComment: <comment>`）与 `assistantCitationToPendingQuote`（返回 `{ text, author: "Assistant" }`）。
- 实现来源标识与线程隔离辅助：`encodeAssistantCitationSourceTestId` / `decodeAssistantCitationSourceTestId`、`assistantCitationContextKey`、`assistantCitationsShareSource`、`pruneCitationsForEnvironment`、`resolveAssistantCitationSourceStatus`。

### 2. 新增独立组件 `src/ui/AssistantCitation.tsx`

- `AssistantCitationCommentEditor`：基于 `nsh/base` `<Dialog>` 与多行 `<Input submitBehavior="submit">`，展示引用摘要、字数接近上限提示与超长错误（`role="alert"`，超过 8,000 禁用保存），支持 `Enter` 保存、`Shift+Enter` 换行、`Escape`/关闭按钮在有未保存改动时进入 `Discard your comment?`（`Discard` / `Keep editing`）确认状态，关闭后回调 `onRestoreFocus`。
- `PendingAssistantCitationBar`：T3 风格紧凑条（居中 `maxWidth: 736`），显示可点击来源 chip（`citation-chip-jump`）、评论徽章与原摘要副行、来源状态徽章（`Earlier page` / `Source changed` / `Source unavailable`）、编辑/添加评论按钮（`citation-chip-edit-comment`）、复制按钮（`citation-chip-copy`，仅在异步复制 Promise 成功后显示勾号反馈并清理定时器）、移除按钮（`citation-chip-remove`），并挂载 `AssistantCitationCommentEditor`。

### 3. 更新 `src/ui/Timeline.tsx`

- 新增可选 props：`onQuoteCitation`、`requestedCitation`、`onClearRequestedCitation`；完整保留既有 `onQuoteText`、`requestedItemId`、`onClearRequestedItem` 兼容。
- `AssistantMessageRow` 外层 `<View>` 绑定 `encodeAssistantCitationSourceTestId(envId, threadId, item.id)`（Web 映射为 `data-testid`），`quote-assistant-${id}` 优先产出完整 `AssistantCitation`（最高 8,000 字符，不再截断至 400），旧调用方无 `onQuoteCitation` 时仍回退 `onQuoteText({ text: ...slice(0, 400), author: "Assistant" })`。
- `readSelectedQuote()` 在存在 DOM `Range` 时要求起止端点位于同一 `assistant-source:` 节点且匹配当前环境与线程；支持通过 `document.createRange()` 读取渲染文本偏移以区分重复片段；跨消息或非 DOM 选区降级为无来源普通选区，不伪造 `messageId`。浮动引用条在有来源时展示 `Assistant` 徽章（`timeline-quote-source-badge`）。
- 新增 `requestedCitation` effect：按 `activation` 计数支持重复点击回跳；源消息已加载时滚动居中高亮 2.5s 并校验正文匹配（变动/不再是助手消息时显示可关闭警告横幅 `timeline-citation-notice`）；未加载且 `hasEarlierItems` 时自动调用 `loadEarlier(citation.messageId)`；不可用时显示降级警告且不崩溃。
- 切换 `timelineContext` 时重置 `selectionQuote`、`citationNotice`、`lastCitationKey`、`lastCitationCursorId`。完整保留 A37 `TimelineMinimap`、搜索/定位/分页锚点、A38 `TimelineMarkdown`/`HtmlPreviewDialog` 与 Escape 层级。

### 4. 更新 `src/ui/Workspace.tsx`

- 使用内存 `citationsByContext`（按 `[environmentId, threadId]` 键隔离）保存每线程引用及已保存评论；切线程时清空 `plainQuote`、`requestedCitation` 并关闭 `citationEditorOpen`，不删除离开线程的引用，切回时原样恢复；环境移除时通过 `pruneCitationsForEnvironment` 清理对应条目。
- 在 `<ApprovalBar>` 与 `<ChatComposer>` 之间挂载 `<PendingAssistantCitationBar>`，通过 `assistantCitationToPendingQuote` 将当前引用（含评论）同步给 `ChatComposer.pendingQuote`，通过 `clearActiveQuote` 同步处理两侧取消/发送清理。
- 全局 `Escape` 中断运行逻辑增加 `!citationEditorOpen()` 守卫，避免取消评论编辑时误中断运行。

### 5. 新增专属测试

- `src/ui/assistantCitations.test.ts`（5 项纯逻辑测试）：选择器与代理对安全（含 8,000 字符上限）、重复片段上下文消歧与平局拒绝、渲染态 Markdown 回退、`cgear-citation://v1/` 严格编解码与非法输入拒绝、评论校验/放弃判定/标签/`pendingQuote` 投影、`testID` 编解码/环境清理/来源状态判定。
- `src/ui/assistantCitations.fixture.tsx` + `src/ui/assistantCitations.test.tsx`（2 项无头 NSH UI 测试）：
  1. 完整 `Timeline` + `PendingAssistantCitationBar` + `ChatComposer` 联动：验证 A37 缩略导航与 A38 HTML 预览按钮共存；模拟 DOM 选区捕获重复片段精确 `prefix` 并显示来源徽章；打开评论编辑器验证放弃确认（`Discard prompt` -> `Keep editing` -> `Save`）、`Comment` 徽章与 `cgear-citation://v1/` 复制输出；验证回跳无错误；切线程 B 隔离且可独立引用、切回 A 恢复引用与评论；通过未修改的 `ChatComposer` 发送验证精确 `runSendMessage` 文本为 `> repeat token\n> Comment: Draft note\n\nFollow up` 且发送后自动清空引用；验证跨消息选区降级为无来源普通引用；验证 `Source unavailable` 与 `Source changed` 降级徽章和横幅提示。
  2. 真实 `Workspace` 接线：引用助手消息后同步展示 `assistant-citation-chip` 与 `composer-quote-preview`，编辑保存评论、跨线程切换隔离与恢复、从 `ChatComposer` 的 `composer-quote-dismiss` 清除时同步移除 `assistant-citation-chip`。

## 验证命令与结果

初跑发现 1 处 TS 收窄错误（`Workspace.tsx` 中 `nav.clipboard`）以及 2 处测试 mock 与 `rpcClient.ts` 协议不一致（`request.body` 为 JSON 字符串且回执需为 `{ receipt: { ..., status: "accepted" } }`），修复后复跑全部通过：

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/assistantCitations.test.ts`：`✓ 5 tests: 5 passed, 0 failed (10ms)`
- `nsh test src/ui/assistantCitations.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (670ms)`
- `nsh test src/ui/timelineMinimap.test.ts`：`✓ 7 tests: 7 passed, 0 failed (8ms)`
- `nsh test src/ui/timelineMinimap.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (681ms)`
- `nsh test src/ui/markdownExtensions.test.ts`：`✓ 6 tests: 6 passed, 0 failed (12ms)`
- `nsh test src/ui/markdownExtensions.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (359ms)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (472ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包或真实 Chromium 浏览器 E2E；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

1. **刷新/重启持久化（未实现）**：当前 `citationsByContext` 与评论仅保存在 `Workspace.tsx` 内存中，页面刷新、应用重启或 `stashDraft` 暂存均不保留结构化来源元数据（仅 `ChatComposer` 现有 `stashDraft` 会将 `pendingQuote` 展平为 `> ` 前缀文本）。持久化需协调者统一规划 `src/runtime/*` 草稿存储、`src/contracts.ts` 与 `schema.sql`。
2. **编辑器内联 citation chip 与消息流可点击引用卡片**：因本批禁止修改 `ChatComposer.tsx` 与共享契约，目前保留 `PendingAssistantCitationBar` 与 `ChatComposer` 原有 `composer-quote-preview` 并存，发送内容按上游纯文本格式输出 `> <quote>\n> Comment: <comment>`；合二为一的内联 chip 节点（`ComposerCitationNodeView`）、发送后 `UserMessageRow` 的可点击 `AssistantCitationEmbed` 卡片、服务端 `expandAssistantCitationsForProvider` 展开均依赖协调者变更 `ChatComposer.tsx`、`src/contracts.ts` 与服务端契约。
3. **评论编辑器“保存并发送”（`Save & Send`）与 `onClearQuote` 异步切线程竞态**：`ChatComposer.tsx` 当前未暴露编程式发送句柄，且 `onClearQuote: () => void` 不携带来源 `environmentId`/`threadId`。若用户在 Thread A 发起发送后、RPC 返回前切到 Thread B，`ChatComposer.clearComposer()` 回调会作用于当前活动线程 B。两者均需协调者调整 `ChatComposer` 接口。
4. **协议前缀差异**：本地序列化使用 `cgear-citation://v1/`（对齐 `cgear` 命名约定，区别于上游 `t3-citation://v1/`），待协调者敲定跨端统一协议后再接入持久化与服务端解析。
5. **真实 Chromium 实测与细分交互**：需在集成后用隔离 Chromium 验证真实 `TextView` DOM 节点 `data-testid` 选区归属与 `createRange` 偏移、`navigator.clipboard.writeText` 系统剪贴板写入、`citationEditorOpen` 与 `Timeline` 线程搜索同时打开时的 `Escape` 优先级、消息内精确文本区间高亮及 B33 `ProposedPlanCard` 展开定位（B33 尚未实现）。
6. **跨页历史与已删除消息**：`Timeline.tsx` 已接线 `requestedCitation` 的自动 `loadEarlier(messageId)` 与 `Source unavailable`/`Source changed` 提示，但无头测试尚未构造真实分页网络响应验证跨页加载后高亮落点。
7. **共享文档**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md` 与 `docs/t3/coverage.md` 由协调者统一维护，本批未修改。
