# A65 逐提交审阅和批注（UI 批 1）：提交/分支基点真实路径、批注上下文与焦点

- **日期**：2026-12-23
- **本地基线**：`4e40276ab8e78f21cff09f7fa9c7124acddf596f`（`4e40276`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewDiff.ts`（新增独立纯逻辑模块）
  - `src/ui/reviewDiff.test.ts`（新增 8 项纯逻辑测试）
  - `src/ui/reviewCommitAnnotations.fixture.tsx`（新增隔离 UI fixture）
  - `src/ui/reviewCommitAnnotations.test.tsx`（新增 5 项隔离 UI 测试）
  - `docs/t3/audit/a65-ui-batch1.md`（本记录）
- **未改动范围**：`crates/`（后端 Rust、workspace/contracts/schema 均未改）、`src/contracts.ts`、`src/runtime/`、共享契约、依赖、`FilesTab`、`RightPanel`、Git 组合操作/审批逻辑、`.agents/skills/verify/`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md` 及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络。

## 1. 上游与本地依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/packages/contracts/src/review.ts`（`ReviewBranchCommitsInput`、`ReviewDiffPreviewInput`、`ReviewDiffPreviewResult`、`ReviewDiffFileStat`） | 分支提交读取带 `baseRef` 与 `truncated`；diff 预览按来源标识；后续批次处理元数据首屏、分组、指纹等 | 提交列表截断与 100 条上限在 UI 侧对齐；base ref 选择器接入现有 `get_vcs_diff` 的 `baseRef`；后端契约缺口见第 4 节 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:getReviewBranchCommits`（`REVIEW_BRANCH_COMMIT_LIMIT = 100`、`:getReviewDiffPreview`、`resolveReviewMergeBase`） | 最多返回 100 条提交并返回 `truncated`；`baseRef` 参与分支范围计算 | 请求 `limit=101`（后端可接受上限 200），超过 100 条时截取前 100 条并显示截断提示；分支对比请求透传所选 `baseRef` |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx` | 按文件/行侧（deletions/additions）显示批注；刷新后 `relocateDiffReviewComment` 随新 diff 移动；文件已消失时保留草稿处理 | 批注锚定到真实文件路径 + old/new 行侧 + 行号 + 行类型；按行文本唯一匹配或上下文匹配重新定位；无法安全定位时标记而不猜测 |
| `T/apps/web/src/reviewCommentContext.ts`（`ReviewCommentContext`、`buildDiffReviewComment`、`relocateDiffReviewComment`、`resolveDiffReviewPosition`、`restoreDiffReviewCommentRange`） | 批注是结构化上下文（文件、行范围、引用 diff、文本），不只拼消息；上下文不跨来源混用 | 新增结构化批注记录（环境/线程/作用域/目标提交或基点/仓库/文件/行侧/行号/行类型/行文本/相邻上下文/备注）；每上下文隔离并在发送时带上下文与仓库定位 |
| `T/apps/web/src/components/DiffPanel.tsx`（commit menu、base ref Combobox、`reviewSectionId`、`composerDraftTarget`） | 提交菜单显示截断提示并保持打开时列表稳定；分支基点可选择 Automatic 或远程/本地引用；批注归属按 section/commit/thread 隔离 | 提交下拉保持当前选择并在刷新后校验；分支基点选择器含 Automatic 与本地/远程引用；切换提交/基点/仓库过滤/线程时不会把旧批注显示或发送到新上下文 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx` 的焦点与草稿提交 | 打开批注输入后聚焦；取消/提交后返回原行，避免键盘焦点丢失 | 输入自动聚焦；Escape 取消；提交/取消均将焦点还给触发行；切换上下文关闭草稿并清理焦点记录 |

本地只读依据（未修改）：

- `C/crates/cgear-server/src/workspace_api.rs:get_vcs_commits` 接受 `limit`（默认 30，后端 `git_list_branch_commits` 夹取 1..200）；`get_vcs_diff` 接受 `scope`、`targetRef`、`baseRef`、`ignoreWhitespace`。
- `C/src/runtime/rpcClient.ts` 现有 `fetchVcsDiff`、`listVcsCommits(limit)`、`fetchVcsBranches(options)`：本批只使用现有接口，不新增契约字段。
- `C/docs/t3/audit/review-workspace.md` A65 行：逐提交/分支对比、行批注、提交切换、真实路径与不可定位行是本批优先级。

## 2. 本批实质改动

### 2.1 `src/ui/reviewDiff.ts`（新增纯逻辑模块）

- **统一 diff 解析**（`parseReviewPatchSections`）：
  - 按文件头跟踪真实路径：`--- a/...` / `+++ b/...`、`rename from/to`、删除文件（`+++ /dev/null` 回退旧路径）、重命名记录 `previousPath`；支持 Git C 风格引号/八进制转义的路径（空格、制表符、UTF-8 字节）与无文件头时的单文件 `fallbackPath`。
  - 严格按 hunk 头计数消耗上下文/新增/删除行，得到 `oldLineNumber` / `newLineNumber` / 锚定侧（`old` 或 `new`）；修复了新增/删除内容本身以 `+++`/`---` 开头被误判为 meta 的问题。
  - 安全定位门槛：meta、hunk、截断标记、二进制输出、缺失真实路径、无 hunk 头、hunk 计数外的多余行、合并 diff（`@@@`）等行均不可批注（`annotatable=false`、`annotationKey=null`），UI 不渲染可点击批注按钮。
  - 保留仓库元数据（checkpoint 分仓 key/name/relativePath）并生成带仓库 key 的锚点键，避免不同仓库同名路径冲突；为每个内容行生成相邻内容摘要用于重定位消歧。
- **结构化批注与重定位**：
  - `createReviewAnnotation` 生成携带 `contextKey`、上下文标签、环境/线程/作用域/目标/基点/仓库、真实文件路径、行侧、行号、行类别、行文本、相邻上下文与备注的记录；空白备注或不可定位行拒绝创建。
  - `resolveReviewAnnotations` 优先精确锚点；锚点不在时仅在行文本唯一或上下文唯一匹配时迁移并返回 `Moved to Lx`，重复/歧义/缺失时标记 `Line not found in current diff` 且不附着到任何行。
  - `reviewLocationLabel` / `formatReviewMessage` 输出带上下文标签、仓库前缀（含嵌套仓库相对路径）、行侧、行文本围栏和备注的消息；未定位批注明确说明原始锚定行，不静默丢弃或误归到其他行。
- **纯逻辑测试**：覆盖多文件/重命名/删除/引号路径/`+++` 内容行、无文件头 fallback、不安全工作区行、重定位精确/唯一移动/歧义拒绝/缺失拒绝、跨仓库同名路径隔离、消息格式与未定位提示。

### 2.2 `src/ui/ChangesTab.tsx`

- **所有差异范围的行批注**：
  - working/staged/unstaged、`branch_base`、`commit`、checkpoint（含多仓合并与分仓过滤）均通过统一解析器渲染行；工作表不再依赖单一 `patch.path`，commit/branch_base 多文件行获得真实路径与 old/new 行侧；批注列表和发送消息显示真实路径/仓库前缀。
  - 保持 A66 的 NSH `List` 统一/左右两种差异视图与行虚拟化；列表按作用域、选中文件、checkpoint 仓库重建键，避免跨视图滚动/行标识复用；保留 A54 检查点回退与 A60 后台轮询/A64 分仓与截断展示。
- **提交切换**：
  - 提交列表请求 `limit=101`，超过 100 条时截取前 100 条并显示 `Showing the latest 100 commits.` 截断标记（`vcs-commits-truncated`）；提交请求带 `AbortController`，响应落地前校验世代、环境、线程与中止状态。
  - 切换提交保留/校验当前选择；手动刷新重新读取列表并重载当前提交 diff；选中提交失效时选第一条并对应重载；切换分支或后台检测到分支/HEAD 改变时清空提交选择，避免旧提交列表/批注错配。
  - 提交下拉在刷新提交列表时保持旧选项与焦点（加载失败保留旧列表并展示错误），选择后保持选择器焦点。
- **分支基点选择**：
  - `branch_base` 工具栏新增 Base 选择器（`vcs-base-ref-select`）：进入范围/手动刷新时按需读取全部引用（local+remote），提供 Automatic（服务端检测）与除当前本地分支外的引用选项；手动刷新与 `-w` 切换保留所选 `baseRef` 并请求对应 diff；刷新失败时仍可回退 Automatic。
  - 显式 `baseRef` 传入现有 `fetchVcsDiff`，diff 头显示实际比较目标；分支名或所选基点变化会切换批注上下文。
- **批注上下文与隔离**：
  - 每条批注记录环境/线程/作用域/目标提交或基点/选中 checkpoint 模式与范围（含 checkpoint 仓库过滤），活动列表按当前上下文过滤；同一线程内切回原提交/基点可恢复对应批注，但切换到其他提交/基点/工作范围时不会显示或发送旧批注。
  - 切换线程/环境清空批注、草稿与焦点记录；checkpoint 多仓按行所属仓库 key 过滤活动批注与发送范围（选 web 仓库时仅显示/发送 web 批注，同名根仓库路径不会误命中），切回 All repositories 恢复其他仓库批注；跨仓库/跨文件/多匹配不迁移到错误位置。
  - checkpoint 仓库过滤切换会关闭当前批注草稿；上下文变化同样关闭草稿，避免把旧上下文草稿加到新上下文行上。

### 2.3 批注交互与焦点

- 批注输入沿用自动聚焦；新增 `Escape` 取消（同时通过 `keymap` 绑定确保输入框内生效）。
- 提交批注或取消/按 Escape 后，焦点返回触发行按钮（按键 Enter/Space 可再次打开同一行批注）；切换上下文/刷新/卸载时清理焦点记录，虚拟化行卸载时移除引用。
- 批注列表显示活动上下文标签（`Context: ...`）、真实路径/仓库定位、行侧与状态；已移动批注显示 `Moved to Lx`，无法定位批注保留在列表中并提示 `Line not found in current diff`，不渲染高亮、不伪造行号；编辑/删除/清空均只作用于当前活动上下文（或当前仓库过滤）的批注。
- 发送 review 时只取当前活动上下文/仓库过滤的批注，按最新解析行号格式化；在异步发送返回后校验世代、环境/线程与上下文，只清除实际发送的批注 id，不清除发送期间切换或新建的其他上下文批注。

## 3. 专属测试

### `src/ui/reviewDiff.test.ts`（8 项纯逻辑测试）

1. 多文件 patch 解析：真实路径、old/new 行侧与行号、重命名 `previousPath`、删除文件、引号/八进制 UTF-8 路径、hunk 内 `+++` 内容行保持 add。
2. 无文件头 fallback 仅对单文件工作表生效；无真实路径时不可定位。
3. 不安全行拒绝：hunk 计数外多余行、坏 hunk 头、合并 diff、无 hunk 内容行、截断标记、二进制补丁均不可批注。
4. Git C 风格路径反转义（UTF-8 八进制、tab、引号、普通含空格路径）。
5. 批注创建：真实路径、行侧、行类、相邻上下文、空白备注/不可定位行拒绝。
6. 重定位：精确保持、唯一移动（`Moved to L3`）、歧义重复拒绝、缺失行拒绝并保留原行号。
7. 跨仓库同名路径隔离：相同 `src/...` 在不同 repositoryKey 下解析互不命中，web-only 视图下根仓库批注保持未定位。
8. 消息格式化：上下文标签、仓库相对路径、行文本围栏、备注、未定位说明、空批注标题。

### `src/ui/reviewCommitAnnotations.fixture.tsx` / `src/ui/reviewCommitAnnotations.test.tsx`（5 项隔离 UI 测试）

fixture 使用假网络路由与包装后的 `fetchVcsDiff`，记录最近请求选项、支持挂起/释放 diff 响应，并继承 A64 的 checkpoint 多仓假响应；无真实文件系统、服务或数据库。

1. **commit 批注与切换**：多文件 commit 中删除行/第二文件新增行使用真实路径与行侧；添加后焦点回原行、Enter 重开、Escape 取消并再次回焦；切到第二个 commit 后旧批注隐藏且上下文标签更新，返回第一个 commit 恢复其批注；发送消息只包含当前 commit 上下文与真实路径，随后清空。
2. **branch_base 基点选择与重定位**：自动请求不带 baseRef 显示 `HEAD vs main`；添加批注后选择 `release` 发出 `baseRef=release` 请求，新上下文不显示旧批注；手动刷新保留 `baseRef=release`；服务端刷新导致行唯一移动显示 `Moved to L3`，随后行消失显示 `Line not found in current diff` 且保留批注；发送带上下文与未定位说明且不含旧上下文批注；切回 Automatic 恢复其独立批注。
3. **checkpoint 多仓同名路径**：根仓库与嵌套 web 仓库同路径 `src/shared.ts` 的批注以 `api · ...` / `web (packages/web) · ...` 区分；切换到 web 仓库过滤后仅显示/发送 web 批注，根仓库批注不误命中且切回 All repositories 仍保留。
4. **过期响应与线程隔离**：挂起第二个 commit 的 diff，切回第一个 commit 后释放旧响应，界面保持第一个 commit 内容；添加批注后切到另一线程再切回，旧线程批注已清空，不跨线程归属。
5. **提交列表截断**：假服务返回 101 条提交时 UI 只保留 100 条并显示截断标记。

## 4. 验证命令与结果

仅在独立工作树运行 NSH 检查/测试与结构检查；未改动 Rust crate，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做浏览器/Chromium 验证。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewDiff.test.ts` | **8 passed, 0 failed** |
| `nsh test src/ui/reviewCommitAnnotations.test.tsx` | **5 passed, 0 failed** |
| `nsh test src/ui/changesAutoRefresh.test.tsx` | 通过：**6 passed, 0 failed**（A60/A66 回归） |
| `nsh test src/ui/changesRefresh.test.ts` | 通过：**6 passed, 0 failed** |
| `nsh test src/ui/checkpointDiffRepositories.test.ts` | 通过：**6 passed, 0 failed**（A64 回归） |
| `nsh test src/ui/checkpointDiffRepositories.test.tsx` | 通过：**3 passed, 0 failed**（A64 UI 回归） |
| `nsh test src/ui/checkpointRollback.test.tsx` | 通过：**4 passed, 0 failed**（A54 回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |

## 5. 剩余缺口与后续批次

1. **行范围批注**：本批仅支持单行批注（add/del/context），未移植上游 `SelectedLineRange` 与跨行范围批注/范围标签/跨 hunk 限制；也未提供编辑器内批注卡片与原文行回跳。
2. **持久化与跨线程定位**：批注仅保存在当前 ChangesTab 实例内存与当前线程/上下文键中；切换线程/环境按隔离要求清空，刷新页面不恢复，未接入 `composerDraftStore` 式结构化草稿/评论持久化，也没有从消息/草稿点击回跳 FilesTab 源行的能力（A71 仍独立）。
3. **后端契约缺口未改**：无上游 `getReviewDiffPreview` 的 `metadataOnly`/`files`/`patchesDeferred`/指纹缓存/`completionToken`、`ReviewDiffFileContents` 全文展开；提交列表接口只接受 `limit`，不支持 `baseRef`/分页游标，前端只能按服务端自动基点展示列表，分支基点选择只影响 diff 不影响提交列表；`truncated` 通过请求 101 条并在 UI 截断推导，尚未由契约显式返回。
4. **提交切换边界与过期归属**：已处理提交/基点/线程/仓库隔离与未定位批注，但未实现显式合并基点（merge-base）确认弹窗或手动选择合并基点提交；无法安全定位的批注不自动删除，需用户自行删除或切换回原上下文。
5. **真实浏览器与全量回归**：仅完成 NSH 无头隔离测试；真实浏览器/Chromium 的虚拟化滚动与键盘焦点、线上服务端真实多仓差异、移动端/读屏表现及全量 `nsh test` 仍待协调者做浏览器集成；共享路线图/矩阵/审计记录未改。
