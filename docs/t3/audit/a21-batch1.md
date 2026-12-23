# A21 远端线程：缓存失效、撤销隔离、断线重订与执行主机审批路由（第 1 批）

## 2026-12-24 阶段 5 中继单独断开

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 apps/server/src/peer/PeerThreadRelay.ts 第 249–272 行。对端正常关闭或流结束时，C-Gear 也通知客户端重新订阅。主机 WebSocket 保持连接。每条订阅按链接与远端线程隔离，失败后按本机连接退避规则调度一次，取最近接收的序号续订。重复错误合并，成功收到帧、主动退订、撤销链接或更换主连接时取消待重试计时器。握手返回 401 或 403 时停止自动重试，408、429 和服务端 5xx 可重试。只重试只读订阅。

peer_handoff_integration 7 项通过，包含回环 WebSocket 正常关闭只通知一次、握手错误分类和既有两实例交接。remoteThreads.test.ts 5 项通过，模拟断开后从序号 3 续订，保留另一订阅和原主连接。尚未在物理双机上验证。

## 2026-12-23 主线集成校正

服务端把对端错误封装为 `peer_relay_error`，在现有 `RpcError.details` 内标识 linkId、remoteThreadId 和 remoteCode。仅转发匹配线程的消息。收到远端 thread_not_found 只清该订阅与缓存，忽略取消后的迟到帧。解析同环境直连前先检查已知链接的撤销与目标身份。隔离 peer_handoff_integration 双服务测试确认远端线程不存在后本机仍能回应 Ping。模拟 WS 验证对端 session_revoked 不影响本机，审批仅支持直连执行主机。未接入独立远端审批 UI 或跨跳写协议。

## 独立分支原始记录

以下记录保留集成前的实现与验证范围。

- 日期：2026-12-23
- 基线：`7c0321c`（独立工作树分支 `mmq/13851255`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A21 远端线程
- 审计来源：[review-runtime.md](review-runtime.md#L21)
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（以下简称 `T`）
  - `T/packages/contracts/src/peerLink.ts`（`PEER_LINK_THREAD_STREAM_ROUTE`、`PEER_LINK_THREAD_HISTORY_ROUTE`、`PEER_LINK_THREAD_ITEM_ROUTE`、`PeerLinkSubscribeThreadInput`、`PeerLinkThreadHistoryInput`、`PeerLinkThreadItemInput`、`PeerLinkThreadReadError`）
  - `T/apps/server/src/peer/PeerThreadRelay.ts`（独立只读流/分页/按条读取、`fromStatus` 错误分类、`ifSnapshotMatches`）
  - `T/packages/client-runtime/src/linkedThread.ts`（`resolveLinkedThreadOpen`：直连已连接主机优先，否则经持有链路的环境只读转发；`followLinkedThread`：保留历史与重连语义）
  - `T/apps/web/src/linkedThreadSurface.ts`（`linkedThreadSurface`：使用 `encodeURIComponent` 构造远端线程键）
- 本地服务端对照（只读核对，未修改）：
  - `crates/cgear-server/src/peer.rs`（`get_active_peer_link_with_token` 返回 `peer_link_revoked`；`get_peer_links` 仅返回未撤销活跃链路；`spawn_peer_thread_relay` 转发 `ThreadEvent` 及远端 `Error`）
  - `crates/cgear-server/src/http_ws.rs`（`ws_loop` 的 `SubscribePeerThread` / `UnsubscribePeerThread` 分支；无独立只读 `/api/links/thread/*` 路由或远端命令转发路由）
  - `src/ui/ApprovalBar.tsx`（当前审批提交仍直接读取 `activeEnvironmentId()`，未在本批边界内修改）

## 本批范围与文件边界

仅修改以下文件：
- `src/runtime/environmentStore.ts`
- `src/runtime/supervisor.ts`
- `src/runtime/registry.ts`
- `src/runtime/remoteThreads.test.ts`（新增独立测试）
- `docs/t3/audit/a21-batch1.md`（本记录）

未修改 `src/contracts.ts`、`src/runtime/rpcClient.ts`、`src/runtime/storage.ts`、`crates/`、`src/ui/`、schema 或路线图/总览文档。

## 基线缺口核实

1. **链接撤销/移除后缓存与订阅未同步失效**：`EnvironmentStore.setPeerLinks` 仅覆盖数组，未清理被移除或已标记 `revokedAt` 的链接对应的 `peerThreadDetails`、`peerThreadSeqMap`、`peerThreadSnapshotKeys`；`upsertPeerLink` 对含 `revokedAt` 的记录未清理缓存；`applyPeerThreadMessage` 未拒绝已撤销链接的迟到帧；`ClientRegistry.revokePeerLink` 仅调用 `store.removePeerLink`，未取消 `supervisor.peerThreadSubscriptions` 或发送 `unsubscribePeerThread`，导致断线重连后仍持续重订已撤销链接。
2. **过期 `GET /api/peer-links` 响应复活已撤销链接**：`registry.refreshPeerLinks` 与 `supervisor.refreshMetadata` 无代际/变更版本校验，在 `revokePeerLink` 期间在途的旧列表响应可覆盖最新状态。
3. **`peer_link_revoked` 与 `peer_unreachable` 误杀健康主机鉴权会话（严重 P1 隐患）**：`crates/cgear-server/src/peer.rs` 返回 `{ code: "peer_link_revoked", message: "Peer link ... has been revoked." }`，且 `spawn_peer_thread_relay` 握手失败返回 `{ code: "peer_unreachable", message: "...HTTP error: 401 Unauthorized" }`。`supervisor.handleServerError` / `dispatchCommand` 直接调用 `isAuthRpcError`（按文本匹配 `"revoked"` / `"401"` / `"unauthorized"`），会将**健康的本地主机**永久置入 `auth_error` 并断开连接。
4. **`peerThreadKey` 分隔符碰撞**：原 `${linkId}:${remoteThreadId}` 与 `clearPeerThreadCache` 的 `${linkId}:` 前缀在 ID 含 `:` 时会误删其他链接缓存。
5. **空白 ID 与过期写错误污染**：`subscribePeerThread` / `applyPeerThreadMessage` 未过滤空白 `linkId` / `remoteThreadId`；`subscribePeerThread` 的 `.catch` 未校验 `isSocketCurrent(socket, socketGeneration)`，旧连接写失败可能覆盖新状态 `lastError`。
6. **缺少远端线程路由解析与执行主机审批路由**：`ClientRegistry` 缺少对齐上游 `resolveLinkedThreadOpen` 的路由解析方法与强制路由到执行主机的审批/请求响应方法，调用方（如 `ApprovalBar`）容易误发到 `activeEnvironmentId()` / `viaEnvironmentId`。
7. **`unsubscribePeerThread` 忘记环境后抛错**：在 `forgetEnvironment` 后执行清理取消订阅会因 `requireConnection` 抛错，缺乏幂等取消语义。

## 本批改动

### 1. `src/runtime/environmentStore.ts`

- `peerThreadKey` 与前缀清理改用 `encodeURIComponent(linkId)` / `encodeURIComponent(remoteThreadId)`：普通 ID 格式保持不变（如 `"link-a:remote-1"`），彻底消除含 `:` ID 的前缀碰撞。
- 新增实例级私有状态（在 `reset()` 清空 `revokedPeerLinkIds` 并递增 `peerLinksEpoch`，保证多环境隔离且不重置代际）：
  - `revokedPeerLinkIds: Set<PeerLinkId>`
  - `peerLinksEpoch: number`
- 新增 `getPeerLinksEpoch()` 与 `isPeerLinkRevoked(linkId)`。
- 升级 `setPeerLinks(links)`（返回被移除/撤销的 `PeerLinkId[]`，向后兼容忽略返回值的调用方）：
  - 过滤已带 `revokedAt` 的记录并加入 `revokedPeerLinkIds`；
  - 对此前为活跃状态、但本次列表中缺失的链接标记撤销并清理对应远端线程缓存；
  - 若此前列表为空（如启动期或单元测试未预置 `peerLinks`），不将未知链接误标为已撤销；
  - 每次更新递增 `peerLinksEpoch`。
- 升级 `upsertPeerLink(record)` 与 `removePeerLink(linkId)`：撤销记录立即标记并清理缓存；活跃记录解除撤销标记；均递增 `peerLinksEpoch`。
- `applyPeerThreadMessage` 拒绝空白 ID 与 `isPeerLinkRevoked(linkId)` 链接的迟到帧，同时保留 A42 全部防护（`inferThreadId`、`hasSnapshot`、同序号重复快照去重、已定稿 `streaming: false` 忽略增量、`synchronized` 前不伪造空详情、本地删除墓碑不波及远端同 ID 线程）。

### 2. `src/runtime/supervisor.ts`

- 新增 `isPeerRelayErrorCode`（`peer_link_revoked`、`peer_relay_error`、`peer_unreachable`、`peer_disconnected`）与 `isPeerLinkMissingError`（`peer_link_revoked` 或消息以 `"Peer link "` 开头的 `not_found`）。
- 在 `handleServerError` 与 `dispatchCommand` 中先于 `isAuthRpcError` 处理中继错误：
  - `peer_link_revoked`（含 `"revoked"`）与 `peer_unreachable`（含远程 `"401 Unauthorized"`）均不再触发本地主机的 `enterAuthError`，保留 A17/A20 主机连接隔离；
  - 收到 `peer_link_revoked` 或 `Peer link ... not found.` 时触发 `refreshPeerLinks(this.connectGeneration)`，仅按服务端最新列表剪裁已失效链接，绝不猜测或误伤其他活跃链接。
- 新增 `unsubscribePeerLink(linkId): number`，删除该链接下所有 `peerThreadSubscriptions` 并在连接打开时尽力发送 `unsubscribePeerThread`。
- `subscribePeerThread` 拒绝空白 ID 与已撤销链接；`.catch` 使用 `isSocketCurrent(socket, socketGeneration)` 防旧连接错误污染；`constructor`（`initialSubscriptions`）与 `resubscribeStreams` 跳过并清理已撤销链接，保留活跃链接的已提交 `afterSeq` 重订。
- 提取 `refreshPeerLinks(generation)` 并复用在 `refreshMetadata` 中：记录 `peerLinksFetchSeq` 与 `store.getPeerLinksEpoch()`，丢弃过期响应，并在 `setPeerLinks` 返回被移除/撤销 ID 后调用 `unsubscribePeerLink` 取消对应中继订阅。

### 3. `src/runtime/registry.ts`

- `refreshPeerLinks` 记录 `startEpoch = connection.store.getPeerLinksEpoch()`，若期间发生撤销/更新则丢弃过期响应；应用新列表后对移除/撤销链接调用 `supervisor.unsubscribePeerLink`。
- `pairPeerLink` 若返回已带 `revokedAt` 的记录则同步取消订阅。
- `revokePeerLink` 在本地移除并清理缓存后，同步调用 `connection.supervisor.unsubscribePeerLink(linkId)`（包括对端离线 `endedThere: false` 的 A20 本地优先撤销场景）。
- `unsubscribePeerThread` 改为在环境不存在时幂等返回（不抛错）。
- 新增远端线程路由与审批路由 API（对齐上游 `resolveLinkedThreadOpen` 并严格失败关闭）：
  - 导出 `RemoteThreadTarget`、`RemoteThreadOpenMode`、`RemoteThreadRouteReason`、`RemoteThreadRouteResolution`、`RemoteThreadRoutingErrorCode`、`RemoteThreadRoutingError`、`RemoteRuntimeRequestResponse`。
  - `resolveRemoteThreadRoute(target)`：校验 `viaEnvironmentId`、同环境直连、`isPeerLinkRevoked`、`link.peerEnvironmentId !== remoteEnvironmentId` 失配、直连 `descriptor.environmentId` 身份核对（A16）；直连且已连接（且未受 A17 协议阻止）优先返回 `"direct"`；否则若链路活跃返回 `"linked"`；否则直连离线返回 `"direct"` (`direct_offline`)，其余返回 `"unavailable"`。
  - `openRemoteThread(target)`：`"direct"` 切换选中状态并直连订阅执行主机；`"linked"` 仅经 `viaEnvironmentId` 订阅 `subscribePeerThread` 而不篡改 `activeEnvironmentId` 或误订本地线程；`"unavailable"` 不改动任何选中或订阅。
  - `respondToRemoteRuntimeRequest(target, input)`：强制仅向执行主机（`executionEnvironmentId`）派发 `runtimeRequestRespond`，**绝不**回退到 `viaEnvironmentId` 或 `activeEnvironmentId`；在目标执行主机未直连配对（`execution_host_not_paired`）、链路撤销（`link_revoked`）、环境身份失配（`environment_mismatch`）、缓存请求归属线程不符（`request_thread_mismatch`）或非 `pending`（`request_not_pending`）时直接抛出 `RemoteThreadRoutingError`；当执行主机处于 A17 协议阻止态时经 `dispatchCommand` 抛出 `ProtocolVersionMismatchError` 且不泄漏凭据。

### 4. `src/runtime/remoteThreads.test.ts`

新增 5 组完全隔离的 NSH 单元测试（无真实网络、无线上服务/DB）：
1. `peerThreadKey` 防碰撞、按链接/本地同 ID 线程缓存与删除墓碑隔离、`setPeerLinks` / `upsertPeerLink` / `removePeerLink` 失效与迟到帧拦截、`reset` 清理撤销状态并递增 epoch。
2. 远端线程 A42 防护（`synchronized`-only、错路由 `threadId`、同序号重复快照、已定稿条目 `textDelta`、空初始列表不误标未知链接）。
3. `EnvironmentSupervisor` 中继错误隔离（`peer_unreachable` 含远程 401 与 `peer_link_revoked` 含 `"revoked"`、请求级 `CommandRejectedError` 均不触发主机 `auth_error`；`peer_link_revoked` 自动刷新并仅剪裁失效链接、禁止重订与快照继承、空白 ID 忽略）。
4. 并发在途 `refreshPeerLinks` 响应不得复活已撤销链接；`revokePeerLink` 在对端离线（`endedThere: false`）下仍完成本地缓存清理与 `unsubscribePeerThread` 取消；重连仅重订活跃链接及已提交 `afterSeq`；`forgetEnvironment` 后 `unsubscribePeerThread` 幂等不抛错。
5. `resolveRemoteThreadRoute`、`openRemoteThread` 与 `respondToRemoteRuntimeRequest` 全分支：同 ID 本地/远端隔离且 `env-a` 为激活态时审批准确路由到 `env-b`；未直连配对（linked-only）失败关闭不误发 `via`；环境失配、A16 描述符失配、A17 协议阻止、已撤销链路、错线程请求与非 `pending` 请求均准确拒绝且零误发。

## 验证命令与结果

命令：
```bash
nsh check && \
nsh test src/runtime/remoteThreads.test.ts && \
nsh test src/runtime/connectionRecovery.test.ts && \
nsh test src/runtime/rePair.test.ts && \
nsh test src/runtime/streamSync.test.ts && \
nsh test src/runtime/ws-fake.test.ts && \
nsh test src/runtime/handoffAdopt.test.ts && \
nsh test src/runtime/smoke.test.ts && \
node scripts/check-repo.mjs
```

结果（全部通过）：
- `nsh check`：`✓ No type errors in src`
- `src/runtime/remoteThreads.test.ts`：`5 passed, 0 failed (1.1s)`
- `src/runtime/connectionRecovery.test.ts`：`9 passed, 0 failed (437ms)`
- `src/runtime/rePair.test.ts`：`7 passed, 0 failed (204ms)`
- `src/runtime/streamSync.test.ts`：`7 passed, 0 failed (14ms)`
- `src/runtime/ws-fake.test.ts`：`6 passed, 0 failed (1.9s)`
- `src/runtime/handoffAdopt.test.ts`：`2 passed, 0 failed (28ms)`
- `src/runtime/smoke.test.ts`：`25 passed, 0 failed (1.5s)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

注：首次运行 `nsh check` 仅测试文件夹具字段与断言方法需对齐（`EnvironmentDescriptor`、`ProjectShell`、`RuntimeRequestKind` 及 `instanceof` 断言）；修正后首次运行 `remoteThreads.test.ts` 捕获 `supervisor.ts` / `environmentStore.ts` 中 `remoteThreadId === ""` 未做 `trim()` 的真实边界缺陷，改为 `trim() === ""` 后全量通过。

未接触项：未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启，未修改 `crates/`、`src/contracts.ts`、`src/runtime/rpcClient.ts` 或 `src/ui/`，未运行 Rust 测试或全量 Web 打包。

## 缺协议部分与剩余依赖（需协调者统一处理）

1. **缺独立只读 peer-link 线程路由与权限边界**：上游使用 `/api/links/thread/stream`、`/api/links/thread/history`、`/api/links/thread/item` 专有只读路由；C-Gear 当前在 `crates/cgear-server/src/peer.rs:822-880` 通过目标主机普通 `SubscribeThread` WS 帧转发，且未在链路层显式阻止写操作或标注只读来源。
2. **缺远端线程历史分页与单条条目读取协议**：无对应 `PeerLinkThreadHistoryInput` / `PeerLinkThreadItemInput` 的服务端 HTTP/WS 接口，客户端 `prependEarlierItems` 尚不能对 `peerThreadDetails` 分页补齐。
3. **缺远端流错误归属与封装协议（重要）**：`WsServerFrame::Error` 无 `linkId` / `remoteThreadId` 字段，`PeerThreadEvent` 无错误变体。更关键的是 `crates/cgear-server/src/peer.rs:909-915` 会将对端主机返回的 `WsServerFrame::Error`（包含对端令牌被撤销时的 `unauthorized` / `session_revoked`）**原样**转发到客户端与本机 A 的 WebSocket 上。客户端无法在不改协议的前提下区分“A 的客户端会话失效”与“B 的 peer-link 令牌失效”；本批仅能防御带 `peer_*` 错误码的消息。建议协调者在服务端统一将远端转发错误封装为带 `linkId` / `remoteThreadId` 的结构化 `peer_relay_error` 或扩展 `PeerThreadEvent`。
4. **缺远端审批 / 请求响应中继协议**：无等价于 `POST /api/links/thread/request-respond` 或 `WsClientFrame::RespondPeerRequest` 的跨跳协议。当前仅当客户端已与执行主机直连配对时，`respondToRemoteRuntimeRequest` 才能直接路由审批/问答到执行主机；仅经中间主机互联（linked-only）时按只读失败关闭，拒绝误发到中间主机。
5. **缺条件重同步与紧凑正文协商**：无 `ifSnapshotMatches`（快照哈希）或紧凑快照/增量协商字段（上游 `PeerLinkSubscribeThreadInput`）。
6. **UI 接入与远端只读展示面未纳入本批**：`src/ui/ApprovalBar.tsx` 仍需在后续 UI 批次中改为显式接收执行主机或 `RemoteThreadTarget` 并调用 `respondToRemoteRuntimeRequest`；同时补充远端线程只读表面、来源徽章与可操作错误提示（对应上游 `linkedThreadSurface.ts`）。
7. **未验证多跳实机与端到端浏览器流程**：A→B→C 两跳读取、真实服务端撤销/重连、物理双机及 TLS 均待服务端协议补齐后在隔离回环与浏览器中实测。
