# 移植差距与验收矩阵

> **2027-01-01 LayerFS 回合衔接与 Cargo 缓存（#490，C-Gear 自有功能）**
>
> 假 CLI 覆盖 `busy → ready`、身份变更、超时、损坏和卸载。Provider 测试核对 LayerFS 与 Git 工作树的环境差异和 Claude 子进程透传。隔离的 Linux FUSE 实测使用 LayerFS 2.0.2 和 Cargo 1.99.1，提交中观察到 `activity=committing` 和 `op.phase=publish`。在 `.lww` 引用 `.gitignore` 的情况下，仍能从分支读回 `target/` 下提交的文件。将 Cargo 输出移到挂载外并验证显式覆盖后，工作区返回 `changes=[]`，提交返回 `unchanged=true`。未对生产 Store 做清理或耗时基准测试。

> **2027-01-01 Orchestrator v2 Phase A：`orchestratorMode` 门控与 `fromSnapshot` 快照接力（#478，Part of #472）**：
>
> **已实现**：（1）契约：`crates/cgear-contracts`（`settings.rs`/`orchestration.rs`）与 `src/contracts.ts` 新增 `OrchestratorMode`（`"v1" | "v2"`，默认 `"v1"`）、`ServerSettings.orchestrator_mode`、`WorkspaceSnapshotRef`、`TaskWorkspaceSnapshot` 与 `DelegatedTaskCreate.from_snapshot`。（2）服务端门控与诊断：`PUT /api/settings` 在 `orchestratorMode == "v2"` 时校验 LayerFS 后端已注册且宿主探测就绪（否则 `400` 拒绝）；`cgear doctor` 的 `settings_config` 输出 `orchestratorMode`，`layerfs_backend` 在 `orchestratorMode=v2` 且 LayerFS 不可用时发出 `warn`。（3）内核与 MCP：`task_status` 对 LayerFS Worker 返回 `workspaceSnapshot`，单/多任务完成唤醒文本附带 `layerfsCommitId`；`delegate_task` 仅在 `v2` 动态 schema 暴露 `fromSnapshot`，运行时 fail-closed 拦截 `v1`、缺少 LayerFS 后端、`isolation: "shared"`、`workspaceBackend: "git-worktree"`、`targetThreadId`、跨项目、跨 Topic/lineage 与未记录提交，通过 `prepare_child_from_parent_for` 挂载新 Worker 并对 `clientRequestId` 做冲突校验。（4）Settings UI：`LayerfsSettingsSection.tsx` 新增每环境 `Orchestrator mode` 控制（LayerFS 不可用或 All Machines 下禁用 `v2`），经 `enqueueSingleEnvironmentSettingsSave` 保存。
>
> **验证**：见本 PR 检查记录（`workspace_and_peer_state`、`settings_mcp_scheduler`、`settingsSaveHelpers.test.ts`、`layerfsWorkspaceLogic.test.ts`、`nsh check`、`node scripts/check-repo.mjs`、`cargo check --offline --workspace --tests`）。真实宿主机 `layerfs` 守护进程端到端 `fromSnapshot` 实测仍待后续。

> **2027-01-01 Side-Chat 可选 COW 沙箱工作区模式（LayerFS，#470）**：
>
> **已实现**：（1）后端：`ThreadFork` 在 `side_chat: true` 且显式 `workspace_mode: Worktree` + `workspace_backend: Layerfs` 时准备独立 `workspace_handle` 的 LayerFS 隔离工作区（父线程为 LayerFS 时走 `resolve_layerfs_parent_fork`，否则预热项目并从基线分支）；默认 `workspace_mode: None` / `Shared` 保持 100% 既有共享行为，`side_chat: true` + `workspace_mode: None|Shared` + `workspace_backend: Layerfs` 继续 fail-closed 拒绝。（2）清理：`ThreadArchive` 保留沙箱工作区；`ThreadDelete` 仅对不与父线程共享 `root_path`/`workspace_handle` 且不再被任何线程引用的隔离 LayerFS Side-Chat 调用 `remove_worktree`。（3）UI：`layerfsWorkspaceLogic.ts` 新增 `buildSideChatForkOptions`、`isLayerfsSideChatSandbox`（对比父子 `workspaceHandle` 避免将共享父 LayerFS 工作区的普通 Side-Chat 误标为沙箱）与 `SIDE_CHAT_SANDBOX_BADGE_LABEL`；`useSideChat.ts` 支持可选 `sandbox`；`RightPanel.tsx` 在 LayerFS 可用且线程关联项目时展示 `New side chat (Sandbox · LayerFS)` 菜单项；`SubagentsTab.tsx` 的 `SideThreadPane` 为独立沙箱显示 `Sandbox · LayerFS` 徽章并复用 `LayerfsWorkspaceActions`（`compact` + `hideBadge`）提供一键 `Remount` 与 `Export Git Branch`。
>
> **验证**：`crates/cgear-core/tests/workspace_and_peer_state.rs`（`side_chat_default_inherits_parent_workspace_and_never_removes_parent_mount`、`side_chat_cow_sandbox_from_layerfs_parent_isolates_and_cleans_up_on_delete`、`side_chat_cow_sandbox_from_shared_parent_prepares_from_project_base`）、`src/ui/layerfsWorkspaceLogic.test.ts`、`nsh check`、`node scripts/check-repo.mjs` 与 `cargo check --offline --workspace --tests`。真实宿主机 `layerfs` 守护进程端到端 UI 实测仍待后续。

> **2027-01-01 Timeline 按回合时间旅行分叉（`layerfs_commit_id`，关联 #471；注意任务指令编号误写为 #470）**：
>
> **已实现**：`CheckpointRecord` 新增可选 `layerfs_commit_id`（TS `layerfsCommitId`）并在 `list_checkpoints` / `list_recent_checkpoints` / `get_checkpoint` 查询中透出；`ProjectionStore::get_run_layerfs_commit` 按 `(thread_id, run_id)` 解析回合边界 LayerFS 快照提交。`Orchestrator` 的 `ThreadFork` 在源线程为 `Layerfs` 且 `side_chat: false` 时自动继承隔离后端（即使请求省略 `workspaceBackend`/`workspaceMode`），并按 `up_to_run_id` 精确传入对应回合的 `layerfs_commit_id`（无快照时回退至父线程 `last_commit_id`/`base_layerfs_commit`），同时截断新线程运行/消息至该回合并保持源线程与快照不变。Timeline `Fork from here` 按钮在存在 `layerfsCommitId` 时展示 LayerFS 快照提示与短提交徽章，并在请求中显式传入 `workspaceMode: "worktree"` 与 `workspaceBackend: "layerfs"`。
>
> **验证**：`crates/cgear-core/tests/workspace_and_peer_state.rs`（`thread_fork_at_turn_uses_historical_layerfs_commit_and_truncates_history`、`thread_fork_at_turn_without_layerfs_commit_falls_back_to_parent_commit`）、`src/ui/layerfsWorkspaceLogic.test.ts`（`resolveForkTurnActionMeta` / `buildForkThreadOptions`）。真实宿主机 `layerfs` 守护进程端到端时间旅行 UI 实测仍待后续。

> **2027-01-01 统一 per-provider 配置模型与可展开卡片 UI（#468）**：
>
> **已实现**：（1）`crates/cgear-contracts/src/settings.rs` 与 `src/contracts.ts` 直接以 `ServerSettings.providers: BTreeMap<String, ProviderSettingsEntry>`（含 `driver`、`enabled`、`displayName`、`command`、`args`、只写脱敏 `env`、`defaultModel`、`options.geminiDir`）替换扁平 `pi_bin`/`codex_bin`/`agy_bin`/`agy_gemini_dir` 与独立 `acp_agents` / `AcpAgentConfig`（无旧版兼容 shim）。（2）内置 provider 适配器（`cgear-provider-pi`、`cgear-provider-codex`、`cgear-provider-antigravity`、`cgear-provider-claude`）支持可选 `extra_args` / `env` 注入并阻止覆盖 C-Gear 内部 `CGEAR_*` 环境变量；`ConfiguredProviderRebuilder` 与 `AcpRegistry` 在同一把锁下按单调修订号协调内置与自定义 ACP 的 `enabled` 开关与配置，同时保留 `--allow-provider-path-refresh` + `--max-permission full-access` 安全边界。（3）`GET /api/settings` 对所有 provider 省略脱敏 `env`，`PUT /api/settings` 对省略的 `env` 保留原值、对显式 `{}` 清空；`cgear doctor` 读取 `ServerSettings.providers`，跳过禁用项告警并脱敏全部 `env`。（4）`src/ui/settings/ProvidersSection.tsx`、`ProviderCard.tsx` 与 `providerSettingsHelpers.ts` 将内置与自定义 ACP 实例合并为单一可展开卡片列表 + `+ Add Provider` 弹窗，移除旧版扁平路径卡片与 `AcpAgentsSection.tsx`/`acpAgentsHelpers.ts`。

> **2027-01-01 通用 ACP Agents Settings 管理 UI 与 `cgear doctor` 检查（#467）**：
>
> **已实现**：（1）`src/ui/settings/AcpAgentsSection.tsx`（挂载于 `ProvidersSection.tsx`）与纯逻辑模块 `src/ui/settings/acpAgentsHelpers.ts`，提供单机作用域下的 `acpAgents` 列表（含按 `instanceId` 匹配的实时注册状态徽章）、新增/编辑/启停/删除、`--allow-provider-path-refresh` + `--max-permission full-access` 宿主策略提示，以及严格对齐后端的只写 `env` 语义（编辑默认 `Keep existing` 省略 `env`，可选 `Replace` 或 `Clear` 发送对象/`{}`）；经 `enqueueSingleEnvironmentSettingsSave` 串行保存并在作用域切换时丢弃过期回调。（2）`crates/cgear-server/src/cli/doctor.rs` 在 `ServerSettings.acp_agents` 非空时报告 `acp_agents` 检查（逐项输出 `instanceId`、`displayName`、`command`、`enabled`、`found`、`resolvedPath`，绝不输出 `env` 键值），仅启用项缺失二进制时发出 `warn`。（3）单元测试见 `src/ui/settings/acpAgentsHelpers.test.ts`、`crates/cgear-server/src/cli/doctor.rs` 与集成测试 `crates/cgear-server/tests/cli_headless.rs::doctor_json_reports_acp_agents_availability_and_redacts_env`。

> **2027-01-01 可选 LayerFS 多智能体执行工作区后端与 Phase 4A UI（#432，C-Gear 增强）**：
>
> **已实现**：（1）后端（Phase 1–3B 与 PR #449，已合入 `origin/main` `5abe058a`）：`WorkspaceBackendRouter`、`GitWorktreeBackend`（默认）与可选 `LayerfsBackend`（要求 `>= 2.0.2`，`workspace unmount` 不带 `--discard`/`--force`）；支持递归 Lead→Worker `--at <commit>` fork、强制 `--caller` 来源追踪、忽略产物限定 `/.lww`、回合边界提交、`clean project init` 与非破坏性 Base Refresh、fail-closed 挂载校验与 `cgear doctor` 探测；新增 HTTP 接口 `GET /api/workspace/backends`、`POST /api/threads/{id}/workspace/remount`、`POST /api/projects/{id}/layerfs/refresh-base`、`POST /api/threads/{id}/workspace/export-git-branch`（Git 原生导出，不调用 `layerfs branch merge`）与 `GET /api/threads/{id}/workspace/provenance`。（2）客户端与 UI（Phase 4A）：`rpcClient.ts`/`registry.ts` 接入全部 5 个接口（`remountThreadWorkspace` 同步刷新本地 `environmentStore` 工作区绑定）；新增 `LayerfsSettingsSection.tsx`（探测状态、可用时启用 `LayerFS` 默认后端选择、按单机保存的可选 `layerfsBin`/`layerfsRoot` 及重启生效提示、按项目 Refresh Base）、`LayerfsWorkspaceActions.tsx` 与 `layerfsWorkspaceLogic.ts`（`LayerFS` 徽章、分支/父分支/短提交摘要、一键 Remount、Export Git Branch、以及面向 `workspace_mount_unavailable`/`workspace_mount_broken`/`workspace_capacity_exceeded` 的恢复横幅，明确不回退宿主机检出），并接入 `GeneralSection`、`SettingsPage`、`BranchToolbar`、`ThreadDetailsPanel` 与 `Timeline`。性能基准见 [docs/t3/layerfs-benchmark.md](layerfs-benchmark.md)（PR #447）。
>
> **验证**：见本 PR 检查记录（`node scripts/check-repo.mjs`、`nsh check`、`nsh test` 含 `layerfsWorkspaceLogic.test.ts` 与 `layerfsWorkspace.test.tsx`）。真实宿主机 `layerfs` 守护进程端到端 UI 实测与 `StoreKind::Postgres` 多机共享存储仍待后续。

> **2026-12-31 用户消息气泡长无断行文本纵向溢出修复与 NSH/Taffy `fit-content` 限制（#335，DELAY）**：
>
> **根因**：`nsh-shadcn` 0.1.9 的 `Bubble`（`src/ui/chat/bubble.rs`，`w-fit max-w-[80%] flex-col`）与 `BubbleContent`（`w-fit max-w-full`）形成嵌套 `w-fit`。在 **NSH 0.12.0 (`7b4d3a7`)** 内置的 `taffy-0.16.1/src/compute/flexbox.rs:2030-2055`（`determine_hypothetical_cross_size`）中，当交叉轴 `size` 为 `Dimension::fit_content()` 时，`resolve_sizing_keyword` 返回父容器未裁剪的 `cross_stretch_size`，覆盖了第 2030–2035 行已按 `max-w-[80%]` / `max-w-full` 裁剪过的 `child_available_cross`；同时 `nsh-core-0.12.0/src/core/text_measure.rs:1352-1366,1645-1668` 的 `fit_content_width` 仅读取 `<Text>` 自身 `max_size.width` 而未继承祖先上限，导致超长无断行文本（如连续全角 `！` 或长 ASCII 串，尤其搭配 `AssistantCitationEmbed`）在 `ComputeSize` 阶段按单行高度测算，`PerformLayout` 阶段再按 80% 宽度折成多行，溢出压住 `MessageFooter` 与下一条时间线项。
>
> **DELAY**：NSH 0.12.0 (`7b4d3a7`) / `taffy-0.16.1` 在 `flex-col` 中嵌套 `w-fit` + `max-w-[80%]` + 无断行折行文本时的交叉轴高度测算缺陷。**复现**：在 780px 或 390px 宽度 `Message` / `MessageContent` 内使用 `<Bubble>` + `<BubbleContent>` 渲染 250 个连续 `！` 或 `"NEVER".repeat(80)`（纯文本或置于 `AssistantCitationEmbed` 评论中），`<BubbleContent>` 会向下溢出覆盖 `MessageFooter`（约 64–110px）。**建议框架修复**：`taffy::compute::flexbox::determine_hypothetical_cross_size` 解析交叉轴 `Dimension::fit_content()` 时保留 `transferred_min_cross`/`transferred_max_cross` 裁剪（或在 `nsh-core` 中向 `fit_content_width` 传递祖先 `max_size.width` 约束）。框架升级并修复后可复测恢复 `UserMessageRow` 的 `<Bubble>` + `<BubbleContent>` 封装（保留 `src/ui/userMessageBubble.test.tsx`）。
>
> **临时修复**：`src/ui/Timeline.tsx` 的 `UserMessageRow` 移除冗余嵌套 `w-fit` 的 `<Bubble>` + `<BubbleContent>`，改为单一 `<View class="self-end max-w-[80%] min-w-0 overflow-hidden ...">`，在 Clean 与 C-Gear 主题下保持完全一致的对齐、内边距、圆角/切角与短消息紧凑宽度（`"ok"` 不拉伸）。已验证（NSH 0.12.0 无头）：`src/ui/userMessageBubble.test.tsx`（真实 `Timeline` 渲染，覆盖 780px/390px × Clean/C-Gear × 引用长评论/引用+长正文/纯长无断行文本/短 `"ok"` 边界断言）。未验证：真实浏览器与原生桌面端渲染。

> **2026-12-31 Antigravity 缺失 CLI 时不再误报 Ready（#392）**：`crates/cgear-provider-antigravity/src/adapter.rs` 的 `AntigravityProviderAdapter::list_models` 在 `AcpRpcConnection::spawn` 失败时不再静默回退到 `default_model_catalog()`，而是返回 `ProviderAdapterError::SessionOpenFailed`；`crates/cgear-provider-antigravity/src/rpc.rs` 对 `ErrorKind::NotFound` 给出明确文案（`Antigravity CLI (\`<cmd>\`) is not installed or not on PATH: ...`），使 `ProviderRegistry` 正确标记为非 `Ready` 错误状态且不返回占位模型。仅在 `agy` 正常启动并响应空模型列表（或非认证的 ACP 响应错误）时保留 `antigravity-default` 回退。验证：`cargo test --offline -p cgear-provider-antigravity -- --test-threads=1`、`cargo test --offline -p cgear-server --lib provider -- --test-threads=1`、`node scripts/check-repo.mjs`。

> **2026-12-31 Antigravity 默认登录态复用与未登录显式报错**：`crates/cgear-provider-antigravity/src/rpc.rs` 的 `build_antigravity_acp_spawn_options` 仅在显式配置 `gemini_dir`（`--agy-gemini-dir` / `CGEAR_AGY_GEMINI_DIR` / `settings.agy_gemini_dir`）时附加 `--gemini-dir <dir> --app-data-dir antigravity-acp`；未配置时直接运行 `agy acp`，复用本机默认 `agy` 登录态，避免切到未登录的 `~/.gemini/antigravity-acp` 导致模型列表回退为单一占位项。同时 `AntigravityProviderAdapter::list_models` 对 ACP 返回的认证错误（如 `-32000 Authentication required`）改为返回 `ProviderAdapterError::SessionOpenFailed`，由服务端以 `ProviderStatus::Error` 透出给 UI 而非静默回退到 `default_model_catalog()`。验证：`cargo test --offline -p cgear-provider-antigravity -- --test-threads=1`、`node scripts/check-repo.mjs`。

> **2026-12-30 Web 端跨主机直接配对 CORS（C-Gear 特有，扩展 12-29 Peer Link CORS）**：任何跨源 Web 客户端（例如主机 A 托管的 Web UI 配对主机 B 的独立 Server）现可直接使用一次性配对码通过 `POST /api/pairing/exchange` 配对，无需预先建立 Peer Link 或额外配置来源白名单。`crates/cgear-server/src/cors.rs` 对 `POST /api/pairing/exchange`（及其 `OPTIONS` 预检，含 `Access-Control-Request-Private-Network`）放行任意规范化 `http(s)` 来源（仍不发 `Allow-Credentials`、不用通配符）；`post_pairing_exchange` 在明文与 E2E 加密两条路径校验一次性码并签发会话成功后，将跨源 `Origin` 与新 `session_id` 一并记入 `trusted_web_origins`（替代原 `peer_link_web_origins`，同时覆盖 Peer Link 担保与直接配对会话）。配对失败不登记来源；撤销或过期该会话后立即停止对该来源放行。验证：`cargo test --offline -p cgear-server --test peer_client_pairing -- --test-threads=1`（含新增 `direct_cross_origin_pairing_trusts_origin_while_session_is_active`，覆盖未配对阻断、错码不授信、明文与 E2E 配对授信、异端口/他源阻断及撤销失效）、`cargo test --offline -p cgear-server --lib cors -- --test-threads=1`、`node scripts/check-repo.mjs`。

> **2026-12-30 移除 `topic_scratch` 伪项目（#257，PR 2 of 2）**：彻底删除 `ProjectKind`、`projects.project_kind`、`topics.scratch_project_id`、`TopicCreate.scratch_project_id`、`topic_scratch_private`、`TopicScratchReadResolution`、`require_user_project`、`topic_scratch_root` 与 5 条 legacy SQLite 触发器。启动迁移以事务方式删除遗留 `topic_scratch` 行、重建 `projects`/`topics`/`threads`/`scheduled_tasks` 并通过 `PRAGMA foreign_key_check` 后提交。`files/raw` 现以 `UnboundLeadRasterOnly` 支持 0 绑定项目 Lead 读取安全本地绝对路径栅格图片，相对路径返回 `409 topic_no_bound_project`。下文早期记录保留作历史依据。

> **2026-12-29 Kubai Icons Web/HiDPI 缩放修复与 NSH Web `CanvasOp::SetTransform` 限制（#227，关联 PR #221）**：
>
> **根因**：`nsh-core` 0.11.1（`src/canvas.rs`）规定 `CanvasOp::SetTransform` 为视图相对坐标（Linux 乘以 `self.base`，iOS 独立维护 `self.state.ctm`），但 **NSH Web 0.11.1**（`nsh-platform-web-0.11.1/src/canvas.rs:213` + `~/.nsh/runtime/web/nsh.js:8549-8552,8653-8655`）在设置 `cx.setTransform(ratio, 0, 0, ratio, 0, 0)` 后，`replayCanvas` 直接调用 HTML5 `cx.setTransform(...args)` 覆盖了 DPR 与缩放基础矩阵（离屏 `renderCanvas` 同样受影响）。`vendor/kubai-icons-nsh/src/draw.rs` 的 `Building::place` 使用 `CanvasOp::SetTransform`，导致 2x Retina 屏上所有 Kubai 图标缩小为 0.5x 并贴在左上角（3x 为 0.33x）。
>
> **DELAY**：NSH 0.11.1 Web 端 `replayCanvas` 对 `setTransform` 未左乘 `ratio` 基础矩阵。**影响范围**：任何直接发出 `CanvasOp::SetTransform` 的 NSH Web canvas 绘图。**建议框架修复**：`nsh.js` 的 `replayCanvas` 在执行 `setTransform` 时改为基于 `(ratio, 0, 0, ratio, 0, 0)` 左乘目标矩阵（或在 `nsh-platform-web` 中保留/注入基础 DPR 变换）。框架修复发布并升级后可复测 `vendor/kubai-icons-nsh` 移除补丁。
>
> **临时修复**：在 `vendor/kubai-icons-nsh/src/draw.rs` 中将 `CanvasOp::SetTransform` 改为跨 `save()`/`restore()` 栈追踪的相对 `CanvasOp::Transform(delta)`（`current.inverse().then(target)`，按 `f32` 量化追踪实际 CTM 并安全包裹奇异矩阵），兼容 Web `dpr = 1/2/3`、缩放与原生平台。

> **2026-12-29 安全静态 SVG 预览与 Topic Lead 视觉输出（#199，C-Gear 增强）**：
>
> **已实现**：（1）`src/ui/markdownExtensionsLogic.ts` 新增 `sanitizeStaticSvg`：剔除 `DOCTYPE`/`ENTITY`、主动/嵌入标签（`<script>`、`<foreignObject>`、`<iframe/frame/frameset/object/embed/applet/portal/image/audio/video/source/track/form/input/button/select/textarea/link/meta/base/handler>` 及 SMIL 动画标签）、`on*` 事件与危险属性、非片段 `href`/`xlink:href`、CSS 注释/转义绕过与 `@import`/`@font-face`/`image-set`/`url(...)` 外链；对含 `<`/`&` 的安全 `<style>` 自动包裹 CDATA，从 `viewBox` 推断缺失宽高并编码为 `data:image/svg+xml;charset=utf-8,...`。（2）`src/ui/MarkdownExtensions.tsx` 的 `MarkdownCodeBlock` 支持静态 SVG 默认预览 + Preview/Source 切换、`onError` 自动回退源码及剥离告警。（3）`crates/cgear-server/src/workspace_api.rs` 允许 `topic_scratch`（Topic Lead）线程经 `/api/threads/{id}/files/raw` 只读访问安全本地绝对路径栅格图片（`png/jpg/jpeg/jfif/webp/gif/avif/bmp/ico`，例如 Provider artifact 目录）；相对路径仍报 `topic_scratch_private`，非图片、敏感目录（`secrets`/`.ssh`/`.gnupg`/`.aws`/`.env`/`auth.json`）、`ServerInternalPaths` 与符号链接绕过一律 403。（4）`crates/cgear-server/src/mcp.rs` 将 `cgear_attachment_prepare_upload`、`cgear_attachment_discard`、`cgear_thread_send_attachments`、`html_preview`、`html_render` 加入 `TOPIC_LEAD_ALLOWED_TOOLS`（`filePath` 读取仍受 `resolve_workspace_root_for_mcp` 保护，禁止读 `topic_scratch`）。
>
> **已验证**：`node scripts/check-repo.mjs`（9/9）、`nsh check`、`nsh test`（`markdownExtensionsLogic.test.ts`、`attachmentMedia.test.ts`、`htmlRenderCards.test.ts`、`topicLeadUi.test.tsx` 25/25）、`cargo test --offline -p cgear-server --test topic_http_and_scratch_guard -- --test-threads=1`（2/2）、`--test mcp_attachments_and_html`（3/3）、`--test topic_mcp_boundaries`（2/2）；只读核查 `~/.nsh/runtime/web/nsh.js` 确认 NSH Web 端原生使用 `data:image/svg+xml` 驱动 `<img>`。
>
> **未验证**：真实浏览器/原生桌面端对内联 SVG 预览切换与 Topic Lead 本地生成图片的端到端渲染。

> **2026-12-28 时间线阅读位置与展开状态（#161，C-Gear 增强；本次未做 T3 对照）**：
>
> **已实现**：按「环境 + 线程 + 主视图/嵌入视图」在 `Timeline` 组件外保存阅读状态（`src/ui/timelineReadingState.ts`，仅内存，LRU 上限 100，不跨重载）：是否在底部、视口顶部行首个条目 ID 与行内偏移（NSH `ListRef.measureScrollPosition` / `scrollToIndex({ viewOffset })`）、工具组与委派通知展开状态（工具组按条目 ID 记录，加载更早消息导致行键变化后仍保持展开）。线程被服务端移除或环境被遗忘时清理。离开时在底部则回到底部并继续跟随；离开时在中间则恢复原位置，沿用现有「Jump to latest」按钮。指定条目、引用、深链接和用户主动操作优先于保存位置。锚点不在已加载范围内时一次性回退到底部，不自动翻页、不重试；恢复后 4 秒内若新快照丢掉锚点也回退一次。切换线程后、恢复完成前到达的滚动事件不写入状态。搜索状态仍在切换时重置。若更早条目并入锚点所在行，行内偏移作废，定位到该行顶部。
>
> **已验证（无头 NSH 0.11.0）**：`nsh check`、`node scripts/check-repo.mjs`；纯逻辑测试 `timelineReadingState.test.ts`、`timelineListRows.test.ts`；渲染测试 `timelineReadingState.test.tsx`（真实 `Timeline` 与无头滚动：A→B→A 位置和展开恢复、卸载后重挂载、离开期间新内容与跳到底部、底部跟随、指定目标优先、恢复前的滚动事件）。
>
> **未验证**：真实浏览器、原生桌面窗口和移动端的滚动行为；经 Needs You、PR、Issues、Topic Overview 页面往返（仅以同等的组件卸载/重挂载覆盖）；分页加载后的快照替换回退、侧边对话嵌入视图的渲染行为（仅纯逻辑覆盖）。

> **2026-12-29 扩展密钥与遮罩输入（#215，对照 T3 Code `ac5b1a90`）**：（1）`UserInputQuestion.isSecret` 补齐共享契约（`crates/cgear-contracts/src/orchestration.rs` 与 `src/contracts.ts`），Codex `parse_user_input_questions` 保留 `isSecret`，`ApprovalBar` 对 `isSecret: true` 渲染 `<BaseInput masked={!revealed()} />` + 显隐切换、保留首尾空格、提交/卸载即清草稿且失败时不写入重试状态；`Orchestrator` 在 `RuntimeRequestRespond` 落库前将密文答案替换为 `"[REDACTED]"`（覆盖 `runtime_requests.answers_json`、`payload_json`、`turn_items`、`events`、`effect_outbox` 与投影），原值仅经带 TTL 清理的 `Zeroizing<String>` 在内存中一次性交付 `EffectWorker` -> `adapter.respond_to_request`（会话缺失/替换时立即丢弃）；（2）`request_secret` 新增最多 8 项的多字段 `fields`（仅限 `delivery="file"`，支持每字段 `secret`/`optional`，返回 `files` 映射并省略空可选字段）、按 `(threadId, runId, sessionEpoch, clientRequestId)` 的幂等去重（并发重试等待同一请求，`inline` 回放不缓存明文）、单次不透明 `delivery="secret_ref"` 句柄（TTL 自动过期、原子消费、供服务端内部消费者使用、暂不作为其他 MCP 工具参数；Topic 会话允许而 `inline` 继续禁用）以及 `POST /api/secrets/ephemeral-file`（`0600` 临时文件直存）；`SecretRequestCard` 支持多字段表单、`PastedSecretChips` 支持临时文件直存与向待处理单字段请求一键填入；（3）新增 `crates/cgear-server/src/secret_exec.rs`（`EphemeralAskpass` + `run_command_with_secret`）支持 `SUDO_ASKPASS`/stdin/单环境变量一次性注入、输出脱敏与 RAII 覆零删除（早退与取消亦清理），后台 Git/VCS 保持 `GIT_ASKPASS=""`、`SSH_ASKPASS=""`、`SSH_ASKPASS_REQUIRE="never"`（已加单测），并在 `build_orchestration_instructions` 中补充 `request_secret` / `secret_ref` / `sudo -S -p '' <cmd> < "$file"` 指导。验证见 PR。

> **2026-12-29 Web 端跨主机直连的 CORS（#128 遗留，C-Gear 特有：T3 Code 经 T3 Connect 中转，不存在此直连场景）**：A 提供的 Web 客户端此前无法直接调用 B（B 不发 CORS 头、预检返回 405），「Connect to act」显示「Can't reach this host」。现由 Peer Link 为来源担保：浏览器经 A 请求一次性码时，A 把请求的 `Origin`（经 `/api/e2e` 隧道时取外层 `Origin`，覆盖内层同名头）作为 `webOrigin` 随 `POST /api/peer/client-pairing` 交给 B；B 仅在签发码成功后把它记入 `peer_link_web_origins`（按 Link 会话），此后只对仍有效（未撤销、未过期）的 Link 担保过的来源回应 `/api/*` 的 CORS（`crates/cgear-server/src/cors.rs`）：回显该来源、`Vary: Origin`，方法限 `GET, POST, PUT, DELETE`，请求头限 `authorization, content-type, accept`，从不发 `Allow-Credentials`、从不用通配符；同源请求与无 `Origin` 的原生客户端不受影响。A 只转发浏览器能从 A 自身页面或 A 已信任来源发出的 `Origin`，因此 B 信任的来源不会超出 A 已信任的范围。客户端顺序调整为：复用直连 → 经 Link 取码（同时担保来源）→ 探测 B → 配对；不可达时码在 60 秒内自然失效。未覆盖：A 的 Web 客户端对 B 的手动配对（无 Link 担保，仍被浏览器拦截），运维可配置的来源白名单留待后续。验证：`cargo test --offline -p cgear-server --test peer_client_pairing`（新增担保前无 CORS、原生客户端不担保、担保后预检 204 与错误响应也带头、其他来源与同主机异端口仍被拒、撤销 Link 后失效）、`--test e2e_transport`、`--lib e2e cors`、`nsh check`、`nsh test`（580 项通过）；浏览器实测（无代理，A `127.0.0.1:17401`、B `127.0.0.1:17402`，浏览器仅配对 A）：Needs You 打开 B 的只读视图 → Connect to act → B 新增 `c-gear (web)` 会话、记录来源 `http://127.0.0.1:17401`、无反向 Link → Approve 后 B 请求 `approved/accept`、A 无请求；页内 `fetch` B 成功；`http://evil.test` 无 CORS 头；删除 Link 后 B 对该来源的预检恢复 405。

> **2026-12-28 远程 Worker 只读查看与「连接后操作」（#128，对照 T3 Code `ac5b1a90` 的 `docs/user/remote-access.md#L103-L116`、`apps/web/src/state/linkedThreadView.ts#L236-L303`、`docs/internals/04_environment-auth.md#L141-L145`）**：Needs You 中执行于 B 的请求经 A 的 Peer Link 在主聊天区只读打开（`RemoteThreadView.tsx`，标注「Runs on B · viewed through A」，`Timeline` 的 `remoteDetail` 模式禁用文件、附件、分叉与历史分页），底栏提供 **Connect to act**。连接顺序（`src/runtime/linkedEnvironmentConnect.ts`）：复用已有直连 → 本机探测 B 可达与身份 → 若 A → B 为 Full access、调用者在 A 有 `access:write`，经 `POST /api/peer-links/{id}/client-pairing`（A）与 `POST /api/peer/client-pairing`（B，仅 peer-link 会话、需 Full access 且 B 设置 `allowPeerClientPairing`，默认开）取得 60 秒一次性码，范围为调用者在 A 的 scopes 与模式和 B 上限的交集 → 否则打开预填 B 地址的手动配对。区分不可达、需配对码与 Link 撤销；配对成功后定位原 Worker 与原请求，用户已切走则不抢焦点，不自动审批。与 T3 的差异：只读视图放在主聊天区而非右栏，以保留 Topic 两栏布局并适配手机。安全修正：Peer Link 会话（`deviceType=peer-server`）不再持有 `access:read`/`access:write`（读取时收窄，既有 Link 立即生效），仅可撤销自身会话。验证：`cargo test --offline -p cgear-server --test peer_client_pairing`（双隔离实例 4 项：仅配对 A、受限 Link、B 策略关闭、B 不可达、Link 撤销、普通 Agent 的 MCP 令牌被拒、无反向 Link、码单次有效、授权不超过调用者）与 `nsh check`。另一设备抢先处理与已配对 A+B 复用由 `linkedEnvironmentConnect.test.ts` 与视图逻辑覆盖；浏览器实测待补。（2026-12-29 更正：Web 端经 Link 的完整流程已在无代理条件下实测，见上条 CORS 记录；连接顺序已改为先取码再探测。）
> **2026-12-28 统一位置与前进后退（#157，对照 T3 Code `739704f1` 的 `apps/web/src/navigationHistory.ts`，C-Gear 扩展）**：新增 `WorkspaceLocation`（主页面、环境/项目/线程、Topic 视图、Needs You Topic 筛选），由 `ClientRegistry.navigate()` 一次更新并写入一条历史；侧栏、命令面板、Vim、Needs You、All Topics、Topic Overview、PR/Issues 页面改走该入口，移除 `pendingTopicViewTarget`。仅选择线程时保留当前页面并把 Topic 视图重置为 Chat；离开 Needs You 时清除筛选，筛选只保存在历史条目中。非 Chat 页面的条目在线程或项目被删除后仍可回到，Chat 条目照旧跳过。右侧面板标签与定位目标暂不写入位置（见 #158）。已验证：Bun 运行 `src/runtime/navigationHistory.test.ts` 的纯逻辑测试（5 项）；用 NSH 类型桩做 `tsc` 对比，无新增类型错误。未验证：`nsh check && nsh test`（含 `rpcClient.test.ts` 新增的 Registry 页面历史断言）及浏览器实测，当前 orb 未安装 NSH。

> **2026-12-28 Files 视图状态保留（#159，C-Gear 增强，未对照 T3 Code）**：`RightPanel` 只挂载当前标签，切换标签、关闭面板或在内嵌与浮层间切换都会卸载 `FilesTab`。新增 `src/ui/filesViewState.ts`，在组件外按「环境 + 线程」保存目录展开、树选中项、搜索词、模式、筛选与大小写/整词/正则选项、是否显示结果、高亮项（行键加序号）、分组折叠和已展开的匹配数量；最多 32 条，按最近保存淘汰，忘记环境时清除，回到默认状态时删除该条。卸载和切换线程时保存，重新挂载时恢复意图并重新拉取目录与结果，不缓存旧数据；已删除的目录在恢复时静默收起，不显示错误。重跑的搜索按行键找回高亮项，找不到时按序号截断，并滚动到该行。仅保存在内存，刷新页面后不保留；文件草稿与选区仍走原有 `filesSelection.ts` 存储。同类排查（只读代码核对）：Changes 的范围、空白、并排/换行、隐藏测试文件、展开文件、文件树筛选与折叠、窗格尺寸和提交信息均为局部 signal，切换后丢失（审阅草稿已由 `reviewSession.ts` 保存）；Pull Request 的主标签和时间线排序，以及 Code 标签的筛选、并排、展开与文件树状态同样丢失（已读文件已持久化）；Preview 的视口已按线程持久化，地址栏输入与前进后退历史丢失；Terminal 会话在服务端保留，重新挂载后选中第一个会话而非之前的会话。以上留作后续议题。已验证：`filesViewState.test.ts`（环境与线程隔离、忘记环境、默认状态删除、上限淘汰，4 项，经 Bun 替身运行）、`node scripts/check-repo.mjs`，以及以 NSH 模块桩运行的 `tsc` 未新增类型错误。当前环境无 NSH CLI，`nsh check`、`nsh test`、Web UI 打包和 Chromium 实机切换验证待补。2026-12-28 更正：原实现在线程切换时关闭面板（或切换内嵌/浮层）会把 A 线程的展开目录存到 B 线程下。面板卸载前 `FilesTab` 已收到 B 线程并清空 `expandedDirs`，卸载清理读取的 `expandedDirList` computed 仍是旧值。现改为保存时直接读 signal。已验证：`nsh check`、`nsh test`（579 项）、Web UI 打包，以及隔离 `cgear-server` + Chromium 11 项检查（Files → Changes → Files、关闭再打开、浮层往返、线程隔离、已删除目录、无控制台错误）。

> **2026-12-27 侧栏会话活动指示（#127，对照 T3 Code `ac5b1a90` 的 `apps/web/src/components/sidebar/SidebarThreadRow.tsx` 右侧状态槽位，C-Gear 增强）**：普通侧栏会话行在 `running` 态下默认以原生 NSH 紧凑单色旋转外圈 + 稳定内图标（`ThreadActivityIndicator`，18×18px）替代原呼吸态 `sparkles` + `"Running"` 文案；不新增设置开关、不扩大至 Topic 或子代理行，也不改变调度逻辑。共享契约 `ThreadShell` 新增可选枚举 `activeActivity` / `active_activity`（`terminal`、`python`、`cargo`、`git`、`node`、`read`、`edit`、`search`、`web`、`mcp`、`thinking`、`tool`），无新 DB 列，不向侧栏传输任何命令参数、路径或输出。`cgear-core/src/activity.rs` 提供统一轻量静态命令分类器（有界引号感知分词 + 最多 3 层 `bash`/`sh`/`zsh -c/-lc` 解包、忽略环境变量/`cd`/`export`/`source`/`mkdir` 等准备步骤与 `&&` 前的横幅 `echo`、首个可识别主工具链优先如 `cargo test | tail` 仍为 `cargo`、`rg`/`grep`/`find` 复用 `search`、`cat`/`head`/`tail` 复用 `read`、Codex `fileChange` 映射 `edit`，防止 `echo "cargo test"`/`grep python`/`ls | grep cargo`/`command -v cargo` 误判，未知工具降级为 `tool`，无活跃工具时为空圈）。前端 `src/ui/icons.tsx` 新增单色 `python`、`cargo`（立方体）、`node`（六边形 N）、`globe`、`plug` 图标，`git` 复用 `gitBranch`；`threadActivity.ts` 提供 800ms 最短展示时间与快速切换合并防抖、停止即刻清除、`List` 回收按 `threadId` 重置、`role="status"` 与可读 `accessibilityLabel`，外圈连续旋转并尊重 `reduceMotion()`。验证结果：`cgear-core`（活动分类单测 3 项 + `thread_activity` 集成测试 1 项）、`node scripts/check-repo.mjs`、`nsh check`、`nsh test`（`threadActivity.test.ts` + `iconMotion.test.ts` 9 项）与 Web UI 打包已通过；隔离 `cgear-server` + 合成 Pi (`--mode rpc`) + Chromium（CDP 无头）12/12 通过（覆盖空圈→长命令 Cargo 含环境变量与管道→`zsh -lc` Git→`sh -c` Node/JS→Python→`echo "cargo test"` 保持终端 `>_`→降级工具→800ms 突发防抖落定 Search→减少动态效果静止→深色模式 Cargo→停止清除→无密钥泄露/无控制台错误，证据 `.agents/skills/verify/.evidence/sidebar-activity-2026-12-27T15-47-41-091Z`，含截图与 `activity-demo.mp4`/`.gif`）。原生桌面窗口与真实 Provider 会话待测。

> **2026-12-27 Topic 历史读取（#122，C-Gear 特有功能，无 T3 对照）**：`cgear_topic_thread_read` 原先只在最新 500 条原始条目内过滤和分页，现改为按位置游标的有界分页，可检索完整历史，并支持 `before`/`after` 相邻读取。复审后补齐按 JSON 转义成本截断、载荷上限和严格参数校验（语义见 [topic-lead.md](../topic-lead.md) §5.4）。已验证：`cargo test --offline -p cgear-server` 的 `topic_thread_history`（14 项，内存 SQLite + `/mcp` 路由）、`topic_mcp_boundaries`、`server_http_ws_mcp` 与 lib 测试。未做真实 Provider 会话或 live 服务验证。

> **2026-12-25 现状更新**：Agent 工具链闭环 PR 1、PR 2、PR 3 & PR 4（对照 `/tmp/t3code@739704f1`）已落地：
> - **PR 1（`request_secret` 安全密钥请求卡片）**：延迟 MCP 工具 `request_secret`（默认 `delivery="file"` 写入 `0700` 目录内 `0600` 临时文件并按 TTL 覆零删除，支持 `inline` 内存回传与 `Cancel`/超时过期）、`POST /api/threads/{thread_id}/secret-requests/{request_id}/respond`（`AuthScope::OrchestrationOperate` + E2E 保护，禁止外部 `/api/rpc/dispatch` 伪造 `secretRequestRecord`，密文零落库/零日志/零回显），前端 `SecretRequestCard` 接入 `Timeline` 与 `ApprovalBar` 遮罩密码输入、显隐切换、`Enter` 提交与 `Escape` 取消。
> - **PR 2（`cgear_mcp_server_update` 动态 MCP Server 管理与热生效）**：延迟 MCP 工具 `cgear_mcp_servers_read` 与 `cgear_mcp_server_update`（限定 `full-access` 顶层活跃线程、遵循 handoff 锁与 fenced peer link 保护、自动脱敏并支持 `"[REDACTED]"` 保值）、`ProviderSessionManager` 新增 `extra_mcp_fingerprint` 自动回收空闲缓存会话实现免重启热生效、新增 `POST /api/mcp-servers/{id}/probe`（`AuthScope::AccessWrite`）支持 HTTP/SSE 与 stdio 真实 `initialize` + `tools/list` 连通探测，前端 `McpSettingsPanel` 补齐即改即生效说明、单条 Test 按钮、连通状态/工具数/延迟徽章与可展开工具列表。
> - **PR 3（Issue 链接与读取，GitHub + Forgejo）**：新增 `thread_issues` 持久化表与 `ThreadShell.issues` 实时 `ThreadUpdated` 推送、5 个延迟 MCP 工具（`link_issue`、`unlink_issue`、`issue_read`、`issue_list`、`issue_comment`，遵循归档/handoff/fenced 写锁与跨仓只读保护）、HTTP 接口（`GET/POST/DELETE /api/threads/{id}/issues`、`GET /api/threads/{id}/issues/{number}`、`POST /api/threads/{id}/issues/{number}/comments`、`GET /api/projects/{id}/issues`），前端 `ChatHeader` 新增可点击 Issue 芯片、`ThreadDetailsPanel` 新增关联 Issue 列表与手工链接入口、右栏新增 `IssueDetailPanel`（Markdown 正文/评论/标签/经办人/回复/刷新/解绑）。
> - **PR 4（共享浏览器工具 `preview_*`，Option A：服务端懒启动无头 Chromium + CDP 桥接）**：对照 `/tmp/t3code@739704f1`（`apps/server/src/mcp/toolkits/preview/{tools,handlers}.ts`、`apps/server/src/preview/{PreviewBrowserHost,PreviewBrowser}.ts`），零新增外部 crate（复用 `tokio-tungstenite`/`futures-util`/`base64`）。新增 `PreviewBrowserManager`（懒启动、10 分钟空闲自动回收、进程组 `SIGTERM`/`SIGKILL` + `Drop` 兜底零僵尸、无 Chromium 优雅降级、自动探测 `--preview-browser-bin` / `CGEAR_PREVIEW_BROWSER_BIN` → `PATH` → Playwright 缓存）、严格 SSRF/来源守卫（仅 `http`/`https`、默认仅回环且禁访 C-Gear 自身控制端口、DNS 解析防重绑定、硬封 `169.254.0.0/16`/`fe80::/10`/`0.0.0.0/8`/`metadata.google.internal` 及重定向回跳 `about:blank`、可选 `CGEAR_PREVIEW_ALLOWED_ORIGINS`）、8 个延迟 MCP 工具（`preview_status`/`preview_open`/`preview_navigate`/`preview_snapshot`/`preview_click`/`preview_type`/`preview_screenshot`/`preview_console`，写工具遵循归档/handoff/fenced 锁）、`preview_screenshot` 复用 `AttachmentStore` 持久化 PNG 并返回 `attachmentId`/`attachmentUrl`/`filePath`、HTTP 接口（`GET /api/threads/{thread_id}/preview`、`POST /api/threads/{thread_id}/preview/close`，均受 `AuthScope::PreviewOperate` + E2E 保护）及线程 WS 实时推送 `ThreadStreamMessage::PreviewStateUpdated` 同步至 `PreviewPanel`（显示 `Agent preview synced` 状态徽章，二次校验 `preview:operate` 权限与 `resolvePreviewTarget`）。
> - **跨线程附件与隔离 HTML 预览/渲染 MCP 工具（对照 `/tmp/t3code@739704f1`）**：新增 `crates/cgear-server/src/mcp/attachment_tools.rs`（3 个延迟工具：`cgear_attachment_prepare_upload` 支持预留 ID 或直接 `dataBase64` / 工作区 jailed `filePath` 上传、`cgear_attachment_discard` 校验归属并拒绝删除已引用/非法 ID、`cgear_thread_send_attachments` 支持最多 8 个附件并遵循模式上限/归档/handoff/fenced 锁及 `clientRequestId` 幂等）；`AttachmentStore` 新增预留上传登记、`save_bytes_with_id` / `save_base64_with_id`（拒绝覆盖）及 `delete`；`POST /api/attachments` 支持可选 `attachmentId`。新增 `crates/cgear-server/src/mcp/html_tools.rs`（2 个延迟工具：`html_preview` 校验内联或 jailed `.html`/`.htm` 文件并持久化到 `AttachmentStore` 返回 `previewId` 与 `Content-Security-Policy: sandbox` 下载链接；`html_render` 复用 `PreviewBrowserManager::render_html_to_png` 与 CDP `Fetch.requestPaused` 阻断全部外部网络/SSRF 请求，渲染 PNG 回存 `AttachmentStore` 并返回 `attachmentId`/`imagePath`，无 Chromium 时优雅返回 `browser_unavailable`）。
> - **DELAY `<WebView>` 直连自动化（NSH 0.11.0 `02c8f4f`）**：对照 `/tmp/t3code@739704f1` 的 `preview_*` 内嵌浏览器交互。已只读核查 `~/.nsh/runtime/web/browser/bootstrap.js:3860-3892`：Web 端 `<WebView>` 为沙箱 `<iframe>`，调用 `evaluate()` 直接抛出 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`（`"web views evaluate no scripts here"`）；桌面端公开 `WebViewRef` 缺少 `screenshot()` 且跨平台输入注入受限。**建议框架修复**：在 NSH WebView 宿主提供跨平台受控 `evaluate()` / `captureScreenshot()` / `dispatchInput()`（或同源桥接通道）能力，升级后可复测 `PreviewPanel` 内嵌页面直连快照、点击与截图并评估替代服务端 CDP 桥接。

> **2026-12-24 现状更新**：前端运行时已升级至 **NSH 0.11.0** 并接入 **`nsh-shadcn` 0.1.5** 原生组件库与 `nsh/base` 原生工作台视图（`DiffView`/`Tree`/`Editor`）；自定义终端前端已冻结移除（等待接入 `libghostty`，后端 `PtyManager` 保留）；一次性批次审计日志已清理（历史记录见 git log）。

2026-12-24 全站 UI 原生化重构（`nsh-shadcn` 0.1.5 + `nsh/base` 原生 `DiffView` / `Tree` / `Editor`，混合密度方案）已分阶段完成（PR #27、#29、#32 及收官 PR）：
- **基建与通用原语**：`nsh.json` 接入 `nsh-shadcn@^0.1.5` 与 `radius-sm/md/lg/xl` 派生圆角 token，`src/App.tsx` 挂载全局 `<Toaster position="bottom-right" />`；`primitives.tsx` / `icons.tsx` / `ThreadNotificationsControl.tsx` 底层切至 `nsh-shadcn` 并移除废弃 `SelectTrigger` 与 `UiStat`。
- **弹窗与设置中心（标准 shadcn/ui 密度）**：`PairingDialog`、`AddProjectDialog`、`HandoffDialog`、`CustomSnoozeDialog`、`ThreadGroupDialog`、`WorktreeBaseDialog`、`SettingsDialog` 及 7 张设置卡片全面迁至 `Dialog*`/`Card*`/`Field*`/`Tabs*`/`Select`/`Switch`/`Kbd`/`toast`。
- **工作台、对话与原生编辑器（紧凑桌面 IDE 密度）**：`Workspace`、`Sidebar`、`RightPanel`、`ChatHeader`（桌面端使用 `nsh/base` `TitleBar`）、`BranchToolbar`、`ModelPicker`（Thinking 等级使用 `nsh/base` `ToggleGroup` + `Toggle`）、`CommandPalette`、`ApprovalBar`、`ProposedPlanCard`、`AttachmentPreviewDialog`（已合并原 `ImagePreviewDialog`）、`PullRequest*`、`ThreadDetailsPanel`（上下文进度条使用 `nsh/base` `Progress`）、`ThreadNotificationsControl`（通知模式使用 `nsh/base` `RadioGroup` + `Radio`）、`AppearanceSettings`（主题模式使用 `nsh/base` `ToggleGroup` + `Toggle`）、`ProjectScriptEditor`、`PreviewPanel`、`SubagentsTab`、`ChatComposer`（接入 Chat `Attachment*` 家族）、`Timeline`（接入 Chat `Message*`/`Bubble*`/`Marker*`/`Attachment*` 家族，保留可控 `<Scroll>`）、`TimelineMinimap`、`TerminalTab` 迁至 `nsh-shadcn`；`ChangesTab` 与 `PullRequestCodeTab` 迁至 `nsh/base` 原生 `DiffView`（语法高亮、词级行内高亮、统一/并排视图与行内批注）；`FilesTab` 迁至 `nsh/base` 原生虚拟化 `Tree` + `Editor` + 冲突 `DiffView`。
- **验证结果**：`node scripts/check-repo.mjs`（6/6）、`nsh check`（0 错误）、`nsh test`（194/194）、`nsh package . --target web -o .nsh/out/web`（热打包 ~1.5s），以及隔离 `cgear-server` + Chromium 实机验收（覆盖配对、设置中心、命令面板、模型选择、原生 `DiffView` 统一/并排视图、原生 `FilesTab` `Tree` + `Editor`、与 `Timeline` Chat 渲染，零 console error / `unknown class`）。原生桌面窗口、物理触屏及 `.agents/skills/verify/scripts/approval.mjs` 内旧 `<textarea>` 文件编辑器选择器更新待后续专项同步。

2026-12-24 划词 Quote（Assistant Citation & File Selection Toolbar）与 Side Chat（对照 T3 Code `739704f1` 的 `AssistantSelectionToolbar.tsx`、`AssistantCitationChip.tsx`、`AssistantCitationCommentEditor.tsx`、`AssistantCitationSource.tsx`、`FileSelectionToolbar.tsx`、`ThreadForkService.ts`、`Orchestrator.ts`、`ContextHandoffService.ts`、`useSideChat.ts`、`unconfirmedSideChatFork.ts`、`SideThreadPane.tsx`、`RightPanelTabs.tsx`）已实现并完成隔离 Chromium 端到端验证：
- **Rust 后端与共享合约**：`threads` 表及 `ThreadLineage` 新增 `side_chat_context_thread_id`（`sideChatContextThreadId`），`ThreadDelete` 新增 `only_if_unused`（`onlyIfUnused`，事务内原子检查 `runs == 0 && items == 0` 保护关闭空 Side Chat 或失败回滚）；`ThreadFork { side_chat: true }` 支持父线程首轮运行中创建、共享父工作区不新建 worktree、保持空时间线、常规 fork Side Chat 时继承 `sideChatContextThreadId`；删除/归档/取消归档父线程级联处理子 Side Chat；新增 `crates/cgear-core/src/side_chat.rs` 在首轮发送时注入 T3 同款 framing、父线程实时 Digest 与 `cgear_thread_read` 提示；新增 `crates/cgear-core/src/assistant_citations.rs` 在发往 provider 前将 `[Assistant quote](cgear-citation://v1/...)` 展开为 `[assistant-quote-N]` 与 `<assistant_citations>` JSON 块（保留原始链接落库以渲染卡片）。
- **划词 Quote（NSH 0.11.0 原生落地）**：`MarkdownExtensions.tsx` 为 `MarkdownCodeBlock` 非代码装饰文本增加 `selectable={false}` / `select-none` 并透出 `TextView` 的 `ref`、`onSelectionChange`、`searchMatches`、`currentSearchMatch`；`AssistantCitation.tsx` 与 `Timeline.tsx` 基于 `TextView.onSelectionChange`（`text`/`start`/`pageBounds`/`dragging`）+ `<Overlay>` 实现跟随选区的浮动 `AssistantSelectionToolbar`（**Cite** / **Ask in side chat**），Composer 支持多引用芯片与锚定 `<Popover>` 评论编辑（首按 `Escape` 触发未保存丢弃确认、`Enter` 保存、`Mod+Enter` 保存并发送），用户消息渲染 `AssistantCitationEmbed` 卡片并在点击后以 `TextViewRef.revealRange` + `searchMatches`/`currentSearchMatch` 精确高亮源文（2.6s 自动淡出，代码块或变更文本回退行级高亮）；`FilesTab.tsx` 基于 `<Input onSelectionChange + onCaretMove>` + `<Overlay>` 实现浮动 `FileSelectionToolbar`（**Quote** / **Comment**）。
- **Side Chat 面板与入口**：新增 `src/ui/sideChat.ts` 与 `src/ui/useSideChat.ts`（含 `sessionStorage` 幂等 `createUnconfirmedSideChatForks`）；`Sidebar.tsx` / `logic.ts` 隐藏 `sideChat` 线程，外部/搜索/引文访问自动收敛至父线程右侧面板；`RightPanel.tsx` 的 `+` 菜单新增 `New side chat`，关闭未使用 Side Chat 自动调用 `onlyIfUnused: true` 清理且不进入已关闭标签恢复列表；`SubagentsTab.tsx` 的 `SideThreadPane` 为 Side Chat 渲染专属顶栏（**Add to chat** 回插 `cgear-thread://` 引用、确认删除、关闭）并承载 `Ask in side chat` 预填引用芯片；`composerCompletion.ts` 与 `ChatComposer.tsx` 接入 `/side`、`/btw` 本地命令（主线程 Running 时绕过 steer/queue 直接开 Side Chat 发送）。
- **验证结果**：已通过 `cargo test --offline --workspace -- --test-threads=1`（含新增 `assistant_citations`、`side_chat` 与 `orchestration_session_context` 集成测试）、`node scripts/check-repo.mjs`、`nsh check`、`nsh test`（193/193）、`cargo build --release --offline --bin cgear`、`nsh package . --target web -o .nsh/out/web`（13.9 MB），以及隔离 `cgear-server` + Chromium 全链路实测（证据目录 `.agents/skills/verify/.evidence/quote-sidechat-IwVUK2`，11/11 通过，零页面错误）。原生桌面窗口与移动端触屏选区待补测。
- **DELAY 划词选区细节（NSH 0.11.0 `02c8f4f`）**：只读核对 `src/.nsh/types/nsh/base.d.ts:5809` 与 `~/.nsh/runtime/web/nsh.js:8924-8969` 确认两处框架边界：（1）`TextView.searchMatches` 暂不在代码块、公式与图片内绘制高亮背景（当前已回退消息行高亮）；（2）`<Input>` 的 `onCaretMove` 仅返回 `selectionEnd` 处 1px 光标 `pageBounds` 而非整段选区外框（当前 `FileSelectionToolbar` 锚定于光标终点，后续切至 `<Editor>` 的 `rangeBounds()` 或宿主扩展选区矩形后可精确居中对齐整段选区）。待宿主提供对应绘制/矩形能力后复测代码块内引用精准高亮与多行文件选区居中定位。
- **2026-12-29 引用卡片溢出与截断修复（#209，对照 T3 Code `ac5b1a90` `ResponseCard`）**：`AssistantCitationEmbed` 原先复用 `nsh-shadcn` `<Button>`，其 `whitespace-nowrap` / `shrink-0` / `inline-flex` 导致引用文本无法换行、突破圆角容器并被 `BubbleContent` 硬裁切，且 32 字符 CJK `prefix` 易把高亮引文挤到右侧截断；现改用 `<View role="button" focusable>`（`w-full min-w-0 max-w-full overflow-hidden`、`whitespace-normal line-clamp-3`、左竖线引用条与浅/深色主题统一边框底色），并新增 `assistantCitationContextSnippet` 按近似显示宽度（CJK/emoji 计 2）对称裁剪前后缀上下文。`UserMessageRow` 内层容器同步补齐 `max-w-full`。

2026-12-24 桌面自动更新（`nsh/updater`，对照 T3 Code `739704f1` 的 `apps/desktop/src/updates/updateMachine.ts` 与 `DesktopUpdates.ts`）已实现：已核验 NSH 0.11.0 `.nsh/types/nsh/updater.d.ts` 与 `nsh keygen` / `nsh package` / `nsh update-manifest` CLI；新增 `src/runtime/desktopUpdater.ts`（纯状态机 reducer + 支持 DI 的响应式 `DesktopUpdater` 控制器，覆盖 `idle`/`checking`/`available`/`downloading`/`ready`/`error`/`unsupported`、`stable`/`nightly` 通道持久化、静默启动与周期检查、下载进度与 `AbortSignal` 取消、安装与退出安装、横幅按版本关闭及错误消息脱敏）与 `desktopUpdater.test.ts`；应用菜单新增 **Check for Updates…**（`src/ui/desktopShell.ts`），`Workspace.tsx` 接入生命周期与非侵入式更新横幅，`SettingsDialog.tsx` + `DesktopUpdatesCard.tsx` 提供桌面专属 Updates 设置卡片（Web 隐藏），并补充 `docs/desktop-release.md` 与草稿工作流 `.github/workflows/desktop-release.yml`。未提交伪造签名密钥，未配置 `updater.publicKey` 或 Web 运行时统一报告 `unsupported`（Unavailable）。真实签名发布包与端到端更新安装待首次生成密钥并发布后复测。

2026-12-24 桌面托管本地服务（对照 T3 Code `739704f1` 的 `DesktopBackendManager.ts`、`DesktopBackendRecovery.ts`、`DesktopLocalEnvironmentAuth.ts`）已实现：`cgear-server` 新增 `cgear.lock` 咨询锁（`crates/cgear-server/src/lock.rs`，记录 `{ pid, host, port, startedAt }`，拒绝同 `data_dir` 重复实例，优雅退出时按 inode 校验清理），`cgear invite --json` 保证初始化 `environment_meta` 与 X25519 身份并输出 `environmentId` 与无填充 base64url `serverPublicKey`；`nsh.json` 的 `capabilities.process.execute` 新增 `"cgear"`；新增 `src/runtime/localBackendManager.ts`（非桌面端 `"unsupported"` 空操作、探活收养、拉起 `cgear serve` 与 500 行脱敏日志环缓、指数退避重启上限 5 次与 30s 健康重置、经本地 `cgear invite --json` 权威公钥钉扎的自动 E2E 配对、缺键/身份不匹配 fail-closed、`keepRunningOnQuit` 偏好与退出清理）；接入 `desktopShell.ts`（`Application.on("quit")` 与 `Local Server` 子菜单）、`App.tsx`、`Workspace.tsx` 与 `SettingsDialog.tsx`（新增 `LocalServerSettingsCard.tsx`，日志滚动区固定 180px 高度）。已通过 `check-repo`、`RUSTFLAGS="-D warnings" cargo test --offline -p cgear-server -- --test-threads=1`（20 个测试套 101 项通过）、`nsh check`、`nsh test`（155 项通过）与 Web UI 打包（12.9 MB）；macOS 原生桌面包与钥匙串端到端实测待补。

2026-12-24 A41/B03 侧边栏统一生命周期线程列表（对照 T3 Code `739704f1`）已实现：`Sidebar` 默认切换为 `unified` 视图，按 `Pinned` → `Active`（全部项目下附项目标识）→ 可折叠 `Snoozed (N)` → 可折叠分页 `Settled (N)`（每页 20 条）分区；子代理线程从顶层列表收口（搜索或激活时透出），保留 `Project Scope` 筛选与项目设置/删除入口，并可在菜单切换回 `By project` 目录树视图。新增 `sidebarThreadSections.ts` 及 7 项单测，已通过 `check-repo`、`nsh check`、`nsh test`（129 项）与 Web UI 打包；隔离 Chromium 实测待补。

2026-12-24 A68 PR 详情 T3 布局与 Code Diff（对照 T3 Code `739704f1`）已实现：`PullRequestInfo` 补齐 `body`/`author`/`additions`/`deletions`/`changedFiles`，后端新增 `GET /api/threads/{thread_id}/pull-request/diff`（GitHub/Forgejo 逐文件 patch 解析与截断标记），前端 `PullRequestPanel` 重构为 `PullRequestDetailHeaderBody`（`base ← head` 与 diffStat）+ `Summary` / `Code` / `Artifacts` 标签栏及右侧 Checks 入口，新增 `PullRequestCodeTab` 与 `pullRequestDiff.ts` 统一 diff 渲染。已通过 `cgear-workspace`/`cgear-server` Rust 测试、`check-repo`、`nsh check`、`nsh test` 与 Web UI 打包；真实托管平台与隔离 Chromium 实测待补。

2026-12-24 A68/A41 右栏 PR 详情与线程详情面板（对照 T3 Code `739704f1`）已实现：PR 详情从 `ChatHeader` 独立弹窗（`pr-dialog`）迁入 `RightPanel` 作为一等 `"pull-request"` 标签页（`PullRequestPanel.tsx`），保留 Checks / Threads / Artifacts / Comments / Reviews / Commits、CI 日志、失败重跑与工作树快进；线程详情由仅含 Lineage 的 `ThreadRelationshipsControl` 升级为 `ThreadDetailsPanel`（配 `threadDetailsItems.ts` 显隐与分组持久化），接入环境、工作区/工作树、项目脚本、分支与关联 PR、变更摘要、隔离仓库检查、定时任务、Lineage 与子代理、计划任务与上下文/模型信息，并支持自定义显隐。已通过 `check-repo`、`nsh check`、`nsh test`（100 项）与 Web UI 打包，隔离 Chromium 实测待补。

2026-12-24 B44 多仓联测 已在普通容器和 Git 根目录验证文件 API 写入、真实 PTY 内容检查、分仓补丁、缺失引用拒绝回退及恢复后重试。原检出与未提交修改均保留。

2026-12-24 A71 文件引用回跳 支持从草稿和人工消息打开当前工作区的行范围。发送保留 Markdown 原文，历史版本与结构化批注待补。B03 生命周期核对 已区分线程结算与单轮结束。新建或重启终端时由服务端注入项目根目录，独立检出另带工作树路径。脚本编辑器按当前连接提示预览可用性。引用越界保护与脚本角色解析与转移已测。显式结算、重新打开和筛选已通过 Chromium，真实 PTY 已验证结算清理。批量结算与重新打开通过 NSH 无头测试。工作树结算脚本已通过隔离重启和真实 PTY 测试，工作树初始化与重试已通过隔离 Chromium，手动脚本终端复用已通过 Linux 隔离 Chromium 验证。自动结算待补。

2026-12-24 A69 文件名检索 已支持文件、文件夹和图片后缀筛选。服务端先过滤再排序和截断。内容与忽略文件检索独立。

2026-12-24 A73 重放起点 已用两个真实 PTY 验证长输出裁掉 DEC 1049 入口后仍能正确切回主屏。A69 搜索着色（1d7e2d1）按预览行切分语法和 UTF-16 命中范围，超限退回纯文本并保留匹配背景。

2026-12-24 A68 GitHub PR 产物与 A67 Forgejo 状态 已按提交分页，隔离 Chromium 验证静态 HTML 预览和源码切换。Forgejo 提交状态编号不再用于作业日志和工作流重跑，保留任务概览及详情链接。真实平台待验。

2026-12-24 A63 已有分支（59ec7f8）已接入单仓创建。选择时固定完整提交，分支移动后须刷新重选，网络结果不明时复用原命令。自选目录仍待补。

2026-12-24 A65 跨页批注（e4f3e69）已通过隔离 Chromium 双页新增、删除和本页草稿保护验证。输入中的草稿不实时同步，删除记录只保留在内存。

2026-12-24 A69 粘性组头 无头验证跨组、折叠和回焦。隔离 Chromium 已验证滚动中组头固定、可点击，第 101 项打开第二个文件第 41 行。 DELAY 组头 Tab 顺序。对照 T3 Code 739704f1 的 ProjectContentSearchDialog.tsx。NSH 0.11.0 (02c8f4f) 无头环境在 Scroll 内为两组首按钮加 sticky top-0，Tab 顺序变为 r1、r2、h1、r3、h2。建议宿主按逻辑树遍历焦点，绘制重排后复测 h1、r1、r2、h2、r3。

2026-12-24 A64 多仓回退 逐仓核对工作区与暂存树，执行失败逆序恢复。恢复不完整会保留隐藏引用，第一父提交保存原暂存树。临时多仓故障注入和单仓 HTTP 重试已测，跨进程并发与崩溃恢复仍有缺口。

2026-12-24 A60/A62 详细 Git 状态的 `branches.refsRevision` 变化会刷新已打开的分支菜单和对比基点列表。菜单本身不发起 fetch。隔离 Chromium 已验证 Remote 筛选下跟踪引用增删。

2026-12-24 A68 PR 头提交 从 GitHub 或 Forgejo 快照读取可选 headSha。打开中的 PR 收到新提交提示后暂停提交翻页，主动刷新才替换列表。来源仓库 已区分同仓、跨仓和未知，创建后按回执编号读回。新建隔离工作树支持按编号或链接预览 PR，创建前复查平台和取回的 Git 提交。已关联的单仓审阅分支可显式快进工作树。仍缺原检出切换、PR 自动复用已有分支和初始化脚本。

2026-12-24 A72 终端查找链接 通过隔离 Chromium 和真实 PTY 验证。查找结果中的工作区相对路径可打开文件并定位到行。当前以工作区根为基准，不跟随 shell 目录。 DELAY 原生终端链接。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.tsx 和 terminal-ghostty/src/links.ts。在 NSH 0.11.0 终端打印 ./a72.txt:2，原文无法悬停或点击，TerminalRef 只提供文本快照。建议宿主提供逻辑行、链接命中范围和激活事件，接口可用后复测软换行、缩放、权限撤销与点击定位。

2026-12-24 A72/A73 备用屏幕 隔离 Chromium 与真实 PTY 已验证短历史下的光标覆盖、断线重连和切回主屏。两份超过 280 KB 的输出均已验证 256 KiB 尾部只读重放。完整画面恢复、全屏程序与原生宿主仍待测。

2026-12-24 A73 终端清理 归档或删除线程会关闭该线程的终端，删除项目会清理其全部线程。取消归档后需新建终端。真实 PTY 已验证兄弟线程隔离、归档后拒建、重放旧命令、线程与项目删除。客户端撤订和缓存清理通过模拟 WS 验证。

2026-12-24 A22 交接弹窗 在隔离 Chromium 验证 503 后手动及自动恢复。B50 预览手柄 验证键盘与鼠标调整东侧尺寸且未重载页面。NSH 全量 643 项通过。物理双机及触屏待测。

2026-12-24 A22 自动恢复 服务启动时与每 30 秒检查未确认导出。仅原链路和原会话仍获授权、线程未归档时重发。临时库重开后验证四个会话中只有仍有操作权限的会话触发投递。

2026-12-24 A22 双回环 覆盖断网、重试遭拒、目标已写入但回执丢失、错误回执及源端写入拦截。浏览器验证范围为本地历史导入与受限接管。源服务重开临时库及源检出不可访问已在 HTTP 层复测，真实双机待验。

2026-12-24 B03 / B50 项目脚本手动运行后自动预览及配置过期拦截已用 Chromium 验证。

2026-12-24 B36 已用真实 Claude Code 2.1.353 和回环模型响应验证审批与续接。Chromium 已验证 CLI 动态目录和 effort、上传 PDF 与 PNG 数据块及文本文件路径、内置 MCP 目录调用、模拟 Pi 委派回投及用户气泡隔离。真实账号、云端模型待验。交接弹窗的迟到响应已用隔离夹具验证。

2026-12-24 A22 / B41 交接重试在两个回环实例中验证并发重复导入只准备一次工作树。复用交接 ID 改投其他项目或线程返回 409。交接新增的历史条目通过 pending_import_items 关联首次投递，打开会话或开启轮次失败时保留，成功结算时清理。已用临时库重开和假适配器验证。独立历史导入支持本地项目共享检出、首次续跑和来源回跳。已验证并发补发与 Chromium 回跳，跨机工作树包待补。

2026-12-24 A21 远端线程的中继断线会单独续订，沿用已接收序号。主机连接和其他线程保持在线，审批与写请求不会自动重发。已验证回环服务和客户端夹具，物理双机待验。

2026-12-24 B03 项目脚本设置 的服务端存储、并发冲突和跨工作树共享已通过隔离测试。保存不会修改仓库清单或启动终端。编辑、导入、冲突重试与删除已通过隔离 Chromium 验证。生命周期自动执行仍待实现。

2026-12-24 A72 终端字号 与 B50 预览视口 已在隔离 Chromium 验证。字号偏好仅保存在本机，预览旋转只改变页面布局尺寸。视口偏好 按环境和线程保存在本机，Fit 清除。恢复尺寸及比例锁不会自动打开地址。断线重连后未自动加载页面。移动设备 UA、DPR 和物理触屏待测。

2026-12-24 A70 可选读取 已接入计划保存。GET files/read 仅在 allowMissing=true 时将文件缺失返回为 exists=false。普通读取、越界路径和失效链接继续报错。

2026-12-24 A70/A71 文件保存 使用 ifRevisions 指定可替换版本。同内容重试保留文件，外部删除保留草稿，明确重建时用 createOnly 保护同名文件。发布时服务端和 Web 客户端需同步更新。

2026-12-24 A72 移动终端按键栏 在 390px Chromium 验证 Ctrl 只修饰一次方向键，恢复桌面后双 PTY 拆分和焦点通过。物理触屏、软键盘和 IME 待测。

2026-12-24 B44 多仓工作树 已联测。新建工作树时可勾选项目内仓库，threadCreate.worktreeRepositories 传入相对路径，workspace.repositories 保存实际布局。普通容器和 Git 项目根都已验证分仓比较与回退。多仓交接仅传对话，预览 source 为 null。线程详情可手动检查回收阻碍，按本地引用核对提交归属，结果仅代表检查当时。创建失败时按归属清理。子仓有改动时保留其父目录及父工作树，干净的兄弟仓仍可回收。线程结束后的目录回收仍待实现。

2026-12-24 A01/A02 侧栏菜单 改用 nsh/base ContextMenu。隔离 Chromium 验证项目右键打开工作树对话框、单行和选区菜单、Escape 后保留选择。物理触屏与原生宿主待验。

2026-12-24 B44 项目目录扫描 已通过隔离 HTTP 和 Chromium 验证。设置页按已登记项目读取内部仓库和工作区文件中的目录，不改变访问范围。创建和绑定见上方联合验收记录。

2026-12-24 A72 终端查找 可在活动窗格的冻结快照中查找、循环定位和手动刷新。隔离 Chromium 已验证真实 PTY 输出、窗格隔离和 Escape 关闭。 DELAY 原生滚动和高亮。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.tsx 与 terminal-ghostty/src/surface.ts，NSH 0.11.0 的 TerminalRef.text() 只能读取当前文本，新增输出不改变已捕获结果。建议开放命中范围、变更通知和 reveal 接口，再测实时更新、定位高亮、只读不写入和换代清理。

2026-12-24 A64 多仓检查点 记录仓库清单和批次。范围读取校验缺仓，回退前逐仓预检，执行期仍有部分写入风险。无清单的旧轮次不能比较或恢复。A65 审阅跳转 已用隔离 Chromium 验证当前工作区行定位，历史版本待补。

2026-12-24 A69 内容检索窗口 已验证跨文件第 101 项定位。服务端一次最多返回 500 项，每个文件最多 100 项。Files 初次渲染 100 项，靠近底部或键盘越界时扩展。粘性组头已测，已接入逐行语法着色。

2026-12-24 A65 本机审阅存储 写入时显示 Saving locally，失败时显示丢失风险。隔离浏览器通过跨页 Web Lock 阻塞写入，释放后验证两页的批注与引用都在。

2026-12-24 A73 终端历史回放 在模拟器重置时过滤完整的常见设备查询和回复，实时增量保留。隔离 Chromium 与真实 PTY 验证光标查询只回复一次。历史仍在服务进程内存中。

2026-12-24 A60 / A62 底栏分支 单独订阅检出分支和仓库状态。关闭 Changes 后停止完整状态与上游轮询，底栏仍能跟随外部切换，分支订阅本身不触发网络抓取。

2026-12-24 A60 Git 状态订阅 已在隔离 Chromium 验证外部编辑、提交、切分支与关闭退订。Changes 区分上游分歧与相对默认分支的新增提交，通过 WebSocket 接收本地状态，服务端按工作区共享轮询，检查点按线程读取。断线或无快照时回到 HTTP。逐文件操作按字面路径执行，已暂存删除恢复通过临时仓库验证。Linux 已接入 HEAD、索引和 reftable 目录事件。具备操作权限的订阅可触发上游抓取，环境设置 Git fetch interval 默认 30 秒，设为 0 关闭。只读订阅不触发抓取。

2026-12-24 A65 批注恢复 已验证 6,000 行统一与左右差异中的范围草稿重定位。本机恢复 将批注、草稿及锚点附近的代码片段按环境保存至 NSH Storage，每个环境最多 16 个线程、262,144 个 JSON 字符。忘记环境时清理，存储不可用时仅在内存保留。写入时按本页基线合并各标签页的独立改动，同一草稿以最后写入为准。仅支持 Web Locks 的宿主可跨标签页串行写入。A74 终端焦点 已验证 Prev 和 Next 在两个 PTY 间转移输入。分隔条 支持拖动、键盘微调与重置，隔离 Chromium 的双窗格尺寸通过验证。比例仅保存在本设备。

DELAY A74 · NSH 0.11.0 (02c8f4f)。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.handleBeforeKey。终端输入聚焦后 Tab 发送制表符，方向键发送 CSI，无法用 Tab 退出。TerminalRef 只有 focus，没有 blur 或应用可声明的焦点退出键。建议框架提供可选退出键并在命中时阻止 PTY 收到该键。升级后验证焦点可移回工具栏，普通按键、IME 与 Ctrl+D 仍送到 shell。复现见 A74 键盘记录。

2026-12-24 A65 键盘扩选 已在 6,000 行统一和并排视图中验证取消后回焦及 Shift+↓ 扩选。Changes 对默认分支推送或包含推送的组合操作先确认，单独本地提交不受影响。

2026-12-24 A61 组合操作 通过 gitActionProgress 推送阶段。HTTP 返回最终结果，WS 向发起会话推送当前步骤、提交钩子状态和最新输出行。已验证耗时、重试和跨会话隔离。featureBranch 在暂存之前新建分支，底部工具栏跟随 Changes 的检出更新。逐文件提交通过临时仓库及 HTTP 验证，保留未选路径的暂存状态。选择未暂存文件并保留其他暂存内容通过隔离 Chromium 验证。组合操作的 PR 来源与推送分支一致，已用本地裸仓库和模拟 gh 验证。

2026-12-24 A68 状态订阅 与 A71 文件冲突比较 通过隔离 Chromium 验证。前台线程按检出目录共享 PR 查询，CI 更新保留评论分页。标题菜单可通过键盘打开，独立创建 PR 会固定来源分支并确认默认分支。重新加载磁盘版本前可比较并取消，取消后保留草稿。真实托管平台和多版本保存仍待验。

2026-12-24 A68 PR 活动 已接入评论、评审和提交的按需分页读取。已用隔离假平台和 Chromium 验证评论翻页、评审、提交与外部切分支关闭旧面板。GitHub Threads 已验证讨论与回复独立分页、去重和过期行号隐藏。Forgejo 行内讨论、写回复、产物、评论列表自动刷新和真实平台待验。

2026-12-24 A69 搜索结果排版 按当前窗口最大行号统一各文件组的行号列宽，窄栏将文件名和目录分行显示，保留完整路径的无障碍标签。粘性组头已测，已接入逐行语法着色。

2026-12-24 A69 文件内容搜索 在正则编译失败时按原文搜索，返回可选 regexFallbackError，Files 显示降级提示并保留可点击结果。路径和读取错误仍按原流程处理。

2026-12-24 A63 新建工作树 支持从 HEAD、本地分支或远程跟踪分支起步。项目级引用查询不依赖已有线程。可另填新分支名，留空自动命名。多仓使用同一新分支名，目录仍由服务端分配，PR 准备及跨检出切换待做。

2026-12-24 A66 分组审阅 已在隔离 Chromium 验证。提交和分支对比先读取文件清单，后续固定提交和合并基点，按需请求每组最多 32 个文件。未装入本组的文件仍可翻页或单独读取。提交和分支对比仅复用清单与补丁指纹一致的完整文件。选中文件可按固定版本展开未修改行，每侧上限 1 MiB，内容与补丁不符时保留原差异。工作区、已暂存和未暂存的展开分别读取 HEAD 与磁盘、HEAD 与索引、索引与磁盘。文件变化导致补丁错位时拒绝展开。工作区 Review all 的未跟踪文件增量补齐已在隔离 Chromium 验证。

2026-12-24 A62 分支归属 已验证仓库根、远程配置、默认分支和关联工作树标记，含 detached HEAD 的操作占用。分支使用 upstreamRef，切换到已占用分支时提示路径。同一环境和项目仅一个未归档线程匹配该路径时可显式打开，跳转前复核目标 HEAD。重新绑定当前线程仍依赖 A63。

2026-12-24 A73 只读观察 已验证 terminal:read、权限收窄、真实 PTY 续传及隔离 Chromium 第三客户端。清屏会切换历史代次，并撤下观察端尚未插入草稿的旧快照。已退出的终端可按需重启，旧代次操作失效。服务端重启后缺失的会话提示重新创建，完整屏幕与跨服务重启历史未恢复。

2026-12-24 A29 使用 NSH 0.11.0 TerminalRef.text() 冻结快照，手选行号并确认追加到草稿已通过双 PTY 验证。原生选区 DELAY 仍有效。

2026-12-24 A75 加入跨线程重开快捷键，无头验证折叠检查器重开与历史上限。

2026-12-24 B50 已接入独立权限、右栏直连与脚本预览地址。隔离 Web 验证切换与关闭，无头验证断线与撤权。端口归属、隧道与真实跨机待补。

2026-12-24 A18 / A13 环境会话权限随配对与 WS 票据刷新，MCP 配置区按 access:write 禁用写操作。B50 初期依赖这条权限刷新路径。

## NSH 0.12.0 升级复核 · 2026-12-30

升级本地 CLI 与 CI（`.github/workflows/build-release.yml`）至 **NSH 0.12.0（`7b4d3a7`）**，并为 `nsh update-manifest` 补充 `--channel "$RELEASE_CHANNEL"` 以满足 0.12.0 通道校验。`nsh.lock`（已是 `"version": 2`）无需重写；`vendor/kubai-icons-nsh/Cargo.toml` 标注 `tested = "0.12.0"`。

- **NSH 0.12.0 体验打磨与 `nsh-shadcn 0.1.9` 升级（#328）**：
  - `nsh-shadcn` 从 `^0.1.5` 升级至 `^0.1.9`（启用组件级按需链接；`scripts/check-repo.mjs` 同步更新 `pub icon: Prop<IconSource>` 组件列表并纳入 `CodeBlockTitle`、`TraceIcon`）。
  - **Web 产物体积对比**：`nsh package . --target web` 原始包 **`19.05 MB` → `18.19 MB`（-0.86 MB / -4.5%）**，含 `.br`/`.gz` 总计 **`31.94 MB` → `30.64 MB`（-1.30 MB / -4.1%）**，主 WASM **`12.98 MB` → `12.11 MB`**（`.br` `3.88 MB` → `3.70 MB`，`.gz` `4.79 MB` → `4.53 MB`）。
  - **`DropdownMenu` 兼容性修复**：`nsh-shadcn 0.1.9` 将 `<DropdownMenu>` 的 `trigger` 外包了一层无样式 `view().role(AccessibilityRole::Button)`（无 `min-w-0`/`shrink`），导致 `ChatHeader.tsx` 标题菜单在窄宽度下溢出覆盖 `Chat | Overview`（`topicLeadUi.test.tsx` `597 > 239`）；将标题菜单切至 `nsh/base` 的 `<Menu class="min-w-0 shrink">` + `<MenuItem>` 后恢复截断并消除嵌套 `role="button"`。
  - **`smoothWheel` 落位**：NSH `0.12.0` 的 `smoothWheel` 定义在 `ScrollingHostProps`（`<Scroll>` / `<List>`）而非 `<Window>`，已在 `Timeline.tsx`、`Sidebar.tsx`、`ChangesTab.tsx`、`FilesEditorPane.tsx`、`settings/SettingsPage.tsx`、`settings/SettingsSidebarNav.tsx` 启用。
  - **`WebView.focus()`**：`PreviewPanel.tsx` 已绑定 `webViewRef` 并在 `navigate()` 后调用 `webViewRef?.focus()`（不抢占 `onLoad` 焦点），无需额外改动。
  - **文档清理**：`docs/desktop-release.md` 为手动 `nsh update-manifest` 补充 `--channel stable` 并修正通道开关路径为 **Settings → Servers & Access → Desktop Updates**；`README.md` 显式标注 `--web-dir`、`--check`、`--restart`、`--json`、`--strict` 为可选参数。

- **已验证（无头 NSH 0.12.0 + TS 7.1.2）**：`node scripts/check-repo.mjs`（12/12，0 违规）、`nsh check`（TypeScript 7.1.2 零错误，`kubai-icons-nsh` 与 `nsh-shadcn` 编译通过）、`nsh test`（821 项：819 通过、0 失败、2 跳过为 `vendor/kubai-icons-nsh` 的 `pictures`/`speed`）、`nsh package . --target web`（打包成功，19.0 MB，对比此前 19.1 MB；`nsh-shadcn 0.1.5` 提示仍全量链接 243 个组件中未使用的 162 个，留待独立 PR 评估升级 `0.1.9`）。
- **破坏性变更排查**：
  - `TitleBar` 水平内边距累加（#8994）：`src/ui/ChatHeader.tsx` 的 `px-3` 位于 `<TitleBar>` 内层 `<View>` 而非 `<TitleBar>` 本身，不产生双重 padding，与 `Workspace.tsx` 的 `titleBarLeadingOffset` 对齐一致。
  - 受控 `Input` 重置（#7538）：排查 `src/ui/McpSettingsPanel.tsx` 等受控 `<Input>` / `<BaseInput>`，`onChange` 均同步写回 `draft`/信号。
  - `Storage` 落盘顺序（#7703）：`src/runtime/storage.ts` 全部写操作经 `enqueueMutation` 串行并 `await`；NSH 0.12.0 生成的 `index.d.ts` 仍仅暴露明文 `Storage`，无系统密钥环 API。
- **DELAY 保留**：只读核查 `~/.nsh/runtime/web/nsh.js:11340`，`replayCanvas` 仍直接调用 `cx[name](...args.map(v))` 执行 `setTransform`，因此 `vendor/kubai-icons-nsh/src/draw.rs` 的相对 `CanvasOp::Transform` 临时修复在 0.12.0 仍需保留。

## NSH 0.11.0 复核 · 2026-12-24

在 A65 合入后执行 `nsh upgrade stable`，确认版本为 0.11.0（02c8f4f）。`nsh check` 通过，`nsh test` 479 项通过，`nsh package . --target web` 成功。以下复核以 T3 Code `739704f1` 为基准，详细复现与复测条件保留在各模块历史记录。

- A27 组合输入、A31 浏览器回焦和 Ctrl+滚轮读数已解除对应限制。候选确认与跨环境恢复有无头回归。物理 IME 和触摸板仍待实测。
- **DELAY A31 画布与图像剪贴板**。0.11.0 无头宿主创建 4×4 OffscreenCanvas，调用 fillRect 后 convertToBlob 仍报 “this platform renders no offscreen canvases”。test.d.ts 的 clipboard() 仍只返回字符串或 null。待宿主支持像素导出与图像断言后复测。
- **DELAY A19、A29**。只读核对 0.11.0 生成的 index.d.ts 第 470 行与 base.d.ts 第 5729 行。Storage 仍无系统密钥环接口，TerminalRef.text() 仍返回全屏与滚动历史，缺少选区坐标。待宿主提供对应接口后按下方 A19 与 A29 用例复测。
- **DELAY A38 动态预览**。0.11.0 的 WebViewHostProps 支持 javaScriptEnabled 和 allowNavigation，Web 宿主 nsh.js 第 10645 行的沙箱默认仍允许表单、弹窗和下载。尚无覆盖各宿主的禁外联及本地资源隔离验收，继续使用静态子集。

2026-12-24 A65 同文件同侧范围批注、引用和重定位通过 18 项定向检查。统一与并排视图的 Shift 点击已通过隔离 Chromium 验证，跨页面恢复见后续本机存储批次。

2026-12-24 A32 排队输入仅在 Composer 显示，取消后隐藏，转引导只保留运行轮次中的消息。

2026-12-24 B03 脚本变更拦截与新终端手动运行通过隔离 Chromium 验证。生命周期自动执行与预览待补。

2026-12-24 A72/A74 真实双 PTY 键盘与退出状态通过 Web 验证。NSH 已测四窗格与布局恢复，物理 IME 待验。

2026-12-24 A75 多选关闭与重开已在隔离 Web 验证，Chromium 已验证用指针把 Files 和 Peers 一起拖到 Changes 前。已验证拖动到左边缘自动滚动，并修复加宽后箭头仍占位的问题。更多标签类型及触屏拖动待验。

2026-12-24 A75 窄栏多选 已在 390px Chromium 触摸模拟下验证长按、点选、成组关闭与重开。实际触屏拖动和读屏待验。

2026-12-24 A73 已测试历史裁剪和重连跨帧跳过 ASCII 控制序列余部。独立观察、完整屏幕还原待补。

2026-12-24 A71 已验证文件草稿、选区恢复、引用定位与连续冲突。结构化消息引用和跨窗口并写待补。

2026-12-24 A40 时间线已支持文件摘录、按块展开与首行跳转回调。浏览器联验待补。

2026-12-24 A68 已验证切分支、分离 HEAD 与迟到响应。后续进展见上方 PR 活动与状态订阅记录。

2026-12-24 A73 终端补漏验证覆盖 UTF-8 分块、错误代次、预算与已退出 shell。

2026-12-24 A61 使用隔离裸仓库验证失败推送重试不会重复提交或带入新的暂存内容。

2026-12-24 A71 连续冲突重新确认、不可预览内容禁覆盖。全量 NSH 436 项及 Rust 定向 26 项通过。

2026-12-24 A69 搜索、A70 大文件预览 与 A75 菜单通过隔离 Web 验收。原桌面菜单在 Web 端没有打开，通过 NSH 基础菜单解决。

2026-12-24 A65 提交与分支基点的单行批注可按路径和上下文重定位。NSH 38 项通过。

2026-12-24 A24 新增模拟适配器收件后硬杀、显式恢复与交接退避。Rust 54 项、NSH 55 项和隔离 Chromium 72 项通过。

2026-12-24 A24.3 本地投递五态和子代理面板标签通过 Rust 89 项、NSH 25 项定向验证。落盘重开覆盖已提交的状态，接受与写库间的进程硬杀仍待验。

2026-12-24 A24.3 本地结果确认、合并唤醒部分撤回与取消通过 53 项 Rust 定向回归。隔离 MCP 验证空页不确认、读取终态回复才确认。远端共享结果与撤回时重启待验。

2026-12-24 A24.4 排队回执合并通过 48 项 Rust、42 项 NSH 定向测试（重复运行去重）与隔离 Chromium 71 项检查。模拟 Pi 的两个子任务共用一条排队唤醒，人工消息独立可编辑。完整重启恢复仍待验。

2026-12-24 A24 通知展示与队列隔离 主线联验通过。Rust 定向 41 项、NSH 47 项、隔离 Chromium 驱动 70 项。真实服务端配合模拟 Pi，覆盖单条回执归属、展开、侧栏打开及跨线程历史跳转。并发合并和跨重启投递待验。

2026-12-23 A24.2 / A37 结构化完成与提问来源、通知投影函数、人工导航点已定向验证，Rust 48 项及 NSH 12 项通过。主时间线折叠、并发合并及真实浏览器待验。

2026-12-23 A24.1 与 A46 已验证适配器边界的委派发送者与人工轮次分页，核心定向测试 33 项通过。A37 导航、通知投影和端到端联合验收待完成。

2026-12-23 阶段 4 A66 单文件差异与 A69 文件检索 已在隔离服务合验。工作区 Rust 54 项与浏览器驱动 68 项通过，覆盖整仓截断后的字面路径读取、嵌套忽略规则及 UTF-16 区间。文件搜索 UI 另验。

2026-12-23 阶段 4 A66 大差异视口渲染 通过 NSH 395 项与隔离 Chromium 66 项检查。统一与左右视图均可滚到第 6,000 行。服务端分组、截断续读待做。

2026-12-23 A41 线程关系 已将时间线中的委派列表移入右上角线程详情与右栏。历史子代理默认折叠。NSH 394 项、隔离 Chromium 64 项通过。

2026-12-23 阶段 4 A64 检查点范围已统一服务端和 UI 的轮次编号。Rust 定向 26 项、NSH 394 项、隔离 Chromium 61 项通过。仍缺已删除仓库定位与变更来源排除。

2026-12-23 阶段 4 A64 检查点分仓界面通过 NSH 394 项与隔离 Chromium 59 项检查。已测根仓库和嵌套仓库的同名文件与筛选。轮次边界、缺失仓库与跨仓恢复仍待验。

2026-12-23 阶段 4 A62 分支选择通过 NSH 385 项与隔离 Chromium 57 项检查。实测 56 条本地引用跨两页、远程跟踪筛选、重音搜索与 Esc 回焦。物理输入法仍待验。

2026-12-23 阶段 4 A63 工作树通过 26 项隔离 Rust 测试，覆盖基准、目录复用和失败钩子留下的本地改动。尚未接入新建线程基准选择、PR 工作树或自动删除。

2026-12-23 阶段 4 A60 Git 状态通过 NSH 368 项与隔离 Chromium 54 项检查。临时仓库外部修改、提交与切分支均在两秒内显示。面板关闭后停轮询，服务端推送仍待实现。

2026-12-23 阶段 4 A62 分支列表刷新仅重读本地引用，不拉取或剪除远程跟踪分支。Unicode 检索、过滤与分页等 25 项 Rust 测试通过。远程状态订阅和浏览器交互待验。

2026-12-23 阶段 4 A67 远端归属已区分 GitHub、Forgejo 与不支持的主机。临时仓库和模拟 CLI 共 10 项测试通过，尚未连接真实托管服务。

2026-12-23 阶段 3 的 A07 命令面板、A08 通知、A13 MCP 配置已集成。NSH 357 项与隔离 Chromium 审批和工作台 52 项通过。阶段 3 共 15 项均有部分 Web 验证，仍需补测原生宿主、物理输入法与系统通知。

2026-12-23 阶段 3 A03 本机稍后提醒通过 NSH 324 项与隔离 Chromium 审批和工作台 45 步。已测输入校验、取消回焦、快速重开、刷新与恢复，忘记环境清理由存储测试覆盖。服务端同步和可编辑预设仍待实现。

2026-12-23 阶段 3 A11 外观和 A12 快捷键通过 NSH 314 项和隔离 Chromium 审批与工作台 42 步。已测设备主题预览与撤销、快捷键冲突、焦点及重载。主题导入和完整条件表达式仍待实现。

2026-12-23 阶段 3 A02 侧栏多选通过 NSH 296 项和隔离 Chromium 审批与工作台 36 步。已验证 Ctrl 多选、取消删除与 Shift 范围置顶。批量操作逐项提交，物理触屏与 macOS 待测。

2026-12-23 阶段 3 A10 设置搜索及项目模型与 A14 连接诊断部分已测。NSH 284 项、隔离 API 18 步、Chromium 审批与工作台 34 步、输入框 25 步、交接 6 步、重新配对 7 步通过。工作台证据目录为 `2026-12-23T13-55-18-783Z-77a0714c-e2c6-4e4b-8323-b1732cf1c017`。已启用 NSH 剪贴板能力供诊断复制使用，测试截留写入。项目覆盖仅限默认模型，进程和资源追踪仍待服务端支持。

2026-12-23 阶段 3 A01 侧栏组织主线集成。NSH 259 项、隔离 Chromium 审批与工作台 27 步通过。390px 下验证手动排序高亮与 aria-selected、Esc 只关闭菜单、上移项目后恢复桌面宽度并刷新保留顺序。保留 A06 前进末尾回焦。证据目录为 `2026-12-23T13-45-28-315Z-47baf2d7-e6e1-4469-947d-5c0d93382007`。真实读屏、原生窗口、仓库身份分组和行布局编辑仍待验证或实现。

2026-12-23 阶段 3 A05 项目资料和 A06 历史导航部分已测。NSH 251 项、隔离 API 18 步、Chromium 审批及工作台 24 步、输入框 25 步、交接 6 步、重配 7 步通过。工作台证据目录为 `2026-12-23T13-43-09-041Z-be141af7-51fc-4356-9477-a4edf531f38f`。已验证同名项目改名与页面重载、快捷键单步导航和前进末尾回焦。未覆盖服务端重启、历史跨会话持久化和原生手势。

2026-12-23 阶段 3 首批已集成。A04 项目入口、A09 布局、B01 全文检索部分已测。Rust 检索 10 项、NSH 232 项通过。临时数据库与模拟 Pi 下验证 API 18 步、Chromium 审批及工作台 21 步、输入框 25 步、交接 6 步、重配 7 步。工作台证据目录为 `2026-12-23T13-33-39-654Z-65a564bf-49e8-4789-a09e-666060135c68`。原生窗口、跨机克隆与多环境正文检索仍待验证或实现。下一批推进项目资料、侧栏组织和历史导航。

2026-12-23 阶段 2 A23 分叉合回、A47 命令输出、B33 提议计划主线集成。22 项均有局部证据，尚需按条目补齐。Rust 工作区通过 291 项，跳过 1 项真实 Codex 探测。NSH 通过 213 项，隔离 API 18 步、Chromium 审批与时间线 18 步、输入框 25 步、交接 6 步、重配 7 步通过。下一批推进阶段 3 布局、项目入口及全文检索。 本轮使用模拟 Pi 和 Codex。命令输出与计划保存证据目录为 `2026-12-23T13-17-01-791Z-9da5bf3c-d937-4be0-be85-f984fc71a109`。

2026-12-23 阶段 2 A32/A33 队列编辑与发送提示、A39 引用与评论、A44 标题派生首批集成。Rust 核心 33 项、NSH 203 项、隔离 API 18 步、Chromium 输入框 25 步、审批及时间线 16 步、交接 6 步、重配 7 步通过。使用模拟 Pi，未验证真实服务商。标题按首条实质内容或附件派生，模型生成仍待接入。发送后引用仅保留 Markdown 文本。 驱动已按 NSH 实际输入节点与新版发送按钮名称调整。

2026-12-23 阶段 2 A31 图片上传与预览、A38 Markdown 静态预览、A41 子代理导航部分已测。NSH 186 项通过，隔离 API 18 步、Chromium 输入框 25 步、审批及时间线 13 步、交接 6 步、重配 7 步通过。使用临时库与模拟 Pi。

**A31 Web 焦点 DELAY 已解除（2026-12-24 更正）**　移除输入框强制抢焦后，Chromium 已验证 Escape 恢复到键盘打开预览的缩略图。原生窗口待测。详见 A31。

**DELAY · NSH 0.10.1 b799cb0 · T3 739704f1**

**A31 Web 手势缩放 DELAY 已解除（2026-12-24）**　对照 T3 `739704f1` 的 ZoomableImage.tsx。此前只检查独立缩放回调，遗漏了 Scroll 的 onScroll.zoomScale。0.10.1 和 0.11.0 的 Chromium 均通过 Ctrl+滚轮、百分比与复位按钮联测。物理触摸板捏合待验。

- A31 无头测试调用 OffscreenCanvas.convertToBlob 报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，test.d.ts 的剪贴板查询不返回图片字节。建议补齐测试宿主导出和图片读取后复测标注像素与复制内容。应用层标注仍待实现。
- A38 对照 HtmlRenderDialog.tsx、BrowserDocumentFrame.tsx。将带样式和脚本的 HTML 围栏切到预览只显示清洗后的静态内容。当时 nsh.json 未启用 WebView（2026-12-24 仅 B50 启用），跨平台宿主缺少可验证的独立来源沙箱。建议框架提供隔离文档、禁用脚本和限制网络与本地资源的策略，再跨端验证样式、资源隔离及焦点。Mermaid 渲染单独待开发。

2026-12-23 阶段 2 A30 混合附件暂存和 A37 时间线导航主线联测通过。NSH 157 项，Rust 附件和 HTTP 访问控制 11 项，隔离 API 18 步、Chromium 输入框 23 步、审批及时间线 10 步、交接 6 步、重新配对 7 步。使用模拟 Pi 和临时数据库。旧文本暂存项不迁移。 输入框证据目录为 `2026-12-23T12-42-55-204Z-da4b1951-babe-4d1d-8371-37ed3a9bad81`。

2026-12-23 阶段 2 A34 模型选项已按环境、实例和模型保存。NSH 136 项、隔离 API 18 步与 Chromium 41 步通过，含两模型切换及重载。真实服务商、多设备同步与 ultrathink 提示词仍未验收。

2026-12-23 阶段 2 第三批集成。A28 补全、A35 多题问答、A54 原生回退及确认界面部分已测。Rust 工作区通过 262 项，按配置跳过 1 项真实 Codex 探测。NSH 通过 125 项。隔离 API 18 步、Chromium 输入框 21 步、审批 6 步、交接 6 步、重新配对 7 步通过。回退使用模拟适配器和模拟 CLI 分层验证，真实 Codex 和会话丢失后的恢复仍待验收。

2026-12-23 阶段 2 第二批集成。A27 输入与草稿、A53 Pi 原生会话、A55 Codex MCP 表单局部实测通过。Rust 工作区 253 项通过，真实 Codex 探测 1 项按配置跳过。NSH 108 项通过。隔离 API 18 步、Chromium 输入框 18 步、交接 6 步、并发审批 6 步、重配 7 步均通过。重配首次因关闭动画残留输入框导致定位不唯一，驱动改为等待输入框从 DOM 移除，复测 3 次通过。旧格式草稿和暂存不迁移。

**A27 无头组合输入 DELAY 已解除（2026-12-24 更正）**　T3 `739704f1` 的 ComposerPromptEditorTiptap.tsx 对候选确认 Enter 做保护。12 月 23 日关于 NSH 0.10.1 无法模拟组合的结论有误。升级前已用 `app.compose` 实测候选确认不会发送，跨环境恢复后明确发送一次；隔离 Chromium 也通过了 CDP 组合输入与重载。物理输入法与原生桌面窗口仍待验。详见 A27。

2026-12-23 阶段 2 A36 审批栏已验证双浏览器会话并发答复，服务端仅接受一次，两端状态一致。使用回环实例及模拟 Pi，物理双机仍待阶段 5。

2026-12-23 阶段 2 首批集成。A25 工具目录服务端回归 49 项通过。A26 模型目录 NSH 90 项、隔离 Chromium 输入框 17 步通过。按线程覆盖工具、自定义模型、模型隐藏与排序仍待交付。

2026-12-23 阶段 1 联合复测通过。Rust 工作区 234 项通过，1 项真实 Codex 探测按配置跳过。双客户端审批 9 项通过。隔离 API 17 步和 Chromium 29 步通过。模拟 Pi 记录普通消息 1 次、显式 Goal 2 次，分别核对重启行为。阶段 2 先推进工具、模型目录和审批界面。阶段 1 的剩余缺口仍按逐项记录跟进。

## 本轮复核

2026-12-23 阶段 1 的 19 项均已有局部实测记录。新增 A21 远端线程、A49 上下文压缩 和 A51 额度恢复。双客户端审批已验证并发单次投递，磁盘重开已核对回执与执行次数，委派回执已验证防重复投递。独立远端审批界面、后台预制摘要与跨重启额度定时器仍有缺口。

- `cargo test --offline --workspace -- --test-threads=1` 通过 209 项，无编译警告。按配置跳过 `real_codex_probe_status_and_list_models`，需要已登录的真实 CLI。A49 单独复跑 9 项未重复计数。
- NSH 类型检查、84 项测试、Web 打包成功。隔离 release 服务与 Chromium 共 45 步通过，证据为 `2026-12-23T11-28-49-840Z` 的 API（9dde6ff5）、输入框（64d518bb）、交接（6b0f4bc0）、重配（4684eb8b）。远端同环境判断顺序最后收紧，重新运行 NSH 测试和打包，远端审批未做浏览器实测。

阶段 1 联合验收（2026-12-23）。A20 解除链接反馈、A45 队列选择与转引导保护、A56 文档上传已集成。Rust core 与 server 共 146 项、NSH 79 项、隔离 API 与 Chromium 45 步通过。物理双机、队列动态跟随、Office 正文提取和真实 CLI 仍待验证或实现。

verify 运行编号为 `2026-12-23T11-17-08-357Z` 的 API（961ac904）、输入框（0208bb2d）、交接（c5d56b97）及 `2026-12-23T11-17-08-356Z` 的重配（62be5e2b）。

[工程路线图](audit/ROADMAP.md)与[127 项逐项交付矩阵](audit/delivery-matrix.md)记录模块责任、前置能力、状态与验收依据。

按[移植范围](../../T3_CODE_SCOPE.md)对照 T3 Code `739704f1`。下方旧表中的 mmq 路径和缺口仅反映当时的审查结果。复核时记录当前 C-Gear 路径、实现状态和实际验收证据。

2026-12-23 复核基线记录 127 个模块编号、283 条 RPC 的入口初筛、分区复核和浏览器复现证据。分区复核见 UI 轴复审、后端语义与恢复、工作区端到端、未开始模块 B02/B04–B23 与 未开始模块 B24–B52。

2026-12-23 合并第二份 runtime 复核（只并入 A24/A50/A56 新结论，其余行以 `e1b1e56` 已核验引用为准，两版证据保留；代码修订 `7925b64`）：

- SHA：上游 `739704f19f2800bba80974f4b0fb28f8ecee43d6`；C-Gear 代码审计基线 `6282427d1795a29375db0b50b8fec3a6155a39ad`；引用校正 `e1b1e5666048c35410a59babd4559fc9dfab9041`。
- 阶段与验收按核心可靠性优先（见 [ROADMAP.md](audit/ROADMAP.md)）：P1 为已复现输入阻断 A09/A30 与核心可靠性/数据恢复 A18、A19、A22、A24、A45、A50、A56；P1 Provider 覆盖为 B36 的 Claude 驱动（其余 Cursor/Fx/OpenCode/Kiro/Muse 五家暂缓）。
- P2 保留 B50 内嵌浏览器与开发服务预览；P3 保留 B11 托管策略（非排除）；明确排除 B05（依赖 T3 Connect 隧道）、B07（绑定 T3 源码/issue 模板的支持分诊）、B32（官方账号与云中继）。
- A24 语义：对照上游 `Orchestrator.ts:17566`，`settled_only` 仅在原始派发轮仍活跃时抑制唤醒；可查询结果，原轮结束不自动延迟补发，结果在后续父轮到达时经邮箱投递。`7925b64` 已将 C 的抑制判断改为原始 `parent_run_id`，仍缺 completionDelivery/cohort 等状态机。
- A45/A50 已核对[队列选择与会话恢复的边界](architecture.md)（`ec4cf59`）。原生恢复句柄与实例兼容键分开验收。
- A56 附件交付（`cf6dc47`）已验证文件预检与模拟适配器请求，未验证真实 CLI 读取及 Office 提取。
- 历史矩阵与历史勾选保留；现状与验收以 baseline.md 及各区复核表为准。

2026-12-23 · B 多模型与目标、B 委派。已修复父线程等待可唤醒子任务期间重复追加 Goal 提示的问题。[调度边界与测试](orchestration.md#goal-等待子任务2026-12-23)。Rust 集成测试覆盖结果回送，尚未验证真实多服务商长时间运行；后续 `7925b64` 新增跨轮迟到结果测试与 `settled_only` 原始轮次判断（[两组 Rust 集成测试共 23 项通过](orchestration.md#goal-等待子任务2026-12-23)）。

### 2026-12-23 线程生命周期、恢复与授权联合验收

A43 `2f4354b`、A17 `37b111b` 与 A18 `f903871` 加主线接线。Rust 全工作区离线单线程 161 项通过，1 项真实 Codex 已登录环境测试按原标记跳过。票据时间采样收敛后另跑 A18 四项通过。NSH 类型检查、66 项测试、Web 打包和 release 编译通过。未操作线上服务或数据库。

早期并行运行存在同毫秒证据目录重名，现按时间戳和 UUID 隔离。以下四份最终报告均已检查 `summary.json`，保存在本地 `.agents/skills/verify/.evidence/`。

- api 共 16 项，`2026-12-23T10-55-04-298Z-d69365dc-4960-4eb2-b5eb-b6be7953dbfe`。
- re-pair 共 7 项，`2026-12-23T10-55-04-296Z-dc8441d9-b115-4787-baac-107a4e4b5c9a`。
- handoff 共 6 项，`2026-12-23T10-55-04-299Z-c2deb490-edf2-4f63-b364-094013314ae0`。
- composer 共 14 项，`2026-12-23T10-55-04-298Z-0d05235b-2f03-4465-aa53-4b2fd2957036`。

### 2026-12-23 阶段 1 第二批联调

- A16 主线 `2912dad`。Chromium 经隔离代理跨端口重配，验证拒绝、会话替换、草稿与重载。未验证物理双机和原生宿主。
- A46 分支 `805d87f` 加主线独立原始轮次预算与 HTTP、NSH 查询参数。Rust 离线单线程 `a46_history_paging` 10 项、`phase2_resilience` 15 项通过。长历史与超大条目由 Rust 测试覆盖，HTTP 复测在目标恢复后按一条一页读取两条旧记录，顺序及游标一致。单条补取尚未提供 HTTP 接口。
- `nsh check`、`nsh test` 56 项、Web 打包与 release 编译通过。verify 本地证据位于 `.agents/skills/verify/.evidence/`，API `2026-12-23T10-45-03-803Z`、重配 `2026-12-23T10-45-11-109Z`。分页参数拆分前还复验了交接 `2026-12-23T10-44-09-796Z` 和输入框 `2026-12-23T10-44-19-119Z`。

### 2026-12-23 阶段 1 首批联调

对照 T3 `739704f1`。集成 A15（`707c014`）、A42（`0523b0c`）和 A52（工作树 `6c25c13` 加启动接线与权限收紧）。隔离复测通过以下检查。

- Rust 离线单线程测试共 20 项。服务端 `cli_headless` 7 项、`a52_provider_settings_integration` 4 项、`p5_settings_integration` 1 项，核心 `a50_resume_handle` 5 项、`p5_foundation_integration` 3 项。
- `nsh check`、`nsh test` 49 项、Web 打包、release 编译通过。无桌面环境变量下运行 verify 的 `drive.mjs`，本地证据在 `.agents/skills/verify/.evidence/`。API 12 项（`2026-12-23T10-36-01-546Z`），Chromium `--handoff` 6 项（`2026-12-23T10-36-08-414Z`）、`--composer` 14 项（`2026-12-23T10-36-18-618Z`）。
- 乱序与重复帧由 NSH 测试注入。未验证物理双机、原生宿主、真实服务商、运行中更换服务商配置后的完整会话。未运行 Rust 全工作区测试，未更新线上服务。

### 2026-12-23 已启动任务收尾

| 项目 | 实施和实测 | 待验收 |
|---|---|---|
| A24、A56 | [委派回执](orchestration.md)与附件交付已纳入全工作区回归 | 真实多服务商、Office 提取 |
| A50 | 恢复句柄 `450f239`，五项模拟场景 | 真实 CLI 恢复与选项切换策略 |
| A09、A28、A30 | 输入区 `e358ca1`，14 项 Chromium 检查 | 原生窗口、输入法与混合附件 |
| A22 | 显式接管 `8186c5a`，受限回交、重复确认、结构化拒绝回收及 Chromium 接管通过 | 两台设备与断网恢复 |

### 2026-12-23 游标、会话与凭据联合验收

2026-12-23 集成复测通过。A48 裁剪恢复与空闲重试（`3b1fc7c`）和 A50 会话切换决策（`839c4a0`）已合入，核心测试 105 项通过。A18 关闭握手（`6452d9a`）与 A52、服务集成共 9 项通过。A19 按用户决定暂用明文分键保存。NSH 72 项及隔离验收 43 步通过。A45 可开始核对排队与引导，A50 适配器切换计划和 A19 原生密钥环仍未完成。

2026-12-27 · #121 中断汇总恢复（基线 `a28ade5`，属 C-Gear Topic + Lead 能力，无 T3 对照项）。已实现按结果身份记录汇报回合、`leadResummarize` 命令、Needs You 与 ApprovalBar 的 Re-summarize 按钮，以及汇总回合的派发类 MCP 工具拦截。Rust 集成测试覆盖中断后无关成功、显式恢复、子集、失败与取消、重启、重复与并发、过期身份、权限与暂停、未被接收的 Steer。`needsYouLogic` 测试经 Node 临时垫片运行通过。执行机未安装 NSH，`nsh check`、`nsh test`、Web 打包和界面操作均未验证，真实服务商下的汇总回合也未验证。

2026-12-27 · #121 独立复审修复：重新汇总回合不再触发限额、重启或 Goal 续跑（此前续跑回合丢失派发限制）；`runSendMessage` 拒绝复用已有 `runId`；批次内任一过期身份整批拒绝；MCP 移除 Topic Memory 写工具；排队请求只能开始或取消；过期冲突后重新拉取 shell 快照。普通父线程与 Topic Lead 均有 Rust 回归（含 MCP 与限额重试）。新增的 UI 逻辑测试经 Node 临时垫片运行，NSH 类型检查、打包与界面操作仍未验证。

2026-12-27 · #121 二次复审修复：迟到的自动 Steer 回退只重发原回合仍欠的结果，不再覆盖重新汇总的归属；重新汇总回合移除 `cgear_submit_output`，并整体跳过 Goal 状态处理。验证为相关 Rust 集成测试，界面无改动。

2026-12-28 · #126 通知分级（基线 `331d3f3`，属 C-Gear Topic + Lead 能力；通知协调器仍以 T3 `/tmp/t3code@739704f1` `ThreadNotificationCoordinator` 为参照）。审批、提问、密钥请求、Topic 暂停与中断汇总的桌面、声音与应用内通知改由 `PendingAttentionItem` 驱动，与 Needs You 使用同一 `(environmentId, threadId, requestKind, requestId)` 身份；线程观察只负责完成与失败。分级规则：阻塞请求、自动推进预算耗尽、无恢复回合的中断汇总为打断；运行完成与已排队恢复的中断汇总为静默更新（开启 Only when needed 时仅应用内提示）；人工暂停、Worker 完成与重试仅记录。`topics.automation_pause_reason` 区分人工暂停与预算耗尽。通知正文只用线程与 Topic 标题。去重为单设备：首次快照与重连后的快照作为基线不提醒，跨设备只提醒一次需服务端投递回执，本次未实现。Rust 集成测试覆盖两种暂停原因与恢复清空；`threadNotifications` 场景回放测试（同时完成、未打开 Worker 的密钥请求、预算耗尽、人工暂停、重放与重连、其他设备解决、恢复回合结束后升级、点击定位）经 Bun 临时 NSH 垫片运行通过。执行机未安装 NSH，`nsh check`、`nsh test`、Web 打包、真实桌面通知与界面点击跳转均未验证。

2026-12-27 · #124 人工输入优先（基线 `0888e0d`；对照 T3 Code `089d27e2` 的 `QueuedRunOrder.ts`，上游无人工优先，属有意差异）。已实现派发时人工消息优先、含人工输入的回合只接收自己派发的结果、失败回合后不让后台输入插队。已验证：`cargo test --offline -p cgear-core`（含 `human_turn_priority` 8 项回放）与 `cargo test --offline -p cgear-server`。界面、契约和表结构无改动。真实服务商时序、运行中服务实机交互未验证。规则与代价见 [orchestration.md](orchestration.md#人工输入优先2026-12-27124)。

2026-12-28 · #123 委派上下文信封（基线 `331d3f3`，属 C-Gear Topic + Lead 能力，无 T3 对照项）。已实现服务端组装的委派上下文：用户原始请求、后续人工纠正、按项目范围筛选的锁定约束与相关记忆，在 Worker 回合开始时重建并注入提示，人工消息、记忆或 Brief 变更后标记过期；新增 `cgear_task_context_get`、`task_status` 的上下文索引、记忆 `projectId` 范围，以及时间线中的 Delegation context 卡片。已验证：`cgear-core`、`cgear-server`、`cgear-contracts` 相关测试（`-D warnings`）、`nsh check`、`nsh test`、Web 打包、`check-repo`，并在隔离服务中查看卡片折叠与展开状态。真实服务商下的 Worker 会话未验证。验收标准字段由 #125 负责，不在本项范围。规则见 [topic-lead.md](../topic-lead.md) §4.3。

### NSH 延期项

**DELAY A19 · 原生凭据保护（2026-12-23）**。T3 `739704f1` 的 `packages/client-runtime/src/connection/credentialStore.ts` 将凭据与资料分离。运行 `nsh --version` 确认 0.10.1 (b799cb0)，查阅 `src/.nsh/types/nsh/index.d.ts:452-469` 及 `~/.nsh/runtime/web/nsh.js:2032-2056`，宿主只提供明文 Storage，Linux 无可用密钥环接口。按用户决定暂用明文，配对页提示风险。建议 NSH 提供系统密钥环读写、删除、能力查询及锁定错误，在 Linux 接入 Secret Service 或 KWallet。接口可用后在有、无及锁定密钥环环境复测配对、重载、轮换和撤销，确认受保护路径不写明文。见 A19 记录。

## 历史矩阵

见[责任边界和路径](architecture.md)及[固定版本索引](inventory.md)。按用户能完成的流程分组，第二列给出索引中可检索的上游定位符。A 到 D 是建议的依赖顺序。**局部**表示只在部分入口可用，**原型**表示只有组件、桥或试验路径，**缺口**表示审查时没有找到贯通路径。所有行均需实际验收。未把模拟驱动、组件测试或工具声明折算为完成率。

| 批次与功能 | T3 定位 | mmq 证据与差距 | 最小验收 |
|---|---|---|---|
| A 执行主机 | server、cli、background-service | 局部 部署 与 App 统一走 Rust 服务 | 无显示器独立运行，关闭桌面仍可用，由另一端继续 |
| A 环境连接 | connection、subscribeAuthAccess、peerLinks | 局部 transport、客户端 有直连配对，缺按资源授权 | 指定 IP，换地址保持身份，过期、撤销后重连失败，受限设备只能操作获授权项目 |
| A 线程同步 | ShellStream、ThreadStream | 局部 远端界面 每两秒刷新，未统一订阅 | 两端同步列表、详情、审批，重连补缺，重复事件去重，旧线程响应不覆盖新选择 |
| A 持久化 | EventSink、CommandReceiptStore、EffectOutbox | 局部 schema、store 已关联运行 ID，dispatch 记录启动和 Pi 引导投递。仍缺可恢复的通用执行队列 | 在事务提交、进程启动、结果写入处分别中断，恢复可解释且不重复执行 |
| A 项目与工作区 | projectClone、projects、TaskFolders | 局部 服务启动时注册项目目录 | 同名项目、路径迁移、空白 scratch 转项目、多仓绑定均不串历史 |
| B 线程操作 | thread-sidebar、threadGroups、searchThreads | 局部 服务端支持自动标题、重命名、过滤、归档恢复和设备端草稿，缺正文搜索与分叉 | 搜索正文、置顶、归档恢复、分组、稍后处理、分叉和侧聊均能回到正确上下文 |
| B 输入区 | composer、promptStashStore、attachments | 局部 App 有草稿与模型选项 | 引用回复、行范围、附件、粘贴、提示暂存与历史编辑可恢复，上传失败保留输入 |
| B 时间线 | ThreadStream、WireProjection、activity-log | 局部 MessageBody 已接入两种工作区，支持运行分组、格式和日志折叠 | 分页长历史、流式代码、工具结果、费用、错误和中断可定位，滚动位置稳定 |
| B 运行控制 | ProviderTurnControlService、ThreadMessageIntake | 局部 runtime 在 Pi 确认后写入引导消息，缺队列管理 | 区分已接收、已送达与失败，可引导、排序、撤回、停止和重试，不产生虚假已发送消息 |
| B 模型与实例 | provider-core、Drivers、Adapters | 局部 Pi、Codex 服务端 | 同类双实例分开认证与恢复。Pi、Codex 均能选择可用模型、思考级别、查看工具和恢复会话 |
| B 权限与问题 | permission-modes、CommandPolicy、question-attachments | 局部 统一策略 约束启动，逐工具审批不完整 | 跨 provider 不改档，计划模式、问题、审批独立，双端同时回答只消费一次，不支持的动作明确阻止 |
| B 多模型与目标 | composer、thread-sidebar、milestones | 缺口 | 后台新建、同题多模型隔离、计划确认、目标进度与中途停止能追溯到各运行 |
| B 上下文 | ContextHandoffService、BackgroundCompaction | 局部 会话续接与跨机文本已有，缺换模型预算和回读 | 长线程换 provider 时保留当前请求和关键结果，能回读省略内容，不复制私有推理 |
| B 委派 | orchestrator、subagents、NotificationMailbox | 局部 受管工具 已接入共享与隔离委派，详见[编排审查](orchestration.md) | Pi 与 Codex 互派、隔离工作区、审批回送、级联停止、离线结果补投 |
| C 工作树 | worktreeSetup、workspace、t3-json | 局部 服务端工作树 支持新建线程、委派、原目录恢复；可选 LayerFS 后端（`>= 2.0.2`）、设置/徽章/Remount/Export UI（#432）、Timeline 按回合 `layerfs_commit_id` 分叉（#471）与 Side-Chat 可选 COW 沙箱（#470）已实现 | 新建与复用分支、布局与脚本确认、失败清理，多个仓库绑定正确。可选 LayerFS fail-closed、导出走 Git 原生、支持按回合快照分叉与隔离 Side-Chat 沙箱（基准记录见 [layerfs-benchmark.md](layerfs-benchmark.md)） |
| C 文件 | filesystem、projects.searchContents、review | 原型 文件读写 待移至执行主机 | 远端浏览、全文检索、跳行、未保存缓冲和磁盘冲突均指向原主机 |
| C 终端 | terminal.attach、terminal-ghostty | 原型 PTY、面板 | 远端命令、缩放、重连、退出、Unicode、全屏程序可用，切线程不换进程目录 |
| C 变更 | vcs、review、diffs | 局部 ChangesPanel 已接入服务端审查，尚缺逐轮关联和行评论 | 暂存与未暂存分开展示，单文件操作只改目标，行评论能放入下一轮 |
| C 回退 | CheckpointCaptureService、CheckpointRollbackService | 部分已测 | 两轮修改后回退一轮，恢复文件与可续接上下文，遇到外部修改、待完成快照或不支持时阻止部分恢复 |
| C 协作 | pullRequests、sourceControl、issues、triage | 缺口 托管平台未接入 | 专用仓库完成推送、建 PR、检查、评审、更新、合并与跟踪，Issue 可开线程并回链。再覆盖堆叠 PR 与其他平台 |
| C 主机交接 | peer/handoff、threadHandoff | 局部 状态机、双服务测试 仅文本和检出预览 | 真双机验证断线续交、取消与单一执行权。未推送提交、脏文件、空白项目分开测，目标冲突不覆盖 |
| C 代理跨机 | PeerThreadRelay、linkOrigin | 局部 只读查看、连接后操作与 Link 会话收权已实现（#128），Agent 授权细分待做 | 受限来源仅能管理自己的后代，断线不转本地，远端子任务可观察、可撤销 |
| D 更多驱动 | provider-acp-registry、effect-acp、provider-* | 缺口 当前仅 Pi 和 Codex | Claude、ACP、OpenCode 先跑相同契约，其他驱动按安装、登录、模型、运行、工具、恢复逐一登记 |
| D 自动化 | workflows、scheduledTasks、scheduling | 缺口 | 事件与定时触发、并发限制、等待、失败重试和停止可观测，重启不会重复触发 |
| D 工具生态 | McpGateway、mcpApps、outside-agents、skills | 缺口 | 外部工具发现与撤销、技能执行、交互页面隔离、外部客户端受限访问分别通过 |
| D 策略与凭据 | managed-policy、secrets、1Password | 缺口 | 用户批准后按范围提供，撤销生效，凭据不进历史、日志或交接包 |
| D 预览与设备 | browser、preview、device、htmlRender、snap-shot | 缺口 | 预览目标主机服务，隔离浏览器数据，截图授权，HTML、PDF、设备操作可停止 |
| D 配置与生产力 | project-settings、keybindings、appearance、voice-input、textGeneration | 局部 默认选项分散 | 区分全局、项目与本机偏好，快捷键、语音、朗读、建议、主题和语言可独立调整 |
| D 运维 | usage、diagnostics、resourceTelemetry、updating | 局部 Linux 包 | 用量、资源、错误导出与通知可检查，能定位异常的主机和进程 |
| D 其他终端 | mobile、mobile-nitro、guest、homeWidgets、custom-frontends | 缺口 | 手机离线恢复、审批和通知，访客限定线程只读，组件和其他客户端复用同一授权 |
| 边界 云与分发 | cloud、relay、ssh、tailscale、marketing、docs | 替代 直连为必需，官方账号与官方服务无依赖 | 无 T3 Connect 和官方服务可完成 A 至 C，额外路由不得改变主机身份 |

## 复核优先级

1. 按 [ROADMAP.md](audit/ROADMAP.md) 的复核后阶段执行：先 P1 核心可靠性/数据恢复（A18、A19、A22、A24、A45、A50、A56）与已复现输入阻断（A09、A30），再 P1 Claude 驱动，再 P2（含 B50）、P3（含 B11）；验收前先写可复现步骤并记录实际结果，不把静态审计或已有测试声明折算为通过。
2. 核心可靠性项的验收口径：A24 依上游 `Orchestrator.ts:17566`，原始派发轮活跃时 `settled_only` 抑制唤醒且可查询结果，原轮结束不自动延迟补发，结果在后续父轮到达时经邮箱投递；A50 按驱动续接 key 与适配器分类验证 apply-next-turn/restart_session/create-with-handoff/reject；A56 确认非图片文档附件提取正文且不再因 `file_path=None` 静默丢失。
3. 先用故障测试证实回执、运行与消息的关系。已覆盖派发前后中断、引导拒绝与原请求重试。后续还要区分 Pi 确认入队和实际完成。
4. 同一条测试任务从回环、异机和 MCP 三个入口运行，对照线程归属、有效权限、输出和终态。优先选择能串起改动的操作流程。
5. 记录测试所用主机、提交、真实或模拟 provider、工作区初态与重启点。回环双进程不能代替两台物理设备，模拟工具不能代替真实代理发现和调用。

### DELAY · A29 原生终端选区 · 2026-12-24

T3 Code `739704f1` 的 `apps/web/src/lib/terminalContext.ts` 用 TerminalContextSelection 携带终端与起止行。在 NSH 0.10.1（b799cb0）的 Terminal 里选取输出的一段，再调用 TerminalRef.text() 只能取得整个屏幕和滚动历史。只读核对 `nsh-base-0.10.1/src/term/mod.rs:136,769` 及生成的 `src/.nsh/types/nsh/base.d.ts:5626–5639`。原生选择复制未暴露选区范围，重复文本无法精确逆推。建议框架提供 getSelection() 返回文本、逻辑行号及滚动历史基准。该 API 可用后用重复行、宽字符和跨滚屏选区复测引用与定位。手工指定范围可独立推进。
