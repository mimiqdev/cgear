# A69 文件检索与忽略规则（批次 1）：统一忽略、UTF-16 匹配区间与截断

2026-12-23 主线集成。主线限制匹配区间收集数量、忽略文件大小与 gitdir 规则来源，工作区外的排除规则不参与检索。新增第 4 项工作区边界测试。隔离 HTTP 验证嵌套忽略与否定、大小写、整词、中文和 emoji 后的 UTF-16 高亮区间。 `cargo test --offline -p cgear-workspace -- --test-threads=1` 54 项、隔离 `drive.mjs --approval` 68 项通过。证据目录 `2026-12-23T15-38-44-180Z-1c5059a3-9e8a-4bfc-a631-ced007c62ae4`。下文保留分支记录。

- **日期**：2026-12-23
- **本地基线**：`434e10856334c2f1f8ee81c4916cfecc211d01de`（`docs/t3/audit/review-workspace.md#L23` A69）
- **工作分支**：`mmq/809bd558`（独立工作树）
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`）
- **改动范围**：
  - `crates/cgear-workspace/src/filesystem.rs`：仅文件检索相关部分（常量、`search_files_content`、`build_match_centered_preview`、`walk_search`、`search_file_entries`、`walk_entries`，以及新增的忽略规则/截断辅助实现）
  - `crates/cgear-workspace/tests/a69_search.rs`（新增，3 项隔离集成测试）
  - `docs/t3/audit/a69-batch1.md`（本记录）
- **未改动范围**：`crates/cgear-contracts`、`src/contracts.ts`、`schema.sql`、`crates/cgear-server`、`src/`、依赖清单、路线图、共享文档及其他任务文件。未接触线上服务、真实配置或数据库，未重启，未委派子代理，未使用网络；测试只使用临时目录和合成文件。

## 1. 上游与本地依据

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本批对齐 |
| --- | --- | --- |
| `T/apps/server/src/workspace/IgnorePatterns.ts` 及 `IgnorePatterns.test.ts` | Gitignore 语法：`#` 注释、尾随空格裁剪（转义保留）、`!` 取反、`\#`/`\!` 字面量、`/` 锚定、无斜杠按 basename、目录专用尾 `/`、`*`/`?` 按 UTF-8 字节且不跨 `/`、`**/` 折叠目录、字符类及 Git ASCII 命名类；同文件最后匹配决定、支持否定；NFA 线性匹配避免回溯卡死 | 在 `filesystem.rs` 新增本地忽略规则解析/匹配器，按字节 NFA 对齐上述语法；不修改依赖 |
| `T/apps/server/src/workspace/WorkspaceSearchIndex.ts:makeIgnoreFileDecider`、`makeIgnoreFileFilter`、`loadIgnoredPaths`、`planGitGrepPasses` | `.ignore` 文件按“最近且匹配者优先”，且 `.ignore` 的包含/排除可覆盖 Git 忽略规则；`.gitignore`、`.git/info/exclude`、全局 excludes 与 tracked 状态由 Git 规则决定；`.git` 目录/文件不索引，但 `.gitignore`/`.github` 可搜索 | 文件与内容检索共用忽略判定：逐目录加载 `.ignore`、`.gitignore` 与 `.git/info/exclude`（支持 `.git` 文件的 `gitdir:` 指针）；`.ignore` 最近匹配优先于 `.gitignore`；嵌套 `.gitignore` 优先于浅层；无条件跳过 `.git` 段；保留 `.gitignore`/`.github` 可搜索 |
| `T/apps/server/src/workspace/WorkspaceSearchIndex.ts:searchContents`、`searchContentsWithGit` | 内容检索遵守忽略规则；单文件最多 100 条匹配（`CONTENT_SEARCH_MAX_MATCHES_PER_FILE`）；结果超过 limit 或文件达到上限时 `truncated=true`；文件上限与 `GIT_GREP_MAX_FILE_BYTES=10MiB` 对齐；长行/无范围命中仍可能报告截断 | 内容检索按每文件 100 条上限截断并置 `truncated`；总结果数 > limit 也置 `truncated`；`MAX_SEARCH_FILE_BYTES` 从 2MiB 调为 10MiB；保留既有预览窗口与接口 |
| `T/apps/server/src/workspace/WorkspaceEntries.ts:search`、`listIgnoredFiles` | 文件名检索同样排除忽略路径；`listIgnoredFiles` 使用 `git ls-files --others --ignored --exclude-standard --directory --no-empty-directory -z`，跳过整体忽略目录、按查询过滤、返回 `truncated` | 文件名/目录名检索复用同一忽略判定；`list_ignored_files` 既有实现保持 |
| `T/packages/contracts/src/project.ts:ProjectContentMatch`、`ProjectSearchContentsResult`；`T/packages/client-runtime/src/projectContentSearch.ts:splitMatchedLine`；`T/apps/web/src/components/search/HighlightedSearchLine.tsx` | `matchRanges` 是 JS 字符串 UTF-16 code unit 偏移，前端用 `line.slice(start, end)` 和 `line.length`；本批不扩展共享契约字段 | 后端 `matchRanges` 改为相对 `preview` 的 **UTF-16 code unit** 偏移（含前后省略号占 1 个 UTF-16 unit，emoji/代理对按 2 个计），保留现有 `line`/`preview` 字段与函数签名 |
| 本地基线 `C/crates/cgear-workspace/src/filesystem.rs` | 原先仅按硬编码目录名跳过，不读取 `.gitignore`/`.ignore`；匹配区间按 Unicode scalar（`char`）计数；内容检索无单文件上限；文件大小上限 2MiB | 本批修正以上检索语义，接口不变 |

## 2. 本批实质改动

### 2.1 统一忽略规则（文件名与内容检索）

- 新增忽略规则引擎（位于 `filesystem.rs` 检索部分）：
  - 支持 `.gitignore`/`.ignore`/`.git/info/exclude` 常见语法：注释、空行、尾随空格与转义、`!` 否定、`/` 锚定、basename 规则、目录专用规则、`*`/`?`/`**`/字符类/`[[:digit:]]` 等 ASCII 命名类，按 UTF-8 字节匹配并采用线性 NFA。
  - 递归遍历时逐目录加载 `.ignore` 与 `.gitignore`，根仓库/嵌套仓库读取 `.git/info/exclude`（支持 `.git` 文件中的 `gitdir:`）；退出目录时弹出层。
  - 判定顺序：任意祖先 `.ignore` 的最近匹配（深到浅）→ `.gitignore`/`.git/info/exclude`（深目录优先，目录内 `.gitignore` 优先于 info/exclude）→ 兼容保留的默认跳过名（`.git`、`node_modules`、`target`、`.nsh`，可被显式 `!`/包含规则覆盖）。`.git` 始终跳过，不进入遍历。
- `search_file_entries`/`walk_entries` 与 `search_files_content`/`walk_search` 共用同一套 `IgnoreLayer`/`decide_ignored` 判定，避免两套检索出现过滤差异。
- 保留既有硬编码默认跳过名以兼容现有测试与行为；显式 `.ignore` 包含（如 `!target/`）可覆盖默认跳过目录。

### 2.2 匹配区间单位与预览

- `FileSearchMatchRange` 仍相对 `preview`，但 `start`/`end` 现在按 `preview.encode_utf16()` 偏移计算；`build_match_centered_preview` 在裁剪首尾空白、截取 240 字符居中窗口、添加前后 `…` 后，按 UTF-16 前缀和转换每个匹配区间。
- 代理对（如 emoji）按 2 个 UTF-16 unit 计入；区间始终落在字符边界，不会切开代理对。
- 已在代码注释中记录单位，并与前端 `String.prototype.slice`/`splitMatchedLine` 的 JS UTF-16 语义核对一致；本批未修改 UI 高亮。

### 2.3 截断语义

- 内容检索新增 `CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100`：单文件匹配行超过 100 时只保留前 100 条，`file_capped=true`；即使总匹配数未超过 `max_results`，`truncated` 仍为 `true`；恰好 100 条不算截断。
- 总结果 `> max_results` 仍置 `truncated=true` 并截断到 `max_results`；恰好等于 `max_results` 且无单文件上限触发时 `truncated=false`。
- 文件读取大小上限对齐 10MiB（`MAX_SEARCH_FILE_BYTES`），二进制探测与 UTF-8 校验保持原逻辑；预览仍为 240 字符窗口以兼容现有 `preview` 契约。

## 3. 专属测试（`crates/cgear-workspace/tests/a69_search.rs`，3 项）

1. `filename_and_content_search_apply_gitignore_dotignore_and_info_exclude`：
   - 在隔离临时目录构造 `.gitignore`（`*.log`/`!keep.log`/`*.gen`/`!important.gen`/`build/`/根锚定/`nested/*.tmp`/`**/deep-ignored/`/字符类 `[ab]-class.txt`/`**/ancestor-anchored.txt`/`data/`/`gitignored-but-ignored.txt`）、根 `.ignore`（普通排除、`!data/`、`!gitignored-but-ignored.txt`、`custom/`、`!target/`）、嵌套 `.gitignore`/`.ignore` 与 `.git/info/exclude`、`.git/HEAD`、默认跳过目录及各类文件。
   - 验证文件名空查询检索与正文 `NEEDLE` 内容检索使用同一规则：忽略文件/目录不出现，嵌套规则、否定/包含、`.gitignore`/`.github` 可搜索、`.git` 段不出现、默认目录可被显式包含覆盖。
2. `match_ranges_use_utf16_code_units_into_preview`：
   - 用含 emoji（代理对）与重音字符的行验证字面量及正则 `matchRanges` 按 UTF-16 code unit 偏移切片 `preview` 得到精确命中文本，并断言其不同于按 `char` 计数的偏移；长行居中预览带 `…` 前缀时同样按 UTF-16 对齐。
3. `content_search_enforces_per_file_cap_and_truncation_semantics`：
   - 构造单文件 150 行命中、恰好 100 行命中、跨文件命中场景；验证单文件上限 100、总结果超过 limit、恰好等于 limit/上限时不误报截断，以及文件上限导致 `truncated=true` 的边界语义。

## 4. 验证命令与结果

全部在独立工作树与隔离临时目录执行；未连接线上服务、未操作真实配置/数据库、未重启。

| 命令 | 结果 |
| --- | --- |
| `cargo test --offline -p cgear-workspace --test a69_search -- --test-threads=1` | 通过：**3 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-workspace --test workspace_integration -- --test-threads=1` | 通过：**19 passed, 0 failed, 0 ignored**（既有检索/工作区回归） |
| `cargo test --offline -p cgear-workspace --lib -- --test-threads=1` | 通过：**3 passed, 0 failed, 0 ignored** |
| `cargo test --offline -p cgear-server --test phase3_ergonomics_integration -- --test-threads=1` | 通过：**1 passed, 0 failed, 0 ignored**（HTTP 文件检索路由回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `nsh check` / 定向 `nsh test` | 未运行：本批未改 NSH/TypeScript/UI/契约文件 |

## 5. 未覆盖项与剩余依赖

1. **共享契约与现有接口限制**：`FileContentSearchResult` 仍返回 `line`/`preview`，缺上游 `lineNumber`/`lineContent` 结构化匹配和 `regexFallbackError` 字段；本批按“保留现有接口”未改 `cgear-contracts`，因此无法返回正则降级错误，非法/不支持的正则仍按原接口报错。扩展字段需协调者统一修改契约、`src/contracts.ts`、服务端与 UI。
2. **前端高亮与跳行**：`src/ui/FilesTab.tsx` 仍未使用 `matchRanges` 高亮、点击结果仍只 `openFile(path)` 不滚动到 `line`；`listIgnoredFiles` 仍无 UI 入口；条目检索的 `kind`/`imageOnly` 过滤与分页也未在现有 Rust 接口和共享契约中实现。以上由协调者后续 UI/契约批次处理。
3. **忽略规则边界**：本批本地解析器覆盖 `.gitignore`、`.ignore`、`.git/info/exclude` 及嵌套/否定规则，但未调用 Git 读取 `core.excludesFile`/全局 excludes 或 Git 索引 tracked 状态（tracked-but-ignored 文件在 git grep 后端可能仍有差异）；也未实现上游忽略文件/索引缓存、watcher 增量刷新与扫描超时/时间预算。
4. **遍历边界**：文件/目录检索仍跳过符号链接（不跟随、不索引工作区内符号链接目标），且保留 `.git`/`node_modules`/`target`/`.nsh` 默认跳过名以兼容现有行为；上游 fff 支持工作区内符号链接索引与基于索引的 kind/imageOnly 过滤，需后续批次评估。
5. **`list_ignored_files`**：既有 Git 列表实现未改动；其 UI 入口、分页/流式交互及与统一忽略引擎的共享测试留待后续。

## 2026-12-24 正则编译失败后的搜索

对照 T3 Code `739704f1` 的 `apps/server/src/workspace/WorkspaceSearchIndex.ts`、`apps/web/src/state/queries.ts` 和 `apps/web/src/components/search/ProjectContentSearchDialog.tsx`。本批更新首批记录中关于非法正则的结论。

- 编译失败时复用原查询及大小写、整词和忽略规则执行一次字面量扫描，HTTP 成功响应携带 `regexFallbackError`。解析器返回位置和原因，避免在诊断中重复原始查询。有效模式与普通搜索省略该字段。
- Files 保持查询和正则开关，显示降级提示，命中行可继续打开。查询切换或关闭正则后旧提示消失。文件系统错误保留独立重试流程。
- 离线串行测试 workspace_integration 20 项与 phase3_ergonomics_integration 1 项通过，含 9 个无效模式与普通字面量搜索的结果对比。NSH filesTab.test.tsx 13 项通过。打包 Web 后用隔离服务和 Chromium 查找 `(unclosed`，确认提示、字面量结果与关闭正则后的恢复。
- 当前正则引擎仍为子集，只处理编译器明确报错的模式。未统一完整行字段或实现增量窗口。
- 集成复核通过，nsh check、nsh test 全套 505 项、Web 打包、隔离 Chromium --approval 94 项、仓库结构和审计索引检查。
