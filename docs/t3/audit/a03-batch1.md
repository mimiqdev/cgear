# 阶段 3：本设备稍后提醒、筛选计数、到期恢复与 A02 选区对账（A03 第 1 批）

## 2026-12-23 主线集成

基于 `682ca3b` 集成 `c42856b`。忘记环境时，主线在本机存储写入队列中清理对应提醒，并通知侧栏移除缓存。凭据测试核对另一个环境的同 ID 记录和折叠偏好保留。侧栏观察到审批或新错误后会消费提醒，防止处理后重新隐藏。未加载侧栏期间已结束的短暂状态可能无法观察。

Chromium 首测在取消后马上重开时遇到旧 onClose 回调关闭新弹窗。依据 NSH 0.10.1 的 DialogProps 改用 onOpenChange 响应用户关闭，快速重开复测通过。已验证零时长报错聚焦、取消回焦、预设后重新加载保留提醒、手动恢复置顶线程。通过 `nsh check`、`nsh test` 324 项、隔离 Web 打包与 `node .agents/skills/verify/scripts/drive.mjs --approval` 45 步。证据目录为 `2026-12-23T14-10-32-405Z-6f30de47-ecf2-46d1-a4cf-e12490e5c680`。计时到期由无头测试验证，未做跨设备同步。

## 独立分支记录

- 日期：2026-12-23
- 基线：`e38be21`（独立工作树分支 `mmq/d0dafd69`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L22`（A03 线程筛选/稍后）
- 范围限制：仅新增独立稍后模块 `src/ui/sidebarSnooze.ts`、自定义稍后对话框 `src/ui/CustomSnoozeDialog.tsx` 与专属测试 `src/ui/sidebarSnooze.test.ts`、`src/ui/sidebarSnooze.fixture.tsx`、`src/ui/sidebarSnooze.test.tsx`，修改 `src/ui/sidebarOrganization.ts`、`src/ui/sidebarSelection.ts`、`src/ui/Sidebar.tsx`，以及本审计记录 `docs/t3/audit/a03-batch1.md`。未修改 `src/ui/SettingsDialog.tsx`、`src/ui/Workspace.tsx`、`src/runtime/*`、`src/contracts.ts`、`schema.sql`、`crates/*`、`.agents/skills/verify/*`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未伪造服务端支持，未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/packages/contracts/src/settings.ts`：`DEFAULT_SNOOZE_PRESETS`（60m / 180m / today 18:00 / tomorrow 09:00 / monday 09:00）与 `INDEFINITE_SNOOZE_UNTIL`（`"9999-12-31T23:59:59.000Z"`）。
  - `T/packages/client-runtime/src/state/threadSettled.ts`：`canSnooze`、`effectiveSnoozed`、`threadWokeAt`、`resolveSnoozePresets`、`pickSnoozePreset`、`snoozeWakeLabel`、`resolveCustomSnooze`、`localSnoozeDate`、`localSnoozeTime`、`nextSnoozeOccurrence`。
  - `T/apps/web/src/components/Sidebar.snooze.ts`：菜单打开时解析预设、选择时长预设时按当前时间重算、过期固定时间拒选。
  - `T/apps/web/src/components/CustomSnoozeDialog.tsx`：日期时间 / 时长双模式切换、未来时间与正数时长校验、`role="alert"` 错误提示。
  - `T/apps/web/src/components/Sidebar.tsx`：`SNOOZED_SHELF_EXPANDED_KEY`、`snoozed-header` 折叠分区、精确到期唤醒计时、`attemptSnooze` / `attemptUnsnooze`。
- 本地基线（`e38be21`）：
  - `src/ui/Sidebar.tsx` 仅有 `all` / `running` / `pinned` / `archived` 四档筛选，无计数、无稍后预设/自定义对话框、无 Snoozed 折叠区或到期恢复。
  - `src/contracts.ts::ThreadShell` 与服务端不包含 snooze 字段、RPC 或 `snoozePresets` 设置。本批严格实现为**仅本设备本地**能力（零 RPC 发出），在 UI 文案与注释中明确标注仅本机保存、不同步服务端。

## 改动内容

### 1. 新增 `src/ui/sidebarSnooze.ts`

- **本机持久化与隔离（NSH Storage）**：
  - 使用 `SIDEBAR_SNOOZE_STORAGE_KEY = "cgear.ui.sidebar.snooze"`，通过 NSH `Storage`（Web 与原生 Linux 通用异步接口）持久化 `{ entries, shelfExpanded }`，并提供 `AsyncStorageLike` 注入点以便隔离测试。
  - 写入通过 `storageMutationChain` 串行化，防止并发稍后/取消/到期清理相互覆盖。
  - 每条记录以 `threadIdentityKey(environmentId, threadId)` 为键，并校验记录内 `environmentId` / `threadId` 与键完全一致；损坏JSON、抛出异常的存储或单条非法记录会被安全丢弃而不影响其他合法记录。不同环境的相同原始 `threadId` 完全隔离。
- **预设与选择**：
  - 内置镜像上游 `DEFAULT_SNOOZE_PRESETS` 的本地默认预设，过滤今日已过期时间、按分钟去重、按最近到期排序，末尾追加 `Indefinitely`（`∞`）。
  - `pickSnoozePreset`：时长预设按点击时刻重算，固定时间预设保留展示时刻且拒绝已过期选项。
  - 未读取服务端 `snoozePresets`（待协调者接入设置与服务端契约）。
- **自定义校验与 DST 安全**：
  - `validateCustomSnooze` 同时支持日期时间（`YYYY-MM-DD` / `HH:MM`）和时长（`minutes` / `hours` / `days`，兼容小数逗号如 `1,5`）。
  - 拒绝过去日期、今日过去时刻、非法格式、日历进位（如 `2026-02-30`）、DST 缺失时刻、空/零/负/非数字/超上限时长，并返回具体出错字段（`"date" | "time" | "amount"`）供对话框定位焦点。
- **资格、提前唤醒与精确到期**：
  - `canSnoozeLocal`：拒绝已归档、子代理及 `waiting_approval` 线程。
  - `isEffectivelySnoozedLocal`：到期（`wakeMs <= nowMs`）、归档、进入 `waiting_approval`，或 `snoozedAt` 之后产生新 `error` 时自动返回 `false`，避免隐藏审批请求或新故障。
  - `computeSnoozeTickDelayMs`：无有限未来稍后项时返回 `null`（零空闲定时器）；存在有限项时按 `min(earliestWakeDelay, msToNextMinute, MAX_TIMEOUT_DELAY_MS)` 精准调度，既保证毫秒级到期恢复又保证分钟倒计时刷新。
  - `pruneExpiredSnoozeEntries`：到期时自动清理并写回 NSH Storage，同时返回过期记录以便界面展示 `Woke` 标记。
- **实时筛选计数**：
  - `computeSidebarFilterCounts` 计算当前项目作用域下顶级线程的 `all` / `running` / `pinned` / `snoozed` / `archived` 精确数量，与各筛选实际显示条数一致（`all` / `running` / `pinned` 自动排除当前生效的稍后项，子代理不计入）。

### 2. 新增 `src/ui/CustomSnoozeDialog.tsx`

- 支持 `presets` 与 `custom`（日期时间 / 时长）视图切换，可由行内时钟按钮、右键菜单（预设视图 / 自定义视图）或 A02 批量操作栏打开。
- 顶部固定显著提示 `This device only — saved in local browser/app storage. Does not sync to the server.`（`snooze-local-notice`）。
- 已有稍后记录时展示当前到期时间及 `Unsnooze`（`snooze-dialog-unsnooze`）。
- 日期模式提供 `Today` / `Tomorrow` / `Next week` 快捷按钮（不依赖原生未支持日历控件）；时长模式提供 `Minutes` / `Hours` / `Days` 切换。
- 校验失败时展示 `role="alert"` 的 `snooze-error` 并自动将焦点移回对应输入框（`dateInputRef` / `timeInputRef` / `amountInputRef`）。
- 打开时自动聚焦主控件；`Cancel` / `Escape` 不改动任何状态并通过 `onRestoreFocus` 将焦点归还触发控件。

### 3. 修改 `src/ui/sidebarOrganization.ts` 与 `src/ui/sidebarSelection.ts`

- `SidebarThreadFilter` 扩展 `"snoozed"`；`matchesThreadFilter`、`buildSidebarThreadRows`、`buildGroupedThreadRows` 增加可选的稍后状态参数（默认 `false`/空，保持所有既有调用与测试兼容）。
- `sidebarSelection.ts` 的 `BuildOrderedVisibleThreadEntriesInput` 增加可选 `snoozedKeys`；`BulkActionSummary` 增加 `snoozedCount` 与 `snoozableCount`（`summarizeBulkSelection` 支持可选 `snoozedKeys` 参数）。

### 4. 修改 `src/ui/Sidebar.tsx`

- 保留全部既有 A01、A02、A04、A06、A09 及筛选/行操作 `testID`；新增 `sidebar-scope-filter-snoozed`、`sidebar-scope-filter-count-*`、`sidebar-bulk-snooze`、`sidebar-bulk-unsnooze`、`sidebar-snoozed-section`、`sidebar-snoozed-header`、`sidebar-snoozed-count`、`sidebar-snoozed-list`、`snoozed-row-*`、`snoozed-wake-*`、`snooze-edit-*`、`snooze-thread-*`、`unsnooze-thread-*`、`thread-snoozed-*`、`thread-woke-*` 与对话框 `snooze-*` 系列 `testID`。
- 启动时从 NSH Storage 异步加载稍后记录与 `shelfExpanded` 状态；将加载时已过期记录标为 `Woke` 并裁剪持久化。
- 作用域弹窗的五个筛选按钮实时展示精确计数（`tabular-nums`）。
- 底部 `Snoozed · Local` 折叠区展示当前作用域及搜索下所有生效稍后项（按最近到期排序），支持展开/收起持久化、编辑时间与一键取消稍后；展开态参与 `orderedVisibleThreads()`，折叠态排除出 `orderedVisibleThreads()`，使 A02 的 `All` / `Range` / 选区对账与界面完全一致。
- 在 `applyLocalSnooze` 与 `unsnoozeLocalKeys` 中，当目标离开当前可见视图时显式清理选区与锚点，并给出单条合并反馈（避免被通用隐藏取消提示覆盖）。
- `handleSidebarEscape` 与 `escapeHandlesSelection` 在 `snoozeDialogTarget() !== null` 时让位给对话框 `Escape`，避免误清多选状态。
- 行悬停/聚焦操作栏与单行/批量右键菜单接入稍后入口（仅本机提示），已稍后行隐藏 `Pin` / `Fork` 快捷按钮以适应 `280px` 窄侧栏宽度。
- 到期恢复后自动回到正常项目列表并显示 `Woke` 标记（`thread-woke-${thread.id}`）；点击打开线程后自动清除该标记。
- 使用真实 `<Button ref>` 而非包裹 `<View ref>` 承载焦点归还目标，保证对话框关闭后焦点回到可聚焦控件：未修改回原按钮；已稍后且离开可见区时落到 `sidebar-snoozed-header`（或 `sidebar-project-scope`）；在 `snoozed` 筛选下取消稍后后落到 `sidebar-project-scope`。

### 5. 新增测试

- `src/ui/sidebarSnooze.test.ts`（7 项）：预设排序/去重/过期忽略/无限期、选择重算与过期拒绝、自定义校验与字段定位、审批/新故障/归档/子代理规则、唤醒标签与定时器上限及裁剪、真实 NSH Storage 跨环境隔离与损坏/抛错降级、筛选计数及 A02 `buildOrderedVisibleThreadEntries` 联动。
- `src/ui/sidebarSnooze.fixture.tsx` + `src/ui/sidebarSnooze.test.tsx`（3 项）：双模拟环境（均含重复 `shared-thr`）与真实 NSH Storage，验证：
  1. 初始与变更后实时筛选计数、`This device only` 提示、Escape 取消、预设稍后隔离重复 ID、A02 选区对账提示、折叠区持久化跨 remount 恢复、`snoozed` 筛选与批量取消稍后、全程零 RPC 发出。
  2. 自定义对话框对过去日期、非法日期 `2026-02-30`、`0`、`-5`、`abc` 触发 `role="alert"`，以及小数逗号 `2,5` 小时合法提交。
  3. 220ms 短时稍后通过真实定时器自动唤醒、回到普通列表并显示 `Woke` 标记、打开线程后清除标记并从 NSH Storage 裁剪。

## 调试中捕获并修复的问题

1. `Sidebar.tsx` 最初将焦点归还 ref 挂在包裹 `UiButton`/`UiIconButton` 的 `<View>` 上（不可聚焦），已改为直接挂载 `<Button ref>`。
2. 稍后隐藏已选线程时，反应式 `reconcileSelectionWithVisible` 会用通用警告覆盖 `Snoozed …` 提示；已在 `applyLocalSnooze` / `unsnoozeLocalKeys` 内同步清理选区并输出单条合并提示。
3. `nsh/test` 断言接口差异：`app.dispose()` 替代 `app.close()`，`app.clear()` 清空输入后再 `app.type()`，使用 `.toBe(true)` / `.length).toBe(0)` 替代 `toBeGreaterThan` / `toHaveLength`；筛选计数断言改为切片自 `THREAD STATUS` 以避开线程行状态文本 `"Running"`。

## 验证命令与结果

均在独立工作树与隔离内存/假网络下运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/sidebarSnooze.test.ts` | 通过（7/7，47ms） |
| `nsh test src/ui/sidebarSnooze.test.tsx` | 通过（3/3，2.3s） |
| `nsh test src/ui/sidebarOrganization.test.ts`（A01 回归） | 通过（6/6，45ms） |
| `nsh test src/ui/sidebarOrganization.test.tsx`（A01 回归） | 通过（2/2，420ms） |
| `nsh test src/ui/sidebarSelection.test.ts`（A02 回归） | 通过（8/8，45ms） |
| `nsh test src/ui/sidebarSelection.test.tsx`（A02 回归） | 通过（4/4，1.8s） |
| `nsh test src/ui/navigationHistory.test.tsx`（A06 回归） | 通过（2/2，607ms） |
| `nsh test src/ui/addProjectDialog.test.tsx`（A04 回归） | 通过（4/4，5.3s） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，531ms） |

## 未覆盖项与剩余依赖

1. **服务端同步与设置预设（留由协调者统一处理）**：
   - `src/contracts.ts` / `schema.sql` / `cgear-server` / `src/runtime/*` 尚无 snooze 字段、RPC、`settle`/未读联动或 `snoozePresets` 设置；当前仅使用本地默认预设且不同步跨设备。
   - 若未来移除已配对环境，建议协调者在 `src/runtime/storage.ts::cleanupEnvironmentLocalStateUnlocked` 中联动清理 `SIDEBAR_SNOOZE_STORAGE_KEY` 下对应环境的记录。
2. **仅静态/单元覆盖或待真实浏览器/设备实测的项**：
   - `Menu.popup` 右键菜单项（本批无子菜单层级，改为扁平项打开对话框）及真实触屏/指针悬停交互。
   - `document.activeElement` 级键盘焦点归还与读屏 `role="alert"` 播报未在真实 Chromium / Linux 原生窗口中实机点验（`nsh/test` 无 activeElement 读取断言）。
   - DST 夏令时跳变边界（`nextSnoozeOccurrence` 与不存在时刻校验）受当前容器时区限制未在 DST 时区实测。
   - `SettingsDialog.tsx` 的 `"Edit snooze options"` 入口、`A08` 通知对稍后线程的抑制、`Woke` 标记跨刷新持久化（当前仅内存记录到期瞬间，重载后直接回到正常列表）留待协调者后续接入。
   - 未修改 Rust 代码，未运行 `cargo test`；共享文档（`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md`、`coverage.md`）留由协调者统一更新。
