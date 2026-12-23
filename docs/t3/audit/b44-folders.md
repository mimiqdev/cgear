# B44 项目目录发现 · 2026-12-24

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/workspaceFolders.ts`、`apps/server/src/workspace/WorkspaceFolders.ts`、`TaskFolders.ts`、`apps/web/src/components/settings/ProjectRepositoriesSettings.tsx`。

在 Settings → Projects 选中一个检出，使用 Repositories 中的 Scan 或 Refresh。关闭或切换项目、环境时取消读取。服务端 `GET /api/projects/{project_id}/folders/scan` 使用 orchestration:read 和已登记根路径。扫描不会写入项目、增加代理可访问目录、创建工作树或执行布局脚本。

- 先尝试按文件名排序的首个可解析 .code-workspace，再列直接子仓库及普通目录下一层的仓库。识别注释和尾逗号，标出来源、名称、目录和 Git 类型。真实路径去重，过滤缺失项后最多 128 项。
- 跳过 node_modules、Mix 的 deps、声明的子模块、链接工作树。当前仅识别常见 .gitmodules 路径写法，未完整处理 Git 配置转义。元数据限普通文件和 1 MiB，名称按 128 个 Unicode 标量截断。只展示项目内部路径，不跟随自动发现的目录符号链接。
- 本批不包含手动跟踪外部目录、仓库绑定、任务目录创建、布局命令审批与清理。上游默认上限为 8 个有提交的仓库，超过时默认不选，下一步需要在创建线程前校验用户选择。

## 验证

- `cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1` 147 项通过。包含未认证请求、无提交前的目录识别、JSONC、层级、排除项、去重与结果预算。
- `nsh check`、`nsh test` 566 项通过。项目面板覆盖主动扫描、失败重试、相同项目 ID 切环境不混用。
- 隔离 Web 打包与 Chromium `drive.mjs --approval` 116 项通过。project-scan 在空白项目完成初次扫描后创建无提交的 Git 仓库并刷新，核对名称和类型。浏览器验证后优化了服务端达到上限时的提前返回，Rust 套件覆盖最终版本。

## 2026-12-24 多仓创建契约与拦截

继续对照同一上游的 `TaskFolders.ts:plan`、`packages/client-runtime/src/state/threadRepositories.ts` 和 `WorktreeRepositoriesControl.tsx`。扫描增加 hasCommits。threadCreate.worktreeRepositories 保存显式选择的项目内相对路径，最多 128 项。仅隔离模式能提交非空列表，工作区后端未支持多仓时拒绝请求，不得丢掉选择继续启动。成功的绑定通过 workspace.repositories 存入已有 workspace_json。WithWorkspace 尚只能传输单仓，遇到多仓绑定直接拒绝。

`cargo check --offline --workspace --tests` 和 `cargo test --offline -p cgear-core -- --test-threads=1` 通过 182 项，补充拒绝与重放用例后 p2b_state_machines 单跑 6 项通过。首次 HTTP 创建用例在 Git 具体实现接线前按预期返回不支持，不能据此认定创建已验收。

后续[主线集成](b44-worktree.md)接入 Git 后端后，同一 HTTP 用例已通过，并补测两种根目录的检查点恢复。
