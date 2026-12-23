# A22 阶段 5 双回环隔离交接验收

- **日期**：2026-12-24
- **本批改动范围**：`crates/cgear-server/tests/peer_handoff_integration.rs`、`docs/t3/audit/a22-loopback-workspace.md`
- **上游参考提交**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **未改动**：`crates/cgear-contracts`、`schema.sql`、`crates/cgear-core`、`crates/cgear-workspace`、`crates/cgear-server/src`、`src/`、依赖、verify 与其他共享文档

## 1. 上游对照

| 上游位置 | 行为 |
| --- | --- |
| `apps/server/src/peer/handoff/HandoffGit.ts:1919-2373`（`apply`、`rollback`） | 在目标仓库创建独立工作树，应用未推送提交/工作树快照，不移动目标原有主检出；失败或中断时回滚已创建工作树、分支、临时引用 |
| `apps/server/src/peer/handoff/ThreadHandoff.ts:663-1047`（`departOnce`） | 交接以持久化状态驱动；已保存 bundle/scratch 可在断线或丢失导入回复后复用，只有确定失败才标记 failed 并归还源线程；已 departed 后源线程只读 |
| `apps/server/src/peer/handoff/ThreadHandoff.test.ts:508-551` | 打包途中断开客户端仍完成原线程移动 |
| `apps/server/src/peer/handoff/ThreadHandoff.test.ts:553-640` | 丢失 0/2 次导入回复或源检出消失后仍按同一移动完成；目标工作树包含未推送提交、工作树修改与未跟踪文件，源线程拒绝继续发送消息 |
| `apps/server/src/peer/handoff/ThreadHandoff.test.ts:1148-1197`、`:1200-1248` | 分支分叉等确定拒绝或丢失回复后的重试失败，会释放源线程且目标不留下线程 |
| `apps/server/src/peer/handoff/HandoffGit.test.ts:1515-1566`、`:1657-1696` | 精确保留未推送提交、修改、删除与新增文件；中断遗留引用上的重试仍可落地 |

## 2. 与现有用例的分工

核对 `peer_handoff_integration.rs`、`a22_handoff_integration.rs`、`a22_handoff_fencing.rs` 与 `workspace_integration.rs` 后，现有用例已覆盖：

- `phase3_peer_link_fencing_relay_delegation_and_handoff`：受限来源围栏、跨机中继/委派、A→B→A 回交、重复接收回执、重复接管确认与源端拒绝新回合；
- `concurrent_workspace_import_reuses_checkout_and_rejects_changed_target`：并发接收只准备一个工作树、改投项目/线程返回 409、重放保留接收后改动；
- `workspace_integration.rs`：底层 bundle 导出/应用、目标主检出未改与无效补丁清理。

本批新增 `peer_handoff_integration.rs:1845` 的 `phase5_dual_loopback_workspace_handoff_and_failure_boundaries`，只补齐阶段 5 缺失的服务器级双回环边界，不重复上述围栏、中继、回交与并发接收场景：

- 两台临时回环服务、各自临时 SQLite、独立临时目录；A/B 为本地裸仓库 `origin.git` 的两个克隆，使用现有假 Pi CLI（`/bin/false`）与临时本地 Git。
- A 工作树制造 1 个未推送提交、已跟踪未提交修改（`README.md`）和未跟踪文件（`scratch.txt`）；预览报告 1 个未推送提交与两处脏文件。
- 先向 B 的非 Git 项目发起带工作区交接，验证确定性目标拒绝：A 返回 502 `handoff_rejected_by_peer`、A 线程交接记录为 `failed` 且带错误；B 目标目录仅有原标记文件，不创建工作树或线程，A 工作树内容/HEAD 不变。
- 随后用同一源线程改投 B 的合法仓库并成功落地，获得新交接 ID：B 工作树内容、未推送提交 HEAD/提交信息、脏文件状态与 A 导出前一致；A、B 两个父仓库保持原 `main` 分支、原 HEAD、干净状态、原 `README.md`，未出现 `committed.txt`/`scratch.txt`，工作树数量分别保持 2。
- 写入权边界：交接后 A 的 `RunSendMessage` 被拒绝为只读；B 可通过文件写接口写入仅存在于 B 工作树的 `target-note.txt`，且 `RunSendMessage` 被接受；A 工作树与状态保持原样。
- 重复请求：再次提交已完成的 `/handoff/start` 返回 409 `handoff_offer_failed`；A/B 交接 ID 与状态、B 的目标文件编辑和两侧父仓/工作树均不变。

## 3. 验证

均在隔离临时目录、临时 SQLite、临时本地 Git、假 CLI 与回环端口运行，未接触线上服务、真实配置或真实数据库，未重启服务：

- `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1`：**9 passed, 0 failed**
- `nsh check`：**通过**（`✓ No type errors in src`）
- `nsh test src/runtime/handoffAdopt.test.ts`：**2 passed, 0 failed**
- `nsh test src/runtime/handoffAdopt.test.ts src/runtime/smoke.test.ts --filter handoff`：**1 passed, 0 failed**（命中 smoke 的 handoff endpoints 用例）
- `node scripts/check-repo.mjs`：**通过**（5 项结构检查，0 违规）
- `git diff --check`：**通过**

## 4. 产品缺口与可重现证据

以下缺口仅以临时探针验证后移除，未提交红测试，也未将断言弱化为当前错误行为；实现修复不在本批允许改动范围内。

### 4.1 断网/结果未知后 `Released` 无法按原交接重试

可重现步骤（临时测试 `probe_stage5_gaps`，已移除）：

1. 启动 A、B 两个回环实例并完成 FullAccess 配对，A 工作树准备未推送提交、已跟踪修改、未跟踪文件。
2. 停止 B 实例（保留其临时目录与数据库），对 A 调用 `POST /api/threads/{thread_id}/handoff/start`，请求体为 `{"linkId":<A→B>, "targetProjectId":<B项目>, "mode":"with-workspace"}`。
3. 实测 A 返回 HTTP **502**：
   `{"code":"handoff_transfer_failed","message":"failed to reach peer http://127.0.0.1:<port> for handoff receive: failed to connect to 127.0.0.1:<port>: Connection refused (os error 111)","retryable":true}`
   A 线程投影的 `handoff.status` 为 `released`，但序列化出的 `thread.handoff` 没有 `error` 字段；源线程继续拒绝新回合。
4. 在同一临时数据目录和端口重启 B（环境 ID 不变），用完全相同的请求重试，实测 A 返回 HTTP **409**：
   `{"code":"handoff_offer_failed","message":"thread <id> has already been handed off","retryable":false}`
   B 未接管该线程，A 保持 `released` 只读；通过 HTTP 无法恢复该交接。

原因定位：

- `crates/cgear-server/src/handoff.rs:293-337` 注释约定网络/5xx 等不确定失败保留 `Released` 并记录错误，使同一目标重试复用同一 `handoff_id`；但失败分支 `:323-330` 只调用 `PeerStore::save_handoff` 写入 `thread_handoffs` 表。
- 线程投影 `threads.handoff_json` 仍保存 `mark_handoff_released` 时的 `error: null`（`crates/cgear-core/src/orchestrator.rs:1064-1113`；读取见 `crates/cgear-core/src/projection.rs:2223-2226`）。
- 重试入口 `offer_handoff` 在 `crates/cgear-core/src/orchestrator.rs:1009-1021` 检查投影里 `existing.error.is_some()` 才允许同目标续交；投影错误为空即落入 `"thread ... has already been handed off"`。上游对应重试恢复见 `ThreadHandoff.ts:663-1047` 与 `ThreadHandoff.test.ts:553-640, 1200-1248`。

修复后复测条件：停止并重启 B 后，同一源线程、同一链路/目标/模式的重试应返回成功且复用原交接 ID，不产生第二个目标工作树；同时保留确定拒绝（如本批非 Git 目标）使源线程 `failed` 并可重新交接的行为。

### 4.2 源线程 `Released` 后工作区 REST 写路由仍可写

可重现证据（同一临时探针）：

- 源 A 线程处于 `released` 后，`POST /api/threads/{thread_id}/files/write` 携带 `{"path":"probe.txt","content":"written on A after release\n"}` 实测返回 HTTP **200** 与 `{"conflict":false,...}`，文件已写入 A 工作树。
- 代码检查：`crates/cgear-server/src/workspace_api.rs:969-983`（`post_file_write`）与 `:395-664` 的 VCS 写路由（init/pull/push/stacked/stage/unstage/commit/discard/checkout）仅校验 `OrchestrationOperate` 并解析工作区根，未检查 `check_handoff_mutation_lock`；该锁目前只用于 `orchestrator.rs` 的命令分发及检查点等路径。
- 已提交用例因此只断言已通过的编排层写权唯一（源 `RunSendMessage` 拒绝、目标 B 文件写入与 `RunSendMessage` 接受），未提交“源文件写必须失败”的红断言。

待确认/修复条件：若阶段 5 的“写入权唯一”包含文件、VCS 与终端等工作区写接口，需要在源线程 `Offered/Released` 时统一拒绝这些入口并在解锁/失败后恢复；若仅定义编排执行权，则当前编排层行为通过。本批按前者登记为缺口，未改动服务端实现。

## 5. 未覆盖边界

物理双机、TLS 真实链路、真实服务商模型、50 MiB 体积上限、暂存区与工作树差异的精确传输、多仓库任务目录工作区包、交接准备后进程硬退出的恢复，以及独立 MCP 导入路径均未在本批验证。

## 6. 2026-12-24 主线修正与复测

前述 502 后无法重试及源线程文件可写均为修复前记录。再次核对同一上游提交的 `ThreadHandoff.ts:988-1016` 后，按首次确定拒绝与已有不确定结果分别处理。交接发起后由独立 Tokio 任务负责导出与传输。发送前在 released 记录中写入待确认标记，失败原因、摘要及成功确认通过同一事务更新交接表和线程投影。重试只接受原环境、项目和模式，校验返回的交接 ID、线程、两端环境、项目、模式和 adopted 状态。重试时即使收到 403 也不能据此排除先前导入。

文件、VCS、PR 创建、CI 重跑和终端创建与重启按线程检查交接锁。工作区变更与交接互斥，后台阻塞写入不因请求断开而释放许可。运行中的终端会使交接返回 409 terminal_busy。该保护不限制其他线程或本机程序直接写同一目录。

- `cargo test --offline -p cgear-server --lib --test peer_handoff_integration --test a22_handoff_integration -- --test-threads=1` 通过 23 项。双回环复测覆盖断网、随后 403、换模式拒绝、文件与暂存及新终端写入拦截、已导入后模拟丢失回执、原 ID 恢复且目标新增文件保留。另测错误项目回执与后台写入互斥。
- `cargo test --offline -p cgear-core --test p2b_state_machines --test a22_handoff_fencing -- --test-threads=1` 通过 9 项。
- 隔离 Chromium `drive.mjs --handoff` 通过 9 步，覆盖导入与受限接管。断网和回执测试在 HTTP 集成层执行。

仍需手动重试并保留源检出。未持久化导出的包，未验证导出中进程崩溃、真实双机或源检出丢失。

## 7. 2026-12-24 导出包恢复复测

替代第 6 节末尾关于必须保留原检出的限制。对照同一 T3 提交中 `ThreadHandoff.ts` 的 sentBundle 复用路径，将导出的会话和可选工作区包与源端 released 状态原子写入 SQLite。只在首次发送时打包。重试沿用原 ID、目标和内容，并再次应用权限上限。首次确定拒绝、确认成功或合法回交会删除对应的待发包。结果不明时保留数据，需按工作区敏感程度保护源端数据库及其备份。

双回环测试增加源服务关闭、移动原检出、重开同一临时 SQLite、目标成功导入但回执丢失、再次重试的连续场景。验证不确定时源库只保留一个待发包，完成后为零，目标保留重试前的改动。尚未实现自动定时重试，未测导出落库前硬中断、大包磁盘占用和物理双机。

## 8. 2026-12-24 自动恢复

对照同一上游提交的 `ThreadHandoff.ts:1524–1559`。正式 serve 启动时立即扫描，随后按 30 秒间隔独立调度，错过的周期不补发。手动与自动发送共用线程独占锁。自动恢复只读取已保存的导出和当前 released 记录，不能新建交接。仅持久化原会话和配对链路 ID，重试时核对有效期、撤销、操作权限、原目标和归档状态，并应用当前主机、链路与会话权限上限。确认后级联删除重试授权。权限失效时保留导出，允许有权限的用户按原目标手动确认。

Rust 定向验证 50 项通过，包含 core 和 server 的 lib、p2b_state_machines、a22_handoff_fencing、peer_handoff_integration、a22_handoff_integration。启动用例先模拟 503，再重开临时库启动正式服务循环。只有仍授权的线程送达，撤销、过期和缺少操作权限的三条未发送，成功记录的导出与授权均清理。尚未实测物理双机和长时间断线。导出落库前中断的 offered 状态不自动发送。
