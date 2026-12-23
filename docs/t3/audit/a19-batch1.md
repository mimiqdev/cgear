# A19 批次 1：NSH 0.10.1 安全存储能力核验、资料/凭据生命周期分离与 DELAY 决策依据

## 2026-12-23 主线集成结果

按用户决定，Web 与 Linux 暂用 NSH 明文 Storage，配对前显示风险提示。`cgear.environments` 仅保留资料，`cgear.credential.<编码后的环境 ID>` 保存会话 ID 和令牌。重载只连接会话 ID 匹配的记录。旧版内联令牌不再读取，需用新邀请码重新配对一次。撤销当前设备会话时按会话 ID 清凭据并保留资料，忘记环境时一并清理资料。保存成功后记录配对顺序，防止迟到请求覆盖新地址。

`nsh check`、`nsh test`（72/72）、Web 打包通过。隔离服务与 Chromium 验证明文提示、换址、草稿、重载和网络恢复。未验证原生宿主，密钥环见 [DELAY](../coverage.md#nsh-延期项)。以下为 verify 独立运行编号。

- api · 2026-12-23T11-06-16-964Z-2dfa075d-4c44-47d2-b69d-f51fda8ce04b · 16 步通过
- composer · 2026-12-23T11-06-16-964Z-7cebec83-82fd-464e-a75f-25d7e384a90f · 14 步通过
- handoff · 2026-12-23T11-06-16-964Z-e2f36768-8f3a-4626-ac2c-d22879e022d0 · 6 步通过
- re-pair · 2026-12-23T11-06-16-965Z-fb9a5777-f8ae-4ed6-936d-ac7ad0dd8428 · 7 步通过

## 独立分支原始记录

以下为集成前历史证据。有关未切换、未接入 UI 与待决策的描述仅适用于独立分支。


- 日期：2026-12-23
- 基线：`5044fdc`（独立工作树分支 `mmq/271bc669`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 1 · A19 凭据存储
- 审计来源：`docs/t3/audit/review-runtime.md#L19`
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `packages/client-runtime/src/connection/credentialStore.ts`（`ConnectionCredentialStore`：`get`/`put`/`remove` 契约）
  - `packages/client-runtime/src/connection/catalog.ts`（`BearerConnectionProfile` 与 `BearerConnectionCredential` 类型分离）
  - `apps/web/src/connection/storage.ts:878-928`（`profileStore` 与 `credentialStore` 独立更新/移除）
  - `apps/desktop/src/linuxSecretStorage.ts`（Linux 桌面下 `gnome-libsecret`/`kwallet`/`kwallet5`/`kwallet6` 选择规则；仅 Electron 桌面宿主适用）

## NSH 0.10.1 (`b799cb0`) 安全存储能力核验

通过只读检查本地已安装的 NSH 0.10.1 声明与运行时文件（未修改框架、未读取任何真实凭据或系统密钥环）：

| 端 / 模块 | 已核验事实 | 证据路径 |
|---|---|---|
| 类型声明（全平台） | 仅导出 `Storage: StorageModule`（string key/value，5 MB 上限），无 `nsh/keychain`、`nsh/secret`、`nsh/secure` 或 `SecureStorage` 模块。`desktop.d.ts`、`mobile.d.ts`、`web.d.ts`、`extensions.d.ts` 均无密钥环/安全存储导出。 | `src/.nsh/types/nsh/index.d.ts:452-469`、`src/.nsh/types/nsh/{desktop,mobile,web,extensions}.d.ts` |
| `test.d.ts` 中出现的 `Keychain.get` | 仅是模拟用户自定义原生 Rust `nshm` 模块的文档示例字符串，并非 NSH 内置 API。 | `src/.nsh/types/nsh/test.d.ts:239` |
| Web 运行时 | `Storage` 直接读写浏览器 `localStorage`（明文字符串键值对）。 | `/home/mrtoniliu/.nsh/runtime/web/nsh.js:2032-2056` |
| 原生 Linux 宿主 | `nsh_engine::storage` 将 `Storage` 持久化为应用数据目录下的明文 `storage.json` 及日志；二进制中无 `libsecret`、`org.freedesktop.secrets`、`gnome-keyring`、`KWallet`、`secret-tool`、`Keychain` 接口符号。 | `/home/mrtoniliu/.nsh/runtime/linux/nsh-linux-host` |
| `crypto` 标准库 | 仅提供 WebCrypto / Node 风格哈希、HMAC 与随机字节，无 OS 保护的根密钥或密钥环绑定，不可作为安全存储替代。 | `/home/mrtoniliu/.nsh/runtime/web/browser/standard.js`、`src/.nsh/types/standard/llrt-sources.d.ts` |
| 应用能力配置 | `nsh.json` 仅声明 `windows`、`network.hosts`、`process.execute: ["cgear-peer"]`，无 `host` 或密钥环能力；`~/.nsh/` 下未安装 `nshms/` 原生扩展。 | `nsh.json`、`/home/mrtoniliu/.nsh/` |

结论：**当前 NSH 0.10.1 在 Web 与原生 Linux 均不提供 OS 保护的安全存储 / 密钥环 API。** 本批严格遵守以下边界：
- 不将明文 `Storage` 另存新键伪装成“安全存储”；
- 不引入自制加密方案；
- 不悄悄取消重载能力，**暂不切换生产持久化路径**（`ClientRegistry` 未注入 `credentialStore` 时继续沿用既有 `cgear.environments` 内联路径）。

## 本批改动

仅修改 `src/runtime/storage.ts`、`src/runtime/registry.ts`、新增独立测试 `src/runtime/credentialStore.test.ts` 与本记录（未修改 `src/contracts.ts`、schema、`environmentStore.ts`、`supervisor.ts`、`rpcClient.ts`、`src/ui/`、`docs/t3/coverage.md` 或路线图）：

- `src/runtime/storage.ts`
  - **资料与凭据类型分离**：
    - `EnvironmentProfile`（非敏感连接资料，不含 `token`）；
    - `EnvironmentCredential`（`{ sessionId, token }`）；
    - `EnvironmentProfilePatch`（仅允许 `displayName`/`host`/`port`/`useTls`/`maxRuntimeMode`，结构性阻止经资料更新篡改 `sessionId` 或写入 `token`）；
    - `SavedEnvironment extends EnvironmentProfile { token: string }`（保持全部既有调用方兼容）。
  - **能力边界与接口设计**：
    - `CredentialProtection`（`"os-protected" | "ephemeral-memory" | "plaintext-legacy" | "unavailable"`）、`CredentialStorageCapability`、`CredentialStore`（对齐上游 `ConnectionCredentialStore` 的 `get`/`put`/`remove`/`clear?`）；
    - `CredentialStoreUnavailableError`；
    - `detectNshCredentialStorageCapability()`：诚实报告 NSH 0.10.1 为 `available: false, persistent: false, protection: "unavailable", backend: "none"`；
    - `createUnavailableCredentialStore()`：所有读写删均以 `CredentialStoreUnavailableError` fail-closed；
    - `createMemoryCredentialStore(initial?)`：克隆读写、校验非空 `sessionId`/`token`、永不落盘的临时内存实现，供隔离测试与后续可选“仅本次会话”模式复用。
  - **分离生命周期与失败回滚**：
    - 导出 `profileOfEnvironment`、`credentialOfEnvironment`、`combineEnvironmentRecord`、`parseEnvironmentProfile`、`parseEnvironmentCredential`、`dedupeEnvironmentProfiles`；
    - `saveEnvironmentProfile` / `updateEnvironmentProfile` / `loadEnvironmentProfiles`：写入前强制剥离任何多余 `token` 字段，且不触碰凭据存储；
    - `saveEnvironmentWithCredential`：先写凭据再写无 `token` 资料；若资料落盘失败，自动将凭据回滚至旧值（新建则删除）；
    - `rotateEnvironmentCredential`：仅更新凭据与 `profile.sessionId`，保留 `host`/`port`/`useTls`/`displayName`/`maxRuntimeMode`，资料写入失败同样回滚凭据；
    - `loadEnvironmentRecordsWithCredential`：联接资料与凭据；若凭据缺失或 `credential.sessionId !== profile.sessionId`，按 fail-closed 写入 `missingCredentialIds` 而非丢弃资料或误用旧令牌；
    - `removeEnvironmentWithCredential`：先删凭据（失败则保留资料，避免密钥环留下孤儿凭据），再删资料、草稿、按环境偏好与匹配的 `lastSelection`；
    - 抽取内部 `cleanupEnvironmentLocalStateUnlocked`，由既有 `removeEnvironment` 与 `removeEnvironmentWithCredential` 复用，同时确保遗留内联路径删除单环境时保留其他环境的内联 `token`。
- `src/runtime/registry.ts`
  - `ClientRegistryOptions` 增加可选 `credentialStore?: CredentialStore`（缺省保持现有生产持久化路径 `cgear.environments` 不变）。
  - 暴露 `credentialStorageCapability` 与响应式信号 `missingCredentialEnvironmentIds: Signal<EnvironmentId[]>`。
  - 注入 `credentialStore` 时：
    - `doInit` 调用 `loadEnvironmentRecordsWithCredential`，仅对凭据匹配的环境启动 supervisor；缺失/失配凭据的环境写入 `missingCredentialEnvironmentIds`，不会被设为活动环境或发送空/旧凭据请求；
    - `pairAndConnect` 保留 A16 身份校验、`withEnvironmentLock`、`pairAttemptSeq` 并发保护与 A17 `checkProtocolVersion`，改用 `saveEnvironmentWithCredential`，成功后从 `missingCredentialEnvironmentIds` 清除；
    - `forgetEnvironment` 改用 `removeEnvironmentWithCredential`，并支持清除仅剩资料（缺失凭据）的环境；
    - 新增 `clearEnvironmentCredential(environmentId)`：在注入 `credentialStore` 时停止 supervisor、重置 store、删除凭据并保留非敏感资料到 `Storage`（仅在存在已保存资料时加入 `missingCredentialEnvironmentIds`），同时推进 `lastEnvironmentMutationSeq` 阻止并发过期配对复活；在遗留内联模式下拒绝假装清理并抛出 `CredentialStoreUnavailableError`。
- `src/runtime/credentialStore.test.ts`（5 项，全部使用合成临时数据，复用 `FakeConnection` + 真实 `RpcWebSocket`）：
  1. NSH 0.10.1 能力边界返回 `unavailable`，`createUnavailableCredentialStore` 全操作 fail-closed，默认 `ClientRegistry` 拒绝假分离清理。
  2. 资料/凭据转换、校验、去重及内存存储克隆隔离。
  3. 分离存储确保 `Storage` 原始 JSON 不含 `token` 或密钥文本；资料与凭据独立更新；`sessionId` 失配 fail-closed；`save`/`rotate` 在 `Storage.setItem` 失败时回滚凭据；`remove` 先删凭据且失败时保留资料。
  4. `ClientRegistry` 注入 `CredentialStore` 保留 A16（身份不匹配、凭据写失败、资料写失败回滚、成功重配去重/保状态/保草稿/不向新地址泄露旧凭据/重载免重配）与 A17（协议版本不匹配拒收、唤醒 `ping` 与带游标 `subscribeShell` 补漏）。
  5. `clearEnvironmentCredential` 保留资料、阻断重载重连、不干扰其他环境、不登记未知幽灵 ID、阻止并发过期配对复活，以及 `forgetEnvironment` 清理缺失凭据的遗留资料。

## 验证命令与结果

- 命令：`nsh check && nsh test src/runtime/credentialStore.test.ts && nsh test src/runtime/rePair.test.ts && nsh test src/runtime/connectionRecovery.test.ts && nsh test src/runtime/ws-fake.test.ts && nsh test src/runtime/handoffAdopt.test.ts && nsh test src/runtime/streamSync.test.ts && nsh test src/runtime/smoke.test.ts && node scripts/check-repo.mjs`
- 结果：
  - `nsh check`：`✓ No type errors in src`
  - `src/runtime/credentialStore.test.ts`：`5 passed, 0 failed (101ms)`
  - `src/runtime/rePair.test.ts`：`7 passed, 0 failed (198ms)`
  - `src/runtime/connectionRecovery.test.ts`：`9 passed, 0 failed (437ms)`
  - `src/runtime/ws-fake.test.ts`：`6 passed, 0 failed (1.7s)`
  - `src/runtime/handoffAdopt.test.ts`：`2 passed, 0 failed (29ms)`
  - `src/runtime/streamSync.test.ts`：`7 passed, 0 failed (12ms)`
  - `src/runtime/smoke.test.ts`：`25 passed, 0 failed (1.5s)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未接触线上服务、真实密钥环或 `~/.local/share/cgear/cgear.db`，未执行重启，未运行 Rust 测试（本批未修改 `crates/`）。

## DELAY 登记所需证据与待协调者决策

因本批不得修改 `docs/t3/coverage.md` 且涉及产品降级选择，以下整理供协调者决策与登记 `DELAY`：

- **受影响行为**：A19 凭据安全存储（token 脱离 `localStorage`/`storage.json` 明文、接入 OS 密钥环/Secret Service、无密钥环时安全降级并提示）。
- **上游参考**：`T/packages/client-runtime/src/connection/credentialStore.ts`、`T/apps/desktop/src/linuxSecretStorage.ts`、`T/apps/web/src/connection/storage.ts:904-928`。
- **复现步骤与 NSH 版本**：NSH `0.10.1 (b799cb0)`。检查 `src/.nsh/types/nsh/*.d.ts`、`~/.nsh/runtime/web/nsh.js:2032-2056` 与 `~/.nsh/runtime/linux/nsh-linux-host`，仅存在明文 `Storage`（Web=`localStorage`，原生 Linux=`storage.json`），无系统密钥环模块。
- **建议框架修复**：在 NSH 原生运行时新增内置 `Keychain` / `SecretStorage` 模块（Linux Secret Service `libsecret` / KWallet、macOS Keychain、Windows Credential Manager、移动端 Keychain/Keystore），并明确 Web 端能力标志与无密钥环时的结构化错误码。
- **复测条件**：NSH 升级并提供受保护凭据存储 API（或仓库引入经批准的自研原生 `nshm` 密钥环扩展）后，实现生产 `CredentialStore` 适配器并在有/无密钥环两种 Linux 环境及 Web 端实测配对、重载、清除与删除。
- **待协调者决策（暂未切换生产路径）**：
  1. 原生桌面端：等待 NSH 上游提供安全存储 API，还是新增仓库级 Rust `nshm`（封装 `libsecret`/`KWallet`/平台密钥环）并通过 `nsh add --path` 接入？
  2. Web 端（无 OS 密钥环可用）：产品选择 **(a)** 仅内存会话（重启需重配对，安全但改变重载体验）、**(b)** 明确知情同意后回退 `Storage` 并展示“明文保存”警告、还是 **(c)** 由服务端 `HttpOnly; SameSite` 会话 Cookie 承载凭据（需跨组改造 `crates/cgear-server` 鉴权与 Direct-IP CORS/TLS）？

## 未覆盖项与剩余依赖

- **生产持久化路径尚未切换**：默认 `new ClientRegistry()` 仍将 `token` 与资料内联保存于 `cgear.environments`，待协调者确定上述降级/适配方案。
- **UI 接线**：`PairingDialog.tsx` / `SettingsDialog.tsx` 尚未展示 `credentialStorageCapability` 提示、`missingCredentialEnvironmentIds` 重配引导，也未提供“退出/清除凭据但保留地址”按钮。
- **撤销当前会话联动**：`ClientRegistry.revokeAuthorizedSession` 未在自撤销时自动调用 `clearEnvironmentCredential`（现有 `smoke.test.ts:1770` 会在撤销 `sess-1` 后继续复用连接调用 `createPairingInvite`；如要变更需协调者确认并同步调整 UI 与测试）。
- **多路由（A16 后续）**：`EnvironmentProfile` 仍为单地址结构；多地址 `alternateRoutes` 需与协调者及 UI 统一规划。
- **跨组契约/文档**：`docs/t3/coverage.md`（DELAY 条目）、`docs/t3/audit/delivery-matrix.md` 状态更新留给协调者统一处理。
