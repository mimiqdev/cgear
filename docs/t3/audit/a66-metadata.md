# A66 大型差异元数据与按文件读取：阶段 4 源码对照

- **日期**：2026-12-23
- **本地基线**：`fe4237ff9254caa1d3729a88a80c540d7097cf1b`
- **工作分支**：`mmq/bb5aee15`（独立工作树）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（下称 `T/`）
- **改动范围**：仅新增 `docs/t3/audit/a66-metadata.md`。未改共享契约、schema、Rust/TS 运行时代码、共享文档、verify、依赖或其他模块；未接触线上服务、真实配置、数据库，未重启，未委派。
- **结论**：本地已有单文件补丁、有界输出、字面量路径、重命名配对和未跟踪预览；缺少上游的元数据首屏、文件分组、内容指纹、`trackedOnly` 增量续读和整文件展开。上游也不是“补丁流式续读”：其续读是**文件粒度重读 + 未跟踪文件二次补齐**。建议按 A/B/C 三批扩展共享契约，保留本地 `GitDiffScope`、Checkpoint 和 Direct-IP HTTP 业务，不加入旧版本能力协商或垫片。

## 1. 上游源码对照

| 上游位置（`T/`） | 实际语义 | 本地状态 |
| --- | --- | --- |
| `packages/contracts/src/review.ts:11-62`（`ReviewDiffFileInput`、`REVIEW_FILE_GROUP_LIMIT = 32`、`ReviewDiffPreviewInput`） | 单文件带 `path`/`previousPath`/`sourceKind`/`changeType`；`metadataOnly`、`files`（1..=32）、`trackedOnly`、`completionToken`、`completionDelta`、`includeFileFingerprints` | 无这些契约字段；本地有 `GitFilePatch`、`VcsDiffSnapshot` |
| `T/packages/contracts/src/review.ts:75-144`（`ReviewDiffFileStat`、`ReviewDiffPreviewSource`、`ReviewDiffFileContents*`、`ReviewDiffPreviewResult`） | 每文件元数据含变更类型、增删行、可选指纹；结果可带 `patchesDeferred`、`incomplete`、`completionToken`、`completionMode`；另有旧/新全文接口 | 仅整包 `patch`/`truncated`/`binary`；无文件清单、指纹、全文接口 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:154-180`（预算常量） | 整组补丁 120 KB、单文件补丁 1 MiB、元数据 16 MiB；未跟踪最多 5000 文件/256 MiB；指纹单文件 128 KiB、整次 1 MiB；`trackedOnly` 缓存 16 项/30 秒 | 本地单文件与整仓共用 512 KiB；无分组/指纹/未跟踪上限与缓存 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:8085-8148, 9147-9470`（metadata/patch/tracked/completion） | `metadataOnly` 仅在无 `file` 时跳过补丁，返回 `files` + `patchesDeferred`；未跟踪用临时 index 纳入工作区比较；`trackedOnly` 返回 `incomplete` 与一次性 `completionToken`，第二次请求只追加新文件或返回 `unchanged` | 本地无 `metadataOnly`；整仓 `Working` 比较不含未跟踪文件，只有按路径的未跟踪预览 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:8650-9107`（指纹） | 指纹由旧/新 OID 或工作区内容哈希、转换属性/配置组成；仅在 `includeFileFingerprints` 时返回；补丁读取后会再次校验，内容/模式/属性竞态或校验失败则省略指纹 | 无指纹字段、无内容哈希预算、无竞态校验 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9477-9555`（`readReviewFileGroup`） | 同组必须同一 `sourceKind`；分组按 tracked/untracked/rename 分开读；按输出上限截断后只返回完整文件段落，未返回文件需单独重读或继续请求 | 无分组入口；本地单文件已能独立读取并互相隔离 |
| `T/apps/web/src/components/diffs/useReviewFilePatches.ts:20-230` 与 `T/packages/client-runtime/src/state/review.ts:37-438` | 客户端最多 32 文件且按约 3000 变更行分批；首屏用元数据；按需加载补丁；预览刷新后用指纹判断是否复用已加载补丁；无指纹时重读 | 本地 UI 选中单个文件即请求整份 diff；无分组、指纹缓存或元数据首屏 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9556-9755`（整文件展开） | `getReviewDiffFileContents` 返回旧/新全文；上限 1 MiB；拒二进制；工作区路径限制在仓库内并解析 realpath；提交需校验父提交未变化 | 本地无对应接口；不能把“截断补丁继续读”误当作已有能力 |

### 上游真实限制（不是本地遗漏）

1. **没有补丁字节/行续读游标**：`truncated` 只是提示；单文件超过 1 MiB 或整组超过 120 KB 只能按文件重读，超限单文件仍被截断。全文展开是完整旧/新文件，不是补丁分页；全文上限同为 1 MiB 且拒二进制。
2. **`metadataOnly` 可能退化为有界补丁**：未跟踪枚举失败/超限、临时 index 不可用时，上游返回 `files` 为空（未知）和 `truncated: true` 的有界补丁，不给 `patchesDeferred`；客户端必须接受没有文件清单的结果。
3. **分组只优化请求数**：组内仍要求同一来源；被输出上限切断的文件不保证返回，需逐个重读；首文件始终按单文件上限返回。
4. **`completionToken` 是易失的一次性服务端状态**：只在 `trackedOnly` 且无 `file`/无 `commitSha` 时生成，过期、被取走、参数不匹配或无法安全追加（如未暂存重命名导致已跟踪项变化）时退回完整重读。它不是通用分页 token。
5. **指纹是缓存提示，不是身份保证**：缺省不返回；超过 128 KiB/预算、脏子模块、外部 clean filter、replace ref、并发竞态或补丁后复验失败时省略。客户端把缺失指纹视为缓存失效，不能用 mtime/大小替代。
6. **刷新与重命名、未跟踪的边界**：未跟踪文件先按路径列出再进入临时 index；文件消失可容忍，列出后变成被忽略会使结果不完整。普通文件系统 `mv` 在工作区可能先表现为删除+未跟踪，增量追加失败时应完整重读。

## 2. 本地既有接口与缺口

- **共享契约**：`crates/cgear-contracts/src/workspace.rs:270` 的 `GitFilePatch` 只有 `path/staged/patch/truncated/binary`；`:438` 的 `VcsDiffSnapshot` 只有 `scope/path/staged/targetRef/baseRef/ignoreWhitespace/patch/truncated/binary`。`src/contracts.ts:228,326` 镜像相同字段。
- **Rust workspace**：`crates/cgear-workspace/src/vcs.rs` 已有 `run_git_bounded`（:401）、`build_review_diff_args`（:470）、重命名扫描 `find_rename_pair`（:544）、未跟踪单文件 `untracked_preview`（:589）、`git_file_diff`（:704）、`git_diff_scoped`（:1777）。对比参数已包含 `--literal-pathspecs`、`--find-renames`、无扩展/文本转换、稳定前缀；`git_file_diff` 目前由 workspace 导出/测试使用，HTTP 单文件实际走 `get_vcs_diff` → `git_diff_scoped(..., path)`。
- **HTTP/运行时**：`crates/cgear-server/src/workspace_api.rs:277` 的 `DiffQuery` 与 `:462` 的 `get_vcs_diff`；路由在 `crates/cgear-server/src/http_ws.rs:1203`（Direct-IP 配对认证、线程工作区根，保留）；TS `src/runtime/rpcClient.ts:775,857` 的 `VcsDiffOptions`/`fetchVcsDiff`，`src/runtime/registry.ts:1850`。注意 `fetchVcsDiff` 当前声明返回 `GitFilePatch`，服务端实际返回 `VcsDiffSnapshot`，接线时应统一为 `VcsDiffSnapshot`。
- **UI**：`src/ui/ChangesTab.tsx:894` 的请求键、`:1594` 的 `loadScopedDiff`、`:1001` 的补丁分段解析、`:2799` 的 `selectFile`。当前每次选择/刷新清空并加载整包快照，截断后只能重新选文件，没有文件级缓存。
- **本地范围**：`GitDiffScope` 为 `Working/Staged/Unstaged/BranchBase/Commit/Checkpoint`。`Working` 是 HEAD 与工作区比较（含暂存+未暂存，但不含未跟踪）；`Staged`/`Unstaged` 是本地已有语义；`BranchBase` 每次解析 merge-base；`Commit` 使用 `targetRef`（本地保留根提交 `show` 行为）；`Checkpoint` 是本地业务扩展。上游只有 `working-tree`/`branch-range`/`commit` 三种来源，不应为对齐上游删除本地 `Staged/Unstaged/Checkpoint`。

## 3. 建议的最小共享契约字段（本批未实现）

以下为后续批次方案；Rust `workspace.rs` 与 TS `contracts.ts` 必须同步，仅采用当前协议，不保留旧服务端能力探测或旧字段回退。`optional` 只用于真实可能缺失的值（未知清单、被省略的指纹、可选的完成 token）。

| 批次 | 类型/字段 | 用途 |
| --- | --- | --- |
| **A：元数据首屏 + 单文件定向** | `VcsDiffChangeType = change \| rename-pure \| rename-changed \| new \| deleted`；`VcsDiffFileStat { path, previousPath?, changeType, additions, deletions, fingerprint? }`；`VcsDiffQuery` 增加 `metadataOnly`, `previousPath?`, `changeType?`, `mergeBase?`；`VcsDiffSnapshot` 增加 `files?: VcsDiffFileStat[]`, `patchesDeferred: bool`, `incomplete: bool`, `mergeBase?` | 整范围 `metadataOnly` 返回元数据、空补丁与 `patchesDeferred: true`；单文件继续用现有 `path`，显式带 `previousPath/changeType` 时不需再扫全量重命名；`BranchBase` 回显并接受 `mergeBase` 固定本次比较；无法得到完整清单时显式 `incomplete`，不静默漏未跟踪 |
| **B：≤32 文件分组 + 指纹** | `VcsDiffFileInput { path, previousPath?, changeType }`；`VcsDiffQuery.files?: VcsDiffFileInput[]`（1..=32，与 `path` 互斥），`includeFileFingerprints: bool`；`VcsDiffFilePatch`（或扩展 `GitFilePatch`）含文件元数据 + `patch, truncated, binary, fingerprint?`；`VcsDiffSnapshot.patches?: VcsDiffFilePatch[]`, `diffHash?` | 分组返回真正逐文件结果，避免用一个 `truncated/binary` 代表整组；未返回文件由调用方该项重读；指纹只在请求时返回，补丁响应与预览使用同一指纹供缓存复用；`diffHash` 用于后续全文展开绑定 |
| **C：未跟踪增量续读（+ 可选全文）** | `VcsDiffQuery` 增加 `trackedOnly: bool`, `completionToken?`, `completionDelta: bool`；`VcsDiffSnapshot` 增加 `completionToken?`, `completionMode?: "unchanged" \| "append-files"`；可选 `VcsDiffFileContentsInput/Result` 含旧/新路径、范围与 `changeType` | 首屏先返回已跟踪元数据，第二次请求只追加未跟踪文件；结果变化/重命名不可追加时返回完整结果；只有产品需要展开截断补丁时才加全文接口，且明确 1 MiB、拒二进制与工作区路径约束 |

**HTTP 接线**：现有 `/api/threads/{thread_id}/vcs/diff` 标量参数可继续用 GET；`files` 数组不要编码进 query，建议同路径增加 JSON 请求体（`VcsDiffQuery`）并由 TS 同批切换，不保留两套兼容分支。若采用共享请求类型，校验 `files.len() <= 32`、同组同一范围、`file` 与 `files` 互斥，并按现有 `AuthScope::OrchestrationRead` 鉴权。

## 4. 真实接线位置

| 层 | 位置 | 建议接线 |
| --- | --- | --- |
| 共享契约 | `crates/cgear-contracts/src/workspace.rs:270,438`；`src/contracts.ts:228,326` | 同步新增类型/字段；`workspace.rs` 是源，TS 逐字段镜像；不改 `schema.sql`/数据库 |
| Workspace Rust | `crates/cgear-workspace/src/vcs.rs`：参数/有界执行（:308-505）、路径与重命名（:544-765）、范围比较（:1777） | 新增元数据扫描（`--raw --no-abbrev --numstat -z`，不读补丁）、文件/分组定向补丁、固定 `mergeBase`、逐文件预算与指纹；复用现有字面量 pathspec、重命名配对、UTF-8/二进制边界与临时目录隔离 |
| Workspace 导出 | `crates/cgear-workspace/src/lib.rs:52-58` | 导出新查询函数与必要常量；不改变现有 `git_file_diff`/`git_diff_scoped` 调用方 |
| Server HTTP | `crates/cgear-server/src/workspace_api.rs:277,462`；`crates/cgear-server/src/http_ws.rs:1203` | 扩展 `DiffQuery`（或新 `VcsDiffQuery` 解析）与 `get_vcs_diff` 分派；保留 Direct-IP 路由、线程根解析、鉴权；截断文件/增量状态在服务进程内按仓库与参数隔离 |
| TS 客户端 | `src/runtime/rpcClient.ts:775,857`；`src/runtime/registry.ts:1850` | 扩展 `VcsDiffOptions` 与查询序列化/请求体；把返回类型改为 `VcsDiffSnapshot`；保持现有 Direct-IP HTTP 基址与 AbortSignal |
| TS UI | `src/ui/ChangesTab.tsx:894,1001,1594,2799` | 首屏加载 `files` 元数据；选中/可见文件按 ≤32 和行数预算请求 `patches`；缓存键包含环境、线程、范围、`mergeBase/baseRef/targetRef`、忽略空白与指纹；无指纹或范围变化失效，保留批注与行选择键 |
| 测试落点 | `crates/cgear-workspace/tests/vcs_large_diff.rs`、`workspace_integration.rs`、`crates/cgear-server/tests/peer_handoff_integration.rs`；`src/runtime/smoke.test.ts`、`src/ui/changesAutoRefresh.test.tsx`、`src/ui/reviewCommitAnnotations.test.tsx` | 现有路径/重命名/截断用例回归；新增批次行为与边界用例；请求 URL/响应 mock 随协议同批更新 |

## 5. 范围、路径与续读边界

- **范围映射**：`Working` 对齐上游 `working-tree`（含未跟踪时必须走临时 index 或显式 `incomplete` + 完成请求）；`BranchBase` 对齐 `branch-range`，用 `mergeBase` 固定；`Commit` 对齐 `commit`（保留本地根提交行为，明确浅克隆缺父提交错误）；`Staged/Unstaged/Checkpoint` 是本地扩展，分组与单文件读取沿用其固定比较目标，不向共享契约塞上游 `sourceKind` 代替本地 `scope`。
- **路径/重命名**：文件路径保持 workspace 相对路径；旧、新路径都按字面量 pathspec 传入；`changeType` 与 `previousPath` 由服务端确认，不能只信客户端；纯重命名不产生内容 hunk，特殊字符路径沿用 Git C 风格转义；嵌套工作区不得泄漏仓库根目录文件。
- **未跟踪**：只有工作区/未暂存类范围有未跟踪项；分组按 tracked/untracked/rename 拆分读取，避免为每组复制整个临时 index；未跟踪上限与忽略规则需显式定义并有测试，不能把被忽略/消失/超限文件静默当成空 diff。
- **指纹**：必须基于实际旧/新内容与影响 diff 的 Git 属性/配置；预算不足、竞态、未支持转换或无法确认时省略。客户端把“指纹相同”作为复用补丁缓存的必要非充分条件，刷新仍以当前范围/参数为准；不能以文件修改时间或大小作为缓存依据。
- **续读**：先做文件级重读与 `trackedOnly` 二次补齐；没有上游依据的字节偏移/行游标不要凭空加入契约。若后续确需超大单文件分页，应作为本地新协议单独评审，并明确与上游 1 MiB 截断语义的差异。
- **范围外**：本次不修改共享契约/schema/运行时/UI/依赖/共享文档/verify；不新增能力探测、旧版本回退或兼容测试；不触碰线上服务与数据库。

## 6. 测试清单（后续实现批次使用，本批不新增业务测试）

1. **Rust 元数据/范围**：`metadataOnly` 不启动补丁读取、返回完整 `files`/增删行/变更类型；整仓超 120 KB 后末尾文件仍在元数据；`Working/Staged/Unstaged/BranchBase/Commit/Checkpoint` 范围不串文件；无 HEAD 根提交、无效/缺失 base、固定 `mergeBase`。
2. **路径/重命名/未跟踪**：`[literal].txt`、空白路径、制表符/换行/非 ASCII、嵌套工作区；staged/unstaged/commit 的重命名纯改/改名带编辑、旧路径和新路径查询、C 引用路径；未跟踪文本/二进制/超大 UTF-8、忽略文件、消失文件、超过文件数/字节上限、重命名为未跟踪的回退。
3. **分组与上限**：1..=32 文件、跨来源拒绝、`files` 与 `path` 互斥、组内一个文件截断不污染其他文件、被截断文件可单独重读、单文件 1 MiB/整组 120 KB 边界、二进制和模式变更逐文件标记。
4. **指纹**：关闭时不返回；开启时稳定返回、编辑/模式/属性变化失效；128 KiB/1 MiB 预算、超过预算省略、竞态/模式/属性/ replace ref/外部过滤省略；预览与单文件/分组补丁指纹一致；缺失指纹强制客户端重读。
5. **续读**：`trackedOnly` 首屏不含未跟踪；无新增返回 `unchanged`；新增未跟踪返回 `append-files`；重命名导致不可追加时完整回退；token 过期/重用/参数不匹配回退；同一进度不重复返回已跟踪文件。
6. **HTTP/TS/UI**：鉴权与线程根不变；大分组请求体/响应正确解析；`fetchVcsDiff` 类型与真实返回一致；缓存键隔离环境/线程/范围；按可见性和 ≤32 文件分批、刷新保留未变补丁、失败重试、截断重读；现有多视图/虚拟化/批注测试回归。

## 7. 验证（本记录仅文档）

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `node scripts/check-repo.mjs` | 通过：5 项结构检查，0 违规 |
| `git diff --check` | 通过：无空白/补丁格式错误 |

未修改 TS/业务代码，无受影响的定向 `nsh test` 用例，因此未运行 NSH 定向业务测试；未运行 Rust 业务测试，未接触真实服务、配置或数据库。

## 2026-12-24 主线集成进展

本节更新以上基线的缺口。对照同一上游版本的 `GitVcsDriverCore.ts`、`DiffPanel.tsx` 与 `packages/client-runtime/src/state/review.ts`。

- 已配对的只读会话可用 `GET /api/threads/{threadId}/vcs/diff?scope=commit&targetRef=<sha>&metadataOnly=true` 读取清单。分支比较使用 `scope=branch_base`。清单来自同一次 Git 的 NUL 分隔 raw 与 numstat 输出，超出 16 MiB 明确报错。包含原路径、当前路径、变更类别、增删行与二进制标记。分支清单返回 headRef 和 mergeBase，后续组和单文件请求使用该对提交，刷新才重新取基点。
- 同一路径 POST 接收单个比较范围的 1–32 个文件，路径按字面处理。每组最多读取 120,000 字节补丁，只返回能匹配请求且完整的文件段。界面按清单顺序消费连续完整段，组首未返回时单独读取该文件。独立文件上限 1 MiB，整仓和检查点仍为 512 KiB。单文件超限显示截断。
- 提交和分支对比先取清单，每组最多 32 个文件或 3,000 个变更行，首文件可单独超过行预算。可前后翻页和按文件跳转。切换范围、线程或环境后丢弃旧请求。工作区文件沿用状态列表与单文件请求，多仓检查点仍走轮次接口。
- `cargo test --offline -p cgear-workspace -- --test-threads=1` 116 项通过。含特殊路径和重命名、根提交、二进制、容量边界、提交变动后保留原比较和分组截断。服务端 `peer_handoff_integration phase2_workspace` 1 项通过，含 GET、POST 和非法参数。Rust 整理比较参数后重跑以上用例。
- `nsh check`、`nsh test` 647 项、隔离 Web 打包及 Chromium `drive.mjs --approval` 138 项通过。证据目录 `2026-12-23T21-28-23-879Z-84459137-b043-45be-9877-a43fb044a7e2`。真实 33 文件提交记录清单及 32、1 两次分组请求，浏览器显示末文件正文。单文件回退和返回首组另由 NSH 夹具验证。
- 仍缺指纹缓存、未跟踪文件的两阶段增量补齐和整文件展开。采用显式分页，未移植按滚动位置自动预取。超限单文件没有字节续读入口。

## 2026-12-24 固定提交范围的补丁缓存

对照同一上游版本的 `GitVcsDriverCore.ts` 第 8664–9109 行及 `useReviewFilePatches.ts`。清单通过 `includeFileFingerprints` 请求指纹，分组读取同时返回可验证的路径和指纹映射。指纹覆盖完整对象 ID、文件模式、路径、重命名来源、空白选项、Git 配置和有效属性。服务端核对分组读取前后的配置与属性以及补丁中的完整对象 ID。属性或配置无法读取时放弃复用。子模块、工作区可变内容和超出属性读取预算的路径不参与。

Changes 每个实例使用最多 256 条、约 200 万 UTF-16 单元的内存缓存，切线程或环境清空。仅清单与分组指纹一致的完整补丁可复用。独立文件回退、截断补丁、没有指纹的数据不缓存。

Rust `vcs_large_diff` 10 项和 NSH 文件窗口及批注 16 项通过，覆盖文件属性变化、差异算法变更、仅部分文件变化、内存上限、迟到请求和环境隔离。工作区文件内容哈希及未跟踪增量仍待后续。

2026-12-24 主线合验使用打包 Web 与隔离 Chromium。33 个文件的提交先请求元数据，再按 32 和 1 个文件读取。返回首组没有新增补丁请求，修改 `.git/info/attributes` 后刷新只重读 `review-00.txt`。服务端 `phase2_workspace_vcs_checkpoint_fs_and_pty` 通过。

## 2026-12-24 固定版本整文件展开

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/review.ts`、`apps/server/src/vcs/GitVcsDriverCore.ts` 第 9556–9755 行及 `apps/web/src/lib/diffFileContents.ts`。C-Gear 的分支比较固定在合并基点与提交，而上游的分支比较读取工作区新侧。这里严格沿用本地清单中的两个版本。

- `POST /api/threads/{threadId}/vcs/diff/contents` 需要 `OrchestrationRead`。输入为 scope、headRef、baseRef、oldPath、newPath、changeType，返回 oldContents、newContents。提交比较由 Git 解析第一父提交，根提交允许空旧侧。分支比较核实传入的合并基点。只读取对应变更的原始 Git 对象，不接受分支名、越界路径、任意对象配对或子模块。每侧最多 1 MiB，拒绝含 NUL 和非法 UTF-8 的数据。
- 在文件列表中选择首个文件后可展开完整上下文。仅有文本差异块、补丁完整且存在两侧的文件提供入口。校验各块位置、内容、前后间隔和尾部，保留其余文件。读取失败时原补丁仍可用。换页、刷新、卸载或切线程会取消读取。
- `vcs_large_diff` 12 项及服务端 `phase2_workspace_vcs_checkpoint_fs_and_pty` 通过。NSH 覆盖多块、零行插入、CRLF、无末尾换行、忽略空白与错位拒绝。打包 Web 隔离 Chromium 的 `review-contents` 验证读取补丁后改写工作区仍能展开原提交上下文，并可再次折叠。
- 未覆盖工作区可变文件、检查点、PR 或按块逐段展开。截断补丁仍不能续读。

## 2026-12-24 工作区整文件展开

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `GitVcsDriverCore.ts` 第 9604–9755 行、`DiffPanel.tsx` 与 `diffFileContents.ts`。同一 contents 接口对 working、staged、unstaged 使用空 headRef 和 baseRef。按清单的 Git 范围解析原始变更行，校验两侧文件名和变更类型。已暂存文件的新侧读取索引指向的对象，磁盘版即使被删除也不影响暂存区展开。只对需要读取工作树且没有对象 ID 的新侧访问磁盘，排除子模块和符号链接，使用工作区路径检查与有界读取。Linux 通过 openat2 限制在工作区目录下且不跟随符号链接。

Git ident 属性处理通过独立探针区分布尔属性和字面值 set。保留 1 MiB、文本与补丁位置检查。没有为外部 clean 过滤器添加内容转换，转换不一致时拒绝展开。Linux 缺少 openat2 的宿主无法完成磁盘侧展开。未跟踪文件没有旧侧，未增加展开入口。

临时仓库 `vcs_large_diff` 16 项通过，覆盖部分暂存、重命名、链接替换、ident、二进制、非法 UTF-8 和长度限制。NSH 测试覆盖带空格和转义文件名、缺失一侧及多文件拒绝。隔离 Chromium 使用同一文件的三个不同版本验证各范围的增删行与展开、收起，并验证未暂存文件在点击前变化时拒绝展开。

本批与 B50 视口恢复合验。NSH 类型检查与 Web 打包通过，NSH 全量 669 项、隔离 Chromium 144 项通过。Rust 离线全工作区 439 项通过，默认忽略的 Claude CLI 回环和已认证 Codex 模型探测两项未运行。

## 2026-12-24 工作区分组与未跟踪文件补齐

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/vcs/GitVcsDriverCore.ts` 第 7648–7704、8085–8148、9240–9476 行与 `apps/web/src/components/DiffPanel.tsx`。Changes 的 Review all 保留逐文件入口。已暂存范围只读索引，工作区和未暂存范围先请求 `metadataOnly=true&trackedOnly=true`，显示首组，再携带 `completionToken` 请求 `completionDelta=true`。切换范围、文件或线程会取消旧请求。

服务端最多保留 16 份一次性清单，30 秒过期，按会话、线程、工作区、范围、空白与指纹选项核对。超过两万条或路径合计超过 2 MiB 时不发令牌。补齐时重算清单，已有项完全相同时返回 unchanged 或 append-files。令牌不可用、出现重命名或原有统计变化时返回完整替换。可变工作区未缓存补丁，同路径同统计的内容变化仍需手动刷新。

Git 在私有临时目录中复制索引，按 NUL 分隔的字面路径添加 intent-to-add，读取后清理。未跟踪路径列表上限 16 MiB，最多 5,000 项、合计 256 MiB。超限、嵌套仓库或特殊文件会报错，可改用逐文件入口。分组超限仍回退单路径预览，超大未暂存重命名可能仅看到新路径内容，未实现字节续读。

离线 Rust 全工作区 442 项通过，默认忽略的两项未运行。临时仓库覆盖未出生 HEAD、子目录、忽略项、换行文件名、空文件、二进制、重命名展开和真实索引字节不变。HTTP 覆盖增量、重放、清单变化与错误参数。NSH 类型检查、670 项全量测试与 Web 打包通过。隔离 Chromium `drive.mjs --approval` 145 项通过，含 `review-untracked` 请求顺序、翻页查看新增文件与暂存区检查。
