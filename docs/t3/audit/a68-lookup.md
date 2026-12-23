# A68 PR 引用只读查询入口

- **日期**：2026-12-24
- **本地基线**：`afbe02124ddddc76a401da10160fe48f049d4b8f`（工作分支 `mmq/cb2c9a63`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（2026-12-22，`perf(server): narrow inherited fork handoff projection reads (#62973)`）
- **改动范围**：仅 `crates/cgear-workspace/src/forge.rs`、新增 `crates/cgear-workspace/src/forge_lookup.rs`、新增 `crates/cgear-workspace/tests/forge_lookup.rs` 与本记录。未修改服务端、共享契约、`src/contracts.ts`、`schema.sql`、runtime、`worktree.rs`、verify、依赖、其他文档或测试；未访问网络、真实托管平台、线上服务、真实配置或数据库，未重启服务，未委派子代理。
- **上游对照方式**：只读阅读 `/tmp/t3code` 对应源码；本地只使用临时 Git 仓库、假 `gh`/假 `curl` 与合成环境变量。

## 1. 上游语义与本批收窄

| 上游位置 | 语义 | 本地收窄与边界 |
| --- | --- | --- |
| `T/apps/server/src/git/GitManager.ts:870-874` `normalizePullRequestReference` | 去除首尾空白；只把 `#<digits>` 归一化为 `<digits>`，其他字符串原样保留 | 保留去空白与 `#<number>` 归一化；额外要求 PR 编号为正整数、无前导零、不溢出，拒绝 `0`、`#0`、`042` 等歧义写法 |
| `T/apps/server/src/git/GitManager.ts:4367-4378` `resolvePullRequest` | 规范化引用后经 `changeRequestProvider` 调 `getChangeRequest`，返回 `toResolvedPullRequest` 摘要（编号、标题、URL、base/head 分支、状态） | 导出 `forge::resolve_pull_request(root: &Path, reference: &str) -> anyhow::Result<PullRequestInfo>`；复用当前 `PullRequestInfo`，包含已有 `headSha`、跨仓标记及来源仓库/所有者字段，不改共享契约 |
| `T/apps/server/src/git/GitManager.ts:928-941` `changeRequestProvider` | 若引用 URL 的公开主机属于另一家已支持 provider，会切换 provider 读取 | C-Gear 只查询当前确定 remote 的仓库；不因 URL 主机或路径切换平台，也不接受其他平台主机或路径 |
| `T/packages/source-control-github/src/server/gitHubRepositoryResolution.ts:132-158` `parsePullRequestReference` | 接受编号、`#编号`、GitHub PR URL 的 `owner/repo/pull/N` 定位，其他字符串回退为分支选择器；URL 允许指向任意仓库 | 只接受编号、`#编号`、本仓完整 Web URL；不支持分支引用，避免数字分支与编号歧义；拒绝非本仓 URL（与上游 GitHub 测试 `GitHubSourceControlProvider.test.ts:540-563` 明确读取其他仓库 URL 的行为不同） |
| `T/packages/source-control-github/src/server/GitHubSourceControlProvider.ts:801-850` `readPullRequest` | URL 解析出的 owner/name/host 直接作为查询 locator；编号查询从当前仓库解析，失败/缺失有专门错误 | URL 先与当前 remote 的主机（含端口）、scheme、仓库和 PR 号严格核对；请求只执行 `gh pr view <number> --json <既有字段>`，不把用户 URL 作为 `--repo` 或请求地址 |
| `T/packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.ts:421-438` `getPull` | 正则从 `#N` 或 URL 的 `/pulls/N` 提取编号；后续请求始终用当前仓库，不校验 URL 的主机、端口、子路径、仓库或平台形态 | 编号、主机/端口、scheme、Forgejo 挂载子路径、仓库与 PR 号全部核对；只对当前 API base 的 `/repos/{owner}/{repo}/pulls/{number}` 发只读 GET |
| `T/packages/source-control-core/src/shared/definition.ts:508-521` `parseChangeRequestPath`；`T/packages/source-control-forgejo/src/shared/definition.ts:100-170`；`T/packages/source-control-github/src/shared/definition.ts:107` | 解析 http/https PR 路径，编号需为正安全整数；GitHub 路由 `/<owner>/<repo>/pull/<n>`；Forgejo 路由 `/<...>/pulls/<n>`，主机 identity 可含端口，自托管挂载需匹配 authority 与挂载前缀 | 本地按当前 `ForgeRemote` 与既有 `CGEAR_GITHUB_HOST`/`CGEAR_FORGEJO_URL`/`FORGEJO_URL`/`CGEAR_FORGEJO_API_BASE` 配置计算期望 Web origin/mount；GitHub 不允许子路径挂载；Forgejo 校验配置中的挂载前缀（公开主机挂载为空） |

## 2. 实现

### 2.1 导出与引用解析

- `forge.rs` 通过 `#[path = "forge_lookup.rs"] mod forge_lookup;` 引入子模块并在 `forge` 模块公开 `resolve_pull_request`，未改 `lib.rs`。调用路径为 `cgear_workspace::forge::resolve_pull_request`。
- `forge_lookup.rs:parse_reference`：
  - 去除首尾空白；拒绝空串、控制字符、分支名、缺少 scheme 的地址及其他非编号/非 URL 字符串。
  - 接受 ASCII 十进制正整数（无前导零）与 `#<正整数>`；检查 `u64` 解析溢出。
  - 接受 `http://` 或 `https://` 完整 URL；拒绝带 userinfo（`@`）、空白/控制字符、非法端口、空 host、空/双斜杠路径、`.`/`..` 段以及其他 scheme。允许 PR 号后的网关子路径、查询串或片段（沿用上游路由前缀语义），但从不把该 URL 用作请求目标。
- `forge_lookup.rs:validate_web_url`：
  - scheme 必须等于当前确定 Web scheme（HTTP remote 保留其 http/https；SSH/SCP remote 默认 https，显式自托管配置可提供 http/https scheme）。
  - authority 规范化大小写并将默认端口（http 80/https 443）归一；非默认端口必须精确匹配当前 remote 或显式配置中的主机端口。
  - 仓库路径按当前平台路由严格核对：GitHub 必须是 `/owner/repo/pull/<number>` 前缀；Forgejo 必须是 `<mount 各段>/owner/repo/pulls/<number>` 前缀。owner/repo 大小写不敏感比较，挂载子路径逐段精确匹配；公开主机不允许额外挂载前缀。
  - 拒绝其他仓库、其他主机/端口、其他平台路径形态（如 GitHub 用 `pulls`、Forgejo 用 `pull`）、非法或零 PR 号。

### 2.2 当前主机与挂载来源

- 复用现有 `require_forge_remote`：先 `origin`，再按现有顺序遍历其他 remote，取第一个支持的 GitHub/Forgejo remote；不修改既有 Direct-IP 或当前 PR 分支查询逻辑。未配置或不支持的主机、无 remote 仓库在启动任何 `gh`/`curl` 前失败。
- `ConfiguredHost` 仅新增保存配置 URL scheme 的私有字段（`parse_configured_host` 同步解析）；默认 GitHub/Forgejo 归属、端口、SSH hostname 匹配和既有 public API 不变。
- Forgejo 挂载来自当前匹配的 Forgejo 配置（`parse_configured_host` 已剥离末尾 `/api/v1`）；公开 Codeberg 或按主机标签识别的 Forgejo 主机挂载为空。

### 2.3 只读查询、响应核对与复用解析

- GitHub：只调用既有 `run_gh(root, ["pr","view", "<number>", "--json", GITHUB_PR_VIEW_JSON_FIELDS])`。`GITHUB_PR_VIEW_JSON_FIELDS` 从 `fetch_github_pr` 提取为共享常量，字段保持不变（含 `headRefOid`、`isCrossRepository`、`headRepository`、`headRepositoryOwner`）。解析复用 `parse_github_pr_json`，因此复用 `pr_head_sha` 与 `pr_source`。响应 `number` 必须等于请求编号，响应 `url` 必须通过同一 Web identity 校验并指向同一 PR 号。
- Forgejo：只调用一次 `run_curl_json("GET", "{api_base}/repos/{owner}/{repo}/pulls/{number}", token, None)`；请求地址由当前远端/配置构造，绝不使用用户 URL。响应 `number` 与 `html_url` 按当前 Web identity 核对。解析复用重构后的纯详情路径 `parse_forgejo_pr_detail`：复用 `pr_head_sha`（`head.sha`）、`pr_source`（`head.repo`/`base.repo`）以及原 `parse_forgejo_pr` 字段归一化；原有快照与创建路径仍走 `parse_forgejo_pr`，继续补抓 status/reviews。只读查询不额外请求 status/reviews，因此 `checks` 为空、`review_state`/`ci_status` 为 `None`。
- 不读取当前分支、不要求 PR 已检出；不执行任何写入、fetch、checkout、worktree 或配置修改。`gh pr view`/curl 失败、JSON 解析失败、响应编号/URL 不符均返回带原因的 `anyhow::Error`。

## 3. 测试

新增 `crates/cgear-workspace/tests/forge_lookup.rs`（5 项，独立 `ENV_LOCK`、临时 Git 仓库、假 `gh`/假 `curl`、合成 URL 与环境变量，无外网/真实凭据）：

1. `github_lookup_accepts_number_hash_and_current_repo_url_only`：分离 HEAD 的临时仓库上验证 `42`、`#42`、本仓 URL（含大小写、`/files` 子路径、查询串与片段）均返回带 `headSha`/fork 字段的 PR；断言 `gh` 仅收到 `pr view 42 --json ...` 且日志无用户 URL/查询标记；验证分支名、零/前导零、错误平台路径、非本仓、错误主机/端口/scheme、userinfo、路径 `..`、双斜杠等均在无 CLI 调用下拒绝；验证响应编号/仓库/端口不符与缺失 PR 的错误。
2. `github_self_hosted_host_port_and_scheme_are_strict`：`CGEAR_GITHUB_HOST=https://code.example.test:8443` 下核对端口、scheme、额外子路径；响应 URL 缺端口/错 scheme 被拒绝；SSH remote 同配置要求带配置端口。
3. `forgejo_lookup_reads_exact_detail_endpoint_and_checks_mount`：`CGEAR_FORGEJO_URL=http://scm.example.test:3000/forgejo/api/v1/` 下验证只发生 `GET .../forgejo/api/v1/repos/team/app/pulls/12`（无 status/reviews、无用户 URL 标记），返回 `headSha`/fork 字段；验证错 scheme/端口、缺挂载、错挂载、错仓库、GitHub 路由、错平台主机、非法编号在无 curl 调用下拒绝；验证响应编号/URL/挂载错误。
4. `forgejo_public_repository_rejects_extra_mount_path`：公开 `codeberg.org` 无配置挂载时只接受 `https://codeberg.org/team/app/pulls/5`，拒绝额外 `forgejo` 子路径、`pull` 路由、其他仓库/端口/scheme；确认无 `FETCH_HEAD` 生成。
5. `unsupported_or_missing_remote_never_spawns_forge_tools`：GitLab remote 和无 remote 仓库在调用前失败，假 `gh`/假 `curl` 标记文件均不存在。

## 4. 验证记录

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test forge_lookup --test forge_remote -- --test-threads=1` | 通过：`forge_lookup` 5 passed；`forge_remote` 6 passed（0 failed，0 ignored） |
| `cargo test --offline -p cgear-workspace --lib forge -- --test-threads=1` | 通过：8 passed（既有 forge/activity/discussions 单测回归） |
| `nsh check` | 通过：`No type errors in src`（本批未修改 NSH 源码） |
| `nsh test src/runtime/smoke.test.ts --filter "phase 1 git"` | 通过：受影响的定向 PR/Git runtime 回归（1 passed；仅回归，不证明本批 Rust 入口已接入 UI/服务） |
| `node scripts/check-repo.mjs` | 通过：`5 structural checks, 0 violations` |
| `git diff --check` | 通过：无输出 |

## 5. 缺口与后续

- 未接入服务端 HTTP/MCP、共享契约或 UI；本批只交付供主线 A63 直接调用的 Rust 只读入口。A63 若需跨层传递或触发 PR 工作树准备，需由协调者统一处理契约与路由。
- 按本批要求不支持分支引用（上游 `getChangeRequest` 可在 provider 侧按分支查）；既有当前分支查询仍由 `get_branch_pull_request` 提供。也不支持跨仓 PR URL（上游 GitHub 可按 URL 读其他仓库；本批明确拒绝非本仓）。
- Forgejo 查询只读 PR 详情，不额外请求提交状态与评审，因此与快照路径相比 `checks` 为空且 `review_state`/`ci_status` 为 `None`；如 A63 需要这些字段，应另行定义允许的只读详情补抓范围。
- 未实现 PR 检出、`refs/pull/<n>/head`/fork fetch、工作树复用刷新或写入能力；这些仍属后续 PR head 准备批次，不在本入口内执行，也不会修改本地分支/工作树。
- 未连接真实 GitHub/Forgejo/GitHub Enterprise/自托管 Forgejo 账户；自托管多主机或独立 API 主机与 Web 主机的分离仍沿用 A67 记录的全局配置模型，当前挂载校验按匹配到当前 remote 的配置推导。URL 解析为手写 http/https authority+path 校验，不引入新依赖，也不做 IDN/punycode 重写；非 ASCII 主机或非常规 URL 语法按严格不匹配拒绝。
- 本批 `nsh check` 与定向回归只证明现有 NSH 未受影响，不证明本入口已在浏览器或线上服务可用。
