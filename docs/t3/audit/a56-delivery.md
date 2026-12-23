# A56 文档附件服务商交付审计与修复记录

- **日期**：2026-12-23
- **上游参考提交**：`/tmp/t3code@739704f1` (`739704f19f2800bba80974f4b0fb28f8ecee43d6`)
- **修复范围**：`crates/cgear-core/src/attachments.rs`、`crates/cgear-core/src/effect_worker.rs`、`crates/cgear-provider-codex`、`crates/cgear-provider-pi`、`crates/cgear-provider-antigravity` 及对应测试
- **未改动范围**：`crates/cgear-contracts`、`crates/cgear-server`、`src/`（需协调者排期的跨模块项见文末）

## 1. 上游参考核对（`t3code@739704f1`）

| 模块 | 关键行为 |
| --- | --- |
| `packages/provider-core/src/server/attachmentPrompt.ts` | `isProviderNativeImageAttachment` 仅认 `PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES`（`image/gif`、`image/jpeg`、`image/png`、`image/webp`）；`providerMessageTextWithAttachmentPaths` 为所有附件追加保存路径（若存在 `extracted` sidecar 一并注明），路径缺失时明确写 `is unavailable: could not resolve a saved path`。 |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts` (`toCodexInput`, 4760–4833) | 文本提示带附件保存路径（及可选 sidecar 提取路径）；原生 `input` 项仅发送支持的栅格图片与满足预算/能力的 `localAudio`；无通用 base64 文档块。 |
| `apps/server/src/orchestration-v2/Adapters/AntigravityAcpSupport.ts` (`buildAntigravityPrompt`, 452–605) | 严格按 `agentCapabilities.promptCapabilities` 门控：`image` 需 `promptCapabilities.image === true`（单图 ≤ 10 MiB、内联媒体总计 ≤ 30 MiB）；`application/pdf` 在 `embeddedContext === true` 下发 `resource_link`（不读取原始二进制）；文本/代码文件在 `embeddedContext === true`、≤ 1 MiB 且可按 UTF-8 / UTF-16LE / UTF-16BE 严格解码且不含 `\0` 时发 `resource`，否则保持仅路径；总预算 50 MiB；无效/不可读路径返回错误。 |
| `apps/server/src/provider/DocumentText.ts` & `apps/server/src/attachmentPaths.ts` | 为 `.docx` / `.pptx` / `.xlsx` 维护版本化 sidecar 文本提取缓存（子进程隔离，16 MiB 上限）。本批未引入。 |

## 2. 本仓修复前缺陷（静默丢失实证）

1. **`crates/cgear-core/src/attachments.rs` — `hydrate_attachments`**：
   - 磁盘附件（`data_base64: None, file_path: None`）经 `hydrate_attachments` 后只填 `data_base64 = Some(...)`，**始终保持 `file_path: None`**。
   - 即使是大体积 PDF/二进制文档也会整包读入内存并 base64 编码，而没有任何适配器消费非图片 `data_base64`。
   - 当文件缺失、ID 非法、读取失败或符号链接逃逸时，`hydrate_attachments` 静默返回 `attachment.clone()`，无日志、无错误。
2. **`crates/cgear-provider-codex/src/adapter.rs` — `build_codex_turn_input`**：
   - 非 `image/*` 附件仅在 `file_path` 为 `Some` 时追加文本说明；**经 `hydrate` 后的上传文档（`file_path: None`）被静默丢弃**，回合假报成功。
   - `image/*` 附件若 `data_base64` 与 `file_path` 均缺失，同样静默丢弃；未限制原生图片 MIME 类型（如 `image/svg+xml` 也会按 `image` 发送）；未校验 `file_path` 是否真实存在。
3. **`crates/cgear-provider-pi/src/adapter.rs` — `build_pi_prompt_payload`**：
   - 非 `image/*` 附件在 `file_path: None` 时被静默丢弃。
   - `image/*` 附件读取失败、超过 10 MiB 上限或两者皆空时均被静默丢弃。
   - 未校验 `file_path` 是否存在及是否逃逸工作区。
4. **`crates/cgear-provider-antigravity/src/adapter.rs` — `build_antigravity_prompt_blocks`**：
   - 非 `image/*` 附件在 `file_path: None` 时被静默丢弃。
   - 未解析 `initialize` 响应中的 `agentCapabilities.promptCapabilities`，盲发 `image` 块且从不发 ACP `resource` / `resource_link` 块。
   - `image/*` 仅支持 `data_base64`，不支持 `file_path` 读取，缺失时静默丢弃。
   - `build_antigravity_prompt_blocks` 在设置 `st.active_turn = Some(...)` 和发送 `TurnStarted` **之后**才调用；若改为返回错误且不调整顺序，会把会话锁死在 `active_turn`。

## 3. 本批修复内容

- **`crates/cgear-core/src/attachments.rs`**：
  - `hydrate_attachments` 对磁盘附件经 `resolve_existing_path` 校验普通文件、目录边界（`canonical.starts_with(&canonical_root)`）与合法 UTF-8 路径，写入规范化 `file_path` 并按实际文件长度设置 `size_bytes`。
  - 仅对上传的 PNG、JPEG、GIF、WebP 继续加载 `data_base64`；非图片附件保持 `data_base64: None`，避免将大二进制文档读入堆内存。
  - 若文件缺失、ID 非法、非普通文件、路径非 UTF-8、读取失败或符号链接越界，返回错误。集成时已将检查移至 `StartTurn` 调用 `ensure_session` 之前，经 `turn_start_failed` 报告。客户端传入的绝对与相对路径都必须在规范化后的工作区内。上传文件通过存储 ID 解析，可以位于工作区外。
- **三个适配器（Codex / Pi / Antigravity）统一可靠性约束**：
  - 仅将 `image/png`、`image/jpeg`、`image/gif`、`image/webp`（规范化 MIME 并去除 `; charset=...` 参数）视为原生栅格图片；`image/svg+xml` 等按普通文件附件处理。
  - 附件名中的 `\r` / `\n` / `\0` 替换为空格，避免提示词换行注入。
  - `resolve_verified_attachment_path` 校验：拒绝空路径/含 `\0`/非普通文件/不存在路径/非 UTF-8 路径；相对路径必须提供 `cwd` 且 `canonicalize` 后位于 `cwd` 内（防 `../` 逃逸）。
  - 任何**缺失/未 hydrate 附件**（`data_base64` 空且 `file_path` 空）或**无已验证 `file_path` 的内联非图片附件**（禁止把原始二进制拼入文本）均直接返回 `ProviderAdapterError::TurnStartFailed(...)`，不向用户假报成功。
  - 附件构建校验在设置 `active_turn`（及 Antigravity 清除 `pending_developer_instructions` / 发送 `TurnStarted`）**之前**完成，保证拒绝后会话仍可继续使用。
- **`crates/cgear-provider-pi` 补充**：
  - 对内联与磁盘图片均执行 `10 MiB` 上限检查，超限或读取失败直接返回 `TurnStartFailed`。
- **`crates/cgear-provider-antigravity` 补充**：
  - 从 `initialize` 响应解析 `agentCapabilities.promptCapabilities.{image, embeddedContext}` 并存入 `SessionState`。
  - 仅在 `image === true` 时发送 `image` 块（支持 `data_base64` 或已验证 `file_path`，受 10 MiB 单图 / 30 MiB 内联媒体 / 50 MiB 总量限制）；未声明 `image` 能力且有已验证 `file_path` 时退回路径说明，无路径时返回 `TurnStartFailed`。
  - 仅在 `embeddedContext === true` 时：`application/pdf` 发 ACP `resource_link`（含 percent-encoded `file://` URI、`name`、`mimeType`、`size`，不读取/内联 PDF 二进制）；符合 MIME/扩展名白名单且 ≤ 1 MiB 的文本/代码文件按 UTF-16LE / UTF-16BE / UTF-8 严格解码且不含 `\0` 时发 ACP `resource` 块，解码失败或含 `\0` 时仅保留路径说明。
  - 未声明 `embeddedContext` 时，所有文档附件仅保留已验证路径说明，不发送未协商块。
  - 更新原有 3 份适配器测试中未创建真实文件的 `"/tmp/notes.txt"` 桩路径为临时目录真实文件，确保不再依赖未验证路径。

## 4. 测试结果

子代理提交 `d129e9d` 的验证记录如下。集成后丢失文件用例改名为 `hydrate_rejects_missing_invalid_or_escaped_files`，增加工作区绝对路径、目录和符号链接检查。

- `cargo test --offline -p cgear-core attachments -- --test-threads=1` — **PASS**
  - `cgear_core` lib unit tests: 5 passed, 0 failed（新增 `hydrate_non_image_populates_verified_path_without_base64`、`hydrate_missing_invalid_or_escaped_leaves_attachment_unhydrated`；扩展 `save_read_and_hydrate_roundtrip` 断言已验证 `file_path`）
  - `orchestration_integration`: `thread_update_pin_fork_and_run_attachments` — 1 passed, 0 failed
- `cargo test --offline -p cgear-provider-codex attachment -- --test-threads=1` — **PASS**
  - `codex_adapter_test`: 2 passed, 0 failed（`turn_start_passes_attachments_in_input`、`rejects_unhydrated_inline_doc_missing_and_escaped_attachments`）
- `cargo test --offline -p cgear-provider-pi attachment -- --test-threads=1` — **PASS**
  - `pi_adapter_test`: 2 passed, 0 failed（`adapter_passes_attachments_to_prompt_payload`、`rejects_unhydrated_inline_doc_missing_and_oversized_attachments`）
- `cargo test --offline -p cgear-provider-antigravity -- --test-threads=1` — **PASS**
  - `antigravity_adapter_test`: 10 passed, 0 failed（含 `session_prompt_includes_attachment_blocks` 验证 `image` + `resource` + `file://` URI 编码 + `resource_link` + 含 `\0` 文本不内联，及 `respects_absent_prompt_capabilities_and_rejects_unreliable_attachments`）

集成检查运行 `cargo test --offline -p cgear-core -p cgear-provider-pi -p cgear-provider-codex -p cgear-provider-antigravity -- --test-threads=1`，共 85 项通过。路径交付只证明适配器生成了正确请求，真实服务商是否能在其运行环境中读取文件仍待验收。
保留路径尾部空格后复跑三家适配器，30 项通过。重新离线构建 release 后，隔离服务通用 API 检查 12 项通过（本机证据 `2026-12-23T10-04-03-152Z`）。该检查未发送真实文档。

## 5. 未覆盖项与需协调者跟进事项

1. **服务端 Office 文档文本提取与 sidecar 缓存**（T3 `DocumentText.ts` / `officeText.ts` / `attachmentPaths.ts`）：`.docx` / `.pptx` / `.xlsx` 目前仅交付已验证保存路径说明，无隔离提取器、缓存失效与提取失败提示。
2. **Antigravity 客户端文件读取代理（T3 `AntigravityClientFiles.ts`）**：`attachmentsDir` 位于工作区 `cwd` 之外时，本仓尚未实现 ACP `fs/read_text_file` 客户端处理器；若 `agy` 受沙箱限制无法直接读附件目录，非 `resource` 内联的文件（PDF、> 1 MiB 文本、二进制文档）可能读不到。
3. **音频附件原生交付**（T3 `CodexAudio.ts` 与 Antigravity `audio` 能力）：未实现容器头嗅探与 `localAudio` / ACP `audio` 块传递（当前按已验证路径说明交付，内联无路径时明确拒绝）。
4. **跨主机 / 远程 provider 附件交付**：当前路径交付假定 provider CLI 与 `AttachmentStore` 位于同一宿主机；远程 peer/handoff 场景需额外传输协议支持。
5. **UI 上传入口与扩展名 MIME 表**（`src/ui/ChatComposer.tsx`、`crates/cgear-core/src/attachments.rs::mime_type_for_extension`）：未改动 UI 非图片上传交互；`GET /api/attachments/{id}` 对 `.docx`/`.pptx`/`.xlsx`/`.csv`/`.yaml`/`.rs` 等仍回退 `application/octet-stream`。
6. **跨适配器共享辅助函数**：三个 provider crate 目前各自独立实现 `resolve_verified_attachment_path` 等小函数（避免改动 `cgear-contracts` 或引入新 crate）；若后续统一抽取，建议由协调者决定放置位置。
7. **真实 provider CLI 端到端实测**：本批测试均在隔离临时目录使用 fake CLI 脚本完成，未重启或连接线上服务、数据库与真实 provider 账户。
