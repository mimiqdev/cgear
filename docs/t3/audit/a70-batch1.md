# A70 文件读取与写入比较边界（批次 1）：1MiB 预览、流式哈希与写入保护

## 2026-12-24 主线集成

Rust 和 NSH 的 FileContent 均已要求 truncated。预览按流式读取的实际字节数判断，避免读取前的文件长度过期。读写上限均为 1 MiB，移除仅改变错误文案的 8 MiB 常量。预览禁止编辑和保存，目标行不在预览中时报告原因。工作区 60 项、服务端 phase3_ergonomics_integration 1 项、全量 NSH 435 项通过。隔离 Chromium 通过 file-preview 与 file-preview-readonly。下文保留集成前分支记录。

- **日期**：2026-12-23
- **本地基线**：`a72532927120cbbc55392022abff2ec27e9856a2`（`docs/t3/audit/review-workspace.md#L24` A70）
- **工作分支**：`mmq/3008efb7`（独立工作树）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`）
- **改动范围**：
  - `crates/cgear-workspace/src/filesystem.rs`：常量、`read_file`、`write_file` 及私有辅助（`FileSnapshot`、`snapshot_file`、`inspect_existing_file`）；不触碰 A69 检索实现
  - `crates/cgear-workspace/tests/a70_files.rs`（新增，6 项专属隔离测试）
  - `docs/t3/audit/a70-batch1.md`（本记录）
- **临时契约修改（未提交）**：为编译和测试，在工作树临时给 `crates/cgear-contracts/src/workspace.rs` 的 `FileContent` 增加 `#[serde(default)] pub truncated: bool`；提交前已还原，不进入本批提交。共享契约镜像与 UI 由协调者在主线处理。
- **未改动范围**：`crates/cgear-contracts` 最终保持干净、`src/contracts.ts`、`schema.sql`、`crates/cgear-server`、`crates/cgear-core`、`src/`、依赖清单、`crates/cgear-workspace/src/lib.rs`、其他测试文件与共享文档。未启动或连接线上服务、未接触真实配置或数据库、未重启、未委派、未访问网络；测试仅使用隔离临时目录。

## 1. 上游与本地依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/server/src/workspace/WorkspaceFileSystem.ts:36-38` | `PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024`；`SAVE_COMPARE_MAX_BYTES = 8 * PROJECT_READ_FILE_MAX_BYTES`，仅用于 `ifRevisions` 比较时允许正在编辑的文件增长 | 采用 1MiB 读取/预览上限并保留 8MiB 对比上限常量；因 C-Gear 只有 `expectedSha256` 而没有 `ifRevisions` 内容修订列表，写入侧采取更保守的 1MiB 可编辑上限，明确拒绝截断预览写回 |
| `T/apps/server/src/workspace/WorkspaceFileSystem.ts:442-584`（`readTarget`） | 只读取 `min(size, maxBytes)`；`truncated = size > maxBytes`；`byteLength` 截断时返回完整大小；预览内任意 NUL 判二进制；严格 UTF-8 解码但截断时丢弃被字节上限切开的尾部多字节字符；二进制返回明确错误且不带内容 | 流式读取原文件计算完整 SHA-256，只在内存保留最多 1MiB 预览；`size_bytes` 为原文件完整大小；截断时允许末尾不完整 UTF-8 序列并丢弃该残片，其余非法 UTF-8 或 NUL 判二进制；保留现有 `FileContent` 的 `binary`/空 `content` 形态并由协调者补 `truncated` 字段 |
| `T/apps/server/src/workspace/WorkspaceFileSystem.ts:182-199,675-765`（`startsWithUtf8Bom`、`writeTarget`、`writeFile`） | 读取时由 `TextDecoder` 去掉开头 UTF-8 BOM；写回时若原文件以 BOM 开头且新内容没有 BOM 则保留 BOM；保存前读取磁盘比较，文件超过比较上限、被截断或二进制时拒绝 | 读取去除开头 BOM 并以原始字节计算 `sha256`/`size_bytes`；覆盖已有 BOM 文件时自动保留 BOM 并哈希实际写入字节；写前流式检查已有文件大小，超过 1MiB 可编辑范围拒绝普通覆盖，避免把 1MiB 截断预览写回原文件 |
| `T/apps/server/src/workspace/WorkspaceFileSystem.test.ts:399-446,532-575` | 1MiB 边界切在多字节字符中间时丢弃尾字符且不算二进制；NUL/非法 UTF-8 不泄漏内容；1MiB 以上编辑比较与 BOM 保存语义 | 专属测试覆盖精确 1MiB 边界、切分 UTF-8 尾部、迟到 NUL、无效 UTF-8、大文件完整哈希、BOM 保存及截断预览写入拒绝 |
| 本地基线 `C/crates/cgear-workspace/src/filesystem.rs:20-310` | 原先 `read_file` 用 `fs::read` 一次性读入整文件并 `from_utf8_lossy`；`write_file` 同样整文件读入，无大小上限或截断标记，任意大小覆盖及把截断内容写回均未防护 | 本批仅收敛读取/写入边界与所需私有辅助，保留工作区路径隔离与原子写入流程 |

## 2. 本批实质改动

### 2.1 读取：1MiB 文本预览、完整大小与流式 SHA-256

- 新增 `PROJECT_READ_FILE_MAX_BYTES = 1 MiB` 与 `SAVE_COMPARE_MAX_BYTES = 8 * 1 MiB`（对照上游比较上限；实际可编辑写入严格限制为 1MiB）。
- `snapshot_file` 使用 64 KiB 栈缓冲分块读取整个原文件：
  - 持续更新 SHA-256，得到完整原文件的 `sha256`；
  - `size_bytes` 始终为原文件完整长度；
  - 最多保留前 1MiB 字节用于文本预览，内存开销限制在约 1MiB + 64KiB，不再把整文件读入内存；
  - 恰好 1MiB 不截断，超过 1MiB 置 `truncated = true`。
- 二进制与 UTF-8 尾部处理：
  - 预览范围内任意 NUL 字节判二进制；
  - 未截断文件使用严格 UTF-8；截断文件允许且仅允许末尾存在被 1MiB 边界切开的**不完整** UTF-8 序列，丢弃该残片并返回其前面的完整字符，不产生 `U+FFFD`、不误判二进制；
  - 其余非法 UTF-8 序列判二进制；
  - 二进制仍返回 `binary = true`、`content = ""`，同时保留完整 `size_bytes`/`sha256`；`truncated` 仍反映原文件是否超过 1MiB 上限。
- BOM 对齐上游：读取时去掉开头 UTF-8 BOM（`sha256`/`size_bytes` 仍按原始含 BOM 字节计算）；写入覆盖已有 BOM 文件且新内容不含 BOM 时保留 BOM。

### 2.2 写入：可编辑边界、冲突优先与不返回截断磁盘正文

- 写入前先解析目标并流式检查已有文件（`inspect_existing_file` -> `snapshot_file`），只保留有界预览：
  - `create_only` 且目标已存在：仍返回 `conflict = true`，不写入；已有文件超过 1MiB 时 `disk_content = None`，不返回截断文本。
  - `expected_sha256` 不匹配：返回 `conflict = true`，`sha256` 为完整原文件摘要；已有文件超过 1MiB 时 `disk_content = None`；1MiB 以内保持原行为返回磁盘文本（小二进制仍为空字符串）。
  - 无冲突的普通覆盖：若已有文件大小超过 1MiB（超过读取预览可编辑范围），拒绝写入并返回错误，磁盘保持不变；超过上游 8MiB 比较上限时错误信息单独标明比较上限，仍拒绝。
  - 新建或覆盖写入的新内容（含需保留的 BOM 字节）超过 1MiB 时明确拒绝，不创建父目录/临时文件/目标文件；恰好 1MiB 允许。
- 保留原子临时文件 + `rename` 写入方式与 `create_only` 的 `hard_link` 竞态处理；竞态分支同样使用完整哈希，且大文件冲突不再返回截断预览作为 `disk_content`。
- 写入结果 `sha256` 按实际写入字节（包含保留的 BOM）计算，保证与随后 `read_file` 的完整原文件摘要一致。
- 保留既有 `resolve_safe_path` 工作区隔离：拒绝 `..`、NUL、绝对路径和解析到工作区外的符号链接，不开放外部路径读取；未实现 `allowMissing`/`exists:false`。
- 为配合现有 `workspace_api.rs` 的错误分类（不修改服务端），过大拒绝信息包含既有的 `refusing to discard` 短语，使其按客户端错误返回而不是 500。

## 3. 专属测试（`crates/cgear-workspace/tests/a70_files.rs`，6 项）

1. `read_file_previews_at_one_mib_with_full_size_and_hash`：精确 1MiB 文本不截断；1MiB 边界切在 `€` 中间时丢弃残片、不判二进制；2MiB+ 文本只保留 1MiB 预览但返回完整 `size_bytes` 与整文件 `sha256`。
2. `read_file_handles_binary_probe_limits_and_full_stream_hash`：第 9000 字节 NUL（超出旧 8 KiB 探测）判二进制；非法 UTF-8 非尾部残片判二进制且不泄漏内容；2MiB 二进制文件仍流式返回完整大小与原文件摘要。
3. `write_file_rejects_large_existing_overwrites_but_keeps_conflicts_and_empty_disk_content`：超过 1MiB 的已有文件普通覆盖失败、携带匹配 `expected_sha256` 的截断预览写回失败；`create_only` 与过期哈希返回冲突且 `disk_content = None`、摘要为完整原文件；小文件冲突仍返回磁盘文本。
4. `write_file_rejects_content_beyond_one_mib_but_allows_exact_boundary`：新建或覆盖写入超过 1MiB 内容均拒绝且保持原文件；恰好 1MiB 新建及后续覆盖成功。
5. `read_and_write_preserve_utf8_bom_and_report_raw_bytes_hash`：读取去除 BOM、摘要按原始含 BOM 字节；保存保留 BOM、结果摘要与磁盘一致。
6. `read_and_write_keep_workspace_path_isolation`：`..`、绝对路径、指向工作区外文件/目录的符号链接在读取与写入均被拒绝，外部文件保持不变。

## 4. 验证命令与结果

以下 Rust 检查在临时契约字段存在时于独立工作树执行；随后已还原 `crates/cgear-contracts/src/workspace.rs`，未提交契约改动。测试仅使用隔离临时目录，未启动/连接线上服务，未操作真实配置或数据库，未重启，未委派。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test a70_files -- --test-threads=1` | 通过：**6 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-workspace -- --test-threads=1` | 通过：**60 passed, 0 failed, 0 ignored**（lib 3、a69_search 4、a70_files 6、checkpoint_diff 3、forge_remote 6、vcs_branch_refs 6、vcs_large_diff 6、workspace_integration 19、worktree_isolation 7） |
| `cargo check --offline -p cgear-workspace -p cgear-server` | 通过，0 warnings |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |

本批未修改 NSH/TypeScript/UI/契约文件，因此未运行 `nsh check`/`nsh test`。

## 5. 未覆盖项与剩余依赖

1. **共享契约 `truncated` 字段必须先由协调者合入**：本批提交的 `filesystem.rs` 构造 `FileContent { ..., truncated }`，但按要求未提交 `crates/cgear-contracts/src/workspace.rs` 的临时字段；主线需先镜像 `pub truncated: bool`（含 `src/contracts.ts`）否则该提交单独编译会缺字段。`src/ui/FilesTab.tsx` 对截断预览的提示/禁用保存与刷新行为由协调者 UI 批次处理。
2. **写入限制比上游更保守**：上游仅在 `ifRevisions` 比较时限制到 `SAVE_COMPARE_MAX_BYTES = 8 MiB`，并允许"文件在编辑期间增长"及提交内容修订列表；C-Gear 现有契约只有单个 `expected_sha256`，没有内容修订数组和同内容幂等语义，因此本批把应用可写/可覆盖范围统一收紧到 1MiB 预览边界，拒绝 >1MiB 已有文件普通覆盖与新内容写入。后续若扩展 `ifRevisions`，需重新评估 8MiB 比较范围与增长中的保存流程。
3. **未实现 `allowMissing`/`exists:false` 与外部只读路径**：按任务边界仍只允许工作区内相对路径；缺失文件直接报错，读取工作区外绝对路径、`~/` 或外链只读策略留待后续。
4. **二进制返回形态保持现有契约**：仍通过 `binary: true` 与空正文表示，而非上游类型化 `WorkspaceBinaryFileError`；小文件冲突时 `disk_content` 仍为空字符串（超过 1MiB 才是 `None`）。二进制探测仅覆盖前 1MiB 预览及其中的 NUL/UTF-8 错误，不解析文件格式。
5. **未对齐 `ifRevisions`/同内容幂等及并发写锁**：仍使用单 `expected_sha256` 与 `create_only` 硬链接竞态处理；未实现上游按 realTargetPath 的 KeyedLock 串行化（当前原子 rename 语义与既有测试保持）。
6. **HTTP 状态映射依赖现有字符串分类器**：未修改 `crates/cgear-server/src/workspace_api.rs`；过大写入错误通过现有 `refusing to discard` 短语归入 400，后续若重构错误分类应改为结构化错误。

2026-12-24 后续[文件保存联测](a71-save.md)已将单摘要字段替换为 ifRevisions。计划新建仍使用 createOnly，确认覆盖仅提交刚刚查看的版本。以上保留原批次记录。

## 2026-12-24 可选读取与计划保存联测

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/project.ts`、`apps/server/src/workspace/WorkspaceFileSystem.ts` 373–485 和 `apps/web/src/components/files/projectFilesQueryState.ts` 87。上游在读取可选 t3.json 时使用此选项。C-Gear 首先用于 B33 计划目标预检。

- `GET /api/threads/{threadId}/files/read?path=...&allowMissing=true` 对缺失文件返回 exists=false、空内容、空摘要和零大小，已存在的空文件有真实摘要且 exists=true。工作树目录已清理时可选读取同样返回缺失，读取不创建任何条目。路径越界、目录、失效链接继续报错，仍只支持工作区内文件。
- 计划保存不再从错误文本或 HTTP 404 推断可以写入。仅明确缺失时执行 createOnly。线程不存在时返回错误且无写请求。已有内容继续使用版本确认。
- 隔离 Chromium drive.mjs --approval 125 项通过，plan-optional-read 核对新建前和再次保存前的响应。NSH 0.11.0 全量 586 项通过，补充线程 404 后重跑计划相关 8 项通过。随后完善已删除工作树的缺失处理，离线串行 a70_files 10 项和 peer_handoff_integration 5 项通过。工作树清理场景由 Rust 覆盖。
