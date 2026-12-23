# A22 交接权限上限继承与受限来源约束

- **日期**：2026-12-23
- **上游参考提交**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **独立分支 `1c75b5e` 的实现范围**：
  - `crates/cgear-core/src/orchestrator.rs`（`offer_handoff`、`adopt_handoff`、`validate_handoff_receive`、`adopt_handoff_with_authority` 及辅助函数）
  - `crates/cgear-server/src/handoff.rs`（`post_handoff_start`、`post_peer_handoff_receive` 及辅助函数）
  - `crates/cgear-core/tests/a22_handoff_fencing.rs`
  - `crates/cgear-server/tests/a22_handoff_integration.rs`
- **未改动范围**：`crates/cgear-contracts`、`schema.sql`、`crates/cgear-server/src/peer.rs`、`crates/cgear-server/src/http_ws.rs`、`crates/cgear-server/tests/peer_handoff_integration.rs`、`src/`

## 1. 上游参考核对（`t3code@739704f1`）

| 上游位置 | 行为 |
| --- | --- |
| `packages/contracts/src/orchestrationV2.ts:130-143` (`OrchestrationV2LinkOrigin`, `linkOriginIsFenced`) | `linkOriginIsFenced(origin)` 为 `origin.access !== "full-access" && origin.adopted !== true`；缺失 `access` 或未显式接管的来源保持受限（fenced）。 |
| `apps/server/src/peer/handoff/ThreadHandoff.ts:340-352` (`modeWithinLink`) | 发起交接时，把线程 `runtimeMode` 压低至目标链路允许的上限（不会超出链路授权）。 |
| `apps/server/src/peer/handoff/ThreadHandoff.ts:1222-1224`, `:1278-1280` (`propose`, `start`) | 若 `thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)`，直接拒绝再次交接（`STILL_FENCED`: `"This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."`），避免通过更宽链路甩掉来源限制，且不改变原 `handoff` 状态。 |
| `apps/server/src/mcp/toolkits/project/handlers.ts:780-873` (`t3_thread_import`) | 接收端按链路会话推导 `linkOrigin` 和 `runtimeMode`；受限链路导入的线程带 `fenced = true` 标记落地。 |
| `apps/server/src/peer/handoff/ThreadHandoff.test.ts:1066-1145` | 受限链路交接到达目标端后保持受限直至目标用户执行 `thread.link-origin.adopt`；受限线程尝试转交到 `full-access` 链路会被拒绝且保持原状态。 |
| `apps/server/src/orchestration-v2/Orchestrator.ts:12137-12174` (`dispatchThreadLinkOriginAdopt`) | 用户显式接管后仅将 `linkOrigin.adopted` 置为 `true`（本批未实现，需新共享契约/命令/路由）。 |

## 2. 本批修复前缺口

1. `offer_handoff` 未检查 `thread.link_origin.fenced`：已受限的线程可被继续交接到更宽链路，直接丢失来源限制。
2. `post_handoff_start` 忽略调用者 `session.max_runtime_mode`，且导出 `thread_shell.runtime_mode` 时未按 `link.max_runtime_mode` 和调用者权限上限收敛（缺 `modeWithinLink`）。
3. `post_peer_handoff_receive` 丢弃了 `authenticate_with_scope` 返回的 `AuthenticatedSession`，`adopt_handoff` 直接信任请求体中的 `payload.thread.link_origin`：
   - 远端可发送 `linkOrigin: null` 或伪造其他 peer 的 `linkId` 与 `fenced: false`；
   - 未结合目标端 `auth_sessions.max_runtime_mode`（及可选 `X-CGEAR-Mode-Limit` 收窄头）和宿主 `host_max_runtime_mode` 推导受限标记；
   - 未校验活跃交接记录的 `target_environment_id` 是否等于本机环境 ID；
   - 受限 peer 可在 `adopt_handoff` 覆盖本机未曾交接出去的现有线程（甚至在校验前就执行了 `vcs::apply_handoff_bundle`）；
   - 受限 peer 可探测/重放其他来源已采纳的 `handoff_id`。

## 3. 本批实现行为

### 3.1 来源端（`offer_handoff` / `post_handoff_start`）

- `offer_handoff` 在事务内检查 `thread.link_origin.as_ref().is_some_and(|o| o.fenced)`；为 `true` 时直接返回上游对齐错误 `"This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."`，保持 `thread.handoff` 原状。
- `post_handoff_start` 将该拒绝映射为 HTTP `403 Forbidden`（错误码 `handoff_origin_fenced`）。
- `post_handoff_start` 构造导出载荷时，执行：
  `thread_shell.runtime_mode = narrow_runtime_mode(thread_shell.runtime_mode, narrow_runtime_mode(link.max_runtime_mode, session.max_runtime_mode))`
  保证发往对端的 `runtimeMode` 不会超过线程原有值、链路上限与调用会话上限三者最小值。

### 3.2 接收端（`post_peer_handoff_receive` / `validate_handoff_receive` / `adopt_handoff_with_authority`）

- **基于受信任会话推导 `LinkOrigin`（不信任线缆载荷）**：
  - `effective_ceiling` = `narrow_runtime_mode(session.max_runtime_mode, optional X-CGEAR-Mode-Limit)`（无效头值返回 `400 Bad Request`；头只能收窄不能扩大）；进入 `Orchestrator` 后再与 `self.config.host_max_runtime_mode` 取最小。
  - `link_id` 强制绑定到服务端已验证的 `session:{session.session_id}`，防止不同 peer 伪造其他链接的 `linkId` 绕过 `check_link_origin_for_thread`。
  - `source_environment_id` 取载荷 `handoff.source_environment_id`（空或缺失时回退为 `session:{session.session_id}`）；由于 `link_id` 已绑定到服务端会话 ID，即便对端伪报 `source_environment_id` 也无法匹配其他会话的 `LinkOrigin`。
  - 区分**调用方受限**（`caller_is_fenced` = `effective_ceiling != FullAccess || caller_origin.fenced`）与**结果线程受限**（`effective_origin.fenced` = `caller_is_fenced || payload.thread.link_origin.fenced`）：
    - 调用方为 `FullAccess` 时，允许幂等读取已采纳记录，但若载荷本身带 `fenced: true`，新落地线程仍保留 `fenced: true`（不会剥离上游限制）。
    - 调用方受限时，强制打上 `fenced: true`；拒绝跨来源重放已采纳 `handoff_id`。
- **目标环境绑定校验**：
  - 若 `payload.thread.handoff` 状态为 `offered` / `transferring` / `released`，必须满足 `target_environment_id == local_env`，否则返回 `403 Forbidden`（`handoff_target_mismatch`）。
- **现有线程保护（回交场景）**：
  - 既有线程若本身 `link_origin.fenced == true`，跨来源受限调用被拒绝；且即使经 `FullAccess` 回交也**绝不清除**既有 `fenced` 标记。
  - 受限调用方仅允许回交到本机状态为 `released` 且 `target_environment_id == source_env` 的线程；尝试覆盖本机未交接线程或其他目标的 `released` 线程均被拒绝（`403 handoff_origin_fenced`）。
  - 回交成功时，`existing.runtime_mode` 收窄至 `narrow_runtime_mode(existing.runtime_mode, effective_ceiling)`（绝不扩大权限），若原线程未受限但本次调用受限，则打上 `fenced: true`。
- **新落地线程权限**：
  - 保持既有更严格约束：`runtime_mode = RuntimeMode::ApprovalRequired`，不会自动执行，也不会扩大权限。
- **先校验后落盘**：
  - `post_peer_handoff_receive` 在调用 `vcs::apply_handoff_bundle` 之前先执行 `validate_handoff_receive`，被拒绝请求不会在磁盘创建 git worktree。
- **保持 Direct-IP 与既有签名兼容**：
  - `adopt_handoff(payload, adopted_workspace)` 保留并委托给 `adopt_handoff_with_authority(..., host_max_runtime_mode, None)`，未修改 `cgear-contracts`、`schema.sql` 或 `peer.rs`。

## 4. 分支初测记录（集成修正见第 5 节）

所有命令均在隔离临时目录/内存 SQLite 与本地回环 `127.0.0.1:0` 上运行，未访问外部网络或线上服务/DB：

- `cargo test --offline -p cgear-core --test a22_handoff_fencing -- --test-threads=1` — **3 passed**
- `cargo test --offline -p cgear-core thread_handoff -- --test-threads=1` — **1 passed**（`p2b_state_machines::thread_handoff_state_machine_and_handback`）
- `cargo test --offline -p cgear-server --test a22_handoff_integration -- --test-threads=1` — **3 passed**
- `cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` — **1 passed, 1 failed（预期行为变更，需协调者决定测试更新）**：
  - `phase2_workspace_vcs_checkpoint_fs_and_pty` — **ok**
  - `phase3_peer_link_fencing_relay_delegation_and_handoff` — 在 `crates/cgear-server/tests/peer_handoff_integration.rs:1136` 返回 `HTTP 403 handoff_origin_fenced`（`"This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."`）。原因是该旧用例先用 `RuntimeMode::AutoAcceptEdits` 的受限链路 `A -> B` 交接，在 A22 生效后 B 正确将该线程标记为 `fenced: true`；随后用例在未显式接管的情况下直接发起 `B -> A` 回交，被上游规则正确拒绝。因本批限定不改旧集成测试，保留原状并在此记录。

## 5. 2026-12-23 集成修订

对照 `739704f1` 的 `dispatchThreadLinkOriginAdopt` 和 `ThreadHandoffBanner.tsx`。区分接收数据完成（handoff 状态 adopted）和本机用户主动接管（linkOrigin.fenced 变为 false）。未接管前，受限线程再次交接返回 403。

- `POST /api/threads/{thread_id}/handoff/adopt` 接受 `{"linkId":"…"}`，要求当前会话具备 orchestration:operate、access:write 和 full-access，且请求未进一步收窄权限。无须新建 peer 链接。主机运行权限上限仍然有效。
- 服务端在命令锁和一次写入事务内核对来源及交接状态。任务仍运行、存在待处理请求或来源改变时拒绝。成功仅清除 fenced，保留来源、原运行模式和工作区，发布 ThreadUpdated，重复确认不产生第二次写入。沿用现有 LinkOrigin 字段，未新增 adopted 标记。
- 发送端传递链接与调用会话权限上限的较小值。对端明确拒绝时直接按 HTTP 状态分类，不依赖错误文本。结构化 403 已验证会将源端置为 Failed 并允许重试。网络结果未知时仍保留 Released。
- `peer_handoff_integration` 两项通过。回交场景保留原受限链接，先验证直接回交被拒、权限受限和来源不符被拒，再由本机用户两次确认并成功回交，核对原工作树。三个 `a22_handoff_integration` 和三个 `a22_handoff_fencing` 用例均通过。
- `cargo test --offline --workspace -- --test-threads=1` 通过 124 项。离线 release 构建后的隔离通用 API 检查通过 12 项，证据 `2026-12-23T10-20-20-289Z`。双实例回环测试未覆盖物理双机、真实 provider、跨设备网络故障。来源仍采用服务端会话 ID 绑定，长期 peer 身份持久化与等待回合结束的交接提案流程另行验收。

## 6. NSH 客户端与隔离 Web 验收

集成 `fcb42e2`，对照 `739704f1` 的 `apps/web/src/components/chat/ThreadHandoffBanner.tsx`。受限线程在聊天头部和交接对话框均可取消或确认接管。浏览器中点击线程标题未能打开菜单，因此另提供双箭头按钮直达交接对话框。客户端核对响应中的线程和来源，EnvironmentStore 更新列表和详情时不推进 WS 序号，也不改历史分页信息。

2026-12-23 运行 `nsh check`、`nsh test`（42 项通过）和 Web 打包。隔离 release 服务配合 Chromium 的 `drive.mjs --handoff` 通过 6 项，验证取消仍受限、接管前隐藏再次交接表单、确认后表单出现、来源和运行模式未变。证据目录 `2026-12-23T10-24-16-684Z`。同一 Web 包 `--composer` 通过 14 项，证据目录 `2026-12-23T10-23-59-051Z`。HTTP 与 WS 响应先后顺序的边界由单元测试覆盖。浏览器使用单个隔离实例，实际回交由双回环 Rust 测试验证。

## 2026-12-24 A22 / B41 并发交接

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 ThreadImportService.ts 第 131–239 行。C-Gear 交接保留线程 ID。接收端使用按线程与交接 ID 有序获取的 64 槽互斥锁，覆盖预检、工作树准备和落库。已开始的接收任务独立于 HTTP 连接。预检和事务复用同一回执校验，检查源和目标环境、线程、项目、受限来源。合法的本机全权限重试仍可读取原回执。未指定项目的回交沿用现有绑定。

两回环实例并发接收同一工作区包，得到相同回执，只新增一个工作树。改换项目、线程返回 409，再次重放保留本地新改动。a22_handoff_fencing 3 项、a22_handoff_integration 4 项、peer_handoff_integration 8 项通过。Chromium --handoff 6 项通过，证据 `2026-12-23T20-14-06-706Z-f7ea57fa-b5b2-4bc7-bafd-0aa1e84106d5`。锁限同一服务实例，未验证准备工作树后断电、物理双机与独立 MCP 导入。

## 2026-12-24 导入后首次投递

对照 T3 Code `739704f1` 的 `apps/server/src/orchestration-v2/ThreadImportService.ts` 与 `packages/contracts/src/orchestratorMcp.ts`。Direct-IP 交接继续保留线程 ID。首次接收和回交仅标记本次新增的历史条目，重复回执不追加。模型上下文从已保存的条目按序生成，最多 16,000 字节，区分用户、代理、系统和助手，忽略载荷中独立的 portable_context 字符串。分叉和切换模型服务已携带历史时只生成一份摘要。

`pending_import_items` 只存条目引用和对应的 StartTurn 出箱 ID。成功结算与清理在同一事务内执行。失败或跳过后下次可重新绑定。适配器已接收但服务在成功落盘前硬退出的窗口仍存在，不能保证外部模型恰好执行一次。

修复前假适配器只收到 RETRY。修复后临时 SQLite 重开、首次 open_session 失败、start_turn 拒绝、成功重试和回执重放连续通过。a22_handoff_fencing、a23_merge_fork_batch1、a50_transition_batch1、a22_handoff_integration、peer_handoff_integration 共 34 项通过。隔离 Chromium --handoff 6 项通过，证据 `2026-12-23T20-18-44-155Z-395df4cd-bc8a-47b7-b30b-c747334f4c8c`，浏览器覆盖接管权限。独立 MCP 导入、真实双机与真实供应商待验。
