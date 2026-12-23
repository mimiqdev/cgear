# A65 审阅批注与草稿的会话内恢复（UI 批 3）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **本地基线**：本仓库 `cfaf47fc96773fd31507d29b6d2ad03417c09669`（`cfaf47f`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewDiff.ts`
  - `src/ui/reviewSession.ts`（新增专属会话存储辅助模块）
  - `src/ui/reviewSession.test.ts`（新增 3 项纯逻辑测试）
  - `src/ui/reviewDiff.test.ts`（补充 `resolvedLines` 断言）
  - `src/ui/reviewCommitAnnotations.fixture.tsx`
  - `src/ui/reviewCommitAnnotations.test.tsx`（9 项隔离 UI 测试）
  - `docs/t3/audit/a65-recovery.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、共享契约、依赖、`src/ui/RightPanel.tsx`、`src/ui/Workspace.tsx`、`src/ui/FilesTab.tsx`、`.agents/skills/verify/`、共享文档（`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/coverage.md`、`docs/t3/audit/delivery-matrix.md` 等）及其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络。批注与草稿仅保存在当前页面 JS 内存，不写入磁盘、`localStorage`、`sessionStorage`、IndexedDB 或后端。

## 1. 上游依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 取用的语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx`（`draft`、`draftTextStore`、`beginComment`、`submitEntry`、刷新时 `fileVersion` 比较与 `relocateDiffReviewComment`） | 刷新 diff 时用新的 fileDiff 重定位仍在编辑的草稿选区，草稿文本保存在独立文本存储并在同一次视图生命周期里保留；草稿引用的行在新 diff 不可定位时不挂到错误行上 | 输入中批注草稿保存原始引用锚点与原始文本，刷新后按唯一/上下文匹配重定位；仍可定位则恢复输入框和选区，歧义或缺失时保持未定位提示，不猜测行号、不误发 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx`（`reviewComments` 来自 `useComposerDraftStore`，按 `composerDraftTarget` 的线程草稿读取；移除/提交只改当前目标） | 已确认批注归属于线程级草稿目标，而不是某个面板实例的局部状态；刷新/切换后按上下文恢复 | 已确认批注存入按环境/线程隔离的会话存储，并保留下文上下文键、仓库、文件与锚点；切换右侧标签导致 `ChangesTab` 卸载、或切线程后返回相同 diff 上下文时恢复 |
| `T/apps/web/src/reviewCommentContext.ts`（`relocateDiffReviewComment`、`restoreDiffReviewCommentRange`、`findDiffExcerpt`、`resolveDiffReviewPosition`） | 优先原位匹配，其次按引用行/上下文唯一匹配；无法唯一定位返回 `null`；不将注释映射到同名不同仓库的路径 | 已有 `resolveReviewAnnotations` 的单行/范围重定位继续使用；新增 `resolvedLines` 让恢复的草稿选区直接得到当前 `ReviewDiffLine` 锚点；仓库键、文件路径、行侧与 diff 上下文继续隔离 |
| `T/apps/web/src/components/DiffPanel.tsx`（`sectionId`、`composerDraftTarget`、提交/基点/仓库选择） | 不同 section、提交、基点、仓库视图的批注上下文互不混用 | 上下文键纳入环境、线程、工作区根路径、scope/目标提交/基点、detected base（自动基点）、checkpoint 模式/范围/目标/比较、`-w`；checkpoint 仓库过滤在存储侧以 `repositoryScopeKey` 隔离草稿，在批注侧继续按行所属仓库 key 与过滤条件隔离 |

说明：T3 的 `composerDraftStore` 会把 `reviewComments` 持久化到浏览器存储并包含被引用 diff 文本；本批按任务要求优先采用 T3 的会话内恢复语义，但不把源码行或 diff 片段写入磁盘/浏览器持久存储。

## 2. 本批实质改动

### 2.1 `src/ui/reviewSession.ts`（新增内存会话存储）

- 仅使用模块级 `Map`，无任何 `localStorage`/`sessionStorage`/IndexedDB/网络/文件写入；页面刷新或重新打开即开始新会话。
- 已确认批注：
  - 按 `[environmentId, threadId]` 分桶，保存/替换/按 id 删除；读取时校验环境的线程归属并返回深拷贝，避免嵌套 `lines`/上下文被外部修改。
  - 批注自身保留 `contextKey`、`context.environmentId/threadId`、`repositoryKey/Name/RelativePath` 与真实文件/行侧/行号/逐行快照；不同环境、线程、上下文或仓库的同名路径不会串用。
- 输入中草稿：
  - 键为 `[environmentId, threadId, contextKey, repositoryScopeKey]`；`repositoryScopeKey` 使用当前 checkpoint 仓库过滤 key（All repositories 为 `null`），因此同一 checkpoint 上下文中不同仓库过滤的草稿互不覆盖。
  - 记录完整引用锚点（由 `createReviewAnnotation` 以 `allowEmptyComment` 构造的单行/范围快照）与未裁剪的原始输入文本；保存/读取均校验环境、线程、上下文键一致，不匹配记录拒绝读写。
- 新增 `reviewDiffSourceKey` 纯函数，统一编码环境、线程、scope、路径、staged、目标/基点、checkpoint 模式、分支、回合范围与忽略空白标志，供请求与实际加载 diff 的来源比对。

### 2.2 `src/ui/reviewDiff.ts`

- `ResolvedReviewAnnotation` 新增 `resolvedLines: readonly ReviewDiffLine[]`：精确/移动解析返回当前 diff 的真实行对象，未解析返回空数组。
- 保留原有单行/范围重定位、未解析文案与消息格式；未改变 `ReviewAnnotation` 结构与既有 A65 行范围/Quote 规则。

### 2.3 `src/ui/ChangesTab.tsx`

- **恢复与保存已确认批注**：
  - 环境/线程变化及组件挂载时，从会话存储加载当前线程的全部已确认批注，不再直接清空；`activeReviewAnnotations` 继续按当前环境/线程/上下文键与 checkpoint 仓库过滤展示。
  - 添加批注后立即写入会话存储；删除单条/清空当前活动上下文（或当前仓库过滤）时同步删除对应 id，不影响其他线程/环境/上下文/仓库；发送成功只移除本次实际发送的 id，失败或发送期间切换线程不误删，也不会把其他上下文批注带入消息。
- **上下文与 diff 来源隔离**：
  - 上下文键加入工作区根路径、分支、`-w` 状态；分支基点键同时包含显式选择、detected base 与分支；commit 键保留 SHA；checkpoint 键保留模式/回合/目标/比较与 `-w`。切换提交、基点、checkpoint 模式、过滤仓库、线程、环境或工作区均不会把旧批注/草稿归到新来源；同线程返回原上下文可恢复。
  - 每次 diff 请求记录 `reviewDiffSourceKey` 并在加载成功时写入 `diffLoadedKey`；`displayDiff`、`reviewPatchSections`、`reviewDiffLines` 仅在 `diffLoadedKey` 与当前期望来源一致时使用该 diff。加载前清空旧 diff/key；响应落地前后校验 generation、环境、线程、中止状态与期望来源，过期响应不会覆盖新上下文。
  - 分支基点自动模式在响应成功时保存 detected base；刷新过程中标签与上下文键保持稳定，detected base 实际变化时进入新的隔离上下文。
- **输入中草稿保存与恢复**：
  - 打开单行/范围批注输入、Shift 扩展选区、每次输入变化都同步写入会话存储（含空文本与范围锚点）；切换 diff、刷新、切 scope/仓库过滤、切线程或卸载组件均保留存储记录，仅清理临时输入框状态。
  - 新增恢复 effect：在当前上下文有可用 diff 时解析存储锚点；精确或唯一移动时恢复输入框、当前行/范围选区与原文，自动聚焦；歧义、缺失、无当前 diff 或错误时保留草稿并显示 `vcs-review-draft-kept` 提示（位置、原文与 Discard 按钮），不挂到任何错误行、不会自动转成批注、也不会进入发送消息。
  - 提交批注（含 Quote）或取消批注/清空批注时删除当前范围草稿；发送已确认批注不删除未提交草稿。
  - 新增 `detachedDraft` 信号与提示视图；`reviewComposer` 的输入回调改为持久化处理。
- **防止过期/歧义误发**：
  - `canSendReview` 与 `sendReview` 都要求当前 diff 已加载且与期望来源一致、非加载中、无错误；避免加载中或旧 diff 把已恢复批注解析为空/错位后发送。
  - 无法唯一定位的已确认批注仍保留在原上下文列表并显示 `Line not found in current diff` / `Lines not found in current diff`，消息只附带明确未定位说明与原始锚点，不伪造新行号、不跨仓库/线程/环境匹配。
- **保留既有 A65 行为**：
  - 单行/Shift-click 同文件同侧范围批注、Quote、Escape 取消与焦点回原行、注释列表状态与未定位提示均保留；统一/并排双视图差异列表与 verify 选择器（`vcs-diff-unified-rows`、`vcs-diff-split-rows`、`diff-split-toggle`、`vcs-review-*`）未改名。

### 2.4 专属测试与 fixture

- `src/ui/reviewSession.test.ts`（新增 3 项）：确认批注按环境/线程/上下文/仓库隔离、替换与删除；草稿按环境/线程/上下文/仓库过滤隔离、编辑保锚点、拒绝上下文不匹配记录；`reviewDiffSourceKey` 各隔离维度均产生不同键。
- `src/ui/reviewDiff.test.ts`（12 项）：原 12 项通过，补充验证移动解析返回当前 `resolvedLines`，歧义/未定位返回空 `resolvedLines`。
- `src/ui/reviewCommitAnnotations.fixture.tsx`：新增第二个隔离环境（`127.0.0.1:7622`，`env-review-b`，相同线程/路径形状）、环境切换按钮与 `ChangesTab` 条件挂载开关（模拟切标签卸载/重挂载）。
- `src/ui/reviewCommitAnnotations.test.tsx`（9 项）：
  1. commit 批注真实路径/行侧、切换提交恢复上下文、焦点与发送范围（原有，继续通过）。
  2. 分支基点 Automatic/release 请求、切换、刷新重定位/消失、发送与返回 Automatic 恢复（原有，继续通过）。
  3. checkpoint 多仓同路径批注仓库隔离与过滤发送（原有，继续通过）。
  4. 过期 commit diff、线程切换与返回：现在验证返回线程 A 恢复自己的批注，迟到 B 响应不会覆盖或使 A 批注失配，发送仅含 A 上下文（更新原“切换即丢失”断言）。
  5. 同侧范围批注与 Quote 刷新重定位（原有，继续通过）。
  6. 刷新保留打开草稿：移动行后输入框原文与新区间恢复并可提交；Quoted 行消失后草稿显示未定位提示、不挂错误行、不进入发送消息，行恢复后草稿原文与目标恢复。
  7. 标签卸载/重挂载、线程切换与返回、环境切换互不泄漏：各自恢复批注与草稿，发送只含当前环境/线程/上下文且不含输入中草稿。
  8. checkpoint 仓库过滤切换时根仓库/web 仓库草稿互不串用，切回各自过滤恢复对应草稿与目标。
  9. 提交列表 100 条上限与截断提示（原有，继续通过）。

## 3. 验证命令与结果

仅在独立工作树执行隔离定向检查；未运行 Rust `cargo test`（未改 `crates/`），未启动/连接线上服务或数据库，未重启，未做真实浏览器/Chromium 验证。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewDiff.test.ts` | **12 passed, 0 failed** |
| `nsh test src/ui/reviewSession.test.ts` | **3 passed, 0 failed** |
| `nsh test src/ui/reviewCommitAnnotations.test.tsx` | **9 passed, 0 failed** |
| `nsh test src/ui/changesAutoRefresh.test.tsx` | **6 passed, 0 failed**（含 A60/A66 及统一/并排 6000 行双视图回归） |
| `nsh test src/ui/changesRefresh.test.ts` | **6 passed, 0 failed** |
| `nsh test src/ui/checkpointDiffRepositories.test.ts` | **6 passed, 0 failed** |
| `nsh test src/ui/checkpointDiffRepositories.test.tsx` | **3 passed, 0 failed** |
| `nsh test src/ui/checkpointRollback.test.tsx` | **4 passed, 0 failed** |
| `nsh test src/ui/rightPanelTabs.test.tsx src/ui/workspaceLayout.test.tsx src/ui/workspaceLayout.test.ts` | 通过：**14 passed, 0 failed**（右栏布局/标签与 ChangesTab 挂载上下文回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

## 4. 剩余缺口

1. **仅会话内内存恢复**：按任务要求未把源码/diff 片段落盘或写入浏览器持久存储，因此整页刷新、关闭再打开或跨浏览器标签页不会恢复；当前会话内内存也会随上下文数量增长，未做驱逐上限（无源码落盘风险，但长时间多上下文会累积）。
2. **与主 Composer/T3 草稿存储的完整统一**：T3 把 `reviewComments` 放进 `composerDraftStore` 并生成主输入框上下文 chip、随主消息一起提交；本批仅在 `ChangesTab` 的独立审阅面板内恢复，不改共享契约、runtime、`ChatComposer` 或主草稿存储，发送仍通过独立 Send review 消息。
3. **单草稿槽位**：每个“环境/线程/上下文/仓库过滤”仅保留一个打开中的草稿，同一上下文内改点另一行会按原逻辑替换草稿；未定位草稿只提供查看原文与 Discard，需等对应 diff 行重新出现才能继续编辑（不能在原 diff 来源尚未恢复时编辑脱锚草稿）。
4. **后端契约与显式合并基点等旧缺口**：仍无 `getReviewDiffPreview`/`getReviewBranchCommits` 的后端分页/元数据/指纹/缓存/`completionToken`，无显式 merge-base 确认弹窗；非 checkpoint 场景仍按单一工作区仓库处理（checkpoint 多仓已按仓库 key 隔离）。
5. **浏览器实测**：仅完成 NSH 无头隔离测试与双视图选择器回归；真实 Chromium 下切右栏标签/切线程/环境后恢复与焦点、以及跨页面刷新行为未做浏览器自动化验证。

## 2026-12-24 主线集成

合并 8a84fec0。真实 Chromium 首测发现 6,000 行虚拟列表刷新后回到顶部，重新定位的编辑器在视口外没有挂载。已通过 ListRef.scrollToIndex 在统一与左右视图滚到恢复后的终点，复核原三行选区随插入行移动、草稿文本保留、Quote 成功。忘记环境时同时清理内存中的草稿和批注，保留其他环境同名线程。NSH 520 项、Web 打包及隔离 Chromium --approval 96 项通过。一次中间复跑在无关的 Scratch 项目改名重载后等待线程超时，最终整套通过，未确定该次超时原因。
