# A18 配对授权防御性访问控制（第 1 批）

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）、本地基线 `2912dad` 与 [review-runtime.md](review-runtime.md#L18)（阶段 1，[delivery-matrix.md](delivery-matrix.md#L14)）。本批仅在 `crates/cgear-server/src/{auth,http_ws,settings_api}.rs` 与独立 Rust 测试 `crates/cgear-server/tests/a18_access_control_integration.rs` 内落实防御性访问控制；未修改协议（`cgear-contracts` / `src/contracts.ts`）、数据库 schema、跨组接口、路线图或 `main.rs`。

## 上游对照与问题核实

- `T/packages/contracts/src/clientRpcPermissions.ts`：`CLIENT_GUARDED_RPC_SCOPES` 与 `clientRpcRequiredScopes`（第 142 行：`Handing out access takes holding it`——签发凭据不得超出调用方自身权限）。
- `T/apps/server/src/auth/PairingGrantStore.ts`：`consume` 中对过期、已撤销、已消费邀请的原子校验与拒绝（未消耗原记录）。
- `T/apps/server/src/auth/EnvironmentAuth.ts`：错误码区分 `session_expired` 与 `session_revoked`，以及撤销后清理状态。
- `T/apps/server/src/auth/SessionStore.ts` 与 `T/apps/server/src/ws.ts`：`clientRemoved` 变更流在撤销/过期后及时通知并断开活跃 WebSocket。

在基线 `2912dad` 上核实到的具体缺口：

1. **邀请过期与签发边界**：
   - `settings_api.rs::post_invite` 允许 `ttlSecs = 0` 或超大值；`auth.rs::iso_after_secs` 在超大 `secs` 下直接执行 `Utc::now() + chrono::Duration::seconds(clamped)` 可能溢出/panic。
   - `auth.rs::is_expired` 在 RFC 3339 解析失败时退回字符串比较（`expires_at <= now`），损坏时间值可能 fail-open。
   - `settings_api.rs::post_invite` 始终写入 `default_scopes()`（全部 5 个 scopes），仅持有 `AccessWrite` 的受限会话可借邀请提权至 `OrchestrationRead`、`OrchestrationOperate` 与 `ProvidersManage`。
   - `settings_api.rs::post_invite` 未结合 `X-CGEAR-Mode-Limit` 收窄邀请的 `maxRuntimeMode`。
2. **已授权设备撤销后连接及时关闭**：
   - `settings_api.rs::delete_session` 撤销后不通知活跃连接，也不清理内存 `WsTicketStore` 中未消费的 ticket；既有 WS 最长滞留 500ms。
   - `http_ws.rs::ws_loop` 仅在 `DispatchCommand` 前检查会话状态；`Ping`、`SubscribeShell`、`SubscribeThread`、`TerminalAttach`、`TerminalInput`、`TerminalResize`、`SubscribePeerThread` 及出站队列 `out_rx` 均未在发送/执行前复核会话状态。
   - `http_ws.rs::ws_loop` 的 `tokio::select!` 未设 `biased;`，高吞吐消息可能推迟撤销关闭。
   - 升级阶段（`resolve_ws_session`）与 `ws_loop` 启动之间存在 TOCTOU 窗口。
3. **会话到期后一致拒绝后续操作**：
   - `resolve_ws_session` 的 WS ticket 路径复用布尔 `is_session_active`，将过期与撤销统一返回 `session_revoked`，与 bearer 路径（`token_expired` / `session_revoked`）不一致。
   - `WsTicketStore::mint_ws_ticket` 固定签发 60s 有效期，不按会话剩余有效期封顶，且未阻止对已过期会话缓存 ticket。
   - `ws_loop` 无会话到期定时器，过期后仅依赖 500ms 轮询。
   - `resolve_ws_session` 与 `get_attachment` 在显式携带无效 `Authorization` 头时可能回退至 `?ticket=` / `?token=` 查询参数。
   - `authenticate_bearer` 更新 `last_connected_at` 时未加 `AND revoked_at IS NULL`。

## 本批改动

1. **`crates/cgear-server/src/auth.rs`**
   - 新增 `MAX_INVITE_TTL_SECS`（30 天）；`iso_after_secs` 对输入做 `MAX_CHRONO_SECS` 封顶并使用 `try_seconds` + `checked_add_signed`，消除溢出/panic。
   - `is_expired` 在任一时间戳无法按 RFC 3339 解析时 fail-closed 返回 `true`。
   - 新增 `remaining_until_expiry` 供 WS ticket 封顶与 WS 到期定时器复用。
   - `exchange_invite` 在查库前拒绝空白邀请码（`InvalidInvite`）。
   - `authenticate_bearer` 的 `last_connected_at` 更新增加 `AND revoked_at IS NULL`。
   - 统一使用 `check_session_active`，区分会话不存在、已撤销、已过期与内部错误。
   - `WsTicketStore::try_mint_ws_ticket` 用一次墙钟采样计算到期时间，上限为会话剩余时长和 60 秒的较小值。过期不签发。`revoke_session_tickets` 清除目标会话未消费和过期票据。

2. **`crates/cgear-server/src/http_ws.rs`**
   - `AppState` 新增 `session_revocations: tokio::sync::broadcast::Sender<SessionId>`（在 `new_with_worktrees_root` 初始化）及 `notify_session_revoked`（清理 ticket 并广播撤销事件）。
   - `post_ws_ticket` 改用 `try_mint_ws_ticket`，会话刚过期时返回 `401 token_expired`。
   - `resolve_ws_session`：显式携带 `Authorization` 头时禁止回退至 `?ticket=`；ticket 路径改用 `check_session_active`，与 bearer 路径一致返回 `session_revoked` / `token_expired` / `invalid_token`。
   - `get_attachment`：显式携带 `Authorization` 头时禁止回退至 `?token=`。
   - `ws_loop`：
     - 进入循环前先订阅 `session_revocations` 再复核 `session_status`，消除升级到循环的 TOCTOU 竞态。
     - 增加会话到期定时器（封顶 24h，醒来复核并按需重装）。
     - `tokio::select!` 使用 `biased;`，优先响应撤销广播、`RecvError::Lagged` 复核、到期定时器与 500ms 兜底轮询（覆盖带外 DB 直接撤销）。
     - 在处理任意入站帧（含 `Ping`、`Message::Ping`、非法 JSON、`Subscribe*`、`DispatchCommand`、`Terminal*`、`SubscribePeerThread`）与发送任意出站帧前统一复核 `session_status`，失效即发送对应错误帧（`session_revoked` / `token_expired` / `invalid_token`）并以 close code `4001` 关闭连接。保留 `DispatchCommand` 的 `request_id` 字段。

3. **`crates/cgear-server/src/settings_api.rs`**
   - `delete_session` 在 `revoke_session` 返回 `Ok(true)` 后释放 DB 锁并调用 `state.notify_session_revoked(&session_id)`，立刻清理 ticket 并触发在线 WS 关闭。
   - `post_invite`：
     - 校验 `1 <= ttlSecs <= MAX_INVITE_TTL_SECS`，拒绝 `0`、负数及超界值（`400 Bad Request`）。
     - 复用 `crate::handoff::parse_optional_mode_limit` 收窄邀请的 `maxRuntimeMode` 上限。
     - 签发范围改为 `default_scopes()` 与 `session.scopes` 的交集，防止受限 `AccessWrite` 会话借邀请提权。
   - 完整保留 `put_settings` 与 `post_provider_refresh` 的 A52 权限边界（`ProvidersManage` + `require_path_admin` + 同锁读取/合并/校验/保存）。

4. **`crates/cgear-server/tests/a18_access_control_integration.rs`（新增）**
   - 全部使用隔离临时目录、临时 SQLite DB、回环随机端口与受控临时测试设备，未接触线上服务或 DB，无外部探测：
     - `invite_expiration_bounds_and_privilege_narrowing`：验证 `ttlSecs` 边界（`0` / `-1` / `> MAX_INVITE_TTL_SECS` 返回 `400`）、`create_invite(..., u64::MAX)` 不 panic、过期邀请返回 `InviteExpired` 且保持未消费、损坏 `expires_at` fail-closed 为 `InviteExpired`、空邀请码返回 `InvalidInvite`、已撤销邀请返回 `InviteRevoked`、有效邀请单次兑换后重放返回 `401 invite_consumed`；受限 `[AccessRead, AccessWrite]` + `X-CGEAR-Mode-Limit: approval-required` 签发的邀请无法提权至 `Orchestration*` / `ProvidersManage` 或更高运行模式。
     - `revocation_closes_live_ws_promptly_and_blocks_all_frames_and_tickets`：验证 `DELETE /api/sessions/{id}` 后 bearer 与 ticket 两条活跃 WS 均在 350ms 内收到 `error.code = "session_revoked"` 与 `close = (4001, "session_revoked")`、未消费 ticket 被清理且无法建连；带外 DB 撤销后 `ping` / `subscribeShell` / `terminalInput` / `terminalResize` / `dispatchCommand` 均立即返回 `session_revoked` 并以 `4001` 关闭，空闲连接也由兜底轮询关闭。
     - `expired_session_rejected_consistently_across_http_attachments_tickets_and_ws`：验证短 TTL 会话 ticket 的 `expiresAt` 不超过会话过期时刻、无效 `Authorization` 头不回退 `?ticket=` / `?token=`、在线 WS 到期时及时以 `(4001, "token_expired")` 关闭、预签发 ticket 在过期后 WS 升级返回 `401 token_expired`（重放返回 `invalid_ticket`）、过期会话在 `GET /api/providers`、`/api/projects`、`/api/settings`、`/api/sessions`、`POST /api/ws-ticket`、`/api/invites`、`DELETE /api/sessions/{id}`、`GET /api/attachments/{id}`（含 `?token=`）、`POST /api/providers/pi/refresh`、`POST /api/rpc/dispatch` 上一致返回 `401 token_expired`、损坏 `expires_at` 会话 fail-closed 为 `401 token_expired`、`GET /api/sessions` 不回显 token 或 `token_hash`。
     - `preserves_a52_provider_path_and_refresh_permission_boundaries`：验证 `[AccessRead, AccessWrite]` 可修改非 provider 设置（`200`）但修改 `piBin` 与刷新均返回 `403 forbidden`；全 scopes 但 `RuntimeMode::Auto`、`FullAccess` 但 `X-CGEAR-Mode-Limit: auto` 以及宿主机上限低于 `FullAccess` 修改 `piBin` 均返回 `403 provider_path_denied`；`FullAccess` 管理员可正常保存 `piBin`。

## 验证命令与结果

- `cargo test --offline -p cgear-server --test a18_access_control_integration -- --test-threads=1`：通过（4 passed; 0 failed; 3.06s）
- `cargo test --offline -p cgear-server --test a52_provider_settings_integration -- --test-threads=1`：通过（4 passed; 0 failed; 0.73s）
- `cargo test --offline -p cgear-server --test p5_settings_integration -- --test-threads=1`：通过（1 passed; 0 failed; 0.09s）
- `cargo test --offline -p cgear-server --test server_integration -- --test-threads=1`：通过（1 passed; 0 failed; 0.69s）
- `node scripts/check-repo.mjs`：通过（5 structural checks, 0 violations）

未执行项：未修改 NSH 前端或 `src/contracts.ts`，未运行 `nsh check` / `nsh test` / Web 打包；未运行全量工作区测试；未接触或重启线上服务与 DB。

## 未覆盖项与剩余依赖

- **逐操作细粒度权限表与会话权限热更新**：当前仍沿用既有 5 个 `AuthScope`；更细粒度的 RPC/HTTP/WS 方法权限矩阵、在线修改已配对会话 scopes 并实时推送，依赖协调者统一规划共享契约与 UI。
- **设备持有证明（DPoP / 重放保护）**：上游 `dpop.ts` 对应的设备密钥绑定与防重放需协议、客户端与数据库 schema 协同，未在本批改动。
- **邀请撤销与列表管理 API**：当前 DB 已有 `pairing_links.revoked_at` 且 `exchange_invite` 已拒绝已撤销邀请，但暂无列出/撤销未消费邀请的 HTTP API 与 UI。
- **跨进程/CLI 撤销即时推送**：`cgear revoke` 等独立进程写入 DB 后，在线 WS 仍依赖 500ms 兜底轮询与每帧复核（已阻断后续操作与出站泄漏，但非跨进程即时推送）。
- **出站流高吞吐场景专项压测与真实 PTY 注入测试**：本批验证了 DB 撤销后 `terminalInput`/`terminalResize` 帧被拒且关闭，未启动真实 PTY 进程对比终端输出缓冲在撤销瞬间的截断行为。

## 主线集成（2026-12-23）

HTTP 邀请上限取宿主机、调用会话和请求限制中的最低权限。CLI 和 HTTP 的邀请有效期均限 1 秒至 30 天，默认 600 秒。CLI 非法值退出码为 2。保留单一可失败的 WS 票据签发接口。完成 Rust 全工作区回归后，统一单次时间采样并单独复跑四项 A18 集成测试，全部通过。真实终端高吞吐撤销时序未测。

### 2026-12-23 集成复测

并发入站消息时曾收到撤销错误却丢失关闭码。发送关闭帧后最多等待对端 250 ms，期间不再派发任何消息。`revocation_closes` 连续复测 10 次通过，A18、A52 与 server_integration 共 9 项通过。
