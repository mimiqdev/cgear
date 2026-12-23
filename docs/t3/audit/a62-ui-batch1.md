# A62 分支选择 UI：来源/当前标注、过滤分页重试、键盘回焦与切换隔离（批次 1）

2026-12-23 集成更正（原提交 `c23db40`）。以下服务端缺口描述仅适用于原基线。`84c2095` 已实现[纯本地刷新、Unicode 检索、排序与遮蔽](a62-batch1.md)。界面只提升当前分支，保留其他引用的服务端顺序，避免默认远程被普通本地分支挤到后面。NSH 385 项、隔离 Chromium `drive.mjs --approval` 57 项通过。临时仓库实测 56 条本地引用分两页、单条远程跟踪引用、CAFE 搜出 café 和 Esc 归还焦点。证据目录 `2026-12-23T14-59-54-564Z-27a72cf2-e2f5-4076-b66e-bea3aa5dcb80`。未连接外部远程或实测物理 IME。

- 日期：2026-12-23
- 本地基线：`619261bc42531d8147e58d765a23df232484e6fc`
- 分支：`mmq/0ae71437`（独立工作树）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 4 · [`review-workspace.md`](review-workspace.md#L16)（A62 分支选择）
- 上游参考：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`）
- 改动范围：仅修改 `src/ui/BranchToolbar.tsx`；新增专属辅助模块 `src/ui/branchToolbar.ts`、专属测试 `src/ui/branchToolbar.test.ts` / `src/ui/branchToolbar.fixture.tsx` / `src/ui/branchToolbar.test.tsx` 与本记录 `docs/t3/audit/a62-ui-batch1.md`。
- 未改动：共享契约（`src/contracts.ts`、`crates/cgear-contracts`）、SQLite schema、`crates/*`、`src/runtime/*`、其他 UI 文件、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-workspace.md`、路线图与其他任务文件；未接触线上服务、真实 DB，未重启服务，未再委派。

## 1. 上游与本地依据

- 上游 `T/`：
  - `T/packages/contracts/src/git.ts:85` `VcsRef`（`name`/`isRemote`/`remoteName`/`upstreamRef`/`current`/`isDefault`/`worktreePath`）、`:151` `VcsListRefsInput`、`:317` `VcsListRefsResult`（`isAtRepositoryRoot`/`isRepo`/`hasPrimaryRemote`/`nextCursor`/`totalCount`）。
  - `T/apps/server/src/vcs/GitVcsDriverCore.ts:10170` `listRefs`：`refresh` 只刷新本地引用/仓库路径快照，不执行联网 fetch；`:10293` 注释“Current first, then defaults, then the rest, with locals ahead of remotes in each tier”与 `pageRefSegments`/`partitionRemoteRefs`；远程同名/遮蔽与默认分支排序在该文件实现。
  - `T/packages/shared/src/git.ts:418` `refSearchMatcher`（小写化、NFD 分解与希腊 final sigma 折叠）、`:441` `dedupeRemoteBranchesWithLocalMatches`。
  - `T/apps/web/src/state/queries.ts:268` `usePaginatedBranches`（游标分页合并、查询期间保留旧列表、失败错误与 `loadNext`）；`T/apps/web/src/components/BranchPicker.tsx:23,211` 组合框键盘/选择状态、`BranchPickerRefItem` 的 `current`/`remote`/`default`/`worktree` 徽标与输入键盘导航；`T/apps/web/src/components/BranchToolbarBranchSelector.tsx:302-365` 打开时加载/刷新、查询与当前分支解析、`:922` `BranchPicker` 接线。
- 本地基线 `C/` @ `619261b`：
  - `crates/cgear-workspace/src/vcs.rs:582-698` `git_list_branches_paged`：`refresh` 仍执行 `git fetch --prune`；查询使用 `to_ascii_lowercase`（仅 ASCII 大小写）；顺序取决于 `git for-each-ref`，无 current/default 排序。
  - `crates/cgear-server/src/workspace_api.rs:777-814` `get_vcs_branches`：透传 `refresh`、`refKind`、`includeMatchingRemoteRefs`、游标与限制。
  - `crates/cgear-contracts/src/workspace.rs:185-214` `GitBranchInfo` / `GitBranchesSnapshot`：当前仅有 `name`/`current`/`upstream`/`headSha`/`isRemote`/`remoteName` 与 `current`/`branches`/`hasMore`/`nextCursor`/`totalCount`；缺 `isDefault`、`worktreePath`、`upstreamRef`、`isRepo`、`isAtRepositoryRoot`、`hasPrimaryRemote` 等字段。
  - `src/ui/BranchToolbar.tsx` 既有缺陷：
    1. `Local` 过滤在查询非空时向服务端发送 `includeMatchingRemoteRefs: true` 且客户端分支筛选未排除远程，远程匹配混入 Local 视图；过滤键与分页状态也未绑定，切筛选/刷新时旧分页可被误 append。
    2. 列表未按当前分支优先排序；无当前/来源徽标（只有远程名或勾选图标），未利用 `upstream` 字段。
    3. 刷新直接传 `refresh: true`，命中服务端 `git fetch --prune` 联网语义；按钮只写 `Refresh branches`。
    4. 未筛选加载失败时直接清空 `branches`/`hasGitRepo` 隐藏触发器，无错误重试入口；筛选/append 失败无明确重试，旧列表、游标、`totalCount` 状态混杂。
    5. 键盘只能点击鼠标，搜索框无 ArrowUp/ArrowDown/Enter 选择，关闭后无显式焦点回触发器保障。
    6. 切线程/环境时共享异步 `checkoutVcsBranch`/`createBranch` 续体、延时搜索与加载响应未绑定上下文；旧线程/h 成功会关闭新弹层、写错错误并重载旧分支，旧 `branches` 在新加载前短暂残留，`busy` 也被旧请求跨上下文写回。

## 2. 本批改动

### 2.1 新增纯逻辑模块 `src/ui/branchToolbar.ts`

- **查询与过滤**：
  - `createBranchSearchMatcher` 移植上游 NFD 分解、小写与 final sigma 折叠（ASCII 名与查询保持 ASCII 折叠规则）。
  - `filterBranchesForView` 严格区分 `local`（仅非远程）、`remote`（仅远程）、`all` 并按查询匹配；修正 Local + 查询混入远程。
- **排序与当前分支**：
  - `sortBranchesForDisplay` 仅按现有真实字段排序：当前本地分支最前，其后本地、再远程，各层保持服务端原始相对顺序；不伪造缺失的 `isDefault`/`worktreePath` 优先级。
  - `snapshotCurrentBranchName` / `resolveCurrentBranchName` 仅从快照 `current`、本地标记 `current`、上次已知或线程 `workspace.branch` 回退，远程 ref 永不误判为当前。
- **分页与请求选项**：
  - `branchRefKey` 以 `local:`/`remote:` 前缀区分同名引用；`mergeBranchSnapshot` 按该键去重合并分页，保留当前分支回退、最新 `nextCursor`/`hasMore`/`totalCount`。
  - `branchListQueryKey` 绑定 `(refKind, trim(query))`；`buildBranchListRequestOptions` 产出 `{ refKind, cursor, limit, query? }`，**永不发送 `refresh` 或 `includeMatchingRemoteRefs`**；默认 `limit=50`、非法游标回 0。
  - `canRequestBranchLoadMore` 仅在已加载分页键匹配当前筛选、无加载错误、无 pending 加载/更多/动作且存在 `hasMore` 与 `nextCursor` 时允许加载更多。
- **标注与键盘/焦点辅助**：
  - `isCurrentLocalBranch`、`branchRefBadge`（`current` accent / `local` neutral / `remote · <remoteName>` info，缺 `remoteName` 时只显示 `remote`）、`branchRefUpstreamLabel`、`branchRefAccessibilityLabel`（仅在字段存在时读 `remoteName`/`upstream`/`headSha`，不编造 default/worktree）。
  - `initialBranchHighlightIndex`、`resolveBranchHighlightIndex`、`moveBranchHighlightIndex`（当前分支优先、上下循环、越界钳位）。
  - `shouldRestoreBranchTriggerFocus`（取消/选择/程序关闭回焦；`pressOutside`/`backdropPress`/`focus` 不抢焦点）、`formatBranchLoadError`。

### 2.2 修改 `src/ui/BranchToolbar.tsx`

- **请求与分页状态机**：
  - 接入 `branchToolbar.ts`，用 `loadedKey` 将已加载快照绑定到 `(refKind, query)`；旧视图/旧响应不显示分页页脚，不误 append。
  - 每次请求先校验 `(environmentId, threadId, contextEpoch)`，再校验请求 `generation`；结果、失败、finally 均仅在仍属同一上下文与最新请求时写状态。
  - 过滤切换、搜索防抖（150ms）与刷新都会开启新 generation；`handleRefresh` 仅重发当前视图首页列表请求，不传 `refresh`，刷新失败保留旧列表、当前标记与 `hasMore/nextCursor` 状态。按钮无障碍标签改为 `Refresh local branches`。
- **加载失败与重试**：
  - 拆分 `loadError` / `actionError`。加载失败保留已加载分支（含刷新、筛选、append 失败时），显示 `branch-list-error` 与 `branch-list-retry`；`failedLoad` 记录失败键、是否 append 与游标，append 失败重试从原失败游标继续，否则重载当前视图首页。
  - 初始加载失败不再清空线程分支入口：`hasBranchContext = hasGitRepo || loadError != null`，线程有分支信息时仍显示触发器（无分支时显示 `Retry branches`），打开弹出层会自动重试；真正空非仓库快照仍隐藏。
  - append 成功合并去重；append 失败不会污染 `nextCursor`，重试成功后恢复分页尾部状态。
- **来源/当前标注与视觉**：
  - 弹出层每行显示来源/当前徽标（`current` / `local` / `<remoteName> · remote`；无 `remoteName` 时仅 `remote`）与 `tracks <upstream>` 次行（仅在有 `upstream` 时）；当前行使用 accent 样式与 `selected`，移除仅图标勾选的模糊表达；徽标 `testID` 为 `branch-current-badge-<name>` / `branch-source-badge-<local|remote>-<name>`。
  - 行无障碍标签由 `branchRefAccessibilityLabel` 生成，明确当前/本地/远程、来源、跟踪上游与 `headSha`（存在时）。触发器无障碍标签带当前分支名，空分支时显示 `Select branch`/`Retry branches`。
- **键盘选择与关闭回焦**：
  - 弹出层打开时由 `keymap.bind("down"/"up", ..., { when: "always", overFocused: true })` 在搜索框聚焦时上下循环高亮（Headless/NSH 原生 Input 不会把 ArrowUp/ArrowDown/Enter 透传给 `Input.onKeyDown`，故改用 keymap）；IME 组合期间由 `onCompositionChange` 记录并拦截方向键、Enter 提交；`onSubmit` 选择高亮分支。
  - 高亮行使用 ring/accent 区分并用 `reveal({ vertical: "nearest" })` 滚动入视口，鼠标悬停/聚焦同步高亮；新分支输入打开时暂停方向键绑定，避免干扰输入。
  - `onOpen` 与打开 effect 显式聚焦搜索框（`autoFocus` 在重开时不足以保证焦点）；`onOpenChange` 关闭时按 `shouldRestoreBranchTriggerFocus` 用 0ms 定时器回焦触发器（捕获上下文校验，Popover 卸载后执行），不抢占 pressOutside；`onOpen`/关闭/切上下文清理 IME 与高亮。
- **切换线程/环境防串台**：
  - 上下文 effect 递增 `contextEpoch`/`actionGeneration`/`generation`，立即清空 `branches`/`hasGitRepo`/`loadedKey`/`lastKnownBranch`/错误/搜索/过滤/高亮/新分支状态、`busy=false`，并清理定时器与行 ref；不再残留上一线程分支列表或当前分支标记。
  - `loadBranches` 校验当前环境+线程+epoch，旧响应/异常/完成不写状态；防抖回调捕获 epoch。
  - `checkoutVcsBranch`（切换/创建）与 `createBranch` 捕获上下文、`contextEpoch` 与 `actionGeneration`；成功后/失败后仅当前上下文且动作仍有效时关闭弹层、重载、报错误或清除 `busy`。旧线程 checkout 完成不再关闭新线程弹层、触发旧线程列表请求或污染新线程错误/busy。
  - 保留 `handleOpenChange` 中打开时自动加载、搜索清空、创建/切换后关闭并重载行为；`handleRefresh` 开始前清旧列表错误。

### 2.3 专属测试

- `src/ui/branchToolbar.test.ts`（10 项纯逻辑）：非 ASCII NFD/final sigma 查询、Local/Remote/All 严格分流、当前优先/本地/远程稳定排序且不虚构默认/工作树、快照/回退当前分支、分页去重与游标更新、刷新/请求选项不含 `refresh`/`includeMatchingRemoteRefs`、加载更多守卫、来源/当前徽标及无障碍字段、键盘高亮初始/钳位/循环、关闭回焦原因过滤与错误文案。
- `src/ui/branchToolbar.fixture.tsx` + `src/ui/branchToolbar.test.tsx`（7 项 NSH 无头 UI，真实 `ClientRegistry`，仅覆盖其 `listVcsBranches`/`checkoutVcsBranch` 为隔离内存假数据集并使用假配对网络/无真实服务或 DB）：
  1. 来源/当前徽标、`tracks` 上游、当前优先排序；Local/Remote/All 查询切换与请求选项排除远程混合/联网刷新标志。
  2. 52 个本地分支游标分页：首页 50、append 失败保留旧行与重试游标 50、合并后当前 `main` 置顶；刷新重读本地新增 `hotfix/new` 并重置分页，全程无 `refresh` 标志。
  3. 刷新失败保留旧行并显示错误/重试，重试恢复；选择新线程初次加载失败后仍保留分支入口，打开后自动重试恢复。
  4. Escape 关闭回焦触发器（Enter 可重开）、ArrowDown/Up 高亮循环、Enter 切换分支、切换后关闭并回焦（再次 Enter 重开并显示新当前徽标）；验证 `alpha` 与 `main` 两次切换。
  5. 同原始线程 ID（`t-a2`）的 env-a→env-b 切换：持有旧刷新并切走后解析旧成功，不覆盖新环境列表/当前分支、不关闭新弹层；反向切回后旧失败不污染新错误，最近请求仍属当前环境。
  6. 跨线程切换的旧 checkout 成功/失败：旧成功不关闭新线程弹层、不重载旧线程；旧失败不显示错误且新线程仍可正常 checkout，证明 `busy` 已在切换时重置。
  7. checkout 失败原地显示操作错误并保留弹层，重试成功；新建分支 `create=true` 成功后关闭并显示新分支当前徽标。

## 3. 验证命令与结果

全部在隔离临时环境/无头测试中执行，使用假网络响应、内存假分支/checkout 数据与假配对响应；未接触线上服务、真实 DB、真实 Git 远端或真实 CLI；本批未改 Rust，未运行 `cargo test`。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`✓ No type errors in src`） |
| `nsh test src/ui/branchToolbar.test.ts` | 通过（`10 tests: 10 passed, 0 failed`，约 9ms） |
| `nsh test src/ui/branchToolbar.test.tsx` | 通过（`7 tests: 7 passed, 0 failed`，约 1.5s） |
| `node scripts/check-repo.mjs` | 通过（`✓ check-repo passed (5 structural checks, 0 violations)`） |

调试中实际发现并修复的问题：

1. NSH 焦点原生输入框只向 `onKeyDown` 透传 Tab/F 键，ArrowUp/ArrowDown/Enter 被输入框自身消费；初版仅用 `Input.onKeyDown` 时方向键未移动高亮，Enter 选中当前分支直接关闭。已改为弹出层打开期间 `keymap.bind("down"/"up")`，并以 `onCompositionChange` 拦截 IME 组合态。
2. 搜索框在关闭后键盘重开时 `autoFocus` 不足以稳定夺回焦点；已增加 `onOpen` + 打开 effect 显式聚焦搜索框，并验证 Escape→Enter 重开、选择后 Enter 重开。
3. 测试夹具中弹层打开时点击外部夹具按钮会被 Popover 的 pressOutside 正常关闭弹层（真实交互）；已为控制操作补充 `mod+alt+*` 夹具快捷键，避免测试误触关闭并保持对真实关闭路径的验证。
4. 初版 stale checkout 成功用例误选会被旧 checkout 改写的同名当前分支导致后续等待超时；已改为对旧线程目标分支的受控数据断言，并确认旧成功不污染新线程 UI/请求。

## 4. 未覆盖项与剩余依赖

1. **服务端引用筛选/排序/刷新语义（独立任务，需协调者处理）**：
   - `crates/cgear-workspace/src/vcs.rs:git_list_branches_paged` 的 `refresh` 仍会执行 `git fetch --prune`；本批 UI 已不发送 `refresh=true`，仅通过普通列表请求重读本地 `for-each-ref`，但服务端参数语义本身未改。
   - 服务端查询仍用 `to_ascii_lowercase`，非 ASCII/大写折叠查询可能服务端漏返（UI 客户端 matcher 只能客户端过滤已返回项）；服务端排序仍按 `for-each-ref` 输出，无上游 `current/default/worktree` 分段、远程同名遮蔽与 `partitionRemoteRefs`；`includeMatchingRemoteRefs` 选项仍在后端但本批 UI 不再使用，后续由服务端任务按契约修正。
   - 本地 `/api/threads/:id/vcs/branches` 端到端真实 Git 仓库与非 ASCII 分支验证未运行（本批禁止修改后端且未接触真实仓库/服务）。
2. **共享契约缺失字段（协调者统一扩展）**：
   - 现有 `GitBranchInfo`/`GitBranchesSnapshot` 无 `isDefault`、`worktreePath`、`upstreamRef`、`isRepo`、`isAtRepositoryRoot`、`hasPrimaryRemote`；本批仅使用真实提供的 `current`/`isRemote`/`remoteName`/`upstream`/`headSha`/`hasMore`/`nextCursor`/`totalCount`，未伪造默认分支徽标、工作树路径、主远程、`isRepo` 或服务器排序优先级。服务端返回 `isRepo:true` 但空分支时当前仍无法与普通非仓库区分（沿用既有行为），待契约补齐后再接空仓库/默认分支/工作树标注。
3. **真实浏览器/指针与物理输入法实测**：
   - 只运行 NSH 无头测试与假数据；未运行隔离 Chromium/Web 打包或真实触摸/鼠标 `pressOutside` 焦点行为、真实 IME 组合（`compose` 在 Linux 无头不支持，仅代码路径守卫）、真实网络延迟/断网重连与 `Popover` 退出动画下的焦点时序。
   - 未运行其他 NSH 套件与 Rust 测试；未改共享审计矩阵/路线图状态，待协调者统一更新。

## 2026-12-24 分支归属补验

对照 T3 `739704f1` 的 `apps/server/src/vcs/GitVcsDriverCore.ts` 9968–10012 与 `apps/web/src/components/BranchPicker.tsx` 229–240。此前记录中的 refresh 隐式 fetch 和仅 ASCII 检索已由服务端批次修正。

- Rust 和 NSH 分支契约统一为 `isDefault`、`worktreePath` 和 `upstreamRef`。Git 本地引用用 NUL 分隔记录保留含换行和制表符的路径。界面按当前、关联工作树、远程、默认、本地显示徽标。选择已在别处检出的分支会提示路径并保留当前工作区。T3 的直接切换工作树仍待 A63 绑定能力。
- 真实 Git 分支测试 7 项，工作区与服务端集成 23 项，NSH 全量 499 项，隔离 Chromium approval 91 项通过。第二页的关联工作树与第一页的默认分支同时显示，点击后原检出仍为 main。尚未覆盖 detached HEAD 操作占用和仓库级标志。

同日后续已补齐[仓库标记、分离 HEAD 归属与翻页时的外部切换](a62-batch1.md)。工作树来源改为 NUL 分隔的 worktree list。

## 2026-12-24 打开已占用分支对应的线程

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/BranchToolbarBranchSelector.tsx` 第 519–574 行，选择占用分支后重新读取目标引用，后来的选择使原请求失效。上游可复用工作树并变更线程绑定。C-Gear 的已创建线程绑定独立工作区，本批只提供显式线程导航。

- 选择被占用的本地分支仍展示占用路径。仅当活动环境、同项目、根路径完全匹配且仅有一个其他未归档线程时提供 Open thread。没有匹配或归属不唯一时不选择任何线程。
- 点击后按目标线程读取本地分支列表，确认当前分支名仍匹配。关闭弹窗、搜索、刷新、切换目标或线程时丢弃迟到结果。全程不 checkout，不迁移草稿。
- `nsh check` 和分支逻辑、分支界面、输入器隔离、历史导航共 27 项通过。无头夹具覆盖无匹配、同路径多个线程、目标 HEAD 已变、明确跳转与关闭期间请求返回。未实测 Chromium 中的导航，也未实现 A63 线程工作树重绑。
