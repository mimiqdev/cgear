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
