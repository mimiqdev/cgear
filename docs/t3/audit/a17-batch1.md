# A17 批次 1：协议版本严格一致性校验、网络/唤醒恢复与过期回调隔离

- 日期：2026-12-23
- 基线：`2912dad`（独立工作树分支 `mmq/55344845`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A17 连接恢复
- 审计来源：`docs/t3/audit/review-runtime.md#L17`
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/client-runtime/src/connection/compatibility.ts`（`orchestrationProtocolCompatibilityError`：连接前检查服务端协议版本并按高/低给出升级提示；本批按 C-Gear 要求改为严格相等校验，**去除**上游 `?? 1` 旧协议默认值与协商逻辑）
  - `packages/client-runtime/src/connection/wakeups.ts`（`ConnectionWakeup`、`resetsRetryBackoff`、`shouldResubscribeAfterWakeup`、`reachesConnectionSupervisor`）
  - `packages/client-runtime/src/connection/resolver.ts:313-326`（身份核对后立即校验协议版本）
  - `packages/client-runtime/src/connection/supervisor.ts:1142-1155,1343-1356,1736-1766,1863-1881,1990-2006`（唤醒重置退避、长挂起打断卡住的建连尝试、在线探测失败后立即重连、阻止状态停止后台退避、`application-focused` 不打扰连接监管）

## 本批改动

仅修改 `src/runtime/{rpcClient,supervisor,registry}.ts`、独立测试 `src/runtime/connectionRecovery.test.ts` 与本记录（未修改 `src/contracts.ts`、`src/runtime/environmentStore.ts`、schema、服务端、UI 或路线图）：

- `src/runtime/rpcClient.ts`
  - 新增 `PROTOCOL_VERSION = 1`、`ProtocolVersionMismatchReason`（`"missing" | "invalid" | "older" | "newer"`）、`ProtocolVersionMismatchError` 与 `checkProtocolVersion(descriptor, expectedVersion)`。
  - 严格要求 `descriptor.protocolVersion` 为非负整数且与 `PROTOCOL_VERSION` 相等；缺失（`undefined`/`null`）、非法类型/小数/负数/NaN、偏旧或偏新均直接返回错误并附升级提示，不引入旧协议默认值或兼容协商分支。
  - 为 `mintWsTicket` 增加可选 `signal?: AbortSignal`，与 `fetchEnvironmentDescriptor`/`fetchProviders`/`fetchPeerLinks` 对齐，支持长挂起唤醒中断卡住的票据请求。
- `src/runtime/supervisor.ts`
  - 新增并导出 `ConnectionWakeupReason`（`"network-online" | "network-changed" | "application-active" | "application-active-long" | "application-focused"`）、`resetsRetryBackoff`、`shouldResubscribeAfterWakeup`、`reachesConnectionSupervisor`、`WAKEUP_PROBE_TIMEOUT_MS = 3_000`，以及 `EnvironmentSupervisorOptions.wakeupProbeTimeoutMs?`。
  - **严格协议版本门禁（保留 A16 身份校验顺序）**：
    - `runAttempt` 在无凭据 `GET /api/environment` 完成 `environmentId` 校验后、发送任何 `token`（`mintWsTicket`、`RpcWebSocket.connect`、`probeAuth`、`fetchProviders`、`fetchPeerLinks`）之前校验 `checkProtocolVersion(descriptor)`。不匹配时进入 `protocolBlockedError` 阻止态（暴露 `protocolError` / `isProtocolBlocked`），`store.connectionState` 保持枚举内的 `"disconnected"`（不误报 `"auth_error"`），保留原 `store.descriptor`，记录升级提示到 `store.lastError`，停止后台退避重试，且拒绝 `dispatchCommand` 经 HTTP 回退泄露凭据。
    - `refreshMetadata` 在唤醒复检 `GET /api/environment` 时再次校验 `environmentId` 与 `protocolVersion`；会话期间服务端协议版本变更会关闭连接并进入阻止态。
    - 协议阻止态忽略被动唤醒，避免持续请求不兼容主机；显式 `retryNow()` 会清除阻止态并重新发起无凭据 `/api/environment` 探测（服务端升级后可恢复连接）。
  - **网络恢复与唤醒补漏**：
    - 新增 `notifyWakeup(reason)`：忽略 `"application-focused"`、已停止、鉴权失败及协议阻止态。
    - 退避等待期间立即重置 `failureCount = 0` 并跳过睡眠立刻重试；建连途中记录 `wokeDuringSetup`，若原尝试失败则立即以归零退避重试；`"application-active-long"` 通过 `attemptAbort` 中断并递增 `attemptGeneration` 打断卡住的建连尝试。
    - 已连接状态下通过单调递增 `probeTs` 发送 `ping` 并启动 `wakeupProbeTimeoutMs` 定时器：收到匹配的 `pong` 后按已提交游标（`shellSeq`、主线程、侧栏线程、远端线程 `afterSeq`）调用 `resubscribeStreams` 补漏并刷新元数据（不重复发送 `terminalAttach`）；探测超时或发送失败时，不阻塞等待半开连接 `close()`，立即经 `socketEnded` 竞态解除 `runAttempt`、重置退避并重连，由 `subscribeInitial` 恢复全部流订阅与活动终端。
  - **过期回调隔离与循环代际保护**：
    - 新增 `SocketScope` 与 `isCurrent()` 守卫绑定到 `createSocketHandlers` 的全部回调（shell/thread/commandResult/error/terminalOutput/terminalExit/peerThreadEvent/pong）；连接被替换、探测超时、停止、鉴权失败或协议阻止时同步置 `active = false` 并递增 `connectGeneration`/`attemptGeneration`/`loopGeneration`。
    - `runLoop(loopGen)` 仅在 `loopGeneration === loopGen` 时重置 `running`，避免旧循环 `finally` 覆盖显式 `retryNow()` 启动的新循环。
    - `subscribeInitial` 与 `resubscribeStreams` 在每次 `await` 前校验 `isSocketCurrent(socket, socketGeneration)`；`refreshMetadata` 校验 `generation === this.connectGeneration` 及 `protocolBlockedError === null`；`dispatchCommand` 在停止/鉴权失败/协议阻止时不再回退 HTTP。
    - 保持 A16 身份不匹配处理与 A42 客户端游标去重逻辑不变。
- `src/runtime/registry.ts`
  - `pairAndConnect` 在 A16 `expectedEnvironmentId` 校验后调用 `checkProtocolVersion(response.environment)`，不匹配时抛出 `ProtocolVersionMismatchError` 且不落盘、不停止现有连接。
  - 新增 `notifyWakeup(reason: ConnectionWakeupReason)`，独立遍历每个已注册环境的 `supervisor.notifyWakeup(reason)`（单环境异常被捕获隔离），确保离线或协议阻止的环境不阻塞其它环境恢复。
- `src/runtime/connectionRecovery.test.ts`
  - 新增 9 个隔离单元测试，覆盖：`checkProtocolVersion` 严格相等与缺失/非法/偏旧/偏新拒绝、唤醒分类辅助函数、协议不匹配阻止重试与零凭据泄露及显式 `retryNow` 恢复、初始缺失与会话中协议变更阻止、`pairAndConnect` 拒绝不兼容协议不破坏旧连接、健康连接唤醒探测与主/侧/远端游标补漏（不重复终端附着、不响应过期 pong、保留 A42 去重）、半开死连接探测超时不阻塞 `close()` 立即重连并恢复主/侧/远端/终端订阅与隔离过期回调/过期元数据 401、退避跳过与长挂起中断建连、多环境并发（离线 + 协议阻止 + 健康）互不阻塞。

## 验证命令与结果

- 命令：`nsh check && nsh test src/runtime/connectionRecovery.test.ts && nsh test src/runtime/rePair.test.ts && nsh test src/runtime/ws-fake.test.ts && nsh test src/runtime/handoffAdopt.test.ts && nsh test src/runtime/streamSync.test.ts && nsh test src/runtime/smoke.test.ts && node scripts/check-repo.mjs`
- 结果：
  - `nsh check`：`✓ No type errors in src`
  - `src/runtime/connectionRecovery.test.ts`：`9 passed, 0 failed (436ms)`
  - `src/runtime/rePair.test.ts`：`7 passed, 0 failed (194ms)`
  - `src/runtime/ws-fake.test.ts`：`6 passed, 0 failed (1.4s)`
  - `src/runtime/handoffAdopt.test.ts`：`2 passed, 0 failed (28ms)`
  - `src/runtime/streamSync.test.ts`：`7 passed, 0 failed (11ms)`
  - `src/runtime/smoke.test.ts`：`25 passed, 0 failed (1.5s)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未接触线上服务或 `~/.local/share/cgear/cgear.db`，未执行重启，未修改 `crates/`、`src/contracts.ts`、`src/runtime/environmentStore.ts` 或 `src/ui/`。

## 主线集成与验证（2026-12-23）

对照 `T/apps/web/src/connection/platform.ts` 与 NSH 0.10.1 的 lifecycle、network、wakeCount。在 `src/App.tsx` 绑定 `src/runtime/hostWakeups.ts`，忽略单纯焦点切换。恢复联网、网络类型变化、返回前台、系统唤醒时通知各环境。建连使用同一取消控制器，15 秒后取消未完成的 HTTP 探测。版本常量已放到 Rust 和 TypeScript 的契约镜像，环境描述读取契约值。

`nsh check` 与 `nsh test` 66 项通过，含无头宿主生命周期测试和九项恢复测试。Chromium `drive.mjs --re-pair` 复测网络离线再上线，观察真实 WS 的 ping、匹配的 pong、携带正数游标的 subscribeShell。证据 `2026-12-23T10-51-46-112Z`。真实失联后超时重连与不匹配协议仅由模拟测试覆盖，未验证原生设备休眠。WS 未新增版本参数，独立版本状态徽章和服务端冻结提示仍待处理。
