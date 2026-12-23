# A69 文件检索界面与定位（UI 批 1）

## 2026-12-24 主线校正

`a725329` 已将服务端区间改为相对于 preview 的 UTF-16 单位，集成时去掉二次转换，拒绝切开代理对的区间。下文的 Rust char 换算只描述原分支。对照同一上游的 `RightPanelTabs.tsx`，浏览器点加号时桌面 Menu.popup 没有出现 Files 选项，已改用 nsh/base 的 Menu 和 MenuItem。隔离 Chromium 从加号打开 Files，在中文和 emoji 后搜索并打开大文件，验证只读。

- **日期**：2026-12-23
- **本地基线**：`434e10856334c2f1f8ee81c4916cfecc211d01de`（`434e108`）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4f0fb28f8ecee43d6`（`739704f1`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesSearch.ts`（新增纯逻辑模块）
  - `src/ui/filesSearch.test.ts`（新增纯逻辑测试）
  - `src/ui/filesTab.fixture.tsx`（新增隔离 UI fixture，内存假文件/搜索/忽略数据，无真实服务）
  - `src/ui/filesTab.test.tsx`（新增 NSH 无头 UI 测试）
  - `docs/t3/audit/a69-ui-batch1.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、其他 UI 文件、依赖与锁文件、`docs/t3/audit/review-workspace.md`、`docs/t3/audit/delivery-matrix.md`、路线图及其他任务文件。未接触线上服务、真实配置或 DB，未重启服务，未再委派子代理。

## 1. 上游与本地依据

- 上游契约与检索语义（仅阅读，未改本地契约/后端）：
  - `T/packages/contracts/src/project.ts:ProjectSearchEntriesInput`、`:ProjectSearchEntriesResult`、`:ProjectSearchContentsInput`、`:ProjectSearchContentsResult`、`:ProjectContentMatch`、`:ProjectContentMatchRange`、`:ProjectListEntriesInput`、`:ProjectListIgnoredFilesInput`、`:ProjectListIgnoredFilesResult`；
  - `T/apps/server/src/workspace/WorkspaceSearchIndex.ts:searchNames`、`searchContents`（上游含 `lineNumber`/`lineContent`、`regexFallbackError`、`kind`/`imageOnly`、忽略规则与分页/截断）；
  - `T/apps/server/src/workspace/WorkspaceEntries.ts:listIgnoredFiles`。
- 上游界面参考：
  - `T/apps/web/src/components/files/FileBrowserPanel.tsx:FileSearchField`：搜索框 Escape 清空/关闭、搜索态与错误重试提示、截断提示；
  - `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx`：结果选择高亮、`ArrowUp`/`ArrowDown` 循环、`Enter` 打开命中、结果数/文件数/截断状态、`openMatch` 传入命中行号、按文件分组；
  - `T/apps/web/src/components/search/HighlightedSearchLine.tsx`：`matchRanges` 高亮 span；
  - `T/apps/web/src/components/chat/FileSearchResults.tsx`：匹配预览高亮上限与路径/行号展示；
  - `T/apps/web/src/components/files/FilePreviewPanel.tsx`（`revealLine`）与 `fileLineReveal.ts`：打开文件后定位命中行；
  - `T/apps/web/src/components/AddProjectToMachineDialog.tsx`：忽略文件列表、过滤查询、字节大小与截断提示。
- 本地现有契约/接口（未改）：
  - `C/src/contracts.ts:FileSearchMatch`（`path`/`line`/`preview`/`matchRanges`）、`FileContentSearchResult`（`matches`/`truncated`）、`FileEntrySearchResult`（`query`/`matches`/`truncated`）、`IgnoredFilesResult`（`files[].path`/`byteLength`、`truncated`）、`FileSearchOptions`（`caseSensitive`/`wholeWord`/`regex`）；
  - `C/src/runtime/registry.ts:searchFiles`、`searchFileEntries`、`listIgnoredFiles`、`readFile`、`listFiles`、`writeFile`（均已有 `AbortSignal` 参数，除 `writeFile`）；
  - `C/src/ui/FilesTab.tsx` 原实现：内容搜索未使用 `matchRanges`、点击命中只 `openFile(path)` 不定位行、无截断提示/错误重试、无 ignored 列表入口、无搜索结果键盘导航、旧异步请求无 abort 且切线程未重置完整搜索选项/高亮/文件加载。

## 2. 本批实质改动

### 2.1 新增纯逻辑模块 `src/ui/filesSearch.ts`

- **请求与选项**：`buildFilesSearchRequest` 规范化 trim 查询；仅 `ignored` 模式允许空查询（列出全部忽略文件）；键绑定模式/查询/内容搜索三选项；内容搜索产出 `contentOptions` 并随 `searchFiles` 传入。
- **匹配区间高亮**：`buildSearchPreviewSegments` 将服务端返回的 `matchRanges`（Rust char 索引）转换为 JS UTF-16 偏移并切分为普通/高亮片段；防御性处理负值、倒序、越界、非数字、过长预览（>1000 字符不强行高亮）与过多区间（上限 50），排序合并重叠/相邻区间，保留 emoji 等 astral 字符前后的精确偏移。
- **定位与键盘辅助**：`countTextLines`、`resolveLineSelection` 按 1-based 行号钳位并支持 CRLF（选中目标行文本、不含换行）；`resolveSearchHighlightIndex`/`moveSearchHighlight` 提供结果高亮索引解析与上下循环；`contentSearchFileCount` 统计命中去重文件数；`formatByteLength` 格式化 ignored 字节大小。
- 常量：`ENTRY_SEARCH_LIMIT = 80`、`IGNORED_FILES_LIMIT = 200`（与现有后端默认/上限一致）。

### 2.2 修改 `src/ui/FilesTab.tsx`

- **真实搜索字段与选项接入**：
  - 搜索模式扩展现有接口为 `Files` / `Content` / `Ignored`；内容模式继续通过 `searchFiles(env, tid, query, signal, { caseSensitive, wholeWord, regex })` 传入全部现有选项，切换选项在有查询时重跑当前搜索。
  - 文件/目录名搜索调用现有 `searchFileEntries`（传 `limit: 80` 与 abort signal），使用返回的 `query`/`matches`/`truncated`。
  - 内容搜索使用返回的 `matches[].path`/`line`/`preview`/`matchRanges` 与 `truncated`。
  - 新增 Ignored 模式调用现有 `listIgnoredFiles(env, tid, query || undefined, 200, signal)`，展示 `files[].path`、`files[].byteLength` 与 `truncated`；空查询列出全部忽略文件，输入查询后过滤。
  - 结果头展示命中/文件计数，所有模式显示截断提示；空结果显示模式对应空态。
- **匹配区间高亮与定位**：
  - 内容结果预览按 `matchRanges` 渲染高亮片段 span（`files-search-highlight-*`），含 emoji 预览的 UTF-16 偏移正确；未合法/为空时回退纯文本。
  - 点击内容命中或键盘 `Enter` 打开对应文件并将命中 `line` 传入 `openFile(path, line)`；读取成功后定位到该行（越界钳位、CRLF 处理），选中目标行、聚焦编辑器并滚动到可见位置；编辑器无障碍标签与 `files-editor` 保持目标行信息（`File editor: <path>, line <n>`）。
  - 点击文件名/目录结果保持既有行为：目录结果清空搜索并展开目录祖先，文件结果打开文件。
- **错误、重试与键盘交互**：
  - 搜索错误在结果区显示 `files-search-error`（`role="alert"`）及 `files-search-retry` 重试按钮；同一查询刷新失败保留旧结果，新查询失败清空旧结果直到重试成功；并提供 `files-search-loading` 加载态。
  - 搜索框支持 `Enter` 提交/打开当前高亮结果（若查询与结果键一致且有命中），上下方向键在结果数内循环移动高亮并 `reveal` 行到视口，结果行聚焦/悬停同步高亮；`Escape` 清空查询/结果并使搜索框失焦；IME 组合期间拦截方向键/Escape/Enter，失焦重置组合状态。
  - 保留已存在的搜索提交按钮、清空按钮、刷新按钮、模式按钮与 Aa/W/.* 选项的无障碍标签及视觉状态。
- **切线程/环境隔离**：
  - 新增 `contextEpoch`、挂载标记与 `isCurrentContext(env, tid, epoch)`；`listFiles`、`readFile`、`searchFiles`、`searchFileEntries`、`listIgnoredFiles` 全部使用 `AbortController` 并在清理/切上下文/取消时 abort，迟到响应、错误与 finally 均校验上下文/世代，丢弃旧线程/旧环境结果。
  - 切上下文时中止目录/搜索/文件请求、清空目录缓存与展开状态、清空搜索查询/模式/三选项/结果/高亮/错误/加载态，并完整重置文件/保存/引用状态（含 `revealLine`）；旧环境的相同线程 ID 也独立隔离。
  - `save`、`appendQuoteToDraft` 与 `openFile` 增加上下文/世代校验，旧保存/引用/读取完成不会污染新线程；卸载 cleanup abort 所有在途请求并清理结果行/输入 ref。
  - 同一搜索键刷新失败保留上一次结果；旧请求 abort 后若仍 resolve/reject 均不会覆盖当前结果或错误。
- **保持既有功能**：文件树加载/展开/错误展示、保存与冲突处理（`files-conflict-*`）、选区/手填行范围引用插入草稿（`files-quote-*`）、`requestedFilePath` 外部打开回调、后台空检查等均保留；编辑器增加最大高度以便多行文件内部滚动定位，未引入行号栏/专用查看器。

### 2.3 专属测试

- `src/ui/filesSearch.test.ts`（7 项纯逻辑测试）：
  - 请求键/trim/空 ignored 列表与内容选项键；
  - 预览分段、重叠/相邻合并、emoji UTF-16 偏移、无效/越界/过长防御；
  - 行号钳位/CRLF/空行/astral 字符选择范围；
  - 高亮索引解析与循环（含空列表/越界/不可用值）；
  - 去重文件计数与字节格式化。
- `src/ui/filesTab.fixture.tsx` + `src/ui/filesTab.test.tsx`（5 项 NSH 无头 UI，全部使用内存假 registry 数据集与可控延迟/失败/abort 记录，无真实服务/DB/文件系统）：
  1. 内容搜索高亮（含 emoji 两处高亮）、计数、`ArrowDown`+`Enter` 打开第二结果、点击命中定位行、目标行选区可被输入替换、Escape 清空回树；
  2. 内容截断提示、Aa/W/.* 选项同请求传入、文件名搜索结果与目录展开、Ignored 列表（查询/limit/字节长度/截断提示/过滤/打开忽略文件）；
  3. 搜索错误 `role=alert`、同查询失败保留旧结果、重试恢复、新查询失败清空旧结果再恢复；
  4. 线程切换 abort 旧搜索并清空查询/结果、旧成功不泄漏、旧失败不覆盖新线程成功结果、同线程 ID 跨环境隔离；
  5. 线程/环境切换 abort 旧文件读取与目录列表，迟到响应不显示到新上下文，树仍显示新环境数据。

## 3. 验证命令与结果

本批未修改 Rust crate 或共享契约，未运行 `cargo test`；未启动/重启线上服务、未使用真实配置/DB、未运行浏览器集成。

```bash
node scripts/check-repo.mjs
nsh check
nsh test src/ui/filesSearch.test.ts
nsh test src/ui/filesTab.test.tsx
nsh test src/ui/workspaceLayout.test.tsx
nsh test src/ui/logic.test.ts
```

结果（2026-12-23 本工作树）：

- `node scripts/check-repo.mjs`：**通过**（`5 structural checks, 0 violations`）
- `nsh check`：**通过**（`No type errors in src`）
- `nsh test src/ui/filesSearch.test.ts`：**7 passed, 0 failed**
- `nsh test src/ui/filesTab.test.tsx`：**5 passed, 0 failed**
- `nsh test src/ui/workspaceLayout.test.tsx`：**3 passed, 0 failed**（RightPanel/Workspace 回归）
- `nsh test src/ui/logic.test.ts`：**7 passed, 0 failed**

## 4. 未覆盖项与剩余依赖

1. **共享契约与后端 A69 缺口（本批未改）**：
   - 本地 `FileSearchMatch` 仍为 `line`/`preview`，缺上游 `lineNumber`/`lineContent`；`FileContentSearchResult` 缺 `regexFallbackError`；entry search 缺 `kind`/`imageOnly` 过滤字段与分页游标；`IgnoredFilesResult` 无分页游标/继续加载。
   - 服务端内容搜索仍不统一遵守 `.gitignore`、仅跳过硬编码目录；自定义正则子集不支持的/非法正则在服务端仍直接报错，未降级为字面量并返回 `regexFallbackError`；UI 只能显示当前错误并允许用户关闭正则/重试，无法展示降级提示；扫描上限/分页未与上游对齐。
2. **Ignored 列表限制**：仅使用现有 `query`/`limit=200`/`truncated` 字段，超过上限显示截断提示并提示细化查询；无游标加载更多，也未实现上游复制克隆时的忽略文件多选/打包。
3. **编辑器定位能力**：当前 FilesTab 仍是普通多行文本 `Input`，无上游 CodeView 的行号栏、虚拟化、语法高亮或跨刷新记忆位置；命中定位通过原生选区/聚焦/滚动与无障碍标签实现，语义行选择已测试但未在真实 Chromium/Linux 宿主做像素级滚动验证。
4. **结果展示差异**：内容结果仍为平铺列表（带路径/L 行号/高亮预览/计数），未按上游 `ProjectContentSearchDialog` 按文件分组折叠，也未做客户端语法高亮；匹配区间高亮仅使用服务端 `matchRanges`，无上游正则回退时的客户端重算。
5. **未做真实服务端/浏览器与全量套件**：未运行隔离 `cgear-server`/Chromium 假真实工作区端到端，未运行 `nsh test` 全量或 Web 打包；共享审计矩阵/路线图由协调者统一更新。
