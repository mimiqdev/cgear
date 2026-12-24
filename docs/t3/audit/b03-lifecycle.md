# B03 项目脚本生命周期 · 2026-12-24

本地基线 `7e128f822bf8d6dfdd1bbe558f177256354cc906`。对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的以下源码：

- `packages/contracts/src/{project,t3ProjectFile,worktreeSetup}.ts`
- `packages/shared/src/projectScripts.ts`
- `apps/server/src/project/{ProjectSetupScriptRunner,WorktreeSetupTracker}.ts`
- `apps/server/src/orchestration-v2/{ThreadLaunchService,ProviderTurnStartService,ThreadSettlementService,PendingSettleScripts,ThreadManagementService,Orchestrator}.ts`
- `apps/server/src/terminal/Manager.ts`
- `apps/server/src/workspace/restoreMissingWorktree.ts`
- `apps/server/src/mcp/WorktreeMcpService.ts`、`apps/server/src/workspace/TaskFolders.ts`
- `apps/web/src/components/chat/{useChatTerminalActions,useWorktreeSetup}.ts`、`apps/web/src/projectScripts.ts`
- `packages/client-runtime/src/worktreeSetup.ts`、`docs/user/{t3-json,thread-sidebar}.md`

本记录只做源码核对、本地差距与最小方案，不含业务代码变更。

## 上游语义

### 手动运行与自动运行是两条路径

- 脚本声明有四个生命周期字段：`runOnWorktreeCreate`、`runOnSettle`、`stopOnSettle`、`async`（`packages/contracts/src/project.ts:34-49`）。`async` 只对 setup 有意义，默认 `true`；`async: false` 表示等待脚本退出后再启动 agent。`stopOnSettle` 是终端会话属性，不是脚本触发条件。
- 自动角色各取第一个匹配项：`setupProjectScript` 取第一条 `runOnWorktreeCreate`，`settleProjectScript` 取第一条 `runOnSettle === true`（`packages/shared/src/projectScripts.ts:53-62`）。同一条脚本可以同时持有两个角色；设置编辑器保存时通过 `releaseClaimedRoles` 让新占用角色的脚本清掉其他脚本的同名角色（`apps/web/src/projectScripts.ts:44-57`），但仓库声明本身仍可能有多条，运行端按顺序取第一条。手动菜单显示完整清单，并用 `(setup)`、`(on settle)` 标注角色（`packages/shared/src/projectScriptsCopy.ts:8-15`）。
- 手动运行由 UI 发起（`apps/web/src/components/chat/useChatTerminalActions.ts:211-321`）：先检查终端写权限；`stopOnSettle` 为真时强制使用新终端，否则只复用空闲抽屉终端（排除右栏终端、运行中/关闭中终端和 setup/settle 脚本终端）；写入经过历史抑制的终端输入；发送前按最新脚本清单复核来源、命令、名称、预览和自动打开字段；发送成功后按需打开一次预览。手动路径不设置完成哨兵，也不自动重试。
- 自动运行由服务端 `ProjectSetupScriptRunner.runForThread` 完成（`apps/server/src/project/ProjectSetupScriptRunner.ts:460-745`）：按 `trigger` 选角色后，自行创建专用或观察用终端，设置 `T3CODE_PROJECT_ROOT`、`T3CODE_WORKTREE_PATH`、`COLORTERM=""`、`T3CODE_TERMINAL_SHELL=""`，并用 `NO_COLOR=1 FORCE_COLOR=0` 启动脚本终端（`ProjectSetupScriptRunner.ts:557-600`、`packages/shared/src/projectScripts.ts:65-77`）。自动运行不打开预览，不记录“最近手动脚本”。

### 首次工作树准备与普通对话分开

- 新工作树的准备是一次独立的 launch 阶段，快照阶段顺序为 `check-project`、`fetch`、`checkout`、`submodules`、`setup-script`、`agent`（`packages/contracts/src/worktreeSetup.ts:16-24、93-99`）。只有实际存在 `worktreePath` 时才运行 setup；主检出/共享检出不运行（`ThreadLaunchService.ts:1228-1235`）。
- setup 在工作树创建并记录 `worktreePath` 之后、agent 阶段释放之前运行（`ThreadLaunchService.ts:1049-1094、1217-1333`）。`async: true` 时脚本输出继续在后台观察，脚本结束时再写完成状态，不阻塞 agent 启动；`async: false` 时等待脚本退出，非零退出使准备失败且 agent 不启动。`agent` 阶段标记 `done` 后，客户端不再阻止发送（`useWorktreeSetup.ts:110-131`、`client-runtime/src/worktreeSetup.ts:55-57`），因此后续对话可以早于后台脚本结束；后台失败仍会保留“Worktree ready, setup script failed”卡片状态（`failed-background-worktree-setup-after-follow-up.e2e.ts`）。
- 普通对话轮次不重新进入 setup。缺失工作树被重建时，`ThreadWorktreeRestore` 在 state 目录按规范化路径保存 pending marker，`runSetupOnce` 保证同一检出同一时间只跑一次；重建后的下一次 turn start 重新运行 setup，失败或中断时 marker 保留，下一轮再试（`restoreMissingWorktree.ts:449-585`、`ProviderTurnStartService.ts:1411-1470`）。同步 setup 失败会阻止该轮启动；异步 setup 启动后 marker 即清除，之后的异步退出失败只记状态，不阻塞也不自动重试。
- 准备失败或停止后，客户端对失败/中断的 `workspacePreparation` 提供重试入口；重试复用原 run，取消旧失败/中断项，把阶段重置为 `preparing` 后重新调度（`Orchestrator.ts:15156-15280`、`client-runtime/src/state/turnItemPresentation.ts:32-69`）。取消准备在 agent 释放前生效，并清理尚未记录的新工作树和分支；`markUncancellable` 在释放前阻止迟到取消（`WorktreeSetupTracker.ts:310-329`、`ThreadLaunchService.ts:1313-1355`）。

### 线程结算与单轮结束分开

- 单轮结束是 provider/run 生命周期：`TurnSettled` 把 run 置为 `completed`，取消遗留 runtime request、写检查点并启动下一个队列或 goal 续跑（本地对应 `crates/cgear-core/src/orchestrator.rs:3087-3290`；上游对应 `run.updated`/`run.settled` 处理）。单轮结束本身不设置结算状态、不关闭终端、不运行 `runOnSettle` 脚本。
- 线程结算有独立状态和命令：`thread.settle`、`thread.auto-settle`、`thread.unsettle` 维护 `settledOverride`、`settledAt`、`unsettledAt`（`Orchestrator.ts:6089-6129`、`packages/contracts/src/orchestrationV2.ts:3686-3721`）。显式/自动结算在提交前检查活跃 run、队列消息、待处理审批/提问、后台工作与队列启动宽限期（`Orchestrator.ts:5609-5721、18725-18850`）；结算会取消 `user_input` 请求和自动队列项，并触发 provider session detach（`Orchestrator.ts:6998-7068`）。新用户消息会清除结算状态并发出 `thread.unsettled`（`Orchestrator.ts:8866-8889`）。
- 自动结算由定时/PR 合并/事件驱动扫描候选，按项目设置计算 inactivity 或 PR 终态，并对是否有活跃终端子进程做额外检查（`ThreadSettlementService.ts:405-489、274-317`）。线程自己的 agent 可以请求“本轮结束后再结算”：`settleAfterRun` 等当前 run 完成，且没有新的引导、后续用户消息、PR watch 或显式 unsettle 时，才以 `expectedLatestRunId` 守卫提交结算（`ThreadManagementService.ts:1625-1787`）；失败轮次或有排队消息时保持活跃。
- `thread.settled` 事件触发统一清理（`ThreadSettlementService.ts:1051-1077、1091-1148`）：
  1. `closeOnSettle` 关闭所有标记 `stopOnSettle` 的终端，再关闭空闲终端；仍在前台运行且未标记 `stopOnSettle` 的终端保留。
  2. 仅对存在 `worktreePath` 的线程执行结算脚本；主检出跳过。
  3. 同一工作树还有其他未结算线程时，脚本保持等待，直到最后一个线程离开；共用父工作树的子线程不重复清理（`ThreadSettlementService.ts:256-272、920-935`）。
  4. 结算脚本以 `settledAt` 去重，同一结算重复事件只运行一次；队列持久化在 `pending_settle_scripts`，重启只恢复尚未写出命令的条目；移动工作区、删除或取消结算会出队/跳过（`PendingSettleScripts.ts:14-43、83-113`、`ProjectionStore.test.ts:3613-3682`）。
  5. 服务端全局同一时间只运行一条结算脚本（信号量 1）；同一工作树下被覆盖的多个结算线程共享一次命令写入，只有等待中的兄弟项在写入失败时重试（`ThreadSettlementService.ts:853-1049`）。等待完成最多 5 分钟，超时只允许下一条结算开始，不杀死仍在运行的脚本（`SETTLE_SCRIPT_SLOT_TIMEOUT`，`ThreadSettlementService.ts:62、1019-1033`）。
  6. 结算脚本退出码为 0 时强制关闭自己的终端；非零或未知退出码保留终端供查看（`ProjectSetupScriptRunner.ts:708-730`）。非零退出不会自动重跑；写入失败/准备异常记录日志并出队，避免重启后反复失败。

### setup 触发、授权、并发、重试、退出与 stopOnSettle 边界

**触发与授权**

- 新工作树的 5 个入口都调用 `runForThread`：`ThreadLaunchService`（普通工作树/复用工作树）、`GitManager.preparePullRequestThread`（PR 工作树）、`WorktreeMcpService`（agent 发起的 worktree handoff）、`ProviderTurnStartService`（恢复/重建工作树的 pending setup）、`ThreadSettlementService`（结算脚本）。普通对话和共享检出不触发 setup。
- setup 前先看 `projectCommands` 策略（`ThreadLaunchService.ts:401-419、1229-1254`）：普通用户发起的 worktree 允许；`linkOrigin` 被 fence（配对访问低于 full-access 且未接管）时返回 `request-not-permitted`，直接不运行；agent 发起的 worktree 必须让发起线程（或正在准备的线程）满足 `runtimeMode === "full-access"`、没有被管理员 `maxRuntimeMode` 降级、`interactionMode === "default"`，且线程不可读时按拒绝处理（`TaskFolders.ts:318-348`）。`WorktreeMcpService` 还把 `runSetupScript: false` 视为显式跳过，默认才继续（`WorktreeMcpService.ts:453-484`、`contracts/src/worktreeMcp.ts:19-23`）。
- 运行器本身再检查一次 `linkOriginIsFenced`；读不到线程来源时也按可能被 fence 处理并跳过（`ProjectSetupScriptRunner.ts:469-481`）。写命令前通过 `writeAuthorized` 再查询一次授权条件；准备期间权限变化会放弃写入并标记 `skipped`（`ProjectSetupScriptRunner.ts:648-690`、测试 `ProjectSetupScriptRunner.test.ts:444-461`）。
- 结算脚本没有逐次 agent runtime 策略检查，但运行器仍检查链接 fence；调度器在持有全局槽后重新读取线程，要求仍为 `settledOverride === "settled"`、未删除、工作树未移动、队列条目仍持久化且未被同工作树其他线程覆盖（`ThreadSettlementService.ts:887-935`）；写入前再校验同一结算 action 与 pending 队列（`:936-953`）。
- 所有脚本都是项目配置的可信命令，运行器不做沙箱，也没有逐次人工确认；环境只增加项目根/工作树路径并关闭颜色探测。安全边界依赖项目设置写权限、仓库配置和上述 fence/agent 策略。

**并发与幂等**

- setup 终端 ID 固定为 `setup-${script.id}`，每次打开前先关闭同一线程同 ID 的旧终端，避免旧 shell 持有已删除工作树；完成回调带 `expectedPid`，旧脚本完成不会关闭后来替换的新终端（`ProjectSetupScriptRunner.ts:539-556、692-730`、测试 `:528-543`）。完成哨兵使用随机 token，脚本输出本身不能伪造完成（`:142-154`）。
- 恢复工作树用磁盘 marker + 进程内 `setupRunning` 集合做每检出一次执行；marker 直到 setup 成功/异步启动后才清除（`restoreMissingWorktree.ts:485-583`）。
- 结算脚本服务端全局串行；同一工作树的共享父/子线程由 `worktreeUsedByOtherThread` 和父路径判断去重；移动/删除/取消结算后重新读取并跳过；同一线程重复结算保留原 `settledAt`，不重复入队或执行。
- `stopOnSettle` 终端本身也在关闭集合内；手动运行带 `stopOnSettle` 的脚本强制新建终端，避免复用旧终端导致结算时误杀无关命令（`useChatTerminalActions.ts:230-270`）。

**重试边界**

- setup 不自动循环重试。同步失败会使当前轮/准备失败，工作树保留并可通过准备重试入口重来；恢复工作树的 marker 在同步失败/中断后保留，下一轮再试。异步失败只记录阶段失败，不重跑。取消只对尚未释放 agent 的准备有效；已释放或已开始的 agent 使用 `markUncancellable` 防止回滚。
- 结算脚本不自动循环重试。写入权限在启动到写出之间消失时，只释放并重试等待中的兄弟结算；单条结算出错会出队并记录日志；重启只恢复持久化且尚未写出命令的队列项；5 分钟槽超时不会终止仍在运行的脚本。

**退出检测与终端收尾**

- 需要观察完成时，运行器把命令包在 shell 对应的哨兵包装里（POSIX 子 shell、fish `begin/end`、nushell 临时脚本、PowerShell scriptblock；cmd 明确不支持并关闭终端），用随机 token 行报告真实退出码，避免脚本里的 `exit`/语法错误把外层 shell 一起结束（`ProjectSetupScriptRunner.ts:143-279`）。POSIX 还把整条命令编码成一行或按 1023 字节分块，兼容 canonical TTY 和行编辑器。
- 打开终端前先订阅事件，等待 shell 启动完成/行编辑器 bracketed-paste 信号或安静超时后才写入；shell 启动期间退出、写入失败或权限拒绝时 `commandWritten` 为 false，不写命令；脚本退出/关闭前未收到哨兵则完成退出码为 `null`（`ProjectSetupScriptRunner.ts:290-458、646-690`）。
- 完成流程被取消时会中断写入任务并用 `expectedPid` 关闭对应终端；准备取消还会删除 setup 终端历史。setup 成功只调用 `closeIdle`，有前台子进程时保留；结算脚本成功调用强制关闭，失败保留。
- `closeOnSettle` 只关闭线程自己的终端会话，进程终止按进程组先 SIGHUP+SIGTERM，宽限期后 SIGKILL（`Manager.ts:2884-2958、5125-5140`）。`hasActiveSubprocess` 查询进程树判断是否有运行中子进程，并忽略 `stopOnSettle` 会话，使 opt-in 的开发服务不阻塞自动结算；未 opt-in 的运行中命令会阻塞自动结算（`Manager.ts:5142-5163`）。`stopOnSettle` 只影响受管终端进程组；脱离进程组/`nohup`/`disown` 或外部启动的进程不在此保证内，也不能替代沙箱。

## 本地真实代码与差距

| 范围 | 本地现状 | 缺口 |
| --- | --- | --- |
| 脚本声明与发现 | `ProjectScriptOptions` 已有 `run_on_worktree_create`、`run_on_settle`、`stop_on_settle`、`asynchronous`（`crates/cgear-contracts/src/workspace.rs:807-824`）；`discover_project_scripts` 只解析声明，不执行（`crates/cgear-workspace/src/filesystem.rs:2372-2447`）；GET/保存脚本和编辑界面已存在（`crates/cgear-server/src/workspace_api.rs:1452-1518`、`src/ui/ChatHeader.tsx:804-860`） | 没有角色选择器（取第一条 `runOnWorktreeCreate` / `runOnSettle`）和生命周期执行器；手动路径忽略 `stopOnSettle`；`get_project_scripts` 从线程工作区根发现清单，而上游生命周期按项目根/项目脚本运行，需明确共享解析来源 |
| 工作树准备 | `prepare_workspace_if_needed` 在 `dispatch_internal` 提交前、持有全局 `command_lock` 时同步创建 worktree/task folder，覆盖 ThreadCreate、ThreadFork、DelegatedTaskCreate（`crates/cgear-core/src/orchestrator.rs:541-641、644-855`）；提交后同事务追加初始 run 和 `StartTurn`（`:4794-4869、5173-5177`）；RunSendMessage 不准备工作区 | 没有 setup 阶段/自动运行、没有准备中状态或准备失败重试、没有缺失工作树重建和 pending setup marker、没有 setup 快照/订阅/卡片；工作区创建同步持锁，不能直接在其中运行脚本 |
| 终端 | `PtyManager` 每个 TerminalId 一个 shell 进程，`create_session_if` 自行生成 ID，请求只有 cols/rows/shell（`crates/cgear-workspace/src/pty.rs:383-415`、`crates/cgear-contracts/src/workspace.rs:876-883`）；继承服务进程环境，不注入 `T3CODE_*`，没有 `stopOnSettle` 字段、没有启动完成检测/输出订阅辅助或命令完成哨兵；`close_session` 按进程组 SIGHUP/SIGTERM 后 SIGKILL（`pty.rs:643-691`），`detach_threads` 关闭线程全部终端并在归档/删除/项目删除时经 orchestrator 回调触发（`crates/cgear-core/src/orchestrator.rs:564-640`、`crates/cgear-server/src/http_ws.rs:108-110`） | 需要可指定终端 ID/代次、注入环境、记录 `stopOnSettle`、订阅输出并等待 shell 就绪/退出、按预期进程关闭、区分关闭全部与关闭 `stopOnSettle`/空闲，以及进程子活动检测；现有归档路径会杀全部终端，不能直接当作结算清理 |
| 线程结算 | `ThreadShell`/`threads` 表只有 `archived_at`、`pinned_at`、`goal`、`queue_held`，没有结算字段（`crates/cgear-contracts/src/orchestration.rs:252-288`、`crates/cgear-core/src/persistence/schema.sql:23-53`、`src/contracts.ts:926-954`）；命令/事件无 `thread.settle`/`thread.unsettle`；`ThreadArchive` 取消排队项、停止 provider 会话并关闭全部终端（`orchestrator.rs:5805-5910`）；`TurnSettled` 只完成 run/检查点/队列（`:3087-3290`）；侧栏只有归档与本机 snooze，没有 Settled 区或结算按钮（`src/ui/Sidebar.tsx:176-177、3744-3832`、`src/ui/ChatHeader.tsx:1249-1320`） | 需要独立结算状态/命令/事件、消息自动取消结算、结算前阻塞校验、结算清理服务与持久结算队列；`SettledOnly` 是委派唤醒策略，与本需求无关 |
| 授权 | 本地 `LinkOrigin` 只有 `fenced` 标记（`crates/cgear-contracts/src/peer.rs:83-90`），并在线程修改/交接/回滚处检查（`orchestrator.rs:483-509、8963-8975`）；MCP/调度创建线程可标记 `createdBy: Agent`（`crates/cgear-server/src/mcp.rs:1193-1220`、`scheduler.rs:273-290`） | 缺少面向项目代码的 `projectCommands` 策略（link fence、agent 发起者 full-access/管理员上限/interaction default、不可读默认拒绝），以及在写入命令前重查的机制 |

## 依赖与最小方案

### 依赖顺序

1. **脚本角色与执行原语**：提取项目脚本解析函数（项目根声明 + 项目设置的同一合并结果；保留现有 GET 响应结构），实现角色选择、运行环境、POSIX/常见 shell 的完成哨兵与退出码解析；不启动预览。
2. **终端生命周期能力**：扩展 `PtyManager` 与内部 API：可指定终端 ID/代次（setup 固定、settle 唯一）、注入 `T3CODE_PROJECT_ROOT`/`T3CODE_WORKTREE_PATH`/颜色环境、保存 `stopOnSettle`、订阅会话输出/退出（含先订阅后写入）、按预期进程/代次关闭、`closeOnSettle`（先关闭 opt-in，再关闭空闲）、`hasActiveSubprocess`（至少 Linux `/proc` 或等价查询），并让重启/新开终端保留 `stopOnSettle` 标记。手动创建终端需要传递该标记；现有创建终端接口和 `TerminalCreateRequest` 需扩展，但不要改变归档的“关闭全部终端”语义。
3. **setup 接入首轮准备**：在 worktree 已提交并释放数据库/全局命令锁后启动 setup 任务；`StartTurn` 在同一线程 turnStart 顺序中等待同步 setup 完成，异步 setup 只启动并让观察任务独立记录结果。为首次创建、fork、委派新建工作树和恢复工作树统一入口；共享检出/主检出不运行。授权按上游 link fence + 发起线程 full-access/管理员上限/interaction default 策略；运行器在打开终端和写入前分别复核。增加内存 setup 快照与 WS 订阅/卡片，以及每检出磁盘 pending marker 供失败/重启后下一轮重试；准备取消在 agent 释放前清理终端与新工作树。
4. **显式线程结算**：在 schema、`ThreadShell`/TS 契约、投影和事件中加入 `settledOverride`/`settledAt`/`unsettledAt`、`ThreadSettle`/`ThreadUnsettle`（可先只实现显式结算，字段保留自动结算扩展位）。`thread.settle` 检查活跃/排队 run、pending request、活跃委派等阻塞，拒绝或取消安全项后写入状态；新消息清除结算；`ThreadSettle` 提交时同事务为工作树线程插入 `pending_settle_scripts` 行（按 `thread_id + settled_at` 去重）。服务端结算服务监听结算事件/启动恢复队列：先 `closeOnSettle`，再以全局单槽运行结算脚本；检查工作树存在、非主检出、最后离开的工作树线程、父/子共享、未移动/删除/取消结算；命令写出后出队，写入失败只重试等待兄弟，退出 0 关闭终态，否则保留并记录。结算终端运行器自身也检查 link fence。
5. **UI/运行时最小闭环**：线程菜单加入 Settle/Reopen 与已结算筛选；列表/详情投影更新结算状态；发送消息时自动取消结算；setup 卡片显示阶段、输出尾和失败（`agent` 已完成但后台 setup 仍运行时不阻塞输入），准备失败提供重试；手动脚本运行带上 `stopOnSettle` 标记。自动结算定时器/PR 合并/服务端 snooze/agent MCP `settleAfterRun` 可复用同一结算命令，列为后续批次，不阻塞显式生命周期闭环。

### 明确不做（本轮最小方案外）

- 定时/PR/委派静默自动结算策略、服务端 snooze 同步、keep-PR 设置；agent 自行调用 `thread.settle` 的 `settlesAfterRun` 路径。
- 完整恢复缺失工作树/多仓 worktree 重建的 UI 与自动回收；若本轮不先补 worktree restore，只实现已有工作树上的 pending setup marker、失败重试和重启后下一轮重试，恢复重建另列依赖。
- 自动脚本打开预览（上游生命周期运行也不自动打开预览）；非 POSIX shell 的完整包装（可先明确返回不支持，按 shell 类型逐步对齐）；Windows 进程终止分支；跨服务重启保留终端历史。

## 隔离验收用例

以下用例均在临时 Git 仓库、临时/内存 SQLite、假 provider/假 shell 或隔离 headless NSH 中运行，不触碰线上服务、真实配置或数据库，不启动项目脚本。

1. **角色与手动/自动分离**：配置两条分别带 `runOnWorktreeCreate`、`runOnSettle` 的脚本，验证自动各只取第一条；同一脚本同时带两标记时两种触发都可运行；手动菜单仍能运行任意角色脚本且不触发自动路径；自动路径不打开预览、不记录手动最近项。
2. **首次准备与普通对话**：新建 worktree 线程执行 setup 一次且 cwd/env 指向该工作树；共享检出线程不执行 setup；同一线程第二次发送不再次 setup；fork/委派新建 worktree 各执行一次；恢复工作树带 pending marker 时下一轮执行且同一检出并发恢复只执行一次。
3. **同步等待、异步与失败**：`async:false` 时假 provider 在 setup 标记文件出现前不得打开/启动；脚本 `exit 7` 使该轮失败且不打开 provider，并保留工作树/marker 供重试；脚本阻塞时 `async:true` 可立即启动 provider，解除阻塞后成功记录状态，异步非零退出只显示失败不改变已成功轮次；setup 成功关闭空闲 setup 终端但保留仍有子进程的运行终端，失败保留终端输出。
4. **授权边界**：`linkOrigin.fenced` 线程的 setup 与结算均跳过且不创建终端；agent 发起、runtime mode 低于 full-access 或 interaction mode 为 plan、或权限高于管理员上限的线程不执行 setup；full-access 且 default 的 agent 发起线程执行；权限在打开终端后、写命令前变化时 `commandWritten=false` 且无输入写入；读取不到线程来源时默认跳过。
5. **setup 退出/并发/取消**：`exit 7`、多行命令、语法错误、带引号/换行输出均报告真实退出码；输出伪造哨兵字符串不会提前完成；shell 启动期间退出时无写入且退出码为空；不支持的 shell 明确失败且不写入；连续两次 setup 替换旧终端，旧完成回调不会关闭新终端；打开中/完成中取消清理监听与终端且不再写入；agent 已释放后的迟到取消不能删除已开始的工作树。
6. **结算与单轮结束**：完成一个 run/`TurnSettled` 后线程仍未结算、终端未按结算关闭、结算脚本未运行；调用显式结算后状态变为 `settled` 且 `settledAt` 固定；重复结算同一时间戳只运行一次结算脚本；新消息清除结算状态；有活跃 run、排队消息或 pending 审批/提问时结算被拒绝；共享检出线程不运行结算脚本。
7. **结算并发与持久化**：两个 worktree 线程同时结算时全局一次只运行一个结算脚本；同一工作树最后一个线程结算前不运行脚本，子线程共享父工作树不重复清理；临时库关闭重开后未写出命令的队列项恢复一次，已写出命令不恢复，移动或删除线程后队列项不运行；写入权限丢失时只重试等待兄弟；脚本成功关闭自身终端，非零退出保留终端；超时 5 分钟后下一条结算可开始但前一条仍在运行。
8. **stopOnSettle 安全边界**：结算时标记 `stopOnSettle` 的运行中终端被关闭，未标记且仍有子进程的终端保留，空闲未标记终端关闭；关闭进程组先发送 HUP/TERM，未退出再升级 KILL（用假进程验证信号与宽限）；新开终端可正常创建和退出；验证 `stopOnSettle` 不影响主检出共享终端策略（仅线程所属终端被处理）。
9. **快照与 UI 闭环**：setup 快照按阶段发出并保留至 30 秒或新准备开始；`agent` 阶段完成后发送按钮不再被 setup 阻塞，晚到异步失败仍显示失败卡片和输出尾；准备失败后的重试按钮复用原 run 并清掉旧失败项；Settle/Reopen 更新侧栏分组与命令按钮状态，重开或新消息后状态与投影一致。

## 本次审计验证与缺口

- 本批仅新增本文件，未修改业务代码、schema、共享契约、依赖、共用文档、`verify` 或其他模块；未启动项目脚本、服务、真实配置、数据库或重启进程。
- 验证：`git diff --check` 通过；`node scripts/check-repo.mjs` 只读结构检查通过（5 项）；`git status --short` 仅包含本文件。未运行 cargo 测试（本批无 Rust 代码变更，且按约束只做最小相关隔离验证）。
- 剩余缺口：本地尚无 `ProjectSetupScriptRunner`、`WorktreeSetupTracker`、`ThreadSettlementService`、`PendingSettleScripts`、终端 `stopOnSettle`/子进程检查、工作树 restore/pending setup marker、准备失败重试和 setup 快照；这些是后续实现依赖，需按上面的最小方案分批落地并用对应隔离用例验收。上游的数据模型、安全策略与边界已记录，但本工作树尚未实现任何生命周期自动行为。

## 2026-12-24 主线增补 · 手动运行环境与预览提示

上游 `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/shared/src/projectScripts.ts` 定义了 `projectScriptRuntimeEnv`，普通终端也会经 `apps/web/src/components/terminal/useThreadTerminalActions.ts` 和 `PersistentThreadTerminals.tsx` 获取这组路径。`projectScriptEditor.tsx` 在填写地址后允许开启自动预览。

C-Gear 在 `workspace_api::terminal_location` 取得交接写入许可，按线程投影和登记项目解析路径，首次创建与显式重启走同一路径。PTY 启动前去掉服务进程继承的两个同名变量，再设置 `T3CODE_PROJECT_ROOT`。仅独立工作树设置 `T3CODE_WORKTREE_PATH`。没有拼接 shell 命令或开放任意环境变量传入。现有进程的环境不会改变。

脚本编辑器复用手动运行的 `scriptPreviewRequest` 检查连接、权限和地址。开启自动预览但当前不可用时给出提示，仍可保存设置。运行前仍会重新读取脚本并检查会话。此处修正了旧文案把手动启动时的自动预览列为未实现的问题。自动初始化、结算和进程清理不在本批。

- 设置两个同名环境变量为 `wrong` 后运行 `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1`，11 项通过。独立工作树和共享检出分别通过 HTTP 新建并重启真实 /bin/sh，确认空格、美元符号、中文路径及共享检出变量缺省。另测 PTY 重连和交接许可。
- `nsh check`、`nsh test --offline`（718 项）、临时目录 Web 打包通过。390px 无头测试覆盖无效地址改为有效地址，编辑期间没有创建终端或打开预览。未在物理设备或生产服务测试。

## 2026-12-24 主线增补 · 结算时的终端保留策略

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/terminal/Manager.ts:5082–5162`、`apps/web/src/components/terminal/useThreadTerminalActions.ts` 及 `apps/web/src/components/chat/useChatTerminalActions.ts`。

- 手动运行前复读脚本。若停止选项发生变化，要求复核菜单。新建终端按需传递 `TerminalCreateRequest.stopOnSettle`。服务端保存到当前 PTY 会话，显式重启继承该项。
- `PtyManager::has_active_subprocess` 和 `close_on_settle` 已供后续结算服务调用。先处理显式标记，再检查未标记的运行中终端。限定本线程首次取到的会话实例，保留已替换的进程和未标记的退出历史。读进程状态时不持有全局会话锁。
- Linux 检查 /proc 下的实际可执行文件、睡眠状态和各任务的 children。未知 shell、读取失败、最近 500ms 有输入或探测期间代次、输入、输出变化时保留。其他系统保留所有未标记终端。进程查询是瞬时观察，无法证明 shell 内建命令已结束或区分所有等待输入的场景。脱离终端的后台进程不保证受控。
- 当前仅提供内部操作。显式线程结算、结算脚本队列和接线待实现。普通单轮结束不会关闭终端。

隔离验证通过。Rust `cargo test --offline -p cgear-workspace --lib --test workspace_integration -- --test-threads=1` 42 项，含真实 shell、sleep 子进程、exec 替换、重启、退出历史、输入和跨线程隔离。`cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` 11 项。`nsh check` 和 `nsh test src/ui/projectScriptEditor.test.tsx src/ui/projectScriptEditor.test.ts src/ui/terminalTab.test.tsx` 34 项通过，脚本菜单通过 HTTP 桩验证请求字段与迟到变更保护。未执行真实项目脚本。

2026-12-24 更新。已接入[显式结算与终端清理](a43-settlement.md)，[角色解析](b03-roles.md)对重复设置给出提示。单轮结束不会触发线程结算。setup 和 settle 命令仍需手动运行。

2026-12-24 后续更新。已验证[工作树结算脚本](b03-settle.md)与未启动任务的重启恢复。仅项目设置可启用自动执行，导入带结算标记的仓库声明先打开编辑器确认。自动 setup 仍待补。

2026-12-24 补充。[工作树初始化与重试](b03-setup.md)已接入。隔离 Chromium 验证了失败终端、显式重试及随后结算。初始化与结算脚本在登记终端时共享交接写入保护。

## 2026-12-24 手动脚本终端复用

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `useChatTerminalActions.ts` 211–310 与 `lib/projectScriptTerminal.ts`。上游优先空闲的活动抽屉终端。C-Gear 只有右栏，手动操作通过 `POST /api/threads/{id}/scripts/run` 提交所选脚本快照和可选活动终端 ID。服务端重新核对脚本，内容变动返回 409。只复用同一配对会话、线程和目录内的手动脚本 shell，优先活动项。Linux 下须同时看到上次命令的完成标记和空闲进程，用户输入、忙碌、生命周期终端及 stopOnSettle 均排除。多行、超出单行包装预算和不支持的 shell 使用独立命令进程。其他平台缺少空闲证明时创建新终端。

服务端 peer_handoff_integration 20 项、工作区 PTY 单测 7 项、NSH 729 项通过。隔离 Chromium 的 --script-lifecycle 复核失败初始化、重试、连续两次手动操作共用同一终端和结算。未测原生宿主。
