# A68 PR head 检出来源、已有分支与脏改动保护

- **日期**：2026-12-24
- **本地基线**：`07777fa75347c55836f2d068f4c4d4813b919f7f`（工作分支 `mmq/1922e242`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（2026-12-22，`perf(server): narrow inherited fork handoff projection reads (#62973)`）
- **改动范围**：仅新增本记录。未修改源码、共享契约、`schema.sql`、runtime、verify、依赖、其他文档或测试；未访问网络、真实托管平台、线上服务、真实配置或数据库，未重启服务，未委派子代理。
- **核对方式**：只读对照上游源码和 C-Gear 当前源码及本地隔离测试夹具，运行仓库要求的静态检查与既有定向回归。本文中的“实验”是后续实现或补测可按步骤复现的本地验收脚本，本轮没有新增或执行这些实现测试。

## 2026-12-24 主线复核

下方第 1–7 节保留 `07777fa` 的历史对照。主线已新增 [PR 头提交](a68-branch.md) 与可选的 `isCrossRepository`、`headRepositoryNameWithOwner`、`headRepositoryOwnerLogin`。GitHub 读取显式跨仓标记、来源仓库及所有者。Forgejo 从 `head.repo` 读取来源，在基仓库明确且 head 仓库为 null 时按来源已失效的跨仓 PR 处理。来源不详时不从分支名推断仓库。界面显示来源仓库或可用的所有者。仅用于展示，不据此添加 remote、拉取或更改本地检出。

创建后按平台返回的 PR 编号读取详情。GitHub 另校验 URL 与来源分支，Forgejo 核对编号、来源分支及非空 URL。隔离测试中 Forgejo 列表首项为同名分支的跨仓 #12，创建回执为同仓 #13，返回结果必须为 #13。GitHub 组合提交测试记录 `gh pr view` 的编号。失败后应先核查远端结果，尚无跨平台创建幂等键。按当前分支自动发现 PR 仍受托管平台候选列表限制，没有按任意编号打开、检出或复用 PR 工作树。

## 1. 结论摘要

上游 `GitManager.preparePullRequestThread` 不只是“按 PR 号执行 `git checkout`”：

1. 输入以 PR 引用（编号或 URL）定位，不要求先检出同名分支；结果返回本地分支、工作树路径（本地模式为 `null`）和 `isOnPullRequestHead`。
2. 它先把 PR 摘要解析为 head 分支、head 仓库身份、是否跨仓（fork）、head SHA 和状态，再按模式选择 literal checkout 或 worktree 准备。
3. 同一仓库与 fork 的来源不同：同仓可尝试主机 PR head ref，并在严格满足“开放 PR + 同仓仓库身份”条件时回退主远端 head 分支；fork 优先解析 head 仓库的远端或 clone URL，失败时仍可尝试主机 PR head ref，但不会把 base 域名的同分支误当作 PR。
4. 本地已有分支不一定拒绝：上游区分主检出已占用、其他工作树已占用、只有本地分支无工作树三类；复用工作树通过带锁、干净检查、祖先关系和重写保护的 `refreshCheckedOutBranch` 更新，本地提交或脏文件阻止移动并以 `isOnPullRequestHead=false` 保留现场。
5. 本地模式在 provider checkout 前拒绝 tracked 改动（staged/unstaged），但允许未跟踪文件；worktree 复用更新则把未跟踪文件也视为脏。上游 GitHub/Forgejo provider 的本地 checkout 还有各自的 fork 远端和 PR ref 逻辑，不能与 `GitManager` 的 worktree 材料化混为一谈。

C-Gear 当前没有 `preparePullRequestThread` 或 PR head 检出入口：`forge.rs` 只按当前分支查询/创建 PR 和 CI，`worktree.rs` 只创建新本地分支的线程工作树。`PullRequestInfo` 也没有 `headSha`、`isCrossRepository`、`headRepositoryNameWithOwner`、`headRepositoryOwnerLogin` 字段，无法表达 fork 来源，更无法验证检出是否到达 PR head。现有测试夹具只覆盖当前分支 PR 的查询、活动、讨论、CI、创建和 watch，没有 PR 引用解析、PR head fetch、fork 远端或复用工作树刷新场景。

## 2. 上游对照

约定：`T/` = `/tmp/t3code` @ `739704f1`；`C/` = 当前 C-Gear 工作树。

### 2.1 契约与入口

| 项目 | 上游位置 | 关键语义 |
| --- | --- | --- |
| 输入 | `T/packages/contracts/src/git.ts:179-185` | `GitPreparePullRequestThreadInput { cwd, reference, mode: "local" \| "worktree", threadId? }` |
| 结果 | `T/packages/contracts/src/git.ts:337-344` | `pullRequest` 摘要、`branch`、`worktreePath` 可空、`isOnPullRequestHead`（注释明确说明 false 表示本地提交或改动阻止复用工作树到达 PR head） |
| RPC | `T/packages/contracts/src/rpc.ts:2142-2144`；`T/apps/server/src/ws.ts:4959-4970` | `git.preparePullRequestThread`；本地模式先记录 `beforeCheckout` 并刷新状态 |
| 工作流锁 | `T/apps/server/src/git/GitWorkflowService.ts:518-531` | 本地模式在仓库根上取 checkout lease；worktree 模式直接交给 `GitManager` |
| 引用规范化 | `T/apps/server/src/git/GitManager.ts:870-874` | 去除首尾空白；只把 `#123` 归一化为 `123`，不把任意分支名当 PR 引用 |
| 摘要解析 | `T/apps/server/src/git/GitManager.ts:4431-4438` | 先通过 provider 的 `getChangeRequest` 取得摘要，再决定本地或工作树路径 |

### 2.2 `GitManager.preparePullRequestThread` 流程

上游主实现位于 `T/apps/server/src/git/GitManager.ts:4408-4870`，相关辅助函数在同文件 `1328-1590`、`4378-4406`。

1. **解析 PR 和来源仓库**：`normalizePullRequestReference` 后调用 `changeRequestProvider`/`getChangeRequest`；摘要携带 `headRefName`、`headSha`、`state` 及 fork 身份字段（字段整理见 `T/apps/server/src/git/GitManager.ts:407-465`、`876-915`）。
2. **本地模式（`mode: "local"`）**：
   - 先执行 `ensureNoTrackedChanges`，命令为 `git status --porcelain --untracked-files=no`；发现 staged 或 unstaged 改动立即报错，不调用 provider 的 checkout（`T/apps/server/src/git/GitManager.ts:4378-4394,4440-4445`）。未跟踪文件不在此检查内。
   - 调用 `provider.checkoutChangeRequest` 时只传 `cwd`/`reference`，没有 `force`（`T/apps/server/src/git/GitManager.ts:4442-4445`）。因此 GitHub provider 对已有分支使用非强制 `merge --ff-only`，Forgejo `fj` 路径非 force 只 checkout、不自动推进旧分支，`gt` 路径交给其 CLI；都不会无条件 reset。
   - 分支名取当前状态的 `details.branch`，缺失时才回退摘要 `headBranch`；随后尽力配置 upstream（`configurePullRequestHeadUpstream` 失败只记 warning）。
   - `moveToPullRequestHead` 仅在 `headSha` 是合法提交 SHA 时解析该提交，并调用 `refreshCheckedOutBranch`，返回其 `onTarget`；无法解析、缺少 SHA 或未到目标都返回 `false`（`T/apps/server/src/git/GitManager.ts:4396-4406,4446-4461`）。
3. **工作树模式（`mode: "worktree"`）**：
   - 用 `git rev-parse --show-toplevel` 加 realpath 得到仓库根，避免嵌套项目 cwd 把共享检出误认成其他工作树（`T/apps/server/src/git/GitManager.ts:4464-4475`）。
   - 本地分支名：同仓使用 `headBranch`；跨仓使用 `t3code/pr-<number>/<sanitized headBranch>`，空分支退化为 `head`；若与已有本地引用形成路径前缀冲突，则回退 `t3code-pr-<number>-<suffix>`，冲突时追加 `-2`、`-3`……（`T/apps/server/src/git/GitManager.ts:470-505`）。
   - 首次查找本地分支（`findLocalHeadBranch`，`T/apps/server/src/git/GitManager.ts:4611-4629`）：
     - 分支已登记在**其他工作树**：直接调用 `reuseExistingWorktree`；不直接 fetch 到被检出的分支。
     - 分支在**当前主检出**：报错“This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.”。
     - 分支存在但没有工作树：先创建/认领工作树，在 `onWorktreeClaimed` 回调中对新工作树执行 `refreshNewWorktree`；刷新失败会记录 warning 并返回 `isOnPullRequestHead=false`。
     - 没有本地分支：先按 PR head 材料化分支，再复查是否与其他工作树或主检出冲突，最后创建工作树并配置 upstream（`T/apps/server/src/git/GitManager.ts:4745-4850`）。
   - **新建/材料化分支**：
     - 非开放 PR（closed/merged）且摘要 head SHA 是合法 SHA：`materializeSettledPullRequestHead` 优先使用已记录 head；本地没有该提交时，依次尝试 PR head ref 和来源分支 fetch，仍没有则报错；在记录提交上创建本地分支（`T/apps/server/src/git/GitManager.ts:1552-1620`）。
     - 开放 PR 或没有可用记录 head：`materializePullRequestHeadBranch` 在明确知道 head 仓库时先 fetch head 仓库的 head 分支，失败再回退主机 PR head ref；摘要缺少 head 仓库名时先尝试主机 PR head ref。只有“开放 PR + 非跨仓 + 主远端仓库 key 与 PR URL 仓库 key 相同”才允许回退主远端 head 分支（`T/apps/server/src/git/GitManager.ts:1467-1563`）。跨仓或已结束 PR 的源分支名不可信，不执行该回退。
     - 明确知道 head 仓库时：用 `changeRequestProvider` 查询 head 仓库 clone URLs，按 origin 是否 SSH 选择 SSH/HTML URL，`ensureRemote` 优选 head owner 名称（冲突时由 Git 处理），fetch 该仓库的 head 分支并设置 upstream（`T/apps/server/src/git/GitManager.ts:1328-1418`）。
   - **PR head ref 选择**：`changeRequestHeadRef` 从 PR URL 的 provider 定义取得 head ref；GitHub/Forgejo 都是 `refs/pull/<number>/head`。若 PR 所属平台与当前检出 provider 不同且 URL 能解析出仓库，会为该仓库创建远端后再取 ref，避免把同号 PR 从错误远端抓取（`T/apps/server/src/git/GitManager.ts:1422-1453`；`T/packages/source-control-github/src/shared/definition.ts:158`；`T/packages/source-control-forgejo/src/shared/definition.ts:43`）。
   - **复用已有工作树**：`reuseExistingWorktree` 先记录 fetch 前的 `@{upstream}` 提交，尽力配置 upstream，然后优先 fetch PR head ref；失败时 closed/merged 用摘要记录 head，开放 PR 只有在该分支自己的 upstream 指向 PR `headBranch` 且不是 `.` 本地跟踪时才使用 upstream；最后调用 `refreshCheckedOutBranch`。刷新异常被捕获后返回 `isOnPullRequestHead=false`，只有确实发生移动才重新运行 setup script（`T/apps/server/src/git/GitManager.ts:4499-4608`）。
   - **新工作树刷新**：`refreshNewWorktree` 对 PR head ref fetch 后核对摘要 `headSha`（若摘要提供）；失败时核对 upstream 是否等于摘要 head；closed/merged 的记录 head 只用于确认已经在记录提交上，不用于移动检出去向；根据 head 提交是否出现在远端引用或 upstream reflog 中决定是否允许重写重置，再调用 `refreshCheckedOutBranch`（`T/apps/server/src/git/GitManager.ts:4631-4723`）。
   - **收尾**：所有成功结果都尽力写入 `branch.<branch>.t3-pull-request` 配置为 PR URL，并失效状态缓存（`T/apps/server/src/git/GitManager.ts:4851-4868`）。
   - setup script 只在有 `threadId` 且工作树被创建/检出或复用且确实移动时调用；失败记 warning，不改变检出结果（`T/apps/server/src/git/GitManager.ts:4411-4430,4598-4601,4785,4836`）。

### 2.3 GitHub 与 Forgejo 的 PR head 来源

| 来源 | 上游位置 | 头部信息与同仓/fork 处理 |
| --- | --- | --- |
| GitHub 摘要/字段 | `T/packages/source-control-github/src/server/GitHubSourceControlProvider.ts:480-529,1233-1251`；`T/packages/source-control-github/src/server/gitHubPullRequestJson.ts:418-445,1210-1252` | GraphQL/REST 归一化保留 `headRefName`、`headRefOid`、`isCrossRepository`、`headRepositoryNameWithOwner`、`headRepositoryOwnerLogin`。REST 直接比较 `head.repo.full_name` 与 `base.repo.full_name` 计算跨仓；head repo 缺失时字段为 null。 |
| GitHub 本地 checkout | `T/packages/source-control-github/src/server/GitHubSourceControlProvider.ts:930-1060` | 解析 base locator 与 head 仓库身份；同仓 `baseRemote` 为 base；fork 先找匹配 host+repo 的既有远端，否则按 base 账号读取 fork 仓库并 `ensureRemote`，协议跟随 origin fetch URL（SSH 用 `ssh_url`，否则 `html_url`）。先 fetch head 仓库的 head 分支；失败才回退 base 仓库的 `refs/pull/<number>/head`。跨仓且 head 分支等于 base default branch 时本地分支名为 `<owner>/<branch>`，否则为 head 分支名（`GitHubSourceControlProvider.ts:586-598`）。已有本地分支非 force 时 `merge --ff-only`，force 才 `reset --hard`；同步成功后才写 upstream。 |
| Forgejo 摘要/字段 | `T/packages/source-control-forgejo/src/server/forgejoPullRequests.ts:23-82`；`T/packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.ts:421-438` | `getPull` 按 PR 编号或 `/pulls/<number>` URL 读取详情；schema 包含 `base`/`head` 的 `ref`、`sha`、`repo`。`isCrossRepository` 在 base repo 存在且 head repo 缺失或 full_name 不同（忽略大小写）时为 true；head repo 缺失时 `headRepositoryNameWithOwner`/owner 为 null。`forgejoHeadBranch` 在 head 分支已删除且 `head.ref=refs/pull/<n>/head`、`repo` 非空、`flow != 1` 时取 `label`，否则保留 ref；已删除 fork 的 `repo` 为 null 或 AGit `flow=1` 保持 ref，避免把标签误当可 fetch 的分支名。 |
| Forgejo 本地 checkout | `T/packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.ts:671-741` | `fj` 路径直接 `git fetch -- <clone ssh/html url> refs/pull/<number>/head`，本地分支固定为 `pulls/<number>`；分支已存在时只 checkout，不自动推进，非 force 保持旧分支。`force` 先验证 `head.sha` 是 7-64 位十六进制提交，再 `git reset --keep <sha>`（保留可保留的脏文件，遇到冲突可失败）；非 `fj`（如 `gt`）走 CLI `pr checkout <number> --repo <repo>`。 |

### 2.4 同仓、fork 与特殊状态

| 情形 | 上游行为 | 必须保留的边界 |
| --- | --- | --- |
| 同仓开放 PR | worktree 本地分支名 `headBranch`；优先 fetch `refs/pull/N/head` 并核对摘要 `headSha`；仅在同仓、开放、仓库 key 一致时允许回退主远端 head 分支 | 不能把 fork PR 或已结束 PR 的 branch fetch 当回退；不能只凭分支名判断 PR 身份 |
| fork PR，head 仓库信息完整 | worktree 使用 `t3code/pr-N/<suffix>`；本地模式 GitHub 通常用 head 分支名（默认分支冲突用 owner/分支），Forgejo `fj` 用 `pulls/N`；远端优先匹配已存在的 head 仓库 remote，否则按 clone URL 建立远端 | 保留 base 仓库和本地 `main` 不受污染；upstream 应指向 head 仓库或保持 host PR ref 的无 upstream 状态，不误设 origin |
| fork PR，head 仓库信息缺失/已删除 | GitHub 本地 checkout 明确报 `The fork is gone.`；worktree 仍可尝试 host PR ref 成功，但失败时不允许回退 base 分支；Forgejo 保留 `refs/pull/N/head` 作为 head 分支名 | 跨仓不能因为同分支名存在于 base 就假成功；不能把 `ref` 路径片段当人类分支名 |
| 默认分支同名 | GitHub fork 本地 checkout 用 `<owner>/<default>` 避免重置 base 默认分支；worktree 命名本身已用 `t3code/pr-N/...`，不会占用本地 `main` | 不得把 fork 的 `main` 覆盖到本地或 base 的 `main`；已有同名前缀引用时仍要生成可创建名称 |
| closed/merged | 用摘要记录 head SHA 作为目标；记录提交本地缺失时尝试 PR ref/源分支 fetch；新分支建在记录提交，复用工作树只在已位于记录提交时确认 true，不向记录提交强行移动 | 分支可能在结束后继续推进；不能把推进后的 source branch 当 PR 结束时 head |
| 无 host PR ref / host 不支持 ref | 由 provider 定义 `changeRequestHeadRef` 决定；缺失时只允许满足同仓开放条件的远程分支材料化，否则明确报错 | 不能把 `gh`/`curl` 失败吞成成功，也不能用当前检出分支冒充 PR head |

### 2.5 本地 Git 已有分支与脏改动保护

`refreshCheckedOutBranch` 的关键实现见 `T/apps/server/src/vcs/GitVcsDriverCore.ts:11129-11295`：

- HEAD 已在目标且分支检查匹配：返回 `moved=false, onTarget=true`，不改文件。
- 移动前检查 `git status --porcelain`（包含未跟踪文件）及所有已填充子模块；任何 dirty 状态直接返回 `moved=false, onTarget=false`。
- 仅当 `HEAD` 是目标祖先（可 fast-forward），或重写场景下 `HEAD` 等于调用方允许的 `resetWhenHeadCommit`（例如 fetch 前的 upstream/已发布 head）才移动；否则原样保留并返回 `false`。
- 移动使用独占 `index.lock`、二次核对 HEAD/分支、`read-tree -m -u`、带旧值校验的 `update-ref`，重写前保留 `refs/t3code/pre-refresh`；失败回滚 checkout。该实现避免把用户在复用工作树里的本地提交、脏文件或未跟踪文件当成可覆盖内容。

模式差异也要区分：

| 场景 | 上游保护 |
| --- | --- |
| 本地模式有 staged/unstaged tracked 改动 | checkout 前拒绝，提示 commit/stash 或使用独立工作树；未跟踪文件可保留（`GitManager.test.ts:5217-5239`） |
| 本地模式已有分支领先/分叉 | GitHub provider 默认 `merge --ff-only`；领先但可快进的场景可保留本地额外提交并返回 `isOnPullRequestHead=false`；真正分叉会 checkout 失败且保留原提交（`GitManager.test.ts:5240-5269,5302-5324`） |
| 本地模式缺少有效 head SHA | `moveToPullRequestHead` 返回 false，不猜测 head |
| 复用工作树有本地提交/脏文件/未跟踪文件/脏子模块 | `refreshCheckedOutBranch` 不移动，返回 `isOnPullRequestHead=false`，文件与 HEAD 保留；不会重跑 setup（`GitManager.test.ts:5805-5959`） |
| 复用工作树干净且已发布旧 head | 可在确认祖先或允许重写时更新到 PR head；干净快进/重写成功返回 true（`GitManager.test.ts:5546-5804`） |
| 分支已在主检出 | worktree 模式拒绝并提示改用 Local；不改主检出分支（`GitManager.test.ts:6295-6326`） |
| 分支已存在于另一工作树但无 pending 刷新 | 直接复用该工作树并从工作树内部刷新，避免对已检出分支直接 fetch；见 `GitManager.test.ts:5960-6082` 及并发测试 |

## 3. C-Gear 当前实现与夹具入口核查

### 3.1 `forge.rs` 及调用入口

| C-Gear 入口 | 位置 | 当前能力 | 与 PR head 检出的缺口 |
| --- | --- | --- | --- |
| 远端识别 | `C/crates/cgear-workspace/src/forge.rs:296-426` | 解析 GitHub/Forgejo 主机、配置的 self-hosted 主机、mount 路径；`detect_forge_remote_state` 先 origin 后其他 remote，取第一个支持的 remote | 只有一个 `ForgeRemote`；没有 head 仓库 clone URL、远端匹配、head remote 选择或跨仓仓库 key |
| 当前分支 | `C/crates/cgear-workspace/src/forge.rs:351-364` | `rev-parse --abbrev-ref HEAD`；detached/unborn 返回 `None` | 没有工作树列表、分支占用或 PR head 目标解析 |
| GitHub PR 解析 | `C/crates/cgear-workspace/src/forge.rs:543-665,667-691` | `gh pr view <branch> --json number,title,url,state,isDraft,headRefName,baseRefName,reviewDecision,statusCheckRollup,updatedAt`；按 head 分支相等过滤 | 不请求 `headRefOid`、`isCrossRepository`、`headRepositoryNameWithOwner`、`headRepositoryOwnerLogin`；不能区分同仓/fork，也没有 PR 编号/URL 解析入口 |
| Forgejo PR 解析 | `C/crates/cgear-workspace/src/forge.rs:694-847` | 列表 `pulls?state=all&limit=50` 找第一个 `head.ref == branch`；`head.sha` 只用来查 commit status；状态、评审、检查转为 `PullRequestInfo` | 不读取 head/base repo 身份，不处理 `refs/pull/<n>/head`/`label`/`flow`，不按编号/URL 取详情，不看 PR head 提交，且 list 截断在 50 |
| 当前分支 PR 快照 | `C/crates/cgear-workspace/src/forge.rs:849-920` | `get_branch_pull_request(root, branch_override)` 只按当前分支/显式分支查 PR | 无 PR 引用入口、无 head 校验、不写工作树、无 `isOnPullRequestHead` |
| PR 创建 | `C/crates/cgear-workspace/src/forge.rs:923-990` | GitHub `gh pr create --head`/Forgejo POST `pulls`；创建后按 head 分支重新查询 | 不能指定 fork/源仓库身份，也不返回可验证的 head SHA/fork 元数据 |
| CI 日志/重跑 | `C/crates/cgear-workspace/src/forge.rs:1005-1260` | 按当前分支查 PR/CI 或显式 run id；Forgejo 用 curl | 不涉及 PR head 检出，沿用当前分支语义 |
| 活动/讨论 | `C/crates/cgear-workspace/src/forge_activity.rs:26-143`；`C/crates/cgear-workspace/src/forge_discussions.rs:130-185` | 校验 PR 编号、URL、headRefName/当前分支与远端身份；GitHub 活动/讨论及 Forgejo 活动走 JSON | 只校验 branch/url，不校验 head SHA/fork 仓库；没有 PR head 准备动作 |
| 契约字段 | `C/crates/cgear-contracts/src/workspace.rs:876-897` | `PullRequestInfo` 含 forge/repo/number/title/url/state/headBranch/baseBranch/review/ci/checks/updatedAt | 缺 `headSha`、跨仓和 head 仓库身份字段；无法支撑 fork 选择与 head 核对 |
| 工作树入口 | `C/crates/cgear-contracts/src/workspace.rs:117-123`；`C/crates/cgear-workspace/src/worktree.rs:367-473` | `prepare_worktree(repo_root, thread_id, base_ref, new_branch)` 创建 `mmq/<short>` 或用户指定的**新**分支，冲突/已有普通分支拒绝；同线程目标工作树幂等复用，不覆盖本地提交/脏改动 | 没有 `preparePullRequestThread`、PR 引用/模式输入、已有 PR 分支复用、PR head 刷新或 `isOnPullRequestHead`；未接 setup script/子模块与 PR head ref sync |
| 线程创建/服务入口 | `C/crates/cgear-core/src/orchestrator.rs:4990-5030`；`C/crates/cgear-server/src/http_ws.rs:1284-1303`；`C/crates/cgear-server/src/workspace_api.rs:1603-1636` | 线程创建只接受 `worktreeBaseRef`/`worktreeBranch`/`worktreeRepositories`；HTTP 只有当前 PR GET/POST 及活动、讨论、CI 路由 | 没有 PR prepare 路由或参数；不能把 `worktreeBaseRef`/`worktreeBranch` 当作 PR 引用/模式替代 |

补充：`C/crates/cgear-workspace/src/stacked.rs:167-200` 的 stacked PR 流程也只按当前分支读取/创建 PR；MCP 的 `pull_request_create`、`ci_logs`、`ci_rerun`、`watch_pull_request` 同样不提供 PR head 检出。`C/crates/cgear-workspace/src/worktree.rs` 的复用只检查“同一 thread 目标路径 + 同仓库 + 同分支 + HEAD 可解析”（`396-410`），对已有其他分支/普通目录/其他工作树一律报错；它没有脏改动检测与刷新，因为复用时完全不改动现场。该行为是现有通用工作树的安全基线，后续 PR 准备不能破坏它。

### 3.2 测试夹具逐入口核查

| 夹具入口 | 文件与测试 | 当前模拟内容 | PR head 覆盖缺口 |
| --- | --- | --- | --- |
| `forge.rs` 内联测试 | `C/crates/cgear-workspace/src/forge.rs:1274-1455` | `parses_github_and_forgejo_remotes`；`parses_github_pr_json_with_checks_and_review`（fixture JSON 无 head SHA/fork 字段）；`github_fake_cli_roundtrip`（临时 Git 仓库 + 假 `gh`，只实现 `pr view`/`pr create`/`run view`/`run rerun`） | 没有 headRefOid、fork 字段、`refs/pull/N/head`、真实远端 fetch 或分支/工作树状态断言 |
| `forge_remote.rs` | `C/crates/cgear-workspace/tests/forge_remote.rs:117-736`，共 6 项 | 主机归属（含 self-hosted 配置）、Forgejo mount、临时 Git 检测、unsupported host 无 CLI 调用、假 `curl` Forgejo 全流程（`head.ref`/`head.sha`、status、reviews、POST）、假 `gh` self-hosted | 假 `gh`/`curl` 只返回当前分支列表/详情；Forgejo fixture 的 `head.sha="abc123"` 仅作 status URL 片段；没有 `repo`/`isCrossRepository`、没有 fork 远端、没有 PR head ref、没有 prepare 调用 |
| `forge_integration.rs` | `C/crates/cgear-server/tests/forge_integration.rs:138-579`，1 项 | 临时 Git 仓库、假 `gh` state 文件、HTTP 配对/线程、PR GET、activity/comments/reviews/commits、MCP create/CI/watch、stacked commit_push_pr；本地裸仓库只作 push destination，`GIT_ALLOW_PROTOCOL=file` | `gh pr view` fixture 无 head SHA/fork 字段；`api pulls/101` 只给 head.ref/url；没有 GET/POST prepare；没有 refs/pull/fork ref fetch；原 origin 仍是合成 GitHub URL，fetch 路径未打通 |
| Chromium 验证夹具 | `C/.agents/skills/verify/scripts/fixture-gh.cjs:1-53`；`C/.agents/skills/verify/scripts/drive.mjs:107-145` | `verify-pr` 分支、PR #31 的 `pr view`、GraphQL 行内讨论、REST comments/reviews/commits；本地 `github.example.invalid` 仿真 | `pr view` 无 headRefOid/isCrossRepository/fork 字段；只测 PR 详情/活动/讨论展示，不测 PR 引用解析或 head fetch |
| 工作树隔离夹具 | `C/crates/cgear-workspace/tests/worktree_isolation.rs`（7 项）；`C/crates/cgear-server/tests/task_folder.rs`；`C/crates/cgear-server/tests/peer_handoff_integration.rs` | 通用 worktree 基准、已有分支/普通目录冲突、同线程复用保留本地提交/脏改动/未跟踪文件、失败清理、多仓/任务目录、分支命名；均不调用 forge/PR | 没有 PR 引用/PR head 刷新、fork 远端、工作树 on-target 判断；不能替代 PR head 验收 |
| 活动/讨论夹具 | `C/crates/cgear-workspace/src/forge_activity.rs:150-159`；`C/crates/cgear-workspace/src/forge_discussions.rs:190-252`；上述 integration/Chromium 夹具 | 大 ID/UTF-8 裁剪、分页、GraphQL/REST 活动与讨论、URL/分支冲突 409 | 只验证分支/URL 目标变化；没有 head SHA、fork repo、PR ref 或准备模式覆盖 |

## 4. 最小契约（只记录，不在本批修改）

在保留 Direct-IP 配对、当前线程/工作区 HTTP/MCP 行为和 `worktree.rs` 现有安全复用语义的前提下，后续实现的最小契约应覆盖以下内容；共享契约、schema、runtime、服务路由和 UI 接线由协调者统一决定，本记录不把它们作为本批改动。

1. **输入与引用解析**：
   - 独立的 PR 准备操作，输入至少包含 `cwd`、PR `reference`（编号、`#编号` 或平台 PR URL）、`mode`（`local`/`worktree`）及可选 `threadId`；不得把 `worktreeBaseRef`/`worktreeBranch` 复用为 PR 引用。
   - 解析 base 仓库来自 PR URL 定位或当前仓库 remote；解析 head 仓库、`headBranch`、`headSha`、`isCrossRepository`、PR 状态。当前 `PullRequestInfo` 缺这些字段时，先在 forge 适配层保留内部元数据；若需要跨层返回，修改共享契约/`src/contracts.ts` 必须由协调者集中处理。
2. **结果语义**：
   - 返回 PR 摘要、实际本地 `branch`、`worktreePath`（local 为 `null`）和显式 `isOnPullRequestHead`。
   - `isOnPullRequestHead=true` 只在确认检出实际位于 PR head（或已结束 PR 的记录 head）时返回；缺少可验证 head、fetch 失败、工作树有本地提交/脏文件/未跟踪文件/子模块变化导致未移动时返回 `false`，且不得用 false 结果触发强制 reset/清理。
3. **来源与网络边界**：
   - GitHub/Forgejo 支持 `refs/pull/<number>/head`；同仓开放 PR 的 branch fetch 回退必须同时满足仓库身份一致；fork 优先使用 head 仓库 remote/可解析 clone URL，head repo 缺失时只能走 host PR ref，失败要明确报错。
   - 已有本地 remote 匹配要按 host + 仓库路径规范化；fetch 失败、PR 已删除/不存在、目标仓库不可用、head SHA 校验不符都要保留既有分支和工作树现场。
   - 保留现有 unsupported host 明确错误与不调用 `gh`/`curl` 的边界；不新增真实网络探测或后台抓取。
4. **本地 Git 分支与脏改动保护**：
   - local 模式在调用 provider checkout 前只检查 tracked 改动并拒绝；不得覆盖 staged/unstaged 文件；未跟踪文件若不影响 checkout 应保留。
   - worktree 模式复用已登记工作树时保留本地提交和脏/未跟踪/子模块现场；只有干净且满足安全快进或上游允许重写条件才推进；主检出已占用目标分支时拒绝并提示使用 local 或切换分支；其他工作树、普通目录、损坏路径、无归属目录不可接管或删除。
   - 新分支名/工作树路径不得覆盖 base 本地分支（尤其 fork 的 `main`）；Git 操作应沿用现有仓库归属/路径校验与锁粒度，避免直接 fetch 到被检出的本地分支。
5. **测试夹具契约**：
   - GitHub 假 `gh` 的 `pr view`/API 必须能返回并让实现请求 `headRefOid`、`isCrossRepository`、`headRepositoryNameWithOwner`、`headRepositoryOwnerLogin`（或等价的 REST/GraphQL 结构）；派生字段不能只靠分支名猜测。
   - Forgejo 假 `curl` 的 `pulls/<n>` 与列表必须包含 `head.sha`、`head.repo`、`base.repo`、`head.ref`/可选 `label`/`flow`；测试夹具使用真实临时裸仓库和本地 `url.<path>.insteadOf`（配合 `GIT_ALLOW_PROTOCOL=file`）创建 `refs/pull/<n>/head` 与 fork 分支，禁止访问外网。
   - 为 PR 准备新增独立隔离测试，不修改现有共享测试来规避断言；测试必须同时断言分支、HEAD、status/未跟踪文件、上游/远端、失败后无残留和无意外 checkout。

## 5. 可复现实验（后续实现与验收用，本轮仅记录）

以下实验全部使用 `mktemp` 临时目录、本地裸仓库、本地 `git` 和假 `gh`/`curl`，不访问网络、真实账户、线上服务或数据库。仓库已有 `forge_remote.rs`/`forge_integration.rs` 的 `ENV_LOCK`、临时 Git 仓库、假 CLI 模式可作为基础；准备 PR 功能时把它们扩展为独立测试入口，而不是把 PR head 断言塞进当前分支 PR 查询测试。

### 通用准备

```sh
tmp=$(mktemp -d)
git init --bare -b main "$tmp/origin.git"
git init --bare -b main "$tmp/fork.git"
git clone "$tmp/origin.git" "$tmp/checkout"
git -C "$tmp/checkout" config user.email test@example.invalid
git -C "$tmp/checkout" config user.name Test
git -C "$tmp/checkout" commit --allow-empty -m initial
git -C "$tmp/checkout" push origin main
git -C "$tmp/checkout" remote set-url origin https://github.example.invalid/acme/app.git
git -C "$tmp/checkout" config url."$tmp/origin.git".insteadOf https://github.example.invalid/acme/app.git
# fork 另设：
# git -C "$tmp/checkout" config url."$tmp/fork.git".insteadOf https://github.example.invalid/fork/app.git
# 执行 fetch 时设置 GIT_ALLOW_PROTOCOL=file；不要创建真实网络 remote。
```

### 实验 A：同仓 PR、PR ref 与 branch 回退边界

1. 在 `origin.git` 建立 `main` 和 feature 提交，并设置 `refs/pull/42/head` 指向 PR head；另建一个仅存在于 `refs/pull/42/head` 的 ref-only PR（不建远端 head 分支），或在 base 同名分支放不同提交用于验证“不得误用”。
2. 假 `gh` 对 `pr view 42 --json ...` 返回同仓元数据：`headRefName=topic`、`headRefOid=<pr-head>`、`isCrossRepository=false`、`headRepositoryNameWithOwner=acme/app`、`headRepositoryOwnerLogin=acme`、`state=OPEN`；记录实际请求的 `--json` 字段。
3. 在 `checkout` 的 `main` 上运行 worktree 准备。断言：
   - 本地分支为 `topic`，工作树 HEAD 等于 `<pr-head>`，`isOnPullRequestHead=true`；
   - 主检出 `main` 未被移动；
   - 删除 `refs/pull/42/head` 但保留正确的同仓开放 head 分支时可按上游规则回退；把 PR URL 改成另一仓库 key、或把 PR 改为 closed/merged 后，不得再以同名分支错误回退；
   - PR head ref 的提交与摘要 `headOid` 不一致时失败而不是返回 true。

### 实验 B：fork 来源、默认分支同名与缺失 fork

1. `fork.git` 有提交 `fork` 的 `topic` 分支（或 `main` 分支）与 `refs/pull/43/head`；`origin.git` 的 `main` 与 fork 不同，且没有 `fork` 的用户分支。
2. 假 `gh` 返回 `isCrossRepository=true`、`headRepositoryNameWithOwner=fork/app`、`headRepositoryOwnerLogin=fork`、`headRefName=topic`（另设 `headRefName=main` 子例）、`headRefOid=<fork-head>`。
3. 运行 worktree 准备，断言：
   - fork PR 的 worktree 分支为 `t3code/pr-43/topic`（默认分支同名子例为 `t3code/pr-43/main`），不占用/不推进 base 的 `main`；
   - 远端/upstream 指向 fork 仓库或按上游规则保持 PR ref fallback，`origin/main` 与本地主检出保持不变；
   - 预先创建会与 `t3code/pr-43/...` 形成 Git 引用前缀冲突的分支时，断言返回不冲突的 `t3code-pr-43-...` 名称；
   - 删除 fork repo 信息或 fork 分支只保留 PR ref 时，断言仍能尝试 host PR ref；两者都不可用时明确失败，不把 base 同名分支当来源。另以缺失 head 仓库的 GitHub local checkout 验证“The fork is gone.”边界，不改变工作区。

### 实验 C：已有分支、已占用工作树与脏改动保护

1. 在 `checkout` 的另一个工作树检出 PR 分支，分别构造：
   - 干净且落后：准备后复用原路径并快进到 PR head，断言 `isOnPullRequestHead=true`；
   - 干净且 PR 经 force-push 改写、目标与已发布旧 head 的关系符合安全重置条件：允许更新并返回 true；
   - 工作树有本地提交、staged/unstaged 修改、未跟踪文件或子模块脏状态：准备后路径不变，HEAD、文件、status 原样保留，`isOnPullRequestHead=false`，不重跑 setup；
   - 没有工作树但已有本地分支：验证准备不会直接在该分支上 `fetch`；干净情况按规则创建/更新，领先且不满足安全更新条件时保留额外提交并返回 false。
2. 把 PR 分支直接检出在 `checkout` 主检出：worktree 准备必须报已占用主仓库并保持原分支/文件，不能偷偷切换到临时分支。
3. 在 local 模式构造 staged 与 unstaged tracked 改动，再分别保留未跟踪文件：前者在 provider checkout 前失败且文件/HEAD/status 不变；去掉 tracked 改动后应能检出并保留未跟踪文件。本地分支领先时验证额外提交保留且 `isOnPullRequestHead=false`；真正分叉时 checkout 失败且不丢提交。
4. 所有子例核对工作树外主仓库、其他工作树、普通目录、损坏路径与分支引用均未被清理或改写；本实验不执行任何强制删除来“恢复”夹具。

### 实验 D：Forgejo `fj` 与跨仓字段

1. 使用本地 bare 仓库和真实 `git`，假 `curl` 返回 `pulls/44` 详情，含 `head.ref`、`head.sha`（真实 40 位提交）、`head.repo`、`base.repo`、`state`/`merged`；对 `fj` 路径让 fake curl 提供 clone/ssh URL，并用本地 `insteadOf` 把 fake URL 映射到临时 bare 仓库。
2. 断言：
   - 首次 checkout 通过 `git fetch ... refs/pull/44/head` 建 `pulls/44` 并到 head；
   - 已存在且落后的 `pulls/44` 在非 force checkout 下不被自动推进；`force` 只接受合法 head SHA，`reset --keep` 保留可保留的未提交文件；
   - `head.repo=null` 或 `flow=1` 的 `refs/pull/N/head` 不被 `forgejoHeadBranch` 误当普通分支名；正常 fork 的 `label` 与 repo 身份被保留；
   - 所有请求只命中假 `curl` 的预期路由，无真实网络调用。

### 实验 E：已结束 PR 与夹具完整性

1. 构造 merged/closed PR：远端 head 分支在合并后继续追加提交，记录 head 指向合并时提交；准备新工作树必须落在记录提交，不推进到 source 分支新 tip；复用工作树若已有其他提交则保留并返回 false，不能为了记录 head 强制移动。
2. 删除记录提交的本地对象并保留 host PR ref，验证可从 PR ref 恢复；再把 PR ref 也移除，验证明确报错且不留下伪成功分支。
3. 夹具审计检查：在假 `gh`/`curl` 中记录所有参数，确认没有请求真实主机、`gh auth`、用户配置或线上 API；所有 Git fetch 目标均为临时本地裸仓库；对现有三个 Rust 夹具入口（`forge_remote.rs`、`forge_integration.rs`、`forge.rs` 内联）以及 Chromium 的 `fixture-gh.cjs` 逐项列出新增字段支持情况。

## 6. 验收边界与缺口

### 6.1 本批验收边界

- 本批只交付这份 audit 记录；`nsh check`、定向既有 NSH 回归、`node scripts/check-repo.mjs` 和 `git diff --check` 通过只证明当前仓库结构、类型及既有文档/代码未破坏，**不证明 PR head 准备已实现**。
- 没有修改或运行真实托管平台；GitHub/Forgejo 的 PR URL、企业版 host、自托管 mount、token 和认证行为仅作源码对照或未来假 CLI 验收范围。
- 没有修改共享契约、schema、runtime、服务路由、UI、依赖、verify 技能或任何共享文档；不引入旧版本兼容、版本协商、迁移或 shim。
- 后续实现必须保持 Direct-IP 配对/线程/工作区现有行为；PR 准备作为独立能力接线，不能改变当前 PR 查询、活动、讨论、CI、watch 和 stacked commit/push/create 的既有语义。

### 6.2 当前明确缺口（后续批次处理）

| 缺口 | 影响 | 需要的下一步 |
| --- | --- | --- |
| 无 PR 准备契约/入口 | `git.preparePullRequestThread` 对应的输入、结果和 HTTP/服务调用均不存在 | 协调者统一扩展共享契约/`src/contracts.ts` 与调用入口；本轮不改 |
| 无 PR 引用解析和完整 head 元数据 | `forge.rs` 只能按当前分支查列表/`pr view <branch>`，丢弃 head SHA、fork repo 和跨仓标志 | 增加按编号/URL 取 PR 详情、保留 head identity、校验 head SHA；GitHub/Forgejo 双路径 |
| 无 fork 远端/clone URL 获取 | 无法为目标 head 仓库选 remote 或执行 PR ref fallback 的身份保护 | 复用/新增 `getRepositoryCloneUrls` 等价能力，按 host+owner/repo 匹配 remote，处理缺失 fork |
| 无安全刷新已有工作树能力 | `worktree.rs` 只能复用同一线程原路径且不刷新；`GitManager` 的干净检查、祖先/重写保护、锁与回滚均未移植 | 在 worktree 层实现或抽取可测试的刷新原语；保留现有归属校验，不破坏通用线程工作树行为 |
| setup/submodule/生命周期不在最小范围 | 上游会运行 setup script、子模块初始化及分支配置；本记录只定义 head 准备最小边界 | 若产品要求对齐，按批次分开接线和测试，不把无关能力混入最小契约 |
| 测试夹具不覆盖新场景 | 当前假 `gh`/`curl` 无 headOid/fork/refs；没有 PR 准备测试 | 按第 4、5 节扩展独立测试和夹具；本地 only、无网络，逐项断言无残留与脏保护 |

## 7. 本批验证记录

> 仅跑仓库要求检查，不运行在线/真实平台验证。本批只新增文档，没有修改 NSH 源码，因此没有新增的受影响 NSH 测试；运行了与 PR runtime 相关的既有定向回归。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/runtime/smoke.test.ts --filter "phase 1 git"` | 通过：`1 test: 1 passed, 0 failed`（既有 PR/CI runtime helpers 回归；本批未改源码） |
| `node scripts/check-repo.mjs` | 通过：`5 structural checks, 0 violations` |
| `git diff --check` / `git diff --cached --check` | 通过：无输出 |

## 2026-12-24 集成验证

服务端与工作区 Rust 套件通过 205 项，NSH 全量通过 687 项。隔离 Chromium 通过 156 项，新增 pr-source 确认模拟 GitHub 的来源标记为 reviewer/fork。创建后按编号回读由 Rust 假 CLI 与本地 HTTP 测试验证，浏览器中的创建请求使用模拟响应。未向真实平台提交 PR。

## 2026-12-24 获取 PR 提交

对照 T3 Code `739704f1` 的 `GitManager.ts` 1422–1531、4639–4677，GitHub `shared/definition.ts` 和 Forgejo `ForgejoSourceControlProvider.ts` 671–741。工作区 `pr_head::fetch_pr_head` 先核对平台、仓库、主机、编号及完整提交 ID，再从已配置的同仓 remote 读取 PR 引用。取到的对象若与平台声明不一致则拒绝。引用不可用时，只有开放或草稿 PR 才尝试已确认来源的分支。跨仓回退要求同主机且已配置来源仓库，不自动添加 remote。目标必须是提交，临时引用按实际对象 ID 清理。

`cargo test --offline -p cgear-workspace --test pr_head -- --test-threads=1` 的三项临时 Git 测试通过。假 SSH 只调用本地 git upload-pack，验证同名 fork、未知来源、关闭与合并、提交漂移、错误 URL、保留工作区和 FETCH_HEAD。此处为工作区内部能力，尚未接入创建命令。

## 2026-12-24 从项目新建 PR 审阅线程

对照同一上游版本 `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的
`apps/web/src/components/PullRequestThreadDialog.tsx` 和
`apps/server/src/git/GitManager.ts` 中的 `preparePullRequestThread`。
本次仅覆盖新建隔离工作树。原目录检出、为已有工作树追踪 PR 和自动执行初始化脚本不在本次验证范围内。

项目菜单打开新建工作树弹窗，选择 From pull request… 后输入编号或地址。
`GET /api/projects/{project_id}/pull-request?reference=...` 读取平台快照。
切换模式或改写输入会取消旧查询，缺少可用的完整提交 ID 时不能提交。
`threadCreate.worktreePullRequest` 只携带预览给出的 URL 和 headSha，
可同时指定新分支名，不与基准分支或子仓库选择混用。

编排器在全局命令锁外复查平台和取回 Git 对象，再在锁内复核回执、项目根目录和提交。
检出前使用完整的 commit 表达式，复用目录时还要求绑定提交匹配。
按上游 `GitManager.ts` 4209、4267、4856 的分支标记机制，在实际工作树的分支和 HEAD 都通过复核后，将 PR URL 写入仓库本地 `branch.<branch>.cgear-pull-request`。配置锁定时记录警告，仍可使用该工作树。后续推送不会自动移动审阅分支。
查询快照会重新验证标记和当前项目的主机、仓库及编号，评论与评审请求还会在读取前后校验本地分支。CI 日志和重跑默认仍按本地分支查询。

- `forge_integration` 使用临时裸仓库、模拟 GitHub 和本地 SSH 替身。验证预览后平台更新、Git 取回值变动、共享模式或混合基准拒绝，以及真实检出、原检出保持、回执重放。自定义 `review/101` 分支能读取 `feat/forge-e2e` 的评论，切走后旧请求返回 409。
- NSH 688 项通过。隔离打包 Chromium `--approval` 157 项通过，新增项验证预览来源与提交并取消，实际创建与后续分支关联由 HTTP 测试验证。未连接真实托管服务。
`p2b_state_machines` 通过受控等待验证其他项目可继续创建，已有工作树的提交不符时拒绝绑定，重放拒绝回执无需再次取回。
