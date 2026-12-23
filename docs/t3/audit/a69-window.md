# A69 内容检索分组可见窗口、分段加载与跨窗口键盘定位（UI 窗口批）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，2026-12-24 核对）
- **本地基线（改动前）**：`1ea647a36dcbdeb485bbbd28465460f0e1f24dc3`（`C/`，独立工作树 `mmq/5b366604`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesSearch.ts`
  - `src/ui/filesSearch.test.ts`
  - `src/ui/filesTab.fixture.tsx`
  - `src/ui/filesTab.test.tsx`
  - `docs/t3/audit/a69-window.md`（本记录）
- **未改动范围**：`crates/`（后端、Rust 契约、schema 未改）、`src/contracts.ts`、`src/runtime/`、`src/ui/filesSelection.ts`、其他 UI 文件、共享契约/路线图/覆盖表/复核文档与其他任务记录。未连接或重启线上服务，未访问真实配置或数据库，未再委派子代理；验证仅在独立工作树、隔离内存 fixture 与无头测试宿主中进行。

## 1. 上游依据与核对结论

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本地对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx:30-31` | `VISIBLE_MATCH_WINDOW = 100`；注释说明一次性渲染全部结果会拖慢界面 | `C/src/ui/filesSearch.ts` 导出 `VISIBLE_MATCH_WINDOW = 100`，`FilesTab.tsx` 以 `visibleMatchCount` 初始化为该窗口 |
| `T/.../ProjectContentSearchDialog.tsx:98-126` | 新结果到达时 `selectedIndex=0` 且 `visibleCount` 重置为 100；`selectedIndex >= visibleCount` 时把可见窗口扩为 `selectedIndex + 100`；`visibleMatches = matches.slice(0, visibleCount)`；分组只对可见窗口做 `groupContentMatches(visibleMatches)`，但扁平选择索引仍基于完整 `matches` | `C/src/ui/FilesTab.tsx` 在清空搜索、新请求、内容检索成功与上下文切换时重置 `visibleMatchCount`；键盘移动命中时调用 `visibleMatchWindowForSelection(current, next)`，仅当目标索引越过当前窗口时扩为 `selectedIndex + 100`；`visibleContentMatchGroups` 对 `outcome.matches.slice(0, visibleMatchCount())` 分组 |
| `T/.../ProjectContentSearchDialog.tsx:130-133` | `matchCounts` 按完整 `matches` 统计每个文件命中数，不随可见窗口缩水 | `C/src/ui/filesSearch.ts:contentMatchCountsByPath` 基于完整结果生成映射；`FilesTab.tsx` 组头次数取完整映射，顶部计数仍用完整结果与 `contentSearchFileCount` |
| `T/.../ProjectContentSearchDialog.tsx:135-144`、`:320-322` | 仅当 `matches.length > visibleCount` 时渲染底部哨兵；`IntersectionObserver` 检测哨兵进入视口后把 `visibleCount` 增加 `VISIBLE_MATCH_WINDOW` | NSH 0.11.0（`02c8f4f`）无 DOM `IntersectionObserver` API（仅 Web 运行时内部用于 shader 可见性）；改为在外层 `<Scroll>` 的 `onScroll` 用几何距离判断接近底部后增加窗口，并保留一个可点击/可聚焦的 `files-search-load-more` 兜底入口（文案显示已显示/总数）。`shouldLoadMoreContentMatches` 仅在仍有剩余结果、视口与内容尺寸有效且距底部 ≤80 点时返回 `true` |
| `T/.../ProjectContentSearchDialog.tsx:196-215` | `ArrowDown`/`ArrowUp` 基于完整 `matches.length` 循环；IME 组合期间忽略按键；`Enter` 打开完整 `matches[selectedIndex]` 对应文件与行号 | `C/src/ui/FilesTab.tsx:moveResultHighlight` 仍按完整 `searchResultCount()` 循环，内容模式下先扩窗口、自动展开折叠目标组，再设置选中与 `reveal`/聚焦；`handleSearchSubmit`/`activateSearchResultAt` 仍用完整索引打开命中行；IME 防护保留 |
| `T/.../ProjectContentSearchDialog.tsx:282-318` | 结果行按组内 `resultIndex` 与完整扁平索引选中；选中行滚动到可见；点击/Enter 打开命中行 | `C/src/ui/FilesTab.tsx` 保留既有折叠组头、`files-search-group-*`、`files-search-group-count-*`、`files-search-result-*`、UTF-16 高亮与 `openFile(path, line)` 行为；窗口内组内仍用原始 `resultIndex` |
| `T/packages/client-runtime/src/projectContentSearch.ts:1-39` | `splitSearchPath`、`groupContentMatches`（保留扁平 `resultIndex`）、`contentSearchFileCount` | `C/src/ui/filesSearch.ts` 既有实现保持，仅新增窗口与完整计数辅助函数 |

## 2. 本批实质改动

### 2.1 `src/ui/filesSearch.ts`

- 新增常量 `VISIBLE_MATCH_WINDOW = 100`、`SEARCH_LOAD_MORE_THRESHOLD = 80`。
- 新增 `contentMatchCountsByPath(matches)`：按完整结果统计每个路径命中次数。
- 新增 `nextVisibleMatchWindow(current)`：每次分段加载增加一个 `VISIBLE_MATCH_WINDOW`。
- 新增 `visibleMatchWindowForSelection(current, selectedIndex)`：对应上游 `selectedIndex >= visibleCount ? selectedIndex + VISIBLE_MATCH_WINDOW : visibleCount`，供键盘跨窗口定位使用。
- 新增 `shouldLoadMoreContentMatches(...)`：封装接近滚动底部且仍有剩余结果的判断，防御非有限数值与零视口/零内容高度。

### 2.2 `src/ui/FilesTab.tsx`

- **窗口状态与重置**：新增 `visibleMatchCount` 信号（初值 100）；在 `clearSearchResults`、新搜索请求（`!sameRequest`）、内容检索成功和线程/环境上下文切换处重置为 100。同查询刷新失败仍保留旧结果、旧窗口与折叠状态。
- **有界分组渲染**：`visibleContentMatchGroups` 只对 `matches.slice(0, visibleMatchCount())` 调用 `groupContentMatches`；组头命中数改为读取基于完整结果的 `contentMatchCounts`，顶部 `N matches in M files` 仍统计完整结果；未进入当前窗口的文件组在窗口扩展前不挂载。
- **分段加载**：
  - 外层 `Scroll` 增加 `onScroll={handleFilesScroll}`、`scrollEventThrottle={80}` 与 `testID="files-scroll"`；接近底部且仍有剩余命中时调用 `showMoreContentMatches` 增加 100 条窗口。
  - 内容结果底部仅在 `matches.length > visibleMatchCount()` 时渲染 `files-search-load-more` 按钮（无障碍标签含已显示/总数），点击增加一个窗口；少于等于当前窗口时隐藏。
- **键盘跨窗口定位与折叠**：`moveResultHighlight` 在内容模式下先以 `visibleMatchWindowForSelection` 扩充窗口，再沿用既有 `expandSearchGroup`、`pendingResultReveal`、`revealResultRow` 与 ref 回调，确保目标行挂载后滚动到最近位置并聚焦；`Enter`/点击仍用完整扁平索引打开 `openFile(match.path, match.line)`。折叠集合在分段加载期间保持不变，键盘进入折叠组时只自动展开目标组。
- **既有能力保持**：
  - `regexFallbackError` 计算、警告展示与清除逻辑未改（`files-search-regex-warning`）；切回非正则或重试行为不变。
  - A71 引用与选择恢复链路（`readFileSelection`、`appendQuoteToDraft`、`insertQuoteRange`、`files-quote-*`、`requestedFilePath`、草稿/选区持久化）未改；打开命中行仍走同一 `openFile` 选区恢复路径。
  - 原有分组折叠、UTF-16 高亮、截断提示、忽略列表、错误重试与上下文取消隔离保持。

### 2.3 NSH 适配说明

NSH 0.11.0 的 `Scroll` 提供 `onScroll`（`offset`、`contentSize`、`size`）而无 `IntersectionObserver`。因此上游“哨兵进入视口即加载下一窗口”改为：

1. 滚动几何接近底部（默认阈值 80 点）且存在剩余结果时自动把 `visibleMatchCount` 增加 100；
2. 保留 `files-search-load-more` 作为显式可访问入口，覆盖全部组折叠导致内容短于视口、无滚动事件等场景。

该差异仅是实现方式差异，没有缺失加载/键盘跨窗口行为；按本任务范围未改 `docs/t3/coverage.md`。

## 3. 专属测试与实测结果

### 3.1 新增测试

- `src/ui/filesSearch.test.ts`（新增 3 项，合计 12 项）：
  - 完整结果按路径计数独立于可见窗口；
  - `VISIBLE_MATCH_WINDOW`、`nextVisibleMatchWindow` 与 `visibleMatchWindowForSelection` 的窗口边界（索引 99 不扩窗、索引 100 扩为 200）；
  - `shouldLoadMoreContentMatches` 的接近底部/远离底部/无剩余/零尺寸/非有限值与阈值边界。
- `src/ui/filesTab.fixture.tsx`：新增内存 `"window"` 查询数据集，共 155 条命中（`window.ts` 1–135 行、`later.ts` 1–20 行），并提供对应文件内容，不连接真实服务或文件系统。
- `src/ui/filesTab.test.tsx`（新增 4 项，合计 17 项）：
  1. **有界渲染 + 分段加载 + 折叠保留**：初始只挂载 100 条结果（`app.count("label:/^Open window\\.ts, line /") === 100`），第 101 条与 `later.ts` 组不渲染；组头显示完整 135 条，顶部显示 `155 matches in 2 files`；折叠 `window.ts` 后点击 `files-search-load-more`，折叠保持且 `later.ts` 组出现（完整 20 条），再次展开后共 135 + 20 条全部可达，加载按钮消失。
  2. **滚动自动分段加载**：初始 100 条，`app.wheel("id:files-scroll", { y: 5000 })` 滚到末尾附近后自动加载下一窗口，`later.ts` 组与 `window.ts:135` 出现且加载按钮消失。
  3. **第 100 项可达 + 跨窗口键盘定位**：连续 99 次 `ArrowDown` 选中第 100 条 `window.ts:100`；再按一次跨过 100 条窗口边界（窗口扩为 200），第 101 条挂载并选中，`later.ts:20` 同批出现；`Enter` 打开 `window.ts` 第 101 行并恢复编辑器行标签。
  4. **键盘循环跨窗口**：初始窗口下第 101 条不可见；一次 `ArrowUp` 从首条回绕到第 155 条 `later.ts:20`，窗口扩展使跨文件目标挂载、选中并可 `Enter` 打开第 20 行。

### 3.2 命令与结果

全部在独立工作树以无头隔离 fixture 执行；未启动/重启线上服务，未访问真实配置或数据库。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/filesSearch.test.ts --offline` | 通过：**12 passed, 0 failed**（含新增 3 项窗口纯逻辑） |
| `nsh test src/ui/filesTab.test.tsx --offline` | 通过：**17 passed, 0 failed**（含新增 4 项有界渲染/分段加载/跨窗口键盘；保留 2 项 A71 引用/选区恢复、2 项折叠与跨组键盘、1 项 `regexFallbackError` 等回归） |
| `nsh test src/ui/filesSelection.test.ts --offline` | 通过：**6 passed, 0 failed**（A71 选区/草稿状态回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

**实测口径**：有界渲染以无头测试中实际匹配的结果行视图数量 `app.count(...) === 100` 与未挂载的 `files-search-result-window.ts:101` 验证；第 100 项可达以 99 次方向键后 `files-search-result-window.ts:100` 的 `selected` 无障碍状态验证；跨窗口后第 101 条与总结果 155 条挂载并可由 `Enter` 打开对应行。

## 4. 未覆盖项与剩余差距

1. **滚动触发与上游 IntersectionObserver 的细微差异**：本地只在 `Scroll.onScroll` 时检查距离阈值，不会像浏览器 `IntersectionObserver` 那样在内容缩短或窗口尺寸变化时自动触发；全部折叠导致无滚动条的场景由显式 `files-search-load-more` 按钮兜底。未做真实 Chromium 像素级滚动/阈值手测。
2. **上游其余高级展示未纳入本批**：粘性组头、语法高亮 token 彩色、按最大行号动态列宽仍缺失；本批只覆盖 `VISIBLE_MATCH_WINDOW` 分组窗口、分段加载与键盘跨窗口定位。
3. **窗口/折叠状态不跨上下文持久化**：`visibleMatchCount` 与 `collapsedSearchGroups` 均为当前 `FilesTab` 挂载内存状态，新查询、清空、切换线程/环境会重置（与既有折叠语义一致）。
4. **共享契约/服务端字段仍不在范围**：`FileSearchMatch` 仍为 `line`/`preview`，缺上游 `lineNumber`/`lineContent`、条目 `kind`/`imageOnly` 与游标分页；本批未改后端、共享契约或 `docs/t3/coverage.md`。
5. **未做全量/浏览器端到端**：仅运行上述定向无头测试与结构检查，未运行 `nsh test` 全量、未打包 Web UI、未运行真实服务端/浏览器验证。

## 2026-12-24 主线集成

对照同一 T3 提交的 `apps/web/src/state/queries.ts:56,514` 以及 `apps/server/src/workspace/WorkspaceSearchIndex.ts:71`。原 HTTP 路由总计最多 100 条，真实请求无法触发第二个窗口。现将跨文件上限改为 500，保留单文件 100 条上限。滚动扩展已取得的结果，不重复扫描仓库。

- `cargo test --offline -p cgear-server --test phase3_ergonomics_integration -- --test-threads=1` 通过。5 个文件恰好 500 条不截断，增加第 501 条后截断。
- `nsh check`、Files 相关测试 35 项及临时 Web 打包通过。隔离 Chromium 使用两个各有 60 条命中的文件，验证初次挂载 100 条，滚动至底部后挂载 120 条，第 101 项选中第二个文件第 41 行。
