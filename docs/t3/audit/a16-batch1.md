# A16 批次 1：显式重新配对去重、地址/授权更新与旧连接隔离

- 日期：2026-12-23
- 基线：`0523b0c`（独立工作树分支 `mmq/63154f8a`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A16 环境寻址
- 审计来源：`docs/t3/audit/review-runtime.md#L16`
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/client-runtime/src/connection/routes.ts`（`connectionRouteId`、`upsertRoute`、`routeKeepsItsHost`：以稳定身份聚合路由、新配对地址优先使用新凭据、不向未经核实的地址泄露凭据）
  - `packages/client-runtime/src/connection/catalog.ts`（`ConnectionCatalogEntry`、`BearerConnectionProfile`）
  - `packages/client-runtime/src/connection/registry.ts`（`withLeaseLock` 按 `environmentId` 串行化更新/移除、`assertKnownAddress`、替换连接时先关闭旧 scope 并保留既有状态）

## 本批改动

仅修改 `src/runtime/{rpcClient,storage,supervisor,registry}.ts` 与独立测试 `src/runtime/rePair.test.ts`（未修改 `environmentStore.ts`、共享契约、schema、服务端、UI 或路线图）：

- `src/runtime/rpcClient.ts`
  - 新增 `EnvironmentIdentityMismatchError`（记录 `expectedEnvironmentId` 与 `actualEnvironmentId`）。
  - 在 `requestJson` 增加 `assertSameOriginResponse`，拒绝跨域重定向响应。
  - 收紧 `fetchEnvironmentDescriptor`（要求非空 `environmentId`）与 `exchangePairingCode`（要求非空 `accessToken`/`sessionId`/`environment.environmentId`、字符串 `environment.name` 及合法 `maxRuntimeMode`，且始终不携带 `Authorization`）。
- `src/runtime/storage.ts`
  - 收紧 `parseSavedEnvironment`：拒绝空 `environmentId`、空 `host`、非法端口（须为 `1..=65535` 整数）或空 `sessionId`，并 `trim()` `host`。
  - 新增并导出 `dedupeSavedEnvironments`，按稳定 `environmentId` 去重并在首次出现位置保留最新记录；在 `readSavedEnvironments`（重载）与 `saveEnvironment`（保存）统一调用，消除重复条目导致的重复 supervisor 与残留旧记录。
- `src/runtime/supervisor.ts`
  - `runAttempt` 在发送 `token`（`mintWsTicket`、`RpcWebSocket.connect`、`probeAuth`、`fetchProviders`、`fetchPeerLinks`）之前先请求无凭据的 `GET /api/environment`；若 `environmentId` 不匹配或端点无法验证，拒绝发送旧凭据且不覆盖 `store.descriptor`，进入退避重试。
  - `refreshMetadata` 复用本次已核验的 `descriptor` 并再次校验 `environmentId` 一致；不匹配时记录错误并关闭 socket，不覆盖 store。
  - 新增 `SupervisorSubscriptionSnapshot` 与 `snapshotSubscriptions()`，并在 `EnvironmentSupervisorOptions` 增加 `initialSubscriptions`，供重配替换时迁移主线程/侧栏线程/远端线程/终端订阅意图。
  - `stop(options?: { preserveStoreState?: boolean })` 立即置 `stopped = true`、`running = false`、`connectGeneration += 1`，支持切换时不闪回 `disconnected`。
  - 对 `setConnectionState`、`enterAuthError`、`handleServerError`、`runAttempt` 的异步恢复点补充 `stopped` 守卫，防止旧连接的迟到错误（包括 HTTP `dispatchCommand` 401/403 或 WS 错误帧）覆盖新连接状态。
- `src/runtime/registry.ts`
  - `PairAndConnectInput` 增加可选 `expectedEnvironmentId?: EnvironmentId`；显式重配返回不同 `environmentId` 时抛出 `EnvironmentIdentityMismatchError` 且不落盘、不停旧连接。
  - 新增 `withEnvironmentLock` 与单调 `pairAttemptSeq` / `lastEnvironmentMutationSeq`，串行化同一 `environmentId` 的重配提交与 `forgetEnvironment`，拒绝过期的并发配对结果覆盖新连接或复活已移除环境。
  - 调整 `pairAndConnect` 提交顺序：先完成无凭据 `exchangePairingCode` 与身份校验，再为新环境预加载偏好，再执行 `saveEnvironment`（失败不破坏旧连接）；仅在落盘成功后以 `stop({ preserveStoreState: true })` 停止旧 supervisor、清空旧 `lastError`、写入新 `descriptor`/`providers`、保留原 `store`（项目/线程/流序号/草稿/模型偏好）与订阅意图并启动新 supervisor。
  - 去重更新 `environments` 与 `doInit` 加载结果，保持活动选择与项目：重配当前活动环境时保留 `activeEnvironmentId`/`activeProjectId`/`activeThreadId`；重配非活动已保存环境时不抢占当前活动环境与其他环境状态；无活动环境时按 `lastSelection` 恢复。
  - 对 `refreshProviders`、`loadModels`、`fetchThreadPullRequest`、`refreshPeerLinks`、`pairPeerLink`、`revokePeerLink`、`adoptHandoff`、`refreshProvider`、`loadEarlierThreadItems` 增加 `this.connections.get(environmentId) === connection` 校验，防止旧连接上在途的 HTTP 响应在重配后回写新 store。
- `src/runtime/rePair.test.ts`
  - 新增 7 个隔离单元测试，覆盖：重载/保存去重、配对交换无授权头与响应校验及跨域重定向拒绝、活动环境显式重配（去重/新地址新授权/保留选择与项目及订阅/旧 WS 帧与错误隔离/重载）、非活动环境重配不抢占焦点与多环境隔离、失败重配（身份不匹配/401/落盘失败）不破坏旧连接及旧在途 HTTP 401/`refreshProviders` 不污染新状态、端点身份不匹配或缺失时不传旧凭据、并发过期配对不覆盖新连接也不复活已删除环境。

## 验证命令与结果

- 命令：`nsh check`
  - 结果：`✓ No type errors in src`
- 命令：`nsh test src/runtime/rePair.test.ts && nsh test src/runtime/ws-fake.test.ts && nsh test src/runtime/handoffAdopt.test.ts && nsh test src/runtime/streamSync.test.ts && nsh test src/runtime/smoke.test.ts`
  - 结果：
    - `src/runtime/rePair.test.ts`：`7 passed, 0 failed (193ms)`
    - `src/runtime/ws-fake.test.ts`：`6 passed, 0 failed (2.0s)`
    - `src/runtime/handoffAdopt.test.ts`：`2 passed, 0 failed (29ms)`
    - `src/runtime/streamSync.test.ts`：`7 passed, 0 failed (13ms)`
    - `src/runtime/smoke.test.ts`：`25 passed, 0 failed (1.5s)`
- 命令：`node scripts/check-repo.mjs`
  - 结果：`✓ check-repo passed (5 structural checks, 0 violations)`

未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启，未修改 `crates/` 或 `src/ui/`。

## 未覆盖项与剩余依赖

- **多路由（`alternateRoutes`）与路由管理**：本批保持 `SavedEnvironment` 单地址结构不变，未引入备用地址列表、路由来源、质量回退、排序/删除/禁用与界面（需与 `src/ui/` 及协调者统一规划）。
- **UI 显式重配入口**：`src/ui/PairingDialog.tsx` 尚未为已有环境行提供直接传入 `expectedEnvironmentId` 的重配操作。
- **凭据分离存储（A19）**：`token` 仍与连接资料同存于 `cgear.environments`，待 A19 接入系统密钥存储。
- **协议版本兼容性校验（A17）**：`GET /api/environment` 仅校验 `environmentId`，未校验 `protocolVersion` 兼容范围或唤醒重订阅。
- **重定向**：集成时统一给 JSON 请求指定 `redirect: "error"`，保留源校验。测试检查请求选项，尚未实测原生宿主的底层重定向策略。

## 主线联调（2026-12-23）

`nsh check`、`nsh test`（56 项）与 Web 打包通过。独立 `nsh test` 宿主报告无网络栈，真实请求采用 `node .agents/skills/verify/scripts/drive.mjs --re-pair`。隔离 Chromium 访问同一服务的两个回环端口，第二端口由测试代理提供，仅允许原 Web 源跨域读取。已消费的邀请码被拒后仍显示原地址，重新配对后环境 ID 相同、会话 ID 更新、草稿保留，重载后新端口的服务商请求成功且只有一个环境。证据 `2026-12-23T10-42-53-235Z`。未验证生产跨域部署、物理双机与原生宿主。
