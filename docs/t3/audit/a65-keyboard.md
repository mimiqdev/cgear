# A65 范围审阅纯键盘扩选/收缩、焦点恢复与边界隔离

- **日期**：2026-12-24
- **本地基线**：`e67eb6812e1880135777dcf27754b33f6bdce01d`（`e67eb68`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewDiff.ts`
  - `src/ui/reviewDiff.test.ts`
  - `src/ui/reviewCommitAnnotations.test.tsx`
  - `docs/t3/audit/a65-keyboard.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、共享契约、`src/ui/reviewSession.ts`、`src/ui/reviewCommitAnnotations.fixture.tsx`、`docs/t3/audit/a65-ui-batch1.md`、`docs/t3/audit/a65-ui-batch2.md`、`docs/t3/audit/a65-recovery.md`、共享文档（`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/coverage.md`、`docs/t3/audit/delivery-matrix.md`）、`.agents/skills/verify/`、依赖或其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派子代理，未访问网络。`reviewCommitAnnotations.fixture.tsx` 复用现有隔离假网络与 `ChangesTab` 挂载，不新增 fixture 行为。

## 1. 上游依据

对照 `/tmp/t3code` @ `739704f1`（`T/`）。上游在应用层没有单独的“方向键/Shift+方向键扩选行范围”处理器；行选区由 `AnnotatableCodeView` 交给 `@pierre/diffs` 的 `enableLineSelection` / `onSelectedLinesChange` 管理。应用层可对照的是选区锚点、行侧隔离、刷新重定位与取消焦点语义：

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx:226-237, 396-421, 437-445`（`selectedLines`、`beginComment`、`enableLineSelection`、`onSelectedLinesChange`） | 选区按文件/行侧持有，打开草稿以范围末端为锚点；应用层不自行解析键盘方向键 | 保留既有单行/Shift-click 入口；在本地 `ChangesTab` 行按钮上补纯键盘 `ArrowUp`/`ArrowDown` 与 `Shift+ArrowUp`/`Shift+ArrowDown`，范围仍锚定在选区末端行，存储逻辑行同侧快照 |
| `T/apps/web/src/reviewCommentContext.ts:353-393, 407-433, 455-466, 472-520`（`resolveDiffReviewPosition`、`resolveDiffReviewAnchor`、`diffSelectionBottom`、`buildDiffReviewComment`） | 显式行侧不得解析到另一侧同号行；跨 hunk/同侧规则约束范围；范围按起止位置归一化，锚点随末端 | 新增 `adjacentReviewLine` 严格按仓库键、真实文件路径、行侧与可批注性步进；文件/仓库/新旧侧边界返回 `null`，不跳过文件或换侧；范围仍由 `selectReviewLineRange` 归一化并保留同文件同侧约束 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx:266-272, 333-342`（刷新时 `relocateDiffReviewComment` 与 `restoreDiffReviewCommentRange`） | diff 刷新后草稿选区与已确认范围随新行位置移动，不能挂到错误行 | 保留现有会话内草稿/批注重定位；恢复草稿时同时恢复范围锚点、活动端点与焦点来源行；键盘扩选写入同一草稿存储，刷新后仍按唯一/上下文匹配恢复 |
| `T/apps/web/src/components/diffs/DiffCommentAnnotation.tsx:130-148`（草稿 Escape 取消） | Escape 取消草稿不关闭外层，由调用方决定焦点归还 | 保留 Escape 取消与焦点回归；键盘范围打开 composer 时不抢行焦点，显式 Enter/Space 才把焦点送入输入框；取消/提交/Quote 回到活动端点行 |

说明：`T/patches/@pierre__diffs@1.7.0-beta.4.patch` 中的选区修改是鼠标拖拽/Shift 状态，不含方向键范围选择；上游应用源码检索 `shiftKey`/`Arrow`/`onKeyDown`（`diffs/`、`reviewCommentContext.ts`）未找到行范围键盘处理。因此本批是依据同一锚点/行侧/重定位约束补足本地键盘可达性，不引入旧版本兼容层，也不改变 Direct-IP 与当前业务。

## 2. 本批改动

### 2.1 `src/ui/reviewDiff.ts`

- 新增并导出 `adjacentReviewLine(lines, from, direction)`：
  - 仅当起点的 `annotatable`、`annotationKey`、`filePath`、`side` 有效时步进；
  - 候选严格限定同一 `repositoryKey`、同一真实 `filePath`、同一 `side`、`annotatable` 且该侧可定位有行号，并复用 `isLineSelectableOnSide`；
  - 跳过 meta、hunk、不可定位行与对侧行；到达同文件同仓库同侧边界返回 `null`，不绕到下一文件、下一仓库或另一行侧。
- 旧侧范围仍由 `selectReviewLineRange` 在两端旧侧删除行之间包含共享上下文行；键盘端点步进本身不会把共享上下文行（解析器归到 `new` 侧）当作旧侧端点。

### 2.2 `src/ui/ChangesTab.tsx`

- **纯键盘范围扩选与收缩**：
  - 统一视图与并排视图的可批注行均绑定 `onKeyDown`：`ArrowUp`/`ArrowDown` 移动兼容行焦点；`Shift+ArrowUp`/`Shift+ArrowDown` 扩展/收缩范围。忽略 IME、`defaultPrevented` 与 Ctrl/Alt/Platform/AltGraph 组合；`ArrowUp`/`ArrowDown` 作为范围方向，支持跨原点继续扩展和向原点收缩；到边界停止且不换文件/仓库/行侧。
  - 新增独立活动端点状态（`rangeEndpointLine` / `rangeEndpointContextKey`）与焦点来源键 `commentOriginKey`。范围选区的逻辑行数组保持自上而下，`commentTarget.line` 仍是范围末端（批注锚点），而焦点留在活动端点；向上/向下扩选与收缩均正确更新目标标签与全部高亮行。
  - 纯键盘扩选打开 composer 时使用 `composerAutoFocus=false`，焦点留在活动行；在活动行按 Enter/Space 时若 composer 已包含该行，则通过 `focusRequest` 将焦点送入输入框，不把范围重置成单行。普通方向键在没有打开目标时只移动行焦点；已有打开目标时卷起为相邻单行目标并保留输入文本。
  - 行范围草稿写入复用现有 `saveReviewSessionDraft` / `activeDraftAnchor`；Shift+Arrow 改变选区时更新锚点并保留已有输入文本。
- **焦点恢复与虚拟列表**：
  - 新增 `revealLineKey`/`focusLineKey`：按当前统一/并排视图计算行索引，节点未挂载时调用 `reviewList.scrollToIndex({ viewPosition: 0.5, animated: false })` 并在后续微任务重试聚焦，上下文/列表键变化或焦点请求被替换时放弃旧请求。
  - 提交、Quote、取消（含 Escape）均回归活动端点行；刷新恢复草稿时恢复范围锚点/端点并从解析后的末端行恢复焦点来源，取消后可从解析行重新打开；并排视图只为与逻辑行 `side` 相符的一侧注册 `lineRefs`，避免共享上下文行左右重复引用互相覆盖。
- **边界隔离与既有行为**：
  - `Arrow`/`Shift+Arrow` 不跨文件、仓库或新旧侧；`selectReviewLineRange` 与 `createReviewAnnotation` 的既有严格校验保持不变。指针 Shift-click 跨边界仍不形成跨边界范围（按原逻辑回退到单击行单行批注）。
  - 保留单行/Shift-click 范围交互、Quote、上下文切换清理、刷新重定位、无法定位提示、会话内草稿恢复、统一/并排视图与现有 testID；未修改共享契约、schema、session 存储代码、runtime 或其他模块。

### 2.3 测试（`src/ui/reviewDiff.test.ts` 与 `src/ui/reviewCommitAnnotations.test.tsx`）

- `src/ui/reviewDiff.test.ts`（14 项，原 12 + 新 2）：
  1. **键盘步进边界**（新）：新侧跨上下文/新增行步进，旧侧只在新旧侧之间跳过对侧行与共享上下文端点，文件末尾停止；旧侧范围内部仍可包含共享上下文行。
  2. **同路径多仓库隔离**（新）：相同 `src/shared.ts` 在不同 `repositoryKey` 下相邻步进返回 `null`，不串联。
- `src/ui/reviewCommitAnnotations.test.tsx`（11 项，原 9 + 新 2）：
  1. **键盘扩选/收缩/焦点/草稿刷新**（新）：在 commit 中聚焦新侧行，Shift+ArrowDown 扩至 `2-3`、`2-4`，Shift+ArrowUp 收缩回 `2-3`、`2`，再扩选；Enter 将焦点送入输入框并能输入 `x`；刷新插入上方行后草稿文本 `x` 与范围 `3-4` 恢复；取消后 Enter 在移动后的端点 `src/keyboard.ts:4` 重开；文件末尾 Shift+ArrowDown 不跨入 `src/other.ts`。
  2. **文件/行侧/仓库边界与并排视图**（新）：旧侧范围 `2-3`→`2-5` 不纳入新侧新增行，边界停止，收缩回单行再扩选 Quote 得 `old · 2 to 5`，焦点回到活动端点旧行 5；新侧范围 `2-4` 跳过旧侧删除行并收缩，Quote 得 `new · 2 to 4` 且焦点回到新行 4；切到并排视图重复键盘扩选/Quote/焦点恢复；checkpoint 中 `api` 与 `web (packages/web)` 同路径行之间 Shift+Arrow 不打开/不产生跨仓库范围。
- 原有 9 项隔离 UI 测试继续通过，覆盖提交/基点切换、多仓过滤、过期响应、单行与范围重定位、草稿恢复、标签/线程/环境恢复和提交截断；`changesAutoRefresh` 虚拟列表回归与 `reviewSession` 纯逻辑回归通过。

## 3. 验证命令与结果

均在独立工作树运行；未改 Rust crate，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做真实浏览器/Chromium 验证。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewDiff.test.ts` | **14 passed, 0 failed** |
| `nsh test src/ui/reviewCommitAnnotations.test.tsx` | **11 passed, 0 failed** |
| `nsh test src/ui/changesAutoRefresh.test.tsx src/ui/reviewSession.test.ts` | **10 passed, 0 failed**（6 项虚拟列表/后台刷新回归 + 4 项草稿/会话隔离回归） |
| `node scripts/check-repo.mjs` | 通过（`5 structural checks, 0 violations`） |
| `git diff --check` | 通过（无空白错误） |

## 4. 剩余缺口

1. **上游键盘实现没有可逐行对照的源码**：上游应用层委托 `@pierre/diffs`，`/tmp/t3code` 源码与既有 patch 中未见方向键范围选择实现；本批只对齐了锚点末端、侧别校验、重定位和 Escape/焦点业务语义，未反向修改上游或引入兼容层。
2. **键盘操作范围有限**：仅支持行按钮上的 `ArrowUp`/`ArrowDown` 与 `Shift+ArrowUp`/`Shift+ArrowDown`；未增加 Home/End/PageUp/PageDown、跨 hunk 显式确认、拖选键盘等价、并排视图列间手工切换或跨文件范围。普通方向键在已有打开目标时会卷成相邻单行并保留文本。
3. **真实浏览器验证仍缺**：只在 NSH 0.11.0 无头测试验证统一/并排 DOM 逻辑；未在真实 Chromium/Linux 桌面、读屏、物理键盘长按重复或中文 IME 下验证焦点环、滚动跟随与 6,000 行虚拟列表远距离键盘扩选（现有虚拟列表回归覆盖了 6,000 行滚动回收，但未覆盖键盘扩选全程）。
4. **会话与草稿范围未扩大**：仍只在当前页面 JS 内存和当前环境/线程/上下文/仓库过滤内恢复，页面整载不持久化，未改动 `reviewSession.ts` 或主 Composer 草稿存储。
5. **边界行为说明**：纯键盘在文件/仓库/新旧侧边界直接停止；指针 Shift-click 跨边界保持既有回退行为（不形成跨边界范围，退化为点击行的单行批注），未改变共享交互契约或其他模块。

### 2026-12-24 主线联验

隔离 Chromium 111 项通过，证据 `2026-12-23T18-56-42-705Z-d8e787cc-5b03-4e12-8cd0-9b4ab73cee86`。review-keys-unified 与 review-keys-split 在 6,000 行列表末端单击第 5996 个样本、取消评论，再按 Shift+↓，核对范围显示为连续两行。未覆盖长距离按住扩选和真实读屏。
