# A22 交接结果未知的只读提示与手动 Retry

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **基线**：`4987e264515104ced677da969fc19abda1aed32a`
- **修改范围**：
  - `src/ui/HandoffDialog.tsx`
  - `src/ui/handoffDialog.fixture.tsx`
  - `src/ui/handoffDialog.test.tsx`
  - `docs/t3/audit/a22-dialog-retry.md`（本记录）
- **未修改**：共享契约、`schema.sql`、`src/contracts.ts`、`src/runtime/`、服务端代码、`scripts/verify`、其他共享文档、其他 UI 模块、依赖、线上服务/真实配置/数据库。

## 1. 上游对照（`739704f1`）

| 上游位置 | 行为与本批采用点 |
| --- | --- |
| `apps/server/src/peer/handoff/ThreadHandoff.ts:663-1047`（`departOnce`，尤其 `:930-1025` 的 `confirmingImport` / `uncertain` 分支） | 已进入不确定投递状态后保留原移动 ID 与可恢复状态，不把结果当成确定失败或直接释放；确定拒绝才转入 failed。对应本批 C-Gear 协议：源 `handoff.status === "released"` 且 `error` 非空表示结果未知，保持只读锁定，不能取消解锁，只能手动重试原目标。 |
| `apps/web/src/components/chat/ThreadHandoffBanner.tsx:147-254` | `departed` 明确显示只读副本；`failed` 展示错误并提供 `Try again` 入口；接管按权限显示确认入口。对应本批：`released` 始终只读且无取消；仅带非空 `error` 的 `released` 额外显示未知结果说明与 `Retry handoff`，无 `error` 的 `released` 不提供重试。 |
| `apps/web/src/components/chat/ThreadHandoffDialog.tsx:34-43`, `:75-96` | 每次弹窗请求通过 `DialogWindow key={request.id}` 隔离，启动失败通过独立反馈而非污染下一次打开的表单。对应本批：保留既有 `dialogEpoch` / `actionToken` / generation 隔离及接管流程，重试动作同样按弹窗作用域丢弃迟到响应。 |
| `apps/web/src/components/chat/useHandoffProject.tsx:16-55` | 目标项目选择以 `{ environmentId, projectId }` 绑定目标环境，不在不同目标环境间沿用选中项目。对应本批：重试只使用 `record.targetProjectId` 与 `record.mode`，并按 `record.targetEnvironmentId` 唯一匹配有效 peer link；多条匹配不猜测。 |
| `packages/client-runtime/src/state/peerLinks.ts:193-237` | `adopt` / `start` / `cancel` 使用按 `environmentId + threadId` 的 `singleFlight` 并发策略。对应本批：保留动作防重入与忙态隔离，重试按钮禁用重复点击，失败后恢复可重试。 |

上游没有与 C-Gear `released + error` 完全相同的线缆状态；本批按现有 Direct-IP 协议与业务实现，不引入旧版本垫片或上游自动跳转流程。

## 2. 修复前缺口

1. `HandoffDialog` 只把所有 `released` 当作普通只读状态展示，未区分带 `error` 的结果未知状态，也没有手动重试入口；旧错误与“已成功释放”混在一起。
2. 首次 `/handoff/start` 返回 502 时，客户端仅记录请求错误；若本地线程快照尚未收到最新 `released + error` 状态，界面没有只读未知提示与 Retry。
3. 重试尚未定义如何选择目标链路：若沿用表单当前选中链路或目标项目/模式，可能偏离原交接目标；多条匹配链路也存在猜测风险。
4. 结果未知重试需要纳入既有弹窗并发隔离：重复点击、关闭重开、切换同 ID 线程/环境、迟到成功或失败都不能串写状态或清掉新动作忙态。

## 3. 本批实现

### `src/ui/HandoffDialog.tsx`

- **未知结果识别**：`isUnknownHandoffResult` 仅在 `status === "released"` 且 `error` 为非空白字符串时为真；`released` 且无 `error` 仍保持只读且不显示重试，不显示取消，不改变既有接管流程。
- **清晰只读提示**：所有 `released` 保留 `handoff-readonly-banner`；未知结果时文案明确“本机无法确认交接是否完成，线程保持只读并锁定在本机，取消无法解锁”，并新增 `handoff-unknown-result` 区块与 `Unknown result` 徽标。
- **手动 Retry**：新增 `handoff-retry` 按钮与 `handoff-retry-blocker` 说明。按钮仅在唯一匹配的有效目标链路存在时可用：`links()` 过滤已撤销链路后，按 `link.peerEnvironmentId === record.targetEnvironmentId` 精确匹配，数量必须恰为 1；没有目标项目、目标链路为 0 条或多条、来源仍受限时禁用并说明原因，不发送请求、不猜测链路。
- **重试请求参数固定**：发送 `{ linkId: 唯一匹配链路, targetProjectId: record.targetProjectId, mode: record.mode }`，确认与记录的目标环境、目标项目、模式一致；服务端按协议复用原 handoff id。
- **重复点击与忙态**：`actionBusy` 增加 `"retry"`；按钮 `disabled`/`busy` 与处理函数入口同时防重入，进行中显示 `Retrying…`。
- **成功/失败恢复**：成功响应清除本地旧 `error`（同样清理返回记录中仍携带的旧错误）并更新 `localRecord`，通过现有 `EnvironmentStore.reconcileThreadShell` 回填当前线程 shell；失败保留未知结果记录与 Retry 入口，显示错误且可再次重试。空错误 `released` 不进入重试分支。
- **迟到响应隔离**：重试复用 `dialogEpoch` 与 `actionToken`，响应和 `finally` 校验弹窗打开状态、代际、令牌、环境、线程及当前 handoff id / 目标/模式；关闭重开、切换环境或同 ID 线程、记录变化后的旧成功/旧错误均丢弃，旧 `finally` 不清空新动作忙态。
- **首发 502 快照回读**：`start` 捕获到 502 时先检查本地 store 是否已有 `released + 非空 error`；没有则通过现有 `registry.getConnection(env)` 的 Direct-IP `saved` 地址与 Bearer token 读取 `GET /api/threads/{thread_id}`，校验返回线程 shell 后调用现有 `store.reconcileThreadShell` 回填；回读命中未知结果时清除重复的顶层 502 错误，保留记录内错误与 Retry。回读失败仍保留原请求错误。未修改 runtime。

### fixture 与测试

- `src/ui/handoffDialog.fixture.tsx`：新增 A 环境 `t-released`（`ho-released-a`，`released` + 非空 error，`with-workspace`，目标 `env-peer-a` / `proj-one`）、A 环境 `t-released-clean`（`released` 无 error），B 环境同 ID `t-released`（`ho-released-b`，不同目标与错误）；增加选择按钮与 `mod+alt+r` / `mod+alt+t` / `mod+alt+g` 绑定，全部仍为隔离 fake network 与内存状态。
- `src/ui/handoffDialog.test.tsx`：fake network 增加 `GET /api/threads/*` 的 `onThreadDetail` 路由与可观测回调；保留既有 7 项隔离用例，新增 5 项，共 12 项：
  1. 未知结果只读提示与 Retry；混合链路/B 链路/已撤销链路中仅唯一匹配的 `link-a` 可用；重复点击禁用且仅发一次；首次重试失败保留错误与 Retry，第二次成功清除旧错误并回到普通只读；两次请求 body 均为相同 `link-a` / `proj-one` / `with-workspace`。
  2. 无 error 的 `released` 保持只读，不显示未知结果、Retry、取消或新交接表单，零 start 请求。
  3. 目标环境链路多条时禁用 Retry 并显示歧义原因；关闭重开后无匹配链路时显示缺少链路原因；两种情况均零请求、不猜测。
  4. 首次 `/handoff/start` 返回 502 且本地无最新快照时，通过 `GET /api/threads/t-shared` 回读并显示只读未知结果与 Retry；随后重试成功清除旧错误；起始与重试请求 body 相同。
  5. 跨同 ID 环境切换、关闭重开、重复点击与迟到响应：旧 A 环境成功不写入 B 环境；B 失败可重试；关闭重开后的旧失败不串写新尝试，新尝试忙态保持；最终成功清除错误。全部使用隔离 fake network，不接触真实服务/配置/数据库。

## 4. 验证记录

均在独立工作树、离线 fake network 与内存状态中运行；未接触线上服务、真实配置或数据库，未重启服务：

```bash
nsh check
nsh test src/ui/handoffDialog.test.tsx
nsh test src/ui/handoffAdopt.test.tsx
node scripts/check-repo.mjs
git diff --check
```

结果：

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/handoffDialog.test.tsx`：`12 passed, 0 failed`
- `nsh test src/ui/handoffAdopt.test.tsx`：`3 passed, 0 failed`（既有接管流程保留通过）
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- `git diff --check`：无输出/无空白错误

## 5. 缺口与未验证项

- 服务端修复由协调者另行进行；本批按协议假设服务端对同目标环境/项目/模式的 `released + error` 复用原 handoff id，并在成功后清除/返回清除后的错误。服务端真实行为未在本工作树修改或验证。
- 首发 502 的线程详情回读使用现有 `registry.getConnection(env)` 的 Direct-IP 凭据与 `GET /api/threads/{id}`，再经现有 `store.reconcileThreadShell` 回填；runtime 尚无独立 `fetchThreadDetail` 方法，未修改 runtime。仅在隔离 fake network 中验证。
- Retry 的链路唯一性基于本地 peer link 缓存；若用户在弹窗打开期间于其他地方变更链路，需关闭重开弹窗（或依赖既有刷新）更新缓存，界面不会在歧义时猜测。
- 未在真实双机、真实浏览器/Chromium、TLS 或线上服务上复验；重试成功清除的是客户端显示与 reconciled shell，后续仍以服务端 WS 快照为准。

## 2026-12-24 主线联验

主线已将 502 后的回读移到 ClientRegistry.fetchThreadShell 和 rpcClient，沿用标准超时、重定向拒绝、来源检查和响应校验。重试回执核对原交接、线程、两端环境、项目、模式及 released 状态。错误值以服务端实际回执为准。弹窗说明服务会在授权有效时定期重试。

使用隔离 debug 服务、临时 SQLite、回环模拟目标、打包 Web 与真实 Chromium 执行 `drive.mjs --handoff` 及 `CGEAR_VERIFY_HANDOFF_AUTO=1` 两种路径，各 11 步通过。首次投递返回 503，源端只读且不可取消。分别验证手动重试与无需操作等到下次服务扫描，两条路径均沿用同一交接 ID，最终清除重试按钮并保留源端只读。物理双机未测。
