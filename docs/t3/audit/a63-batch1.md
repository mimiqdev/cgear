# A63 隔离工作树（批 1）：基准解析、分支/目录归属与重复准备

2026-12-23 集成补记（原提交 `b06f7ad`，以下保留原批次记录）。失败清理已取消强制移除。若工作树含未提交或忽略的文件、HEAD 改变或归属不明，保留现场并报告。清空分支前核对检出登记，以 `git update-ref -d` 校验原提交。显式 remove_worktree 仍会强制删除匹配目录内的文件，现额外要求目录直属配置根且绑定指定分支。检查和复用统一解析完整 HEAD 引用，分支与标签同名也返回短分支名。运行 `cargo test --offline -p cgear-workspace --test worktree_isolation --test workspace_integration -- --test-threads=1`，7 + 19 项通过。补充同名标签断言后另复跑 7 项通过。

- **日期**：2026-12-23
- **本地基线**：`84c20957fd2f6893bf8395e5a2b619eeedd7cba6`（`docs/t3/audit/delivery-matrix.md` 阶段 4 · `docs/t3/audit/review-workspace.md#L17` A63）
- **工作分支**：`mmq/889eeaad`
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（文档旧称 `/tmp/t3code@739704f1`）
- **改动范围**：
  - `crates/cgear-workspace/src/worktree.rs`
  - `crates/cgear-workspace/tests/worktree_isolation.rs`（新增，6 项专属测试）
  - `docs/t3/audit/a63-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`schema.sql`、`crates/cgear-core`、`crates/cgear-server`、`src/`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md` 及其他任务文件。未接触线上服务或数据库，未重启，未委派子代理，未访问网络；测试只用隔离临时 Git 仓库、临时目录与仓库内失败钩子。

## 1. 上游引用与语义核对

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/packages/contracts/src/git.ts:164-172`（`VcsCreateWorktreeInput`）、`179-185`（`GitPreparePullRequestThreadInput`）、`337-344`（`GitPreparePullRequestThreadResult.isOnPullRequestHead`） | 创建工作树支持已有引用、新分支、基准引用和目标路径；PR 准备返回是否在 PR head | 共享契约与调用入口不变，仍只保留现有 `WorkspaceBackend::prepare_worktree(repo_root, thread_id, base_ref)`；契约缺口列在下方剩余依赖 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:701-709`（`refuseOptionLikeRefName`） | 拒绝以 `-` 开头的选项样引用，但单独 `-` 表示上一次检出 | 对齐：除单独 `-` 映射为 `@{-1}` 外，选项样 `base_ref` 在触碰分支/目录前拒绝 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9797-9861`（`createBranchAt`、`qualifyBranchName`） | 本地存在同名分支时用 `refs/heads/<name>` 限定起点；先创建分支再创建检出，失败时按是否本调用创建来清理 | 对齐：`base_ref` 优先解析本地分支全名，避免分支与标签同名时选到标签；先 `git branch --no-track` 再 `git worktree add`，仅清理本次创建的分支 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:9847-9885`（`resolveBranchBase`） | 解析分支基准时先用 `rev-parse --symbolic-full-name --verify`，区分本地分支/远程跟踪引用，不把标签当分支基准配置 | 本批仅对齐基准提交解析的分支优先与提交校验；分支基准配置（`branch.*.t3-merge-base`）仍属后续接线 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10736-11080`（`createWorktree`） | 拒绝未跟踪子目录作为创建来源；先建分支再 `worktree add -- <path> <branch>`；路径冲突/失败不覆盖已有目录或分支，失败不留下新分支 | 对齐：拒绝仓库内未跟踪子目录（跟踪子目录允许）；目标存在时检查归属，只有本线程同仓库同分支的已登记链接工作树才复用；普通目录、损坏符号链接、其他分支工作树、其他仓库工作树一律报错且不修改；失败只清理本次创建的链接工作树和分支 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11585-11680`（`removeWorktree`）与 `T/apps/server/src/vcs/worktreeRemoval.ts:102-330`（`removeLinkedWorktree`） | 删除前验证是仓库登记的链接工作树、`.git` 管理目录回链和 common dir 归属，拒绝主检出/无关目录；分支清理由调用方另行处理 | 对齐核心归属检查：`remove_worktree` 拒绝非工作树绑定、主检出、普通目录和分支不匹配的工作树；仅删除归属匹配的链接工作树，保留其分支 |
| `T/apps/server/src/vcs/GitVcsDriverCore.test.ts:923-945` | 同名分支与标签时从分支起点创建工作树 | 专属测试覆盖：`release` 分支与同名标签指向不同提交时选取分支提交 |
| `T/apps/server/src/vcs/GitVcsDriverCore.test.ts:8713-8745` | `worktree add` 失败时删除新建分支，重试可用 | 专属测试用失败 `post-checkout` 钩子验证工作树、分支与登记清理，移除钩子后同线程重试成功 |
| `T/apps/server/src/vcs/GitVcsDriverCore.test.ts:9628-9650` | 拒绝通过不拥有该工作树的仓库删除工作树 | 本批以链接工作树管理目录回链 + common dir + 分支匹配验证归属，保护主检出、普通目录与其他线程工作树 |

## 2. 本批实质改动

1. **`base_ref` 与基准提交解析**：
   - `base_ref` 去除首尾空白；`None`、空串或纯空白按 `HEAD` 处理。
   - 拒绝除单独 `-` 外的选项样引用（如 `--detach`、`-M`），单独 `-` 按上游映射为 `@{-1}`（上一次检出）。
   - 若 `base_ref` 未以 `refs/` 开头且本地存在同名分支 `refs/heads/<name>`，先用完整分支引用解析，再交给 `rev-parse --verify <rev>^{commit}`；避免分支和标签同名时 Git 按标签优先解析。标签、注释标签、远程跟踪引用、提交 SHA 与显式完整引用仍按 Git revision 解析。
   - 基准解析失败在任何目录/分支写入之前返回，不留下目标目录或分支。

2. **仓库来源目录校验**：
   - 拒绝从仓库内未跟踪的子目录创建（对齐上游检查）：`git rev-parse --show-prefix` 非空时验证 `HEAD:./`；未跟踪目录报错，已跟踪子目录（如 monorepo 包）仍允许创建工作树。

3. **显式分支冲突、已有目录/工作树归属与重复准备**：
   - 目标路径使用 `symlink_metadata` 判断存在性，损坏的符号链接也视为已存在，绝不当成空路径。
   - 目标已存在时，仅当同时满足以下条件才视为本线程既有工作树并幂等复用：它是链接工作树（`.git` 为文件）、顶层路径等于目标目录、common Git 目录与当前仓库一致、管理目录位于 `<common>/worktrees/` 且 `gitdir` 回链指回目标 `.git`、当前分支等于 `mmq/<short_thread_id>`、该分支引用仍存在且 HEAD 可解析。
   - 复用返回现有绑定（`root_path` 与 `branch` 不变，`base_commit` 返回该工作树当前 HEAD），不重置分支、不覆盖本地提交、脏改动或未跟踪文件，也不应用本次传入的 `base_ref`。
   - 其他情况（同名本地分支、其他工作树、普通目录、损坏符号链接、同仓库其他分支工作树、其他仓库工作树）一律返回错误且不修改任何已有内容。
   - 目标不存在但对应分支已存在时直接报错；不接管、不删除已有分支，无论它是否在别的工作树检出。

4. **创建顺序与失败清理**：
   - 先 `git branch --no-track -- <branch> <base_commit>`，再 `git worktree add -- <target> <branch>`；分支创建失败说明分支不是本次创建，直接返回冲突且不清理任何对象。
   - `worktree add` 失败或进程调用失败时，只在该目标确认为本次分支的链接工作树且属于当前仓库时才执行 `git worktree remove --force -- <target>`；不再对目标执行无条件 `fs::remove_dir_all`，避免删除并发/预先存在或外部创建的数据。
   - 清理目标成功后删除本次新建的分支；若清理或分支删除失败，返回的原始错误附带清理失败信息，不掩盖主错误，也不继续删除可能仍在使用的分支。失败后移除故障钩子重试即可得到一致的目标与分支。

5. **`remove_worktree` 归属保护**：
   - 路径不存在时保持幂等返回 `Ok`。
   - 路径存在时要求绑定为 `Worktree` + `GitWorktree`，且路径是完整归属验证通过的链接工作树；主检出、普通目录、无关仓库目录均拒绝。
   - 绑定带分支时要求工作树当前分支与之匹配，拒绝误删其他线程/分支的工作树。
   - 仍仅删除工作树本身，不删除分支；保留现有 `--force` 语义以兼容既有调用方与既有测试（trait 暂无 force 参数，清理本地改动策略留待生命周期接线统一决定）。

## 3. 专属测试

`crates/cgear-workspace/tests/worktree_isolation.rs`（6 项，全部使用 `temp_dir` 下的隔离 Git 仓库与路径，无网络、无线上服务或数据库）：

1. `prepare_worktree_resolves_base_refs_and_preserves_dirty_checkout`：分支/同名标签选分支；单独 `-` 解析上一次检出；远程跟踪引用与首尾空白；注释标签；空白 `base_ref` 回退 HEAD；主检出脏文件/未跟踪文件及 HEAD 保持不动。
2. `prepare_worktree_rejects_invalid_base_refs_and_untracked_subfolders`：选项样与不存在基准失败且不留下目标、分支或工作树登记；仓库内未跟踪子目录拒绝；已跟踪子目录允许。
3. `prepare_worktree_preserves_existing_branches_worktrees_and_directories`：已有分支冲突不覆盖分支；其他工作树检出同名分支时保留其脏文件与登记；目标普通目录文件保留；目标损坏符号链接保留；同仓库其他分支工作树不被接管；其他线程工作树与主检出不受影响。
4. `prepare_worktree_reuses_thread_worktree_without_overwriting_local_work`：首次准备后工作树产生本地提交、脏改动与未跟踪文件；再次准备（即使传入不同 `base_ref`）幂等返回同一路径/分支/当前 HEAD，全部本地内容与状态保留，兄弟工作树与主仓库不动。
5. `failed_prepare_cleans_up_worktree_and_branch_and_retry_is_consistent`：隔离 `core.hooksPath` 下失败 `post-checkout` 钩子使 `worktree add` 失败；验证目标目录、分支、工作树登记全部清理，兄弟工作树脏文件与主仓库完好；移除钩子后重试成功。
6. `remove_worktree_requires_owned_linked_worktree_and_preserves_other_worktrees`：拒绝删除主检出、普通目录、分支不匹配的工作树；成功删除绑定的工作树后路径消失但分支保留、其他工作树脏文件保留、主仓库不变；重复删除幂等。

## 4. 验证命令与结果

均在独立工作树、隔离临时目录与本地路径仓库执行；未启动或连接线上服务，未访问或修改数据库，未重启，未委派，未访问网络。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test worktree_isolation -- --test-threads=1` | 通过：**6 passed, 0 failed, 0 ignored**（0.38s，0 warnings） |
| `cargo test --offline -p cgear-workspace --test workspace_integration -- --test-threads=1` | 通过：**19 passed, 0 failed, 0 ignored**（0.91s） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `nsh check` | 通过：**No type errors in src** |
| `nsh test src/ui/addProjectDialog.test.tsx --filter "restores keyboard focus"` | 通过：**1 test: 1 passed, 0 failed**（1.6s，既有新建工作树线程 UI 回归；本批未改 NSH 源码） |

## 5. 未覆盖项与剩余依赖

1. **共享契约与调用入口（需协调者统一处理）**：
   - `VcsCreateWorktreeInput` 对应的选区仍缺：现有 `WorkspaceBackend::prepare_worktree` 只有 `base_ref: Option<&str>`，调用方 `crates/cgear-core/src/orchestrator.rs` 始终传入 `None`；没有“选择已有分支直接检出”“指定新分支名”“指定目标路径”的契约/服务/UI 字段，也没有多仓库任务目录布局。本批只完善该既有入口的 `base_ref` 语义与隔离/归属保护，未新增未接线接口。
   - `ThreadCreate`、HTTP/RPC 路由与 `src/ui/Sidebar.tsx` 的创建选项留待协调者与 UI 批次接线。
2. **PR 线程准备与 `isOnPullRequestHead`**：
   - 上游 `GitManager.preparePullRequestThread`（`T/apps/server/src/git/GitManager.ts:4408-4885`）需要解析 PR 引用、抓取/更新 PR head、复用目录时保留本地提交和脏改动并返回 `isOnPullRequestHead=false` 提示；涉及 `cgear-contracts` 新输入/输出、forge/PR 数据与网络抓取，本批明确禁网络且未实现。本批的幂等复用只覆盖同线程既有工作树，不做 PR head 对齐，也不返回 `isOnPullRequestHead`。
3. **删除/归档线程清理链路与分支残留**：
   - `remove_worktree` 仍未被线程删除/归档流程调用；适配层也没有按规则删除本地分支（`mmq/<short>` 目前保留）或执行结算/清理脚本。上游由调用方在删除/回滚路径中另行删除分支（如 `T/apps/server/src/orchestration-v2/ThreadLaunchService.ts:1360-1380`、`ThreadSettlementService`/`ThreadDeletion` 链路），需要 `cgear-core` 与轨迹生命周期统一接线；本批只保证删除时不误删主检出、普通目录、其他工作树与其分支。
   - 现有 trait 无 `force`/保留策略参数，`remove_worktree` 保持 `--force` 删除自身工作树（含未跟踪/脏文件）；若后续要求默认拒绝脏工作树或支持 `allowUntracked`，需要协调者扩展接口或约定调用方策略。
   - 路径已不存在时 `remove_worktree` 无法从绑定得知仓库位置，未执行 `git worktree prune` 清理悬挂登记；需要在绑定/调用层提供仓库根后补齐。
4. **上游其余工作树能力**：
   - 未实现 `t3.json` 稀疏模式、子模块初始化、快速检出缓存、工作树创建/结算脚本、`branch.*.t3-merge-base` 配置与 `worktree.useRelativePaths` 兼容细节。
   - 分支创建与 `worktree add` 分两步执行；正常失败路径已清理，但进程在两步之间被强杀仍可能留下无工作树的分支（不会覆盖已有分支；后续准备会因分支冲突拒绝而不是接管），跨进程崩溃恢复/陈旧分支判定留待后续批次。
5. **验证边界**：
   - 未运行全 workspace/server 测试、未连接真实 provider/forge/远端、未跑浏览器/原生宿主实测（本批只改 `cgear-workspace` 的 `worktree.rs` 与专属测试）。
   - 未改动 `docs/t3/audit/delivery-matrix.md`/`review-workspace.md`/`ROADMAP.md` 状态，由协调者按集成结果更新。

## 2026-12-24 项目基准选择

对照 T3 Code `739704f1` 的 `apps/web/src/components/WorktreeBaseBranchPicker.tsx` 和 `apps/server/src/orchestration-v2/ThreadLaunchService.ts`。侧栏项目旁的 New worktree thread 打开基准选择器。搜索与分页只读取已有引用，不执行 fetch。确认后才创建工作树。

- `GET /api/projects/{project_id}/vcs/branches` 要求 orchestration:read，使用登记项目的根路径，沿用线程分支查询参数和响应。项目尚无任何线程时也可用。
- `threadCreate.worktreeBaseRef` 仅用于 worktree 模式。省略取 HEAD，指定时传完整 refs/heads 或 refs/remotes 路径，用 check-ref-format 和 show-ref 精确解析。取创建时的提交，不锁定搜索时的提交。
- 全工作区离线串行测试 363 通过，1 个真实 CLI 探针忽略。peer_handoff_integration 覆盖临时 Git 仓库、本地分支与标签同名、首线程、拒绝共享模式与非法或消失引用，核对新旧检出 HEAD。NSH 类型检查和全套 504 项通过，含取消零派发与分页后选择同名远程引用。
- Web 打包后在隔离 Chromium 中验证按项目翻页、筛选远程分支及 Escape 取消。浏览器未实际提交创建。尚未实现自定义目录、新分支名、已有检出切换、PR 准备及生命周期回收。

## 2026-12-24 指定新分支

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/ThreadLaunchService.ts`（725、794–820、1069）、Web 的 `WorktreeBaseBranchPicker.tsx` 和 `WorktreeRepositoriesControl.tsx`。

`threadCreate.worktreeBaseRef` 选择起点，`worktreeBranch` 指定新建本地分支的短名。输入框裁剪两端空白，留空省略该字段并沿用自动命名。服务端拒绝共享模式、空名、完整引用、历史展开式和 Git 非法名称。多仓预检同名分支，检出前仍由 Git 检查冲突。已有分支检出、PR 准备、自选目录与生命周期回收仍待补。

隔离验收入口包括 `peer_handoff_integration` 的首线程基准选择、普通容器和 Git 根多仓创建，`task_folder` 的最后一个仓库同名冲突，以及 `drive.mjs --approval` 的 `task-folder-branch`。

本次全量 Rust 测试通过 447 项，忽略 2 项。NSH 全量通过 682 项。隔离 Chromium 通过 153 项，已检查实际子仓库的 HEAD、源文件保留和刷新后回收阻塞提示。


## 2026-12-24 PR 工作树

[项目 PR 查询](a68-lookup.md) 与[按指定提交新建审阅分支](a68-head.md)已接入。
[审阅工作树快进](a63-refresh.md)已接入已关联的单仓隔离线程。

## 2026-12-24 主线分支选择契约

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 packages/contracts/src/git.ts 164–172、apps/server/src/vcs/GitVcsDriverCore.ts 10849–10904 及 apps/web/src/components/BranchToolbar.tsx。上游按 newRefName 是否存在决定是否创建分支。C-Gear 把两种操作分成独立按钮，保留自动分支作为默认行为。

当前 threadCreate 的 worktreeBranch 使用 `{kind: "new", name}` 或 `{kind: "existing", name, headSha}`，取代上文早期的短名字符串。工作树对话框读取完整提交，只有未占用的本地分支、未选子仓且新名称留空时才提供直接检出。用户同时选择 PR 或单独基点时服务端拒绝直接检出。PR 仍只允许创建新的分支。不同环境必须同步更新协议。
