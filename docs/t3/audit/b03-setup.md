# B03 工作树初始化与重试

2026-12-24 核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。上游 `apps/server/src/orchestration-v2/ThreadLaunchService.ts` 401–419、1229–1300 和 `ProviderTurnStartService.ts` 1413–1464 区分新工作树与普通轮次。`apps/server/src/project/ProjectSetupScriptRunner.ts` 469–481、646–690 区分等待和后台执行。`apps/web/src/components/chat/WorktreeSetupCard.tsx` 94–121、370–407 以及 `components/projectScriptEditor.tsx` 594–613 提供失败处理和角色编辑参考。

## 执行条件

升级前检查项目设置中已有的 `runOnWorktreeCreate` 和 `runOnSettle`。服务账号将执行这些已保存的命令，命令调用的仓库代码也必须可信。写入设置需要 `access:write`。仅发现仓库声明不会自动执行。导入启用生命周期角色的声明会先打开编辑器。

只有实际准备工作树、提交 ThreadCreated 且通过权限检查才登记初始化。普通对话、旧检出、归档、结算、受限链接和交接锁定的线程不启动新初始化。代理创建时还要求宿主允许 FullAccess，发起线程具备 FullAccess 且处于默认交互模式。仅选取项目设置中首个初始化角色。

`cgear-core/src/orchestrator.rs` 在创建事务内记录 `worktree_setup` 的尝试 ID、设置版本和工作树路径。提交后任务与 EffectWorker 的 StartTurn 共用线程锁。服务端 `worktree_setup.rs` 在领取前复核设置、权限和托管路径。初始化与结算都在登记 PTY 期间持有工作区读锁，交接需要独占锁并检查运行中的终端。锁按线程在进程内生效，不能阻止外部进程改动目录。

## 失败与恢复

- 显式 `async: false` 时等待成功才继续启动提供方。失败终止本轮，重新初始化成功后需要用户重新发送。后台模式启动后即可继续，迟到失败仅提示。
- 成功清除记录并关闭终端。失败可从线程标题区查看终端。重启后仅恢复尚未领取的记录，已启动的任务标为中断，旧终端 ID 清除。
- 线程 `GET /api/threads/{id}/scripts` 带可选 setup。执行期间标题区每秒读取 `GET /api/threads/{id}/scripts/setup`。重试用 `POST /api/threads/{id}/scripts/retry-setup`，要求操作权限、空闲线程、失败状态、原 attempt 与当前 expectedRevision。版本冲突或重复请求返回 409。

## 验证

`cargo test --offline -p cgear-server --test peer_handoff_integration worktree_setup -- --test-threads=1` 三项覆盖等待失败、版本校验和重复重试、后台失败、重启恢复与限制链接。使用临时仓库、SQLite、回环 HTTP、真实 PTY 和模拟提供方。NSH 全量 729 项通过。隔离 Chromium 运行 `drive.mjs --script-lifecycle`，确认退出码 17、打开对应失败终端、重试仅执行一次、显式结算生成标记，原检出保持隔离。

本地使用独立 shell 命令和进程退出码，详见[结算链路](b03-settle.md)。仍缺多阶段进度、内联日志、手动脚本终端复用和自动结算。未验收真实提供方、原生宿主、强杀期间外部进程残留或跨进程互斥。

集成复核。Rust 工作区离线串行测试通过 500 项，跳过 Claude 与 Codex 两项真实 CLI 用例，未出现编译警告。随后新增的 `handoff_excludes_lifecycle_script_registration` 单测独立通过，验证交接和脚本登记相互排斥且不阻塞其他线程。Web 包由 NSH 0.11.0 在隔离目录构建，未部署到开发服务。
