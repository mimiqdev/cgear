# 阶段 2：多条图文与文档附件暂存、恢复合并、失效提示及切换隔离（A30 第 1 批）

## 2026-12-23 主线接线

已与 A34 集成。按上游 `739704f1` 的 `useComposerStash.ts` 和 `packages/client-runtime/src/state/attachments.ts` 先验证上传再取出。主线补充以下内容。

- `ClientRegistry.verifyAttachment` 通过认证请求头发送 HEAD，禁用缓存，5 秒超时。仅 404 或 410 判为缺失，短暂故障不会删除附件引用。服务端复用下载权限和路径校验，读取元数据并返回真实长度，不读取文件正文。过期项跳过并提示，尚无上游的重新附加占位行。
- 恢复同一条目时拦截重复点击。多行引用以发送时的 Markdown 引文格式一起保存，恢复时为可编辑正文。Workspace 在切线程或环境时仍会清空未暂存的引用。未实现终端、审批批注或 replyTo 等专用记录。
- 本版使用结构化记录，不迁移旧字符串暂存项。上线前应先保存旧暂存内容。
- Rust 附件筛选测试 7 项及 A18 HTTP 集成 4 项通过。NSH 暂存界面 4 项通过。隔离 Chromium 检查混合选择后的 CSV、PNG、草稿和输入焦点跨刷新恢复，并断言 HEAD 的长度和缓存策略。截图见 `mixed-stash.png`。未验证跨源部署、跨标签页冲突及物理输入法。

## 独立分支记录

- 日期：2026-12-23
- 基线：`021a7ab`（独立工作树分支 `mmq/93f39ac0`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L42`（A30 暂存）
- 范围限制：仅修改 `src/ui/ChatComposer.tsx`、`src/ui/composerDraftState.ts`、`src/ui/composerDraftState.test.ts`，新增专属测试 `src/ui/composerStash.fixture.tsx`、`src/ui/composerStash.test.tsx` 与本审计记录。未修改 `src/runtime/*`、`src/contracts.ts`、schema、`.agents/skills/verify/*`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、路线图或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/promptStashStore.ts:15-100,260-325`：`MAX_STASH_ENTRIES = 100`、`MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000`、`clearOrphanedPendingImages`、`partitionStashAttachments`，先持久化成功再清空输入器（写入失败保留原草稿），`takeEntry` 返回 `durable`。
  - `T/apps/web/src/components/chat/useComposerStash.ts:238-460,655-820`：拒绝在仍有图片准备中/文档上传中/上传失败/未上传文档时暂存；保留提示词前导缩进仅 `trimEnd()`；跨环境上传文件拒绝恢复；恢复前校验已上传附件，若校验期间切换线程/环境则中止恢复并保留条目；按 ID/路径/上传 ID/内联内容去重并受 100 附件上限约束；丢失、不可读、超限、失效与非持久删除/恢复均给出可读警告；恢复后聚焦输入器末尾。
  - `T/apps/web/src/components/chat/ComposerStashMenu.tsx:58-245`：`stashEntrySnippet`（无文本时摘要 `(1 file)` / `(1 image)` / `(N attachments)`）、图片缩略图预览（最多 3 张）、文件计数、`saving N image(s)…` 与 `N image(s) dropped` 提示、方向键上下循环高亮与滚动入视口、`Enter` 恢复、`Mod+Backspace` 删除、`Escape` 关闭并归还焦点至输入器、IME 组合期间抑制快捷键。
  - `T/apps/web/src/components/chat/ComposerStashBadge.tsx:1-66`：工具栏暂存按钮显示条目数量。
- 本地基线 `021a7ab` 与兼容约束：
  - `src/runtime/storage.ts:764-772`：忘记环境时按 `cgear.composer.{stash,history,selection}.${prefix}` 自动清理。本批沿用 `composerStorageKey("stash", contextKey)`，因此无需改动 `src/runtime/*` 即可继续享受环境清理与无冲突 JSON 数组键隔离。
  - `crates/cgear-server/src/http_ws.rs:1036-1105`：既有 `GET /api/attachments/{id}`（Axum `get` 自动响应 `HEAD`，返回 `200`/`404`）。
  - `.agents/skills/verify/scripts/composer.mjs:78-100`：保留 `Mod+S`（有内容暂存、空且仅 1 条直接恢复、空且多条展开面板）、`accessibilityLabel="Restore stashed draft: <snippet>"`、点击第一条后仍保持面板展开以支持连续点击第二条合并（`\n\n` 分隔）。
  - 按 `AGENTS.md` 当前 schema 策略，`parseComposerStashEntries` 仅解析结构化 `ComposerStashEntry[]`，不保留旧版纯字符串 `string[]` 读取垫片或迁移逻辑。

## 改动内容

### 1. `src/ui/composerDraftState.ts`

- **结构化暂存条目与常量**：新增 `ComposerStashEntry`、`StashedAttachment`（区分 `image` / `document` / `workspace-file`，以及 `uploaded` 与内联 `dataBase64`）、`StashNotice`、`PendingUploadSource`、`MAX_STASH_ENTRIES = 100`、`MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000`、`STASH_SNIPPET_MAX_CHARS = 90`。
- **严格解析与孤儿计数清理**：`parseComposerStashEntries` 校验条目与附件字段并丢弃畸形/空条目与旧 `string[]`；`clearOrphanedPendingImages` 在重开时清理残留 `pendingImageCount` 并写入 `unreadableImageNames` 提示。
- **预算与守卫辅助**：
  - `partitionStashAttachments`：已上传/工作区文件不占 base64 配额，内联图片按字符预算切分，超限记录入 `droppedImageNames`。
  - `canStashComposerAttachments`：图片准备中、任一附件上传中、任一附件失败、或非工作区/非光栅图文档仍处于未上传内联态时拒绝暂存并返回可读 `StashNotice`。
  - `toStashedAttachment`：映射工作区文件、已上传图片/文档与内联光栅图，拒绝失败/未就绪项。
  - `stashEntrySnippet` / `stashEntryMissingImageCount` / `stashEntryFileCount` / `stashEntryImageCount` / `hasUploadedStashAttachment`。
- **恢复合并与提示**：
  - `planStashRestore`：合并文本（保留 `entry.prompt` 前导缩进，非空时以 `\n\n` 追加），完整保留当前输入器中既有已就绪/上传中/失败附件；按 ID、工作区路径、上传 ID 与内联摘要去重；跳过已失效 `expiredAttachmentIds` 并受 `MAX_COMPOSER_ATTACHMENTS`（100）上限约束。
  - `formatStashRestoreNotice`：汇总超限丢弃、不可读、数量超限、服务端失效及存储非持久警告。
- **每上下文附件与暂存快照隔离**：`ComposerContextSnapshot` 新增 `attachments`、`attachmentStatuses`、`pendingUploadSources`、`pendingImages`、`attachmentGeneration`、`lastUploadErrorMessage`、`lastSendBlockError`、`attachError`、`stashNotice`，随 `ClientRegistry` 实例隔离。
- **可确认持久化的写入**：新增 `persistComposerStash`（异步等待 NSH `Storage.setItem`/`removeItem`）；新建暂存时 `commitOnFailure: false`（写入失败绝不清空输入器）；删除/恢复时 `commitOnFailure: true`（失败时发非持久警告）。`persistComposerList` 收窄为仅管理 `history`。

### 2. `src/ui/ChatComposer.tsx`

- **修复切换线程/环境丢失附件与上传状态问题**：
  - 移除切换上下文时清零 `attachments`、`attachmentStatuses`、`pendingUploadSources`、`pendingImages` 与递增全局 `attachmentContextGeneration` 的旧逻辑。
  - `uploadDocumentAttachment`、`stageDocumentAttachment`、`addImageAttachment`、`addImageFiles`、`addPickedFiles`、`openFilePicker`、`removeAttachment` 与 `trackImages` 全部绑定到发起时的 `(originKey, originEnvId, snapshot.attachmentGeneration)`：切换期间在途上传完成或失败仅回写原上下文快照，绝不串台污染当前线程/环境；切回原线程后立即恢复就绪/上传中/失败芯片、错误横幅与可用 `Retry upload` 按钮。
  - `clearComposer` 在异步发送完成（即使已切走）时直接清理目标 `originKey` 快照中的附件与状态。
  - 重试成功或移除最后一条失败附件后，自动清理过期的 `"Retry or remove failed uploads before stashing this prompt."` 提示。
- **多条图文与文档暂存/恢复流程**：
  - `stashDraft` 支持仅附件暂存与文本+混合附件暂存；拒绝暂存正在准备/上传中/失败/未上传文档；按快照去重防重入；先持久化成功再清空输入器（若持久化期间继续输入新草稿或变动附件，不覆盖新内容）；超限丢弃图片记录警告提示。
  - `restoreStashedDraft`：拦截残留 `pendingImageCount` 与跨环境已上传附件（`Other env`）；对当前环境已上传附件通过 `HEAD /api/attachments/{id}`（经 `registry.attachmentUrl`，5s 超时，仅 `404`/`410` 视为失效，`401`/`405`/`5xx`/网络错误视为未知以避免离线误判）校验；校验期间若切换线程或环境则中止并保留原条目；恢复后同步 `activeRowSetDraft`（保障 A28 光标推断准确）并通过 `focusComposerAtEnd` 恢复焦点与末尾选区。
  - 保留 `composer.mjs` 契约：多条恢复时点击某条后若仍有剩余条目则保持面板打开，归零或 `Escape` / 关闭按钮 / 键入新文本时关闭。
- **抽屉 UI、提示横幅与键盘交互**：
  - 工具栏 `composer-stash-draft` 增加数量计数 `composer-stash-count`。
  - 输入框上方新增可关闭的 `composer-stash-notice` 横幅（区分 `info` / `warning` / `error`），关闭后归还焦点至输入器。
  - `composer-stashed-drafts` 抽屉改用 `<Scroll style={{ maxHeight: 192 }}>` 垂直条目列表，展示摘要、缩略图（最多 3 张，兼容内联与已上传图片）、文件数、`saving …`、`N image(s) dropped`、`Other env` 标记、选中态 `accessibilityState={{ selected }}` 与删除按钮。
  - `Stash current` 在文本、附件或图片准备中非空时可见；无条目打开时显示 `"Nothing stashed yet."`。
  - 键盘：`up`/`down` 循环高亮并双向滚动入视口，`enter` 恢复高亮条目，`mod+backspace` 删除高亮条目，`escape` 关闭并归还焦点至 `composerInput`。
  - 与 **A27 / A28** 兼容：全部键绑定与历史导航在 `imeComposing()` 时拦截；`activeTrigger()` 激活时自动收起暂存面板把按键交给 A28 补全；打开暂存面板时关闭补全菜单；面板有条目时历史 `ArrowUp`/`ArrowDown` 让位。

### 3. 专属测试

- 更新 `src/ui/composerDraftState.test.ts`（15 项）：适配结构化快照隔离测试，新增严格解析/旧字符串拒绝/孤儿 `pendingImageCount` 清理、base64 预算切分、暂存守卫、摘要文案、`planStashRestore` 合并/保留上传中与失败附件/去重/失效/容量上限、`formatStashRestoreNotice`、`toStashedAttachment` 与 `persistComposerStash` 往返测试。
- 新增 `src/ui/composerStash.fixture.tsx` + `src/ui/composerStash.test.tsx`（3 项无头 NSH UI 测试）：
  1. 多条图文+文档+工作区文件暂存、仅附件暂存、文本与附件合并恢复、连续恢复不丢既有草稿与附件、冷重开恢复结构化条目。
  2. `env-alpha/t-shared` 上传挂起时拒绝暂存并保留草稿；切至 `env-beta/t-shared`（同 `threadId`）验证完全隔离；在 `beta` 期间拒绝 `alpha` 上传验证无串台；切回 `alpha` 验证失败芯片、错误横幅与重试按钮完整保留；失败态拒绝暂存；重试成功后提示清除且暂存成功。
  3. `dropped` 图片与 `Other env` 标记、跨环境恢复拒绝、`HEAD` 校验期间切换线程中止恢复、服务端 `404` 失效附件跳过与警告、`Escape` 归还焦点后 `mod+s` 重开、`ArrowDown`/`Enter` 恢复与 `Mod+Backspace` 删除。

## 验证命令与结果

- 初跑发现并修复的真实问题：
  1. `composerStash.test.tsx` 实测发现：从工具栏点击 `composer-stash-draft` 打开抽屉后按 `Escape` 未将焦点归还至 `composer-input`（因点击按钮使 `composerFocusWithin` 变为 `false`）。已修复 `closeStashPanel(true)` 统一归还焦点至 `composerInput`。
  2. 测试中发现重试成功或移除最后一条失败附件后，之前因拒绝暂存留下的 `"Retry or remove failed uploads..."` 提示仍残留，已在 `ChatComposer.tsx` 同步自动清除。
  3. 测试 fixture/断言修正：Test 3 `setupReopen` 未配对环境即调用 `seedStores`、Test 2 在点完 `composer-stash-notice-dismiss`/`st-resolve-upload` 后用输入确认焦点、Test 3 校验失效 `expired.pdf` 时区分芯片（`label:Remove expired.pdf` 为 `false`）与警告文案。
- 复跑（全部通过）：
  - `nsh check`：`✓ No type errors in src`
  - `nsh test src/ui/composerStash.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (942ms)`
  - `nsh test src/ui/composerDraftState.test.ts`：`✓ 15 tests: 15 passed, 0 failed (35ms)`
  - `nsh test src/ui/composerIsolation.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (968ms)`
  - `nsh test src/ui/composerAttachments.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.6s)`
  - `nsh test src/ui/composerAttachments.test.ts`：`✓ 4 tests: 4 passed, 0 failed (33ms)`
  - `nsh test src/ui/composerCompletion.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.0s)`
  - `nsh test src/ui/composerCompletion.test.ts`：`✓ 5 tests: 5 passed, 0 failed (9ms)`
  - `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (442ms)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包、线上服务或隔离 Chromium `drive.mjs --composer` 实测。

## 未覆盖项与剩余依赖

1. **轻量级附件校验接口（跨范围依赖：`crates/cgear-server` / `src/runtime`）**：当前 `ChatComposer.tsx` 复用 `registry.attachmentUrl` + `globalThis.fetch(..., { method: "HEAD" })` 校验已上传附件；而 `crates/cgear-server/src/http_ws.rs:1062` 的 `get_attachment` 对 `HEAD` 仍会调用 `store.read` 将整个文件读入内存。建议协调者后续补齐仅做 stat 的 `HEAD` 分支及 `registry.verifyAttachment(environmentId, attachmentId)` 方法，避免大文件校验开销与 UI 层直调 `fetch`。
2. **`pendingQuote` 与其他上下文记录的暂存/隔离**：`Workspace.tsx` 的 `pendingQuote` 仍未按 `(environmentId, threadId)` 隔离或随暂存保存；上游的终端上下文、审阅批注、预览标注、`replyTo` 与环境/线程引用记录暂未接入（C-Gear 尚未有对应完整编辑器节点/契约）。
3. **浏览器 E2E 与物理输入法验收**：无头 `nsh/test` 无法覆盖真实 Web `pointerdown` 外部点击收起抽屉、真实浏览器 `HEAD` 跨域/CORS、缩略图渲染与真实中文输入法组合期间抑制 `mod+s`/方向键/Enter/Backspace；待协调者集成后运行 `node .agents/skills/verify/scripts/drive.mjs --composer` 并补充图文暂存实测。
4. **跨标签页编码锁与实时同步**：上游依赖 Web Locks + `BroadcastChannel` + `storage` 事件协调多标签页压缩状态；本批仅在重开解析时通过 `clearOrphanedPendingImages` 恢复孤儿状态，未做跨标签页实时同步。
5. **共享审计文档更新**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md` 由协调者统一维护，本批未改动。
