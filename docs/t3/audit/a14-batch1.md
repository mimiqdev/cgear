# 阶段 3：独立连接诊断面板、协议/授权故障定位与恢复动作（A14 第 1 批）

2026-12-23 主线集成补记。SettingsDialog 已接入 ConnectionDiagnostics 与 A10 搜索锚点。断线查询会话先无凭据校验环境 ID 与协议，身份或协议失配时终止。已通过模拟请求验证。启用 nsh.json 的 clipboard 并使用 NSH Clipboard.writeText，区分已写入、仅请求及失败。隔离 Chromium 验证会话、刷新、移除凭据前取消和重载。测试拦截 Web 剪贴板写入，报告包含会话 ID，不含测试令牌。未实测真实系统剪贴板或读屏。下文保留独立工作树的原始记录。

- 日期：2026-12-23
- 基线：`b64690d`（`b64690d`，独立工作树分支 `mmq/a7ec07f9`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L33`（A14 诊断）
- 范围限制：仅新增 `src/ui/ConnectionDiagnostics.tsx`、`src/ui/connectionDiagnostics.ts`、`src/ui/connectionDiagnostics.test.ts`、`src/ui/connectionDiagnostics.fixture.tsx`、`src/ui/connectionDiagnostics.test.tsx` 以及本记录 `docs/t3/audit/a14-batch1.md`。未修改 `src/ui/SettingsDialog.tsx`、`src/contracts.ts`、`src/runtime/*`、`crates/*`、`schema.sql`、`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）：
  - `apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx`（`ConnectionDiagnosisSummary`、`ConnectionDiagnosisPanel`）：折叠/展开诊断详情、有序跳点（hop）状态、可执行恢复步骤、事实表、`Retry` 与 `Copy diagnostics`（失败不伪造成功）。
  - `packages/client-runtime/src/connection/diagnosis.ts`（`presentConnectionDiagnosis`、`connectionDiagnosisText`）：按失败位置归因并输出纯文本诊断报告。C-Gear 仅保留直连 IP（Direct-IP）检查链路，不引入上游中继或隧道逻辑。
  - `apps/web/src/components/settings/DiagnosticsSettings.tsx`：进程树、信号控制、资源历史与 trace 文件视图。因本地 `cgear-server` 与 `src/runtime/*` 尚无对应接口，本批如实标注不支持，不做任何模拟数据。
- 本地基线（`b64690d`）：
  - `src/ui/SettingsDialog.tsx:647-659, 3423-3504`：原内联 `Active Server Diagnostics` 仅展示 3 个计数卡、9 个 `DiagnosticRow`（无独立 `testID`）与 `connectionError` 横幅，空态按钮 `testID="settings-empty-pair"`；无刷新、复制、跳点归因、协议阻止/缺失凭据区分、会话校验、恢复动作或令牌脱敏。
  - `src/runtime/registry.ts`：`environments()`、`missingCredentialEnvironmentIds()`、`storesByEnvironment()`、`getConnection(envId)`、`credentialStorageCapability`、`retryEnvironment(envId)`、`refreshProviders(envId)`、`listAuthorizedSessions(envId)`、`clearEnvironmentCredential(envId, expectedSession)`。
  - `src/runtime/supervisor.ts`：`isStopped`、`isProtocolBlocked`、`protocolError`（`ProtocolVersionMismatchError`）、`retryNow()`（可解除协议阻止并重新探测 `/api/environment`；在 `auth_error`/`stopped` 下忽略）。
  - `src/runtime/rpcClient.ts`：`checkProtocolVersion`、`ProtocolVersionMismatchError`（`missing` / `invalid` / `older` / `newer`）。

## 改动内容

### 1. 纯逻辑模块 `src/ui/connectionDiagnostics.ts`

- **`buildConnectionDiagnostics(input)`**：仅基于 `ClientRegistry` / `EnvironmentStore` / `EnvironmentSupervisor` 真实状态计算：
  - 区分 10 种真实状态：`none`、`unregistered`、`missing_credential`、`auth_error`、`protocol_blocked`、`reconnecting`、`connecting`、`disconnected`、`provider_issue`、`connected`。
  - 有序直连检查跳点（`diagnostics-hops`）：`credential`（已保存凭据）、`endpoint`（直连端点可达性）、`protocol`（与 `PROTOCOL_VERSION` 兼容性）、`session`（授权会话）、`stream`（实时事件流）。
  - 针对每种故障给出具体恢复步骤（如协议 `newer` 提示升级客户端、`older`/`missing` 提示升级服务端、`auth_error` 与 `missing_credential` 提示重新配对、`reconnecting` 给出目标端点检查与重试提示）。
  - 保留全部 9 个旧诊断行字段原文标签：`Environment ID`、`Host : Port`、`Connection state`、`Protocol version`、`Server version`、`Provider count`、`Project count`、`Thread count`、`Session max permission`。
  - 新增真实字段行：`Expected protocol`、`Protocol status`、`Pairing required`、`Session ID`（非秘密会话 ID）、`Credential status`、`Credential storage`（含 `protection`、`backend`、持久化/可用状态与 `reason` 说明）、`Supervisor state`。
  - 输出真实 `providerEntries`（来自 `store.providers()`，含 `ready`/`starting`/`unavailable`/`error` 状态与脱敏详情）。
- **令牌脱敏（`redactDiagnosticText`）**：移除字面与 URL 编码形式的 `saved.token`，以及 `Bearer ...`、查询参数（`token`/`access_token`/`accessToken`/`ticket`/`code`）和 JSON 字段（`accessToken`/`access_token`/`token`/`bearerToken`/`ticket`/`code`）。应用于 `lastError`、`protocolError.message`、服务商错误详情、会话标签（`summarizeAuthorizedSession`）、动作错误以及 `formatDiagnosticsReport` / `copyDiagnosticsText`。
- **作用域与剪贴板守卫**：`isDiagnosticScopeCurrent` 用于拦截切环境或卸载后的过期异步回写；`copyDiagnosticsText` 在剪贴板 API 不可用或写入被拒时如实返回错误，不伪造成功。

### 2. 独立组件 `src/ui/ConnectionDiagnostics.tsx`

- 接口：
  ```ts
  export interface ConnectionDiagnosticsProps {
    registry: ClientRegistry;
    environmentId: EnvironmentId | null;
    onOpenPairing?: () => void;
  }
  ```
- **真实响应式订阅**：读取 `registry.environments()`、`registry.missingCredentialEnvironmentIds()`、`registry.storesByEnvironment()` 及 `store` 信号（`connectionState`、`lastError`、`descriptor`、`providers`、`projects`、`threads`），在访问 `supervisor` 非响应式 getter（`protocolError`、`isProtocolBlocked`、`isStopped`）前完成订阅，并在 `Refresh` / `Retry` / `Clear credential` 后递增本地 `snapshotTick`。
- **切环境清理与防串写**：`effect` 监听 `props.environmentId` 变化，递增 `scopeGeneration`，清空展开覆盖态、刷新/会话校验/清除凭据繁忙态、确认态、复制反馈定时器、错误/提示横幅与会话验证结果；所有异步回调写入前核验 `isDiagnosticScopeCurrent`；`cleanup` 标记 `disposed` 并清理定时器。
- **可执行恢复动作**：
  - `Refresh`（`diagnostics-refresh`）：刷新诊断快照；已连接时调用 `registry.refreshProviders(envId)`。
  - `Copy`（`diagnostics-copy`）：生成并复制脱敏纯文本诊断报告。
  - `Retry connection`（`diagnostics-retry`）：调用 `registry.retryEnvironment(envId)`；在 `protocol_blocked`、`reconnecting`、`disconnected` 下可用，在 `auth_error`、`missing_credential`、`stopped` 下禁用并保留禁用原因。
  - `Check session`（`diagnostics-check-session`）：按需调用 `registry.listAuthorizedSessions(envId)` 核验当前 `sessionId` 的标签、作用域与撤销状态（避免打开面板时对故障主机自动发请求）。
  - `Re-pair server`（`diagnostics-repair`）：传入 `onOpenPairing` 时可用，在 `auth_error`/`missing_credential`/`unregistered` 下突出显示为主按钮。
  - `Clear credential`（`diagnostics-clear-credential`）：两步内联确认（`diagnostics-clear-credential-confirm` / `diagnostics-clear-credential-cancel`），调用 `registry.clearEnvironmentCredential(envId, sessionId)`，保留非秘密环境地址以便重新配对。
- **保留与新增 `testID`**：
  - 保留空态按钮 `settings-empty-pair`、`Active Server Diagnostics` 标题、`Providers`/`Projects`/`Threads` 统计卡和全部 9 个旧行标签。
  - 新增 `diagnostics-panel`、`diagnostics-status-badge`、`diagnostics-refresh`、`diagnostics-copy`、`diagnostics-stat-{providers,projects,threads}`、`diagnostics-summary`、`diagnostics-headline`、`diagnostics-details-toggle`、`diagnostics-details`、`diagnostics-hops`、`diagnostics-hop-{credential,endpoint,protocol,session,stream}`、`diagnostics-steps`、`diagnostics-actions`、`diagnostics-retry`、`diagnostics-check-session`、`diagnostics-repair`、`diagnostics-clear-credential{,-confirm,-cancel}`、`diagnostics-action-{error,notice}`、`diagnostics-row-*`、`diagnostics-storage-note`、`diagnostics-session-{check,status,scopes,error}`、`diagnostics-providers`、`diagnostics-provider-<instanceId>`、`diagnostics-error-banner`、`diagnostics-unsupported-notice`。
- **能力边界诚实声明**：`diagnostics-unsupported-notice` 明确说明进程树、信号控制、CPU/内存历史和服务端 trace/log 检查尚无 `cgear-server` 接口，不做模拟。

### 3. 专属测试

- `src/ui/connectionDiagnostics.test.ts`（9 项纯逻辑测试）：健康快照与旧行保留、多种格式令牌脱敏、协议阻止 4 种原因与重试策略、`auth_error` 禁用重试与脱敏、`missing_credential` 区分于空态、重连网络错误跳点归因、服务商错误告警与脱敏、作用域守卫/空态/未注册态/会话摘要脱敏、`copyDiagnosticsText` 三种剪贴板结果。
- `src/ui/connectionDiagnostics.fixture.tsx` + `src/ui/connectionDiagnostics.test.tsx`（5 项 NSH 无头交互测试，仅用隔离内存凭据存储与模拟网络，不触碰线上服务或数据库）：
  1. 空态 `environmentId={null}` 保留 `settings-empty-pair` 并触发 `onOpenPairing`。
  2. 显示全部旧诊断字段与新增字段、隐藏所有令牌（含服务端异常返回的 `session.label` 中嵌入的令牌）、展示 `diagnostics-unsupported-notice`、按需 `Check session` 与剪贴板不可用/可用（脱敏复制）。
  3. 协议阻止态（真实 `EnvironmentSupervisor` 收到 `protocolVersion: 99`）：展示 `Protocol blocked`、失败协议跳点与升级提示；服务端恢复 `protocolVersion: 1` 后点击 `Retry connection` 重新探测 `/api/environment` 并回到 `Compatible (v1)`。
  4. 授权失败态（真实 HTTP 401）：展示 `Auth error`、禁用 `Retry connection`、不发多余请求、触发 `Re-pair server`、两步 `Clear credential` 取消保持状态与确认后平滑切入 `Missing credential`。
  5. 切环境清理与过期异步隔离：在 Alpha 发起慢失败 `Check session` 后立即切到 Beta，验证状态即时清空、Alpha 迟到错误与令牌不串写 Beta，Beta 自身会话核验正常。

## `SettingsDialog.tsx` 接线说明（供协调者替换）

未修改 `src/ui/SettingsDialog.tsx`。协调者可按如下方式替换原诊断片段：

1. 新增导入：
   ```ts
   import { ConnectionDiagnostics } from "./ConnectionDiagnostics";
   ```
2. 替换 `src/ui/SettingsDialog.tsx:3423-3504`（原 `<If when={activeEnvironment() !== null} else={<NoServerNotice ...>}>...</If>` 整段）：
   ```tsx
   <ConnectionDiagnostics
     registry={props.registry}
     environmentId={activeEnvironmentId()}
     onOpenPairing={props.onOpenPairing ? openPairing : undefined}
   />
   ```
3. 可选清理：确认 `DiagnosticRow`（`SettingsDialog.tsx:647-659`）及其他仅服务原诊断块的局部 `computed`（如 `connectionError` 若无其他引用）是否已无使用后删除；若 `SettingsDialog` 需对 `missingCredentialEnvironmentIds` 中的环境也展示诊断，可按需允许传入该 `environmentId`（组件本身已完整支持）。
4. 兼容核对：
   - 保留 `settings-empty-pair`、`Active Server Diagnostics` 标题、`Providers`/`Projects`/`Threads` 统计卡和 9 个旧 `DiagnosticRow` 文本标签。
   - 若原测试按大小写敏感匹配 `"Active Server Diagnostics"`，请注意 NSH 0.10.1 会将 `uppercase` 样式标题渲染为 `"ACTIVE SERVER DIAGNOSTICS"`（与原 `SettingsGroup` 一致）。

## 验证命令与结果

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/connectionDiagnostics.test.ts`：`✓ 9 tests: 9 passed, 0 failed (40ms)`
- `nsh test src/ui/connectionDiagnostics.test.tsx`：`✓ 5 tests: 5 passed, 0 failed (1.2s)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

过程中修正的问题：
1. 夹具中 `mount(<ConnectionDiagnosticsFixture />)` 改为 `mount(ConnectionDiagnosticsFixture)`。
2. 交互测试清理方法 `app.close()` 改为 NSH 实际 API `app.dispose()`。
3. 发现 `summarizeAuthorizedSession` 原先未对 `session.label` 脱敏，已补齐 `secretToken` 脱敏并增加单测与交互测试断言。
4. 交互测试中对带 `uppercase` 样式的标题改用大小写不敏感匹配。

未运行项：未改动 Rust 代码，未运行 `cargo test`；未执行 Web 打包或真实隔离 `cgear-server` + Chromium E2E；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

需协调者统一处理：
1. **`SettingsDialog.tsx` 集成与主线回归**：按上述接线说明替换原诊断片段，并补跑 `SettingsDialog` 相关测试与隔离 Web E2E。
2. **宿主进程与资源诊断 API**：子进程树（PID/CPU/RSS/命令/类型）、`SIGINT`/`SIGKILL`（含进程身份防过期保护）、CPU/RSS 历史窗口、Trace 文件与日志目录接口均需服务端与共享契约先落地。
3. **运行期只读指标扩展**：当前 `EnvironmentSupervisor` 未向 UI 暴露重连退避下一次重试时间戳（`retryAt`）、当前失败次数（`attempt`）及 HTTP 状态码/traceId，如需展示倒计时与重试次数需由协调者评估扩展 `EnvironmentStore` 或只读诊断快照接口。
4. **键盘与无障碍实机复核**：待集成到真实弹窗与浏览器后复核 `Details` 折叠切换、动作按钮 Tab 顺序、`role="alert"` / `role="status"` 读屏播报。
5. **共享文档更新**：`docs/t3/audit/delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一维护。
