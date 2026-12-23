# 阶段 2：图片上传失败可见、重试、保留与独立可缩放预览组件（A31 第 1 批）

2026-12-23 主线集成补验（以下保留分支记录）。图片上传失败后阻止发送，保留草稿和缩略图。预览缩放至 150% 后复位，Escape 回焦，重试上传成功。标注、手势缩放反馈及真实系统剪贴板待验收。 使用隔离 Chromium 和模拟 Pi，运行 `node .agents/skills/verify/scripts/drive.mjs --composer`，证据目录 `2026-12-23T12-54-04-269Z-15a0987d-a064-45d7-999f-cf14b8fa23cd`。

- 日期：2026-12-23
- 基线：`baba9d1`（独立工作树分支 `mmq/e10e79d0`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L43`（A31 图片）
- 范围限制：仅修改 `src/ui/ChatComposer.tsx`、`src/ui/composerAttachments.ts`、`src/ui/composerAttachments.test.ts`，新增 `src/ui/ImagePreviewDialog.tsx`、`src/ui/imagePreview.test.ts`、`src/ui/composerImagePreview.fixture.tsx`、`src/ui/composerImagePreview.test.tsx` 与本记录 `docs/t3/audit/a31-batch1.md`。未修改 `src/ui/Timeline.tsx`、`src/runtime/*`、`.agents/skills/verify/*`、`src/contracts.ts`、`schema.sql`、`crates/*`、`src/ui/icons.tsx`、`src/ui/composerDraftState.ts`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，简称 `T`）：
  - `T/apps/web/src/components/chat/ComposerAttachmentStrip.tsx`：图片缩略图支持点击放大预览；上传中显示进度文案；失败时保留缩略图并展示重试按钮与失败原因，移除按钮始终可用。
  - `T/apps/web/src/components/chat/ExpandedImageDialog.tsx`：独立图片预览对话框，显示文件名与多图计数 `(i+1/N)`、复制与关闭控制、前/后切换、不可用降级告警、Escape 关闭与焦点归还。
  - `T/apps/web/src/components/chat/ExpandedImagePreview.tsx`：预览项数据结构与多图索引管理。
  - `T/apps/web/src/components/chat/ZoomableImage.tsx`：1×–8× 缩放、1.5× 步进、光栅图不放大超过自然尺寸而 SVG 可按视口缩放、`+/-`/`0` 快捷键缩放与重置、窗口尺寸变化时自动重置至适应视口。
  - `T/apps/web/src/lib/attachmentUploadState.ts` / `T/apps/web/src/lib/attachmentUploadQueue.ts`：统一跟踪图片与文档的上传状态（`uploading` / `ready` / `failed`）并保留失败项供重试。
- 本地基线 `baba9d1` 对照：
  - `src/ui/ChatComposer.tsx`（旧 `persistImageAttachment`）：此前图片上传失败会被 `catch {}` 静默吞掉并回退为 `{ status: "ready", source: "inline-image" }`，无错误横幅、无失败标签、无重试按钮；且上传期间缩略图不可见。
  - `src/ui/composerAttachments.ts`：`attachmentSendBlockReason` 此前对光栅图直接 `continue`，未阻断 `failed` 图片发送；`failedDocumentUploadBanner` 仅覆盖文档。
  - `src/ui/Timeline.tsx:1576-1621`（只读对照，未改动）：既有固定 720×500 图片预览 Dialog，无缩放、重置、多图切换与失败降级。
  - `src/ui/composerDraftState.ts:437-458`（只读对照，未改动）：A30 `canStashComposerAttachments` 已对所有附件统一检查 `uploading` / `failed` 状态，因此将图片失败状态如实写入 `attachmentStatuses` 可直接复用 A30 的拒存守卫。

## 改动内容

### 1. `src/ui/composerAttachments.ts`

- 新增 `isImageAttachment(attachment)`（排除带 `filePath` 的工作区文件，识别支持的光栅图片 MIME）。
- 调整 `attachmentSendBlockReason`：在保持断开连接下 `{ status: "ready", source: "inline-image" }` 与无状态光栅图可发送（兼容既有 `composerAttachments.test.ts`）的同时，对所有非工作区附件（含光栅图与文档）阻断 `status === "failed"` 发送，并按单数/纯图片/纯文档/混合附件给出准确提示文案。
- 保留既有 `failedDocumentUploadBanner` 签名与语义不变，新增 `failedUploadBanner(attachments, statuses)` 统一汇总失败图片与失败文档，供输入框错误横幅使用。

### 2. `src/ui/ImagePreviewDialog.tsx`（新建独立组件）

- 导出纯逻辑辅助函数与常量：`IMAGE_PREVIEW_MIN_ZOOM = 1`、`IMAGE_PREVIEW_MAX_ZOOM = 8`、`IMAGE_PREVIEW_ZOOM_STEP = 1.5`、`clampPreviewZoom`、`stepPreviewZoom`、`formatPreviewZoomPercent`、`navigatePreviewIndex`、`computeFittedImageSize`（光栅图不超过自然像素尺寸，SVG 可按视口缩放）。
- 组件基于 `nsh/base` `<Dialog>`（`role="dialog"`、`closeOnEscape`、`closeOnBackdropPress`、`autoFocus`）与 `<Scroll>`（`minimumZoomScale`、`maximumZoomScale`、`zoomScale`、`zoomable`、`centerContent`、`style={{ width, height }}` 显式数值尺寸以符合 `dialog-flex-scroll-height` 规则）：
  - 顶部栏展示文件名、多图计数 `(i+1/N)`、MIME 与体积、上一张/下一张按钮、缩小/百分比读数/放大/重置按钮、复制图片按钮（调用 `Clipboard.writeImage(src)`，含 `copied`/`failed` 反馈）与关闭按钮。
  - 键盘快捷键（`keymap.bind`，`overFocused: true`，仅在打开期间绑定，优先级高于下层 A28/A30）：`escape` 关闭并回调 `onRestoreFocus`、`plus`/`shift+plus` 放大、`minus` 缩小、`0` 重置至 `100%`、`left`/`right` 切换多图并重置缩放。
  - 每次打开、切换图片或容器尺寸变化时重置 `zoom`、`failedSrc`、`naturalSize`、`copyState` 与 `Scroll` 偏移/缩放。
  - `src === null` 或 `onError` 时渲染 `role="alert"` 的不可用提示（`image-preview-error`），禁用缩放与复制按钮，保留关闭与多图切换。
  - 单次关闭守卫避免 `onCancel` 与 `onOpenChange` 重复触发 `onClose` / `onRestoreFocus`。

### 3. `src/ui/ChatComposer.tsx`

- **统一上传状态与失败可见/重试/保留**：
  - 移除静默吞错的 `persistImageAttachment`，将 `uploadDocumentAttachment` 泛化为 `uploadPendingAttachment`，并提取 `clearResolvedUploadErrors(originKey)` 与 `stageImageAttachment(originKey, envId, attachment)`。
  - 已连接环境下添加图片（粘贴 data URL/base64、文件选择器、剪贴板粘贴）立即渲染带本地 `data:` 缩略图与 `Uploading…` 的占位芯片并记录 `pendingUploadSources`；上传成功替换服务端返回附件并剥离内联 `dataBase64`；上传失败如实标记 `{ status: "failed", reason }`，保留缩略图、内联字节与重试源，在芯片上显示红色边框、`alertCircle`、`Upload failed`、`Retry upload for <name>` 与 `Remove <name>`。
  - `uploadErrorBanner` 改用 `failedUploadBanner`，失败横幅 `composer-upload-error` 位于附件面板之外，关闭面板或切换线程后仍按上下文快照保留。
  - 重试成功或移除最后一项失败附件后，自动清理对应的 `lastUploadErrorMessage`、`lastSendBlockError` 与 A30 拒存提示。
  - 断开连接（`envId === null`）时维持 `{ status: "ready", source: "inline-image" }` 回退。
- **预览接入与上下文隔离**：
  - 新增 `imagePreviewState`（按 `{ contextKey, index }` 跟踪），切换线程/环境时自动收起预览。
  - 图片附件缩略图包在 `<Button accessibilityLabel="Preview <name>" testID="composer-preview-image-<id>">` 中，即使处于上传失败态也可打开本地预览、缩放、重置并以 `Escape` 关闭后恢复焦点至 `composer-input`。
  - 保持 A30 混合暂存、A34 `ModelPicker` 选项与 A28 补全/键盘/IME 行为不变。

### 4. 专属测试

- `src/ui/composerAttachments.test.ts`：新增 1 项单元测试覆盖 `isImageAttachment`、单图/多图/混合失败发送阻断、统一横幅与断连内联图可发送性。
- `src/ui/imagePreview.test.ts`：新增 2 项单元测试覆盖缩放钳制/步进/百分比格式化、适应尺寸计算（光栅/SVG/未知尺寸）与多图索引环绕。
- `src/ui/composerImagePreview.fixture.tsx` + `src/ui/composerImagePreview.test.tsx`：新增 2 项无头 NSH UI 测试：
  1. 图片上传失败可见、关闭附件面板后仍可见、拒存（A30）与拒发并保留草稿、切线程隔离与切回保留、失败态本地预览+按钮缩放/重置+键盘 `plus`/`minus`/`shift+plus`/`0`+`escape` 关闭且无需额外点击直接 `mod+s` 验证焦点回到 `composer-input`、重试成功后清理横幅/提示并剥离 `dataBase64` 正常发送。
  2. 窄屏（390×760）双图预览计数、放大后切换下一张自动重置至 `100%`、`left` 方向键返回、关闭按钮收起、独立 `ImagePreviewDialog` 在 `src: null` 时展示不可用告警且可切换至有效图后 `escape` 关闭。

## NSH 0.10.1 源码核对与 DELAY 证据

核对版本：`nsh 0.10.1 (b799cb0)`（只读查阅 `src/.nsh/types/nsh/*.d.ts` 与 `~/.nsh/runtime/web/nsh.js`）。

1. **`<Scroll>` 缺少缩放变化回调（建议列入 DELAY · A31 手势缩放同步）**
   - 证据：`src/.nsh/types/nsh/types.d.ts:1249-1275`（`ScrollHostProps` 提供 `minimumZoomScale`、`maximumZoomScale`、`zoomScale`、`zoomable`、`centerContent`，但无 `onZoom`/`onZoomChange`）；`~/.nsh/runtime/web/nsh.js:7517-7531`（`wheelZoom` 直接更新 `el._zoom`，不向 JS 派发缩放事件）。
   - 影响：工具栏按钮与键盘 `+/-`/`0` 能与百分比读数及重置按钮保持同步；用户通过 Ctrl+滚轮或捏合手势缩放时，JS 侧无法获知当前倍率以更新读数或启用重置按钮。
   - 建议框架修复：为 `ScrollHostProps` 增加 `onZoom?: (e: { scale: number }) => void`（或 `onZoomEnd`）。
   - 复测条件：NSH 暴露缩放事件后，验证 Ctrl+滚轮/捏合后百分比与重置按钮实时同步。

2. **`nsh/base` `<ButtonProps>` 无 `ref` 且 `nsh/test` 无焦点元素查询（建议列入 DELAY · A31 精确回焦）**
   - 证据：`src/.nsh/types/nsh/base.d.ts:3018-3056`（`ButtonProps` 未声明 `ref?: ViewRef`）；`~/.nsh/runtime/web/nsh.js:9762-9764`（modal `dismiss` 通过内部 `el._restoreFocus` 恢复焦点）；`src/.nsh/types/nsh/test.d.ts` 无 `app.focused()` 查询接口。
   - 影响：从图片缩略图 `<Button>` 打开预览关闭时，应用层无法显式对原触发按钮调用 `.focus()`，当前在 `ChatComposer` 中显式回焦至 `composerInput` 并在无头测试中以 `escape` 后直接 `mod+s` 功能性验证。
   - 建议框架修复：为 `ButtonProps` 补齐 `ref?: ViewRef`，并在 `nsh/test` 增加 `focused()` 查询。
   - 复测条件：接口可用后，在桌面/Web 与无头测试分别核对按钮触发打开再 `Escape` 关闭时的精确焦点归属。

3. **图片标注导出与剪贴板图像字节无头验证受限（建议列入 DELAY · A31 标注与快照复制验收）**
   - 证据：`src/.nsh/types/nsh/index.d.ts:1050-1056`（`OffscreenCanvas.convertToBlob` 在 `nsh test` 无头运行时拒绝 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`，且非 PNG `type` 固定编码为 PNG）；`src/.nsh/types/nsh/index.d.ts:378`（`Clipboard.writeImage(src)` 可用）；`src/.nsh/types/nsh/test.d.ts:704-707`（无头测试仅提供 `clipboard()` 与 `clipboardItem()` 文本/HTML 读取，无图像读取断言）。
   - 影响：本批已接入 `Clipboard.writeImage` 并在失败时提示，但无头 `nsh test` 无法验证实际写入的图像字节，也无法在无头中验收图上标注渲染导出。
   - 建议框架修复：为 `nsh/test` 提供图像剪贴板读取与 `OffscreenCanvas` 光栅导出支持（或明确文档化仅走浏览器/原生宿主验收）。
   - 复测条件：待宿主测试能力补齐或由协调者在 Chromium/原生宿主执行快照复制与标注保存验证。

## 验证命令与结果

- 初跑发现并修复：
  1. `nsh check` 报错：`Bounds` 在 NSH 中为 `bounds.size.width` 而非 `bounds.width`，已修正并增加正数有限值守卫避免瞬时 0 宽帧缩小视口。
  2. `composerImagePreview.test.tsx` 首跑因在 `app.press("id:composer-send")`（移走输入框焦点）后直接按 `mod+s` 导致未触发暂存拒存。已将 `mod+s` 拒存验证置于 `app.type` 之后、先关闭提示再点 `composer-send`，随后打开预览并按 `escape` 后不点击任何控件直接按 `mod+s` 严格验证焦点归还至 `composer-input`。
- 复跑结果（全部通过）：
  - `nsh check`：`✓ No type errors in src`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
  - `nsh test src/ui/imagePreview.test.ts`：`✓ 2 tests: 2 passed, 0 failed (33ms)`
  - `nsh test src/ui/composerAttachments.test.ts`：`✓ 5 tests: 5 passed, 0 failed (35ms)`
  - `nsh test src/ui/composerImagePreview.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (624ms)`
  - `nsh test src/ui/composerAttachments.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.2s)`
  - `nsh test src/ui/composerStash.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (1.1s)`（A30 混合暂存回归通过）
  - `nsh test src/ui/composerCompletion.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.0s)`（A28 补全与键盘回归通过）
  - `nsh test src/ui/composerIsolation.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.1s)`（A27 隔离回归通过）
  - `nsh test src/ui/modelPicker.test.tsx`：`✓ 1 test: 1 passed, 0 failed (730ms)`（A34 模型选项回归通过）
- 未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包、隔离 Chromium 驱动（`.agents/skills/verify`）或线上服务检查。

## 未覆盖项与剩余依赖

1. **图上标注与保存替换原图（上游 `ImageAnnotationOverlay.tsx`）**：本批聚焦上传失败可见/重试/保留与独立预览缩放/重置/Esc/焦点恢复；交互式绘制（画笔/箭头/文字/擦除/颜色/撤销/保存替换字节）留待后续批次并需真实浏览器/原生宿主验证。
2. **其他入口复用 `ImagePreviewDialog`**：`src/ui/Timeline.tsx` 的消息图片预览与 `ChatComposer.tsx` 排队项缩略图（A32）本批未改，待协调者安排后续批次统一替换接入。
3. **浏览器与原生宿主实测**：真实剪贴板 Ctrl+V 粘贴图片字节、真实 `Clipboard.writeImage` 跨应用粘贴、Ctrl+滚轮/触控板捏合缩放与 Tab 焦点环/鼠标点击外部遮罩关闭待隔离 Chromium 或原生宿主验证。
4. **共享文档同步**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md` 与 `docs/t3/coverage.md`（含上述 DELAY 记录）由协调者统一更新。

## 2026-12-24 图片预览焦点更正

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/chat/ExpandedImageDialog.tsx` 150–160 行。NSH 0.10.1 的 ButtonProps 继承 ComponentHostProps 的 ref。Web 宿主 `~/.nsh/runtime/web/nsh.js` 9762 行会自行恢复仍连接的打开元素。此前关于 Web 无法恢复焦点的结论有误。Chromium focusin 记录显示关闭后缩略图先得到焦点，随即被应用的 composerInput.focus() 覆盖。

移除强制聚焦及空回调。浏览器驱动用键盘从上传失败图片的缩略图打开预览，缩放、重置、Escape 后断言 document.activeElement 严格等于打开按钮。隔离 drive.mjs --composer 25 项通过。nsh check、composerImagePreview 2 项和 composerQueue 8 项通过。无头点击不会模拟浏览器键盘聚焦，原生窗口的焦点恢复仍待实测。

## 2026-12-24 Ctrl+滚轮缩放

对照 T3 Code `739704f1` 的 `apps/web/src/components/chat/ZoomableImage.tsx` 172–187 行。通过 NSH Scroll 的 onScroll.zoomScale 跟踪手势。使用 0.10.1 和独立安装的 0.11.0（02c8f4f）分别打包并运行 drive.mjs --composer。两次均通过 image-wheel，Ctrl+滚轮放大至 125%，点击复位后百分比回到 100% 且复位按钮禁用。物理设备捏合待验。
