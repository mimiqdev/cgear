# C-Gear `Topic + Lead Agent` 开发计划

> **依据规格**：PR #97 `docs/topic-lead.md`（commit `ed48ba2`）  
> **交付原则**：严格按 `AGENTS.md` 执行——每个 PR 是一个独立可验证、可合入 `main` 的垂直切片；单事务 SQLite 直接编辑 `schema.sql`；不留兼容垫片；每个 PR 同步更新受影响文档。

---

## 总览：6 个阶段 → 10 个独立可验 PR

```mermaid
flowchart LR
  P0["PR-0: Phase 0<br/>四 Provider 能力实测与矩阵"]
  P1A["PR-1A: Phase 1 后端<br/>Topic Aggregate + Schema + Memory + Scratch"]
  P1B["PR-1B: Phase 1 提示与门控<br/>纯函数 Prompt + 四引擎门控 + Disposition"]
  P1C["PR-1C: Phase 1 前端<br/>Sidebar Topics + Overview (List) + Brief/Memory"]
  P2A["PR-2A: Phase 2 编排核心<br/>跨项目路由 + DelegationGrant + 续派 + MCP白名单"]
  P2B["PR-2B: Phase 2 汇报与待办<br/>PendingAttentionItem + 8s合并窗口 + 24KB预算 + 暂停"]
  P2C["PR-2C: Phase 2 前端闭环<br/>Needs You + ApprovalBar身份锚定 + 临时↳Worker"]
  P3["PR-3: Phase 3<br/>session_epoch 轮换 + thread_read补读 + Overview DAG"]
  P4["PR-4: Phase 4<br/>本机多仓UI + contextPolicy:blind"]
  P5["PR-5: Phase 5<br/>All Topics + 跨机Peer联动 + 归档级联 + 导出"]

  P0 --> P1A
  P0 --> P1B
  P1A --> P1B
  P1A --> P1C
  P1B --> P2A
  P2A --> P2B
  P2B --> P2C
  P1C --> P2C
  P2B --> P3
  P2C --> P3
  P3 --> P4
  P4 --> P5
```

> **并行机会**：`PR-1A` 合入后，`PR-1B`（Provider 门控 + Prompt）与 `PR-1C`（Topic 基础 UI）可在独立 worktree 并行；`PR-2B` 合入后，`PR-2C`（前端闭环）与 `PR-3` 后端部分也可并行。

---

## Phase 0：四 Provider 能力实测（先验证假设，再编码）

### PR-0：`docs(topic-lead): verify 4-provider gating & session disposition matrix`（Phase 0 协议基线已探明，行为拒绝测试移交 PR-1B 验收）
* **目标**：用零 LLM 协议探针实测本机 `codex 0.179.0`、`claude 2.1.353`、`pi 1.10.0`、`agy 1.6.1` 四个真实 CLI，摸清协议能力与陷阱，明确 PR-1B 的实现约束与行为验收清单。
* **涉及文件**：`docs/topic-lead.md`（§3.1 已回填协议探针基线与约束）、`docs/topic-lead-plan.md`。
* **已验证协议基线 & 关键避坑（直接指导 PR-1B）**：
  1. **只读门控与工具发现陷阱**：Codex 必须在 `thread/start` / `thread/resume` 传 `sandbox: "read-only"` + `approvalPolicy: "never"`、在 `turn/start` 同时传 `sandboxPolicy: {"type":"readOnly"}` 与 `approvalPolicy: "never"`（传错为 `sandbox` 会静默保留 `workspaceWrite`，且每回合会重算 `approvalPolicy`），校验实际生效策略并过滤外部 MCP；Claude 必须在发 `mcp_set_servers` 前过滤外部 MCP；Pi 不能简单传 `--tools read,grep,find,ls`（会误删 C-Gear 扩展 MCP 工具），须对 Lead 会话采用 eager 暴露 `cgear_topic_*`（或受控 Full/安全代理模式）并同步扩展 `mcp_extension.rs:371` 注册白名单、保留 C-Gear MCP 工具，且增加独立于 `runtime_mode` 的 Lead 硬拒绝 Hook；Antigravity 定性为 `advisory`，且 Lead 模式须优先覆盖 `models.rs:121` 的 `FullAccess`/`AutoAcceptEdits` 自动放行分支。
  2. **Prompt 注入渠道**：Antigravity `initialize` 实测声明 `_meta.antigravity.systemPrompt.append: true`，PR-1B 切到原生 `_meta` 通道；Codex `additionalContext` 为实验性接口且现网未接入，暂走 `developerInstructions`；Claude `2.1.353` 默认启用 `--system-prompt-snapshot on`（`--resume` 时复用旧系统提示），故 `--append-system-prompt` 仅用于静态 L0，动态 L2 权威快照必须走回合消息注入。
  3. **会话恢复与 `SessionOpenDisposition`**：Pi 缺失会话文件时仍返回相同 `sessionFile` 但生成新 `sessionId`，PR-1B 须核验持久化 `sessionId`（无法证明时返回 `Unconfirmed`）；Claude 固定返回 `Unconfirmed`；Antigravity 须区分 `-32002`（缺失）与 `-32000`（未认证）及通信异常，仅在 `session/new` 实际成功后返回 `Created`。
* **移交 PR-1B 的强制行为验收（通过后方可宣称 `enforced`）**：
  * 逐引擎执行真实写文件、写命令、额外 MCP 拦截拒绝测试、Lead 实际可发现的 `cgear_topic_*` 工具集验收，以及 C-Gear 主动 compact 与 Provider 会话内原生自动压缩后的权威快照重注验收。

---

## Phase 1：Topic 最小闭环（能建 Topic、写 Brief/Memory、与受门控 Lead 对话）

> **2026-12-30 更新（#257）**：`topic_scratch` 伪项目、`ProjectKind`、`topics.scratch_project_id` 与 5 条 scratch 触发器已彻底移除；Topic Lead 线程现为 `project_id = NULL` 并使用纯磁盘目录 `<data_dir>/topic-cwd/<topic_id>`。下文保留阶段规划历史记录。

### PR-1A：`feat(core): add Topic aggregate, SQLite schema, dedicated scratch, and versioned Brief/Memory`
* **目标**：把 Topic 正式接入 `EventSink` 与 `Orchestrator`，补齐全部 DDL 不变量与删除/解绑保护。
* **涉及模块**：
  * `crates/cgear-contracts/src/orchestration.rs` & `src/contracts.ts`：`AggregateKind::Topic`、`TopicShell`、`TopicMemoryEntry`、`TopicMemoryHistory`、`ProjectKind`（`user | topic_scratch`）、`threads.session_epoch`、`provider_sessions.session_epoch`、`runs.delegation_grant_json`。
  * `crates/cgear-core/src/persistence/schema.sql`：新增 `topics`、`topic_projects`、`topic_memory_entries`、`topic_memory_history` 及 4 组触发器与反向索引。
  * `crates/cgear-core/src/{orchestrator.rs, event_sink.rs, projection.rs, streams.rs}`：Topic 创建（自动建独占隐藏 `topic_scratch` + 稳定 Lead Thread）、单项目绑定/解绑、Brief/Memory 的 `expectedRevision` 乐观锁与 `locked=1` 保护、`ProjectDelete` / 直接删 Lead/Scratch 拒绝、热路径按 `session_epoch` 有界读取。
  * `crates/cgear-server/src/{http_ws.rs, workspace_api.rs, mcp/workspace_tools.rs}`：Topic RPC 端点、所有项目枚举隐藏 `topic_scratch`、按 ID 直查 Scratch 做归属校验。
* **验收**：
  * 覆盖必测 **#1（Memory 乐观锁 & `locked` 防绕过）**、**#7（Scratch 独占隐藏 & 按 ID 拒绝跨 Topic 直查 & 禁删绑定项目）**、**#10（解绑与万回合热路径有界基准）**。
  * `node scripts/check-repo.mjs` + `cargo test --offline -p cgear-core -p cgear-server -- --test-threads=1` + `nsh check && nsh test`。

### PR-1B：`feat(providers): add pure lead prompt assembly, 4-provider gating, and SessionOpenDisposition`
* **目标**：实现可测的纯函数 Prompt 拼装、三态 `SessionOpenDisposition` 与按 Phase 0 矩阵落地的四引擎 Lead 门控。
* **参考蓝图**：Alma `turn-prompt.ts`（静态/动态分离 + `ExternalHarness` / `IsolatedReview` 模式）+ Lody `memory-repo.ts:304–374`（UTF-8 安全截断 + `<topic_brief/memory_context untrusted_data="true">` 防注入包裹）+ Lody `bot-tools-policy.ts:39`（单点角色 MCP 白名单）。
* **涉及模块**：
  * `crates/cgear-contracts/src/adapter.rs`：`SessionOpenDisposition (Resumed | Created | Unconfirmed)`、Lead 门控策略入参。
  * `crates/cgear-core/src/topic_prompt.rs`（新）：纯函数 `assemble_lead_prompt(facts)`（L0/L2 分项预算 + 省略条目提示 + Golden Tests）。
  * `crates/cgear-core/src/effect_worker.rs`：按 `provider_sessions.session_epoch == threads.session_epoch` 恢复；凡 `Created | Unconfirmed` 保守重注权威快照；`strict_enforcement` 启动/切换/恢复校验。
  * `crates/cgear-provider-{codex,claude,pi,antigravity}/`：落地各引擎真实门控与 `SessionOpenDisposition` 回传。
  * `crates/cgear-server/src/mcp.rs`：Topic MCP 工具（`cgear_topic_get`、`cgear_topic_memory_{list,get,upsert,supersede}`）与首版 Lead MCP 白名单。
* **验收**：
  * 覆盖必测 **#6（前半：Lead 门控实测与 `strict_enforcement` 拒绝降级）** + Prompt Golden Tests。
  * `cargo test --offline --workspace -- --test-threads=1`。

### PR-1C：`feat(ui): add Sidebar Topics section, Overview (List), and Topic Brief/Memory editor`
* **目标**：在现网 NSH UI 中跑通 Topic 创建、浏览、编辑 Brief/Memory 与展示显式 Worker 权限。
* **涉及模块**：
  * `src/runtime/{environmentStore.ts, registry.ts}`：订阅 `AggregateKind::Topic` Shell 投影与 Topic 详情状态。
  * `src/ui/Sidebar.tsx`：方案 A 垂直分层（`Topics` 主区，置顶/活跃手动稳定顺序，复用 `FILTER_OPTIONS` 的 `Archived`，`Projects` 次区可折叠并隐藏 `topic_scratch`）。
  * `src/ui/ChatHeader.tsx` & `src/ui/Workspace.tsx`：`Chat | Overview` 顶部切换（`COMPACT_TABS`）、关联项目徽标、协调门控 `enforced / advisory` 提示、`暂停/恢复` 开关。
  * `src/ui/TopicOverviewPage.tsx`（新）：全宽 `Workers (List)` + `Topic Brief & Memory`（含 `locked` 锁定、乐观锁冲突提示、revision 历史）+ `Scope & Sessions`。
  * `src/ui/ChatComposer.tsx`：Topic 模式下显式展示并调整 Worker 生效权限上限。
* **验收**：
  * `nsh check && nsh test` + 隔离环境 `nsh package . --target web` + Chromium 实测建 Topic、改 Brief/Memory、刷新持久化。

---

## Phase 2：委派编排与 `Needs You` 完整闭环

### PR-2A：`feat(orchestrator): cross-project Topic delegation, DelegationGrant lifecycle, follow-up, and secret redaction`
* **目标**：打通 Scratch Lead → 目标用户仓库 Worker 的跨项目委派闭环与全部权限/安全边界。
* **参考蓝图**：T3 `OrchestratorMcpService.ts:4623`（续派复用原 `child_thread_id` 并新建 `DelegatedTaskId`）+ Lody `bot-tools-policy.ts:39` / Alma `gate.ts:28`（`ThreadToolRole` 单点白名单）+ Alma `ask.go:25,315`（统一待办与 409 过时校验）。
* **涉及模块**：
  * `crates/cgear-core/src/orchestrator.rs`：
    * 目标项目解析与 Worktree 在目标用户仓库创建（修正父项目硬继承）；
    * `delegation_grant` 全生命周期（人类回合固化 → 自动唤醒沿 `parent_run_id` 继承并取交集 → 跨授权合并/Steer 不提权 → 会话吊销校验）；
    * `delegate_task(targetThreadId)` 空闲续派（单活跃委派约束 + 审批响应与完成确认按 `run_id → delegated_task_id` 绑定）。
  * `crates/cgear-server/src/mcp.rs` & `mcp/{orchestration_tools,launch_tools,secret_tools}.rs`：
    * 基于 Topic 委派归属的跨项目读权限；双向边界（禁外部普通 Agent 操控 Topic Worker）；
    * 普通 Topic Worker 禁用 `create_threads` 与代答高危审批（嵌套委派首版关闭）；
    * 人类审批守卫（收紧 `cgear_pending_request_respond`，移除提示父 Agent `accept` 的文案，高危审批直达人类不无意义唤醒 Lead）；
    * Topic Worker 禁用 `inline` 密钥交付 + 事件持久化过滤密钥返回值。
* **验收**：
  * 覆盖必测 **#3（高危禁代批 + 409 过时冲突）**、**#5（前半：低权限任务不被提权 + 续派必有回报）**、**#6（完整）**。

### PR-2B：`feat(core): ShellStream PendingAttentionItem, 8s pre-delivery coalesce, 24KB budget, and automation_paused`
* **目标**：解决冷启动密钥待办、合并汇报、直连 Worker 微调水位同步与防烧额度停机机制。
* **参考蓝图**：Lody `bot-watch-gate.ts:255` + Alma `watch.go:530`（纯函数 `wake_gate.rs` 挂在 `effect_outbox.available_at`）+ Lody `operation-store.ts:988`（`coordinator_child_watermarks` 解决用户直连微调 Worker 后自动回传唤醒 Lead）+ Alma `core.ts:380–430`（`clip_ends` 1/3 头 + 2/3 尾截断）。
* **涉及模块**：
  * `crates/cgear-contracts/src/orchestration.rs` & `src/contracts.ts`：`PendingAttentionItem`（稳定键 `(environmentId, threadId, requestKind, requestId)`，零密钥明文）随 `ShellSnapshot` / `ShellStream` 下发。
  * `crates/cgear-core/src/{orchestrator.rs, effect_worker.rs, projection.rs}`：
    * `topics.automation_paused`（独立于 `queue_held`，覆盖自动唤醒/排队唤醒/`/goal`/重启恢复）+ `max_auto_turns_per_human_turn` 耗尽自动暂停；
    * 投递前 8 秒持久化 `deliver_after` 合并窗口 + `merge_waiting_completion` 与 `withdraw_waiting_completion` 共用 24,000 字节总预算函数（含分页尾注）；
    * `CompletionDelivery::Acknowledged` 精确消费（普通分页不误消费）+ `observed_by_run_id` 异常终止投影；
    * 2026-12-27 更正（#121）：异常终止投影改按结果身份记录汇报回合，并提供显式重新汇总，见 [topic-lead.md §5.2](topic-lead.md)。
    * 四维正交状态派生（自动推进 / 执行 / 待办 / 连接）。
* **验收**：
  * 覆盖必测 **#4（Acknowledged 去重与中断兜底）**、**#5（后半：`automation_paused` 与自动推进上限）**、**#9（>10 Worker 首次合并与撤回重组均 ≤ 24 KB）**、**#11（冷启动折叠 Worker 密钥待办）**。

### PR-2C：`feat(ui): Needs You page, identity-anchored ApprovalBar Worker switching, and ephemeral sidebar Worker row`
* **目标**：完成两栏交互闭环——零多余右边栏，审批与上下文严丝合缝。
* **涉及模块**：
  * `src/ui/NeedsYouPage.tsx`（新）& `src/ui/Sidebar.tsx`：条件出现 `SidebarMainPage = "needs-you"` + 方案 3 临时 1 行 `↳ Worker` 缩进指示（点父 Topic 秒回 Lead）。
  * `src/ui/Workspace.tsx` & `src/ui/ApprovalBar.tsx`：
    * 主区支持在 Topic 内直接切到 Worker 对话上下文（Header 面包屑 `← Lead / Worker`）；
    * `ApprovalBar` 按 `(environmentId, threadId, requestKind, requestId)` 锚定焦点，`‹ / ›` 左右切换同步更换上方主消息与侧栏临时 `↳ Worker` 行；
    * 本 Topic 待办清零自动回 Lead 并恢复原 Lead 草稿；
    * 四维正交状态展示（暂停 + 运行中并存、断线 stale 标示）；`cgear://thread/<id>` 反幻觉深链接。
* **验收**：
  * 覆盖必测 **#12（多端竞态身份锚定 + 草稿恢复 + 四维状态正交）** + 隔离环境 Chromium 端到端走查（参考 `.agents/skills/verify/SKILL.md`）。

---

## Phase 3：Provider Session 轮换 & Overview DAG 视图

### PR-3：`feat(topic): Provider Session rollover via session_epoch, targeted thread_read, and Overview DAG`
* **目标**：实现常驻 Lead 的无断档换模型/换引擎，并把 `Overview` 升级支持动态 DAG 拓扑图。
* **参考蓝图**：Alma `compaction-identifiers.ts`（~60 行确定性 `<identifiers>` 清单防丢句柄）+ T3 `handoffBudget.ts`（7 级优先级 `select_history` + 保留最多 20 个省略 `itemId` 供 `cgear_topic_thread_read` 补读）。
* **涉及模块**：
  * `crates/cgear-core/src/{orchestrator.rs, effect_worker.rs}`：Rollover 命令（运行中或待审批时拒绝；事务递增 `session_epoch`、清 `active_provider_thread_id`、写入异步 `StopSession(old_epoch)` Effect、绑定新代次 MCP 凭证）；结构化优先的交接上下文装载（对齐 16 KB 便携预算 + 省略 `itemId` 索引 + 历史斜杠命令防误触发）。
  * `crates/cgear-server/src/mcp.rs`：扩展 `cgear_topic_thread_read(threadId, itemId?, query?, cursor?, maxBytes?)`。
  * `src/ui/TopicOverviewPage.tsx`：在 Workers 区域新增 `List | Graph (DAG)` 切换（纯现有 `delegated_tasks` 投影，珊瑚红高亮 `Needs You` 节点，点节点直接切进对应 Worker 的 `Chat` 上下文）。
* **验收**：
  * 覆盖必测 **#2（Worker 运行中轮换 + 轮换后立即崩溃重启不误恢复旧 Session + 精准投递）** + DAG 节点点击跳转 Chromium 验证。

---

## Phase 4：本机多仓选择与 `blind` 盲审策略

### PR-4：`feat(topic): local multi-repo target routing UI and default-deny blind context policy`
* **目标**：释放多仓库 Topic 与独立盲审 Reviewer 的完整生产力。
* **涉及模块**：
  * `crates/cgear-server/src/mcp.rs` & `crates/cgear-core/src/orchestrator.rs`：多项目未设主项目且未指定 `projectId` 时拒绝模糊派发；`contextPolicy: 'blind'` 服务端默认拒绝 MCP 白名单（封堵线程列表预览、搜索摘要、历史读取、`thread_wait`、`thread_import`、建线程、嵌套委派 + 过滤额外 MCP + 新原生会话）。
  * `src/ui/`：Topic 创建/编辑的多仓渐进显露（≥2 仓显示主项目切换 + 一句话职责备注）；多仓 Topic 在 Worker 卡片、DAG 节点与 `Needs You` 卡片自动显示仓库标签。
* **验收**：
  * 覆盖必测 **#8（双仓派发、Worktree/Diff/审批归属与歧义拒绝）** + `blind` 工具白名单负向测试。

---

## Phase 5：跨机器与体验增强（按需排期）

### PR-5：`feat(topic): All Topics overview, cross-machine Peer integration, reversible archive cascade, and Markdown export`
* **目标**：补齐跨目标巡检、多机联动与冷存储体验。
* **涉及模块**：
  * `All Topics` 跨目标巡检页（纯事实投影，不调 LLM；点行进 `Overview`，点待办数进按 Topic 筛选的 `Needs You`）；
  * Peer 远程委派 / 远程 `Needs You` 完整联动与断线重连；
  * 可撤销父子归档级联（`lead_status_cascade_json`，跳过运行中 Worker）；
  * 单向导出 `.cgear/topics/<slug>.md`；
  * 可选：零散普通线程自动建议聚合为 Topic（`ProjectSuggestion` 防骚扰签名）。
* **验收**：双机/双回环实例测试 + 归档撤销级联测试 + 完整 `.agents/skills/verify/SKILL.md` 回归。

---

## 里程碑与验收汇总

| 里程碑 | 达成节点 | 用户可感知的真实可用态 |
| :--- | :--- | :--- |
| **M0：协议基线摸底完成** | `PR-0` 合入 | 四 Provider 协议基线与陷阱已确认，真实写入拒绝与压缩重注待 PR-1B 验收 |
| **M1：Topic 最小可用** | `PR-1C` 合入 | 左边栏可建单仓/0仓 Topic、编辑 Brief/Memory、与受门控 Lead 长期对话 |
| **M2：日常主力可用（MVP 完整闭环）** | `PR-2C` 合入 | Lead 跨项目派 Worker、续派必有回报、`Needs You` 冷启动不漏密钥、两栏原地 `‹/›` 审批、随时暂停/防烧额度 |
| **M3：长周期 & 可视化** | `PR-3` 合入 | Lead 随时无损换模型/换引擎不断委派链，Overview 一键切动态 DAG 图 |
| **M4：多仓 & 盲审** | `PR-4` 合入 | 一 Topic 管多仓 + 独立盲审 Reviewer |
| **M5：全量增强** | `PR-5` 合入 | `All Topics` 巡检 + 跨机 Peer 联动 + 归档级联 + 导出 |
