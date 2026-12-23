# A65 源码行回跳（当前工作树文件到行）

- **日期**：2026-12-24
- **本地基线**：`7cfce9e3f0c9e0895a5ef5e56c7a5fc29baf193e`（`7cfce9e`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/RightPanel.tsx`
  - `src/ui/reviewDiff.ts`
  - `src/ui/reviewDiff.test.ts`
  - `src/ui/reviewCommitAnnotations.fixture.tsx`
  - `src/ui/reviewCommitAnnotations.test.tsx`
  - `docs/t3/audit/a65-open.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、共享契约/schema/runtime、`src/ui/Workspace.tsx`、`src/ui/FilesTab.tsx`、`src/ui/reviewSession.ts`、依赖、`.agents/skills/verify/`、共享文档（`docs/t3/audit/review-workspace.md`、`ROADMAP.md`、`delivery-matrix.md` 等）及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络。

## 1. 上游依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/DiffPanel.tsx`（`openDiffFile`、`workingTreeImagePath`） | `openDiffFile` 只解析并打开 diff 文件路径，不给出行号；`workingTreeImagePath` 只允许仍处于工作树的未提交/分支视图看到当前版本，历史提交不能当作当前文件 | ChangesTab 只对当前工作树/暂存/未暂存本地 diff 规划源码回跳；提交、分支基点、checkpoint 等历史/快照上下文明确拒绝，不把历史版本称为当前文件 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx`（`annotationSide`、`beginComment`、`relocateDiffReviewComment`、`renderAnnotation`） | 批注按真实文件、行侧与范围锚定；删除行在 old/deletions 侧；刷新后随新 diff 重定位，无法定位时不猜测 | 复用本地 `resolveReviewAnnotations` 的单行/范围重定位结果；只允许 `new` 侧、非删除、非重命名的可定位行；旧侧/删除/重命名/未定位行拒绝跳转；移动后的行仍要对当前文件内容再校验 |
| `T/apps/web/src/diffFileActions.ts`（`resolveDiffPathForWorkspace`、`openDiffFilePrimaryAction`） | 拒绝绝对路径、Windows 盘符/UNC、`..` 与越出工作区的路径，规范化相对路径后再交给文件面板 | `normalizeReviewSourcePath` 拒绝空路径、控制字符、绝对/盘符/URI/`..` 路径，规范化 `./` 与重复斜杠；只接受工作区根仓库相对路径 |
| `T/apps/web/src/rightPanelStore.ts`（`openFile`、`normalizeRevealLine`） | 文件标签保存相对路径与正整数 `revealLine`；打开文件时可传行号并定位 | `RightPanel.onOpenFile(path, line?)` 透传可选行号；`RightPanel` 切到 Files 标签并调用现有 `Workspace.openFileInInspector(path, line?)`，由既有 `FilesTab.requestedFileLine` 定位到行 |
| `T/apps/web/src/components/files/FilePreviewPanel.tsx`（`resolveRevealLine`、`scrollToLine`） | 文件查看器对请求行进行边界处理并滚动/定位 | 未修改 `FilesTab`；复用其既有 `requestedFilePath/requestedFileLine` 读取、选行和聚焦逻辑 |

说明：上游 `DiffPanel` 本身没有“点击 diff 批注跳到文件第 N 行”的参数链路；其文件打开只传路径。本批在不改共享契约和 `Workspace`/`FilesTab` 的前提下，组合上游的工作树版本门槛、批注侧别/重定位语义与路径安全规则，接入本地已有的 `Workspace.openFileInInspector(path, line?)` -> `FilesTab` 行定位能力。

## 2. 本批改动

### 2.1 `src/ui/reviewDiff.ts`

- **删除文件标记**：`ReviewDiffLine` 增加 `fileDeleted`，解析 `deleted file mode` 与 `+++ /dev/null`；修正删除文件在 `oldPath !== newPath` 回退时被误当作 `previousPath` 重命名的问题，删除行保持 `fileDeleted=true` 且不携带伪造的 `previousPath`。
- **源码回跳规划**：
  - 新增 `normalizeReviewSourcePath`、`reviewSourceJumpForResolved`、`reviewSourceJumpForTarget` 及 `ReviewSourceJumpReason`/`ReviewSourceTarget`。
  - 仅允许 `working`、`unstaged`、`staged` 本地 diff；其余（`commit`、`branch_base`、`checkpoint`）统一返回 `historical`，不提供历史版本冒充当前文件的路径。
  - 拒绝未定位行、旧侧（`old`）、删除行/删除文件、`previousPath` 重命名/复制、非工作区根仓库（含 `repositoryKey`、非空 `repositoryName`、非根 `repositoryRelativePath`）、不安全路径、缺失/越界/非连续行号及非新增/上下文行。
  - 单行与范围都生成 `{ path, startLine, endLine }`；范围回跳使用起始行，路径规范化为工作区相对路径。
- **当前文件漂移校验**：
  - 新增 `reviewSourceSnapshotsFromResolved`/`reviewSourceSnapshotsFromTarget` 与 `verifyReviewSourceContent`。
  - 在打开前用当前工作区文件内容核对目标行号与行文本（兼容 CRLF）；文件不存在、二进制、行号越界、内容变化或行号漂移均返回 `drifted`，不跳转到错误行。截断文件仅在目标行位于已返回前缀且文本匹配时通过。
- **提示文案**：新增 `reviewSourceJumpReasonMessage`，为历史、旧侧、删除、重命名、路径不安全、跨仓库、未定位、漂移与无效行给出明确说明。

### 2.2 `src/ui/ChangesTab.tsx`

- **安全可定位入口**：
  - 批注卡片的文件/行位置改为按钮（`vcs-review-annotation-open-${id}`，可访问性标签 `Open <location> in Files`），点击后重新读取当前活动上下文与已解析批注，而不是使用渲染时旧闭包。
  - 批注输入区目标行改为按钮（`vcs-review-composer-open`，保留 `vcs-review-composer-target` 文本），草稿输入中也可点击打开对应文件行；点击不会清空草稿、选区或焦点状态。
- **打开前验证与隔离**：
  - 点击后按当前 `environmentId`/`threadId`/`activeReviewContext().key` 与当前 diff 加载键（`diffLoadedKey`）规划目标，调用现有 `registry.readFile` 读取当前工作区文件，经 `verifyReviewSourceContent` 校验通过后才调用 `props.onOpenFile(path, startLine)`。
  - 拒绝类目标（历史/旧侧/删除/重命名/不安全路径/跨仓库/未定位/无效行）不发起文件读取；漂移或读取失败只显示 `vcs-review-open-notice` 状态提示，不调用 `onOpenFile`。
  - 读取请求使用独立 `AbortController` 与世代号；切线程、切上下文、重载 diff、切仓库过滤、卸载组件或发起新请求时中止旧请求，迟到响应不会跨线程/上下文打开文件。打开成功后不主动重置草稿或行焦点；由既有 `reviewSession` 内存会话在 RightPanel 切回 Changes 时恢复草稿与目标。
- **既有行为保持**：单行/范围批注、Quote、键盘扩选、刷新重定位、草稿恢复与未定位提示、切线程/环境/仓库过滤隔离均未改动语义；`ChangesTabProps` 新增可选 `onOpenFile(path, line?)`。

### 2.3 `src/ui/RightPanel.tsx`

- `RightPanelProps.onOpenFile` 类型改为 `(path: string, line?: number) => void`。
- 新增 `openPanelFile(path, line?)`：有回调时切到 `files` 标签并调用 `props.onOpenFile(path, line)`；传给 `ChangesTab`（以及既有 `SubagentsTab`/`SideThreadPane`）。无回调时不切标签、不假装打开。
- 保留既有 `requestedFilePath` effect：Workspace 的 `openFileInInspector` 更新 `requestedFile` 后仍自动激活 Files；`FilesTab` 继续通过既有 `requestedFileLine` 定位、选中并聚焦目标行（未修改 `Workspace`/`FilesTab`）。

## 3. 专属测试与 fixture

### `src/ui/reviewDiff.test.ts`（共 17 项，原 14 + 新 3）

- 新增源码回跳规划测试：当前工作树单行/范围、`unstaged`/`staged` 本地范围、路径规范化的目标行；历史 scope 全部拒绝；旧侧/删除/重命名/跨仓库/不安全路径/未定位/非连续行拒绝；`fileDeleted` 与删除文件 `previousPath` 修正断言。
- 新增漂移校验测试：单行与范围、CRLF 兼容、行内容变化、上方插入导致行号漂移、行越界、二进制、缺失文件、截断文件前缀匹配与空快照拒绝。

### `src/ui/reviewCommitAnnotations.fixture.tsx` / `src/ui/reviewCommitAnnotations.test.tsx`（共 13 项，原 11 + 新 2）

- fixture 新增：离线 `registry.listFiles`/`registry.readFile` 假实现、当前工作文件内容可切换（drift/restore 按钮）、待处理读取挂起/释放、`openedFiles` 与 `readCalls` 日志、`ChangesTab`/`RightPanel` 外壳切换；无真实文件系统、服务或数据库。
- 新测试 1 **工作树批注/输入区回跳与安全拒绝**：历史提交批注点击不打开文件并显示历史提示；工作树输入区草稿点击打开 `src/work.ts@2` 且草稿文本保留；确认批注点击打开同一行；模拟当前文件漂移后再次点击不新增打开并显示漂移提示，恢复文件后可打开；旧侧删除行的输入区点击被拒绝且不新增打开。
- 新测试 2 **RightPanel -> FilesTab 到行、切标签草稿恢复与切线程隔离**：在 RightPanel 中工作树草稿点击打开后进入 FilesTab，`files-editor` 定位到 `src/work.ts, line 4`；切回 Changes 后恢复草稿文本与目标行；挂起读取后切换线程 B，释放读取不会打开线程 A 的 `src/work.ts@2`。
- 原 11 项隔离 UI 测试全部继续通过。

## 4. 验证命令与结果

仅在独立工作树执行隔离检查；未改 Rust crate，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做真实浏览器/Chromium 验证。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewDiff.test.ts src/ui/reviewCommitAnnotations.test.tsx src/ui/changesAutoRefresh.test.tsx src/ui/reviewSession.test.ts src/ui/rightPanelTabs.test.tsx src/ui/filesTab.test.tsx` | **67 passed, 0 failed**（`reviewDiff` 17、`reviewCommitAnnotations` 13、`changesAutoRefresh` 7、`reviewSession` 4、`rightPanelTabs` 5、`filesTab` 21） |
| `node scripts/check-repo.mjs` | 通过（`5 structural checks, 0 violations`） |
| `git diff --check` | 通过（无空白错误） |

## 5. 剩余缺口

1. **上游无逐行回跳参照**：`T/DiffPanel.tsx` 仅打开文件路径，没有行号参数；本批按本地 `Workspace.openFileInInspector(path,line?)`/`FilesTab` 现有能力组合实现。FilesTab 只接收单个行号，因此范围批注/引用仅跳到起始行，不展示行范围高亮。
2. **历史版本只读保护**：提交、分支基点、checkpoint 批注仍有批注/发送功能，但明确禁止跳到当前工作区文件；未提供“打开历史版本文件”功能，也不把历史版本显示成当前文件。
3. **暂存与漂移边界**：`staged`/`unstaged`/`working` 本地 diff 都必须在打开前通过当前工作区文件内容校验；若暂存后工作树又修改、文件被删除、变成二进制或行号越界，会拒绝跳转并提示刷新，不尝试猜测映射。
4. **路径与多仓范围**：仅支持工作区根仓库相对路径；绝对路径即使位于工作区内、嵌套子仓库、checkpoint 多仓库路径以及重命名旧/新路径都不会自动映射到 FilesTab。
5. **未做真实浏览器与全量回归**：只完成 NSH 0.11.0 无头隔离测试与指定定向回归，未做真实 Chromium 焦点/滚动/读屏验证，未运行全量 `nsh test` 或真实多仓服务端验证；未新增共享契约或后端接口。

## 主线集成 2026-12-24

合并后 NSH 557 项通过，隔离 Chromium 的 `drive.mjs --approval` 114 项通过。新增 review-source 从 6,000 行工作区改动点击批注位置，在 Files 实际检查 textarea 的 selectionStart 对应目标行。未覆盖历史文件或范围高亮。
