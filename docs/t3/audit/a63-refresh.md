# A63 PR 检出安全刷新原语：本地快进、工作树锁与脏改动保护

- **日期**：2026-12-24
- **本地基线**：`afbe02124ddddc76a401da10160fe48f049d4b8f`（工作分支 `mmq/05208a4a`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（2026-12-22，`perf(server): narrow inherited fork handoff projection reads (#62973)`）
- **改动范围**：
  - `crates/cgear-workspace/src/worktree.rs`（最小模块声明与再导出）
  - `crates/cgear-workspace/src/pr_checkout.rs`（新增）
  - `crates/cgear-workspace/tests/pr_checkout.rs`（新增，8 项隔离测试）
  - `docs/t3/audit/a63-refresh.md`（本记录）
- **未改动范围**：未修改共享契约、`src/contracts.ts`、`schema.sql`、`crates/cgear-core`、`crates/cgear-server`、`src/`、`forge.rs`、`vcs.rs`、既有 `worktree.rs` 业务行为、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/a63-batch1.md`、`docs/t3/audit/a68-head.md`、verify、依赖、其他文档或模块。未接触线上服务、真实配置或数据库，未重启服务，未访问网络，未委派子代理。

## 1. 上游对照

`T/` = `/tmp/t3code` @ `739704f1`；`C/` = 当前工作树。

| 上游位置 | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11129-11295`（`refreshCheckedOutBranch`） | 先解析 HEAD 与目标；已在目标且分支匹配直接返回 `onTarget=true`；随后检查 `git status --porcelain`；仅祖先关系或允许重写时移动；用独占 `index.lock` 副本、`read-tree -m -u` 与旧值校验的 `update-ref` 更新，失败回滚检出 | 对齐本地快进路径：分支精确匹配、目标对象校验、已在目标返回 `true`、干净检查、祖先判断、独占索引锁、锁后复核 HEAD/分支、临时索引 `read-tree -m -u`、`update-ref` 旧值保护与失败反向 `read-tree`；不引入重写路径 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11083-11095`（`resolveCommit`） | `rev-parse --verify <rev>^{commit}` 解析真实提交对象 | 目标 SHA 先校验完整 40/64 位十六进制，再要求解析结果与原 SHA 完全相等；树、blob、标签对象、缩写、缺失对象均拒绝 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10493-10499`（`hasGitmodules`） | 从 `HEAD` 的 `ls-tree -z -- :/.gitmodules` 判断是否存在子模块，避免稀疏检出遗漏 | 使用同一 `HEAD` 树探测；存在 `.gitmodules` 时父级状态忽略 dirty gitlink，并运行 `git submodule foreach --quiet --recursive` 在每个已填充子模块检查 `status --porcelain --ignore-submodules=dirty` |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11151-11170` 与 `T/apps/server/src/vcs/VcsProcess.ts:99-104` | 状态检查使用 `-c core.fsmonitor=false -c core.untrackedCache=false` 和 `status.showUntrackedFiles=normal`，不受 `status.showUntrackedFiles=no` 等隐藏配置影响 | 状态与子模块递归检查沿用相同禁用配置；另设 `GIT_OPTIONAL_LOCKS=0` 防止只读检查抢索引锁，并设 `GIT_NO_LAZY_FETCH=1` 防止部分克隆在本地检查时触发网络抓取 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11205-11288` | 以物理工作树路径解析索引及其 `.lock`；复制索引后保留时间戳；锁内二次核对 HEAD 与分支，拒绝并发切换 | 先解析物理根路径；`--git-path index` 相对路径按物理根解析；独占创建 `index.lock` 并复制索引内容、权限与时间戳；锁内复核操作状态、HEAD 引用与提交，再移动；退出或失败时清理本调用创建的锁 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:11241-11248`（重写保留旧提交） | 非祖先且等于 `resetWhenHeadCommit` 时重写，并写 `refs/t3code/pre-refresh` 保留旧提交 | **有意不移植**：本原语明确只做无风险快进且绝不回退本地提交；无 `resetWhenHeadCommit` 参数，不创建 `pre-refresh` |
| `T/apps/server/src/vcs/GitVcsDriverCore.test.ts:1937-2090` | 覆盖隐藏未跟踪文件、嵌套子模块隐藏改动、慢检出和切换分支竞争 | 专属测试覆盖隐藏未跟踪文件、嵌套子模块配置隐藏、脏/分阶段/未跟踪、领先/分叉、操作状态与分支锁、错误输入与错误分支 |

## 2. 实现

### 2.1 导出与返回语义

`crates/cgear-workspace/src/worktree.rs` 只新增 `pr_checkout` 私有模块声明和：

```rust
pub use pr_checkout::refresh_pr_checkout;
```

调用入口为：

```rust
worktree::refresh_pr_checkout(path: &Path, expected_branch: &str, target_sha: &str)
    -> anyhow::Result<bool>
```

- 返回 `Ok(true)`：
  - 当前分支精确等于 `expected_branch` 且 HEAD、分支引用都已位于目标提交时，不检查脏改动、不写文件；
  - 或工作树干净、目标为当前提交的后代，快进更新成功。
- 返回 `Ok(false)`：
  - 路径是真实工作树根，但当前分支不是 `expected_branch`（包括分离 HEAD、其他分支停在相同提交）；
  - 存在 `index.lock`、`HEAD.lock`、分支引用锁、`packed-refs.lock`，或 `MERGE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、`BISECT_LOG`、`BISECT_START`、`REBASE_HEAD`、`AUTO_MERGE`、`rebase-merge`、`rebase-apply`、`sequencer` 等操作进行中状态；
  - 工作区有 staged/unstaged 改动、未跟踪或被忽略配置隐藏的未跟踪文件、或已填充子模块（含嵌套子模块）有脏改动/未跟踪文件；
  - 本地分支领先目标（目标不能快进当前 HEAD）或与目标分叉；
  - 锁内发现操作状态、HEAD 引用或提交发生变化，或索引锁被其他进程占用。
- 返回 `Err`（不改动仓库）：
  - 路径不存在、不是目录、不是 Git 工作树、位于工作树子目录而非真实根路径；
  - 目标不是完整 40 或 64 位十六进制（大小写十六进制均可，规范化为小写），或目标对象缺失、不是提交对象、缩写/前缀解析结果与原 SHA 不一致；
  - HEAD 无法解析为提交（如空仓库），以及执行 Git 命令失败等异常。

### 2.2 安全边界

- 仅使用本地 Git 对象与引用；不调用 `fetch`/`pull`/`ls-remote`，不解析 PR 引用、fork 远端或 token。
- 不调用自动 stash、`clean`、`reset`、`checkout --force` 或强制覆盖；不做 `resetWhenHeadCommit` 重写，也不创建或更新 `refs/t3code/pre-refresh`。
- 移动前先确认目标提交是当前 `HEAD` 的严格后代（`merge-base --is-ancestor HEAD target`）；本地领先或分叉均原样返回 `false`。
- 移动通过在 `index.lock` 下复制索引并设置 `GIT_INDEX_FILE` 执行 `read-tree -m -u <old> <new>`，再用带旧值校验的 `update-ref -m "refresh: moving to <target>"` 只推进已核对的本地分支引用；`update-ref` 失败时反向 `read-tree` 恢复工作区，最终用原子重命名替换真实索引；重命名失败时尝试回退分支与工作区。
- 所有失败路径都保留原有 HEAD、分支、工作区、未跟踪文件及子模块；只删除本调用成功创建的 `index.lock`，不会删除调用前已存在的锁或操作状态。

## 3. 专属测试

`crates/cgear-workspace/tests/pr_checkout.rs` 全部使用临时目录、临时 Git 仓库、临时链接工作树与本地路径子模块，无网络、无真实服务、无数据库：

1. `fast_forwards_clean_checkout_and_already_on_target_stays_true`：干净主检出快进成功，分支/HEAD/文件/索引一致；已在目标（含大写 SHA 输入）即使有脏文件和未跟踪文件仍返回 `true` 且不改文件。
2. `fast_forwards_linked_worktree_and_preserves_main_and_dirty_linked_state`：链接工作树拒绝子目录路径；脏文件/未跟踪时返回 `false` 保留现场；清理后快进成功；同一仓库主检出脏改动、未跟踪文件、分支和登记保持不变。
3. `supports_full_sha256_commit_ids`：SHA-256 仓库的 64 位提交 ID 校验与快进成功。
4. `protects_dirty_staged_and_hidden_untracked_files`：未暂存、已暂存、未跟踪文件及目标新增路径的未跟踪冲突全部返回 `false` 并保留；同时设置 `status.showUntrackedFiles=no` 与 `core.untrackedCache=true` 仍能检出；清理后快进成功。
5. `preserves_local_commits_when_ahead_or_diverged`：本地提交领先目标、以及双方分叉均返回 `false`，本地提交、文件、分支引用均保留，不后退本地提交。
6. `preserves_checkout_while_git_operation_or_index_lock_is_present`：已有 `index.lock`、`MERGE_HEAD`、`rebase-merge` 目录、分支引用锁分别返回 `false` 并保留状态；移除后快进成功。
7. `refuses_dirty_and_hidden_nested_submodule_work_but_allows_clean_fast_forward`：两层嵌套本地子模块；嵌套子模块设置 `submodule.dep.ignore=all` 与 `status.showUntrackedFiles=no` 时，脏文件和隐藏未跟踪文件均使调用返回 `false` 并保留现场；清理后干净快进成功且子模块提交不变。
8. `rejects_bad_paths_targets_and_wrong_branch_without_changes`：文件路径、缺失路径、普通目录、仓库子目录报错；空/缩写/非十六进制/错误长度/带空白/`HEAD`/缺失对象/树/blob/标签对象均报错且不改变仓库；错误分支、相同提交上的其他分支、分离 HEAD 返回 `false` 且不移动目标分支；错误后正确调用仍可快进。

## 4. 验证记录

均在独立工作树、隔离临时目录与本地路径仓库执行；未启动或连接线上服务，未访问或修改数据库，未重启，未委派，未访问网络。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test pr_checkout -- --test-threads=1` | 通过：**8 passed, 0 failed, 0 ignored** |
| `nsh check` | 通过：**No type errors in src** |
| `nsh test src/runtime/smoke.test.ts --filter "phase 1 git"` | 通过：**1 test: 1 passed, 0 failed**（既有 Git/PR runtime 回归；本批未改 NSH 源码） |
| `nsh test src/ui/addProjectDialog.test.tsx --filter "restores keyboard focus"` | 通过：**1 test: 1 passed, 0 failed**（既有 A63 新建工作树线程 UI 回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过：无输出 |

## 5. 缺口与后续接线

1. **仅独立原语**：未接入 `GitManager.preparePullRequestThread` 等价流程、PR 引用解析、PR head 抓取、fork 远端选择、`isOnPullRequestHead` 结果契约、HTTP/MCP 路由或 UI；共享契约、服务端与前端接线由协调者按 A63 后续批次统一处理。
2. **无 fetch 与重写**：本原语不执行 fetch，也不支持上游 `resetWhenHeadCommit` 的干净重写路径；调用方需先自行取得目标提交对象并判断是否处于允许重写的场景，不能把本原语的 `false` 当作强制 reset/stash/clean 的依据。
3. **子模块边界**：仅按上游规则检测已填充子模块的脏/未跟踪状态，不初始化、更新或递归检出子模块内容，也不替代 `updateWorktreeSubmodules`/setup script。
4. **并发与异常**：持有 `index.lock` 时阻止常规索引操作；若并发手工编辑或 Git 外部进程绕过锁改变文件，仍依赖 `read-tree -m -u` 的拒绝语义与失败清理，没有进程级强制互斥。未测试极端平台文件系统、真实长时 smudge/LFS 过滤器或真实远端网络失败。
5. **验证范围**：只运行上述定向 Rust 测试、NSH 类型检查与两项既有 NSH 定向回归、仓库结构检查和 `git diff --check`；未运行全 workspace 测试、全 NSH 测试、浏览器验证或真实 PR 平台验证。

## 2026-12-24 单仓审阅工作树快进接线

沿用上方 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`，复核
`GitManager.ts` 4765–4790 与 `GitVcsDriverCore.ts` 11129–11295。
[从 PR 新建工作树](a68-head.md)会在分支配置记录 PR URL。仅在实际检出关联分支时，
`ThreadPullRequestSnapshot.reviewLocalSha` 才给出本地提交。订阅也会报告仅本地提交的变化。
PR 详情刷新展示两端提交，用户点击 Fast-forward worktree 才尝试修改工作树。

`POST /api/threads/{thread_id}/pull-request/fast-forward` 需 OrchestrationOperate。
请求固定 branch、localSha 和 target（url、headSha）。服务端独占当前线程的工作区写入与交接门闩，
只处理此线程名下、与项目同仓的单仓链接工作树。取回前后检查分支、URL、目录回链与本地提交，
取回后再确认线程仍存在、空闲、未归档、未交接且绑定未变。拒绝脏工作树、分叉及过期请求。
不执行强制重置，不移动项目主检出。外部进程不共享应用的写入门闩，仍有上方第 5 节的并发限制。

验证使用临时仓库、模拟平台与本地 Git 传输。工作区和服务端两包 221 项通过，增加取回后线程校验后
重测服务端 lib、forge_integration 和 peer_handoff_integration 共 22 项通过。
NSH 类型检查、全量 689 项测试及 Web 打包通过。隔离 Chromium `drive.mjs --pr-worktree` 5 项通过，
覆盖 #32 创建、未跟踪文件导致 409 且文件与 HEAD 不变、移除测试文件后快进及原检出保持。
尚未连接真实 GitHub 或 Forgejo，未开放对任意已有工作树或多仓目录的更新。
