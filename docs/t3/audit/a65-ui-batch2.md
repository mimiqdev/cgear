# A65 范围批注、引用与刷新重定位（UI 批 2）

- **日期**：2026-12-23
- **本地基线**：`0cce07257a7101cc895c60bbd3443916b60c4e14`（`0cce072`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/ChangesTab.tsx`
  - `src/ui/reviewDiff.ts`
  - `src/ui/reviewDiff.test.ts`
  - `src/ui/reviewCommitAnnotations.test.tsx`
  - `docs/t3/audit/a65-ui-batch2.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、共享契约、依赖、`src/ui/reviewCommitAnnotations.fixture.tsx`（仅复用现有离线假网络 fixture）、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/ROADMAP.md`、`docs/t3/audit/delivery-matrix.md`、其他任务文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派，未访问网络。

## 1. 上游依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 取用的语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx`（`SelectedLineRange`、`beginComment`、`DiffCommentDraftComposer`） | 行选区按文件/行侧锚定到选区末端；草稿提供 `Quote` 动作，允许空文本提交；范围/单行使用统一的选区锚点 | 新增同文件同侧范围选区与 `Quote` 动作；范围锚定在选区末端行，保持单行路径不变 |
| `T/apps/web/src/reviewCommentContext.ts`（`ReviewCommentSelectionSchema`、`relocateDiffReviewComment`、`restoreDiffReviewCommentRange`、`formatDiffReviewRangeLabel`、`resolveDiffReviewAnchor`） | 选区含起止行与行侧；范围标签按行类型用 `+`/`-`/无前缀；刷新时优先原位、再按引用内容重定位，失败不猜测 | 解析器保存逐行快照与范围标签；精确锚点优先，随后唯一内容匹配，歧义/缺失继续拒绝猜测；不再只支持单行 |
| `T/packages/shared/src/reviewCommentFormat.ts`（`formatReviewSelectedRangeLabel`） | 范围标签 `+2 to +3`、`-2 to -3`、`2 to 3`；单行标签保持行号 | `reviewAnnotationRangeLabel` 按相同规则生成范围标签，单行消息格式保持不变 |
| `T/apps/web/src/components/files/FilePreviewPanel.tsx:quoteAnnotationEntry` | 空文本引用可提交为只含引用内容的记录；有文本时同样作为批注提交 | `createReviewAnnotation` 默认仍拒绝空备注，仅 `allowEmptyComment`（Quote）允许空引用；消息输出引用行且无空备注段落 |
| `T/apps/web/src/components/diffs/AnnotatableCodeView.tsx` 刷新监听 | 刷新后更新被引用行/范围位置并保留可定位引用 | 批注与引用都按当前 diff 重新解析，列表位置、状态提示、行高亮和发送内容使用重定位后的范围 |

## 2. 本批改动

### 2.1 `src/ui/reviewDiff.ts`

- 新增 `ReviewAnnotationLine` 快照（行类型、文本、所在侧行号、新旧行号、前后上下文）与 `selectReviewLineRange`：只接受同一仓库、同一文件、同一侧的两个可批注行；沿该侧可选内容行（`new` 侧为新增/上下文，`old` 侧为删除/上下文）截取连续区间，旧侧范围可包含共享上下文行。跨文件、跨仓库、混合新旧侧返回 `null`。
- `ReviewAnnotation` 增加 `startLineNumber`、`rangeLabel`、`lines`；单行仍保留原 `lineNumber`/`lineKind`/`lineText`/`contextBefore`/`contextAfter` 语义。`createReviewAnnotation` 增加可选 `selection` 与 `allowEmptyComment`；空备注默认拒绝，仅 Quote 允许空文本，且必须由选区末行作为锚点。
- `resolveReviewAnnotations` 支持范围：先按起止侧行号 + 逐行类型/文本做原位精确匹配；未命中时按逐行内容找唯一匹配，若多个候选则用首行前文与末行后文消歧；仍歧义或缺失时标记未解析（范围文案为 `Lines not found in current diff`），不猜测。结果新增 `startLineNumber`、`rangeLabel`、`lines`、`anchorKeys`，同时保留原 `line`/`anchorKey`/`lineNumber`/`statusLabel` 字段；单行移动/未解析文案不变。
- `reviewLocationLabel` 支持 `endLineNumber`，范围输出 `path:start-end`，单行输出保持 `path:line`。
- `formatReviewMessage` 对单行继续输出原有标题与单行代码块；对多行范围输出 `path:start-end`、范围标签、`diff` 围栏和逐行 `+`/`-`/空格标记；空引用不输出空备注，未解析范围给出范围警告。多仓/上下文标签、仓库路径前缀和未解析原行号保持。

### 2.2 `src/ui/ChangesTab.tsx`

- 行交互保持单击单行；Shift-click 以当前锚点行扩展同文件同侧范围，范围行与选中行全部高亮，composer 仅在范围末端行渲染并显示范围位置（如 `src/feature.ts:2-3`）。可批注行由 `Button` 改为带 `role="button"` 的 `View` 以读取 `PressEvent.modifiers.shift`，保留原焦点引用、可访问性标签和 Enter/Space 激活。
- `ReviewComposer` 增加 `Quote` 按钮（`vcs-review-comment-quote`），可提交空文本引用；`Add comment` 仍要求非空文本。范围选区保存完整 `lines`，提交与清除聚焦行为沿用原逻辑。
- 批注面板显示范围位置、范围标签、逐行引用文本；空引用隐藏空备注文本；删除按钮可访问性标签带范围位置。`annotationKeys` 改用全部 `anchorKeys`，范围/单行批注重定位后高亮全部当前行。
- 上下文切换、刷新 diff、切换仓库、取消/提交/发送仍清理当前锚点与草稿；单行、多仓、线程/提交/基点/checkpoint 上下文隔离逻辑未改。

## 3. 专属测试

### `src/ui/reviewDiff.test.ts`（12 项，原 8 + 新 4）

- 原有 8 项继续覆盖多文件/重命名/引号路径解析、fallback 路径、不安全行拒绝、单行批注与移动/歧义拒绝、跨仓库隔离和单行消息格式。
- 新增 4 项：
  1. 同文件同侧范围选择：new 侧新增行范围、old 侧范围含共享上下文行、范围字段/标签生成；混合侧与跨文件拒绝。
  2. Quote：空备注默认拒绝、`allowEmptyComment` 允许空引用、范围引用消息格式。
  3. 范围刷新重定位：同位置精确、上移后 `Moved to L3-L4`、范围标签改为 `+3 to +4`、全部 `anchorKeys`/消息引用行更新；重复候选歧义与缺失保持未解析。
  4. 同路径范围在不同仓库间隔离，web-only 视图不解析 root 范围。

### `src/ui/reviewCommitAnnotations.test.tsx`（6 项，原 5 + 新 1）

- 原 5 项全部通过：单行提交/分支基点/多仓 checkpoint/过期响应与线程隔离/提交截断。
- 新增 1 项：分支 release 上下文中单击第 2 行后 Shift-click 第 3 行形成范围，先 `Quote` 空引用，再添加带文本范围批注；刷新把两行整体上移到第 3-4 行后，两条记录均显示 `Moved to L3-L4` 与 `src/feature.ts:3-4`，发送消息只含 release 上下文、更新后的范围和两条引用/备注，不含旧位置。

## 4. 验证命令与结果

仅在独立工作树执行隔离命令；未改动 Rust crate，未运行 `cargo test`，未启动/连接线上服务或数据库，未重启，未做真实浏览器/Chromium 验证。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/reviewDiff.test.ts` | **12 passed, 0 failed** |
| `nsh test src/ui/reviewCommitAnnotations.test.tsx` | **6 passed, 0 failed** |
| `nsh test src/ui/changesAutoRefresh.test.tsx` | **6 passed, 0 failed**（A60/A66 回归） |
| `nsh test src/ui/changesRefresh.test.ts` | **6 passed, 0 failed** |
| `nsh test src/ui/checkpointDiffRepositories.test.ts` | **6 passed, 0 failed**（A64 回归） |
| `nsh test src/ui/checkpointDiffRepositories.test.tsx` | **3 passed, 0 failed**（A64 UI 回归） |
| `nsh test src/ui/checkpointRollback.test.tsx` | **4 passed, 0 failed**（A54 回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

## 5. 剩余缺口

1. **范围交互方式与边界**：用 Shift-click 扩展范围，不是上游 Pierre 的拖选/键盘扩选；只支持同文件同侧端点（old 侧端点须为删除行，范围内部可包含共享上下文行），不支持混合新旧侧选区和跨 hunk 显式确认/自动收敛语义。
2. **草稿刷新保留**：已提交的批注/引用（单行与范围）会随刷新重定位；仍在输入中的 composer 草稿在重新加载 diff 时仍按原行为清理，未移植上游草稿跨刷新保留与懒加载占位挂接。
3. **范围渲染与虚拟化覆盖**：统一/左右视图都使用 `anchorKeys` 高亮范围，但本批 UI 测试只验证统一视图；左右并排视图的范围高亮与 composer 锚点仅通过类型检查和原左右视图回归路径，未单独浏览器实测。
4. **持久化与源码回跳**：批注/引用仍是 ChangesTab 实例内存 + 当前上下文隔离，不跨页面刷新/线程保留；点击批注跳回源文件行仍属 A71，未改共享契约、草稿存储或后端接口。
5. **上游其余 A65 差距**：`getReviewDiffPreview`/`getReviewBranchCommits` 的后端分页/元数据/缓存、合并基点显式确认等仍未改，见 `review-workspace.md` A65 行；共享路线图/矩阵/总审计未更新。

## 2026-12-24 主线隔离浏览器补验

NSH 0.11.0（02c8f4f）Web 包与隔离 cgear 服务。drive.mjs --approval 在临时 Git 仓库追加 6,000 行，滚到末尾，在统一和左右并排视图分别选择第 5,996 条新增样本并 Shift 点击第 5,998 条。两次均验证编辑器目标行号、Quote 后的三行范围标签，再清空批注。首屏分别挂载 24 和 16 行。键盘扩选、拖选和跨刷新持久化仍待补。
