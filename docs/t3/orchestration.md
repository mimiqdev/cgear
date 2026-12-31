# 把工作台的编排能力交给 Agent

2026-12-24 A73 终端清理 归档或删除线程会关闭该线程的终端，删除项目会清理其全部线程。取消归档后需新建终端。

2026-12-24 A22 自动恢复 服务启动时与每 30 秒检查未确认导出。仅原链路和原会话仍获授权、线程未归档时重发。临时库重开后验证四个会话中只有仍有操作权限的会话触发投递。

2026-12-24 交接前先关闭运行中的终端。首次明确拒绝后可重新发起。结果未知时源端保持 released，只能按原目标环境、项目和模式重试。重试复用已保存的会话与工作区包，并按当前调用者和链路进一步限制权限。目标已接收时重用回执，后续拒绝不会自动恢复源端写权。

2026-12-24 Claude Code 通过 stdio 控制帧提交审批与提问，运行中追加走排队。会话、轮次与宿主权限取交集。当前仅单次批准。已用真实 CLI 经内置 MCP 调用 `orchestrator_capabilities`，再派发给模拟 Pi，已验证结果只回投一次且不增加用户气泡。

2026-12-24 A22 / B41 交接重试在两个回环实例中验证并发重复导入只准备一次工作树。复用交接 ID 改投其他项目或线程返回 409。交接新增的历史条目通过 pending_import_items 关联首次投递，打开会话或开启轮次失败时保留，成功结算时清理。已用临时库重开和假适配器验证。独立历史导入支持本地项目共享检出、首次续跑和来源回跳。已验证并发补发与 Chromium 回跳，跨机工作树包待补。

2026-12-24 A21 远端线程的中继断线会单独续订，沿用已接收序号。主机连接和其他线程保持在线，审批与写请求不会自动重发。已验证回环服务和客户端夹具，物理双机待验。

2026-12-24 A63 工作树分支 的 threadCreate.worktreeBranch 使用带 kind 的对象。省略时自动命名，new 带 name，existing 带 name 和完整 headSha。existing 限单仓 worktree，不与 worktreeBaseRef、worktreePullRequest 或非空 worktreeRepositories 同传。分支列表 headSha 返回完整对象 ID。服务端与客户端应配套更新，命令回执按原 commandId 去重。

2026-12-24 B44 多仓工作树 已联测。新建工作树时可勾选项目内仓库，threadCreate.worktreeRepositories 传入相对路径，workspace.repositories 保存实际布局。普通容器和 Git 项目根都已验证分仓比较与回退。多仓交接仅传对话，预览 source 为 null。创建失败时按归属清理，线程结束后的目录回收仍待实现。

2026-12-24 委派恢复 未启动的唤醒可在核实后用 Resume queue 恢复。投递中进程中断且无法确认收件时，先查看子线程结果，系统不会自动重发。

2026-12-24 A24 五态记录区分邮箱处理、适配器接受和父线程读取。查看任务的 completionDelivery 判断是否仍等待投递。claimed 和 delivered 的 runId 标识实际承接轮次，acknowledged 的 observedByRunId 标识读取者。

2026-12-24 A24 本地结果确认由父线程的 task_status 终态查询或包含对应轮次结果的 cgear_thread_read 触发。确认和处置都会撤回待启动唤醒中的对应任务，最后一项撤回时取消排队运行。已发出的启动指令不再修改。

2026-12-27 #121 结果确认与“已汇报”分开记录。父线程运行成功结束后，它实际收到的结果才记为已汇报；失败、中断或取消的汇总保留待办。`leadResummarize` 是客户端命令（非 MCP 工具），用持久化结果发起一轮父线程运行，该运行只能读取结果与 Topic 状态（含 Topic Memory，只读），结束后不触发限额、重启或 Goal 续跑，也不改变 Goal 状态。失败的完成通知 Steer 只回退投递原回合仍欠的结果。任何 `runSendMessage` 都不能复用已有的 `runId`。见 [topic-lead.md §5.2](../topic-lead.md)。

2026-12-29 用户原话进入验收策略（#125 与 #123 的衔接）。`acceptance.fromRequest` 是 Lead 逐字引用的用户要求 `[{ quote }]`。派发事务内，服务端在与 `delegated_task_contexts` 相同的人类消息（`request` 与之后的 `correction`）中查找每条引文，忽略空白差异与 Markdown 的 `` ` ``、`*` 标记；找不到即拒绝派发，找到则写入 `source { itemId, role, sentAt }`。引文与 `criteria` 一样由验收方判断，服务端只核对引文本身。请求含明确标注的要求段（`Done:`、`Acceptance criteria:`、`Deliverables:`、`Checks:`、`验收标准：` 等标签或 Markdown 标题下的行，以及任意 `- [ ]` 清单项）时，任务必须至少引用其中一行，或给出 `acceptance.waive { reason }`，否则拒绝并列出这些行；`waive.lines` 由服务端填入未被引用的标注行。不含标注段的请求、非 Topic 父线程、盲审评审任务（`reviewsTaskId`）与跨机 Peer 委派不受此检查影响。条件在派发时固定；之后的更正只经上下文的 `stale` 提示验收方，不改写已记录的策略。Workers 结果卡列出每条要求及其出处（「From your request」/「From your later message」可点击，跳到 Lead 线程中的原消息；Lead 自拟的 `criteria` 标为「Added by the Lead」），并显示豁免理由与被豁免的行。未在真实服务商下验证 Lead 是否按提示填写引文。

2026-12-28 #125 结果验收与投递分开记录。`delegate_task` 可带可选 `acceptance`（`resultSchema`、`requiredArtifacts`、`criteria`、`acceptor: lead | user | reviewer`），不带时流程不变。有策略时，子运行的 `outputSchema` 是证据信封（`result` + `evidence.{artifacts,commits,checks,unverified}`），Worker 经 `cgear_submit_output` 提交，只校验形状。运行结束后，检查点捕获效果在该运行的检查点中核对必需产物、Worker 报告的产物和提交，结果写入 `DelegatedTaskRecord.acceptance.evidence`，以检查点树 SHA 作为 `revision`，每个运行只记录一次；无检查点（Topic scratch、无引擎、捕获失败）时记为无法核对。`task_status` 读取、投递认领、ACK 和处置只改变 `workState`/`completionDelivery`，从不写验收。验收决定经 `delegatedTaskRecordAcceptance` 记录：只有策略指定的一方可以决定（Lead 用 `cgear_task_accept`，用户用客户端命令，HTTP 只接受本环境的 `actor: user`），决定必须给出当前 `childRunId` 与证据的 `revision`，否则按过期拒绝；证据未就绪、`missing` 非空或 Worker 未完成时不能 `accepted`。`acceptor: reviewer` 时，`contextPolicy: blind` 加 `reviewsTaskId` 创建的评审任务绑定被评结果的运行与版本，其提交的 `verdict` 是唯一决定。2026-12-31 补齐有限返工链与无进展检测（#125 第二部分）：返工任务可通过 `reworkOfTaskId` 或复用 `targetThreadId` 归入同一逻辑链，上限默认沿用 Topic `max_auto_turns_per_human_turn`（未设或为 0 时取 3），后续尝试只能收紧不能提高；服务端始终按逻辑链最新尝试校验状态，已验收或最新尝试尚未结束/尚未完成证据与进展记录时拒绝继续返工，避免分叉或绕过停止条件；基于规范化证据与失败签名计算进展指纹，连续两次重复未推进（`no_progress_streak >= 2`）即以 `no_progress` 提前停止，耗尽预算以 `budget_exhausted` 停止，均将链锁定为仅用户可裁决并在 `Needs You` 中按逻辑链去重为单一待办。Topic 概览的 Workers 列表在有策略的任务下显示结果卡。未在真实服务商与 NSH 渲染下验证。

2026-12-24 A24 排队唤醒按父线程和派发轮次合并。只有等待启动且尚未生成启动指令的队列项可追加结果。单条保留子线程来源，合并后由 taskIds 指向每项任务。完成、提问和普通消息各自维护队列顺序，每次取三个队首中请求时间最早的一项，同毫秒按上述顺序选择。

2026-12-27 更正（#124）：上一条的“三个队首按请求时间”现在只用于自动队列。排队的人工输入总是先于它们启动，规则见[人工输入优先](#人工输入优先2026-12-27124)。

2026-12-23 分叉合回只允许合回所属父线程。待消费摘要阻止压缩，在目标下一轮派发时注入。相同分叉可更新待消费摘要，其他分叉须等其消费。出箱成功前的硬终止仍有不确定窗口。

2026-12-23 子代理状态栏在主视图和侧栏显示运行状态和父线程入口。仍属于委派任务的运行使用 delegatedTaskCancel，后续独立运行使用 runInterrupt。列表与侧栏共享同一客户端内的取消锁。

2026-12-23 检查点回退保留目标轮与可查时间线。服务端核对实际派发顺序和 Codex 原生历史，跨轮回退需要在线会话。文件恢复失败时请重试同一检查点。原生结果未知且会话丢失时无法自动恢复。

2026-12-23 Pi 续接以 get_state 返回的 sessionFile 为准。Codex MCP 表单通过 permission 和 user-input 投递。未支持的表单直接取消，审批由用户确认。

2026-12-23 工具目录按运行所属实例和线程过滤。未注册、已禁用及不支持 MCP 的实例只保留 orchestrator_capabilities。委派子线程不能使用 watch_pull_request。

2026-12-23 审批联调已覆盖双客户端同时答复。命令回执表示服务端已接受决定。投递失败时以请求最新状态为准，仍为 pending 时可用新命令 ID 重试。会话已丢失则不自动重发。重复命令 ID 的归属冲突返回 command_id_conflict。审批栏按环境、线程和请求绑定目标，网络错误重试沿用同一命令 ID，已确认投递失败且重新待答时改用新 ID。

[设计总览](architecture.md) · [全部工具名](inventory.md) · [上游工具声明](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/toolkits/orchestrator/tools.ts) · [业务处理](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/OrchestratorMcpService.ts#L3323)

**移植目标**。同一任务从 NSH 或受管 Agent 发起，都应在同一线程树里出现，受同一权限机制管理。用户换到另一台设备能接着审批、发消息、看结果或停止。提供方无需修改自身源码，需要具备可配置的 MCP、桥接或扩展入口。没有这些能力时明确标为不支持。

## 重启和委派回执（2026-12-23）

普通运行中断后等待用户处理。未认领的原消息暂停在队首，恢复时沿用原运行 ID。暂停队列阻止自动续跑。MCP 查询工作进度不确认结果。委派结果投递时，父轮消息或引导、任务状态、邮箱和命令回执同事务提交，回执指向末条事件。服务商实际接收需另查出箱结果。见 A24 和重启测试。

## 人工输入优先（2026-12-27，#124）

基线 `0888e0d`（含 #131）。对照 T3 Code `089d27e2` 的 `apps/server/src/orchestration-v2/QueuedRunOrder.ts`：上游按请求时间穿插完成、通知和消息三个队列，不给人工消息优先级。C-Gear 按 #124 有意不同。适用于所有父线程，Topic Lead 与普通线程一致。

- **派发边界**：回合结束、恢复队列、恢复 Topic 时，先启动人工消息（`created_by = user`，含 Re-summarize），按人工排序。其后才是完成唤醒、提问唤醒和其他自动消息，仍按请求时间。用户在队列中手动排到自己消息之前的跨线程 Agent 消息保持在前。
- **不抢占**：已经开始的回合不会被中断。需要立即干预时仍由用户使用 Steer 或 Restart。
- **结果 Steer**：回合含人工输入（人工发起，或人工 Steer 进自动回合）时，只接收该回合自己派发的任务结果。派发即视为显式等待。其他结果进入既有的持久化唤醒队列。自动回合在没有人工消息排队时照旧接收 Steer，一旦有人工消息排队就停止追加。
- **失败回合之后**：线程空闲、队列未暂停但仍有人工消息排队时，后台完成、定时任务等到达会先启动该人工消息，自身排在其后。
- **公平性**：人工消息严格优先，自动队列之间按请求时间先进先出，不设配额。同一派发轮次的结果仍合并为一条唤醒。结果在排队期间可用 `task_status` 读取，读取后撤回对应唤醒。
- **不变项**：授权交集与吊销检查、队列与 Topic 暂停、24,000 字节上限、ACK 去重、重新汇总归属均沿用原逻辑。审批与提问请求走独立的待办投影，不受排队影响。

确定性回放见 [human_turn_priority.rs](../../crates/cgear-core/tests/human_turn_priority.rs)（内存外临时 SQLite，事件直接注入，无真实服务商）。场景为两个同批 Worker 同时完成、随后插入人工更正。派发延迟是人工消息启动前又启动的父线程回合数，额外唤醒是为结果新开的自动回合数。

| 父线程 Provider | 修改前（`0888e0d`） | 修改后 |
|---|---|---|
| 不支持 Steer | 延迟 1，唤醒 1 | 延迟 0，唤醒 1 |
| 支持 Steer | 延迟 0，唤醒 0，无关结果注入进行中的人工回合 | 延迟 0，唤醒 1 |

代价：支持 Steer 时，与当前人工回合无关的结果现在每个派发批次多开一个唤醒回合。用 `cgear_background_wait` 等待更早回合派发的任务时，结果仍由工具返回；若之后未用 `task_status` 读取，排队唤醒会再送一次。跨线程 Agent 消息显示在排队列表中，即使列在人工消息上方，未手动排序时也会后启动。未做真实服务商时序验证。

## Goal 等待子任务（2026-12-23）

对照 T3 Code `739704f1` 的 `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts`（goalHolds）和 `packages/contracts/src/orchestrationV2.ts`（delegated_task.wake-policy）。C-Gear 在 Rust 编排层统一处理服务端 Goal 续跑。提供方自行续跑的机制独立于此规则。

父线程收到 TurnSettled 时先识别完成和取消标记。若目标仍活跃，[调度逻辑](../../crates/cgear-core/src/orchestrator.rs)在同一事务内[检查整个父线程的委派](../../crates/cgear-core/src/projection.rs)，包括前几轮创建的子任务。

- 排队或执行中的 `on_complete` 和 `settled_only` 子任务可以在父线程空闲时唤醒它。等待时保留活跃目标，不增加迭代次数，不追加 Goal 提示。用户已经排队的消息仍按队列规则处理。
- 子任务先结束时，尚待投递的 `on_complete` 或 `settled_only` 成功或失败回执也可接手续跑。检查邮箱与投递任务，排除已消费、已处置及不再投递的结果。
- 对照 T3 Code `739704f1` 的 `apps/server/src/orchestration-v2/Orchestrator.ts:17566`，`settled_only` 只在派发子任务的原始轮次仍未结束时抑制唤醒。此时可以查询结果，原轮结束后不自动补发。若结果到达时父线程已进入后续轮次，仍通过邮箱投递。C-Gear 默认保留 `on_complete`。
- `silent` 不承担唤醒责任。最后一个结果唤醒父线程后，若该轮仍未完成目标且没有其他待唤醒的子任务，恢复原有 Goal 迭代规则。正常回执仍逐条投递。
- 这项判断只在父轮结束时执行。若用户在父线程空闲后取消最后一个子任务、改为静默或处置通知，这些操作本身不启动新一轮。

[回归测试](../../crates/cgear-core/tests/restart_continuation.rs)覆盖两个子任务依次返回、先于父轮完成、静默、完成标记、失败回执、处置与用户排队。2026-12-23 新增跨轮迟到结果测试，并将子任务重启恢复和失败处置用例扩展到两种唤醒策略。测试使用内存 SQLite 和模拟服务商。

运行 `cargo test --offline -p cgear-core --test restart_continuation --test queue_history_and_compaction -- --test-threads=1` 通过 23 项（2026-12-23 原名 `restart_continuation_integration`、`phase2_resilience`）。隔离 release 实例的 `node .agents/skills/verify/scripts/drive.mjs` 通过 12 项（本机证据 `2026-12-23T09-55-16-379Z`），其中验证了 Goal 重启续跑。真实多服务商回执及投递中途断电尚未实测。

## 三种方向分别处理

| 调用者与服务 | 上游路径 | 对 mmq 的意义 |
|---|---|---|
| 正在运行的 Agent 调用工作台工具 | [McpHttpServer](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/McpHttpServer.ts) → McpSessionRegistry、McpInvocationContext、McpToolAccess → [handlers](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/toolkits/orchestrator/handlers.ts) → OrchestratorMcpService | 第一优先。运行时注入身份，复用 UI 同一业务命令 |
| 工作台接第三方工具和交互页面 | [McpGateway](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/McpGateway.ts)、AgentMcpServers、mcpApps | 服务发现、配置、上游登录、工具调用、界面渲染另行验收 |
| 外部客户端访问工作台 | [outside-agents](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/outside-agents.md)、McpClientOAuth | 独立授权和撤销。外部会话缺少受管父运行，不能自动获得内部委派权 |

[工具曝光策略](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/mcp/McpToolExposure.ts)会按客户端调整。延迟发现模式先给 capabilities、delegate、status 和 tool_search，代理模式还可使用 tool_call。18 组静态声明不是任一会话的实际工具清单。列举、搜索、代理调用、直接调用都必须经过同一访问判断。

## 22 个编排工具覆盖什么

| 能力 | 上游名称，花括号表示展开 | 移植依赖 |
|---|---|---|
| 查询和委派 4 | orchestrator_capabilities、delegate_task、task_status、task_cancel | 实例目录、父子运行、幂等回执与取消 |
| 线程 8 | create_threads、t3_thread_{list,read,update,send,wait,interrupt,force_stop} | 同一查询投影、分页、消息投递和停止级别 |
| 环境 4 | t3_thread_handoff、t3_environment_{links,link,unlink} | 设备信任、目标项目、远端授权与交接 |
| 后台 2 | t3_workflow_stop、t3_background_wait | 工作流、后台活动与等待条件 |
| 定时 3 | schedule_task、list_scheduled_tasks、delete_scheduled_task | 触发器持久化、时区、并发与重启对账 |
| 人工输入 1 | request_secret | 用户同意、受限引用、日志脱敏 |

2026-12-29 #215 扩展密钥与遮罩输入：`request_secret` 新增多字段 `fields`（仅 `file`）、按 `(threadId, runId, sessionEpoch, clientRequestId)` 的幂等与单次不透明 `secret_ref` 句柄（供服务端内部消费者使用，暂不作为其他 MCP 工具参数；Topic 会话继续禁用 `inline`，允许 `file` 与 `secret_ref`）；`POST /api/secrets/ephemeral-file` 支持粘贴内容直存 `0600` 过期文件；`UserInputQuestion.isSecret` 答案仅在内存中一次性交付服务商（带 TTL 清理，会话缺失/替换时立即丢弃），SQLite / 事件 / 出箱 / 投影统一落库为 `"[REDACTED]"`，前端保留首尾空格且失败时不缓存重试载荷；`secret_exec.rs` 提供 RAII 覆零删除的一次性 `SUDO_ASKPASS` / stdin / env 注入辅助函数；系统提示词补充 `sudo -S -p '' <cmd> < "$file"` 与 `secret_ref` 定位说明。

其他 17 组还覆盖项目、工作树、线程组织、PR、Issue、附件、预览、设备、工作流、消息、工具发现等。必须按功能决定哪些动作能交给 Agent。上游工具名用于对照，无需复刻官方前缀或协议。

## 委派一次的状态变化

1. 主机为运行绑定环境、项目、线程、运行、provider 实例与权限上限。Handler 从会话取身份，工具参数只描述任务和允许选择的目标。上游本机路径验证活跃父运行和调用实例，限制在父项目。远端路径显式指定环境，由本地保留任务关联，目标机运行自己的线程。
2. 在调用者范围内以 clientRequestId 去重。任务只携带指派内容，不隐式转发父历史。共享模式用同一工作区，隔离模式从提交创建工作树，未提交内容需要另行传递。父子权限、交互模式和远端限制逐级收窄，禁止通过更换模型扩大权限。
3. 返回任务标识后可异步继续或限时等待。等待超时保留任务。区分任务生命周期与 workState，父回合结束时仍可能 waiting_for_children。问题或审批向父线程展示，阅读状态不授予批准权。通过 DelegatedTaskQuestionReactor、NotificationMailbox 和 ThreadMessageIntake 跟踪回送。恢复后区分结果已生成与已递交。
4. [原生子代理与工作台委派](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/subagents.md)分开呈现。前者由 provider 拥有，通常只读，后者是有输入区的独立线程。停止父线程时处理其委派树，归档前等待或取消。远端不通时不得把未确认的停止标成成功。
5. 跨机委派复用[环境连接](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/internals/05_remote.md)的权限上限、来源标记和请求命名空间。跨机读取使用同一份线程结构。来自受限链接的后代保留来源，不能借新线程修改其他项目或扩大授权。

## mmq 当前实现

- cgear-mcp 通过 stdio 提供五个工具。服务端为每次运行分配独立的 Unix 通道。Pi 通过显式扩展使用工具，Codex 在当前命令配置中挂载工具。
- 工具处理 根据调用通道确定运行身份。创建任务和发送使用相同事务，子线程继承父权限，Supervised 需要用户批准。父运行停止时递归停止委派树，结束后撤销通道。
- 任务记录 绑定父运行、子线程和首次运行。按当前父线程列出任务，task_status 返回首轮状态和有长度限制的结果。用户之后在子线程的独立对话不会进入任务摘要。
- 当前限同一主机。默认 shared 沿用父线程实际目录，worktree 从父线程已提交的 HEAD 新建分支，不包含未提交修改。线程和任务返回 worktreeBranch 与 baseCommit。每个根运行最多同时有 8 个活动委派，最多向下 4 层。尚缺跨机派发与自动唤醒父 Agent。

## 进一步的接口设计

当前桥的 delegate_task 仅接收 task、requestId、provider、model、thinking、title、isolation。requestId 是必填的本地幂等键。provider 是 Codex 或 Pi 的固定枚举，尚不能区分同种 provider 的两个实例，也不能指定目标机器。后续按以下条件扩展。

| 边界 | 建议行为 | 反例测试 |
|---|---|---|
| 能力查询 | 按当前会话列出可达环境、实例、模型、思考档和隔离方式，UI 使用同一来源 | 同一类型的第二个实例离线后不再可选，已运行任务仍保留实例归属 |
| 任务创建 | 任务关联父运行、子线程和运行、目标环境、工作区、请求摘要。调用者范围内同一键与同一参数返回原 taskId | 处理成功后响应丢失，再次提交不多建工作树。同一键换任务明确报冲突 |
| 远端任务 | 本地主机保存远端任务引用，远端处理自己的命令与回执。转发身份来自链接，目标环境显式选择 | 断网后本机不得代跑，恢复后查原任务，两台来源机器的同名键不冲突 |
| 结果与人工输入 | 用独立条目标识记录问题、审批和结果递交。结果按订阅者确认，避免查询状态意外消费人工请求 | 两端读到同一问题，只能答复一次。父运行结束后仍能看到子任务的最终失败 |
| 终止 | 取消请求和最终停止分开，保留子任务清理状态 | 父任务已请求停止、子任务仍在收尾时，列表不显示全部完成 |

2026-12-24 更新。已接入显式结算与终端清理，角色解析对重复设置给出提示。单轮结束不会触发线程结算。setup 和 settle 命令仍需手动运行。

2026-12-24 工作树结算脚本在显式结算事务中入队，终端清理结束后再启动。重新打开会取消未启动项，重启时复查归属和设置版本。队列在创建进程前消费，避免重复执行。

2026-12-24 补充。工作树初始化与重试已接入。隔离 Chromium 验证了失败终端、显式重试及随后结算。初始化与结算脚本在登记终端时共享交接写入保护。
