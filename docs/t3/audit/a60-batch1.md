# A60 批次 1：受控后台自动刷新（前端轮询回退）

2026-12-23 集成补记（原提交 `34c9851`）。增加回包时的操作状态复核，避免已在途的轮询覆盖回退确认期间的状态。NSH 368 项通过，含延迟响应测试。使用 `cargo build --offline --bin cgear` 和隔离打包 Web 执行 `drive.mjs --approval`，54 项通过。外部修改 README.md 耗时 1788 ms，切分支并提交后 1284 ms 更新，关闭检查器后 1800 ms 内无新状态请求。证据目录 `2026-12-23T14-46-54-882Z-73915484-65c4-4d7a-bf6f-466fe1758c10`。单次本机测量，未覆盖远程延迟。以下保留独立批次记录。

- **日期**：2026-12-23
- **基线提交**：`834aa6de592ac9debf21fe84d5c95ed99cc54778`（`834aa6d`）
- **上游参考提交**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
- **改动范围**：`src/ui/ChangesTab.tsx`、`src/ui/changesRefresh.ts`（新增独立逻辑模块）、`src/ui/changesRefresh.test.ts`、`src/ui/changesAutoRefresh.fixture.tsx`、`src/ui/changesAutoRefresh.test.tsx`、本记录
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、共享契约、schema、跨组接口、`docs/t3/audit/review-workspace.md`、`delivery-matrix.md`、`ROADMAP.md` 及其他任务文件

## 0. 明确标记：尚无推送

本批**没有实现也没有声称实现服务端推送/订阅**。C-Gear 当前既没有 `vcsSubscribeStatus` / `vcsSubscribeBranch` 契约与路由，也没有服务端 HEAD 文件监视、远端轮询或广播流。ChangesTab 只是在既有 HTTP 只读 API（`fetchVcsStatus`、`listVcsBranches`、`fetchCheckpoints`）之上增加受生命周期约束的**轮询回退**（`CHANGES_AUTO_REFRESH_INTERVAL_MS = 1500`）。因此：

- 更新延迟取决于轮询间隔与请求耗时，不是上游 `VcsStatusBroadcaster.streamStatus` / `streamBranchStatus` 的推送语义。
- 断线重连后的订阅恢复、事件序号/去重、服务端缓存与 watcher 复用均不在本批范围。
- 代码注释与本记录均明确标注“polling fallback / no server push”，未修改任何对外契约或路线图状态。

## 1. 上游与本地依据

- **上游参考（`T/`）**：
  - `apps/server/src/vcs/VcsStatusBroadcaster.ts`：`streamStatus`、`streamBranchStatus`、`refreshStatus`、`retainHeadWatcher`、`retainRemotePoller`；订阅驱动本地状态、HEAD 变更与远端轮询（`DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL` 等）。
  - `packages/contracts/src/git.ts`：`VcsStatusSubscriptionInput`、`VcsStatusStreamEvent`、`VcsListRefsInput`。
  - `apps/web/src/hooks/useLiveRefresh.ts`：可见性/交互感知的刷新调度；视图隐藏或空闲时不轮询，昂贵 diff 使用 `intervalMs: null` 只在显示时按最小间隔重验。
  - `apps/web/src/components/DiffPanel.tsx`（`useLiveRefresh` 调用与 `visible` gating）：面板隐藏时保留状态但不轮询，diff 不做无人请求的定时重载。
  - `apps/web/src/state/vcs.ts`：状态/分支重验与文档返回唤醒。
  - `apps/web/src/lib/documentActivity.ts` / `backgroundActivityReporter.ts`：可见性与后台活动门控参考。
- **本地审计**：
  - `docs/t3/audit/review-workspace.md` A60 行：状态与分支仅在进入线程、手动刷新或动作后请求；缺少推送式刷新、服务端广播和头部监视/远端轮询；验收要求不点刷新时外部修改、提交、切分支后 2 秒内状态与分支自动更新。
- **既有本地 API（未变更）**：
  - `src/runtime/registry.ts`：`fetchVcsStatus(env, tid, signal?)`、`listVcsBranches(env, tid, signal?)`、`fetchCheckpoints(env, tid, signal?)`、`fetchVcsDiff`、`fetchCheckpointTurnDiff`、`listVcsCommits`、`rollbackCheckpoint`。
  - `src/runtime/rpcClient.ts`：对应 `GET /api/threads/{threadId}/vcs/status`、`/vcs/branches`、`/checkpoints` 等，均支持 `AbortSignal`。
  - 既有检查点二步确认实现与测试：`src/ui/ChangesTab.tsx`、`src/ui/checkpointRollback.fixture.tsx`、`src/ui/checkpointRollback.test.tsx`。

## 2. 本批改动

### `src/ui/changesRefresh.ts`（新增独立模块）

- 明确定义轮询回退间隔 `CHANGES_AUTO_REFRESH_INTERVAL_MS = 1500`（满足 A60“2 秒内”验收窗口；注释明确尚无浏览器/服务端推送）。
- `gitStatusFingerprint` / `gitBranchesFingerprint` / `checkpointsFingerprint` 与 `sameGitStatus` / `sameGitBranches` / `sameCheckpoints`：对元数据做稳定指纹，后台轮询结果未变化时不重复写入 signal，避免无意义重算和 `onChangedFileCount` 抖动。
- `statusEntrySignature`：识别选中文件条目被移除或状态变化，用于清理失效选择。
- `isChangesRefreshVisible`：`active` / `inactive` 视为可见，`background` 暂停轮询。
- `canStartBackgroundChangesRefresh`：后台刷新必须同时满足可见、无进行中刷新、无变更操作/检查点确认占用。
- `nextChangesAutoRefreshDelay`：隐藏恢复时若已超过间隔则立即重验，否则补足剩余间隔，避免频繁显隐抖动请求。

### `src/ui/ChangesTab.tsx`

- **受控自动刷新（仅轮询回退，无推送）**：
  - 初始进入线程仍走手动刷新（显示 `loading`）；完成后按间隔调度受控后台刷新（`refresh("background")`）。
  - 后台刷新只读取状态/分支/检查点摘要，不拉取大 diff、提交列表或检查点 turn diff。
  - 请求携带 `AbortController.signal`；手动刷新、切换线程/环境、隐藏或卸载时中止过期请求。
- **区分手动与后台**：
  - 手动刷新（刷新按钮及动作后的刷新）继续设置 `loading`、清空错误并禁用刷新按钮；失败展示错误。
  - 后台刷新不切换 `loading`、不禁用刷新按钮、不显示加载态；后台失败静默忽略并保持已有数据，后台成功会在数据恢复时清理错误。
  - 手动刷新成功后对当前有效选择重载一次 diff（文件/branch_base/commit/checkpoint）；后台刷新只更新元数据，仅在选中文件条目消失或检查点引用失效时清理旧 diff，不重复加载大 diff。
  - 移除 `handleGitPull` 与 `confirmDiscard` 中已由手动刷新覆盖的重复主动 diff 重载，避免双请求。
- **生命周期与并发保护**：
  - `lifecycle()` 为 `background` 时清除定时器并中止后台在飞请求，恢复可见时按 `nextChangesAutoRefreshDelay` 立即或补时重验；`inactive` 仍视为可见。
  - 切换线程/环境：清除定时器、中止在飞请求、递增全部世代并重置刷新时间。
  - 卸载：`cleanup` 标记 `mounted = false`、清除定时器、中止在飞请求、递增世代；迟到响应不得回填状态或重新调度。
  - 请求乱序：每次刷新记录 `mine = ++generation` 与 `activeRefresh`，结果应用前校验 `mine === generation`、signal 未中止、`mounted`、当前 `environmentId`/`threadId` 与发起时一致；手动刷新可中止旧的后台请求。后台定时器仅在无在飞刷新时调度，避免重叠请求。
- **保留检查点确认**：
  - 检查点确认弹窗打开期间（`pendingRollback() !== null`）后台刷新暂停，弹窗不被刷新状态清空或关闭；取消零请求、确认后仍按既有二步确认与 `rollbackCheckpoint` 流程执行，成功后手动刷新并恢复后续轮询。
  - 既有 `checkpointRollback` 行为与测试保持通过。

### 测试（新增）

- `src/ui/changesRefresh.test.ts`：6 项纯逻辑测试，覆盖轮询间隔上限、元数据指纹对对象身份与真实变化的判断、检查点指纹、选中条目签名、后台刷新可见性/在飞/操作门控、隐藏恢复延迟计算。
- `src/ui/changesAutoRefresh.fixture.tsx` & `src/ui/changesAutoRefresh.test.tsx`：5 项 NSH UI 测试，使用隔离 fixture、假 HTTP 路由与手动时钟：
  1. 不点刷新时外部修改/切分支自动更新状态与文件列表；`background` 隐藏期间零请求；恢复可见后立即刷新并恢复轮询。
  2. 连续后台轮询不重载已加载 diff；后台请求挂起时刷新按钮仍可用、diff 保持；手动刷新挂起时按钮禁用，完成后只重载 diff 一次。
  3. 较早的后台响应晚于手动刷新返回时不覆盖新状态；挂起旧请求期间切换线程不污染新线程，后续仅轮询当前线程。
  4. 卸载后停止轮询并丢弃迟到响应；重新挂载后恢复初始加载与轮询。
  5. 检查点回退确认弹窗在多次轮询推进后仍保留且不触发后台请求；取消零请求；确认成功后才恢复后台轮询。

## 3. 验证命令与结果

本批未修改 Rust crate，未运行 `cargo test`；未接触线上服务、数据库或重启脚本。全部验证在隔离测试宿主与临时假网络路由中完成：

```bash
node scripts/check-repo.mjs
nsh check
nsh test src/ui/changesRefresh.test.ts
nsh test src/ui/changesAutoRefresh.test.tsx
nsh test src/ui/checkpointRollback.test.tsx
```

结果：

- `node scripts/check-repo.mjs`：**PASS**（`5 structural checks, 0 violations`）
- `nsh check`：**PASS**（`No type errors in src`）
- `nsh test src/ui/changesRefresh.test.ts`：**PASS**（6 passed, 0 failed）
- `nsh test src/ui/changesAutoRefresh.test.tsx`：**PASS**（5 passed, 0 failed）
- `nsh test src/ui/checkpointRollback.test.tsx`：**PASS**（4 passed, 0 failed）

## 4. 未覆盖项与剩余依赖

1. **服务端推送订阅与广播（仍缺）**：`vcsSubscribeStatus` / `vcsSubscribeBranch`、`VcsStatusStreamEvent`、服务端 HEAD watcher、远端轮询、订阅重连补漏与去重均由协调者统一排期；本批只是 1.5 秒前端轮询回退，未改共享契约/schema/服务端，也不应将本批视作 A60 推送能力完成。
2. **快照字段与操作结果分类（仍缺）**：`GitStatusSnapshot` 的 `isRepo`、`hasPrimaryRemote`、`hasUpstream`、`aheadOfDefaultCount`、工作树统计、分支变更、PR 摘要、`refsRevision`，以及 `git_pull`/`git_push` 分类与 `git_init` 仓库种类等仍依赖共享契约与服务端改动（`review-workspace.md` A60 原列差距），本批未触碰。
3. **后台刷新范围限制**：后台轮询只更新状态、分支列表与检查点列表；commit/branch_base/检查点 diff 内容与文件内容变化仍需手动刷新或重新选择，避免无人请求时反复拉取大 diff。A66 的按需分组加载/缓存/续读未覆盖。
4. **真实浏览器与服务端端到端**：未跑真实 `cgear-server` + 浏览器 Web 宿主联合验证；隐藏/恢复由 NSH `lifecycle()` 与手动时钟驱动，原生桌面最小化/休眠唤醒、真实网络延迟与并发重排留待集成验证。
5. **未运行全量套件**：仅运行上述对应检查与测试，未执行全量 `nsh test`、Web 打包或 Rust 测试；若协调者集成时需要可补跑。

## 2026-12-24 本地 Git 状态订阅

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/git.ts`、`apps/server/src/ws.ts`、`apps/server/src/vcs/VcsStatusBroadcaster.ts` 与 `apps/web/src/components/GitActionsControl.tsx`。此前“无推送”仅描述首批实现。

- `subscribeVcsStatus` 需要 OrchestrationRead。每连接最多 32 个线程，服务端从线程解析工作区。相同根目录共享本地 Git 读取，成功后间隔 1 秒，失败后间隔 3 秒。每个订阅单独校验线程绑定与读取检查点。最后一个订阅释放后停止采样。
- `vcsStatus` 携带线程与订阅 ID。新订阅等待新采样，后续只推送变化快照。旧连接和旧订阅的迟到帧不覆盖新结果。不可用时发送空快照，Changes 恢复 1.5 秒 HTTP 回退。面板卸载、进入后台、确认回退或执行前台操作时释放订阅。
- 未执行 fetch。未实现原生 HEAD 监视、后台远端轮询、独立分支订阅、按需省略文件列表或 refsRevision。变更时发送完整快照，不自动重读大 diff。
- `nsh check`、`nsh test` 全部 522 项通过。隔离 Web 打包与 `drive.mjs --approval` 首轮通过 96 项，外部编辑 1281 ms，切分支并提交 779 ms，期间无新增状态 HTTP 读取，关闭确认退订。单机测量不代表远程延迟。
- 修正共享订阅重连可能重放上次采样的问题后，`cargo test --offline --workspace -- --test-threads=1` 365 通过、1 忽略、0 警告，含另一客户端在线时的重连测试。重建 release 后 Chromium 再测 96 项通过，编辑 1280 ms，切分支并提交 780 ms。证据目录 `2026-12-23T18-28-26-921Z-d8684d4e-ce1a-490e-9f26-4e727035789c`。

## 2026-12-24 跟踪分支与默认基准

对照 T3 Code `739704f1` 的 `apps/server/src/vcs/GitVcsDriverCore.ts:readStatusDetailsRemote`、`computeAheadCountAgainstBase`、`apps/web/src/components/GitActionsControl.logic.ts` 与 `packages/contracts/src/git.ts`。

- HTTP 和 WebSocket 共用 `GitStatusSnapshot`。新增 `hasPrimaryRemote`、`isDefaultRef`、`hasUpstream`、可选 `upstreamRef` 和 `aheadOfDefaultCount`。无上游时，非默认分支以相对默认基准的提交数填充 ahead。已跟踪时，ahead、behind 只反映与上游的分歧。
- 本地解析主远端的 HEAD，缺失时尝试远端和本地 main、master，使用完整引用名以避开同名标签。不抓取远端，不推断无基准时的提交数。未实现上游所有基准优先级、缓存或托管平台默认分支发现。
- Changes 已跟踪时显示双向计数，未跟踪时按情况提示本地、无上游或相对基准的新增提交。分支未附着时隐藏计数。仅跟踪关系变化也能触发更新。
- `cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1` 135 项通过，含未出生分支、同名标签、非 origin 远端、分离 HEAD 与上游和默认基准不同的场景。NSH 类型检查与 529 项测试通过。隔离 Chromium 99 项通过，验证本地新增 1 个提交与推送后上游同步两种展示。证据目录 `2026-12-23T18-33-49-190Z-40e02a42-ab24-4ecb-adaa-37a9f13555ad`。

## 2026-12-24 逐文件操作

参考 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/vcs/GitVcsDriverCore.ts` 中 commitPathspecs。C-Gear 使用相对工作区的字面路径暂存、取消暂存和丢弃，避免通配符、字符类或 Git 特殊路径语法误选邻近文件。丢弃前分别检查索引和 HEAD，已暂存删除可从 HEAD 恢复。恢复命令失败直接报错，避免误删工作文件。

隔离临时仓库 workspace_integration 21 项、服务端 peer_handoff_integration 5 项通过。特殊文件名操作未在浏览器实测。

## 2026-12-24 订阅期间刷新上游与 Linux 目录监视

本节更新上述未执行 fetch 的历史结论。核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/vcs/VcsStatusBroadcaster.ts` 第 996–1122、1424–1476 行、`GitVcsDriverCore.ts` 第 2782–2820、3546–3577 行、`packages/contracts/src/settings.ts` 与 `apps/web/src/components/settings/BackgroundActivitySettings.tsx`。

- 环境设置 `automaticGitFetchInterval` 使用毫秒，默认 30000，0 关闭，正数至少 1000。General 页按秒编辑，支持搜索和 5 秒步进。更改在后续调度检查生效。
- 仅有效且有操作权限的订阅可在可写线程启动抓取。首次可立即执行，按公共 Git 目录与远端共享调度，空闲和失败分别退避至 5 和 15 分钟，以配置值为下限。超时 5 分钟，退订取消所属任务。普通 HTTP 读取和仅有只读订阅者的工作区不会发起抓取。
- 当前分支无跟踪远端、分离 HEAD、本仓跟踪、目标超出该远端跟踪命名空间的 refspec 均跳过。抓取禁用交互、钩子、标签自动跟随、递归子模块、prune、自动维护和 FETCH_HEAD 写入。
- Linux 通过 rustix inotify 监视各检出目录的 HEAD、index、HEAD.lock 移除和本地及公共 reftable 的 tables.list。按目录监听以跨越原子替换，事件后等待 60 毫秒合并刷新。目录失效时释放监视器并限频重建。各平台都保留共享轮询，用于普通文件编辑和事件遗漏。
- 远端刷新批次的全量回归通过 Rust 427 项、NSH 644 项、类型检查和隔离打包 Chromium `drive.mjs --approval` 137 项，含关闭抓取和恢复 30 秒的持久化。加入 Linux 监视后重跑 `vcs_branch_refs` 12 项和 `a47_command_output_integration` 的两个 `vcs_` 用例，均通过。临时仓库中上游提交改变两个订阅者看到的落后数，HEAD、暂存文件及 FETCH_HEAD 不变。结构和审计脚本通过。
- 未覆盖公网 SSH、真实 reftable 仓库或非 Linux 原生监视。reftable 用例模拟元数据写入。未移植 T3 私有对象暂存目录、电池策略、独立分支订阅和 refsRevision。抓取对象使用本地 Git 对象库。

## 2026-12-24 A60 / A62 独立分支订阅

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/ws.ts:4880`、`apps/server/src/vcs/VcsStatusBroadcaster.ts:readHeadBranch`、`refreshBranchStatusCore` 和 Web `BranchToolbarBranchSelector.tsx`。历史 RPC 初筛保留原基线，当前入口已从手动查询扩展到 WS。

- `subscribeVcsBranch`、`unsubscribeVcsBranch` 与 `vcsBranch` 按 threadId 和 subscriptionId 管理。要求 orchestration:read，沿用单连接 32 个 VCS 订阅上限。分支、详细状态和 PR 退订互不影响。每次发送前复核工作区归属。非仓库与分离 HEAD 分别用 isRepo=false 和 isRepo=true 配合 current=null 表示。
- 同目录的分支观察者共享读取。分支通道仅查询 symbolic-ref，必要时查询 rev-parse，避免列出文件、扫描全部引用或拉取远程。Linux 复用 HeadWatch 实现，事件合并 60ms，监视可用时每 5 秒兜底，其他平台每秒读取，异常时 3 秒重试。底栏在首次列表读取后监听，离开前台、切换线程或执行分支操作时释放，重连后重订，收到不同检出状态才重读分支列表。
- 与上游仍有差异。详细和轻量订阅同时存在时，各自保留一个目录观察器。没有对外暴露单调 revision 或 refsRevision，当前检出分支名称不变时不会主动刷新全部候选引用。实际远程网络和非 Linux 宿主未验证。

隔离验收通过。只读 WebSocket 测试覆盖初始分支、过期退订、外部切换、分离 HEAD、退出分支流后单独订阅详细状态。运行时夹具覆盖重连、旧 ID 和末位监听者释放。隔离 Chromium 在关闭 Changes 后验证收到 main 分支帧、底栏显示 main，且未重启详细状态读取。Rust 离线全工作区 443 项通过，默认忽略 2 项，NSH 类型检查、674 项测试、Web 打包与 Chromium 147 项通过。

### 2026-12-24 · A60/A62 引用变化

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 VcsStatusBroadcaster.ts、GitVcsDriverCore.ts、packages/client-runtime/src/state/vcs.ts 和 BranchToolbar.tsx。T3 用引用版本使分支查询失效。C-Gear 对已有 for-each-ref 全集（含完整提交、被遮蔽及页外引用）计算 52 位指纹，分支分页和详细 WS 的 branches.refsRevision 共用该值。只比较相等性，非仓库返回 0。

打开中的分支菜单仅旁听已有详细订阅，保留筛选和查询。基点列表随引用变化重读，翻页遇到不同版本重置游标。仅打开分支菜单不会启动后台 fetch，未开详细订阅时仍需重新打开或刷新。后台不会自动重载大补丁。

隔离 vcs_branch_refs 13 项、a47_command_output_integration 的 vcs_ 3 项通过。打包 Web 的 --pr-worktree 6 项通过，含远程跟踪引用本地增删后已打开的 Remote 列表随之增删，原检出仍为 main。未连接真实远端。
