# A56 文档附件 Web 上传入口与可靠性审计批次 1

## 2026-12-23 主线集成校正

复核 NSH 0.10.1 的 `src/.nsh/types/nsh/index.d.ts:225-235,262-275,440-450` 和 `globals.d.ts`，原生端可使用 `Picker.pickFiles` 和 `File.arrayBuffer()`。已启用 picker 能力，用 Linux 测试宿主验证二进制编码和取消，尚未操作实体桌面选择器。Web 继续按需读取。补充发送期间图片读取保护、文档回读 MIME 与文件名控制字符清理。Chromium 验证 PNG 与 CSV 混选、首次文档请求模拟 500、发送阻断、草稿保留、真实服务端重试及下载字节和类型一致。未实测真实服务商 CLI，Office 提取仍待完成。

## 独立分支原始记录

以下保留集成前的验证范围与当时结论。

- **日期**：2026-12-23
- **基线提交**：`233e687`
- **上游参考提交**：`/tmp/t3code@739704f1` (`739704f19f2800bba80974f4b0fb28f8ecee43d6`)
- **改动范围**：
  - `src/ui/composerAttachments.ts`（新增独立纯逻辑辅助模块）
  - `src/ui/ChatComposer.tsx`（接入混合文件选择、文档上传状态机、错误反馈、重试/移除与发送阻断）
  - `src/ui/composerAttachments.test.ts`（新增独立单元测试）
  - `src/ui/composerAttachments.fixture.tsx`（新增独立 UI fixture）
  - `src/ui/composerAttachments.test.tsx`（新增独立 UI 测试）
  - `docs/t3/audit/a56-batch1.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、`src/ui/primitives.tsx`、`src/ui/icons.tsx`、schema、路由与其他任务文件。

## 1. 参考依据

- **审计与前批记录**：
  - [`docs/t3/audit/review-runtime.md#L41`](review-runtime.md#L41)（A56 文档附件）
  - [`docs/t3/audit/a56-delivery.md`](a56-delivery.md)（服务端/适配器已对齐 `image/png`、`image/jpeg`、`image/gif`、`image/webp` 原生栅格图片边界；非图片文档须经持久化路径交付，无路径内联二进制将被适配器拒绝）
  - [`docs/t3/audit/delivery-matrix.md`](delivery-matrix.md)（阶段 1）
- **上游参考（`t3code@739704f1`）**：
  - `apps/web/src/components/chat/ComposerAttachmentStrip.tsx`（`ComposerAttachInput` 无 `accept` 过滤、`multiple`、挂载于 footer 外避免移动端失焦卸载丢 `change` 事件）
  - `apps/web/src/components/chat/composerAttachmentFiles.ts`（`classifyComposerAttachmentFile`、`composerFileAttachmentMimeType`；SVG/DNG 及非支持栅格图归入 `file`，未知 `image/*` 显式拒绝）
  - `apps/web/src/components/chat/useComposerAttachmentIntake.ts`（混合批次同步校验容量/空文件/大小限制，保留合法项并汇总拒绝原因）
  - `apps/web/src/lib/attachmentUploadState.ts`（按附件追踪 `uploading`/`ready`/`failed` 与发送前校验）
  - `packages/shared/src/image.ts`（`GENERIC_MIME_TYPES`，含 `video/mp2t` 防 `.ts` 误判；仅在空/通用 MIME 时按扩展名推断）
  - `packages/contracts/src/chatAttachment.ts`（`PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES`、`PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 100`）
- **本仓上传后端核对**：
  - `src/runtime/rpcClient.ts`（`uploadAttachment` -> `POST /api/attachments` JSON `{ name, mimeType, dataBase64 }`）
  - `crates/cgear-core/src/attachments.rs`（`MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024`、拒绝空载荷与超限载荷、返回无 `data_base64` 的持久化 `ChatAttachment`）
  - `crates/cgear-server/src/http_ws.rs`（`POST /api/attachments` body 上限 `36 MiB`）

## 2. 本批改动

1. **新增独立辅助模块 `src/ui/composerAttachments.ts`**：
   - 统一 `MAX_ATTACHMENT_BYTES`（镜像服务端 `25 MiB`）、`MAX_COMPOSER_ATTACHMENTS`（`100`）、`SUPPORTED_IMAGE_MIME_TYPES` 与 `GENERIC_MIME_TYPES`。
   - 新增 `classifyAttachmentFile`：仅 `image/png`、`image/jpeg`（含 `image/jpg`）、`image/gif`、`image/webp`（或空/通用 MIME 匹配 `.png/.jpg/.jpeg/.jfif/.gif/.webp`）归为 `"image"`；SVG、DNG、BMP、TIFF、AVIF、ICO、HEIC/HEIF、PSD 与所有文档/代码/压缩包/音视频归为 `"file"`；未知 `image/*` 返回 `"unsupported-image"` 并明确拒绝。
   - 新增 `resolveFileAttachmentMimeType` / `guessMimeTypeForName`：补齐 PDF、Office（`.docx`/`.doc`/`.pptx`/`.ppt`/`.xlsx`/`.xls`/`.odt`/`.ods`/`.odp`/`.rtf`/`.epub`）、文本/结构化数据（`.csv`/`.tsv`/`.yaml`/`.yml`/`.toml`/`.xml`/`.html`/`.css`/`.sql`）、源码（含 `video/mp2t` -> `text/typescript`）、归档及音视频 MIME；未知扩展名回退 `application/octet-stream`（不再误判为 `text/plain`）。
   - 新增 `sanitizeAttachmentName`：去除目录前缀、将 `\r`/`\n`/`\0` 替换为空格并保留 Unicode 文件名及扩展名。
   - 新增 `parseDataUrlBase64`：基于 `indexOf(",")` 的线性解析（避免对 25 MiB base64 执行回溯正则），校验非空载荷并估算解码字节数。
   - 新增 `validatePickedFile`、`formatAttachmentRejectionSummary`、`describeUploadFailure`（识别 HTTP `413` 与 `length limit exceeded`）、`attachmentSendBlockReason`、`failedDocumentUploadBanner`、`stripInlineBinary` 与 `attachmentStatusLabel`。
2. **更新 `src/ui/ChatComposer.tsx`**：
   - 在 `Workspace file` 页签新增 `Choose files` 按钮（`testID="composer-pick-files"`），复用 `openWebFilePicker` 创建无 `accept` 限制、`multiple = true` 的 `<input type="file">` 并挂载至 `document.body`；保留现有 `Workspace file` 手动路径输入、`Choose image` 按钮（收紧为 `image/png,image/jpeg,image/gif,image/webp`）、图片 data URL/base64 粘贴与剪贴板栅格图粘贴。
   - 支持单次混合选择（栅格图片 + 文档 + SVG/非原生图像 + 非法/空/超限文件）：同步校验并汇总拒绝原因，不丢弃同批合法项。
   - 接入既有 `props.registry.uploadAttachment` 上传机制与按附件状态表（`uploading` / `ready` / `failed`）：
     - 文档上传期间显示 `Uploading…`；成功后替换为服务端返回的 `ChatAttachment` 并移除 `dataBase64`。
     - 文档上传失败（断网、HTTP 500/413、空文件、读取失败、无连接环境等）**不静默发送、不以内联 `dataBase64` 降级**；附件条保留失败卡片（`alertCircle`、`Upload failed`、`Retry` 按钮与 `Remove <name>` 按钮），并显示独立 `composer-upload-error` 横幅（关闭附件面板后仍可见）。
     - `runAction("send" | "queue")` 发送前执行 `attachmentSendBlockReason`，在存在上传中文档、失败文档或异常内联文档时阻断 dispatch、保留草稿与附件并提示原因。
     - 重试源仅保存在内存 `pendingUploadSources`（绝不写入 `ChatAttachment`）；移除附件、发送成功或切换线程/环境时立即清理并递增代际计数防止竞态回填。
     - 通过 `lastUploadErrorMessage` / `lastSendBlockError` 精确清理上传相关错误，避免误清同批非法文件提示或无关错误。
   - 保留现有栅格图片预览/上传失败内联回退行为、暂存（`stashedDrafts` / `mod+s` / `localStorage`）与窄屏布局（附件面板改为 `flex-wrap` + `min-w-0 flex-1`，移除固定 `w-48` 溢出风险）。
   - 非栅格图（如 `data:image/svg+xml;base64,...`）经 `Image data URL / base64` 页签粘贴时也路由至文档上传路径，不走内联栅格图回退。
   - `hasImagePreview` 与 `attachmentImageSrc` 均收紧为仅支持原生栅格图片 MIME，避免 SVG/文档渲染破损 `<img>`。
   - 非 Web 宿主（无 `document.createElement`）点击选择文件时打开对应页签并给出明确提示文案。

## 3. 验证命令与结果

未修改任何 Rust crate，未运行 `cargo test`；按改动范围执行以下检查（均为隔离测试宿主与 mock HTTP，未接触线上服务或数据库）：

```bash
node scripts/check-repo.mjs
nsh check
nsh test src/ui/composerAttachments.test.ts
nsh test src/ui/composerAttachments.test.tsx
nsh test src/ui/ui.test.tsx
nsh test src/ui/logic.test.ts
```

结果：

- `node scripts/check-repo.mjs`：**PASS**（`5 structural checks, 0 violations`）
- `nsh check`：**PASS**（`No type errors in src`）
- `nsh test src/ui/composerAttachments.test.ts`：**PASS**（`4 passed, 0 failed`）
  - 栅格图片 / SVG / 非原生图片 / 文档 / 未知 `image/*` 分类
  - Office / PDF / YAML / CSV / `video/mp2t` `.ts` MIME 推断与控制字符/路径文件名清理
  - 空文件、25 MiB 上限、100 附件上限、拒绝摘要及 `parseDataUrlBase64`
  - 上传中/失败/内联文档阻断、栅格图与工作区路径可发、`413` 提示与状态标签
- `nsh test src/ui/composerAttachments.test.tsx`：**PASS**（`3 passed, 0 failed`）
  - 混合选择（PNG + 无 MIME PDF + `octet-stream` DOCX + SVG + 空 TXT + 26 MiB PDF）：验证 `accept=""` & `multiple=true`、4 合法项经 `POST /api/attachments` 上传且发送体无 `dataBase64`、2 非法项给出汇总提示
  - 窄屏 `390x760` 下文档上传失败（HTTP 500）：面板关闭后错误横幅仍可见、发送被阻断且草稿保留、重试成功后恢复发送且无内联二进制、再次失败后移除立即解除阻断、非 Web 回退提示及工作区路径添加正常
  - 窄屏 `390x760` 下运行中队列模式（`queueIfRunning: true`）：HTTP 413 失败文档阻断排队发送；移除后保留图片 data URL 粘贴并成功入队
- `nsh test src/ui/ui.test.tsx`：**PASS**（`1 passed, 0 failed`）
- `nsh test src/ui/logic.test.ts`：**PASS**（`6 passed, 0 failed`）

## 4. 未覆盖项与剩余依赖

### 原生 NSH 依赖
1. **原生文件选择器与二进制读取 API**：非 Web NSH 宿主缺乏 `document.createElement("input")` 与 `FileReader`，当前仅回退提示使用工作区路径或粘贴图片 data URL/base64。
2. **原生剪贴板非图片文件与拖拽上传（含文件夹）**：目前未接入跨平台文件拖拽与系统剪贴板文档文件粘贴（Web 端仍仅拦截栅格图片粘贴）。
3. **暂存草稿附件持久化（关联 A30）**：现有 `stashedDrafts` 仅持久化纯文本 `string[]`（`localStorage`），未扩展为带附件元数据与重传状态的对象。

### 服务端与共享契约依赖
1. **`GET /api/attachments/{id}` MIME 表不完整**：`crates/cgear-core/src/attachments.rs::mime_type_for_extension` 仍仅映射 `png`/`jpg`/`jpeg`/`gif`/`webp`/`svg`/`bmp`/`avif`/`pdf`/`json`/`md`/`txt`，其余（`.docx`/`.pptx`/`.xlsx`/`.csv`/`.yaml`/`.toml`/`.rs`/`.ts` 等）回读时仍返回 `application/octet-stream`（`POST /api/attachments` 已保留客户端传入 MIME）。
2. **服务端文件名控制字符清理**：`AttachmentStore::save_bytes` 的 `sanitize_display_name` 仅取 basename，未清洗 `\r`/`\n`/`\0`；直调 HTTP API 的客户端仍需服务端兜底。
3. **文档正文提取与 sidecar 缓存**：`.docx`/`.pptx`/`.xlsx` 等仍无服务端隔离提取、缓存失效与提取失败提示（参见 `docs/t3/audit/a56-delivery.md` 第 5 节）。
4. **上传能力协商与流式直传**：当前固定走 `POST /api/attachments` base64 JSON（无进度百分比、无 `/api/environment` 动态 `maxUploadBytes` 能力通告、无 `attachments.createUploadUrl` / `DELETE /api/attachments/{id}`）。
5. **共享常量位置**：`MAX_ATTACHMENT_BYTES`（`25 MiB`）当前在 `src/ui/composerAttachments.ts` 镜像服务端常量；如需单一权威来源建议由协调者统一放入契约或环境能力接口。
6. **远程/跨主机附件与 Antigravity `fs/read_text_file` 代理**：同 `docs/t3/audit/a56-delivery.md` 第 5 节第 2–4 项。
7. **真实浏览器与真实 provider CLI 端到端实测**：本批在隔离 NSH 测试宿主中以 mock picker 与 mock HTTP 完成，未启动线上服务、未触碰线上数据库，也未用真实 provider CLI 验证文档读取链路。
