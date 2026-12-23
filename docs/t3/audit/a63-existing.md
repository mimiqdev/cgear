# A63 已有本地分支检出原语：固定提交、占用与失败保护

- **日期**：2026-12-24
- **本地基线**：`0651f63086fc2fa661eb0e9bf0c59cad182bc690`（工作分支 `mmq/5ecf3171`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（2026-12-22，`perf(server): narrow inherited fork handoff projection reads (#62973)`；本地 `git rev-parse HEAD` 已核对）
- **改动范围**：
  - `crates/cgear-workspace/src/worktree.rs`（新增同步固有方法 `GitWorktreeBackend::prepare_existing_branch` 及专属只读校验辅助）
  - `crates/cgear-workspace/tests/worktree_existing.rs`（新增，8 项临时仓库测试）
  - `docs/t3/audit/a63-existing.md`（本记录）
- **未改动范围**：未修改共享契约、`src/contracts.ts`、`schema.sql`、依赖、`crates/cgear-workspace/src/lib.rs`、`vcs.rs`、`forge.rs`、`pr_checkout.rs`、`task_folder.rs`、既有 `prepare_worktree`/`remove_worktree` 业务行为、`crates/cgear-core`、`crates/cgear-server`、`src/`、verify、其他文档或模块。未接触线上服务、真实配置或数据库，未重启服务，未访问网络，未委派子代理。

## 1. 上游对照

`T/` = `/tmp/t3code` @ `739704f1`；`C/` = 当前工作树。

| 上游位置 | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10736-10765`（`createWorktree` 入口） | `refuseOptionLikeRefName` 拒绝选项样 `refName`/`newRefName`；`rev-parse --show-prefix` 非空时要求 `HEAD:./` 已跟踪，允许已跟踪 monorepo 子目录，拒绝未跟踪子目录 | 对齐：沿用 `validate_repository`（仓库内、有 `HEAD` 提交、拒绝未跟踪子目录）与 `requested_branch` 的短分支名校验；选项样/完整引用/历史展开/控制字符等一律拒绝，未提交或未跟踪目录不进入写入 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10819,10852-10874` | `checkoutRef = newRefName ?? input.refName`；仅当传入 `newRefName` 时执行 `createBranchAt`；已有分支路径不创建分支 | 对齐：本方法只接受 `refs/heads/<branch>` 已存在且 tip 等于固定 SHA 的本地分支；绝不执行 `git branch` 或 `createBranchAt` 等价创建 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10877-10888` | 默认路径按仓库/分支哈希生成稳定目录；自动路径冲突时追加 `-2`、`-3` 后缀 | **有意不照搬**：C-Gear 目录按线程派生；任务要求拒绝已占用目标且不可清理已有目录，因此目标已存在时直接报错保护现场，不选择新目录 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10889-10914` | 显式路径时执行 `git worktree add ... -- <path> <checkoutRef>`，不带 `--force` | 对齐：执行 `git worktree add -- <target> <branch>`，不传 `--force`；未引入稀疏检出、`--no-checkout`、`--lock` 或 checkout worker 调参 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10853-10854,10960-10998`（错误处理） | 仅当 `newRefName && createdBranch && !claimed` 时清理分支；已有分支路径不清理，失败保留 Git 留下现场 | 对齐：本方法不创建分支，也不删除分支；`worktree add` 失败或后验失败时不做任何目录/分支清理，保留钩子或并发写入留下的文件、登记和引用 |
| `T/apps/server/src/vcs/GitVcsDriverCore.ts:10999-11080`（之后步骤） | 更新子模块、刷新索引、写 `branch.*.t3-merge-base` 配置 | 未移植：本批仅本地已有分支检出原语，不初始化/更新子模块，不运行 setup script，不写跟踪/基准配置 |
| `T/apps/server/src/git/GitManager.ts:4611-4826`（PR 工作树分支查找/复用） | 区分主检出占用、其他工作树占用、仅本地分支；复用其他工作树并 fetch/刷新 PR head | 本批不接 PR：不 fetch、不刷新、不复用已有工作树或主检出；分支被任一登记工作树或主检出占用时直接拒绝 |
| `T/apps/server/src/orchestration-v2/ThreadLaunchService.ts:550-620`（`checkWorktreeBase`） | 校验仓库、基准可解析与新分支是否已存在/前缀冲突 | 本批不改线程创建输入或预检路由；仅提供固定 SHA 的本地分支检出原语，新分支创建仍由既有 `prepare_worktree` 负责 |
| `C/crates/cgear-workspace/src/pr_checkout.rs:normalize_target_sha`、`verify_target_commit` | 目标 SHA 先要求完整 40/64 位十六进制，再以 `rev-parse --verify <sha>^{commit}` 校验解析结果与输入完全一致 | 沿用同一固定 SHA 校验口径：拒绝缩写、空值、空白、非十六进制、缺失对象、树/blob/标签对象，输出规范化为小写 SHA |

## 2. 实现

### 2.1 接口与成功值

`crates/cgear-workspace/src/worktree.rs` 新增同步固有方法：

```rust
impl GitWorktreeBackend {
    pub fn prepare_existing_branch(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> anyhow::Result<WorkspaceBinding>
}
```

成功返回与 `prepare_worktree` 同形的 `WorkspaceBinding`：

- `mode = WorkspaceMode::Worktree`
- `backend = WorkspaceBackendKind::GitWorktree`
- `root_path` 为规范化工作树根下按 `thread_id` 派生的目标路径字符串
- `branch = Some(branch)`（调用方传入的现有本地短分支名）
- `base_commit = Some(expected_sha)`（规范化为小写后的完整固定 SHA，与该分支/检出当前提交一致）
- `repositories = Vec::new()`（仅单仓）

### 2.2 写入前校验顺序

所有校验均在创建目录或运行 `git worktree add` 前完成；失败不产生目标或分支改动：

1. **仓库根校验**：`validate_repository(repo_root)`，规范化路径，要求位于 Git 工作树内、`HEAD` 可解析为提交，并拒绝未跟踪子目录（已跟踪子目录与既有 `prepare_worktree` 一致）。
2. **分支名安全校验**：复用 `requested_branch(&repo, thread_id, Some(branch))`，拒绝空名、首尾空白、控制字符/NUL、前导 `-`、`refs/...` 完整引用、`@{...}` 历史/表达式、`@`、`HEAD` 及 `git check-ref-format --branch` 不接受的名称。
3. **固定 SHA 校验**：`normalize_pinned_sha` 只接受 40 或 64 位十六进制完整 SHA，并转小写；`verify_pinned_commit` 要求 `<sha>^{commit}` 解析成功且结果与原 SHA 完全相等，拒绝短 SHA、缺失对象、树、blob、标签对象及带表达式/空白的输入。
4. **已有本地分支与移动校验**：先确认 `refs/heads/<branch>` 存在（`show-ref --verify --quiet`），再读取该引用的原始对象 ID（不 peel），必须与 `expected_sha` 完全相等；分支不存在（包括仅存在同名标签或远程跟踪引用）或已被移动到其他提交时拒绝。
5. **占用校验**：读取 `git worktree list --porcelain -z`，按记录的完整 `branch refs/heads/<branch>` 精确匹配；分支在项目主检出或任意已登记链接工作树中被检出时拒绝并报告路径。
6. **目标占用校验**：只在以上通过后创建/规范化 `worktrees_root`；`worktree_path_for_thread` 目标用 `symlink_metadata` 判断，普通目录、普通文件、损坏符号链接、已有链接工作树等任何已存在项都拒绝，绝不清理、覆盖或接管。

### 2.3 检出、失败与后验

- 只执行一次 `git worktree add -- <target_string> <branch>`，**不传 `--force`**；短分支名用于让 Git 以附着分支方式检出（传入 `refs/heads/<branch>` 会使 Git 进入 detached HEAD）。
- 专属本地 Git 调用设置 `GIT_OPTIONAL_LOCKS=0` 与 `GIT_NO_LAZY_FETCH=1`，不调用 `fetch`/`pull`/`ls-remote`，不触发部分克隆懒抓取。
- `worktree add` 启动失败或非零退出：直接返回 `anyhow` 错误；若目标此时存在，错误附注 `preserved files at ...`，不执行删除、`git worktree remove` 或分支清理。
- 成功退出后仍做后验：重新读取 `refs/heads/<branch>` 必须仍等于固定 SHA；`inspect_linked_worktree` 必须确认目标为当前仓库 common dir 下的链接工作树、根路径一致、当前分支名与 `HEAD` 提交都精确匹配。任一不符（例如 `post-checkout` 钩子或并发写入移动了分支/HEAD）返回错误并保留全部现场。
- 全程不执行 `git branch`、`update-ref -d`、`git checkout`/`reset`、`git fetch`、目录删除或清理命令；不改变原检出文件、索引、HEAD 或分支引用。

## 3. 专属测试

`crates/cgear-workspace/tests/worktree_existing.rs` 全部使用 `temp_dir` 下的隔离临时 Git 仓库、本地路径和失败/移动钩子，无网络、无线上服务、真实配置或数据库：

1. `prepare_existing_branch_checks_out_existing_local_branch_at_pinned_sha`：已有本地分支按固定 SHA（输入大写、返回小写）成功检出到线程目录；返回字段与目标工作树分支/HEAD/文件正确；远程配置为不可达路径也不触发抓取；无分支新建/删除、工作树登记 +1；主检出脏文件、未跟踪文件和 HEAD 完整保留。
2. `supports_full_sha256_commit_ids`：SHA-256 仓库识别 64 位提交 ID 并成功检出已有分支。
3. `rejects_moved_missing_remote_only_and_non_commit_pins`：分支已移动、本地分支不存在、只有同名标签、只有远程跟踪引用、空/缩写/错误长度/非十六进制/空白/缺失的 SHA、树/blob/附注标签对象全部拒绝；目标不产生、分支与既有工作树不变；随后以当前 SHA 重试成功。
4. `rejects_occupied_branch_in_main_and_other_worktrees`：主检出当前分支与另一链接工作树占用分支均拒绝；另一工作树脏文件、HEAD、登记和工作树列表、主检出脏文件/状态、分支列表均保留。
5. `rejects_existing_targets_without_cleaning_them`：目标为普通目录、普通文件、损坏符号链接、已有其他分支链接工作树均拒绝且原文件/链接/登记保留；不新增分支或清理目录。
6. `rejects_invalid_and_unsafe_branch_names_and_repo_roots`：空/空白/前导 `-`/完整 refs/HEAD/@/历史展开/`..`/`.lock`/控制字符/NUL/非法字符等分支全部拒绝；缺失或非仓库路径、未跟踪仓库子目录拒绝；已跟踪子目录可检出，主检出保持不变。
7. `failed_checkout_preserves_local_changes_registration_and_existing_branch`：失败的 `post-checkout` 钩子分别写入普通文件、忽略文件、创建本地提交后退出 1；错误返回且目标目录、文件、登记、分支（含钩子提交后的新 tip）全部保留；重试不清理已有失败现场。
8. `rejects_branch_moved_by_successful_checkout_hook_and_preserves_it`：成功退出的 `post-checkout` 钩子提交移动分支，后验检测到移动而返回错误，并保留新提交、工作树登记和本地文件。

## 4. 验证记录

均在独立工作树、隔离临时目录与本地 Git 仓库执行；未启动或连接线上服务，未访问或修改数据库，未重启，未委派，未访问网络。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test worktree_existing --test worktree_isolation -- --test-threads=1` | 通过：新增 **8 passed, 0 failed, 0 ignored**；既有工作树隔离 **7 passed, 0 failed, 0 ignored**（合计 15 项） |
| `git diff --check` | 通过：无空白错误 |
| `rustfmt --edition 2024 --check crates/cgear-workspace/tests/worktree_existing.rs` | 通过：新增测试文件格式检查无差异 |

## 5. 未覆盖项与剩余缺口

1. **未接线**：未接入 `WorkspaceBackend` trait、`prepare_task_folder`、`crates/cgear-core` 编排、服务端 HTTP/MCP 路由或 Web UI 新线程流程；共享契约、服务端与前端由协调者按 A63 后续批次统一处理。
2. **仅单仓、严格拒绝复用**：只处理单仓库线程目录，不提供多仓任务目录布局、自选目标路径或已有工作树复用；目标已存在一律拒绝，因此同一线程重复调用不会幂等返回原绑定，需要由调用方决定回收/重建流程。
3. **不抓取也不写入配置**：不 fetch/更新远程引用，不自动创建分支，不初始化或更新子模块，不写入 `t3-merge-base`/upstream 配置，不执行 setup script、稀疏检出或 checkout worker 优化；预期提交必须已存在于本地对象库。
4. **失败保留但无自动清理**：失败钩子或并发的分支/目录变化会保留目标工作树、登记与分支现场，不自动删除新建的失败检出或陈旧登记；调用方/后续生命周期批次需要显式确认后清理，当前重复准备会因目标已占用而继续拒绝。
5. **并发边界**：`git worktree add` 本身不带 `--force` 会拒绝已占用分支/目录，检出前后有校验；但预检与实际检出之间仍不是跨进程原子事务，极端并发下若分支被移动，后验会返回错误并保留刚创建的工作树，不尝试不安全回滚；未实现上游的进程内 worktree 创建锁或跨进程工作区租约。
6. **平台与集成验证**：新增测试仅在 Linux 临时仓库和本地 POSIX 钩子/符号链接上验证；未验证 Windows/非 Unix 平台、真实托管平台、极端文件系统或全 workspace 测试套件。

## 2026-12-24 主线集成复核

对照 T3 739704f1。已从 WorktreeBaseDialog 经 ThreadCreate 和 WorkspaceBackend 接入单仓检出。分支列表返回完整 headSha，worktreeBranch 使用 new 或 existing 标签。已有分支禁用远端猜测，不能同时指定基点、PR 或嵌套仓库。客户端与服务端需一同更新。

临时 Git 仓库、HTTP 和隔离 Chromium 的 --pr-worktree 共验证分支移动后拒绝、刷新重选、原检出保持不变及占用保护。浏览器 8 项通过。NSH 模拟 503 后核对重试命令与线程 ID 不变。全量 Rust 480 通过、2 项真实 CLI 测试忽略，NSH 700 通过。未在生产服务切换版本。
