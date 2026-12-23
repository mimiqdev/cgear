# A22 交接弹窗并发、切换与迟到响应隔离

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **基线**：`6de52871eedd69b44e52480db2c79af2fe5ef2d6`
- **修改范围**：
  - `src/ui/HandoffDialog.tsx`
  - `src/ui/handoffDialog.fixture.tsx`（新增独立 fake-network fixture）
  - `src/ui/handoffDialog.test.tsx`（新增隔离 UI 测试）
  - `docs/t3/audit/a22-dialog.md`（本记录）
- **未修改**：共享契约、`schema.sql`、`src/runtime/`、`src/contracts.ts`、`scripts/verify`、其他 UI 模块、既有 `handoffAdopt.fixture.tsx` / `handoffAdopt.test.tsx`、依赖与线上/真实配置/数据库。

## 1. 上游对照（`739704f1`）

| 上游位置 | 行为与本批采用点 |
| --- | --- |
| `apps/web/src/components/chat/ThreadHandoffDialog.tsx:34-45`, `:75-97` | 弹窗宿主以 `DialogWindow key={request.id}` 隔离每次打开；启动转交前先关闭弹窗，失败经 toast 而不是写入下一次打开的表单；目标选项/项目状态随弹窗请求隔离。C-Gear 保留 Direct-IP 预览、取消和接管确认业务，不改成上游“移动后自动跳转”流程。 |
| `apps/web/src/components/chat/useHandoffProject.tsx:16-55` | 目标项目选择以 `{ environmentId, projectId }` 绑定目标环境；切换目标环境不会沿用旧项目的选中值。对应本批：切换环境/线程/目标项目后清理并校验旧预览与旧表单错误。 |
| `apps/web/src/components/chat/ThreadHandoffBanner.tsx:83-137`, `:159-165`, `:237` | 接管按 `canAdopt` 权限决定是否展示动作，操作期间有独立 busy，失败后保留重试入口；取消/失败重试有独立 busy 与错误反馈。对应本批：接管确认重新校验 full-access、fenced、当前线程/来源，失败后可重试。 |
| `packages/client-runtime/src/state/peerLinks.ts:193-237`, `:297-323` | `adopt` / `start` / `cancel` 使用按 `environmentId + threadId` 的 `singleFlight` 并发策略；启动前检查受限来源、已有 handoff 与忙态条件。对应本批：重复点击去重，动作身份包含环境与线程，旧动作的忙态/错误不得清掉新动作。 |
| `apps/web/src/components/chat/threadOverlayRetention.ts:48-62` | 线程弹窗按线程作用域登记并在线程不再展示时关闭；同线程重新打开是新的请求。对应本批：关闭/重开弹窗递增作用域代际，迟到响应全部忽略。 |

## 2. 修复前缺口核实

1. **关闭弹窗不使在途请求失效**：`HandoffDialog` 在 `!open` 时仅清空 `lastOpenKey`，没有递增 links/preview/adopt 代际，也没有清理 `linksLoading`、`actionBusy`、`actionError` 等状态。关闭期间到达的响应可写入旧状态；重开后旧 `finally` 可能把新动作的 `actionBusy` 清空。
2. **转交/取消没有作用域与请求身份校验**：`start`、`cancel` 仅依赖共享 `actionBusy` 防重入，响应返回后不校验弹窗是否仍打开、环境/线程是否仍是发起时的目标，也没有请求令牌；切换到另一个环境里同 ID/同名线程时，迟到成功/错误会写入 `localRecord` 或 `actionError`，旧 `finally` 会清掉新请求的忙态。
3. **`localRecord` 只按 `threadId` 归属**：跨环境存在相同 thread ID（同名线程）时，旧环境返回的 handoff record 会被新环境的 `currentHandoff` 采纳。
4. **预览没有绑定目标链路/项目身份**：预览只在少数路径清空，自动链路切换（链路刷新/撤销后改选首项）没有使旧预览失效；`startBlocker` 只判断 `preview() !== null`，目标项目或链路变化后可能用旧预览放行转交；目标项目变化也没有清掉旧预览错误。
5. **链路刷新忙态/错误未随作用域重置**：`linksLoading` 不在作用域重置中，切换环境或关闭弹窗时不会清掉；旧环境的刷新错误只按 generation 判断，没有核对弹窗打开状态与当前环境。
6. **接管确认资格只在按钮渲染层部分约束**：`confirmAdopt` 没有再次核对 `adoptConfirming`、`canAdoptOrigin()` 与当前 fenced origin；确认面板打开后若会话降回受限权限，确认按钮仍可点击并发出请求，面板内也没有权限提示。接管返回不校验当前环境和线程是否未变，迟到错误/成功可能串写；`!isOriginFenced()` 时没有清掉旧的 `adoptError`。
7. **重复点击与失败恢复边界**：预览按钮/提交未在事件处理内防重入；同一目标项目重复点选会重复清空发请求；预览失败、转交失败、取消失败、接管失败后的清理/重试路径缺少统一的作用域保护。

## 3. 本批实现

### `src/ui/HandoffDialog.tsx`

- 引入弹窗作用域代际 `dialogEpoch`、动作令牌 `actionToken`、链路/预览 generation；`cleanup` 与关闭、环境/线程切换统一调用重置：递增全代际与令牌，清空链路、目标项目、预览、模式、本地记录、所有 loading/error/busy、接管确认/错误/成功状态（包括原先遗漏的 `linksLoading`）。
- `localRecord` 保存 `{ environmentId, threadId, record }`；`currentHandoff` 仅在环境与线程都匹配时合并本地记录，避免同 ID/同名线程串写。
- `loadLinks`：响应错误与 loading 清理必须同时匹配 generation、弹窗代际、`open` 与当前环境；手动刷新按钮防重复触发。
- 自动链路选择（可用列表为空或原选中链路失效）会同时清空预览与动作错误；切换链路/目标项目立即失效旧预览并清空表单错误。
- 预览保存 `{ key, response }`，key 包含 `[environmentId, threadId, linkId, targetProjectId]`；`activePreview` 仅在 key 与当前上下文一致时可见/可用于转交。`runPreview` 校验 busy/loading、弹窗打开、代际、环境/线程与 key，旧成功/错误均忽略；失败后清空预览并允许重试；目标项目/链路/线程/环境变化后旧预览不可用于 `start`。
- 转交/取消：发起时记录代际与 actionToken；成功/错误与 `finally` 仅在令牌、代际、打开状态、环境、线程全部一致时写入或清 busy；转交错误额外核对目标链路/项目/模式未变（成功记录仍按线程实际目标展示，避免隐藏已发生的交接）；取消结果额外核对当前 handoff id 未变。
- 接管：`confirmAdopt` 再次校验 `adoptConfirming`、`canAdoptOrigin()`（full-access）、当前线程 fenced origin；成功/错误校验令牌/代际/环境/线程/来源 linkId，失败保留确认面板并可重试；权限不足时确认按钮禁用，确认面板内显示权限提示；来源解除受限时清理确认与错误。
- 保留全部既有 `testID`、文案与 Direct-IP 业务（预览、转交、取消、显式接管确认）。

### 测试与 fixture

- `src/ui/handoffDialog.fixture.tsx`：双环境（`env-a:7331` / `env-b:7332`）真实 `ClientRegistry` + `HandoffDialog`，预置同 ID/同名线程、两个 offered 线程、两个 fenced 线程；仅用 NSH fake network 配对与 `/api/peer-links`、`/handoff/*` 路由，并通过包装 registry 方法提供可释放的延迟门，不访问真实网络/服务/数据库。键盘绑定供弹窗打开时切换环境/线程、释放响应、切换权限与开关延迟。
- `src/ui/handoffDialog.test.tsx`（7 项，全部通过）：
  1. 预览切换目标项目时旧成功/旧错误不串写，忙态保留在最新请求，失败后重试恢复；核对请求链路与项目 body。
  2. 切换同 ID/同名环境线程时旧预览/旧转交成功不串写、旧忙态不清新忙态，转交结果写入正确环境线程。
  3. 取消切换同 ID offered 线程时旧成功不串写，当前请求失败后可重试成功且错误清除。
  4. 接管切换同 ID fenced 线程时旧成功/错误不串写、新忙态保持，失败后重试成功解除 fenced。
  5. 接管确认在 active 环境权限降为 limited 时禁用且零请求，恢复 full-access 后可继续；关闭重开弹窗忽略旧接管错误并保持新忙态，当前失败后可重试成功。
  6. 关闭重开弹窗后进行新转交时忽略旧失败、保持新忙态、重复点击被禁用，成功后显示新记录。
  7. 链路刷新关闭重开及切换环境时旧错误不串写、新忙态保持；关闭重开预览后旧响应不覆盖新预览。

## 4. 验证记录

全部在独立工作树、离线 fake network 与内存状态中运行；未接触线上服务、真实配置或数据库，未重启服务：

```bash
nsh check
nsh test src/ui/handoffAdopt.test.tsx
nsh test src/ui/handoffDialog.test.tsx
node scripts/check-repo.mjs
git diff --check
```

结果：

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/handoffAdopt.test.tsx`：`3 passed, 0 failed`（保留既有测试与选择器，全部通过）
- `nsh test src/ui/handoffDialog.test.tsx`：`7 passed, 0 failed`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- `git diff --check`：无输出/无空白错误

## 5. 剩余缺口与未验证项

- 本批只做客户端 `HandoffDialog` 状态隔离；服务的最终并发/权限/回执一致性仍以既有 Rust 交接测试与基础服务行为为准，未新增或修改服务端接口。
- 客户端旧请求通过代际/令牌丢弃而不是 AbortController 取消；底层 HTTP 请求仍可能完成，对界面状态无影响。
- 关闭弹窗会丢弃本地乐观的 start/cancel 结果，之后依赖服务端 WS 快照或重新读取显示；未在真实双机网络故障、真实浏览器/Chromium 或线上服务上重复验收。

## 主线集成复验 · 2026-12-24

合并 `d551308` 后通过 `nsh check`、全量 `nsh test`（631 项）与隔离 Web 打包。Chromium `drive.mjs --handoff` 9 项通过，包含导入历史、来源回跳、受限交接、取消和接管后运行权限保持。证据目录 `2026-12-23T20-42-40-805Z-9b661830-7d8a-4851-b759-7fcc687ad5ef`。跨环境同 ID 迟到响应仅在无头夹具验证，物理双机未测。
