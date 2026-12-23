# 阶段 2：运行队列保存撤销、草稿恢复与失败保护、队列附件预览复用 A31 与 A33 发送提示（A32 第 1 批）

2026-12-23 主线补验（下文保留独立分支记录）。实际保存与撤销后按同一 runId 读取服务端原文。忘记环境时清理排队编辑存储，长度提示包括引用前缀。输入框测试按 Send message (Enter) 访问按钮。 隔离 Chromium 使用 `node .agents/skills/verify/scripts/drive.mjs --approval`，证据目录 `2026-12-23T13-03-59-213Z-7526f7da-47b1-4d73-b866-0801b66c297b`。

- 日期：2026-12-23
- 基线：`1c0d722`（独立工作树分支 `mmq/76747ef1`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L44`（A32 运行队列，兼顾 `#L45` A33 发送提示）
- 范围限制：仅修改 `src/ui/ChatComposer.tsx`，新增 `src/ui/composerQueue.ts`、`src/ui/composerQueue.test.ts`、`src/ui/composerQueue.fixture.tsx`、`src/ui/composerQueue.test.tsx` 与本记录 `docs/t3/audit/a32-batch1.md`。未修改 `Workspace.tsx`、`Timeline.tsx`、`ImagePreviewDialog.tsx`、引用接口、`.agents/skills/verify/*`、`src/runtime/*`、`src/contracts.ts`、`schema.sql`、`crates/*`、`composerDraftState.ts`、`composerAttachments.ts`、`primitives.tsx`、`icons.tsx`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，简称 `T`）：
  - `T/apps/web/src/components/chat/QueuedRunsControl.tsx`：长队列按 `QUEUE_VISIBLE_ROWS = 3` 折叠（前 2 行 + `Show all N queued` / `Show fewer`）；排队图片缩略图支持点击调用 `onImageExpand` 放大预览；顶部快捷促进/引导提示。
  - `T/apps/web/src/components/chat/useQueuedRunEdit.ts` 与 `queuedMessageEdit.ts`：队列编辑草稿持久化、运行离开队列时安全恢复（主草稿为空则自动移入，非空则不覆盖）、保存竞态（`saved-while-typing`）、失败保留与错误隔离。
  - `T/apps/web/src/components/chat/ComposerPromptLengthValidation.tsx` 与 `composerSubmission.ts`、`T/packages/contracts/src/chatAttachment.ts:14`：`PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000` 超长输入以 `role="alert"` 阻断发送并提示超出字符数。
- 本地基线 `1c0d722` 对照：
  - `crates/cgear-core/src/orchestrator.rs:6396-6520`（只读核对）：`OrchestrationCommand::RunEditQueued` 在 `attachments` 缺省（`None`）时保留原有 `run.attachments`，因此纯文本保存与撤销无需重传附件且不会丢失队列附件。
  - `src/ui/ChatComposer.tsx`：原有 `queuedEntries` 图片缩略图为不可点击 `<Image>`；`saveEditQueuedRun` 无撤销路径；运行离开队列时直接清空 `editingQueuedRunId` / `editingQueuedText` 导致未保存修改丢失；`busyQueuedRunId` 在切线程时直接清空，无法按上下文隔离并发队列操作；运行中 placeholder 固定写死 `"Queue a follow-up..."`，与 steer 模式不一致；`UiErrorBanner` 未设置 `role="alert"`。
  - `src/ui/composerIsolation.test.tsx:163`（A27 保护项）：切换线程离开再返回时，未脏改的 `queued-edit-input-q-t-shared` 必须保持关闭。
  - `src/ui/ImagePreviewDialog.tsx`（A31 保护项，零改动复用）：直接用于队列图片多图预览、缩放、重置、不可用告警与 `Escape` 回焦。
  - `src/ui/SettingsDialog.tsx:324-349`（只读核对）：现有快捷键风格为 `⌘/Ctrl+...`，`mod+shift+enter` 无任何冲突绑定。

## 改动内容

### 1. `src/ui/composerQueue.ts`（新建独立模块）

- **常量**：`QUEUE_VISIBLE_ROWS = 3`、`PROMPT_MAX_INPUT_CHARS = 120_000`（对齐上游 `739704f1`）、`PROMPT_WARN_INPUT_CHARS = 100_000`、`QUEUE_PROMOTE_SHORTCUT_LABEL = "⌘/Ctrl+Shift+Enter"`。
- **按注册表与上下文隔离的状态缓存与持久化**：
  - `getQueuedContextState(registry, contextKey)`（`WeakMap` 按 `registry` 实例隔离）：保存 `editingRunId`、`editingOriginalText`、`editingText`、`busyRunId`、`queueError`、`undoOffer`、`recoveryNotice`、`savedEditDrafts`、`hydrated`、`dirty`、`showAll`。
  - 独立存储键 `cgear.composer.queuedEdits.<contextKey>`（不改动 `composerDraftState.ts` 或 `src/runtime/storage.ts`）。
  - `parseQueuedEditDrafts` 严格校验结构并丢弃畸形或未产生实质修改的草稿；`persistQueuedEditDrafts` / `hydrateQueuedEditDrafts` 支持安全读写与空集清理。
- **纯逻辑函数**：
  - `queuedEditChanged`、`resolveQueuedEditDeparture`（`clean` / `moved-to-composer` / `draft-conflict`）、`appendRecoveredEditToDraft`。
  - `computeVisibleQueuedRows`：超过 `QUEUE_VISIBLE_ROWS` 时折叠为前 2 行并支持展开；若当前编辑行位于折叠区外则自动展开固定可见。
  - `buildQueuedImagePreviewItems`：复用 `isImageAttachment`（来自 `composerAttachments.ts`）与 `ImagePreviewItem`（来自 `ImagePreviewDialog.tsx`），过滤光栅图片并保留 `src: null` 以便 A31 对话框展示不可用告警。
  - `getPromptLengthValidation`：100,000 字符起提示接近上限，超过 120,000 字符返回 `level: "error"` 阻断发送。
  - `resolveComposerSendHint`：按 `running`、`effectiveRunningMode`、`supportsActiveSteering`、`hasAttachments`、`pendingImages`、`attachmentBlockReason`、`promptLengthError`、`queueHeld`、`queuedCount`、`canPromoteHead` 计算一致的 `placeholder`、`primaryAction`、`primaryLabel`、`modeHint` 与 `blockedReason`。

### 2. `src/ui/ChatComposer.tsx`

- **队列保存与撤销（Undo）**：
  - `saveEditQueuedRun` 在无实质修改时直接关闭并清理草稿；保存成功（`receipt.status === "accepted"`）记录当前上下文的 `undoOffer`（`previousText` → `savedText`），在 `composer-queued-strip` 内渲染 `role="status"` 的 `queued-edit-undo-banner`（`Undo` 与 `Dismiss`）。
  - `undoQueuedEdit` 调用 `registry.editQueuedRun(envId, threadId, runId, previousText)`（省略 `attachments`，由服务端保留现有附件）；若运行已离开队列则提示 `undo-unavailable`；若撤销请求失败则保留 `undoOffer` 与错误提示以便重试；成功或取消后自动清除对应 `undoOffer` 并恢复焦点至 `composer-input`。
- **草稿恢复、失败保护与上下文隔离**：
  - `busyQueuedByContext` 改为按上下文键隔离的 `Record<string, string | null>`；`queueError`、`queueUndoOffer`、`queueRecoveryNotice`、`queueSavedEditDrafts`、`queueShowAll` 全部按上下文镜像并隔离，后台队列请求成功或失败不再污染当前切换到的其他线程。
  - 编辑内容变更时即时写入 `cgear.composer.queuedEdits.<contextKey>`（IME 组合期间暂缓，组合结束时刷盘）；失败或拒绝时保持编辑器打开、保留草稿并在 `role="alert"` 的 `composer-queue-error` 中展示原因。
  - 切线程离开再返回或刷新重载后，**不自动弹出内联输入框**（保护 A27 `composerIsolation.test.tsx:163`），而是展示非侵入式 `queued-saved-draft-<runId>`（`Resume edit` / `Discard`）；点击行内编辑按钮也会优先恢复已有脏草稿而非覆盖。
  - 运行离开队列时（外部开始/取消/引导或重载后发现已出队脏草稿）：无脏改静默关闭；主输入框草稿为空时自动移入 `composer-input` 并提示 `moved-to-composer`；主输入框草稿非空时不覆盖，展示警告横幅并提供 `Append` / `Dismiss`（`draft-conflict`）。
  - `saveEditQueuedRun` 保留 `saved-while-typing` 竞态分支：若保存期间编辑文本发生变化（如程序化更新或 IME 提交），保留新文本、更新 `originalText` 与持久化草稿并提示重新审阅保存。
- **队列附件预览复用 A31**：
  - `imagePreviewState` 扩展为 `{ source: "composer" | "queued" }` 联合类型；队列中的光栅图片缩略图改为可点击 `<Button>`（`queued-preview-image-<runId>-<attId>`），点击直接复用 `ImagePreviewDialog` 支持多图计数、放大/缩小/重置、`Escape` 关闭与回焦至 `composer-input`；非图片附件维持只读芯片。
  - 若预览期间对应队列运行离开队列，`previewItems()` 变空，预览框自动安全关闭。
- **长队列折叠与 A33 键盘/运行时发送提示**：
  - 超过 3 条排队项默认折叠为前 2 条 + `queued-toggle-show-all` 切换按钮（`Show all N queued` / `Show fewer`）；正在编辑的行自动展开可见。
  - `composer-input` 在运行且支持引导时动态区分 `steer` / `queue` 的 `placeholder` 与 `composer-send-hint`；`steer` 模式下携带附件时提前提示 `"Steering only sends text. Switch to Queue to include attachments."`；编辑行内显示 `"Enter to save · Esc to cancel"`；操作期间行内展示 `Saving…` / `Working…`。
  - 新增不冲突快捷键 `mod+shift+enter`（仅在输入框聚焦且无 IME、无补全、无暂存菜单、无图片预览、未在编辑队列行时激活），直接启动或引导队首消息，并在队列标题与提示条统一展示 `⌘/Ctrl+Shift+Enter`。
  - `error()`、`uploadErrorBanner()`、`queueError()` 与超长输入 `composer-prompt-length-validation` 均包裹 `role="alert"`；超出 120,000 字符时立即禁用发送/引导/排队按钮并阻断提交。

### 3. 专属测试

- `src/ui/composerQueue.test.ts`：6 项单元测试，覆盖脏改判定、出队恢复与追加、长队列折叠与编辑行固定、持久化 schema 校验、按注册表/上下文隔离读写与清理、队列图片预览项过滤（含 `src: null`）、提示词长度告警与多模式发送提示。
- `src/ui/composerQueue.fixture.tsx` + `src/ui/composerQueue.test.tsx`：4 项无头 NSH UI 测试：
  1. 4 条排队折叠/展开、排队图片点击复用 A31 `ImagePreviewDialog`（多图计数/缩放 150%/切换复位 100%/`Escape` 关闭）、脏草稿切线程非侵入式恢复横幅、保存失败保留编辑与 `role="alert"` 错误、保存成功显示 Undo 横幅且不传 `attachments`、撤销失败保留横幅可重试、撤销成功恢复原文。
  2. 运行出队时保护非空主草稿并支持 `Append`；跨重载恢复持久化脏草稿并在主草稿为空时自动移入 `composer-input`。
  3. 运行态 A33 提示随 `Steer` / `Queue` 切换、`mod+shift+enter` 促进队首消息引导、`Steer` 模式下附加文件提前警告、超限（120,005 字符）显示 `role="alert"` 并禁用发送按钮。
  4. 后台保存失败与成功严格按上下文隔离（不泄露错误或 Undo 横幅至 `t-q-2`，切回 `t-q-1` 完整可见）。

## 验证命令与结果

- `nsh check`：`✓ No type errors in src`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- `nsh test src/ui/composerQueue.test.ts`：`✓ 6 tests: 6 passed, 0 failed (35ms)`
- `nsh test src/ui/composerQueue.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (1.4s)`
- 保护项回归（A27 / A28 / A30 / A31 / A34）：
  - `nsh test src/ui/composerIsolation.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.1s)`
  - `nsh test src/ui/composerCompletion.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.0s)`
  - `nsh test src/ui/composerStash.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (1.2s)`
  - `nsh test src/ui/composerImagePreview.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (633ms)`
  - `nsh test src/ui/composerAttachments.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.5s)`
  - `nsh test src/ui/modelPicker.test.tsx`：`✓ 1 test: 1 passed, 0 failed (555ms)`
- 初跑修正记录：扩容 UI 测试后首次运行发现 `Steer` 模式下附加文件时渲染的是更明确的 `blockedReason`（`"Steering only sends text. Switch to Queue to include attachments."`）而非 `modeHint`，且 `nsh/test` 断言禁用态使用 `app.enabled(...) === false`；已修正断言并将后台异步响应改为 fixture 内受控 deferred promise（与 `composerIsolation.fixture.tsx` 一致）后全量通过。
- 未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包、隔离 Chromium 驱动（`.agents/skills/verify`）或线上服务检查。

## 未覆盖项与剩余依赖

1. **共享契约与服务端上限**：`src/contracts.ts` 与 `crates/` 目前未导出/校验 `PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000`；本批仅在前端 `src/ui/composerQueue.ts` 对齐上游阈值并阻断发送，若需前后端一致约束请由协调者统一加入共享契约与服务端校验。
2. **A32 完整富编辑能力**：队列内联编辑当前仍为纯文本（保留原有附件）；在主 composer 中编辑排队消息的附件增删、引用/上下文芯片与模型覆盖需跨组件与契约协同。
3. **A33 剩余子项**：服务端额度限制窗口/重置时间、模型回退横幅与后续提示词建议订阅依赖服务端契约与运行时，不在本批纯 UI 范围内。
4. **队列编辑中 `saved-while-typing` 实机覆盖**：UI 中保存期间 `<Input>` 为禁用态以防止误改；`saved-while-typing` 分支主要保护程序化更新/IME 提交竞态，尚无真实宿主并发事件回归用例。
5. **浏览器与原生宿主实测**：`ImagePreviewDialog` 队列入口在 Chromium 中的点击/滚轮/焦点环、真实 `role="alert"` / `role="status"` 读屏播报、以及 `mod+shift+enter` 在各平台按键行为待隔离 Chromium / 原生宿主验收。
6. **共享文档同步**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md` 与路线图由协调者统一更新。

## 2026-12-24 排队消息与时间线去重

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/session-logic.ts` 603–608 和 817 行。上游按 queued_turn 和 pending 排除尚未投递的消息，也跳过乐观排队行。C-Gear 的消息没有 inputIntent，按关联 run 判断。

- 等待运行的人工输入只在编辑队列显示。取消且从未启动的输入隐藏。转引导后，原排队轮次取消，运行中轮次的 steer 消息保留。已启动后取消的历史、无 run 的分叉历史和独立 A24 返回通知保留。
- 时间线渲染、查找、缩略导航与折叠使用同一份过滤结果。剩余条数按已加载原始数据计算，翻页锚点使用首条可见消息。已加载的隐藏项不会触发反复翻页。
- 同屏挂载 Timeline 和 ChatComposer，修复前复现四条排队输入均出现在时间线，修复后验证出队、取消、转引导及同轮缩略导航。nsh check 和 nsh test 通过 473 项。全局 B01 服务端检索索引与历史落库保持原样。
- 隔离 Chromium 的 queue-only、queue-undo 和 delegation-cohort 均通过，验证排队时没有同 ID 的主时间线气泡，人工编辑与 A24 通知仍可用。
