# A73 服务重启后的终端历史保留专项源码对照

- **日期**：2026-12-24
- **本地基线**：`5b66882`（独立工作树；仅新增本记录）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（2026-12-22，`git -C /tmp/t3code rev-parse HEAD` 核对）
- **NSH 版本**：`nsh 0.11.0`
- **范围限制**：仅新增 `docs/t3/audit/a73-history.md`。未修改 `crates/*`、`schema.sql`、`src/contracts.ts`、`src/runtime/*`、`src/ui/*`、共享文档、`verify`、依赖或其他模块；未接触线上服务、真实配置或数据库，未重启服务，未委派子代理，未运行 Rust 测试或全量业务套件。
- **本记录性质**：源码对照与最小实现建议，不表示跨服务重启历史已实现。

## 1. 上游终端的落盘与重启恢复

| 主题 | 上游位置与行为 |
| --- | --- |
| 落盘预算与文件 | `T/apps/server/src/terminal/Manager.ts:118-122`：默认保留 5,000 行、8 MiB；单个历史文件名最多 143 字节。`T/apps/server/src/config.ts:164-220`：终端日志目录为 `<stateDir>/logs/terminals`，`stateDir` 为 `0700`，日志文件按进程 umask 创建。`Manager.ts:2678-2716` 先使用 `terminal_<base64url(threadId)>[_<base64url(terminalId)>].log`，过长的 ID 退化为 `terminal_sha256.<sha256>`；同时读取旧文件名以便迁移，本地不应复制旧版本兼容别名。 |
| 有界历史与增量落盘 | `Manager.ts:1219-1438` 的 `BoundedTerminalHistory` 维护行数/字节数上限、UTF-8 码点边界和“当前保留前缀起点处的终端解析器状态”。`persistenceUpdate` 在代次未变且文件尚未超过 `2 * maxBytes` 时追加增量，否则回写完整快照，避免每次输出都重写整个历史。 |
| 写队列与故障回退 | `Manager.ts:2983-3060` 的 `persistWorker` 按 `(threadId, terminalId)` 合并写入；普通输出走防抖追加（`a`），关闭/清屏/上下文变化走立即全量写（`w`）。写失败后清除游标，下次从完整快照重写，不依赖可能已部分成功的偏移；写操作串行。`closedHistories` 阻止关闭后的迟到写入重新创建文件。 |
| 读取与裁剪 | `Manager.ts:3087-3129` 的 `readHistoryTail` 只读文件尾部预算，扫描被跳过前缀的解析器状态，跳过起始处的 UTF-8 续字节，并用 `terminalSequenceEnd` 丢弃截断控制序列的余部。`Manager.ts:3131-3202` 的 `readHistory` 再按行/字节限制裁剪，超限或迁移时用临时文件加 `rename` 原子替换；没有文件返回空历史。 |
| 恢复发现方式 | 上游**不在服务启动时扫描日志目录生成终端列表**。`listMetadata` 只列当前内存会话。`openWithWorkspaceLease`（`Manager.ts:4070-4215`）在会话不存在时先 `flushPersist`，再 `readHistory`，经 `neutralizeInheritedHistory` 处理，然后启动新 shell。`openOrAttachForStream`（`Manager.ts:4268-4320`）仅用内存中的 `closedSessionKeys` 区分“同一进程刚关闭”的 ID；服务重启后该集合为空，客户端带 `cwd` 的 attach 会以同一 `(threadId, terminalId)` 重新启动 shell 并恢复历史。上游终端 ID 由客户端选择（`T/packages/contracts/src/terminal.ts:241`），客户端持久化布局，并在挂载时从项目/工作区推导启动位置，因此重连时可用原 ID 重建。 |
| 控制序列与重放安全 | `T/packages/contracts/src/terminal.ts:78-228` 实现 `terminalSequenceStateAfter`、`terminalSequenceEnd`、`skipTerminalSnapshotContinuation`、`retainedTerminalHistory`、`retainTerminalSnapshotHistory`，状态覆盖 ESC/CSI/OSC/DCS/字符串控制、C1 和高代理项。`Manager.ts:1776-2050` 的 `sanitizeTerminalHistoryChunk` 在写入历史和快照前剥离/改写会触发查询应答的控制序列（DA、DSR、DECRQM、XTVERSION、Kitty 查询、OSC 10/11/12/4 等），同时跨分块保留未完成序列状态。`Manager.ts:1442-1505` 的 `neutralizeInheritedHistory` 为冷重放预留重置序列字节，计算备用屏幕退出，并附加 `INHERITED_INPUT_RESET`（1049 往返、鼠标/括号粘贴等模式关闭、Kitty 栈弹出、光标恢复），避免恢复历史时污染新 shell 或留下旧模式。 |
| 权限隔离 | `T/apps/server/src/auth/RpcAuthorization.ts:241-248`：`terminalObserve` 与 `subscribeTerminalMetadata` 需要 `terminal:read`；`terminalOpen`、`terminalAttach`、`terminalWrite`、`terminalResize`、`terminalClear`、`terminalClose` 需要 `terminal:operate`。会话按 `(threadId, terminalId)` 隔离；`Manager.ts:2986-3047` 等初始化逻辑和 `streamSession` 均在对应线程锁/会话键下处理。`stateDir` 由服务端设为 `0700`，历史不通过独立文件下载接口暴露。 |
| 删除时机 | `Manager.ts:4988-5039` 的 `clear`：丢弃未处理的清屏前输出但延续解析器状态，清空内存历史，推进 `sessionGeneration`，立即把空历史写入日志，并向订阅者发 `cleared`；正在运行的进程继续存在。`Manager.ts:3801-3855` 的 `closeSession`：停止进程，先把最终历史 `persistHistory` 并 `flushPersist`，标记关闭并阻止迟到写入，再发 `closed`；只有 `deleteHistoryOnClose` 为真时才 flush 后删除历史文件。上游 Web 关闭终端时传 `deleteHistory: true`（`T/apps/web/src/components/terminal/useThreadTerminalActions.ts:122-133`），因此正常关闭即删历史；不传则保留日志供后续重开读取。`T/apps/server/src/orchestration-v2/ResourceCleanupService.ts:71-79`、`EffectWorker.ts:664-670` 在归档/删除线程及项目删除的清理中调用 `terminals.close({ threadId, deleteHistory: true })`；`ThreadLaunchService.ts:1342-1350` 取消启动脚本终端时也显式删除。 |
| 已退出与上下文变化 | `Manager.ts:4188-4212`：已有会话的启动上下文（cwd/env/worktree）变化，或对已退出/错误会话重新打开时，清空内存历史、重置代次并立即把空历史落盘；仅当会话已被淘汰或服务重启导致内存无记录时，才从磁盘读回历史。`evictInactiveSessionsIfNeeded`（`Manager.ts:3304-3341`）只从内存淘汰不活跃会话，不删除磁盘日志。 |

上游测试入口（行为基准，本次未运行）：
- `T/apps/server/src/terminal/Manager.test.ts:1697`（落盘与附加历史预算）、`:1722`（持续输出时清屏保存）、`:1753`（增量追加、写/重命名失败回退、重启读取）、`:1886-2005`（查询剥离、跨块控制序列、长 OSC/DCS）、`:2007`（超长线程/终端 ID 文件名）、`:2867`（淘汰会话的待写历史在线程级删除前排空）。
- `T/apps/server/src/terminal/Manager.clear.test.ts`（清屏时排队标题/OSC/CSI/退出状态）；`Manager.test.ts:1080-1160`（同进程关闭标记、已退出/淘汰会话保持停止、服务端未知 ID 重建）。
- `T/apps/server/src/terminal/OutputProtocol.test.ts`（有界快照与溢出重同步）；`T/apps/server/src/auth/RpcAuthorization.test.ts`（终端作用域）；`T/apps/server/src/orchestration-v2/runtimeLayer.test.ts:700`（归档/删除线程/删除项目清理）。

## 2. 本地真实终端生命周期与对照

本地相关源码：`C/crates/cgear-workspace/src/pty.rs`、`C/crates/cgear-server/src/workspace_api.rs:1497-1594`、`C/crates/cgear-server/src/http_ws.rs:931-986,1480-1535`、`C/crates/cgear-server/src/auth.rs:171-210`、`C/crates/cgear-server/src/main.rs:213-230`、`C/src/runtime/supervisor.ts:557-615,964-985,1051-1058`、`C/src/runtime/registry.ts:2354-2425`、`C/src/runtime/environmentStore.ts:819-885`、`C/src/runtime/terminalHistory.ts`、`C/src/ui/TerminalTab.tsx:605-782,1346-1370,1712-1758,2423-2427`。

| 主题 | 本地现状 | 与上游差距 |
| --- | --- | --- |
| 历史落盘 | `pty.rs:21` 只有 `PTY_RING_BUFFER_BYTES = 256 * 1024` 的内存环形缓冲；`SessionState` 只有 `generation`、`running`、`exit_code`、尺寸、`prefix`、`ring`、`sequence`（`pty.rs:35-49`）。`PtyManager::new()` 创建空 `HashMap`（`pty.rs:314-322`），`AppState` 在 `http_ws.rs:116` 每次启动都重新创建空管理器。`schema.sql` 无终端表，`main.rs` 的 `data_dir`/`cgear.db` 也未接线到终端日志。服务重启后所有终端记录、退出码与历史全部消失。 | 完全没有磁盘持久化、元数据索引、有界日志文件、跨重启读取/裁剪/原子替换，也没有退出/关闭时的 flush。 |
| 控制序列 | `pty.rs:88-109` 的 `advance` 仅维护 `Option<TerminalContinuation>` 的 ESC/CSI/OSC/StringControl/Intermediate 五种 ASCII 状态；`push_ring`（`pty.rs:111-118`）在淘汰及缩小时折叠被丢弃字节推进状态；`snapshot`（`pty.rs:198-235`）在截断点非普通文本时返回 `continuation`。客户端 `src/runtime/terminalHistory.ts` 镜像同一套 ASCII 状态，解析器在 `environmentStore.ts:830-856` 最多保留 256 KiB。 | 未做上游式查询剥离与 C0/C1/高代理项/CSI 内嵌控制处理；没有把“未完成序列”与“尾部截断点状态”分解到 `historySequenceState` 的完整语义；没有 `neutralizeInheritedHistory` 的备用屏幕/模式重置。若直接把现有环形输出写入磁盘并在重启后重放，会保留查询序列并可能遗留旧终端模式。 |
| 恢复发现 | 服务端 `get_terminals` 只返回内存 `list_sessions`（`workspace_api.rs:1515-1524`）。重连时 `supervisor.ts:557-565` 用旧游标重新发送 `terminalAttach`/`terminalObserve`；`http_ws.rs:931-967` 先检查 `list_sessions` 是否包含该 ID，服务重启后不存在则返回 `terminal_not_found`。前端 `TerminalTab.loadTerminals`（`src/ui/TerminalTab.tsx:605-665`）在重连/切换后拉取列表，把持久化布局中缺失的 ID 从布局移除、清空对应缓冲并设置 `lostTerminals`，显示“server restart or closure can remove history”提示（`TerminalTab.tsx:2423-2427`）。布局只持久化 ID/分栏，不持久化输出。WS/HTTP 协议没有“客户端带启动参数按 ID 重开”的路径；创建终端由服务端生成 ID（`workspace_api.rs:1497-1513`），显式重启接口只接受当前仍存在的已退出会话（`workspace_api.rs:1549-1565`）。 | 上游重启后可凭客户端保存的 ID 加 `cwd` 重新启动并读回日志；本地重启后列表为空，客户端只能提示丢失并让用户新建全新终端。若只加落盘不改发现，文件永远不会被读回；若想保留当前“不自动启动新 shell”的 A73 行为，需要本地化的恢复入口。 |
| 权限隔离 | `get_terminals` 要求 `TerminalRead`；WS `TerminalAttach` 要求 `OrchestrationOperate`，`TerminalObserve` 要求 `TerminalRead`；WS 输入/缩放及 HTTP clear/restart/DELETE 均要求 `OrchestrationOperate`；`owned_terminal_id`（`workspace_api.rs:1526-1543`）校验线程存在且终端属于该线程。`AuthScope::TerminalRead` 可通过 `--read-only-with-terminals` 单独授予，只读邀请不能写入/清屏/重启/删除。WS 输入/缩放帧仅带 `terminalId` 与 `sessionGeneration`，不带 `threadId`，依赖环境作用域、服务端生成 ID 与代次校验；HTTP 变更路由额外校验线程归属。本地 `run_serve` 仅普通 `create_dir_all(data_dir)`，没有显式 `0700`；当前没有终端历史文件可泄露。 | 上游使用独立的 `terminal:operate`，本地保留 Direct-IP 现有 `orchestration:operate` 映射，不应在本专项拆 scope。若新增落盘，必须补上目录/文件仅属主权限和线程归属校验，避免历史绕过现有接口权限或跨线程/跨环境泄漏。 |
| 删除时机 | `clear_history`（`pty.rs:544-553`）只清空内存 ring、推进 `prefix` 与代次并发送 `Replaced`；`clear` HTTP 接口（`workspace_api.rs:1566-1578`）不写盘。`close_session`（`pty.rs:627-650`）从 `sessions` 移除并终止子进程组，幂等且无磁盘清理；DELETE 接口直接用代次调用它（`workspace_api.rs:1579-1593`）。`restart_exited`（`pty.rs:349-364`）为同一 ID 创建全新空 ring 和新代次，不保留旧历史。`PtyManager` 不淘汰不活跃会话，退出后的会话一直留在内存直到显式关闭。服务端 `ThreadDelete`/`ThreadArchive`/项目删除只关闭 provider 会话（`crates/cgear-core/src/orchestrator.rs:5877-5948` 等），没有调用 `pty_manager` 的线程清理；当前仅 `workspace_api.rs`/`http_ws.rs`/`handoff.rs` 使用 `pty_manager`。 | 缺少：清屏时覆盖日志；关闭时删除日志与元数据并阻止迟到写入；重启时清空旧历史落盘；上下文变化/线程归档、删除、项目删除时清理全部终端及日志。若只加落盘，删除线程或归档线程会留下明文日志；状态机也没有“已退出但可恢复”的磁盘记录。 |

## 3. 最小实现建议（保持 Direct-IP 与当前契约）

以下为后续独立实现批的最小边界，不需要在本批修改共享契约、`schema.sql` 或 `src/runtime/*`：

1. **单一持久化根与文件布局**
   - 在服务启动装配 `PtyManager` 时注入来自真实 `data_dir` 的历史根目录（例如 `<data_dir>/terminal-history`），不要使用 `worktrees_root`（默认是临时目录）。目录 `0700`，文件 `0600` 或受控 umask；路径不使用客户端可控字符串直接拼接，采用 `base64url` 或 SHA-256 的单一规范命名，长 ID 走哈希，**不复制**上游旧文件名迁移/别名逻辑。
   - 每个终端一个日志文件加一个小型元数据边车（线程 ID、终端 ID、cwd、shell、行列、创建/更新时间、最后退出码、尺寸/预算信息）。也可用每终端 JSON 索引，保持单格式、原子写入；不新增数据库表。
2. **有界追加与原子压缩**
   - 在输出事件路径内按上限（至少覆盖当前 256 KiB 快照预算；若要提高上限，客户端仍以 `maxHistoryBytes` 裁剪）追加经过清洗的可见文本，按 `(threadId, terminalId)` 串行合并且防抖；改用上游式 cursor + append/fallback 全量快照语义，失败后从完整快照重试。
   - 读取时只读尾部预算，扫描被跳过前缀的解析器状态、跳过 UTF-8 续字节并丢弃截断序列余部；超限时使用同目录临时文件加 `rename` 原子替换。部分写入、进程崩溃或文件末字节截断不得导致重复/越界字节进入客户端缓冲。
   - 在退出、清屏、关闭、重启、上下文变化、线程清理和服务优雅关闭时 flush；持久化失败只告警，不得中断 PTY 输出或影响现有 attach 流。
3. **控制序列与冷重放**
   - 复用或扩展当前 Rust 状态机，至少与上游 `sanitizeTerminalHistoryChunk` 对齐查询剥离（DA/DSR/DECRQM/XTVERSION/Kitty 查询、OSC 颜色/调色板查询、DCS DECRQSS/XTGETTCAP）以及未完成 OSC/DCS/CSI/字符串跨分块状态；在环形淘汰、历史文件裁剪和快照裁剪三处共用同一状态推进逻辑，并把状态带到 `continuation`/对应的内部状态字段。
   - 本地现有线上字段 `TerminalContinuation` 只有五种 ASCII 状态。最小实现可先保证这些状态与 UTF-8 边界正确，并额外在服务内部保留未完成序列；若完整复刻上游 C1/CSI 内嵌控制语义确需扩展线上状态，应单列兼容旧状态机的契约变更，不在本专项偷加旧版本协商。
   - 从磁盘读回历史送入新会话时，按上游 `neutralizeInheritedHistory` 预留重置字节并附加重置序列（退出备用屏幕、关闭鼠标/括号粘贴/Kitty 模式、恢复光标），避免旧模式污染新 shell。
4. **服务重启后的恢复发现（不改线上契约的本地路径）**
   - 启动时或首次按线程查询时索引磁盘元数据，把日志存在且线程仍存在的终端恢复为 **非运行态（exited/restored）** 内存条目，分配新的 `sessionGeneration`，保留原 `terminalId`、cwd、shell、尺寸与历史；`GET /terminals` 随现有 `list_sessions` 返回该条目，因此 `TerminalTab.loadTerminals` 不会再把布局判为丢失。
   - `terminalAttach`/`terminalObserve` 对该条目返回带新代次的完整替换快照（含历史与 `continuation`），不启动进程；旧代次输入/缩放/清屏/重启请求必须被拒绝。`terminalInput`、`resize` 在恢复的 exited 条目上维持不可用；`restart` 确认后沿用现有 `POST /terminals/{id}/restart` 启动新 shell、换新代次，并按当前本地的“重启为空历史”语义清空日志。这样保留 A73 当前“不自动重启 shell、需要用户明确重启”的行为，不跟随上游 attach 自动启动新 shell。
   - 没有元数据/日志的旧 ID 仍走现有缺失分支与提示；不要凭 `terminalId` 猜测 cwd 或自动创建。
5. **权限与线程归属**
   - 保持现有 Direct-IP 作用域：列表/观察 `terminal:read`，attach 与全部变更 `orchestration:operate`；不增加读取终端文件的独立 HTTP 接口。恢复条目继续校验线程存在与线程归属；`terminal:read` 观察者只读历史，不能触发重启/清屏/删除。
   - 客户端失去相应作用域时保持现有 `clearTerminalBuffer`/撤下快照行为，观察者不能因恢复出历史而获得写入或改变尺寸能力；服务端不把历史放进 `list_sessions` 的摘要字段，只在授权后的 attach/observe 快照发送。
6. **删除与保留时机**
   - `clear`：清空内存并覆盖/截断日志为空，保留元数据与进程，推进代次并发送权威空替换快照；不能让旧文件尾部在下次重启复活。
   - `DELETE`/关闭：先停进程并 flush，再在锁内标记关闭、阻止迟到写入，删除日志与元数据后返回；`restart` 清空旧历史；启动上下文变化或已退出条目重开时按上游做法清空并落盘为空。
   - 在线程归档、线程删除、项目删除（含子线程）时，从服务端生命周期钩子同步关闭该线程全部 PTY 并删历史；不能只依赖数据库级联删除。服务启动后在打开历史索引前对账数据库：线程已不存在的孤儿日志应清理或忽略，避免删掉的线程历史再次出现。若增加不活跃会话内存淘汰，只淘汰内存条目，不删除磁盘日志。

## 4. 验证入口与建议新增测试

现有本地入口（后续改动时运行；本记录未运行 Rust/业务套件）：
- `cargo test --offline -p cgear-workspace --lib pty -- --test-threads=1`：`pty.rs` 内 UTF-8、续传、清屏和预算单测。
- `cargo test --offline -p cgear-workspace --test workspace_integration pty_session_runs_shell_and_replays_buffered_output_after_reattach -- --test-threads=1`：真实 `/bin/sh` 的创建、重连、清屏、尺寸、代次拒绝和关闭幂等。
- `cargo test --offline -p cgear-server --test peer_handoff_integration phase2_workspace_vcs_checkpoint_fs_and_pty -- --test-threads=1`：WS attach/observe/输入/输出/清屏/重启/删除与只读作用域 HTTP 拒绝。
- `cargo test --offline -p cgear-server --test a18_access_control_integration -- --test-threads=1`：越权与邀请作用域收窄。
- `nsh test src/ui/terminalTab.test.tsx`：重连后缺失会话提示与新建、观察者降权、历史代次替换等；`nsh test src/runtime/connectionRecovery.test.ts src/runtime/rePair.test.ts`：断线重订阅游标与重配权限。

建议为跨服务重启历史实现新增的最小定向测试：
- 工作区单测：有界文件读取/压缩、UTF-8 与未完成控制序列跨截断、查询剥离、写失败回退、超长/碰撞 ID、清屏/关闭/重启删除或清空、重启后新代次与旧代次拒绝。
- 服务端集成（临时 `data_dir`、随机回环端口、假或真实 `/bin/sh`）：服务 A 输出带标记内容并退出/关闭后以同一 `data_dir` 启动服务 B；`GET /terminals` 列出恢复的非运行条目；`terminalObserve`（`terminal:read`）收到一次替换快照与历史、不能写入或重启；`terminalAttach`（`orchestration:operate`）收到相同历史；`restart` 后新代次启动且历史为空；`DELETE`、清屏、线程归档/删除和项目删除后磁盘文件消失；旧代次输入/缩放被拒绝；重启后无日志的旧 ID 仍显示缺失提示；验证历史目录/文件权限与线程隔离。
- NSH 无头 UI 测试：模拟服务重启后列表包含恢复的 exited 条目时不再显示 `terminal-history-lost`，保留分栏并展示历史；仍为空的列表保持现有丢失提示；观察者只见历史、控件禁用；清屏/重启后旧快照撤下。
- 控制序列测试：构造跨历史尾部/前端的 CSI、OSC、DCS、字符串控制、C0/C1、代理对与查询序列，确认重放不产生查询应答、不残留备用屏幕/鼠标/括号粘贴模式。

## 5. 数据保留风险

1. **敏感内容长期落盘**：终端历史可能包含命令输出、令牌、路径、环境信息和私密文件内容。上游仅靠 `stateDir 0700` 与进程 umask 保护明文文件；本地若新增落盘必须显式限制目录/文件权限，避免进入静态资源目录、备份外泄或被其他本机用户读取。
2. **删除时机不一致造成泄漏或误删**：当前关闭/删除只影响内存，若改为落盘但未在关闭、线程归档/删除、项目删除时同步清理，会留下孤儿明文日志；若重启后重新出现已关闭终端，违背当前 UI“Close … clears its history”的承诺。异步写队列、清屏与删除竞态还可能让迟到写入重新生成已删除文件，必须在同一会话键下排空并设关闭标记。
3. **重启恢复与“清空”语义混淆**：上游在服务端重启后 attach 会用同一 ID 自动起新 shell 并带旧历史；本地当前明确要求用户确认重启，且重启后为空历史。若实现时把磁盘历史无条件带过显式重启，会改变现有 A73 行为；若不清屏/重启删除日志，旧敏感输出会在用户以为已清空后重新出现。
4. **损坏、丢失与截断**：崩溃时最后一次防抖写可能丢失几百毫秒输出；写入中途失败或磁盘满可能留下半截 UTF-8/控制序列；没有游标/代次校验会把旧文件内容与旧会话缓冲拼接。需要原子替换、UTF-8/控制序列边界裁剪、写失败全量回退，并明确可接受的丢失窗口。
5. **控制序列重放副作用**：未清洗历史中的 OSC/CSI/DCS 查询在恢复时可能触发客户端向新 shell 注入应答或改变终端模式；必须剥离查询并重置备用屏幕、鼠标、括号粘贴、键盘协议和光标，否则恢复的不是纯历史。
6. **权限面扩大与无配额积累**：`terminal:read` 是环境级权限，持有该权限的只读设备可观察该环境所有线程的终端；持久化会让历史在服务重启后仍可被其读取。每个终端文件与元数据若无上限/总量配额/过期清理会随长期使用不断增长；线程删除未级联清理时尤其如此。客户端本地布局持久化也应继续只保存 ID/尺寸，不把终端输出写入浏览器存储。

## 6. 本批文档验证结果

仅运行文档与相关结构检查，不运行业务套件，不使用真实服务、配置或数据库：

| 检查 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `nsh test src/ui/terminalTab.test.tsx`（受影响的相关定向 UI 测试；文档未改业务代码） | 通过：**18 passed, 0 failed**（17.1s） |
| `git diff --check` | 通过（暂存后校验） |

未运行 Rust/全量业务测试、Web 打包、真实 PTY、Chromium 或线上服务验证；本批仅改文档。

## 7. 2026-12-24 重放时抑制旧设备查询

对照同一上游版本 `apps/server/src/terminal/Manager.ts:1506–1559` 与 `ThreadTerminalDrawer.tsx:177–187`。本地将过滤放在 `planTerminalOutputSync` 的重置分支。仅处理送入模拟器的文本，保留原始输出长度、序号与实时增量。常见 7 位 ESC 形式的 CSI 设备状态、光标报告、设备属性、模式与键盘查询、OSC 颜色报告和 DCS 能力查询会被移除，保留退格、换行、颜色设置、光标恢复和未闭合序列。没有增加终端落盘，也未实现完整 C1 及跨服务冷启动解析。

旧无头夹具在回放 ESC [ 6 n 时实际向输入接口写入光标位置。新增测试验证旧查询静默、实时查询一次响应。真实 PTY 在隔离 Chromium 执行光标查询，跨 390px 布局切换前、实时输出后、窗格重挂载后的累计响应分别为 0、1、1。NSH 类型检查、678 项测试与 Web 打包通过。

主线隔离 Chromium 复跑通过 148 项。首轮在跨页批注恢复等待时超时，后续专项跟进写入时序。

## 2026-12-24 归档与删除后的会话清理

本节更新上文基线中的清理缺口。对照 T3 `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/Orchestrator.ts:7075`、`EffectWorker.ts:664`、`ResourceCleanupService.ts:75`。C-Gear 的 PTY 和回放环只存在于宿主进程内，清理不需要跨进程投递。

- 项目删除时，编排器在 SQLite 级联删除前收集所属线程。首次接受并提交归档、线程删除或项目删除命令后，在释放命令锁之前移除对应 PTY，通知订阅者，向运行中的 shell 发出关闭信号。等待退出和必要时强制终止在后台执行。命令回执不保证所有进程都已退出。
- 创建时在会话表锁内复查线程。已归档线程返回 HTTP 409。取消归档不会自动重建 shell。已删除终端的旧代次无法再次附加。
- 客户端按已接受的线程投影撤订并清理回放缓存，包括已关闭面板的缓存。撤订后忽略迟到输出。已经复制到其他位置的摘录不在清理范围内。

隔离验证使用 `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1`。新增 `terminal_cleanup_follows_committed_owner_lifecycle` 使用临时数据库、两个工作树和真实 /bin/sh，验证多终端清理、进程退出、兄弟线程不受影响、归档后拒绝新建、取消归档后同命令重放和命令 ID 冲突，以及线程删除和项目级联删除。`src/runtime/ws-fake.test.ts` 验证过期归档、撤订、已卸载面板缓存和迟到输出。未验证极端并发下的调度顺序，未启用历史落盘。

集成回归通过。Rust 工作区 444 项通过，2 项默认忽略。NSH 类型检查与 678 项测试通过。Web 临时打包后，隔离 Chromium `--approval` 的 149 项检查通过，覆盖终端查询回放、只读观察、清屏与重启。归档和删除由上述服务端和模拟 WS 测试覆盖。
