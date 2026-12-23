# B36 Claude 驱动与原生 CLI stream-json 边界 · 2026-12-23

## 2026-12-24 A56 混合附件

对照 T3 `739704f1` 的 `ClaudeAdapter.ts` 中 estimateClaudePdfPages 与 makeClaudeUserMessageWithAttachments。修复核心将已上传文档解析为路径、驱动只接收内联字节导致发送失败的问题。驱动检查核心交付的绝对路径是否仍对应普通文件。路径和名称按 JSON 字符串转义。图片按文件签名确认 MIME，先为图片留出预算，最后按原顺序排列媒体块。单轮按 28 MiB 估算正文和媒体，单 PDF 最大 20 MiB，合计最多 100 页。页数不确定、超限及其他类型文档只传已验证路径。没有可用数据或路径时报错。

- 驱动 12 项测试通过，覆盖 PDF 注释、字符串与流、间接页数、页数合计超限、误标图片、文件消失及真实 CLI 续接。严格 Clippy 通过。
- 隔离 Web `drive.mjs --claude` 12 项通过，证据目录 `2026-12-23T20-49-36-492Z-278cbaa7-f299-4a9c-a541-a71b52ff93e1`。真实 HTTP 上传、派发，经 CLI 转发到回环模型。检查请求含 PDF 和 PNG 数据块及可读文本路径，浏览器显示预期回复。初测仅检查最后一条消息漏掉附件，已改查完整请求。
- 该测试使用合成 PDF 结构，未验证云端 PDF 解析。未实现跨续接轮次的累计预算、通用文档正文提取或版本化缓存。路径交付后仍须宿主允许读取。

## 2026-12-24 动态模型目录与状态

对照上游 `739704f1` 的 `apps/server/src/provider/ClaudeProvider.ts`（claudeAuthStatus、checkClaudeProviderStatus）与 `Drivers/ClaudeDriver.ts`。本批取代下文首批的固定四个别名。探测以独立 CLI 进程发送 initialize，限时 25 秒，禁用会话持久化，不发送用户提示词。模型按 CLI 返回顺序去重，effort 取声明与启动参数支持值的交集。空目录和协议失败返回错误。第一方明确无登录信息时提示主机登录。API key、订阅信息和其他云后端不会仅因 tokenSource 为 none 被误判。本地只从服务进程环境识别 ANTHROPIC_BASE_URL 覆盖，未解析用户设置中的自定义地址。

- Claude 驱动 9 项通过（含真实 CLI 2.1.353 隔离探针），Clippy 严格检查通过。
- `drive.mjs --claude` 11 项通过，证据 `2026-12-23T20-46-09-069Z-8dcc8c81-b6e2-4e3b-9a6f-ce5c2b9bfc65`。临时服务的 `/api/providers` 返回 5 个选项，Sonnet 提供 low、medium、high、xhigh、max，未出现原始账号字段。审批和跨驱动回投回归通过。测试服务使用本地合成模型，目录存在不证明实际账号额度或模型授权。

## 2026-12-24 跨驱动投递验收

在隔离服务上运行 `drive.mjs --claude`，真实 Claude Code 通过本地 SSE 依次请求目录和派发工具，两次由 Chromium 人工审批路径确认。模拟 Pi 在独立子线程返回固定内容，驱动使用相同原生会话继续。回环模型仅在上一轮回答存在并收到子任务结果时返回 `Received!`。验证父线程共两轮、一个已完成子任务、一条带子线程来源的结构化通知、对应的 delivered 运行 ID 和两条助手回复。浏览器只显示原始提问一个用户气泡。

连续两次通过，合入 A22 后重新打包复验 10 项通过，证据目录 `2026-12-23T20-42-44-473Z-57c8fde8-b763-4127-8538-0055d0721282`。未调用真实云端模型，未验证物理双机或真实 Pi 账号。

## 2026-12-24 MCP 控制通道

对照同一上游基线的 `ClaudeAdapter.test.ts` 第 1436 行及 `ClaudeAdapter.ts` 第 2079 行。每轮使用当前运行的内置 HTTP 配置及打开会话时的启用清单。CLI 先接收 `initialize`，再通过 `mcp_set_servers` 统一注册服务。与上游分别处理后台服务的做法存在差异。未把配置放入命令参数、临时文件或子进程环境变量。保留内置名，拒绝规范化后的名称冲突。

实测 CLI 2.1.353 对不可达服务会返回外层 success 和内层 errors。配置阶段限时 30 秒，核对响应 ID、added 集合和 errors，失败时不投递用户正文，不回显含敏感值的错误原文。自定义服务故障也会阻断本轮，可禁用故障配置后重新打开会话。

- Claude crate 含真实探针共 6 项通过，服务端 MCP 单测 3 项通过，驱动 Clippy 严格检查通过。自定义 stdio 与 HTTP 只验证配置构造、禁用与冲突处理。
- Chromium `drive.mjs --claude` 共 8 项通过。使用本地 SSE 生成工具请求，真实 Claude CLI 在浏览器批准后调用临时服务，时间线仅一个已完成的 `mcp__cgear__orchestrator_capabilities` 且输出包含 `claudeAgent`。证据目录 `2026-12-23T20-40-40-696Z-60392000-511b-4f82-9b38-22f0ba6f7573`。尚未验证真实账号或跨服务商派发。

## 2026-12-24 首批实现与隔离验收

沿用下文 T3 基线。通过 `serve --claude-bin /absolute/path/to/claude` 注册可选实例。版本探测后列出四个 CLI 别名。原生会话使用首轮 `--session-id` 和后续 `--resume`。每轮独立进程组，支持中断。按内容块合并流式与完整消息。审批使用 stdio，计划模式优先，运行时按权限上限收窄。附件支持内联 PNG、JPEG、WebP、GIF 和 PDF，其他格式拒绝。

- Rust 工作区隔离测试 414 通过，2 个 CLI 探针默认跳过。单独执行 `cargo test --offline -p cgear-provider-claude --test adapter -- --include-ignored --test-threads=1`，覆盖模拟协议与真实 CLI 原生续接。
- Chromium 使用 `drive.mjs --claude`。首次复跑曾在流式输出出现后立即检查最终状态时失败。改为等待唯一运行完成后核对，连续三轮各 6 项通过。批准前文件不存在，拒绝后仍不存在，批准后内容符合预期。每线程只有一条助手回复，待答请求归零。末轮证据目录 `2026-12-23T20-38-06-627Z-efc91180-cc0e-45a2-90b0-c18966d8d6c3`。
- 真实 CLI 2.1.353 只连接本地合成 SSE。未验证真实账号、模型额度或 Windows。当前批准只对单次请求生效，运行中追加走排队，MCP 工具注入未开放。

## 2026-12-23 初始对照

对照上游 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，`/tmp/t3code`）与当前 C-Gear `6de5287`（`C/`）。范围按 [ROADMAP](ROADMAP.md) 的 B36 Claude P1：接入 Claude 模型、会话、审批、状态与验收；Cursor、Fx、OpenCode、Kiro、Muse 继续暂缓。保留 Direct-IP 配对及现有 Pi、Codex、Antigravity 行为。

本批只读源码。另在隔离临时 `HOME`/`CLAUDE_CONFIG_DIR` 下只执行 `claude --version` 与 `claude --help`，观测版本为 `2.1.353 (Claude Code)`。未发送 prompt、未运行真实模型、未联网、未读取真实配置或凭证、未接触线上服务与数据库。下文是后续实现的边界和待执行验收用例，不是已通过结论；本批除本文档外不改共享契约、schema、运行时、共享文档、依赖或测试。

## 一、上游对照（T3 Code 739704f1）

### 驱动、模型探测与管理面

| 上游位置 | 关键行为 | 对本地实现的含义 |
| --- | --- | --- |
| `T/apps/server/src/provider/Drivers/ClaudeDriver.ts:78,101,200` | `driverKind = "claudeAgent"`；`ClaudeDriver.create` 构造 `ProviderInstance`；用 `makeLazyProviderAdapter` 延迟导入/构造 `ClaudeAdapter`（`T/packages/provider-core/src/server/lazyAdapter.ts:44`） | 驱动注册、快照/状态、模型目录、会话适配器分层；状态探测不应启动模型回合 |
| `T/apps/server/src/provider/Drivers/ClaudeDriver.ts:158,230,243,302,343,449,463,543,567` | `continuationGroupKey` 来自规范化的 Claude home（`ClaudeHome.ts:154-170`）；能力探测缓存；`checkProvider`/`checkUsageLimits`；`makeClaudeAuth`；`consumeResetCredit`；按 cwd 的运行时模式限制；`snapshotForCwd` 工作区技能/斜杠命令探测 | 多实例共享同一 `CLAUDE_CONFIG_DIR` 才可续接；认证、额度、重置额度、空闲/工作区快照都是驱动层扩展，不是裸适配器必需项 |
| `T/apps/server/src/provider/ClaudeProvider.ts:220-234,270-350,554-714,770-1029` | 通过 Agent SDK 初始化（永不产出 prompt）读取 commands/models/account/capabilities；并行读取 `get_usage` 与 `get_settings`；账号认证判定、自定义 API endpoint、版本/模型升级提示；`probeClaudeWorkspaceSnapshot` 保持失败时机器级命令 | 本地 `list_models`/状态探测应只做无 prompt 的初始化或静态目录，不能为了查状态发送真实对话；认证/额度细节需要额外契约字段 |
| `T/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts:50-154,197-325` | `CLAUDE_PROVIDER = "claudeAgent"`；能力声明（会话、线程、回合、流、工具、审批、计划、子代理、上下文、检查点、身份、`runtimePolicy.enforcement = "native"`）；QuerySession 提供 offer/setModel/applyFlagSettings/setPermissionMode/rename/stopTask/backgroundTasks/MCP/权限规则/中断/关闭等方法 | 本地 `ProviderCapabilities` 是较小子集；不能把 T3 的 fork/rollback/compaction/计划/MCP App 能力自动算作已支持 |
| `T/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts:2882-3130,4220-4327,15117-15555,16545-17453,17456-18000,18165-18810` | `makeClaudeQueryOptions` 组装模型/线程身份/权限/工具/设置/附加目录/插件/系统提示；运行时模式映射到 SDK `permissionMode`；`canUseTool`、`AskUserQuestion`、`ExitPlanMode`、MCP elicitation 审批；`startTurn`/`steerTurn`（`priority: "next"`）/`interruptTurn`/`closeSession`；回退、分叉、预制压缩、后台任务与子代理 | 这是行为对照主文件；本地 Rust 需直接实现其中与原生 CLI 等价的部分。计划/子代理/压缩/分叉等依赖本地缺失的契约，应单列缺口 |
| `T/apps/server/src/provider/Drivers/ClaudeModeAvailability.ts:84-150` | 从 `remote-settings.json`、`settings.json`、managed/user/project/local settings 与启动 `--settings` 读取 `disableBypassPermissionsMode`/`disableAutoMode`，不可用时降级 | 本地必须在启动前读设置或校验 CLI 实际 `init.permissionMode`，不能静默提升权限；仅靠“传了 bypass”不足以证明 Full access 生效 |
| `T/apps/server/src/provider/Drivers/ClaudeHome.ts:37-99,136-170,182-190` | `CLAUDE_CONFIG_DIR`/自定义 home；清理宿主 Claude 会话变量和 `ELECTRON_RUN_AS_NODE`；检测 managed MCP 文件；仓库根 local settings 与规范 home key；登出提示 | 本地子进程环境应做同类清理，避免把宿主 Agent 会话身份带入 Claude；home 解析和错误提示需去敏 |
| `T/apps/server/src/provider/Drivers/ClaudeExecutable.ts` | Windows 解析 `.cmd/.bat/.ps1` shim 到真实可执行文件；程序路径更新检测 | 本地首版可在 Linux/macOS 使用可执行文件；Windows shim 解析是独立平台缺口，不应假定 `Command::new("claude.cmd")` 可直启 |
| `T/apps/server/src/orchestration-v2/Adapters/ClaudeStdio.ts:104-530` | 读取 Claude MCP 配置/插件来源；把 MCP 凭据经 stdin 控制通道/私有 settings 文件传递；stdio 中继与 catalog、敏感值检测 | 本地不能把 MCP header/token 放进 argv 或公开日志；应使用 stdin 控制协议或 `0600` 临时配置并清理 |
| `T/apps/server/src/provider/ClaudeModelCatalog.ts:112,178,291,362,388,439,507,617` | 内置模型清单、报告模型归一化、custom models、版本边界、effort 上限与 `maxEffortLevel`、`modelUsage` 上下文窗口、升级提示 | P1 可先提供静态目录和 CLI 报告的模型；完整 manifest/版本门控/自定义模型/effort 上限是后续缺口 |
| `T/apps/server/src/provider/ClaudeAuth.ts:25-30,105,367-384` | 只运行原版 `claude auth login`/`auth status`/`auth logout`，不读取或保存凭据；浏览器链接与粘贴码流程 | 本地 P1 不实现应用内登录流程；用户可先在外部 `claude auth login`，适配器只报告运行/会话失败 |
| `T/apps/server/src/provider/builtInDrivers.ts:31-42`、`T/apps/server/src/provider/ProviderInstanceRegistry.ts:112-141,707` | 内置驱动表包含 Claude；注册表创建实例、合并替换时重新盖实例显示信息，管理刷新/凭据/快照 | 本地对应面是 `ProviderRegistry`、`ProviderInstanceRebuilder` 与 `SettingsStore`，不是 `ProviderInstanceRegistry` 的完整移植 |

### 原生 CLI stream-json 证据与不确定项

T3 运行时经 `@anthropic-ai/claude-agent-sdk` `0.3.326`（`T/apps/server/package.json:37`）调用 Claude CLI；直接调用原生 CLI 的源码证据主要在 `T/apps/server/src/textGeneration/ClaudeTextGeneration.ts:340-365,400`：传 `-p`、`--input-format stream-json`、`--output-format stream-json`、`--verbose`、`--json-schema`、`--permission-mode dontAsk`（以及条件性的 `--strict-mcp-config`、`--no-session-persistence`），stdin 写 NDJSON 用户消息，stdout 每个 JSON 消息一行、最后一条为 `result`。

T3 的假 CLI 夹具把原生控制面进一步钉住了一部分：

- `T/apps/server/src/provider/ClaudeCapabilitiesProbe.test.ts:60-95`、`ProviderInstanceRegistry.test.ts:608-625`、`provider/testing/ProviderInstanceRegistryLive.fixture.mjs:20-110`：host 向 CLI stdin 写 `{"type":"control_request","request_id":...,"request":{"subtype":"initialize"|"get_usage"|"get_settings",...}}`；CLI stdout 回 `{"type":"control_response","response":{"subtype":"success"|"error","request_id":...,"response":...}}`。`initialize` 的 response 包含 `commands`、`models`、`account` 等；`get_usage` 返回订阅与 `rate_limits`；`get_settings` 返回 `effective`/`sources`。
- `T/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts:1357-1445`：MCP 服务器和标题经 stdin 的 `initialize` / `mcp_set_servers` 控制请求传递，不进 argv/env；夹具中 `mcp_set_servers` 的 response 为 `added`/`removed`/`errors`，其他初始化请求的 response 含 `mcp_servers_applied` 等（实际字段以假 CLI 固件确认）。
- `T/apps/server/src/orchestration-v2/Adapters/ClaudeQueryFake.ts:61-500` 与 `ClaudeAdapter.testkit.ts:300-470` 记录的是 SDK 解码后的消息形状：`system`（`init`/`status`/`task_started`/`task_progress`/`task_notification`/`background_tasks_changed`/`api_retry`/`informational`/`compact_boundary`）、`assistant`、`user`（含 `tool_result`）、`stream_event`、`result`、`rate_limit_event`、`command_lifecycle`、`prompt_suggestion`。
- SDK 的 `canUseTool`/`onElicitation`/`setModel`/`setPermissionMode`/`interrupt`/`stopTask` 等回调（`ClaudeAdapterSupport.ts:197-255`）在 T3 源码里是 SDK API，不是原始 NDJSON 帧名。`ClaudeAdapter.testkit.ts` 的 `permission.request`/`permission.response` 是回放抽象，不是原生 CLI 线上帧。**实现前必须用假 CLI 固件确认主机权限请求的实际帧名/字段及 host 响应格式；不得凭猜测把这些 SDK 方法名当作 CLI 协议名。**

本次隔离 CLI `--help` 还证实：`--permission-mode` 的 choices 是 `"acceptEdits" | "auto" | "bypassPermissions" | "manual" | "dontAsk" | "plan"`，而 T3 SDK 传入的逻辑值是 `"default"`。裸 CLI 侧必须验证 `ApprovalRequired` 应省略该参数、传 `manual` 还是传 `default`（不要未经验证直接传 SDK 值）。CLI 同时提供 `--permission-prompts host|none`（`host` 默认，`none` 会拒绝本应询问的操作）、`--include-partial-messages`、`--resume`、`--session-id`、`--fork-session`、`--strict-mcp-config`、`--mcp-config`、`--settings`、`--setting-sources`、`--append-system-prompt`（文件形式以当前 CLI 参数解析为准）、`--dangerously-skip-permissions` 与 `--allow-dangerously-skip-permissions`。其中 `--permission-prompts none` 只能用于明确不需要审批的诊断/模型探测，不能代替审批通道。

## 二、本地现状与缺口基线

| 层 | 本地位置 | 现状 |
| --- | --- | --- |
| 适配器接口 | `C/crates/cgear-contracts/src/adapter.rs:25-33,45-58,108-215,267-307` | `ProviderRuntimePolicy` 仅含 `runtime_mode`、`interaction_mode`、`cwd`、可选 `max_runtime_mode`、`env`；`ProviderOpenSessionInput` 可带 `extra_mcp_servers`/`developer_instructions`；事件为 `TurnStarted`、`TextDelta`、`ReasoningDelta`、`ToolCallStarted/Updated/Completed`、`RuntimeRequestOpened`、`TurnSettled`、`TurnFailed`、`SessionClosed`；无 fork/compaction/capability 查询；`supports_checkpoint_rewind` 默认 false |
| 驱动枚举/能力 | `C/crates/cgear-contracts/src/provider.rs:8-12,23-72`、`C/src/contracts.ts:48,52-91` | `ProviderDriverKind` 仅 `Pi`/`Codex`/`Antigravity`；`ProviderCapabilities` 只含会话/回合/流/工具/审批/策略执行方式；无 T3 的 `ProviderCapability` 细项、认证/版本/用量/技能/斜杠命令字段 |
| 本地管理面 | `C/crates/cgear-core/src/effect_worker.rs:592-710,814-842`、`C/crates/cgear-server/src/provider_config.rs:36-68,334-358,691-798` | `ProviderRegistry` 固定注册适配器；`descriptor_for_registered` 仅在 `list_models()` 成功时标 `Ready`，否则 `Error`；显式刷新由 `ProviderInstanceRebuilder` 重建/探测并在失败时保留旧适配器；不暴露 T3 的 `auth`/`usageLimits`/`version`/`skills` 详情 |
| 设置与接线 | `C/crates/cgear-contracts/src/settings.rs:25-58`、`C/crates/cgear-server/src/settings_api.rs:249-278,824-867`、`C/crates/cgear-server/src/main.rs:60-93,248-296`、`C/crates/cgear-server/src/cli/doctor.rs:878-940` | 只有 `piBin`/`codexBin`/`agyBin`/`agyGeminiDir` 等字段；启动时固定创建三适配器；`POST /api/providers/:id/refresh` 经 rebuilder 校验/探测；`GET /api/providers`、`GET /api/providers/:id/models` 为通用逻辑 |
| 会话切换与 MCP | `C/crates/cgear-core/src/effect_worker.rs:53-112,1145-1310,2235-2330,2646-2790`、`C/crates/cgear-server/src/mcp.rs:616-626,489-528` | 会话切换用 `driver + provider_instance_id` 作为 continuation identity；运行时模式或 cwd 变化直接 `RestartAndResume`，模型选项变化按 `supports_model_switch_in_session` 决定 `SwitchModelInSession`；`SwitchModelInSession` 分支只更新数据库/会话选择，之后由 `start_turn` 的 `model_selection` 应用；`extra_mcp_servers` 为已启用的全局 MCP 服务器，`runtime_policy.env` 可带 `CGEAR_MCP_URL`/`CGEAR_MCP_BEARER_TOKEN`；MCP 工具能力以 `capabilities.tools.supports_mcp_tools` 为门 |
| 现有适配器 | `C/crates/cgear-provider-pi/src/adapter.rs:796`、`C/crates/cgear-provider-codex/src/adapter.rs`、`C/crates/cgear-provider-antigravity/src/adapter.rs:1135` | Pi 是 client-boundary 扩展审批；Codex/Antigravity 是 native 策略；各自已有 JSONL/RPC 帧、进程组终止、超时、状态 `--version` 探测；尚无 Claude crate 或 `claude` 二进制配置 |

本地 `effect_worker.rs:53-112` 的会话切换策略与 T3 的 Claude continuation group key 有差距：同一 `CLAUDE_CONFIG_DIR` 下不同实例目前不会共享续接身份；反过来，这也保证首版默认单实例不会误复用。另 `ProviderAdapter` 没有 T3 的 `applyModelSelection`/`applyThreadTitle`/`planSelectionTransition`/`prepareCompaction`/fork 接口，因此首版只能声明本地 trait 能实际兑现的能力。

## 三、本地 Rust 的 Claude 原生 CLI stream-json 能力边界（P1 施工口径）

### 3.1 进程、协议与安全边界

首版由独立 `cgear-provider-claude` crate 直接启动 `claude`，不复用 Node/Agent SDK，不引入旧版协议垫片。核心进程约定：

- 启动参数必须包含 `-p`、`--input-format stream-json`、`--output-format stream-json`、`--verbose`；需要增量文本/推理时加 `--include-partial-messages`。是否加 `--permission-prompts host` 取决于实现权限回调（见 3.3）；不能默认用 `none` 静默拒绝/放行审批。`--permission-mode` 按运行时策略映射并对裸 CLI choices 做验证；`--strict-mcp-config` 只在不存在管理员 `managed-mcp.json` 时传递（T3 `ClaudeProvider.ts:270-350`、`ClaudeStdio.ts:247-530`）。
- 新会话用 `--session-id <uuid>`；续接用 `--resume <nativeId>`，二者不能同时传。`--model` 取编译后的 API 模型 id；effort 选项若实现则传 `--effort <low|medium|high|xhigh|max>`（值域以当前 help 为准）；不要用 T3 SDK 的私有选项名代替 CLI 参数。
- 子进程环境：继承运行所需环境并合并 `config.env`、`runtime_policy.env`，同时删除宿主 Claude 会话变量（如 `CLAUDECODE`、`CLAUDE_CODE_*` 会话/消息 socket/entrypoint 相关变量）及 `ELECTRON_RUN_AS_NODE`，保留 `HOME`/`CLAUDE_CONFIG_DIR`/用户 API 环境；不得清除 `PATH`/`XDG` 等基础环境。不得把 `ANTHROPIC_*`、MCP bearer token、`--settings` 内容或其他凭据写入日志、错误文案、任务参数明文或事件。需要临时 settings/MCP 配置时写 `0600` 文件并在退出/失败时删除（或走 stdin 控制协议）。
- NDJSON 帧：严格按 LF 分行、容忍 CRLF 尾部；单帧设上限（参考现有 16–32 MiB 限制）并丢弃超限/非 JSON 帧且记录去敏告警；stdout/stderr 独立读取，stderr 只保留有界尾部和已知结构化错误，不把整段 stderr 暴露给客户端。进程用独立进程组，关闭按 `TERM`→宽限→`KILL`，`kill_on_drop` 兜底；close/interrupt 有超时且晚到帧不得污染新会话。
- 所有 stdin 控制请求、CLI 回调帧和会话 id 采用结构化解析；未知消息类型忽略并记日志，不 panic；协议级畸形/会话丢失转为 `ProviderAdapterError::Protocol`/`SessionClosed`/`TurnFailed`。认证/额度/模型错误只输出经过白名单清洗的文案，不回显 token、完整环境或原始请求体。

### 3.2 输入、输出与 ProviderEvent 映射

**输入（host → CLI）**：

- 用户消息按 `{"type":"user","message":{"role":"user","content":...},"parent_tool_use_id":null,"uuid":"<uuid>"}` 写入 stdin；内容为字符串或块数组。图片用 `image` base64 块（支持 `image/png|jpeg|gif|webp`，字节嗅探），PDF 用 `document` base64 块并限制大小/页数（参考 T3 28 MiB、100 页、单文件上限；本地附件存储已有 25 MiB 上限，仍要在适配器拒绝超限/不可读/越界路径）；其他附件作为已验证文件路径/摘要附注，不得静默丢失。`--input-format stream-json` 的裸 CLI 图片/文档块形状先用假 CLI 夹具锁定。
- 用户消息 `uuid` 必须是合法 UUID；steer 使用 `priority`（T3 使用 `"next"`，T3 录制夹具也出现 `"now"`；裸 CLI 实际接受值需用假 CLI 验证）并保留独立 uuid；斜杠命令/特殊路径规则按 T3（避免破坏 `/name` 调度）从简实现并记录差异。
- `ProviderOpenSessionInput.developer_instructions` 不能静默丢弃：新会话启动时通过 `--append-system-prompt`/受保护文件或等价参数附加到 Claude 的系统提示，并在 resume 时避免重复拼接；若采用设置文件，内容视为配置而非凭证，仍不写入公开日志。
- 控制请求：已从 T3 夹具确认 host 至少使用 `control_request` 的 `initialize`、`get_usage`、`get_settings`、`mcp_set_servers`；模型/权限切换、中断、重命名、任务停止、MCP 鉴权/调用等 SDK 方法在裸 CLI 的精确 subtype 未在 T3 TS 源码中暴露，须先由假 CLI 夹具确认真实帧名和字段，再逐项实现。禁止在未确认前伪造“已支持”能力。

**输出（CLI → host）与本地归一化**：

| CLI/SDK 消息（证据） | 本地 `ProviderEvent`/行为 |
| --- | --- |
| `system`/`init`（含 `session_id`、`model`、`permissionMode`、`capabilities`、`mcp_servers`、`commands`、`models`、`account`、`claude_code_version` 等） | 记录 native session id（若与打开时不同则采纳新 id 并终止旧路由）；读取实际 permission mode 做降级/否决校验；缓存报告模型/MCP 状态；不把账号敏感字段写入公开事件 |
| `stream_event` 增量（需 `--include-partial-messages`；`content_block_delta` 等） | 文本发 `TextDelta`，thinking 发 `ReasoningDelta`，按 block/消息 id 建 item；与后续完整 `assistant` 快照去重，避免双重渲染/乱序；当前本地流无 `ToolCallDelta`，工具调用在 `assistant` tool_use 到达时发 `ToolCallStarted` |
| `assistant` 消息（text/thinking/tool_use 块） | 文本/推理形成/补齐最终 item；tool_use 按 `id` 发 `ToolCallStarted`（`native_item_id = tool_use.id`，名称、输入 JSON）；若与已流式输出重复只补齐不提重；子代理帧的 `parent_tool_use_id` 非空时按工具/子调用归属，首版不创建子线程事件 |
| `user` 消息（`tool_result` 块，可能伴随 `tool_use_result`/`tool_result_meta`） | 按 `tool_use_id` 定位并完成工具：内容文本/JSON 输出、错误状态映射 `Failed`/`Cancelled`/`Completed`，解析 Bash 退出码（若存在）；`is_error` 与 user-rejected/cancelled 区分；完成后清活动调用；不把工具输出当作新的用户消息 |
| `result`（`subtype`、`is_error`、`result`、`errors`、`usage`、`modelUsage`、`origin`、`api_error_status`、`terminal_reason`） | 成功/停止/中断发 `TurnSettled`（带 `usage`，`native_turn_id` 可为 None/弱）；失败发 `TurnFailed`（清洗后的 `message`/`code`/`retryable`，识别 429/529/额度/上下文满/认证/模型错误）；`origin.kind == "task-notification"` 或其他回合的回声结果不得关闭当前无关回合；usage 仅按本回合 result 计，不在首版做跨恢复 ledger |
| `system`/`status`、`task_started`、`task_progress`、`task_notification`、`background_tasks_changed`、`compact_boundary`、`api_retry`、`rate_limit_event`、`command_lifecycle`、`prompt_suggestion`、`system`/`informational` | 首版只做安全解析：`task_*`/`compact_boundary`/`command_lifecycle` 不作为错误，不生成子代理/计划/后台任务投影；`api_retry`/`rate_limit_event` 可用于更新错误备注或 `retryable`，不得泄漏细节；`prompt_suggestion` 无本地契约入口，忽略或记录调试；未知 subtype 不崩溃 |
| 进程退出/关闭/EOF（含无 `result`） | 关闭一次 `SessionClosed`；若有活动回合且无终态，补发一次 `TurnFailed`（清洗 stderr）；晚到帧丢弃，不覆盖新会话 |

`TurnStarted` 应在 prompt 被接受并开始回合时发一次，`native_turn_id` 不伪造强 id（T3 `exposesNativeTurnId: false`）；`TurnSettled`/`TurnFailed` 必须一次性结算当前 run，不能因重复 result、退出 EOF 或中断超时而双发。并发工具结果和乱序帧按 `tool_use_id`/回合归属组织。

### 3.3 会话、恢复与模型边界

- 每个本地 `SessionId` 对应一个常驻 Claude CLI 进程；`open_session` 返回从 `init.session_id` 或 `--session-id` 得到的 native id，持久化到 `provider_sessions.native_thread_id`。新会话没有已存 native id 时生成 UUID 传 `--session-id`；重启恢复/已有 native id 传 `--resume`。`--resume` 缺失会话时返回清晰 `SessionOpenFailed`/`TurnFailed`（T3 映射 `ClaudeConversationNotFoundError`），不得静默新建后假装恢复成功；本地 `can_resume_after_restart` 仅在此路径验收通过后标 true。
- 首版不实现 `--fork-session`、跨会话 rollback、预制/后台压缩、计划产物、子代理/工作流、MCP OAuth 登录、斜杠命令/技能目录、模型清单版本门控/升级提示。`ProviderAdapter::supports_checkpoint_rewind()` 保持 false；本地 `orchestrator.rs:8825` 当前只处理 Codex 原生回退，Claude 不进入该分支。
- `list_models`：优先返回无 prompt 的 `initialize` 报告模型（`init.models`）与内置静态目录的并集，并按本地契约生成 `ProviderModelInfo`（含 effort 选项/默认值/上下文窗口若可得）；初始化失败或未认证时返回可诊断错误或约定静态目录，不能触发模型请求。模型选择支持 `model`，可选 `effort`（按 CLI/T3 effort 值域），其余选项先不伪装支持。`start_turn` 必须把当前 `input.model_selection` 应用到本回合（不因进程复用而沿用旧模型）；若同一会话切换模型无法在运行进程内确认，则声明 `supports_model_switch_in_session: false` 让核心重启，或确认控制请求后标 true。
- 多实例共享同一 `CLAUDE_CONFIG_DIR` 的续接组键目前不在本地契约中；P1 默认单实例 `claudeAgent`/`CLAUDE_CONFIG_DIR` 继承用户环境即可。若后续支持多实例，需先把驱动派生 continuation key 接入共享层，不能在适配器内读数据库或伪造实例 key。

### 3.4 权限映射与审批规则

本地 `RuntimeMode`（`permissions.rs:9-15`）与 `InteractionMode`（`permissions.rs:40-44`）到裸 CLI 的 P1 映射：

| 本地策略 | CLI 逻辑模式 | 必须行为 |
| --- | --- | --- |
| `ApprovalRequired`，`InteractionMode::Default` | CLI 默认/`manual`（通过假 CLI 与隔离参数验证最优形式；不要直接传未验证的 SDK `"default"`） | 所有需审批操作走 host 权限回调；没有活动回合/无法回调时拒绝，不放行 |
| `AutoAcceptEdits` | `acceptEdits` | 文件编辑由 CLI 自动接受；命令和其他风险操作仍走 host 回调；不得因自动编辑而关闭回调 |
| `Auto` | `auto` | 仅当 Claude 设置未禁 `auto` 且 CLI 实际报告/接受时使用；`disableAutoMode`（含 `permissions.disableAutoMode`）或无法确认时降级到受监督默认模式并保留回调，不能谎称 Auto 生效 |
| `FullAccess` | `bypassPermissions`，按 CLI help 使用 `--allow-dangerously-skip-permissions`（不要未经确认直接加 `--dangerously-skip-permissions`） | 若设置 `disableBypassPermissionsMode`、CLI 拒绝（含 root 拒绝文案）或无法确认，绝不提升权限：降级到 `auto`/默认并把实际模式/失败暴露给上层；仍安装 host 回调以处理 `AskUserQuestion`、显式 ask/deny 规则、危险删除检查和安全拦截 |
| `InteractionMode::Plan`（任意 RuntimeMode） | `plan` | 始终安装 host 回调；普通工具询问必须等用户决定；`ExitPlanMode` 不得自动 allow（首版可转为带计划文本的权限请求等待用户接受/拒绝；T3 是捕获计划后 deny 并结束回合，本地无计划产物契约，属明确差异） |

**权限回调流程**（对应 T3 `canUseTool`、`AskUserQuestion`、`ExitPlanMode`、`onElicitation`）：

1. 收到 CLI 的权限/问题/elicitation 请求时，先绑定当前活动回合和 `tool_use_id`/native request id；无活动回合、会话已关闭或回合不匹配时返回 deny/cancel，不能默认 allow。
2. 普通工具请求映射为 `RuntimeRequestOpened`：`request_id` 本地生成，`native_request_id` 保留 CLI 提供的请求/tool id；`kind` 与工具名映射参考 T3 `ClaudeAdapter.ts:4490-4515`：`Bash`/`PowerShell`/`Agent`/`Task`/`Monitor`/`WebFetch`/`WebSearch`/未知动态工具 → `Command`，`Read`/`Glob`/`Grep`/`Ls` → `FileRead`，`Edit`/`MultiEdit`/`Write`/`NotebookEdit` → `FileChange`；`AskUserQuestion` → `UserInput`；MCP elicitation → `McpElicitation`；通用 provider 权限 → `Permission`。`prompt` 优先取命令文本，再取标题/描述/清洗后的 decision reason；`input`、`tool_name` 保留。
3. 等待 `respond_to_request`（单个 Deferred/oneshot 只消费一次）：
   - `Accept`：回 allow，仅本次（`user_temporary`）。
   - `AcceptForSession`/`AcceptAlways`：回 allow 并把权限更新范围收窄为 **当前会话**（T3 `permissionResultFromDecision`/`toSessionPermissionUpdates:5355-5418`）；不写磁盘/不跨进程/不在重启后保留。
   - `Decline`：回 deny，带用户 `feedback`（清洗后）；`Cancel`：回 deny 且请求中断，清理该轮。
   - `max_runtime_mode` 低于会话请求模式时，adapter 也按更窄模式执行，拒绝建议升级到管理上限之外（T3 `managedCeiling` 过滤 `setMode`）；不要只依赖上层命令校验。
4. `AskUserQuestion`：把 questions/options/multiSelect 转成本地 `UserInputQuestion`，`user_input` 请求等待 `answers`；返回 CLI 期望的 answers/tool input 更新形状（按 T3 `claudeSdkUserInputAnswers` 验证），取消则 deny。答案缺失/类型不符/超时不能当 allow。
5. `ExitPlanMode`：读取计划文本；首版没有 `proposed_plan` 契约，必须转成明确的权限请求等待 Accept/Decline，或安全拒绝并说明，不得自动放行。后续若补计划产物，再对齐 T3 的“捕获后 deny 并等待下一轮”。
6. `MCP elicitation`：首版支持简单表单的 Accept/Decline/Cancel（及必要文本字段），不得自动 allow 未识别 schema；复杂 URL/动态鉴权明确返回 cancel/拒绝并记录缺口；MCP 登录/回调不属于 P1。
7. 回合结束、`interrupt_turn`、`close_session`、CLI 退出或超时时，必须取消所有挂起请求并对应回答 deny/cancel、发 `RequestResponseFailed` 给晚到响应，清理 Deferred；已撤销/已结束请求不能被后续响应再次结算。Full access 下的提供方危险删除拒绝/显式 ask/deny 规则必须保留为需要用户决定或明确拒绝，不能因 bypass 绕过（T3 `ClaudeAdapter.ts:15289-15310`、`claudeApprovalPresentation:5321-5353`）。
8. `Auto`/`FullAccess` 的设置预检：沿用 T3 思路，读取 managed/user/project/local settings 与 `remote-settings.json`（只解析权限开关，不记录内容/凭据）；设置不可读或字段冲突时一律采取更严格模式并保留回调。CLI `init` 返回的实际 `permissionMode` 与请求不一致时，不得把模式谎报为生效；可发系统备注/失败或采用实际模式并向上反馈，按后续契约决定。

### 3.5 MCP、工具与附件

- 将 `ProviderOpenSessionInput.extra_mcp_servers`（本地设置中启用的服务器列表）以及 `runtime_policy.env` 中的 `CGEAR_MCP_URL`/`CGEAR_MCP_BEARER_TOKEN` 组装为 Claude 可用的 MCP 配置；优先走 stdin 控制请求或 `0600` 临时 `--mcp-config` 文件，确保 HTTP headers/token、stdio env 不出现在 argv、事件、错误或日志中。存在管理员 `managed-mcp.json` 时省略 `--strict-mcp-config`（否则 CLI 会拒绝），但仍需避免覆盖管理员策略。`init.mcp_servers` 的连接/失败状态可用于状态/告警，不伪造已连接。
- 声明 `supports_mcp_tools: true` 后，Claude 的 MCP 工具调用与其他工具一样产生 `ToolCallStarted`/`Completed` 并可触发权限请求；工具结果保留结构化/文本输出（本地 `ProviderEvent` 输出是 JSON 值，图片/文档等可保留在输出对象或返回路径提示）。MCP elicitation 按 3.4；MCP App/资源浏览/sign-in 不在 P1。
- 附件复用 `AttachmentStore::hydrate_attachments` 的结果（`C/crates/cgear-core/src/attachments.rs:160-230`）：只接受已存在、已在工作区或上传存储验证过的文件；文本/未知文件转成附件路径与大小提示，图片转 image 块，PDF 转 document 块；超过上限、无法读取、相对路径逃出 cwd 或缺少数据时在启动回合前返回 `TurnStartFailed`，不能静默丢附件。

### 3.6 首版能力声明与 T3 差距

建议首版 `ProviderCapabilities`（按 `C/crates/cgear-contracts/src/provider.rs:23-72`）：

```text
sessions: supports_model_switch_in_session=true（只有控制面验证通过才标真，否则 false）
          supports_runtime_mode_switch_in_session=false
          can_resume_after_restart=true（须通过 --resume/transcript 缺失验收）
turns:    supports_interrupt=true, supports_active_steering=true（仅 priority next/echo 验收后）
          supports_queued_messages=true, emits_turn_started=true, emits_turn_completed=true
streaming: streams_assistant_text=true, streams_reasoning=true, streams_tool_output=false
tools:    emits_tool_started=true, emits_tool_completed=true, supports_mcp_tools=true
approvals: supports_command_approval=true, supports_file_change_approval=true,
           supports_structured_questions=true
runtime_policy_enforcement: Native
```

`streams_tool_output=false` 是对本地无增量工具输出帧的诚实声明：工具完成时给 `ToolCallCompleted` 输出，不宣称逐字流式命令输出。`supports_active_steering` 若未实现/未通过假 CLI 的 priority 与 echo 验收必须设 false，让核心走排队/下一轮。

明确不在 P1（缺口，后续单独排期与契约变更）：

- 本地没有 T3 的认证、订阅/用量窗口、重置额度、模型版本/升级提示、技能/插件/斜杠命令、计划产物（todo/proposed plan）、子代理/工作流、预制/后台压缩、fork/rollback、MCP Apps/登录等字段或接口；这些不能由适配器私自写数据库或塞入 UI。
- 本地 `ProviderInstanceDescriptor` 只有状态/模型/能力，无 `auth`/`version`/`usageLimits`；未登录、额度限制或版本过旧只能通过 `list_models`/`TurnFailed` 的受控错误或后续扩展契约呈现，不能宣称已经具备 T3 的账户状态面板。
- 本地无多实例 provider 配置/凭据热重载/自定义模型/设置路径（`homePath`、`launchArgs`、`customModels`、`autoCompactWindow`、idle compaction）；P1 只用 `--claude-bin` 和进程环境中的 `CLAUDE_CONFIG_DIR`/认证环境。`ServerSettings` 新增字段需先解决当前设置 JSON 的缺字段读取策略，不增加旧版本迁移或垫片。
- Windows `.cmd/.ps1` shim 解析、模型上下文窗口精确计算、跨恢复会话的模型 usage ledger、MCP 头部/目录缓存、Claude in Chrome、自动标题/重命名、MCP 工具发现/动态回调不在 P1。

## 四、必要的非 UI 接线位置（后续实现批次，本批不修改）

| 位置 | 现状与需接线内容 |
| --- | --- |
| `C/crates/cgear-contracts/src/provider.rs:8-12` | 增加 Claude 驱动枚举变体；建议 wire 值与 T3 一致为 `"claudeAgent"`（可按本地命名约定定稿，但必须在实现前一次确定，因为会进入 API 与数据库）。同步检查所有 `match ProviderDriverKind` 的穷尽性 |
| `C/src/contracts.ts:48,52-91,1510-1521` | 同步 `ProviderDriverKind` 与 `ServerSettings` 镜像（共享契约镜像，按约定由实现批次统一修改；本批不改） |
| `C/crates/cgear-contracts/src/settings.rs:25-58` | 增加 `claude_bin`（可选字符串，清理/默认值/序列化）；如后续需要 Claude home/launch args/custom models，再集中设计实例配置，不在 P1 分散加字段 |
| `C/crates/cgear-core/src/settings_store.rs:55-81` | `ServerSettings` 整段 JSON 解码/保存；新增字段时确定当前 schema 下缺字段的读取行为（例如新字段默认值或当前 schema 初始化），不写旧版本迁移/兼容层 |
| `C/crates/cgear-server/src/provider_config.rs:36-68,334-358,494-567,691-798` | 增加 `CLAUDE_INSTANCE_ID`、`has_builtin_settings_override`、`provider_settings_changed`、`sanitize_server_settings_paths`、`ClaudeLaunchSpec`/`ProviderLaunchSpec::Claude`、`resolve_claude_config` 与 rebuilder 分支（校验可执行文件、`--version` 探测、`list_models`）；保持“探测成功才替换旧实例、失败保留旧实例与活跃会话” |
| `C/crates/cgear-server/src/main.rs:60-93,248-296` | `ServeArgs` 增加 `--claude-bin`（并接入 `--allow-provider-path-refresh` 的 spec 构建）；注册默认 `claudeAgent`/Claude 实例与显示名 `Claude`；保留 Pi/Codex/Antigravity 注册顺序和现有 Direct-IP 启动逻辑 |
| `C/crates/cgear-server/src/settings_api.rs:249-278,824-867` | 现有设置校验/刷新路由自动覆盖新字段；确认 `claudeBin` 的路径校验、提供商管理权限/路径管理员校验和失败回滚；不增加新 HTTP 路由除非后续增加账户/实例管理 API |
| `C/crates/cgear-server/src/cli/doctor.rs:878-940` | 将 `claude`/`settings.claude_bin`/默认 `claude` 加入可执行文件诊断列表，避免 doctor 漏报 |
| `C/crates/cgear-server/src/http_ws.rs:476-505` | `GET /api/providers`、`GET /api/providers/:id/models` 已是通用 registry 读取；接入后验证 Claude 描述符/模型 JSON 与 driver 字符串。无需改路由 |
| `C/crates/cgear-core/src/effect_worker.rs:53-112,1145-1310,2235-2330,2646-2790` | 会话打开/切换、`extra_mcp_servers` 注入、RuntimeRequest 响应与取消逻辑是通用路径；注意 `SwitchModelInSession` 依赖适配器在 `start_turn` 应用新 `model_selection`，否则应声明该能力为 false；continuation identity 目前是实例 id，跨共享 home 续接需在共享层协调，不能在适配器内绕过 |
| `C/crates/cgear-core/src/orchestrator.rs:2779,3014-3021,3274,3425,8825` | 通用 `ProviderEvent` 投影会处理 RuntimeRequest/Turn 结算；`orchestrator.rs:8825` 的原生回退仅支持 Codex，Claude P1 不接检查点回退；`is_antigravity` 目标自动续写是现有特例，不为 Claude 增补 |
| `C/crates/cgear-server/src/mcp.rs:489-528,616-626` | cgear MCP 凭据注入与 `supports_mcp_tools` 门已是通用路径；Claude 适配器只需正确消费 `extra_mcp_servers`/`runtime_policy.env` 并声明能力；不要在 MCP 服务中读取 Claude 私有配置 |
| `C/Cargo.toml`、新 `crates/cgear-provider-claude/` | 增加 workspace member/dependency 与新 crate（建议 `adapter.rs`、`rpc.rs`、`models.rs`、`status.rs` 及测试）；复用现有 JSONL 严格分行、进程组终止、超时与受限 stderr 的做法，不把 credentials 写入 debug/error |
| `C/crates/cgear-server/tests/a52_provider_settings_integration.rs` 等 | 后续实现批次补 Claude 设置校验/刷新/失败保留/默认实例注册测试；本批只记录验收位置，不改测试 |

`C/src/runtime` 的 provider/model 缓存目前按 `ProviderInstanceDescriptor` 通用读取，不需要新增 driver 分支；实现批次只需同步 `src/contracts.ts` 类型并验证 `modelCatalog` 读取新实例。`C/src/ui`（模型选择器、设置页输入项）属于后续 UI 接线，不在本批也不属于本节的非 UI 范围。

## 五、验收用例（后续实现用；全部使用隔离 HOME/CLAUDE_CONFIG_DIR 与假 CLI，不触真实模型/凭据/网络）

1. **状态探测与刷新**：假 `claude` 对 `--version` 输出 `2.1.353 (Claude Code)`、非零退出、超时、缺失路径分别验证 `Ready`/`Error`/`Unavailable`；显式刷新走 rebuilder，失败保留旧适配器与活跃会话，成功才替换；不启动 prompt。
2. **模型目录**：假 CLI 仅响应 `initialize` 控制请求，返回 `models`/`commands`；验证 `list_models` 读取/映射、无 prompt、超时/畸形响应的有界错误、静态回退（若采用）与模型选项默认值；验证 `GET /api/providers/:id/models` 输出不泄漏内部字段。
3. **启动参数与环境隔离**：捕获假 CLI argv/env/cwd，验证 `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --session-id <uuid>`、模型/权限/工具参数；`HOME`/`CLAUDE_CONFIG_DIR` 指向临时目录；API key、MCP token、`--settings` 值不出现在 argv、日志、事件或错误；宿主 `CLAUDECODE`/`CLAUDE_CODE_*` 会话变量和 `ELECTRON_RUN_AS_NODE` 被清理。
4. **新建与恢复**：新建用 `--session-id`，恢复用 `--resume` 且不同时带 `--session-id`；init 返回不同 session id 时采纳并更新后续请求；缺失/空 transcript 的恢复明确失败并触发上层新会话/交接，不伪装成功；重启服务后按持久化 native id 续接（仅在验收通过后声明 `can_resume_after_restart`）。
5. **基本 turn 与流式映射**：假 CLI 依次发 `init`、partial `stream_event`、`assistant` 文本/thinking/tool_use、`user` tool_result、`result`；验证本地恰好一个 `TurnStarted`、文本/推理增量与最终快照不重复、tool item id 对应 `tool_use_id`、输出/退出码正确、`TurnSettled` 含 usage 且只一次。
6. **错误与异常帧**：`result` 的 `is_error`、`errors`、`api_error_status` 429/529、超时/中断结果、无 result 的进程退出、非 JSON/超大行、stderr 洪水分别验证一次 `TurnFailed` 或 `TurnSettled`，文案去敏，无 panic/内存无界，晚到/重复结果被丢弃。
7. **权限矩阵（ApprovalRequired / AutoAcceptEdits / Auto / FullAccess / Plan）**：假 CLI 在对应模式下发起工具权限请求，验证 `RuntimeRequestOpened` 类型/工具名/原生 id/命令文本；在无 `respond_to_request` 前工具不得被放行。逐项验证：Accept 仅一次；AcceptForSession/AcceptAlways 仅当前进程会话；Decline+feedback 文案；Cancel 拒绝并中断；会话关闭/新会话后授权不保留；`AutoAcceptEdits` 允许编辑但仍询问 Bash；`Auto` 在设置禁用时降级为受监督；`FullAccess` 在 `disableBypassPermissionsMode`/root 拒绝时绝不提升权限；`Plan` 下普通工具等待批准且 `ExitPlanMode` 不自动 allow。
8. **审批并发与取消**：同一请求重复响应、错误 session/request 的响应、回合结算/中断/关闭后响应分别拒绝并返回 `RequestResponseFailed`；一个响应只能结算一次；挂起请求在 close/interrupt 时向假 CLI 返回 deny/cancel 并清理；超时/迟到帧不污染下一请求。
9. **结构化问题与 MCP elicitation**：`AskUserQuestion` 多问题/多选/自定义答案映射、取消/超时；MCP elicitation 的简单表单 Accept/Decline/Cancel、未知 schema/URL 模式 cancel 且不自动批准；答案错误类型不误放行。
10. **steer 与 interrupt**：活动回合中 `steer_turn` 发带新 uuid/`priority` 的用户消息；有 echo 时保持 pending→completed，无 echo/队列丢失时 cancelled/失败；回合已结束或技能路由冲突时拒绝而不新建意外回合；interrupt 发中断/关闭，挂起审批取消，超时后强制关闭进程组；旧 turn 晚到结果不能结算新 turn。
11. **进程清理与关闭**：假 CLI 启动子进程（含模拟遗留子进程），`close_session`/中断超时按进程组终止并回收；`SessionClosed` 只发一次；关闭后 stdin 不再写入，stdout/stderr 读取任务退出。
12. **MCP 传递**：`extra_mcp_servers` 与 `runtime_policy.env` 的 `CGEAR_MCP_*` 经 stdin 控制或 `0600` 文件传给假 CLI；argv/日志无 token/header；存在 managed-mcp.json 时不传 `--strict-mcp-config`；`init.mcp_servers` connected/failed/pending 状态被记录；MCP 工具调用产生工具事件并走审批。
13. **附件**：PNG/JPEG/GIF/WEBP base64 嗅探与 PDF document 块正确编码；超过大小/页数、缺失文件、相对路径逃出工作区、不可读文件在启动回合前失败；文本/未知附件保留路径提示；不因附件失败产生半开回合。
14. **设置/权限/热刷新接线**：`PUT /api/settings` 的 `claudeBin` 去空白、拒绝控制字符/前导 `-`，修改触发 `ProvidersManage` 与 FullAccess 路径管理员校验；刷新成功替换适配器、失败保留旧实例和现有活跃会话；非管理员/受限 token 拒绝；`--claude-bin` 启动覆盖和 `--allow-provider-path-refresh` 门控生效。
15. **注册与集成**：隔离服务注册默认 Claude 实例后，`GET /api/providers` 返回 `driver: "claudeAgent"`/能力/状态，模型列表可读；以 Claude 为 `modelSelection` 创建线程走现有命令/投影/审批/结算，不改变 Pi/Codex/Antigravity 行为和 Direct-IP 配对；`src/runtime` 能按描述符展示 Claude 实例和模型。
16. **持久化序列化**：`ProviderDriverKind`/`ServerSettings` 在 Rust 与 `src/contracts.ts` JSON 往返一致；`provider_sessions.driver` 写入/读回新值正常；不添加旧枚举值别名、迁移或兼容测试。

## 六、已知验收门槛与本批记录

- 上述用例中凡依赖原生 CLI 裸线协议的项（尤其 host 权限回调帧、`set_model`/`set_permission_mode`/中断/任务控制的实际 subtype、streaming delta 与完整快照去重、CLI 参数 choices）在实现前必须先用假 CLI 固件锁定；本次只读源码和 `--help`/`--version`，没有验证真实 Claude 模型、真实登录或跨机网络。
- P1 必须先通过 1–14 的适配器/服务接线验收，再跑 Pi/Codex/Antigravity 既有回归，确认共享契约和注册表变更没有破坏现有驱动和 Direct-IP 权限。
- 本批仅新增本文档。已执行 `nsh check`、定向 `nsh test src/runtime/modelCatalog.test.ts --offline`（4 项）、`node scripts/check-repo.mjs` 与 `git diff --check`，均通过；当前没有修改任何共享契约、schema、运行时、共享文档、verify、依赖或服务。
