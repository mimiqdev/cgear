# B01 服务端全文检索第 1 批：命中排序、较老记录、Unicode 摘要定位、归档筛选与预算（`cgear-core`）

2026-12-23 主线集成补记。主线改由 lib.rs 声明检索模块。SQL 预筛最多使用前六个词，Rust 仍校验全部查询词。按词缓存十六进制判定，新增十万重复字符用例。隔离 Chromium 对照服务端命中 ID 验证命令面板精确短语跳转。下文保留独立工作树原始记录。

- 日期：2026-12-23
- 基线：`adaa0d3`（独立工作树分支 `mmq/9282b24d`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · B01 服务端全文检索
- 审计来源：[review-ui.md](review-ui.md#L59)（静态基线 C `6282427`，本批仅处理服务端核心检索层，不改 UI / HTTP / schema / 共享契约）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/ThreadSearch.ts`
    - `:134-144`：`SNIPPET_LENGTH`、`MESSAGE_HIT_LIMIT`（2000）、`MESSAGE_SCAN_LIMIT`（20000）
    - `:147-203`：SQLite `lower()` 仅折叠 ASCII、重音/非拉丁大小写回退
    - `:263-277, 353-403`：`SNIPPET_LEAD = 24`、`buildSearchSnippet` 词边界前移与 grapheme/代理对/ZWJ/国旗保护
    - `:426`：排除已删除项目（对应本仓 `projects.archived_at IS NULL`）
    - `:530-532`：无 FTS 索引时的有界消息扫描
    - `:988-1003`：同线程按质量、来源与时间去重并统计同质量命中数
    - `:1043-1054, 1180-1207`：标题与消息匹配分层排序
  - `packages/shared/src/paletteSearch.ts`
    - `:151-159, 192-211`：CJK/Kana 字边界、camelCase 与数字边界
    - `:1570-1586`：`HEX_ID` 忽略提交 SHA/十六进制串内部误命中
    - `:1652-1726`：`messageMatcher` 质量分级（整词 / 前缀 / 词中 / 短语奖励 / 近邻奖励）与 `shortestSpan` 摘要锚点
    - `:2640-2694`：`rankMessageMatches`（`matchTier`、`quality`、`messageMatchWeight(hits)`、`USER_MESSAGE_SOURCE_BOOST = 1.35`）
- 本批改动范围（未改 `schema.sql`、`cgear-contracts`、`crates/cgear-core/src/lib.rs`、`cgear-server`、NSH 前端或路线图）：
  - `crates/cgear-core/src/thread_search.rs`（新增独立检索模块）
  - `crates/cgear-core/src/projection.rs`（通过 `#[path = "thread_search.rs"] mod thread_search;` 委派 `ProjectionStore::search_threads`，移除已废弃的 `collapse_whitespace` 与 `extract_match_snippet` 及未用导入 `ThreadSearchHit`）
  - `crates/cgear-core/tests/b01_thread_search_batch1.rs`（新增真实 SQLite 回归测试）
  - `docs/t3/audit/b01-batch1.md`（本记录）

## 本批改动

### 1. 归档筛选与安全 SQL 提取
- **补齐归档项目过滤**：消息扫描与标题扫描同时 `INNER JOIN projects p ON p.id = t.project_id` 并要求 `t.archived_at IS NULL AND p.archived_at IS NULL`，修复未归档线程挂在已归档项目下仍会泄漏进检索结果的问题。
- **损坏 JSON 安全**：消息正文、作者和来源字段在 SQL 中通过 `json_valid(ti.payload_json) AND json_type(...) = 'text'` 保护，避免单条脏数据中断整次搜索。
- **参数化预筛选**：所有过滤条件（`project_id`、ASCII 预筛选子串、Han 预筛选字符、`LIMIT`）均通过绑定参数传递，`%` / `_` / `*` / `?` / `[` / `]` / `\` / `'` 保持字面语义。

### 2. 预算与较老记录可达性
- 显式预算常量（`SearchBudget::DEFAULT`）：
  - 返回条数：`limit == 0` 默认 `30`，上限 `100`（保留原协议；保留原未裁剪 `query` 字段）。
  - 消息扫描行上限：`MAX_MESSAGE_SCAN_ROWS = 20_000`；匹配候选上限：`MAX_MESSAGE_MATCH_CANDIDATES = 2_000`。
  - 标题扫描行上限：`MAX_TITLE_SCAN_ROWS = 5_000`（独立预算，高频正文命中不会挤掉较老的精确标题命中）。
  - 摘要正文上限：`SNIPPET_MAX_CHARS = 140`（加首尾可选 `…` 总长不超过 `142`，兼容既有 `phase3_search.rs` 断言）。
- **流式游标替代全量 `Vec` 收集**：移除原先将全部 `msg_rows` 和 `title_rows` `.collect()` 进内存的做法，改为 SQLite `stmt.query(...)` 逐行流式读取并在达到扫描/候选预算时立即停止。
- **无损 SQLite 预筛选 + `ti.created_at DESC, ti.rowid DESC` 排序**：
  - 将原 `ORDER BY t.updated_at DESC, ti.ordinal DESC` 改为按消息时间跨线程排序，避免单个活跃大线程耗尽全部扫描预算而饿死较老线程。
  - 纯 ASCII/重音可折叠拉丁词在 SQLite 侧对纯 ASCII 行（`length(col) = length(CAST(col AS BLOB))`）先执行 `instr(lower(col), ?)`，含非 ASCII 字节的行交给 Rust Unicode 匹配器处理；含非拉丁字符的查询直接跳过纯 ASCII 行，并对安全汉字范围（`U+3400..=U+4DBF`、`U+4E00..=U+9FFF`）附加 `instr(col, ?)` 过滤。
  - 因此 22,000 条较新的无关噪声记录不会遮蔽较老的 ASCII 或中文匹配记录。

### 3. 命中质量与排序（`crates/cgear-core/src/thread_search.rs`）
- 保持既有 `ThreadSearchResult` / `ThreadSearchHit` 线协议不变：
  - 支持多词查询、双引号精确短语查询（`"alpha beta"` 允许同段换行+缩进、拒绝空行跨段；双引号单词 `"auth"` 仅匹配整词）。
  - 质量分级：整词（`1000`）> 词首前缀（`700`）> 词中（`400`）；多词连续短语（`+250`，`tier = 2`）、60 字符内近邻（`+100`）；精确规范化标题匹配（`tier = 2` 且至少 `1250`）。
  - 跳过 7 位及以上含数字十六进制串（如 commit SHA）内部误命中（如 `"cafe"` 命中 `"7cafe52bb8"`），保留前缀命中（`"7cafe"`）。
  - 线程内去重：更高质量的较老消息取代较弱的较新消息；同质量下累加 `hit_count`、记录 `has_user_hit`（仅真实人类 `user_message`，排除 `createdBy = agent/system` 或 `creationSource = server/provider` 的自动通知），并保留最新的同质量消息 `item_id` 与摘要（兼容既有 `phase3_search.rs` 行为）。
  - 线程同时命中标题与消息时保留消息 `item_id` 以维持跳转定位，同时允许更强的标题匹配提升该线程的跨线程排序等级。
  - 跨线程排序：`rank_tier DESC` → `rank_quality DESC` → `relevance_score_milli DESC`（`(1 + log2(1 + hit_count)) * source_boost`，人类用户消息命中 `source_boost = 1.35`）→ `updated_at DESC` → `thread_id ASC`。

### 4. Unicode 匹配与摘要定位
- Unicode 折叠支持：拉丁重音预组合/分解形式（`Café` / `cafe\u{0301}` / `cafe` / `CAFÉ`）、希腊语词尾 `ς`/`σ` 及单调音调元音（`άέήίόύώ` 等）、西里尔字母大小写（`ОШИБКА` / `ошибка`）、土耳其语 `İ`（1→2 标量小写展开不漂移偏移）、CJK/Kana 字符边界。
- 摘要窗口优化：按匹配字节范围截取有界窗口（`SNIPPET_WINDOW_MAX_BYTES = 4096`），避免对超长消息做全量空白折叠与字符数组分配。
- 摘要锚定：`SNIPPET_LEAD_CHARS = 24` 并尽量前移到空白词边界；多词非短语命中锚定在最短跨度（`shortest_span_bytes`）；接近消息末尾且仍有预算时回拉起始位置充分利用上下文；短文本且无外部截断时不加 `…`。
- grapheme 簇边界保护：在窗口裁剪与折叠切片两端维护组合音标、日文浊音符号、变体选择符、肤色修饰符、ZWJ 序列及区域指示符国旗对（偶数配对）完整性，避免半面国旗或悬空组合标记。

## 验证命令与结果

- `cargo test --offline -p cgear-core --lib thread_search -- --test-threads=1`
  - 结果：**通过**（2 passed, 0 failed, 0 warnings），验证 `SearchBudget` 的消息扫描上限、候选上限、标题扫描上限及 `grapheme_cluster_ranges` 对组合音标/ZWJ/国旗/变体选择符的完整性。
- `cargo test --offline -p cgear-core --test phase3_search -- --test-threads=1`
  - 结果：**通过**（1 passed, 0 failed, 0 warnings），现有大小写无关搜索、同线程最新消息去重、标题回退、项目筛选、条数上限、空查询回归保持通过。
- `cargo test --offline -p cgear-core --test b01_thread_search_batch1 -- --test-threads=1`
  - 结果：**通过**（6 passed, 0 failed, 0 warnings；0.83s），覆盖：
    - `ranking_orders_exact_title_phrase_near_whole_prefix_and_midword`
    - `ranking_boosts_frequency_and_human_user_messages_and_upgrades_per_thread_quality`
    - `archived_projects_and_threads_are_excluded_for_both_messages_and_titles`
    - `unicode_folding_exact_quotes_hex_filter_and_grapheme_safe_snippets`（含预组合/分解重音、土耳其语 `İ`、希腊语 `ς`+音调、西里尔大小写、emoji ZWJ/国旗对、中英混合、双引号跨段边界、十六进制 SHA 内部过滤、短文本去省略号）
    - `older_records_survive_large_noise_history_and_malformed_json_on_disk_sqlite`（落盘临时 SQLite、22,000 条噪声含 550 条中文噪声、坏 JSON 与非字符串 `text`、`limit = 0` 默认 30 与 `limit = 500` 上限 100、特殊字符字面量、空/纯引号查询）
    - `very_long_message_and_end_anchor_and_shortest_span_snippets`（约 100 KB 超长消息末尾锚点与最短跨度摘要）
- `node scripts/check-repo.mjs`
  - 结果：**通过**（`5 structural checks, 0 violations`）。
- 未运行：NSH `nsh check && nsh test`、服务端 HTTP 测试、浏览器端验证（本批未修改前端、HTTP 或共享契约）。

## 未覆盖项与剩余依赖

1. **共享契约与接口扩展（需协调者统一处理）**：现有 `ThreadSearchHit` 不包含 `source`（`user`/`assistant`）、`messageCreatedAt`、匹配质量/高亮区间或分页游标，无法在 UI 行中展示来源标签与片段高亮，也无法支持客户端请求的 `includeArchived` 或更早历史游标续页。
2. **schema / 全文索引（需协调者决策）**：未改动 `schema.sql`，因此未建 FTS5 trigram / CJK pair 索引；极大规模纯中文或非拉丁库在无 `Han` 字符的查询（如超 20,000 条噪声后的俄语旧消息）仍受 `MAX_MESSAGE_SCAN_ROWS` 预算限制。
3. **取消前未启动的排队消息可见性**：`cgear-core` 的 `list_turn_items` 目前仍保留已取消但未启动的排队 `user_message`，本批未在检索中单独隐藏，以保持检索命中与时间线可见条目一致。
4. **特定拉丁扩展字符展开**：未将 `ß`/`æ`/`œ` 展开为双字母（`ss`/`ae`/`oe`），也未实现平假名/片假名浊音分解匹配及 Markdown 行内标记（`` ` `` / `**`）剥离。
5. **前端与跨环境能力**：多环境正文搜索、命令面板高亮与来源展示、单线程服务端渐进 `ThreadFind` / `FindBar`、搜索历史存储及 `A07` 选中滚动/焦点问题均不在本批范围，需后续独立批次处理。
