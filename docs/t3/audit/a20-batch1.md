# A20 机器互联：配对身份核对与本地/远端会话注销生命周期（第 1 批）

## 2026-12-23 主线集成校正

对照 T3 `LinkedEnvironmentsSettings.tsx:777`，将移除结果纳入 Rust 与 TypeScript 的 `PeerLinkRemoveResult`。配对面板区分已确认注销与仅本地移除，对端未确认时提示手动撤销。仅用已记录的远端会话 ID，映射丢失时不猜测。已测隔离回环服务与 NSH 客户端结果解析，未在物理双机验证。

## 独立分支原始记录

以下保留集成前的验证范围与当时结论。

- 日期：2026-12-23
- 基线：`233e687`（独立工作树分支 `mmq/e8599399`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A20 机器互联
- 审计来源：[review-runtime.md](review-runtime.md#L20)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）
  - `T/apps/server/src/peer/PeerLinks.ts`（`probeTimeout`、`probe`、`linkWith` 禁止自连/重复地址覆盖与身份核对、`revokeAtPeer` 在发送令牌前再次确认 `environmentId`、`unlink` 本地先移除令牌并尽力注销对端且返回 `{ removed, endedThere }`）
  - `T/packages/contracts/src/peerLink.ts`（`PeerLinkRemoveResult`：`removed` 与可选 `endedThere`）

## 本批范围与文件边界

仅修改以下文件：
- `crates/cgear-core/src/peer_store.rs`
- `crates/cgear-server/src/peer.rs`
- `crates/cgear-core/tests/a20_peer_store.rs`（新增独立测试）
- `crates/cgear-server/tests/a20_peer_lifecycle_integration.rs`（新增独立测试）
- `docs/t3/audit/a20-batch1.md`（本记录）

未修改共享契约（`cgear-contracts` / `src/contracts.ts`）、`schema.sql`、`persistence/mod.rs`、`http_ws.rs`、`settings_api.rs`、`auth.rs`、`main.rs`、`src/` 或路线图/总览文档。

## 基线缺口核实

1. `peer.rs::pair_with_remote` 未在 `POST /api/pairing/exchange` 之前调用无凭据 `GET /api/environment` 核对目标身份与协议版本；自连或重复配对已链接环境会先消耗单次邀请码，再在 SQLite `idx_peer_links_active_environment` 冲突处失败并遗留对端会话。
2. `pair_with_remote` 丢弃了 `PairingExchangeResponse.session_id`，解除链接时无法精确指向本链接对应的远端会话。
3. `peer.rs::delete_peer_link` 仅在本地置 `revoked_at`，未清空本地 `peer_access_token`，也未尝试调用对端现有正式接口 `DELETE /api/sessions/{session_id}`，返回值仅 `{ "ok": true }`，无法表达远端是否已确认注销。
4. `pair_with_remote` 未校对 `exchange.environment.environment_id` 与探测结果一致，未校验 `session_id` 路径安全性；`extract_error_body` 按字节切片 `&trimmed[..500]` 存在多字节 UTF-8 截断 panic 风险。
5. `PeerStore::revoke_peer_link` 未清空已撤销链接的 `peer_access_token`，缺少按 `peer_environment_id` 查询活跃链接以及与链接绑定的远端会话 ID 持久化辅助方法。

## 本批改动

### 1. `crates/cgear-core/src/peer_store.rs`

保留全部既有公开方法签名不变，新增按链接隔离的辅助方法并收紧撤销清理：

- 在现有 `environment_meta` 键值表中使用 `peer_link_remote_session:<link_id>` 前缀保存 `exchange.session_id`（不改 `schema.sql`，随数据库事务原子提交并跨重启保留）。
- 新增 `insert_peer_link_with_remote_session`、`get_peer_link_remote_session`、`clear_peer_link_remote_session`、`get_active_peer_link_by_environment`。
- `insert_peer_link_with_remote_session` 拒绝空 `remote_session_id`，且在 `peer_links` 插入失败（如唯一索引冲突）时不写入 `environment_meta`。
- `revoke_peer_link` 在 `UPDATE peer_links ... WHERE id = ?2 AND revoked_at IS NULL` 中同步清空 `peer_access_token = ''`，并仅在确实撤销了该行时清理对应的 `peer_link_remote_session:<id>`，保留其他链接记录、令牌与远端会话映射。

### 2. `crates/cgear-server/src/peer.rs`

- 保留 `pair_with_remote` 公开函数签名（`main.rs` 无需改动）。
- 新增 `peer_get_environment`（无凭据 `GET /api/environment`，回环超时 3s、非回环超时 10s，校验非空 `environmentId`）。
- 新增主机名字符校验 `is_valid_peer_host`、`is_safe_session_id`（防路径注入）、`is_loopback_base_url`（基于 `IpAddr::is_loopback` 与 `localhost`）及 UTF-8 安全的 `extract_error_body`。
- 收紧 `pair_with_remote`：
  - 发送邀请码前先执行无凭据 `GET /api/environment`，校验 `protocolVersion == PROTOCOL_VERSION`。
  - 只读查库拦截自连（`environment_id == local_environment_id`）及已存在活跃链接（`get_active_peer_link_by_environment`），避免消耗单次邀请码且不影响既有链接。
  - `POST /api/pairing/exchange` 后校验 `sessionId`（非空且路径安全）、`accessToken`、`environmentId`、`protocolVersion` 与探测结果一致且非本机；若探测与交换之间身份变化，拒绝落盘且不再向失配端点回发令牌，并在错误中明确远端会话未能确认注销。
  - 在 SQLite 事务内调用 `insert_peer_link_with_remote_session` 原子落盘。
  - 若事务失败（如并发配对同一环境先赢下唯一索引），仅对本次失败尝试新签发的 `exchange.session_id` 调用 `revoke_remote_session` 做尽力清理，并在错误中准确反馈清理是否确认，不触碰胜出链接。
- 新增 `revoke_remote_session` 与 `RemoteRevocationOutcome`，升级 `delete_peer_link`：
  - 事务内原子认领撤销：读出 `(record, token, remote_session_id)` 并调用 `PeerStore::revoke_peer_link`（置 `revoked_at`、清空 `peer_access_token`、删除远端会话映射）；不存在返回 `404`，已撤销幂等返回 `{ "ok": true, "removed": false, "endedThere": false, "remoteStatus": "already_revoked" }`。
  - **释放 DB 锁后**再进行网络请求：
    - 若无已记录的 `remote_session_id`（如历史或直接 SQL 插入的行），**不调用** `GET /api/sessions` 猜测，也不发送令牌，直接返回 `endedThere: false, remoteStatus: "no_remote_session_id"`。
    - 若有 `remote_session_id` 与令牌，先无凭据 `GET /api/environment` 核对 `environmentId`；失配时**绝不发送 Bearer 令牌**，返回 `endedThere: false, remoteStatus: "identity_mismatch"`。
    - 身份一致后调用 `DELETE /api/sessions/{session_id}`：仅在 HTTP 2xx 且响应 JSON 含 `"ok": true` 时返回 `endedThere: true, remoteStatus: "revoked"`；对 `401`（`unauthorized`）、`403`（`forbidden`）、`404`（`not_found`）、其他状态或缺少 `"ok": true`（`remote_error`）、离线/超时（`unreachable`）均诚实返回 `endedThere: false` 与 `remoteError`。
  - 返回 JSON 保留 `"ok": true`，兼容现有 `src/runtime/rpcClient.ts::expectOk` 与既有集成测试。

### 3. 独立测试

- `crates/cgear-core/tests/a20_peer_store.rs`（2 项）：覆盖空会话 ID 拒绝、原子插入/查询/唯一索引冲突不污染映射、撤销清空令牌与映射且保留其他链接、撤销后可重新配对、按链接幂等清理。
- `crates/cgear-server/tests/a20_peer_lifecycle_integration.rs`（6 项，全隔离临时目录 + 回环端口 + mock HTTP peer，不接触线上服务或 DB）：
  - `pair_verifies_identity_and_unlink_revokes_only_link_session`：验证自连与活跃重复配对均不消耗邀请码、对端存在同 `device_label` 无关会话与管理员会话时仅注销本链接 `session_id`、本机其他链接保留、令牌已清空、二次 `DELETE` 幂等、解除后可用未消耗邀请码重新配对。
  - `unlink_offline_peer_removes_locally_and_reports_unconfirmed`：验证对端离线时本地仍移除、返回 `removed: true, endedThere: false, remoteStatus: "unreachable"` 且其他链接保留。
  - `unlink_refuses_identity_mismatch_and_never_guesses_missing_session_id`：验证身份变化时不发送 Bearer 令牌；无记录 `remote_session_id` 的旧行零 HTTP 请求（不猜测 `GET /api/sessions`）；`200 {}` 缺 `ok: true` 不误报 `endedThere: true`。
  - `restricted_scope_and_protocol_and_mid_exchange_mismatch`：验证无 `AccessWrite` 的受限链接可配对、解除时诚实返回 `forbidden` 且对端会话保持有效；协议版本不匹配在调用 `/api/pairing/exchange` 前拒绝；探测与交换之间身份切换不落盘且不发 `DELETE`；不安全 `sessionId`（`../settings`）被拒。
  - `concurrent_duplicate_pair_revokes_only_losing_session`：验证并发配对同一环境恰一胜一负，胜出会话保持活跃，若败方已兑换则其新建会话被注销。
  - `unlink_survives_db_reopen_via_persisted_remote_session_id`：验证重启/重开临时 SQLite DB 后仍能按持久化 `remote_session_id` 精确注销对端会话。

## 验证命令与结果

命令：
```bash
cargo test --offline -p cgear-core --test a20_peer_store -- --test-threads=1 &&
cargo test --offline -p cgear-core --test p2b_state_machines -- --test-threads=1 &&
cargo test --offline -p cgear-server --test a20_peer_lifecycle_integration -- --test-threads=1 &&
cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1 &&
cargo test --offline -p cgear-server --test a18_access_control_integration -- --test-threads=1 &&
node scripts/check-repo.mjs
```

结果（全部通过，无编译警告）：
- `cgear-core` `a20_peer_store`：`2 passed; 0 failed`（0.01s）
- `cgear-core` `p2b_state_machines`：`5 passed; 0 failed`（0.11s）
- `cgear-server` `a20_peer_lifecycle_integration`：`6 passed; 0 failed`（0.18s）
- `cgear-server` `peer_handoff_integration`：`2 passed; 0 failed`（0.32s）
- `cgear-server` `a18_access_control_integration`：`4 passed; 0 failed`（3.27s）
- `node scripts/check-repo.mjs`：`5 structural checks, 0 violations`

注：首次运行因 `cgear-server` 未引入 `tempfile` dev-dependency 编译失败，已改为测试文件内 RAII `TempDir`；第二次因 `restricted_scope_and_protocol_and_mid_exchange_mismatch` 误用 `list_peer_links(..., true)` 期望空集合（前一步已软撤销 `link_r`）失败，改为断言活跃列表为空且总数为 1 后全量通过。

未执行项：未修改 `src/` 或 `src/contracts.ts`，未运行 `nsh check` / `nsh test` / Web 打包；未运行全量工作区 Rust 测试；未接触或重启线上服务与 DB。

## 未覆盖项与剩余依赖（需协调者统一处理）

1. **正式 schema 字段 `peer_links.remote_session_id`**：本批为不改动 `schema.sql`，暂将 `remote_session_id` 存于现有 `environment_meta` 的 `peer_link_remote_session:<link_id>` 键下（并在撤销时删除）。建议协调者在后续统一 schema 批次中将 `remote_session_id` 迁入 `peer_links` 列（届时仅需替换 `PeerStore` 中对应读写 SQL），并顺带补充 `urls_json`、`last_reached_at`、`last_error`、`expires_at`。
2. **正式共享契约与客户端类型（`cgear-contracts` / `src/contracts.ts` / `rpcClient.ts` / `PairingDialog.tsx`）**：当前 `DELETE /api/peer-links/{link_id}` 的客户端契约仍为 `OkResponse`（`{ ok: true }`）。本批在响应中附加了 `removed`、`endedThere`、`remoteStatus` 与可选 `remoteError` 以诚实表达远端未确认状态，待协调者统一定义 `PeerLinkRemoveResult` 并在 UI 中展示“本地已移除 / 对端未确认注销”提示。
3. **无 `AccessWrite` 链接的自助注销契约**：对端目前仅有要求 `AuthScope::AccessWrite` 的 `DELETE /api/sessions/{session_id}`，没有等价于上游 `/oauth/mcp/revoke`（凭本会话自身令牌注销自己，不需 `AccessWrite` 权限）的接口。因此受限链接（如仅 `orchestration:read`）在解除时必然返回 `403 forbidden`（`endedThere: false`）。
4. **对端已入库令牌保护**：`peer_links.peer_access_token` 在活跃期间仍以明文存 SQLite（A20 审计已记录）；本批仅在本地撤销时立即清空已撤销行的令牌，未引入服务端密钥存储加密方案。
5. **A20 其余能力未纳入本批**：多地址（`alternateUrls`）与回退、健康状态/最后可达时间/错误记录、拓扑图、多环境批量互联与反向链接、由已连接机器代理发起配对与批准/拒绝流程。
6. **未验证 `cgear peer-pair` CLI 实机端到端与物理双机 / TLS**：`peer_http.rs` 当前拒绝 `https://`；本批测试仅覆盖回环 HTTP 与临时 SQLite DB。
