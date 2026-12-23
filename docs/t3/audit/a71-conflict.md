# A71 文件编辑冲突差异、放弃确认与键盘回焦

- **日期**：2026-12-24
- **本地基线**：`e67eb68`（本工作树开始时的 `HEAD`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesConflict.ts`（新增纯逻辑模块）
  - `src/ui/filesConflict.test.ts`（新增纯逻辑测试）
  - `src/ui/filesTab.fixture.tsx`（补充内存假写冲突结果/磁盘内容控制）
  - `src/ui/filesTab.test.tsx`（新增冲突交互测试，保留既有断言）
  - `docs/t3/audit/a71-conflict.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、`src/ui/filesSelection.ts`、`src/ui/filesSearch.ts`、共享文档、verify 脚本与功能文档、依赖及锁文件。未接触线上服务、真实配置或数据库，未重启服务，未再委派。

## 1. T3 与本地上游核对

上游 `739704f1` 的冲突界面位于 `apps/web/src/components/files/FilePreviewPanel.tsx:2086-2113`：

- 文件 `changedOnDisk` 时显示内联状态条：“The file changed on disk while you were editing. Saving replaces that change.”
- 操作只有 `Save`（调用 `saveOverChangedFile`）和 `Load the file and drop my changes`（调用 `dropFileDraft` 后刷新文件）。
- 冲突标记来自 `apps/web/src/components/files/projectFilesQueryState.ts` 的 `changedOnDisk` / `isOverwriting` 与 `apps/web/src/components/files/fileSaveSessions.ts:231-316`：保存失败返回 `changed_on_disk` 时标记冲突并刷新读取；确认覆盖使用 `replaces: null` 立即再写；放弃草稿丢弃会话草稿并清除查询数据。
- 服务端 `apps/server/src/workspace/WorkspaceFileSystem.ts:682-711` 每次写入按 `ifRevisions` 集合加当前正文摘要重新比对，可接受多版本列表或相同正文重发。

本地 `docs/t3/audit/a71-save.md` 记录的本地方案差别是：

- `writeFile` 只使用现有 `FileWriteRequest { path, content, expectedSha256? }` 与 `FileWriteResult { path, sha256, conflict, diskContent? }`，没有 `ifRevisions` 集合；
- 首次保存提交打开文件时的 `sha256`；冲突后 `Overwrite disk` 只提交刚展示磁盘版本的 `sha256`；如果磁盘再次变化，服务端再次冲突，界面重新展示最新磁盘正文并保留编辑器草稿；
- 本地冲突面板此前只展示磁盘正文与 `Reload disk version` / `Overwrite disk`，没有草稿对磁盘差异视图、放弃前确认或动作后键盘回焦；`Reload disk version` 与草稿条 `Discard draft` 都直接丢弃。

本批不移植 T3 的多版本列表、自动保存队列或 `ifRevisions` 协议，只在本地现有真实字段与保存协议上补齐冲突界面能力：差异内容由当前 `editorValue()` 与冲突回包 `conflict().diskContent` 在客户端计算，不改契约、不新增字段、不重写 `save()` 校验顺序。

## 2. 本批改动

### 2.1 新增纯逻辑模块 `src/ui/filesConflict.ts`

- `computeFileConflictDiff(draft, disk, options?)`：按行比较当前草稿与磁盘正文，先裁剪公共前后缀，中间段落使用 LCS 对齐（表格单元超过上限时退化为简化配对并标记 `approximate`）；把连续删除/插入行配对为 `changed` 行，其余标记 `draft-only` / `disk-only`，并保留变更附近上下文行、折叠远距离未变行为 `gap`。
- 统计 `changedRows`、`draftOnlyLines`、`diskOnlyLines`、`replacedRows`；最多返回 200 行差异预览，超大文件（单侧超过 10,000 行或差异表格超过 1,500,000 单元）返回明确的 `tooLarge`/`approximate`/`truncated` 状态，不阻塞界面。
- `formatFileConflictDiffSummary(diff)`：生成界面摘要（差异行数、仅草稿/仅磁盘行数、简化/截断提示）。
- 纯模块不接触契约、存储或协议；仅处理字符串。

### 2.2 修改 `src/ui/FilesTab.tsx`

- **冲突差异查看**：
  - 冲突面板新增 `files-conflict-diff-toggle`（“Show differences” / “Hide differences”），仅在 `conflict().diskContent` 存在时可用；`diskContent` 缺失时显示 “Differences unavailable” 且禁用，保留原有 `(disk content unavailable)` 文案与禁用的覆盖按钮。
  - 展开后显示 `files-conflict-diff` 区域：左侧当前草稿行、右侧磁盘版本行、行号、差异摘要；变更加删行有背景区分，远处未变行折叠为 `gap` 提示；截断/超大文件有明确说明。
  - 差异实时使用 `editorValue()` 与 `conflict().diskContent` 计算；第二次冲突回包到达时差异随最新磁盘正文更新，草稿与选区不变。
  - 保留原有磁盘正文区块与精确文本显示，既有 verify 的 `files-conflict` 内精确文本断言不受默认折叠的差异面板干扰。
- **放弃操作确认**：
  - 冲突期间，`Reload disk version`（`files-conflict-reload`）和草稿条 `Discard draft`（`files-discard-draft`）都不会立即丢弃，而是显示内联确认 `files-conflict-discard-confirm`，说明将丢弃本地草稿并加载磁盘版本且不可撤销。
  - 确认按钮 `files-conflict-reload-confirm` 调用原有 `openFile(..., { discardDraft: true, clampSelection: currentSelection, focusEditor: true })`；取消按钮 `files-conflict-reload-cancel`（“Keep draft”）关闭确认并保留草稿/磁盘对比/冲突状态。
  - 确认打开时隐藏普通冲突操作行，避免重复触发；若在确认期间继续编辑草稿，编辑事件自动取消待确认丢弃。非冲突状态的 `files-discard-draft` 保持原有直接丢弃行为，保留既有测试断言。
- **键盘回焦**：
  - 打开放弃确认后自动聚焦 `Keep draft` 取消按钮，并滚动到可见位置；`Enter` 取消或 `Escape` 取消确认后都把焦点与选区还给编辑器（`restoreEditorFocusAndSelection`），用户可立即继续编辑。
  - 覆盖保存成功、冲突面板消失后同样把焦点与选区还给编辑器；`restoreEditorFocusAndSelection` 增加挂载/文件世代校验和选区长度钳位，避免切环境或过期异步回调抢焦点。
  - 确认加载磁盘版本沿用 `openFile` 的 `focusEditor`、草稿恢复与选区钳位逻辑。
- **保留约束**：
  - `save()` 的二次冲突检查、`expectedSha256` 取值、`saving`/`fileLoading` 保护与 `writeFile` 调用协议未改；二次冲突仍只确认刚展示的磁盘 SHA。
  - 草稿与选区持久化、只读（二进制/截断预览）、跨环境/跨线程清理保持不变；新增的 `conflictDiffOpen`、`conflictDiscardConfirm` 与取消按钮 ref 在 `openFile`、`resetFileState`、保存成功/冲突无正文及卸载时重置，旧确认/差异状态不会泄漏到新上下文。
  - 保留 `files-conflict`、`files-conflict-reload`、`files-conflict-overwrite`、`files-discard-draft`、`files-save`、`files-editor` 等既有选择器与既有测试断言。

### 2.3 测试与 fixture

- `src/ui/filesConflict.test.ts` 新增 6 项纯逻辑测试：相同正文、替换/删除/新增行、上下文与 gap 折叠、预览截断与超大文件、表格过大时简化配对、末尾换行差异。
- `src/ui/filesTab.fixture.tsx` 让内存假 `writeFile` 在冲突与成功时同步更新假磁盘正文，并增加 `fix-omit-conflict-content` 控制冲突回包省略 `diskContent`（模拟无可确认正文的只读/二进制语义）；不接触真实文件系统。
- `src/ui/filesTab.test.tsx` 新增 4 项 UI 测试（原有 17 项均保留）：
  1. 打开差异查看草稿/磁盘逐行内容与摘要；冲突中草稿条丢弃也先确认；取消后焦点回编辑器且选区仍可替换；确认加载磁盘版本清空草稿与冲突。
  2. 首次覆盖再次冲突时差异更新为最新磁盘版本、草稿与选区保持；再次覆盖成功后焦点回编辑器且选区可继续替换。
  3. `diskContent` 缺失时差异切换与覆盖均禁用，确认后仍可加载磁盘版本。
  4. 冲突差异展开并打开放弃确认后切换环境，新环境不保留冲突/差异/确认状态，切回原环境恢复草稿但无冲突状态。

## 3. 验证命令与结果

本批未修改 Rust crate、契约/schema/runtime 或依赖，未运行 `cargo test`；未重启或连接服务、未使用真实数据库/配置、未运行 Chromium verify（verify 脚本与选择器未改）。

```bash
nsh check
nsh test src/ui/filesConflict.test.ts
nsh test src/ui/filesTab.test.tsx
nsh test src/ui/filesSelection.test.ts
node scripts/check-repo.mjs
git diff --check
```

结果（2026-12-24 本工作树）：

- `nsh check`：**通过**（No type errors in src）
- `nsh test src/ui/filesConflict.test.ts`：**6 passed, 0 failed**
- `nsh test src/ui/filesTab.test.tsx`：**21 passed, 0 failed**（含既有 17 项与新增 4 项）
- `nsh test src/ui/filesSelection.test.ts`：**6 passed, 0 failed**
- `node scripts/check-repo.mjs`：**通过**（5 structural checks, 0 violations）
- `git diff --check`：**通过**（无输出）

## 4. 缺口与后续

1. **上游模型差距仍在**：T3 的多版本 `replaces` 列表、相同正文重发确认、自动保存队列与 `ifRevisions` 协议未移植；本地仍为单版本 `expectedSha256` 二次确认协议。外部进程在服务端比较与写入之间修改磁盘的跨进程事务窗口仍按 `a71-save.md` 保留。
2. **差异实现边界**：客户端仅做行级比较，无词级行内高亮或合并编辑；超过 10,000 行、1,500,000 差异单元或 200 行预览时使用简化/截断提示；未在真实 Chromium 中检查长行换行、滚动与面板高度；差异展开后右侧编辑器底部面板仍受原 `maxHeight: 380` 约束，极端小窗口中可能需要滚动或折叠差异查看，未做像素级验证。
3. **确认范围**：放弃确认只在存在冲突时启用；非冲突草稿条的 `Discard draft` 为保留既有测试断言仍是直接丢弃，与 T3 直接丢弃草稿一致。确认交互为内联区域而非原生对话框，未验证原生桌面窗口。
4. **未做全量/live 验证**：未运行全量 `nsh test` 或 Web 打包；既有 verify 选择器与断言保持不变，但本批未运行隔离 Chromium `drive.mjs --approval`。

### 2026-12-24 主线联验

隔离 Chromium `2026-12-23T18-50-32-076Z-ceb16dc0-b033-42ed-9912-1e9b40da83f3` 的 file-compare 与 file-review-conflict 验证草稿和磁盘两侧内容、取消重新加载、连续外部编辑时再次确认与最终写入。主线 NSH 546 项通过。

2026-12-24 后续[文件保存联测](a71-save.md)已将单摘要字段替换为 ifRevisions。计划新建仍使用 createOnly，确认覆盖仅提交刚刚查看的版本。以上保留原批次记录。
