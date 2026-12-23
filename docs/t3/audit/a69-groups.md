# A69 文件检索结果分组、折叠与跨组键盘定位（UI 分组批）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，2026-12-24 核对）
- **本地基线（改动前）**：`cfaf47fc96773fd31507d29b6d2ad03417c09669`（`C/`，独立工作树 `mmq/4a6fdf61`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesSearch.ts`
  - `src/ui/filesSearch.test.ts`
  - `src/ui/filesTab.fixture.tsx`
  - `src/ui/filesTab.test.tsx`
  - `docs/t3/audit/a69-groups.md`（本记录）
- **未改动范围**：`crates/`、`src/contracts.ts`、`src/runtime/`、服务端接口与持久化、其他 UI 文件、路线图、共享契约/覆盖表/路线图/复核文档与其他任务记录。未访问线上服务或真实数据库，未重启服务，未重新委派子代理；验证仅在独立工作树与无头测试宿主中进行。

## 1. 上游依据与核对结论

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本地对齐 |
| --- | --- | --- |
| `T/packages/client-runtime/src/projectContentSearch.ts:splitSearchPath`、`groupContentMatches`、`contentSearchFileCount` | 按文件路径分组，文件按首次命中顺序；路径拆为文件名与所在目录；每个命中保留扁平结果索引 `resultIndex`；文件数按去重路径统计 | `C/src/ui/filesSearch.ts` 新增 `splitSearchPath`、`groupContentMatches`（含 `resultIndex`），`contentSearchFileCount` 保持去重计数 |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx:visibleMatches`、`groups`、`matchCounts`、`fileCount` | 组头展示文件名、目录、文件命中数；命中数按完整结果统计而非当前可见窗口；顶部状态显示结果数与文件数（截断时带 `+`） | 组头显示展开/折叠箭头、文件图标、文件名、目录与精确命中次数（`files-search-group-count-<path>`）；顶部 `files-search-count` 保留现有 `N matches in M files` 文案与文件去重计数；截断提示保留 |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx` 键盘处理 | `ArrowUp`/`ArrowDown` 在扁平结果索引上循环并跨文件组移动；选中行滚动到可见（`scrollIntoView({ block: "nearest" })`）；`Enter` 打开当前命中的 `path` 与 `lineNumber`；IME 组合键（`isComposing`/`keyCode===229`）忽略 | `C/src/ui/FilesTab.tsx` 的 `moveResultHighlight` 保持扁平索引循环，跨组时自动展开目标文件的折叠组，通过行 ref 调用 `reveal({ vertical: "nearest", animated: false })` 并可选聚焦目标行；`Enter` 沿用 `openFile(path, line)`；IME 防护保留 |
| `T/apps/web/src/components/search/HighlightedSearchLine.tsx`、`ProjectContentSearchDialog.tsx` 结果行 | 高亮区间按 JS 字符串 UTF-16 code unit 切片；点击/Enter 打开命中行 | 保留既有 `buildSearchPreviewSegments` 的 UTF-16 区间校验/合并/高亮，`matchRanges` 相对 `preview` 的 UTF-16 语义不变；分组后行仍按扁平 `resultIndex` 生成 `files-search-highlight-*`、`files-search-preview-*` 与 `files-search-result-<path>:<line>` |
| 上游折叠组头核对 | 在 `739704f1` 的 `ProjectContentSearchDialog.tsx` 中组头只有粘性分组标题与命中数徽标，未发现点击折叠/展开文件组的实现；折叠交互按本任务要求在本地面板补齐，沿用 T3 可折叠文件区的 `accessibilityState={{ expanded }}`、箭头图标与可点击标题约定 | 本地面板实现可折叠文件组头、持久于当前挂载上下文的折叠状态；键盘移入折叠组时自动展开并定位，折叠组仍显示命中次数 |

## 2. 本批实质改动

### 2.1 `src/ui/filesSearch.ts`

- 新增 `splitSearchPath(path)`：按最后一个 `/` 拆分文件名与目录，根目录文件目录为空串。
- 新增 `groupContentMatches<A extends { path: string }>(matches)`：保持视图中结果顺序，按路径首次出现顺序分组，组内保存原始 `resultIndex`，不重排命中行。
- `contentSearchFileCount` 放宽为只要求 `path` 的泛型输入，与上游签名语义一致，运行时行为不变。
- 预览高亮 `buildSearchPreviewSegments`、行/高亮索引辅助与格式化函数未改动。

### 2.2 `src/ui/FilesTab.tsx`

- **按文件分组**：内容搜索结果改为按 `groupContentMatches(outcome().matches)` 渲染；每个文件组头含折叠箭头、文件图标、文件名、目录（根文件为空时占位）、命中数徽标与 `accessibilityState={{ expanded }}`；`files-search-group-<path>` 为组头选择器，`files-search-group-count-<path>` 为组命中数。
- **折叠状态**：`collapsedSearchGroups` 保存当前搜索的折叠路径；点击组头切换；新请求键、清空搜索/切换模式、切换线程或环境以及清理未完成搜索时重置；同查询刷新失败沿用既有保留旧结果逻辑并保留当前折叠状态。组头折叠后隐藏该组命中行，但保留该组次数、顶部总命中/文件计数与截断提示。
- **次数**：顶部 `files-search-count` 继续显示 `N matches in M files`（保留既有选择器与文案）；组头显示该文件全部命中次数，折叠或勾选后不丢失。
- **键盘跨组展开与定位**：
  - 搜索输入聚焦时沿用原有 `keymap.bind` 的 `ArrowUp`/`ArrowDown`/`Escape` 行为；新增非编辑焦点下的 `notEditing` 绑定，使点击组头后焦点离开搜索框仍可用方向键跨组导航，同时文件编辑器聚焦时不会抢占文本编辑方向键。
  - 结果区容器与结果行同样处理方向键/Escape（IME 期间忽略），方向键移动扁平索引并跨组；若目标命中位于折叠组，先展开该组再设置高亮，待行挂载或已挂载后 `reveal({ vertical: "nearest" })`，从结果区/组头导航时聚焦目标行；仍兼容搜索框聚焦时不移动焦点、由 Enter 提交打开命中的路径。
  - 搜索输入 `Enter` 打开当前扁平索引命中，调用既有 `openFile(path, line)`；组件仍保留 `files-search-result-<path>:<line>`、`files-search-preview-<flatIndex>`、`files-search-highlight-<flatIndex>-<part>` 等既有选择器。
- **保留既有行为**：
  - UTF-16 高亮区间计算与 `files-search-highlight-*` 背景样式不变，分组后预览包含 emoji/代理对仍精确高亮。
  - A71 保存冲突、草稿恢复/丢弃、选区恢复、引用插入草稿（`files-quote-*`）、选区文本替换与外部 `requestedFilePath` 打开流程未改；点击结果/键盘 Enter 仍以命中行调用 `openFile`，目标行选区与草稿隔离保持。
  - 既有搜索模式、选项、忽略列表、错误重试、请求取消/上下文隔离、文件名结果目录展开与截断提示保持。

### 2.3 专属测试

- `src/ui/filesSearch.test.ts`（9 项，全部通过）：
  - 新增分组纯逻辑测试：按首次命中顺序分组、同文件不相邻命中合并、保留 `resultIndex`、文件名/目录拆分、空数组与文件去重计数。
- `src/ui/filesTab.fixture.tsx`：
  - 新增内存 `groupMatches` 数据集与 `"groups"` 查询，覆盖同文件两条不连续命中（`src/app.ts`）、根文件（`README.md`）、嵌套目录文件（`src/util.ts`）与 emoji 后第二处匹配区间；不连接真实服务或文件系统。
- `src/ui/filesTab.test.tsx`（12 项，全部通过；新增 2 项）：
  1. 内容结果按文件分组、组头名称/目录/次数与顶部 `4 matches in 3 files`、emoji 后 UTF-16 高亮、点击折叠隐藏组内行但保留次数与总数、重新展开、新查询重置折叠状态。
  2. 折叠全部组后：从组头/非编辑焦点 `ArrowDown` 跨入 `README.md` 自动展开并选中目标行，继续 `ArrowDown` 跨入 `src/util.ts`、再进入 `src/app.ts` 并选中扁平索引 3 的第二条命中，验证未展开的组保持折叠、循环回绕与 `Enter` 打开 `src/app.ts` 第 3 行；同时覆盖原有 10 项 A71 草稿/选区/冲突/请求隔离等回归。

## 3. 验证命令与结果

全部在独立工作树以隔离无头测试执行；未启动/重启线上服务，未访问真实配置或数据库。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/filesSearch.test.ts --offline` | 通过：**9 passed, 0 failed**（含新增 2 项分组逻辑） |
| `nsh test src/ui/filesTab.test.tsx --offline` | 通过：**12 passed, 0 failed**（含新增 2 项分组/折叠/跨组键盘） |
| `nsh test src/ui/filesSelection.test.ts --offline` | 通过：**6 passed, 0 failed**（A71 选区/草稿状态回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

## 4. 未覆盖项与剩余依赖

1. **上游高级展示未移植**：`T/apps/web/src/components/search/ProjectContentSearchDialog.tsx` 的 100 条可见窗口/IntersectionObserver 增量加载、粘性组头、语法高亮 token 彩色、按最大行号动态列宽及 `VISIBLE_MATCH_WINDOW` 滚动装载未引入；本地面板沿用现有服务端结果上限/截断提示与文本高亮。
2. **共享契约/服务端字段仍缺失（本批未改）**：`FileSearchMatch` 仍是 `line`/`preview`，缺上游 `lineNumber`/`lineContent`；内容检索缺 `regexFallbackError` 降级字段；条目检索缺 `kind`/`imageOnly` 与分页游标；这些留待契约/服务端批次。
3. **折叠状态范围**：折叠集合是当前 FilesTab 挂载上下文内的内存状态，查询键变化、清空搜索、切换线程/环境会重置；不跨页面重载或线程持久化（搜索状态本身也不跨线程保留）。
4. **定位验证粒度**：无头测试验证了组展开、选中状态、目标行焦点与 `openFile` 定位行/无障碍标签；未在真实 Chromium 中测量滚动容器像素位移或粘性组头遮挡，留待隔离浏览器端到端验证。
5. **未做全量/服务端回归**：本批仅改 UI 文件，未运行 `cargo test`、`nsh test` 全量或浏览器 `drive.mjs`；共享审计矩阵、路线图与既有缺口文档由协调者统一更新。
