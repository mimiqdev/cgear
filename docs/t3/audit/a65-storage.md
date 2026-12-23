# A65 审阅批注与未提交草稿的跨重载本机恢复（UI 存储批）

- **日期**：2026-12-24
- **本地基线**：`fe4237ff9254caa1d3729a88a80c540d7097cf1b`（`fe4237f`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/reviewSession.ts`
  - `src/ui/reviewDiff.ts`（未改动；复用其锚点、范围与安全重定位规则）
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewSession.test.ts`
  - `src/ui/reviewCommitAnnotations.fixture.tsx`
  - `src/ui/reviewCommitAnnotations.test.tsx`
  - `docs/t3/audit/a65-storage.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、共享契约/schema/runtime、依赖、`src/ui/RightPanel.tsx`、`src/ui/FilesTab.tsx`、`.agents/skills/verify/`、共享文档（`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/coverage.md`、`docs/t3/audit/delivery-matrix.md` 等）及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络。仅使用 NSH `Storage` 与隔离假存储/假网络进行验证。

## 1. 上游依据与本地持久化模式

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/composerDraftStore.ts`（`COMPOSER_DRAFT_STORAGE_KEY = "t3code:composer-drafts:v1"`、`COMPOSER_DRAFT_STORAGE_VERSION = 9`、`createDeferredStorage` 300ms 防抖与 `beforeunload` flush、`resolveStorage` localStorage 失败回退内存、`normalizePersistedDraftsByThreadId` / `Schema` 过滤无效 `reviewComments`、`partializeComposerDraftStoreState` 丢弃空草稿、`clearComposerDraftsEnvironment` 按环境清理、`mergeComposerDraftStates` 多标签页基线合并） | 草稿与审阅批注按环境/线程作用域持久化；版本不符或损坏记录忽略；写入失败不破坏页面；清理环境时连带删除；空记录不占用存储 | 采用本地现有 NSH `Storage` 而非直接使用浏览器 `localStorage`：每个环境一个键 `cgear.review.session.<encodeURIComponent(environmentId)>`，版本 `1`，按 `[environmentId, threadId]` 分桶保存批注和草稿。只支持当前 schema/version，不做旧版本迁移垫片。写入异常/满额/读取抛错全部捕获，内存状态继续工作。 |
| `T/apps/web/src/reviewCommentContext.ts`（`ReviewCommentContext`、`relocateDiffReviewComment`、`restoreDiffReviewCommentRange`、`resolveDiffReviewPosition`）及 `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx`（`useComposerDraftStore` 读取 `reviewComments`、刷新按 `fileVersion` 重定位、取消/提交只改当前目标） | 批注保存结构化文件/行侧/范围/文本锚点，刷新后只做原位或唯一内容重定位；未匹配不猜测；草稿与已确认批注分离 | 持久化记录只包含已有结构化批注或草稿锚点（文件路径、仓库身份、行侧、行号、行类型、行文本、相邻上下文快照）与备注/草稿文本；**不保存完整 diff/patch、源文件或其他无关状态**。旧锚点在当前 diff 中仍走 `resolveReviewAnnotations` 的精确/唯一/上下文匹配；歧义或缺失保持未解析/脱锚，不绑定到错误行。 |
| `T/apps/web/src/connection/platform.ts`（`clearComposerDraftsEnvironment` 在环境移除时调用） | 环境删除必须清理该环境的本机草稿 | 保留模块级 `onEnvironmentForgotten` 监听，`forgetReviewEnvironment` 同步清理内存并排队删除该环境的 `Storage` 键。 |
| 本地只读参考：`src/ui/filesSelection.ts`（按环境/线程的 `Storage` 键、`parse`/`prune`、容量上限、损坏/不可用容错）、`src/ui/composerDraftState.ts`（`Storage` 写入捕获失败）、`src/runtime/storage.ts`（`onEnvironmentForgotten`） | 本地既有持久化模式以 NSH `Storage` 为唯一本机存储，测试用注入存储验证重开 | 新增 `hydrateReviewSession` + 每环境串行写队列；`save*`/`remove*` 先同步更新内存并返回可等待的持久化 Promise，写队列合并连续修改只落最新快照。测试使用 NSH `open(..., { storage })` 的隔离假存储。 |

## 2. 本批实质改动

### 2.1 `src/ui/reviewSession.ts`

- **存储格式与隔离**：
  - `reviewSessionStorageKey(env)` = `cgear.review.session.${encodeURIComponent(env)}`；环境键互不覆盖，环境 ID 中的冒号等字符不会与另一环境碰撞。
  - 单环境值：`{ version: 1, threads: { [JSON.stringify([environmentId, threadId])]: { annotations, drafts } } }`。
  - 每条批注校验 `context.key === contextKey`、`contextLabel === context.label`、环境/线程/作用域/仓库/目标/基点字段、行侧/行类型/行号/逐行快照及首末行一致性；每条草稿额外要求锚点与草稿环境/线程/上下文键一致；任何不匹配记录在读取时丢弃。
  - 线程键必须解码为 `[environmentId, threadId]` 且与当前读取环境一致；环境/线程/上下文/仓库过滤/基点身份不会在重载后串用。
- **容量与条数上限**：
  - `MAX_REVIEW_THREADS_PER_ENVIRONMENT = 16`（保留最近线程）
  - `MAX_REVIEW_ANNOTATIONS_PER_THREAD = 100`（保留最新批注）
  - `MAX_REVIEW_DRAFTS_PER_THREAD = 20`（保留最新草稿）
  - `MAX_REVIEW_COMMENT_CHARS = 16_384`、`MAX_REVIEW_DRAFT_TEXT_CHARS = 16_384`
  - `MAX_REVIEW_ANNOTATION_JSON_CHARS = 32_768`、`MAX_REVIEW_DRAFT_JSON_CHARS = 65_536`
  - `MAX_REVIEW_ENVIRONMENT_JSON_CHARS = 262_144`（超限按最旧线程/最旧记录逐步丢弃，保证落盘有界）
  - 超限记录在保存/解析时拒绝或裁剪，不静默写入无限增长数据；纯函数 `parseReviewEnvironmentState` / `pruneReviewEnvironmentState` / `serializeReviewEnvironmentState` 可独立测试。
- **加载、容错与清理**：
  - `hydrateReviewSession(env)` 读取并校验该环境存储，先应用持久化记录，再合并加载前已发生的本地内存修改（本地优先；预加载删除通过 tombstone 防止被旧存储复活）。
  - 每环境一个串行写队列，按修订号循环合并连续输入；`Storage.getItem/setItem/removeItem` 全部 `try/catch`，损坏 JSON、错误版本、错误字段类型、存储被阻止或配额失败均不抛出、不丢失当前内存交互；空环境状态会 `removeItem`。
  - `forgetReviewEnvironment(env)` 清空该环境内存与待写状态并删除持久化键，保留其他环境；`resetReviewSessionStore()` 仅清内存供测试模拟重载。
  - 存储中不包含完整 diff/patch/源文件，仅结构化锚点及其相邻行文本快照；不增加共享契约或 runtime 存储接口。
- **不自动绑定/发送**：
  - 恢复的批注仍交给现有 `resolveReviewAnnotations` 对当前 diff 解析；过期、重复歧义或缺失行不会猜测到错误行，未解析批注保持原上下文并显示未找到提示，发送仍需用户显式触发（且草稿不进入发送消息）。
  - `saveReviewSessionAnnotation`、`saveReviewSessionDraft`、`remove*` 去除旧注释中“仅内存”的说明；保留原导出名与同步内存行为，返回值改为 `Promise<void>` 供测试/调用方等待落盘。

### 2.2 `src/ui/ChangesTab.tsx`

- 环境/线程重置效果中新增 `hydrateReviewSession(env)`：先显示内存已有内容，异步水合完成后仅在世代、`mounted`、环境与线程仍匹配时刷新 `annotations` 并设置 `reviewHydratedKey`；清理函数与重置都会递增 `reviewHydrationGeneration`，迟到水合不会覆盖新线程/环境。
- 草稿恢复 effect 增加水合门控并把 `hydratedKey` 纳入 `scopeKey`；水合完成后重新按当前上下文解析持久化草稿，保留已有刷新重定位、未解析脱锚提示、键盘范围、源码回跳与发送范围逻辑。
- 未修改 `ChatComposer`、主草稿存储或共享契约；所有既有测试 ID、键盘与焦点路径保持。

### 2.3 专属测试与 fixture

- `src/ui/reviewSession.test.ts`（8 项）：
  - 原 3 项内存隔离/`reviewDiffSourceKey` 回归更新为等待异步写入与 `Storage.clear`。
  - 新增 `reloads persisted annotations and drafts from isolated per-environment storage`：跨内存重置水合批注/草稿、仓库过滤草稿隔离、环境/线程隔离、返回拷贝、删除持久化。
  - 新增 `rejects corrupt records, stale identities, and invalid sizes without crashing`：坏 JSON、错版本、错环境/线程/上下文、坏字段、超限记录；`Storage` 三个方法抛错时水合/保存/删除/清理不崩溃。
  - 新增 `bounds annotation count, draft count, record size, thread count, and total capacity`：条数与字符预算裁剪、超大记录拒绝、纯 `pruneReviewEnvironmentState` 线程与总容量上限。
  - 新增 `expired persisted annotations relocalize safely or stay unresolved on reload`：重载后唯一移动重定位、缺失保持未解析且不误认其他环境/线程。
  - `forgetting a paired environment clears its review state in memory and storage`：验证环境内存与存储键删除、另一环境保留并可在新实例恢复。
- `src/ui/reviewCommitAnnotations.fixture.tsx`：抽出 `stopSupervisor`/`seedStores`，新增 `fix-setup-reopen` 仅调用 `registry.init()` 与假 `Storage` 保留数据重开，不清理存储；既有 `fix-setup` 仍清空存储做全新隔离会话。
- `src/ui/reviewCommitAnnotations.test.tsx`（16 项 = 原 13 + 新 3）：
  - 新增 `reload restores confirmed annotations and unsent drafts with environment and thread isolation`：初始实例写入环境 A 线程 A 批注+草稿、线程 B 批注、环境 B 批注+草稿，等待隔离 `Storage` 落盘后冷重开验证各自恢复、发送仅含当前确认批注不含草稿/其他线程环境、发送与取消后存储清理。
  - 新增 `reload re-anchors moved review lines and keeps stale annotations and drafts unsent`：冷重开自动定位移动后的批注与草稿；再以缺失行 diff 冷重开显示未定位批注与 `Draft kept` 原位置提示，显式发送仅含确认批注与未定位说明，不包含草稿。
  - 新增 `corrupt persisted review storage recovers per environment without losing other environments`：损坏环境 A 键后重开不崩溃且显示空，环境 B 仍恢复；环境 A 新增批注后覆盖为合法 JSON。
  - 原 13 项提交/基点/多仓 checkpoint/过期响应/范围/键盘/源码回跳/标签恢复全部继续通过。

## 3. 验证命令与结果

仅在独立工作树执行隔离检查；未改动 Rust crate，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做真实浏览器/Chromium 验证或全量 `nsh test`。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewSession.test.ts src/ui/reviewDiff.test.ts src/ui/reviewCommitAnnotations.test.tsx src/ui/changesAutoRefresh.test.tsx src/ui/changesRefresh.test.ts src/ui/checkpointDiffRepositories.test.ts src/ui/checkpointDiffRepositories.test.tsx src/ui/checkpointRollback.test.tsx src/ui/rightPanelTabs.test.tsx src/ui/workspaceLayout.test.ts src/ui/filesTab.test.tsx` | **101 passed, 0 failed**（其中 `reviewSession` 8、`reviewDiff` 17、`reviewCommitAnnotations` 16；含 A54/A60/A64/A65/A66 与 FilesTab 源码回跳回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

## 4. 剩余缺口

1. **多标签页并发合并未移植**：T3 `composerDraftStore` 通过基线对比合并其他标签页保存的草稿；本批沿用本地 `filesSelection` 模式，每环境一个写队列、最后写入者覆盖，未监听跨标签 `storage` 事件或用基线合并。同一浏览器多标签同时编辑同一环境的审阅草稿时，后写者会覆盖先写者。
2. **无防抖/卸载前 flush 钩子**：每次修改同步更新内存并立即排队写入 `Storage`（队列按修订号合并），但未设置 T3 的 300ms 防抖/`beforeunload` flush；极快输入后立即强制结束进程时，最后一次写入依赖 NSH `Storage` 异步完成。正常页面重载与测试注入存储已验证。
3. **直接存储依赖 NSH `Storage` 可用性**：存储被阻止/已满时只保留当前内存会话，重载后无法恢复；不会抛出错误或损坏现有 UI。
4. **过期定义**：仅按当前环境/线程/上下文/仓库身份过滤与当前 diff 安全重定位；未加入按时间 TTL 自动删除。未解析批注/脱锚草稿保留给用户显式删除或回到原上下文，不自动发送、不自动绑定错误行。
5. **与 T3 主草稿统一及完整 `diff` 载荷**：仍未把批注放入 `ChatComposer` 主草稿或保存 T3 `ReviewCommentContext.diff` 全文；按任务要求只保存最小结构化锚点与相邻行快照，未改共享契约、runtime 或后端接口。
6. **真实浏览器未验证**：跨进程冷重开与损坏存储仅用隔离 NSH 引擎/假存储验证；真实浏览器 `localStorage` 配额、隐私模式阻止、跨标签页合并、读屏与长键盘范围行为待主线集成验证。

## 2026-12-24 主线合验

合并 A66 后保留两批测试。NSH 类型检查、Web 打包与全量 656 项测试通过。隔离 Chromium 在 6,000 行差异末尾输入范围批注，在前方插入一行并刷新，再从同一浏览器上下文打开新页面。新页面恢复原文和移动后的三行范围。此项验证读取已落盘状态，未测试同时写入。

## 2026-12-24 多页面写入修正

对照同一上游 `apps/web/src/composerDraftStore.ts` 的 `mergeDraftRecord`、`mergeComposerDraftStates` 与保存基线逻辑，补上第 1 项缺口中的写入合并。每次保存从存储重新读取最新环境数据，只应用本页相对首次加载或上次成功保存的修改。批注按线程内 ID、草稿按作用域分别处理，其他页面删除的记录不会因本页无关编辑而恢复。忘记环境会清空整个环境键，包括本页未见的记录。

宿主支持 Web Locks 时，以环境存储键串行执行读取、合并和写入。缺少该能力时只能保证先后写入的合并，真正同时写入仍可能冲突。相同草稿槽位采用最后一次显式修改。未监听其他页面实时变化，未实现页面卸载强制刷盘。

全量 NSH 658 项通过。新增两项存储测试覆盖外部新增、删除、同草稿修改与忘记环境。打包后隔离 Chromium 的 `review-pages` 在第二页保存批注，再由第一页面对同一范围添加引用，新开页面同时显示两条记录。这是交错操作验收，未模拟两个写操作在同一时刻进入临界区。

## 2026-12-24 跨页写入可见性与同步验收

复核 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 DiffPanel 和本地会话队列。主线首次 A73 浏览器回归曾在二次打开时等不到另一页提交的批注，直接复跑通过。此前用例只等待了界面显示批注，未确认异步存储已经完成。此次增加环境级写入状态，串行队列排空前标题显示 Saving locally，最后一次写入失败会警告刷新可能丢失。存储失败仍保留内存内容。

隔离 Chromium 中，第一页先持有审阅存储的 Web Lock，第二页提交批注后必须显示等待。释放锁并等待写入完成后关闭第二页，原页加入引用，再次打开须同时看到两条记录。该用例同时验证慢写和跨页合并。仍不保证写入过程中强制关页后的恢复，不提供跨页实时同步。NSH 类型检查、678 项全量测试、Web 打包和 149 项 Chromium 验证通过，含存储异常、隔离和终端查询回归。
