# A44 线程标题第 1 批：触发、派生、附件回退、手动重命名保护与分叉/排队语义（`cgear-core`）

2026-12-23 主线补验（下文保留独立分支记录）。实测初始 Markdown 标题派生，显式改为 Untitled 后排队不覆盖。主线通过 lib.rs 注册私有模块，跳过已命名线程的历史读取，按需扫描消息并排除分叉复制历史。校验置顶后才写入改名来源，投影层在删除项目和线程时清理来源。新增拒绝与项目删除测试，核心标题单测 5 项、集成 7 项，另通过 A43、A45 和 orchestration_integration 共 21 项。 隔离 Chromium 使用 `node .agents/skills/verify/scripts/drive.mjs --approval`，证据目录 `2026-12-23T13-03-59-213Z-7526f7da-47b1-4d73-b866-0801b66c297b`。

- 日期：2026-12-23
- 基线：`1c0d722`（独立工作树分支 `mmq/73316c36`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · A44 线程标题
- 审计来源：[review-runtime.md](review-runtime.md#L29)（`review-ui.md` 无 A44 独立条目；UI 侧现有重命名入口为 `src/ui/ChatHeader.tsx:680-705` -> `src/runtime/registry.ts:2781`）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/ThreadTitleRegenerationService.ts`（`:1-269`，初始/重新生成流程、过期请求校验、分叉来源回溯、仅附件引导提示剥离）
  - `packages/contracts/src/threadTitle.ts`（`:1-25`，`ThreadTitleRegeneration`、`ThreadTitleRegenerationOutcome`、`LastThreadTitleRegeneration`）
  - `apps/server/src/orchestration-v2/placeholderThreadTitle.ts`（`:1-6`，`placeholderThreadTitle`、`/ thread \d+$/u`）
  - `apps/server/src/orchestration-v2/Orchestrator.ts`（`:886-918` `hasTitleSetBeforeFirstMessage`、`:4100-4156` `retitleVoiceThread`、`:6269` `titleRenamed: true`、`:6647-6668` `thread.title.regeneration.complete`、`:8934-8976` 首条消息触发）
  - `apps/server/src/orchestration-v2/ThreadForkService.ts`（`:128-136`，分叉不继承来源线程的 `titleRenamed`/标题任务）
  - `packages/provider-core/src/server/threadTitleContext.ts`（`:1-133`，`isAutomatedNotice`、排除 `system`/`reasoning`）
  - `packages/shared/src/composerContextReferences.ts`（`:303-325`，`ATTACHMENT_ONLY_BOOTSTRAP_PROMPT`、`isAttachmentOnlyBootstrapPrompt`）
- 本批改动范围（未改共享契约、`schema.sql`、`crates/cgear-core/src/lib.rs`、路线图或 NSH 前端）：
  - `crates/cgear-core/src/thread_title.rs`（新增独立纯逻辑与 `environment_meta` 标题来源持久化模块）
  - `crates/cgear-core/src/orchestrator.rs`（通过 `#[path = "thread_title.rs"] mod thread_title;` 接线；移除旧的内联 `derive_auto_title` / `should_auto_title`）
  - `crates/cgear-core/tests/a44_thread_title_batch1.rs`（新增专属集成测试）
  - `docs/t3/audit/a44-batch1.md`（本记录）

## 根因与本批改动

### 1. 独立标题逻辑（`crates/cgear-core/src/thread_title.rs`）

- **占位标题判定 (`is_placeholder_thread_title`)**：
  - 匹配空串/空白、ASCII 不区分大小写的 `"New thread"` 与 `"Untitled"`，以及对齐上游 `placeholderThreadTitle.ts` 的 `<非空前缀> thread <ASCII数字>`（如 `"Parent thread 1"`；排除 `"thread 1"` 与 `"Parent thread 1 notes"`）。
- **引导提示与前缀处理 (`ATTACHMENT_ONLY_BOOTSTRAP_PROMPT`, `strip_ultrathink_prefix`, `is_attachment_only_bootstrap_prompt`)**：
  - 精确对齐上游 `ATTACHMENT_ONLY_BOOTSTRAP_PROMPT` 文本；ASCII 不区分大小写剥离后接空白的 `Ultrathink:` 前缀（如 `"Ultrathink:\n..."`），不误伤 `"Ultrathink:Explain..."`。
- **实质消息判定 (`is_automated_notice`, `is_substantive_message`, `has_prior_substantive_message`)**：
  - `Actor::Agent && CreationSource::Server` 视为自动通知：既不触发自动标题，也不阻塞后续首条真实用户消息。
  - `SystemNote`、`Reasoning`、`ToolCall`、`Error`、`RuntimeRequest` 不计入已有实质消息，避免 `/goal`（查看/编辑/暂停/恢复/清除）与 `/compact` 产生系统备注后把 `item_count` 推高并阻塞自动标题。
  - 分叉线程（`relationship_to_parent == Some(ThreadRelationship::Fork)`）忽略 `run_id == None` 的复制历史条目，仅统计分叉自身运行产生的消息（与 `fork_turn_item` 将复制条目 `run_id` 清空对齐）。
- **派生规则 (`derive_auto_title`)**：
  - 正文优先：跳过空行与独立代码围栏行（```` ``` ```` / `~~~`），剥离 `/goal` 命令前缀（保留 `/goal-oriented`）与 Markdown 标题井号（`# `–`###### `），去除控制字符并折叠空白。长度上限 60 Unicode 标量值；超出时若后半预算内存在空格则优先按词边界截断，CJK 等无空格长文本按 60 字符安全截断。
  - 附件回退：正文为空、仅空白或仅 `ATTACHMENT_ONLY_BOOTSTRAP_PROMPT` 时，回退至附件名（取 `/` 与 `\` 后 basename、清洗控制字符与空白）；名称为空时按 MIME 回退（`Image`、`Audio`、`Video`、`PDF document`、`Text file`、`Attachment`）。多附件以 `", "` 拼接并在超出 60 字符时追加 `(+N more)`（严格保证总长 `<= 60` 字符）。
- **标题来源持久化 (`TitleOrigin::{Auto, Manual}`)**：
  - 沿用 `crates/cgear-core/src/peer_store.rs` 做法，在 `environment_meta` 以键 `thread_title_origin:<thread_id>` 存储 `"auto"` / `"manual"`，与 `EventSink` 事务原子提交，不改动 `schema.sql`。

### 2. 编排器接线（`crates/cgear-core/src/orchestrator.rs`）

- **`ThreadCreate`**：
  - 当传入非空白 `initial_text`、`auto_title_enabled` 为开、标题是占位标题且非自动通知时，在构造 `ThreadCreated` 事件前派生标题并记录 `TitleOrigin::Auto`。
  - 当显式传入非占位标题（无论是否含 `initial_text`）时，记录 `TitleOrigin::Manual`，保护其不被首条消息覆盖。
  - 当 `auto_title_enabled` 为关且带 `initial_text` 时，保留占位标题；因 `UserMessage` 已落盘，后续重新开启设置后再发消息 #2 也不会抢占标题。
- **`ThreadUpdate`**：
  - 只要 `title.is_some()`，即记录 `TitleOrigin::Manual`（即使显式重命名为 `"New thread"`、`"Untitled"` 或 `"Alpha thread 2"` 也锁定，防止自动标题覆盖；从 `Auto` 升级为 `Manual`）。
  - `title: None`（如仅置顶、切模型或改模式）不修改标题来源。
- **`ThreadFork`**：
  - `title: None` 时保留现有默认格式 `"{source.title} (fork)"`（兼容 `orchestration_integration.rs:1019`），不继承来源线程的 `TitleOrigin::Manual`。
  - 显式传入非占位 `title: Some(...)` 时记录 `TitleOrigin::Manual`；显式传入占位标题时留空，允许分叉自身首条实质消息自动命名。
  - 即使来源线程随后被删除（`parent_thread_id` 变为 `NULL`），`relationship_to_parent` 仍为 `Fork`，分叉自身首条消息仍可忽略复制历史并自动命名。
- **`ThreadDelete`**：
  - 在同一事务内删除 `thread_title_origin:<thread_id>`，避免 `environment_meta` 残留脏键。
- **`RunSendMessage`**：
  - 移除 `thread.item_count == 0` 判断，仅在 `auto_title_enabled` 为开、非自动通知、且（是分叉或为占位标题）时检查 `TitleOrigin` 与 `has_prior_substantive_message`；符合条件且 `derive_auto_title(&text, &attachments)` 返回 `Some` 时更新 `thread.title` 并写入 `TitleOrigin::Auto`（通过既有 `ThreadUpdated` 事件实时发布，包含 `queue_if_running: true` 排队路径）。
  - 不在 `RunEditQueued` 上重算自动标题，避免队列编辑造成标题抖动或覆盖手动重命名。

## 验证命令与结果

全部在隔离内存或临时 SQLite DB 中运行，未接触线上服务/DB、未调用真实 CLI、未重启：

1. `cargo test --offline -p cgear-core --lib thread_title -- --test-threads=1`
   - 结果：**5 passed, 0 failed**，0 warnings。
   - 覆盖：占位标题匹配、引导提示与 `Ultrathink:` 前缀、`/goal`/Heading/代码围栏/Unicode/词边界截断、附件路径清洗/MIME 回退/多附件溢出计数、`has_prior_substantive_message` 过滤系统备注/自动通知/分叉复制项。
2. `cargo test --offline -p cgear-core --test a44_thread_title_batch1 -- --test-threads=1`
   - 结果：**6 passed, 0 failed**，0 warnings。
   - 覆盖：`ThreadCreate` 占位与显式标题、关闭再开启设置、`/goal`（空参数/`edit`/`pause`/`resume`/`clear`）与 `/compact` 不阻塞首条消息、自动通知不触发也不阻塞、仅附件引导提示与 `Ultrathink:`、手动重命名跨重启持久化与删除清理、分叉继承/手动锁定/显式标题/占位标题/源线程删除后自动命名、排队消息（首条已命名后续不覆盖、首条非实质后首条实质排队消息自动命名并推送 `ThreadUpserted`、运行中手动重命名与 `RunEditQueued` 不覆盖）。
   - 过程中发现并校正了测试中对 C-Gear `/goal` 查看语法的假设：C-Gear `parse_goal_command` 使用 `"" | "edit"` 作为查看命令，`/goal show` 会被解析为 `Set("show")`；测试已修正为 `"/goal"` 和 `"/goal edit"` 并补充 `"/compact"`。
3. 回归测试：
   - `cargo test --offline -p cgear-core --test p5_foundation_integration -- --test-threads=1`：**3 passed, 0 failed**
   - `cargo test --offline -p cgear-core --test orchestration_integration -- --test-threads=1`：**4 passed, 0 failed**
   - `cargo test --offline -p cgear-core --test a43_thread_lifecycle -- --test-threads=1`：**11 passed, 0 failed**
   - `cargo test --offline -p cgear-core --test p2b_state_machines -- --test-threads=1`：**5 passed, 0 failed**
   - `cargo test --offline -p cgear-core --test a45_queue_batch1 -- --test-threads=1`：**6 passed, 0 failed**
   - `cargo test --offline -p cgear-core --test orchestration_v2_wave2 -- --test-threads=1`：**6 passed, 0 failed**
4. 结构检查：`node scripts/check-repo.mjs`
   - 结果：**passed (5 structural checks, 0 violations)**。

本批未修改 `src/`，未运行 `nsh check && nsh test` 或端到端浏览器验证。

## 未覆盖项（诚实边界）

- **无模型生成**：本批仅完善启发式派生与生命周期守卫，未伪造模型输出，未接入真实文本生成 CLI 或 provider。
- **无手动“重新生成标题”命令与进行中/失败/完成状态展示**。
- **无并发过期请求拦截（`requestId`）与重试/超时策略**。
- **无语音转写/时长区分**：当前 `ChatAttachment` 无时长字段，无法对齐上游 `voiceMessageDuration` 对语音消息做特殊标注或首轮回复后自动重命名（`retitleVoiceThread`）。
- **无项目级设置继承**：仅读取服务器级 `ServerSettings.auto_title_enabled`，无 `threadTitleInstructions` 或 `textGenerationModelSelection`。
- **无分叉历史文本/项目上下文注入与链接摘要解析**：分叉仅触发标题替换，尚未将继承历史与附件正文喂给模型。
- **标题来源暂存 `environment_meta`**：非 `threads` 表一等字段，前端/RPC 目前不可直接读取 `titleRenamed` / `titleRegeneration` / `lastTitleRegeneration`。
- **`ThreadUpdate` 空/纯空白标题校验**：为避免意外破坏既有调用语义，本批未拒绝空/纯空白标题（UI 层 `ChatHeader.tsx:688` 已拦截）。

## 后续模型生成所需共享接口（供协调者统一规划）

要完整对齐上游 A44（`ThreadTitleRegenerationService.ts` 与 `threadTitle.ts`），建议由协调者在共享层统一新增以下契约与接口：

1. **共享契约 (`crates/cgear-contracts` + `src/contracts.ts`)**
   - 标题任务状态类型：`ThreadTitleRegeneration { requestId: CommandId, startedAt: IsoDateTime }`、`ThreadTitleRegenerationStatus`（`renamed | unchanged | failed`）、`ThreadTitleRegenerationOutcome { status, message? }`、`LastThreadTitleRegeneration`。
   - `ThreadShell` 可选/状态字段：`title_renamed: bool`（替代本批 `environment_meta` 临时键并迁移清理）、`title_regeneration: Option<ThreadTitleRegeneration>`、`last_title_regeneration: Option<LastThreadTitleRegeneration>`。
   - `OrchestrationCommand` 扩展：
     - `ThreadUpdate` 增加 `regenerate_title: Option<bool>`（触发/取消手动重新生成，且手动设置 `title` 时清空 `title_regeneration` 并置 `title_renamed = true`）。
     - 新增内部/系统命令 `ThreadTitleRegenerationComplete { command_id, thread_id, request_id, title: Option<String>, outcome: Option<ThreadTitleRegenerationOutcome> }`（仅当 `thread.title_regeneration.request_id == request_id` 时提交，防止过期结果覆盖新标题或手动重命名）。
   - `OutboxEffect` 扩展：
     - `GenerateThreadTitle { request_id: CommandId, thread_id: ThreadId, kind: Initial { message_id: TurnItemId } | Regenerate }`，由 `EffectWorker` 异步消费。
   - `ServerSettings` 扩展（以及未来的项目级覆盖）：
     - `thread_title_instructions: Option<String>`
     - `text_generation_model_selection: Option<ModelSelection>`
   - `ChatAttachment` 可选字段（若需对齐 `retitleVoiceThread`）：`duration_ms: Option<u64>` 或明确的附件类型标记，用于识别语音消息。

2. **SQLite Schema (`crates/cgear-core/src/persistence/schema.sql` + `projection.rs`)**
   - `threads` 表增加 `title_renamed INTEGER NOT NULL DEFAULT 0`、`title_regeneration_json TEXT`、`last_title_regeneration_json TEXT`。
   - 按 `AGENTS.md` 当前 schema 策略直接修改 `schema.sql`，并同步开发库。

3. **文本生成与执行层 (`cgear-core` / `cgear-server` / `cgear-provider-*`)**
   - 抽象 `ThreadTitleGenerator` trait（或通用 `TextGenerationService`）：输入 `{ cwd, project_title, message, attachments, previous_title?, fork_source?: { title, history }, instructions?, model_selection?, project_id }`，输出 `Result<String, TextGenerationError>`（区分可重试错误与 401/403/quota/usage-limit 等拒绝错误）。
   - `format_thread_title_context`（对齐上游 `threadTitleContext.ts`）：预算裁剪、排除 `system`/`reasoning`/自动通知、保留首条与近期用户消息、附件列表上限与语音占位文案。
   - `EffectWorker` 接入 `OutboxEffect::GenerateThreadTitle`：初始生成 45s 超时与最多 2 次指数退避重试，手动重新生成不自动重试，完成后回写 `ThreadTitleRegenerationComplete`。
   - MCP / RPC / UI 接线：`ThreadHeader` 或线程菜单增加“重新生成标题”触发按钮、生成中 shimmer 与失败提示；同步暴露 `title_regeneration` / `last_title_regeneration` 字段。
