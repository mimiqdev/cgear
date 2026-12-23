# A69 文件内容检索语法着色（语法着色批）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，2026-12-24 核对）
- **本地基线（改动前）**：`281fb410435e91c694bda42553868e7130f239cc`（独立工作树 `mmq/e54c1b24`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesHighlight.ts`（新增独立高亮辅助）
  - `src/ui/filesHighlight.test.ts`（新增纯逻辑测试）
  - `src/ui/filesTab.fixture.tsx`
  - `src/ui/filesTab.test.tsx`
  - `docs/t3/audit/a69-highlight.md`（本记录）
- **未改动范围**：`src/ui/filesSearch.ts` 与 `src/ui/filesSearch.test.ts`（直接复用既有 UTF-16 预览分段与窗口/分组辅助）、`crates/`、共享契约与 `src/contracts.ts`、`src/runtime/`、`schema.sql`、依赖与锁文件、其他 UI 文件、共享路线图/覆盖表/复核文档及其他任务记录。未触碰线上服务、真实配置、数据库或重启服务，未再委派子代理；验证仅在独立工作树、内存 fixture 与无头测试宿主中执行。

## 1. 上游依据与核对结论

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本地对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/search/HighlightedSearchLine.tsx:1-120` | 由路径经 `getFiletypeFromFileName(path)` 推断语言，异步取得高亮器后取该行 `codeToTokens(line, { lang, theme }).tokens[0]`；通过 `splitMatchedLine(line, ranges, tokens)` 在 token 与命中区间边界切分 run；命中片段用 `<mark class="rounded-xs bg-primary/25 text-inherit">` 保留 token 颜色和样式，非命中片段用 `<span style={tokenStyle}>`；高亮失败或无 token 时降级为单段纯文本 token，仍保留命中区间高亮；外层有 `RenderErrorBoundary`/`Suspense` 兜底 | `C/src/ui/filesHighlight.ts` 新增无依赖的逐行轻量词法分析：按路径扩展名/特殊文件名识别语言，产出带 UTF-16 `start`/`end` 与 `kind` 的 token；`buildSearchLineHighlight` 复用 `buildSearchPreviewSegments` 的原有命中分段，再按 token 边界切出 `runs`，不改变原分段索引、文本或 `highlighted` 标记。`C/src/ui/FilesTab.tsx` 的命中片段保留 `files-search-highlight-*` testID 与背景高亮，token 片段在内部叠加语法颜色（`text-* dark:text-*`），未支持语言、超长行、token 过密时直接降级为纯文本且保留命中高亮 |
| `T/apps/web/src/lib/syntaxHighlighting.ts`、`T/apps/web/src/lib/diffRendering.ts` | 高亮器持有 light/dark 两套主题调色板；token 支持 `color`、`fontStyle`（斜体/粗体/下划线） | 本批不引入 `@pierre/diffs`/Shiki 依赖；`C/src/ui/filesHighlight.ts` 用仓库既有 Tailwind 主题类映射 token 类型（关键字紫、字符串绿、注释灰斜体、数字/字面量琥珀、类型/函数/标签天蓝、属性天蓝、普通文本继承原预览样式），并同时提供 `dark:` 变体。颜色为近似的语法调色板，不是上游 `pierre-*`/自定义主题的精确还原 |
| `T/apps/web/src/components/search/HighlightedSearchLine.tsx` 与 `splitMatchedLine` | 命中区间按 JS 字符串 UTF-16 code unit 裁剪/合并；token 边界与命中区间独立正交 | `buildSearchLineHighlight` 以既有 `buildSearchPreviewSegments` 结果作为命中片段基底（保留 UTF-16 代理对保护、非法/重叠/相邻区间合并、`MAX_HIGHLIGHTED_PREVIEW_CHARS=1000` 降级与 `MAX_HIGHLIGHT_RANGES=50`），再在每个命中片段内按 token 交集生成 `runs`；emoji 等 astral 字符在 token 内部保持完整两码元，匹配边界切开 token 时按码元精确切片 |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx:283-318` | 结果行位于分组内，保留行号列、弹性截断预览、选中行样式、折叠窗口与粘性组头 | `C/src/ui/FilesTab.tsx` 仅替换预览列内部渲染：行结构、`files-search-preview-*`、`files-search-highlight-*`、`files-search-line-*`、`files-search-group-*`、`files-search-load-more`、无障碍标签/描述、折叠状态、100 项窗口与粘性组头样式均保持；语法 token 作为嵌套 `Text` 渲染在原有 `truncate` 预览列内部，不新增横向尺寸或布局约束 |

## 2. 本批实质改动

### 2.1 新增 `src/ui/filesHighlight.ts`

- 导出纯逻辑常量：`MAX_SYNTAX_HIGHLIGHT_LINE_CHARS = 500`、`MAX_SYNTAX_TOKEN_COUNT = 200`。
- **语言识别** `searchSyntaxLanguageForPath(path)`：按最后一个路径分隔符后的扩展名大小写不敏感映射到本地语言族，覆盖 `typescript/javascript/rust/json/css/markdown/html/xml/yaml/toml/shell/python/go/c/cpp/java/csharp/kotlin/swift/php/sql`，并识别 `Dockerfile`、`Makefile`、`.bashrc`/`.zshrc`/`.profile` 等特殊文件名；未知扩展名、无扩展名返回 `null`。
- **轻量词法分析** `tokenizeSearchLine(line, path)`：
  - 线性扫描，不回溯、不依赖外部库；token 覆盖整行且 `start`/`end` 使用 JS UTF-16 code unit，保留 emoji/代理对文本。
  - 支持 C 类（行/块注释、字符串/模板/字符、数字、标识符关键字/类型/函数/属性/字面量；rust 单引号不当作字符串）、JSON（双引号字符串/键、数字、字面量，无注释）、CSS（块注释、字符串、颜色/数字/单位、`@规则`、属性/函数）、HTML/XML（注释、标签、属性、字符串、实体）、YAML/TOML（`#` 注释、字符串、简单键属性）、Shell（`#` 注释边界、变量、关键字、字符串）、Python（`#` 注释、三引号、关键字/内建类型/字面量）、SQL（大小写不敏感关键字、`--`/`/* */` 注释、字符串/数字）、Markdown（标题/列表/围栏/行内代码/链接近似）。
  - 超长行（`>500` UTF-16 units）、token 数量超限（`>200`）、未支持语言或 token 拼接无法还原整行时返回 `null`，由调用方降级纯文本。
- **命中叠加** `buildSearchLineHighlight(line, ranges, path)`：返回 `{ line, language, syntaxEnabled, tokens, segments }`；`segments` 与 `buildSearchPreviewSegments` 的 `{ text, start, end, highlighted }` 完全一致，每段附加按 token 交集切分的 `runs`（`text/start/end/kind`）；降级时 `syntaxEnabled=false`、`runs` 为单个 `plain` run。
- **样式映射** `syntaxTokenClass(kind)`：返回既有 Tailwind 颜色类；`plain` 为空串（继承预览行样式）。

### 2.2 `src/ui/FilesTab.tsx`

- 内容结果行改用 `buildSearchLineHighlight(match().preview, match().matchRanges, match().path)` 计算 `highlightLine`。
- 预览列仍由 `files-search-preview-<resultIndex>` 包裹；每个原始命中分段渲染外层 `Text`：
  - 仍只在 `segment.highlighted` 时设置既有 testID `files-search-highlight-<resultIndex>-<partIndex>` 与背景 `bg-primary/20`（去掉外层的 `text-foreground`，让内部 token 颜色可见）。
  - 语法启用时，在分段内渲染带 `files-search-token-<resultIndex>-<runStart>` testID 与 `syntaxTokenClass(run.kind)` 的嵌套 `Text`；语法降级时直接渲染原分段文本，不产生 token 节点。
- 保留所有既有行为与选择器：UTF-16 匹配高亮、命中原文本与无障碍描述、行号动态列宽、100 项窗口/滚动加载/键盘跨窗口、折叠组、组头粘性样式、窄栏长路径换行与焦点联动均未改变。

### 2.3 专属 fixture 与测试

- `src/ui/filesTab.fixture.tsx`：新增内存 `"syntax"` 查询数据集（4 条命中、3 个文件，不连接真实服务或文件系统）：
  - `src/highlight.ts` 第 1 行 `const syntax = "syntax 😀 syntax"; // syntax`，包含字符串/注释 token 与 4 个 UTF-16 命中区间（含 emoji）；
  - `src/highlight.ts` 第 2 行函数/类型/数字 token 与 1 个命中区间；
  - `src/long.ts` 第 1 行 538 字符超长预览与命中区间（验证语法降级但命中高亮保留）；
  - `assets/blob.unknown` 第 1 行不支持扩展名与 2 个命中区间（验证不支持语言降级）。
- `src/ui/filesHighlight.test.ts`（9 项纯逻辑测试）：
  - 全部扩展名/特殊文件名大小写识别与不支持路径返回 `null`；
  - TypeScript/UTF-16（emoji 字符串、注释偏移）、函数/类型/数字/属性/字面量分类、Rust 回归；
  - JSON、HTML、YAML/TOML、Shell、Python、CSS、SQL、Markdown token 与完整拼接校验；
  - token 样式类区分；
  - 超长行、token 过密与不支持语言的降级；
  - 语法 token 与 UTF-16 匹配分段正交切分、文本不丢失、跨 token 匹配拆分、降级后命中高亮仍存在。
- `src/ui/filesTab.test.tsx`（总 28 项；新增 2 项，并在既有窗口/粘性测试中各加 1 条明确语法着色断言）：
  1. `highlights syntax tokens inside UTF-16 match ranges and degrades on long or unsupported lines`：验证关键字/字符串/注释颜色不同、4 个命中分段背景仍在、函数/类型/数字 token 着色、无障碍描述完整、折叠组隐藏行但保留计数/总数、超长行与不支持扩展名无 token 节点但保留命中高亮，展开后颜色恢复。
  2. `keeps syntax-colored search rows contained in narrow panels`：250 点窄宽下验证语法 token 颜色、命中背景、组头背景、组头/行/预览均不越出滚动容器。
  - 既有窗口测试增加 100 项窗口首行数字 token 颜色断言；既有粘性组头测试增加滚动前 token 颜色断言，确认粘性组头与语法着色共存。

## 3. 验证命令与结果

全部在独立工作树执行；未启动/重启线上服务，未访问真实配置或数据库，未运行浏览器 E2E 或全量套件；本批未改 Rust/契约/依赖，未运行 `cargo test`。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/filesHighlight.test.ts src/ui/filesSearch.test.ts src/ui/filesTab.test.tsx --offline` | 通过：**50 passed, 0 failed**（`filesHighlight` 9 + `filesSearch` 13 + `filesTab` 28） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

实测口径：语法颜色以无头 `app.spanStyle` 读取嵌套 token 节点的实际颜色并确认关键字/字符串/注释三色不同；命中高亮以既有 `files-search-highlight-*` 背景样式验证；降级以超长行/不支持路径下不存在 token 节点且命中高亮仍存在验证；折叠、窗口、粘性组头与窄栏以既有布局、无障碍状态、滚动与新增断言共同验证，均为内存 fixture 无头测试。

## 4. 未覆盖项与剩余差距

1. **不是上游 Shiki/Pierre 精确高亮**：本地为无依赖轻量词法分析，不具备上游 `@pierre/diffs` 的完整语言定义、多行状态（跨行块注释/模板字符串/HTML 标签跨行）、嵌入语言（模板内表达式、Vue/Svelte、Markdown 内嵌代码等）、字体样式位（粗体/下划线）或自定义语法主题；颜色是近似主题类，深浅色仅通过既有 `dark:` 类切换，未逐项对照上游 `pierre-light`/`pierre-dark` 色值。
2. **语言覆盖面有限**：已覆盖常见扩展名及特殊文件名，但上游 `getFiletypeFromFileName` 与 `highlighting_extensions` 的完整映射（如 `asm`、`luau`、`xsl`、`svg` 的自定义语言处理、更多少见扩展名）未全部覆盖；未知语言按纯文本降级。
3. **契约仍只提供 `preview`**：本地 `FileSearchMatch` 仍为 `line`/`preview`/`matchRanges`，无上游 `lineNumber`/`lineContent`；语法着色作用于可能含 `…` 省略号、居中被截断的 `preview`，若窗口从 token 中间截断，起始 token 可能按普通文本处理；超长行（>500 UTF-16 units）或过密行（>200 tokens）统一降级纯文本，匹配高亮仍按既有 1000 字符上限工作。
4. **性能与真实宿主未测**：未在真实 Chromium/桌面宿主测量大量可见结果行、嵌套 `Text` token 节点、长行截断、滚动或深色切换的像素/性能表现；仅验证了 100 项窗口、粘性组头、折叠和窄栏的无头布局与颜色读取。
5. **未做全量/共享文档更新**：未运行完整 `nsh test`、Web 打包、隔离服务/Chromium 或 `cargo test`；共享覆盖表、路线图与复核文档由协调者统一更新。

## 2026-12-24 主线 Chromium 复核

在隔离 --approval 中搜索 120 条命中。第一项预览是 `const label = "🔎 WindowHit";`。NSH Web 将嵌套 Text 展开成同级的字形与背景元素，内部 testID 不出现在 DOM 中。验证脚本改为读取实际绘制元素的样式和边界。file-search-syntax 实测三种文字颜色且命中背景左右边界与 WindowHit 相差不到 1 像素。跨组滚动和打开第 101 项也已通过。未复核全部语言、原生宿主或自定义主题。
