# A69 文件内容检索行号列宽、组内对齐与窄屏长路径（行号布局批）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，2026-12-24 核对）
- **本地基线（改动前）**：`799efe3769dff5461960751b8fb3b0b99043186e`（`C/`，独立工作树 `mmq/f51d133f`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesSearch.ts`
  - `src/ui/filesSearch.test.ts`
  - `src/ui/filesTab.fixture.tsx`
  - `src/ui/filesTab.test.tsx`
  - `docs/t3/audit/a69-lines.md`（本记录）
- **未改动范围**：`crates/`、共享契约与 `src/contracts.ts`、`src/runtime/`、`schema.sql`、依赖与锁文件、其他 UI 文件、共享路线图/覆盖表/复核文档及其他任务记录。未接触线上服务、真实配置或数据库，未重启服务，未再委派子代理；验证仅在独立工作树、内存 fixture 与无头测试宿主中执行。

## 1. 上游依据与核对结论

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本地对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx:129` | `lineNumberWidth = max(2.5rem, maxDigits ch)`，`maxDigits` 取当前可见 `visibleMatches` 中最大行号位数，不只取某一组；列宽由固定最小宽度与最大行号共同决定 | `C/src/ui/filesSearch.ts` 新增 `contentLineNumberColumnWidth`，以当前可见窗口（`matches.slice(0, visibleMatchCount())`）的最大行号位数计算列宽；因 NSH 长度样式为点数而非 `ch`/`rem`，用最小 40 点（对应 2.5rem）、每位数字 7 点再加 4 点留白换算；1–5 位保持 40 点，6 位（100000 起）扩为 46 点，并防御非有限/非正行号 |
| `T/.../ProjectContentSearchDialog.tsx:291-318` | 每条命中为单行按钮：左侧右对齐、`tabular-nums` 行号列使用同一动态宽度，右侧预览 `min-w-0 flex-1 truncate whitespace-pre`；同一文件组内行号与预览起止位置对齐 | `C/src/ui/FilesTab.tsx` 的内容命中行改为单行 `line-number + preview` 结构：行号列右对齐、等宽数字并使用全局可见窗口列宽；预览列 `flex-1 min-w-0 truncate` 承接既有 UTF-16 分段高亮。组头不再重复的路径改为由分组标题承载，组内所有命中行共享同一行号与预览列起点 |
| `T/.../ProjectContentSearchDialog.tsx:258-277` | 组头展示文件名、目录（`min-w-0 truncate`）与右侧命中数徽标（`tabular-nums`）；长路径在窄宽下由弹性布局截断而非撑破容器 | `C/src/ui/FilesTab.tsx` 组头使用 `w-full min-w-0` 与可收缩路径块：正常宽度下文件名最多占路径块 55%，目录占剩余空间并末尾省略；通过内容区 `onLayout` 测得可用宽度小于 300 点时切换为紧凑两行（文件名一行、目录一行），目录使用中段省略以同时保留根目录与邻近文件夹；命中数徽标增加 `tabular-nums`。完整路径始终保留在组头/命中行的无障碍标签中 |
| `T/apps/web/src/components/search/HighlightedSearchLine.tsx` | 命中文本按 UTF-16 区间拆分为高亮片段，并叠加语法高亮 token | 保留既有 `buildSearchPreviewSegments` 的 UTF-16 校验、合并与 `files-search-highlight-*` 背景高亮；本批不引入语法高亮 token 引擎 |
| `T/.../ProjectContentSearchDialog.tsx:196-215`、`scrollSelectedRowIntoView` | 方向键跨组/跨窗口循环，选中行滚动可见，Enter 打开对应行号 | 既有 `moveResultHighlight`、`revealResultRow`、跨窗口扩窗、折叠组自动展开与 `openFile(path, line)` 保持；行 DOM/无障碍标签与全部既有 testID 不变 |
| `T/.../ProjectContentSearchDialog.tsx` 其余高级展示 | 粘性组头、语法 token 彩色、IntersectionObserver 哨兵等 | 本批未引入；100 行增量窗口、滚动加载与显式 `files-search-load-more` 保持上一批实现 |

## 2. 本批实质改动

### 2.1 `src/ui/filesSearch.ts`

- 导出 `MIN_LINE_NUMBER_COLUMN_WIDTH = 40`、`LINE_NUMBER_DIGIT_WIDTH = 7`、`LINE_NUMBER_COLUMN_PADDING = 4`。
- 新增纯函数 `contentLineNumberColumnWidth(matches)`：遍历可见匹配，钳位无效/负数/0/NaN 行号，取最大十进制位数，返回 `max(40, maxDigits * 7 + 4)`。
- 既有请求键、UTF-16 预览分段、分组、计数、100 行窗口与滚动加载辅助未改。

### 2.2 `src/ui/FilesTab.tsx`

- **动态行号列宽**：新增 `contentResultsWidth` 信号与 `contentLineNumberWidth` 计算值；列宽按当前 `visibleMatchCount()` 窗口内所有内容匹配的最大行号计算（与上游 `visibleMatches` 口径一致），窗口扩为 200/300 或新查询返回更大行号时自动重算，所有组使用同一列宽以保持跨组对齐。
- **组内命中行对齐**：内容命中按钮改为单行布局：固定宽度的右对齐行号列（`files-search-line-<flatIndex>`，`tabular-nums`、唯一文本为行号数字）+ 弹性预览列（既有 `files-search-preview-<flatIndex>` 与高亮 `files-search-highlight-<flatIndex>-<part>`）。路径不再在每个命中行重复，由可折叠组头展示；点击/键盘 Enter 仍用完整扁平索引打开 `path` 与 `line`。
- **长路径窄屏展示**：内容结果容器通过 `onLayout` 记录实际宽度；小于 300 点时节头路径区从“文件名 + 目录同一行”切换为“文件名一行、目录一行”（不改变组头高度约束与折叠按钮行为），目录使用 `ellipsis-middle`，正常宽度保持末尾省略；内容结果容器、组头按钮与命中行均显式 `w-full min-w-0`，窄面板下不横向撑出滚动容器。
- **无障碍**：
  - 组头保留完整路径、命中数与展开状态的无障碍标签（`Collapse/Expand <path>, N matches`）与 `accessibilityState={{ expanded }}`，即使视觉上目录被截断或换行也可读完整路径。
  - 命中行保留 `Open <path>, line <line>` 标签，并新增 `accessibilityDescription` 提供当前命中预览文本（空预览不设置），避免行内路径移除后读屏只听到文件与行号而缺少命中内容。
  - 行号列与命中数徽标使用 `tabular-nums`，右对齐数字不抖动；行号文本仍处于带完整标签的按钮内部，不产生额外独立焦点。
- **保持既有能力**：
  - UTF-16 高亮 `buildSearchPreviewSegments` 与 `files-search-highlight-*` 样式/testID 保持。
  - 100 行可见窗口、`files-search-load-more`、滚动加载、键盘方向键跨组/跨窗口定位、IME 保护、折叠组自动展开与折叠状态重置、`files-search-result-*`、`files-search-group-*`、`files-search-group-count-*` 等 testID 保持。
  - A71 草稿/选区/冲突、引用插入、请求取消与线程/环境隔离逻辑未改。

### 2.3 专属测试

- `src/ui/filesSearch.test.ts`（新增 1 项，合计 13 项）：
  - 覆盖行号列宽常量、空/1–5 位保持 40 点、6 位扩为 46 点、7 位扩为 53 点，以及 NaN/负数/0 行号的防御。
- `src/ui/filesTab.fixture.tsx`：新增内存 `"longlines"` 查询数据集（同一长路径两处命中：行 7 与 123456；根文件 `README.md` 行 42），不连接真实服务或文件系统。
- `src/ui/filesTab.test.tsx`（新增 2 项，合计 24 项）：
  1. `groups` 查询下断言四个命中行号列 `x` 与宽度一致（3 位行号列宽 40）、预览列起点对齐、行号列与预览不重叠；检查命中行完整标签与预览 `description`；切换 `longlines` 后 6 位行号使全部可见组列宽变为 46，跨组行号/预览仍对齐，无障碍描述保留命中预览。
  2. 以 250 点窄宽打开 fixture 并搜索 `longlines`：断言组头、文件名与目录都在滚动容器与组头边界内，目录换到文件名下方，命中行与预览不越出容器，组头/命中行无障碍标签仍包含完整长路径、行号 123456 与命中预览。

## 3. 验证命令与结果

全部在独立工作树执行；未启动/重启线上服务，未访问真实配置或数据库，未运行浏览器 E2E 或全量套件。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/filesSearch.test.ts --offline` | 通过：**13 passed, 0 failed** |
| `nsh test src/ui/filesTab.test.tsx --offline` | 通过：**24 passed, 0 failed**（含既有 UTF-16 高亮、100 行窗口/滚动加载、键盘焦点跨组/跨窗口、折叠与新增长行号列宽/窄屏长路径用例） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

实测口径：行号列宽与对齐使用 `app.layout` 读取真实布局框；窄屏 containment 使用滚动容器、组头、文件名/目录、命中行与预览的布局框比较；无障碍标签/描述与预览高亮使用 `app.accessibility`/`app.spanStyle` 断言，均为无头隔离内存 fixture。

## 4. 未覆盖项与剩余差距

1. **粘性组头与语法 token 彩色未移植**：上游 `ProjectContentSearchDialog.tsx` 的 sticky 组头与 `HighlightedSearchLine.tsx` 的语法高亮 token 仍缺失；本批只补行动态行号列宽、组内对齐与长路径窄屏布局。
2. **契约字段仍为既有本地接口**：`FileSearchMatch` 仍为 `line`/`preview`/`matchRanges`，未改为上游 `lineNumber`/`lineContent`；本批按范围未改共享契约/服务端。
3. **窄屏阈值与 CSS `ch` 换算为本地实现**：NSH 不支持 `ch`/`rem` 长度与 CSS 媒体查询，因此列宽用点数近似上游 `max(2.5rem, Nch)`，组头在内容区宽度小于 300 点时切换为两行；未在真实 Chromium/桌面宿主测量像素级字体宽度、`ellipsis-middle` 截断外观或触屏横向手势。
4. **未做全量/浏览器端到端**：未运行 `nsh test` 全量、Web 打包、隔离 `cgear-server`/Chromium 或 `cargo test`（本批未改 Rust 与共享契约）。共享覆盖表/路线图由协调者统一更新。

## 2026-12-24 主线集成复核

对照同一版本的 `ProjectContentSearchDialog.tsx:129,291–318`。隔离 Chromium 的 `--approval` 新增 `file-search-gutter`。初始窗口 100 条、两个文件共 120 条，最后一条命中在第二个文件的第 100000 行。增量加载后，第 1、61、120 条的行号列均由 40 px 扩为 46 px，三个预览起点均为 x=967 px，行号与预览间距 8 px。原第 101 条命中仍定位到第二个文件第 41 行。测量值来自本次桌面 Web 环境，测试只约束列宽增长、对齐与不重叠。小于 300 点的路径换行仍只做了无头验证。

NSH 类型检查、全量 682 项测试及 Web 打包通过。

使用更新后的 B44 服务端和 A69 Web 包，隔离 Chromium 的 `--approval` 共 152 项通过，包括回收前刷新及行号跨组对齐。
