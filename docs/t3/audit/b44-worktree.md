# B44 多仓任务目录 Git 底层 · 2026-12-24

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/workspaceFolders.ts`、`apps/server/src/workspace/TaskFolders.ts`（`plan`、`create`、`createRepositoryWorktree`、`allocateRoot`、回滚）与 `apps/server/src/workspace/WorkspaceFolders.ts`。

在 `GitWorktreeBackend` 上增加公开固有方法 `prepare_task_folder(repo_root, thread_id, base_ref, repositories)`，只处理 Git 工作区准备；不修改共享 trait、orchestrator、持久化、选择界面、生命周期接线、共享文档或运行时。Direct-IP 与现有单仓 `prepare_worktree` 路径不变。

- 入口：`worktree.rs` 以 `#[path = "task_folder.rs"] mod task_folder;` 引入新模块；方法在 `task_folder.rs` 实现并沿用现有 `validate_repository`、`resolve_base_commit`、单仓工作树清理和工作树路径规则。
- 重新校验：调用 `folders::scan_project_folders`。拒绝空列表、绝对路径、父目录穿越、NUL、经真实路径逃出工作区、未出现在扫描结果中的路径、非 Git 目录、路径重叠、重复仓库（规范化路径或 Git common dir 相同）以及没有提交的仓库。相对路径保留扫描得到的层级；裸仓库不会被当作选中仓库。
- 项目根：Git 项目根按现有单仓逻辑在受管工作树目录下创建工作树（`base_ref` 支持现有 `-`、分支、标签和远端引用解析）；普通容器只创建空目录，不复制也不链接共享文件，传入任何 `base_ref` 都拒绝。选中的子仓库均从各自 `HEAD` 创建独立的 `mmq/<short_thread_id>` 分支并挂载在任务目录对应的相对路径。
- 绑定：返回现有 `WorkspaceBinding`（`Worktree` / `GitWorktree`），`root_path` 为隔离项目根（每个线程受管目录 `worktree_path_for_thread`），`branch` 为线程分支名；Git 项目根带项目根的 `base_commit`，普通容器为 `None`。
- 目标与所有权：创建前检查任务目录和各仓库分支；已有目录、断链符号链接、已有分支或父级不是目录（包括项目工作树检出的已占用嵌套目标）一律拒绝，不覆盖、不接管。重试在存在残留目标或分支时拒绝。
- 失败清理：按创建逆序只清理本次新建且仍指向本次基础提交、HEAD 未前进、工作树状态完全干净（含 ignored/untracked）的分支与链接工作树；再逆序移除本次新建且已空的目录。带本地修改、额外提交、无法验证归属或删除失败的工作树/分支/非空目录保留，错误信息追加 `cleanup failed` 以及具体路径、仓库和分支提示；清理成功时不追加该提示。保持原项目工作区的脏文件和未跟踪文件不动。

## 独立分支交付时的缺口

- 未接入共享 trait、orchestrator、持久化、选择界面、任务目录查询/增删/移除与生命周期；多仓任务目录的 `remove_worktree` 尚未实现，现有方法仍只处理单仓链接工作树。
- 按本批约定普通容器不实现 T3 的共享文件链接或布局脚本（`worktreeLayout`）与布局命令审批。
- 未实现从 origin 拉取基底、已存在分支的改名/扁平化避让（当前直接拒绝已有同名分支），也未实现任务目录记录的恢复与清理后的自动重试。
- 扫描规则沿用 B44 目录发现实现（`.gitmodules` 常见写法、128 项上限及扫描层级）；显式选中的路径必须先出现在扫描结果中。

## 验证

- 上游对照：T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。
- `cargo test --offline -p cgear-workspace --test task_folder --test worktree_isolation -- --test-threads=1`：9 项任务目录测试与 7 项单仓隔离测试通过。覆盖普通容器层级与共享文件不复制、Git 项目根 `base_ref` 与子仓 `HEAD` 分支、各类无效选择、普通容器禁用 `base_ref`、第二仓失败清理与安全重试、Git 项目根回滚、修改保留与不安全重试拒绝、现存目录/分支/嵌套占用保护。
- `nsh check`、定向 `nsh test src/ui/projectProfilePanel.test.tsx --offline`、`node scripts/check-repo.mjs`、`git diff --check` 通过。

## 2026-12-24 主线联合验证

同一上游版本，另核对 WorktreeRepositoriesControl、ThreadRepositorySections 和 ThreadHandoffDialog。项目右键新建工作树会重新扫描可用仓库。最多 8 个默认全选，更多时默认不选并提供过滤框。普通容器必须选仓库，Git 项目根可单独选择基准。创建结果在右上角线程详情列出。共享 trait 调用 Git 实现并保存规范相对路径。单仓删除入口拒绝多仓绑定。

- Rust 离线全套 389 项通过，1 项真实 Codex CLI 探针忽略。随后扩展 peer_handoff_integration 并重跑 5 项通过。两类项目根均验证 HTTP 重放、双仓捕获、分仓差异和回退，原仓库未提交内容保留。两个隔离服务验证普通容器的对话移交，预览仍列出目标项目且 source 为 null，传输不附带本地工作区绑定。单仓 Git bundle 往返仍通过。
- NSH 0.11.0 类型检查、574 项测试、Web 打包通过。隔离 Chromium drive.mjs --approval 首次通过 task-folder 与 task-folder-handoff，但 stacked-progress 失败。分开等待进度条卸载及独立 WebSocket 末帧后重跑 119 项通过，保留原有严格阶段顺序与会话隔离断言。
- 仍缺线程结束后的多仓回收、已有任务增删仓库、外部目录跟踪、布局命令审批与执行、多仓文件交接。检查点预检通过后仍可能出现并发写入或 I/O 故障，跨仓恢复没有事务保证。

## 2026-12-24 回滚时保留子仓的上层工作树

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/workspace/TaskFolders.ts:1065–1207` 和 `apps/server/src/storageCleanup.ts:2097–2158`。本批限创建失败后的回滚。子仓无法安全移除，且目标仍存在或无法确认已消失时，记录其路径，直接跳过上层 Git 工作树和容器目录。路径按组件判断。其他分支的干净检出仍独立回收。

临时 Git 仓库的 `post-checkout` 钩子改写子仓受跟踪文件后退出失败。修复前父仓依赖自身的状态检查保留，测试因缺少明确的子仓保护原因失败。修复后验证错误指向保留项，父子工作树与分支仍在，兄弟工作树及其新分支已移除，原检出内容不变。

- `cargo test --offline -p cgear-workspace --test task_folder --test worktree_isolation -- --test-threads=1` 通过 10 + 7 项。
- `cargo test --offline -p cgear-server --test peer_handoff_integration explicit_task_folder -- --test-threads=1` 通过 1 项。

没有启用线程归档或删除后的自动工作树回收。此类清理还需核实共享占用、未推送提交、工作区租约和清理策略。

## 2026-12-24 回收前的只读检查

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/storageCleanup.ts:1567–1639,2097–2158`、`apps/server/src/workspace/TaskFolders.ts:1065–1207` 及 `apps/web/src/components/settings/StorageSettings.tsx:326–425`。上游按策略进行清理并展示结果。C-Gear 在多仓线程的右上角详情中提供 **Check cleanup blockers**，按需显示保留原因。此操作仅检查，不执行回收。

- `GET /api/threads/{thread_id}/task-folder/inspection` 要求 `orchestration:read`。项目、工作树根和仓库列表均从线程投影读取。报告包括正在运行的终端、活动或排队运行、待答请求、交接锁和引用此目录及其子目录的其他项目或线程。SQLite 读取结束后才运行 Git。
- 逐仓核对管理目录、回链、分支、工作树锁、Git 操作标记及本地改动。Git 父仓检查排除已单独检查的子仓，普通容器只沿选中路径查找额外内容。未能确认检出归属时报告无法验证。检查本地远端跟踪引用是否包含检出 HEAD，否则核对其是否为源仓 HEAD 的祖先。源仓未提交改动不会被当成任务工作树改动。
- 检查不主动 fetch，远端跟踪引用可能过期。关闭详情、切换环境或线程时中止客户端读取并清空报告。没有自动监视，需手动刷新。报告不构成删除授权。实际回收前仍需在工作区租约下重查归属、占用、提交、工作区内容与策略。

验证覆盖普通容器和 Git 根、忽略文件、未推送提交与远端跟踪引用、分支切换、目录缺失、额外文件、工作树锁、未授权读取、嵌套项目占用和真实 PTY。NSH `timelineNotifications.test.tsx` 验证按需读取、失败重试、分仓提示与重开清空。隔离 Chromium 的 `task-folder-inspection` 验证干净检出变为有改动后刷新，文件内容不变。首次运行共 151 项通过，随后补充了 Git 锁与进行中操作的检查。

补充 Git 锁与状态检查后，`cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1` 共 202 项通过，未发现编译警告。

## 2026-12-24 多仓命名

[新分支名](a63-batch1.md) 同时作用于 Git 根和选中的子仓库。普通容器自身不建分支。回收前只读检查使用工作区记录的分支名，继续核对线程目录、仓库归属和工作树回链。自动命名仍是默认行为。

## 2026-12-24 阶段 4 多仓编辑、测试与回退联测

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/CheckpointService.ts` 1007–1030。上游禁用 HEAD 回退并逆序恢复失败前的快照。本次在 C-Gear 的两个真实链接工作树中演练缺失引用时的写前拒绝，执行中失败另见[多仓恢复](a64-recovery.md)。

`cargo test --offline -p cgear-server --test peer_handoff_integration explicit_task_folder -- --test-threads=1` 通过。一个用例分别以普通容器和 Git 根目录创建任务，使用回环 HTTP 读取两个同名文件并按各自 SHA 写入。通过 HTTP 新建 /bin/sh 终端，在真实 PTY 检查两个相对路径的内容并断言退出码为零。分仓补丁必须同时包含两处修改。移除 web 仓库的目标检查点引用后，预检指出 web，执行回退也被拒绝，两个文件均保留修改。补回原引用后回退成功。原检出的 main、HEAD、未提交修改和另一仓的干净文件均保持原样。

本次通过 PTY 管理器发送命令，比较和回退调用工作区函数。尚未在单次 Chromium 会话中串联全部步骤，也没有向外部托管平台推送测试仓库。
