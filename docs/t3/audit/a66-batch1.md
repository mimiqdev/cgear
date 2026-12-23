# A66 大差异按文件读取（批次 1）：单文件读取可靠性与边界

2026-12-23 主线集成。主线将标准输出读取改为限长读取并持续排空标准错误。隔离仓库暂存超过 1 MiB 的变更，整仓结果不超过 512 KiB，后续带方括号文件仍能按字面路径单独读取。 `cargo test --offline -p cgear-workspace -- --test-threads=1` 54 项、隔离 `drive.mjs --approval` 68 项通过。证据目录 `2026-12-23T15-38-44-180Z-1c5059a3-9e8a-4bfc-a631-ced007c62ae4`。下文保留分支记录。

- **日期**：2026-12-23
- **本地基线**：`434e10856334c2f1f8ee81c4916cfecc211d01de`
- **工作分支**：`mmq/b3bf0f2e`（独立工作树）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`）
- **改动范围**：
  - `crates/cgear-workspace/src/vcs.rs`：仅 `git_file_diff`、`git_diff_scoped` 及相关私有辅助（有界 Git diff 输出、字面量 pathspec、重命名配对发现、未跟踪预览、二进制/UTF-8 截断判定）
  - `crates/cgear-workspace/tests/vcs_large_diff.rs`（新增，6 项专属测试）
  - `docs/t3/audit/a66-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`src/contracts.ts`、`schema.sql`、`crates/cgear-core`、`crates/cgear-server`、`src/`、`crates/cgear-workspace/src/lib.rs`、依赖（`Cargo.toml`/`Cargo.lock`）、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md` 及其他任务文件。未接触线上服务或数据库，未重启，未委派，未访问网络；测试只使用隔离临时目录与临时 Git 仓库。

## 1. 上游引用与语义核对

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/packages/contracts/src/review.ts:11-62`（`ReviewDiffFileInput`、`REVIEW_FILE_GROUP_LIMIT = 32`、`ReviewDiffPreviewInput`） | 单文件读取带 `path`/`previousPath`/`changeType`/`sourceKind`；可选 `metadataOnly`、`files` 分组、`trackedOnly`、`completionToken`、`completionDelta`、`includeFileFingerprints` | 共享契约未变；在现有 `GitFilePatch`/`VcsDiffSnapshot` 接口下补齐单文件读取正确性，协议缺口见第 4 节 |
| `T/packages/contracts/src/review.ts:75-110`（`ReviewDiffFileStat`、`ReviewDiffPreviewSource`） | 首屏可只返回每文件元数据、变更类型、增删行、内容指纹；补丁可延后 | 当前无文件清单与指纹字段；本批保证兼容现状，并把全局补丁读取改为有界停止 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:176-202`（`REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES`、`REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES`、`REVIEW_DIFF_ARGS`） | 单文件补丁上限 1 MiB，整组补丁上限 120 KB；强制 `--find-renames`、`--no-color`、`--no-ext-diff`、`--no-textconv`、`--submodule=short`、`--src-prefix=a/`、`--dst-prefix=b/`、`diff.suppressBlankEmpty=false` | 私有 diff 参数对齐这些格式/重命名选项；本批仍沿用 C-Gear 公开常量 `MAX_DIFF_PATCH_BYTES = 512 KiB`，未改共享常量与契约 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:8134-8140`（`reviewPathspecs`） | 文件及其 `previousPath` 都作为 `:(top,literal)` pathspec；路径按字面量匹配 | 所有路径过滤改为 `--literal-pathspecs`；重命名时先查 `--name-status -z --find-renames` 配对，再把旧、新路径一起做定向 diff，不读取整仓补丁 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9055-9068`（`finishPatch`）与 `:1434-1522`（有界输出收集） | 输出超过上限即停止 Git 进程，不把完整大补丁读入内存；截断补丁保持格式可解析 | 新增 `run_git_bounded`：最多读取上限 + 1 字节并终止子进程；补丁仍带 `[truncated]` 标记且不超过上限 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:1317-1325`（`decodeStrictUtf8`、`isUtf8Line`） | 字节截断可能落在 UTF-8 字符中间，该尾部不视为二进制或另一种编码 | 未跟踪文本预览截断时只允许尾部不完整 UTF-8，不因截断尾判成二进制；补丁按字符边界截断，不产生替换字符 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:363-433`（numstat 二进制统计）、`:5853-5940`（`preserves renames, unusual paths, modes, and binary statistics` 测试） | 重命名、特殊路径、二进制与普通文本都在单文件读取中独立返回，不因整仓截断遗漏 | 专属测试覆盖 `[literal].txt`、` leading.txt`、`trailing.txt `、`:(exclude)magic.txt`、制表符/换行/非 ASCII 路径、重命名、二进制与超长 UTF-8 |
| `T/apps/web/src/components/diffs/useReviewFilePatches.ts:24-194` 与 `T/packages/client-runtime/src/state/review.ts:46-59` | 客户端按文件/≤32 文件分组、按增删行控制批次，首屏只拿元数据后按需拉补丁 | 本批未改 UI 与契约；仍为单文件接口，无首屏元数据/分组/指纹缓存，列为剩余协议与 UI 集成项 |

## 2. 本批实质改动

### 2.1 有界 Git 补丁读取，避免整仓补丁读入

- 新增私有 `run_git_bounded`/`read_bounded_stdout`：为 `git diff`/`git show` 启动子进程，stdout 最多保留 `MAX_DIFF_PATCH_BYTES + 1` 字节，超出即杀掉子进程并返回截断结果；stderr 由独立线程限读排空，避免管道阻塞。
- `git_file_diff` 与 `git_diff_scoped` 的补丁读取全部走 `run_git_diff_patch`；无路径的整仓 `git_diff_scoped` 也不再通过 `.output()` 收集完整补丁后再截断，而是在上限处停止。
- `truncate_patch` 修正：无论调用方已标记截断还是字符串超限，返回值都保证 `len <= MAX_DIFF_PATCH_BYTES`、`truncated == true` 且带一次 `[truncated]` 标记；UTF-8 边界按 `is_char_boundary` 回退，不拆字符。
- 统一 diff 参数 helper `build_review_diff_args`：使用 `--literal-pathspecs`、`diff.suppressBlankEmpty=false`、`--find-renames`、`--no-color`、`--no-ext-diff`、`--no-textconv`、`--submodule=short`、`--src-prefix=a/`、`--dst-prefix=b/`，保留 `-w` 与各范围比较参数。

### 2.2 路径按字面量处理并保留空白

- `git_file_diff`/`git_diff_scoped` 的所有路径过滤改为 Git 全局 `--literal-pathspecs`，修复 `[literal].txt`、`star*file.txt`、`:(exclude)magic.txt` 被当作通配符/魔法 pathspec 导致读取错误文件或为空的问题。
- `git_diff_scoped` 不再对 `path` 做 `trim`：文件名 ` leading.txt`、`trailing.txt ` 可按原样读取；空字符串仍当作未提供路径。
- 未跟踪文件与 `ls-files --error-unmatch` 同样使用字面量 pathspec，`[untracked].txt` 不会因为仓库里存在 `u.txt` 而被误判为已跟踪。
- 未跟踪预览的 patch 头部新增 Git C 风格路径转义（控制字符、引号、反斜杠、非 ASCII 字节），换行/制表符文件名不会破坏补丁行结构。

### 2.3 重命名单文件读取

- 新增私有 `find_rename_pair`/`parse_rename_pair`/`apply_rename_pair_patch`：当定向 diff 出现 `new file mode`/`deleted file mode` 时，用 `git diff --relative --name-status -z --find-renames` 只读取文件状态元数据（不读整仓补丁），找到旧/新路径后用两个字面量路径重跑定向 diff。
- `--relative` 保证工作区为仓库子目录时配对路径仍是工作区相对路径；找不到配对、元数据超过 16 MiB 上限或元数据命令失败时保留原定向结果，不阻断读取。
- 覆盖 staged/working/commit/branch_base/checkpoint 的路径范围读取，以及按新路径或旧路径查询；重命名补丁保留 `rename from`/`rename to` 与编辑 hunk，不再被退化成整份新文件内容。

### 2.4 未跟踪、二进制与 UTF-8 截断边界

- 未跟踪预览先读最多 `MAX_DIFF_PATCH_BYTES + 1` 字节；二进制判定改为“前 8000 字节含 NUL，或完整内容不是合法 UTF-8”。文件因字节上限被截断时，允许末尾存在不完整 UTF-8 码点，不再把合法的大 UTF-8 文本误判为二进制。
- 截断文本只解码到完整 UTF-8 前缀，不会把被切开的半个字符变成 `U+FFFD` 写进补丁；超大未跟踪文件仍按字符边界截断并始终带 `[truncated]` 标记（修复原先 `already_truncated` 且未超 patch 预算时缺少标记的边界）。
- `patch_is_binary` 改为只检查独立元数据行（`GIT binary patch` 或行首 `Binary files ` 且行尾 ` differ`），文本 hunk 中新增的同名内容不再误触发 `binary: true`。
- 未跟踪二进制预览的路径同样做 Git C 风格转义；二进制返回 `binary: true`、`truncated: false`。

## 3. 专属测试

`crates/cgear-workspace/tests/vcs_large_diff.rs`（6 项，全部使用隔离临时 Git 仓库，无网络/服务/数据库）：

1. `large_workspace_single_file_diffs_are_not_lost_to_global_truncation`：6 个各约 150 KB 的已跟踪改动使整仓 diff 超过 512 KiB；验证整仓 `git_diff_scoped` 被截断且不包含末尾文件，而逐文件 `git_file_diff` 与带路径 `git_diff_scoped` 均完整、不串文件，末尾文件可通过 `Working` 范围按路径读取。
2. `untracked_preview_handles_large_utf8_boundaries_and_binary_files`：未跟踪 600 KB 的双字节/四字节 UTF-8 文件在读取上限处切到码点中间时仍为非二进制、截断且无 `U+FFFD`；小文本完整预览；超过上限的 NUL 二进制与无效 UTF-8 文件返回二进制。
3. `binary_markers_in_text_patches_do_not_misclassify`：文本补丁新增包含 `Binary files ... differ` 与 `GIT binary patch` 的行时仍为文本；真实二进制文件在 `git_file_diff` 与带路径 `git_diff_scoped` 中均正确标记二进制。
4. `renames_and_special_paths_are_scoped_literally`：带通配符/字符类/前导与尾随空格/魔法前缀的特殊路径按字面量逐文件读取；未跟踪特殊路径不误判；换行/制表符未跟踪路径的补丁头部正确转义；staged 重命名（新/旧路径查询）、working、commit、branch_base、checkpoint 范围均返回 `rename from/to`；纯重命名不含内容 hunk。
5. `utf8_tracked_diff_truncation_stays_on_character_boundaries`：超过 512 KiB 的已跟踪多字节 UTF-8 文件在 `git_file_diff` 与带路径 `git_diff_scoped` 中截断到字符边界，无 `U+FFFD`，不超上限且带标记。
6. `nested_workspace_rename_discovery_uses_workspace_relative_paths`：工作区为仓库子目录时，`git_file_diff` 与带路径 `git_diff_scoped` 仍能发现并返回子目录内重命名，补丁不泄漏仓库根目录文件。

## 4. 验证命令与结果

均在独立工作树、隔离临时目录与临时 Git 仓库执行；未启动或连接线上服务，未访问或修改真实数据库，未重启，未委派，未访问网络。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test vcs_large_diff -- --test-threads=1` | 通过：**6 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-workspace -- --test-threads=1` | 通过：**50 passed, 0 failed, 0 ignored**（lib 3、checkpoint_diff 3、forge_remote 6、vcs_branch_refs 6、vcs_large_diff 6、workspace_integration 19、worktree_isolation 7） |
| `cargo check --offline -p cgear-workspace -p cgear-server` | 通过，0 warnings |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |

本批未修改 NSH/TypeScript 文件，未运行 `nsh check`/`nsh test`。

## 5. 未覆盖项与需扩展的协议（剩余缺口）

1. **共享契约仍只有整包补丁接口，需协调者扩展**：
   - `GitFilePatch` / `VcsDiffSnapshot`（`crates/cgear-contracts/src/workspace.rs`、`src/contracts.ts`）缺少上游 `ReviewDiffPreviewResult` 的文件清单与每文件元数据：`files[]`（`path`、`previousPath`、`changeType`、`additions`、`deletions`、`fingerprint`）、`patchesDeferred`、`incomplete`、`diffHash`、`sources[]`。
   - 缺少按文件/≤32 文件分组读取的请求字段 `file`/`files`、`sourceKind`、`commitSha`、`mergeBase`、`metadataOnly`、`trackedOnly`、`completionToken`、`completionDelta`、`includeFileFingerprints`，以及 `ReviewDiffFileContentsInput/Result` 整文件展开接口。
   - 因此首屏仍只能返回整仓截断补丁，无法只返回文件元数据；全局 diff 截断后，后续无路径文件仍不会出现在响应中，只能由调用方改用现有单文件带路径接口逐个读取。UI `src/ui/ChangesTab.tsx` 仍未接入按需/分组加载与指纹缓存，这部分由协调者与浏览器集成负责。
2. **单文件请求缺 `previousPath`/`changeType`**：本批通过 `--name-status` 元数据扫描发现重命名配对，避免整仓补丁；在超大变更集（元数据超过 16 MiB 或大量新增/删除文件）时每次单文件读取仍会多一次全量状态枚举，且元数据截断时重命名会退化为新增/删除两段。协议增加 `previousPath`/`changeType`（上游 `ReviewDiffFileInput`）后可直接带两个字面量 pathspec，无需扫描。
3. **补丁预算与续读语义**：当前单文件与整仓共用 512 KiB（上游单文件 1 MiB、整组 120 KB），且只有 `truncated: true` 标记，没有字节/行偏移、`completionToken`、`diffHash` 或文件指纹，无法对单个超大文件续读；需要契约提供元数据首屏、单文件上限、分页/续读与指纹失效规则。
4. **未跟踪文件的增量/临时索引路径**：当前仍按需直接读取单个未跟踪文件；未实现上游 `trackedOnly` 首屏 + `completionToken` 增量补齐、临时 index 对未跟踪重命名（普通文件系统 `mv` 在 Git 状态中仍显示删除 + 未跟踪）的配对、以及 `REVIEW_UNTRACKED_MAX_FILES`/总字节预算和忽略文件过滤策略。相关测试也未覆盖被忽略的未跟踪路径。
5. **编码与超大文件策略**：本批只保证 UTF-8 截断边界与二进制判定；未引入上游 GB18030/CP949 等 legacy 编码解码、文件格式级二进制覆盖（PDF/Office/图片等即便前 8 KB 无 NUL）、或按文件指纹的 stat/cache 校验。整仓无路径读取虽然已在下限处终止 Git，但仍会启动整仓 diff 进程，进一步优化需先有元数据接口。
6. **历史文档与集成**：`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md` 与其他任务文件未改；浏览器/HTTP 层的元数据首屏与分组加载验收需在契约扩展后另行集成验证。
