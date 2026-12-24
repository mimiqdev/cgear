# B03 项目脚本角色解析与合并提取 · 2026-12-24

本地基线 `8663e5662323787463faa2243cf0ad22f26bb579`。对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/shared/src/projectScripts.ts`、`packages/contracts/src/project.ts`、`apps/server/src/project/ProjectSetupScriptRunner.ts` 与 `docs/t3/audit/b03-lifecycle.md` 第一步。

## 改动

- 新增服务端内部模块 `crates/cgear-server/src/project_scripts.rs`，通过 `workspace_api.rs` 的 `#[path = "project_scripts.rs"] pub(crate) mod project_scripts;` 做 crate 内私有声明，未修改 `lib.rs` 或其他模块。
- `load_project_scripts(state, thread_id)` 提取原 `get_project_scripts` 的读取与合并流程：先按 `resolve_thread_workspace_root` 解析当前线程检出目录（存在线程工作区路径时优先，否则回退所属项目根），再读取线程所属项目的设置脚本，调用 `filesystem::discover_project_scripts` 发现声明，保留 `fs_error` 状态映射、空线程/缺失项目错误、`Thread not found` 与设置读取错误。
- `merge_project_scripts` 保持原有顺序与覆盖语义：`revision` 取设置 revision；设置脚本排在最前；设置脚本名称按 Unicode 小写（沿用现有 `to_lowercase`）覆盖同名仓库声明，未覆盖的仓库脚本保持原顺序与内容；既有发现 warnings 原样保留。
- `resolve_project_script_roles` 在合并后的最终脚本清单上按 T3 首条规则分别解析角色：setup 取第一条 `runOnWorktreeCreate: true`，settle 取第一条 `runOnSettle === true`。setup 明确区分 `SetupMode::Wait`（`async` 显式为 `false`）与 `SetupMode::Async`（省略或 `true`，与上游默认一致）；结算角色不解释仅用于 setup 的 `async`。
- 合并结果出现多条启用同一角色的脚本时，追加现有 `warnings` 列表提示：说明启用数量、仅第一条被选中、选中名称及 setup 是否等待退出。提示不包含命令内容、预览地址或凭据，不改变脚本清单、revision 或响应结构；侧重测试断言命令与预览信息不会出现在 warning 中。
- `workspace_api.rs::get_project_scripts` 仍只校验 `AuthScope::OrchestrationRead`，仅委托读取函数并返回原有 `ProjectScriptsSnapshot` JSON；未改 POST、共享契约、schema、依赖、设置存储或前端。

## 隔离验证

全部在独立工作树、临时 SQLite 与临时目录中执行，未运行任何生命周期命令、未启动 PTY、未访问线上服务、真实配置或数据库、未重启进程。

- `cargo test --offline -p cgear-server --lib project_scripts:: -- --test-threads=1`：3 项通过，覆盖设置优先/大小写覆盖与 revision/warnings 保留、首条 setup/settle 角色与 wait/async 区分、重复角色 warning 不泄露命令或预览凭据。
- `cargo test --offline -p cgear-server --test b03_roles -- --test-threads=1`：1 项通过，覆盖真实 HTTP GET 的读取权限、401/403/404/200 响应、线程工作树目录与项目根回退、设置覆盖顺序、revision、仓库发现 warning 与重复角色 warning 顺序及无命令泄露。
- `cargo test --offline -p cgear-server --test phase3_ergonomics_integration -- --test-threads=1`：1 项通过，现有脚本设置保存/重读/冲突流程未回归。
- `cargo check --offline -p cgear-server`：通过，无编译告警（无 dead code 或警告绕开）。
- `rustfmt --edition 2024 --check crates/cgear-server/src/project_scripts.rs crates/cgear-server/tests/b03_roles.rs`：通过。
- `node scripts/check-repo.mjs`：5 项结构检查通过；`git diff --check` 通过。

## 剩余缺口

- 本批只完成读取合并与角色元数据解析；尚未实现 setup/settle 执行器、等待/异步启动流程、运行环境注入、shell 完成哨兵与退出码解析、终端 `stopOnSettle`/关闭策略、工作树准备重试与结算队列。
- 重复角色 warning 只提示角色选择结果，不改变现有保存校验或自动清理其他脚本角色标记；POST 行为保持未改。
- 未运行全工作树测试或真实 UI/配对端到端测试；后续阶段按 `docs/t3/audit/b03-lifecycle.md` 的隔离验收用例继续验证。

## 2026-12-24 编辑器角色转移

对照同一上游提交的 `apps/web/src/projectScripts.ts` 中的 `releaseClaimedRoles` 与 `components/chat/useProjectScriptEditing.ts` 的新增和编辑流程。新增、编辑、导入时按本次保存勾选的角色逐一释放其他设置脚本的对应标志。保留其余字段，包括等待偏好和 stopOnSettle。原仓库文件不参与写入，合并列表仍可能出现仓库声明冲突，沿用首条解析和告警。

菜单标出声明的角色。编辑器显示受影响名称，导入涉及转移时先展示预填草稿，用户可以取消角色勾选。保存使用同一个 revision，冲突后重载会重新计算提示。NSH 类型检查和编辑器 16 项测试通过，含 390px 导入确认，未做本次改动的 Chromium 实测。终端路径变量和[显式结算清理](a43-settlement.md)已接入，自动运行仍待补。

2026-12-24 后续更新。已验证[工作树结算脚本](b03-settle.md)与未启动任务的重启恢复。仅项目设置可启用自动执行，导入带结算标记的仓库声明先打开编辑器确认。自动 setup 仍待补。

2026-12-24 补充。[工作树初始化与重试](b03-setup.md)已接入。隔离 Chromium 验证了失败终端、显式重试及随后结算。初始化与结算脚本在登记终端时共享交接写入保护。
