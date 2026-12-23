# A67 源码托管驱动远端归属修正（批次 1）

2026-12-23 集成补记（原提交 `5a7f4b1`）。复核上游 GitHub 的 `isRepositoryPath` 和 Forgejo 的 `resolvedWebUrl` 后，补齐两段仓库路径校验。配置 `CGEAR_FORGEJO_URL=https://scm.example.test/forgejo` 时，HTTP 克隆地址须含完整挂载前缀，SSH 保持 `team/app.git`。路径不匹配时拒绝解析。复跑下列 forge_remote 6 项、forge 单测 3 项、forge_integration 1 项均通过。全局 API 地址覆盖仍共用，未验证多主机并用。下文保留原批次记录。

- 日期：2026-12-23
- 本地基线：`834aa6de592ac9debf21fe84d5c95ed99cc54778`
- 分支：`mmq/c0b9dd15`
- 上游参考：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`）
- 改动范围：仅 `crates/cgear-workspace/src/forge.rs`、专属集成测试 `crates/cgear-workspace/tests/forge_remote.rs` 与本记录。
- 未改动：共享契约（`crates/cgear-contracts` / `src/contracts.ts`）、SQLite schema、`cgear-server`、UI、路线图与其他任务文件；未接触线上服务、真实 DB 或重启脚本。

## 1. 上游与本地依据

- 审计与规划：
  - [`review-workspace.md`](review-workspace.md) A67 行：现有驱动只内置 GitHub/Forgejo；`parse_forge_remote` 把未知远端按 Forgejo/通用 API 处理，可能构造错误请求；验收要求各平台 URL 识别、未知主机明确不支持而非误判 Forgejo，并回归 GitHub/Forgejo 既有流程。
  - [`delivery-matrix.md`](delivery-matrix.md) 阶段 4 A67 行（P2，有基础）。
- 上游远端识别与归属：
  - `T/packages/source-control-github/src/shared/definition.ts:38-41`：`isGitHubHost` 接受 `github.com`、`*.ghe.com` 与任意带 `github` 主机标签的域名；`:160-167` `recognizeRemote` 只在该判定为真时声明 GitHub。
  - `T/packages/source-control-forgejo/src/shared/definition.ts:34-41`：`isForgejoHost` 只接受 `codeberg.org` 或带 `forgejo`/`gitea` 主机标签的域名；`:144-151` `recognizeRemote` 只在该判定为真时声明 Forgejo。
  - `T/packages/source-control-definitions/src/registry.ts:19-48`：内置定义注册表与远端识别顺序；GitLab、Bitbucket、Azure DevOps、Cursor Origin、GitCafe、TanStack Source 各自声明自己的 `recognizeRemote`（分别见各包 `src/shared/definition.ts` 的 `recognizeRemote`）。
  - `T/packages/source-control-core/src/shared/definition.ts:649-681`：`parseGitRemoteHost` 处理 HTTP/HTTPS/SSH/SCP-like 远端，区分带端口的 `host` 与无端口 `hostname`；未被任何定义认领的主机由 `unknownRemoteProvider` 返回 `kind: "unknown"` 而不是 Forgejo；`:1000-1008` `recognizeRemote` 遍历定义后回退 unknown。
  - `T/apps/server/src/sourceControl/SourceControlProviderRegistry.ts:135-165`：`selectProviderContext` 优先 `origin`，未知远端保留为 unknown，只有声明该远端的 CLI/服务才参与进一步细化。
  - 上游测试：`T/packages/source-control-forgejo/src/shared/definition.test.ts:98-111`（Codeberg/Forgejo/Gitea 主机与未知主机返回空）；`T/packages/source-control-github/src/shared/definition.test.ts:100-119`（github.com、`*.ghe.com`、带 `github` 标签主机）。
- 本地基线核查：
  - `C/crates/cgear-workspace/src/forge.rs:parse_forge_remote` 原实现：除 `github.com`、`*.github.com` 和 `CGEAR_GITHUB_HOST` 外的所有主机都回退 `ForgeKind::Forgejo`，导致 GitLab/Bitbucket/Azure DevOps/普通自建 Git 主机被误判并可能向错误主机构造 API 请求。
  - `C/crates/cgear-contracts/src/workspace.rs:ForgeKind` 只有 `Github`/`Forgejo` 两个变体；本批不改契约，因此其他平台主机按“明确不支持”处理。

## 2. 本批改动

### 2.1 远端 URL 解析与主机归属

- 重写远端解析：支持 `http://`、`https://`、`ssh://`、`git://` 与 SCP-like（`git@host:owner/repo.git`/`host:owner/repo.git`）；剥离 userinfo，HTTP/HTTPS 保留端口作为 `host`，SSH/git 远端丢弃传输端口并保留 `hostname`；拒绝本地路径、`file://`、缺少 `owner/repo` 或非法 authority。
- 主机归属与上游保持一致：
  - GitHub：`github.com`、`*.ghe.com`、任一主机标签为 `github` 的域名。
  - Forgejo：`codeberg.org`、任一主机标签为 `forgejo` 或 `gitea` 的域名。
  - 其余主机（包括 GitLab、Bitbucket、Azure DevOps、Cursor Origin、GitCafe、TanStack Source 与未知/普通自建 Git 主机）默认返回 `None`，不再误判为 Forgejo。
- 保留并明确化自托管场景：
  - 支持原有 `CGEAR_GITHUB_HOST` 与 `CGEAR_FORGEJO_URL` / `FORGEJO_URL` / `CGEAR_FORGEJO_API_BASE` 环境配置，配置值可为 `host[:port]` 或完整 URL。
  - 配置主机时 HTTP/HTTPS 远端要求 `host`（含端口）匹配，SSH/git 远端按 `hostname` 匹配；避免把不同端口的服务器误认作同一实例；保留原有任意主机自托管场景（原内联测试中的 `git.example.com` 与 `127.0.0.1:3000` 在显式配置后仍识别为 Forgejo）。
  - 修复 `CGEAR_FORGEJO_URL` 为空时无法回退 `FORGEJO_URL` 的问题；`CGEAR_FORGEJO_API_BASE` 与 `CGEAR_FORGEJO_URL` 的空值/尾部斜杠处理保持兼容。

### 2.2 不支持主机与操作错误

- `detect_forge_remote` 保留优先 `origin`、再遍历其他 remote 寻找受支持主机的行为；无受支持 remote 时返回 `None`。
- `get_branch_pull_request` 对未受支持主机返回 `forge: None`、`repo: None`、`pull_request: None`，并在 `error` 中给出明确文本：`Unsupported git remote host \`<host>\`. Only GitHub and Forgejo remotes are supported.`；无远端/非 Git 仓库仍保持 `error: None` 的空快照。
- `create_pull_request`、`fetch_ci_logs`、`rerun_ci` 对不支持主机返回同一明确错误，且在调用 `gh`/`curl` 之前失败。

### 2.3 测试

- 更新 `crates/cgear-workspace/src/forge.rs` 内联测试：环境变量测试加互斥锁与保存/恢复守卫；原自托管解析断言改为在显式 `CGEAR_FORGEJO_URL` 配置下继续验证，并断言未配置时未知主机返回 `None`；保留 GitHub fake `gh` 往返测试。
- 新增 `crates/cgear-workspace/tests/forge_remote.rs`（5 项测试，全部使用合成 URL、临时 Git 仓库、临时目录、假 `gh`/假 `curl` 脚本与假环境变量，无外网与真实凭据）：
  1. `remote_host_ownership_matches_upstream_definitions`：覆盖 GitHub、`*.ghe.com`、`github` 标签、Codeberg/Forgejo/Gitea 标签；验证 GitLab、Bitbucket、Azure DevOps、Cursor Origin、GitCafe、TanStack Source、未知主机、`file://`、本地路径和非法 URL 均不被识别；验证显式 GitHub/Forgejo 主机配置、端口匹配、SSH hostname 匹配以及空环境变量回退。
  2. `detect_forge_remote_uses_temp_repos_and_supported_remotes`：临时仓库 `origin` 识别、未知 `origin` 加受支持备用 remote 回退、显式自托管配置、无 remote/不存在目录返回 `None`。
  3. `unsupported_remote_operations_fail_explicitly_without_tool_calls`：七类不支持主机下 `get_branch_pull_request`/`create_pull_request`/`fetch_ci_logs`/`rerun_ci` 均明确报错且假 `gh`/假 `curl` 标记文件未创建；无 remote 仓库保留空快照并拒绝创建/CI 操作。
  4. `forgejo_fake_curl_roundtrip_with_explicit_self_hosted_config`：假 `curl` 拦截全部请求，验证显式 `CGEAR_FORGEJO_URL` 下的 PR 查询（状态/评审/检查）、创建（草稿 `WIP:` 标题、payload、base/head）、CI 日志（指定 run、tasks 回退、1024 字节截断）与重跑（显式 run 必填）全流程及请求 URL。
  5. `github_self_hosted_explicit_config_fake_cli`：显式 `CGEAR_GITHUB_HOST` 下假 `gh` 验证 GitHub 自托管 PR 查询与创建回归。

## 3. 验证命令与结果

以下命令均在隔离临时目录/临时仓库中执行，使用假 CLI 与合成 URL，未访问外网、真实凭据、线上服务或数据库：

- `cargo test --offline -p cgear-workspace --test forge_remote -- --test-threads=1`
  - 结果：通过（`5 passed; 0 failed; 0 ignored`，0 warnings）。
- `cargo test --offline -p cgear-workspace --lib forge -- --test-threads=1`
  - 结果：通过（`3 passed; 0 failed; 0 ignored`，0 warnings）。
- `cargo test --offline -p cgear-server --test forge_integration -- --test-threads=1`
  - 结果：通过（`1 passed; 0 failed; 0 ignored`，GitHub 假 `gh` 的 HTTP/MCP/watch 回归）。
- `node scripts/check-repo.mjs`
  - 结果：通过（`5 structural checks, 0 violations`）。
- `nsh check`
  - 结果：通过（`No type errors in src`）。本批未修改 NSH/TypeScript 文件，未运行 NSH 专项测试。

## 4. 未覆盖项与剩余依赖

1. **六家上游驱动的实现依赖共享契约扩展（需协调者处理）**：当前共享契约 `ForgeKind` 仅有 `github`/`forgejo`，且 UI `Contract` 同步镜像。GitLab、Bitbucket、Azure DevOps、Cursor Origin、GitCafe、TanStack Source 的真实驱动、能力差异（评审/CI/合并/检出命令）、provider definitions/registry、登录与授权状态、仓库查找/克隆/发布/星标均未在本批实现；本批只验证这些平台的远端不会被误判为 Forgejo，并在所有 PR/CI 操作中返回明确不支持。扩展需协调者统一修改 `crates/cgear-contracts`、`src/contracts.ts`、服务端路由与 UI。
2. **自托管 Forgejo 子路径挂载**：上游 Forgejo 支持挂载在 `/forgejo` 等子路径下的仓库路径；本批保留原有 `owner/repo` 解析与显式 API base（`CGEAR_FORGEJO_URL` 可带子路径供 API base 使用），但未在 `owner/repo` 提取时剥离挂载前缀。需共享 `ForgeRemote`/API base 契约明确挂载前缀或引入 provider resolver 后补齐。
3. **按主机区分的凭据、账号与发现流程**：本批保留现有全局 `CGEAR_FORGEJO_*` / `FORGEJO_*` / `GITEA_*` 凭据环境变量，实现上游 `refineUnknownRemote`（按 `gh`/`fj`/`glab` 登录主机动态认领未知主机）、按主机隔离 token、账号规则与 provider 专有错误分类仍需后续工作。
4. **远程验证边界**：未连接真实 GitHub/Forgejo 服务或真实 CLI；仅以假 `gh`/假 `curl` 与合成响应验证协议和分支流程。未运行全量 workspace/server/NSH 测试套件、未改路线图与交付矩阵状态，待协调者集成后按统一流程更新。
