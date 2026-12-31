# C-Gear `Topic + Lead Agent` 设计规格（封版）

> **2026-12-30 架构更新（#257）**：`topic_scratch` 伪项目已从领域模型、`projects` 表、`topics.scratch_project_id`、`ProjectKind`、`topic_scratch_private` 错误码及 5 条 legacy SQLite 触发器中彻底删除。Topic Lead 线程的 `threads.project_id` 现为 `NULL`（直接归属 Topic）；只读模式 / 0 项目绑定 / `TopicAsk` 回合使用磁盘上的纯运行目录 `<data_dir>/topic-cwd/<topic_id>`（**不注册到 `projects`**，且由 `overlaps_topic_cwd_root` 双向防重叠守卫保护）；有绑定项目时统一通过 `resolve_effective_project(thread)` 解析主项目，0 绑定项目时在项目作用域接口返回 `409 topic_no_bound_project`。下文若保留早期 `topic_scratch` 设计叙述，均属历史背景记录，当前实现以本更新与 [schema.sql](../crates/cgear-core/src/persistence/schema.sql) 为准。

> **核心理念**：围绕一个产品、专题或持续目标，用户只需与**一个常驻的 Lead Agent** 对话。Topic 只维护跨会话的长期身份、项目关联与权威记忆；运行、委派、审批和通知投递**完全复用 C-Gear 既有 Orchestrator**，不另起炉灶，也**不写死**用户的 Git / Review / 合并流程。
>
> **存储选型**：坚持沿用 C-Gear 现有单文件 **SQLite（WAL + `foreign_keys = ON`）** 作为唯一 OLTP 权威库（不引入 DuckDB）；未来按需叠加内置 FTS5 或 `sqlite-vec`。

---

## 1. 领域边界与非目标

| 概念 | 唯一职责 |
| :--- | :--- |
| **Project** | 工作目录、Git 仓库、项目脚本配置、访问范围（区分 `user` 与 `topic_scratch`） |
| **Thread Group** | 侧边栏视觉分组与批量组织 |
| **Thread** | 对话时间线、运行（Run）、审批（RuntimeRequest）、委派关系（DelegatedTask） |
| **Provider Session** | 某个外部 CLI（Pi / Codex / Claude / Antigravity）的原生上下文会话 |
| **`/goal`** | 单线程的目标自动推进循环 |
| **Topic** | 长期目标与规矩（Brief）、版本化结构记忆（Memory）、项目关联（0~N 个 Project）与唯一稳定的 Lead 入口 |

```text
Topic (AggregateKind::Topic)
├── Brief (brief_revision)
├── Versioned Memory Entries + Full Revision Snapshots
├── Project Bindings (0~N user projects; Lead 永远驻留专属 topic_scratch)
├── Stable Lead Thread (固定 thread_id + 单调 session_epoch + 独立 topics.automation_paused 暂停控制)
│   ├── Bounded Authoritative Context Snapshot (每次原生会话新建/重建均重注)
│   ├── Existing Delegated Tasks (parent_thread_id 始终稳定，目标可跨项目路由)
│   ├── Existing Notification Mailbox (投递前合并窗口 + CompletionDelivery::Acknowledged)
│   └── Unified Needs You (RuntimeRequest + Pending SecretRequest 安全入口)
└── Attached Threads (手工归入的历史/关联线程)
```

### 非目标（首版明确砍简）
* **首版固定 Lead 为协调者（移出 `direct-edit`）**：所有代码修改交由 Worker 在目标仓库/Worktree 执行，用户依然只与 Lead 对话；消除跨多仓直接编辑导致的 Checkpoint/Diff/原生对话回滚语义冲突。
* **首版不做 Delta 增量游标状态机**：直接使用有预算的权威上下文快照，在任何原生会话新建、压缩或重建时重注权威状态，避免被不同 Provider 的异步确认语义（如 Claude 异步 `start_turn`）绊倒；增量优化留待后续阶段。
* **不新增 `topic_work_items` 表**：首版直接投影 `delegated_tasks`、`runtime_requests`、`threads` 运行态，杜绝双状态撕裂。
* **不写死研发泳道**：Review / 分支 / 合并策略由用户与 Lead 在 `Topic Brief` 中自由约定。
* **首版 Topic 仅支持归档（Archive），不支持硬删除**，从根源消除孤儿 Lead/Scratch 与级联误删风险。

---

## 2. 数据模型、不变量与删除生命周期

以下 DDL 已与现有 [schema.sql](../crates/cgear-core/src/persistence/schema.sql) 合并并在本地 SQLite 内存库（`PRAGMA foreign_keys = ON`）通过全部 11 项负向约束实测与 `PRAGMA foreign_key_check`。

### 2.1 对现有表的最小扩展
* `projects` 新增：`project_kind TEXT NOT NULL DEFAULT 'user' CHECK (project_kind IN ('user', 'topic_scratch'))`
* `threads` 新增：
  * `session_epoch INTEGER NOT NULL DEFAULT 1`（单调递增的会话代次，Rollover 时 +1，统一隔离原生会话恢复、异步停会话与 MCP 凭证）
  * `attached_topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL`
  * `context_policy TEXT NOT NULL DEFAULT 'normal' CHECK (context_policy IN ('normal', 'blind'))`
  * `lead_status_cascade_json TEXT`
  * 索引：`CREATE INDEX IF NOT EXISTS idx_threads_attached_topic ON threads(attached_topic_id) WHERE attached_topic_id IS NOT NULL;`
* `provider_sessions` 新增：
  * `session_epoch INTEGER NOT NULL DEFAULT 1`（与 `threads.session_epoch` 严格对齐；会话恢复查询必须过滤 `WHERE session_epoch = thread.session_epoch`，不再仅按创建时间取最新记录）
* `runs` 新增：
  * `delegation_grant_json TEXT`（持久化本次 Run 的委派授权快照：`{ runtimeCeiling, grantedBySessionId?, peerCeiling?, topicRevision }`，按任务血缘继承并取交集）
* `events` / `command_receipts` / `cgear-contracts` / `src/contracts.ts` / `ShellStream`：
  * 正式引入 `AggregateKind::Topic`，所有 Topic 写操作均走 `Orchestrator` + `EventSink` 事务与幂等回执。
  * 在 `ShellSnapshot` / `ShellStream` 增量推送中下发服务端权威的**轻量待办摘要 `PendingAttentionItem`**（稳定键 `(environmentId, threadId, requestKind, requestId)`、`topicId?`、`projectId`、`title`、`createdAt`，**绝不含密钥明文**），统一覆盖 `runtime_requests (pending)`、`turn_items` 中未完成密钥请求、自动推进耗尽暂停与 Lead 汇总中断——使首屏冷启动、增量更新与断线重连三处完全一致，无需订阅未打开 Worker 的完整 `ThreadStream`。

### 2.2 新增表与数据库不变量
```sql
CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    brief_md TEXT NOT NULL DEFAULT '',
    brief_revision INTEGER NOT NULL DEFAULT 1,
    lead_thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE RESTRICT,
    scratch_project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE RESTRICT,
    lead_mode TEXT NOT NULL DEFAULT 'read_only' CHECK (lead_mode IN ('read_only', 'full')),
    strict_enforcement INTEGER NOT NULL DEFAULT 0 CHECK (strict_enforcement IN (0, 1)),
    -- 独立于 Lead 自身协调限制，定义该 Topic 允许派给 Worker 的权限上限
    worker_runtime_ceiling TEXT NOT NULL DEFAULT 'full-access'
        CHECK (worker_runtime_ceiling IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    -- 独立于 threads.queue_held：暂停期间用户仍可正常与 Lead 对话，仅暂停自动唤醒与新委派
    automation_paused INTEGER NOT NULL DEFAULT 0 CHECK (automation_paused IN (0, 1)),
    -- 暂停原因：'manual' 人工暂停，'auto_turn_budget' 自动推进预算耗尽；未暂停时为 NULL
    automation_pause_reason TEXT CHECK (automation_pause_reason IN ('manual', 'auto_turn_budget')),
    -- 每次人工触发后的连续自动推进预算（0 表示不限，默认 15；耗尽后自动置 automation_paused = 1）
    max_auto_turns_per_human_turn INTEGER NOT NULL DEFAULT 15 CHECK (max_auto_turns_per_human_turn >= 0),
    default_model_selection_json TEXT,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'done', 'archived')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
);

-- 多对多关联：仅允许绑定 project_kind='user' 的项目；ON DELETE RESTRICT 阻止静默级联删项目
CREATE TABLE IF NOT EXISTS topic_projects (
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
    note TEXT NOT NULL DEFAULT '',
    added_at TEXT NOT NULL,
    PRIMARY KEY (topic_id, project_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_projects_single_primary
    ON topic_projects(topic_id) WHERE is_primary = 1;

CREATE INDEX IF NOT EXISTS idx_topic_projects_project
    ON topic_projects(project_id);

-- 结构化记忆账本：slug 覆写 + 乐观锁 revision + locked 用户锁定
CREATE TABLE IF NOT EXISTS topic_memory_entries (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('decision', 'constraint', 'fact', 'open_question')),
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
    locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    author TEXT NOT NULL CHECK (author IN ('user', 'lead')),
    revision INTEGER NOT NULL DEFAULT 1,
    source_anchors_json TEXT NOT NULL DEFAULT '[]', -- [{threadId, messageId, sentAt, timeZone?}]
    event_date TEXT,
    review_after TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (topic_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_topic_memory_topic_status
    ON topic_memory_entries(topic_id, status, kind);

-- 去掉冗余 topic_id（由 entry_id 唯一确定归属），保存完整 revision 快照与全局 topic_revision
CREATE TABLE IF NOT EXISTS topic_memory_history (
    id TEXT PRIMARY KEY NOT NULL,
    entry_id TEXT NOT NULL REFERENCES topic_memory_entries(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    topic_revision INTEGER NOT NULL, -- 与 topics.revision 同事务单调递增，用于确定性重建区间 Delta 与 tombstone
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'supersede', 'restore')),
    snapshot_json TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('user', 'lead')),
    created_at TEXT NOT NULL,
    UNIQUE (entry_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_topic_memory_history_topic_rev
    ON topic_memory_history(topic_revision);
```

### 2.3 数据库触发器守卫的不变量（可直接执行的 DDL）
```sql
-- 1. topics.scratch_project_id 必须指向 project_kind = 'topic_scratch'
CREATE TRIGGER IF NOT EXISTS trg_topics_scratch_kind_insert
BEFORE INSERT ON topics
WHEN NEW.scratch_project_id IS NOT NULL
 AND (SELECT project_kind FROM projects WHERE id = NEW.scratch_project_id) != 'topic_scratch'
BEGIN
    SELECT RAISE(ABORT, 'scratch_project_id must reference a topic_scratch project');
END;

CREATE TRIGGER IF NOT EXISTS trg_topics_scratch_kind_update
BEFORE UPDATE OF scratch_project_id ON topics
WHEN NEW.scratch_project_id IS NOT NULL
 AND (SELECT project_kind FROM projects WHERE id = NEW.scratch_project_id) != 'topic_scratch'
BEGIN
    SELECT RAISE(ABORT, 'scratch_project_id must reference a topic_scratch project');
END;

-- 2. topic_projects 只能绑定 'user' 项目（禁止把 Scratch 绑定为普通项目）
CREATE TRIGGER IF NOT EXISTS trg_topic_projects_user_only_insert
BEFORE INSERT ON topic_projects
WHEN (SELECT project_kind FROM projects WHERE id = NEW.project_id) != 'user'
BEGIN
    SELECT RAISE(ABORT, 'topic_projects cannot bind a topic_scratch project');
END;

CREATE TRIGGER IF NOT EXISTS trg_topic_projects_user_only_update
BEFORE UPDATE OF project_id ON topic_projects
WHEN (SELECT project_kind FROM projects WHERE id = NEW.project_id) != 'user'
BEGIN
    SELECT RAISE(ABORT, 'topic_projects cannot bind a topic_scratch project');
END;

-- 3. Lead 线程不可附加到其他 Topic，已附加线程不可直接成为 Lead
CREATE TRIGGER IF NOT EXISTS trg_threads_no_attach_lead_update
BEFORE UPDATE OF attached_topic_id ON threads
WHEN NEW.attached_topic_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM topics WHERE lead_thread_id = NEW.id)
BEGIN
    SELECT RAISE(ABORT, 'lead thread cannot be attached to another topic');
END;

CREATE TRIGGER IF NOT EXISTS trg_topics_lead_not_attached_insert
BEFORE INSERT ON topics
WHEN (SELECT attached_topic_id FROM threads WHERE id = NEW.lead_thread_id) IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'attached thread cannot become a topic lead');
END;

-- 4. 禁止直接硬删未归档 Topic（首版业务层仅暴露归档）
CREATE TRIGGER IF NOT EXISTS trg_topics_forbid_delete_active
BEFORE DELETE ON topics
WHEN OLD.status != 'archived'
BEGIN
    SELECT RAISE(ABORT, 'archive topic before deletion');
END;
```

### 2.4 Lead 固定工作空间与删除生命周期（彻底消除跨仓迁移耦合）
* **Lead 始终驻留专属 `topic_scratch` Project**：
  * 每个 Topic 创建时即分配唯一的隐藏 `topic_scratch` Project 作为 Lead Thread 永久的 `project_id`（无论该 Topic 绑定了 0 个、1 个还是多个用户仓库）。
  * 首版 Lead 固定为协调者，所有实际仓库的代码修改全部交由 Worker 在目标仓库/Worktree 中完成，**永不迁移 Lead Thread 的 `project_id`**，从根源消除异步 Checkpoint 落错仓库和跨仓 Diff/Rollback 语义污染。
* **禁止直接删除 Lead Thread 或 `topic_scratch` Project**：服务端直接拒绝并返回冲突错误。
* **禁止直接删除仍被 Topic 绑定的 `user` Project**：因 `topic_projects.project_id` 为 `ON DELETE RESTRICT`，`ProjectDelete` 必须先检查关联 Topic，直接拒绝并列出受影响的 Topic，要求用户先在 Topic 中显式解绑该 Project。
* **从 Topic 显式解绑 Project（`TopicUnlinkProject` 事务）**：
  1. 若该 Project 下仍有属于本 Topic 的**运行中** Worker：拒绝解绑并提示先取消或等待完成。
  2. 直接移除 `topic_projects` 绑定即可（无需迁移 Lead 的 `project_id` 或中断 Lead 历史）；解绑后立即撤销 Lead 对该项目的新派发与跨项目读取权限。
  3. 仅当用户后续主动删除已解绑的 Project 时，才按现有 Project 删除逻辑清理其下历史线程。
* **Scratch 隔离的诚实边界（含按 ID 直查防护）**：
  * 所有 `project_list`、`workspace_tools` 项目枚举和侧边栏默认过滤 `project_kind = 'topic_scratch'`，且每个 Topic 独占独立目录。
  * **按 ID 直接访问校验**：对 `project_get` 及 [workspace_tools.rs:226](../crates/cgear-server/src/mcp/workspace_tools.rs#L226) 等按 `projectId` 直接读取/操作的入口，若目标为 `topic_scratch`，**校验调用方必须归属该 Scratch 的唯一所属 Topic**，否则直接拒绝。
  * **明确边界**：平台保证不通过 C-Gear API（枚举或按 ID 直查）跨 Topic 暴露 Scratch 目录；底层 OS 级目录访问隔离取决于所选 Provider 自身沙箱能力（见第 3 节）。

---

## 3. 权限模型、全生命周期委派授权与人类审批守卫

### 3.1 四 Provider 真实门控矩阵（首版 Lead 固定为协调者 · 2026-12-26 Phase 0 协议探针基线）
```text
leadMode             : 'read_only' | 'full' (持久化在 topics.lead_mode，默认 'read_only')
strictEnforcement  : boolean (持久化在 topics.strict_enforcement，仅 read_only 模式下生效)
enforcement        : 'enforced' | 'advisory' | 'unsupported'
```

> **Lead 模式说明（#146）**：
> - `read_only`（默认）：保留现有只读协调门控（`lead_gating = Some(CoordinatorReadOnly)`、`strict_enforcement` 生效、`isolate_external_mcp = true`、`cwd = topic_scratch`）；L0 指令明确禁止调用 shell/`run_command`。
> - `full`（Full Coordinator）：关闭只读门控（`lead_gating = None`、跳过 `strict_enforcement` 拒绝、`isolate_external_mcp = false`），`cwd` 优先解析为 Topic 绑定的 primary 项目（或唯一绑定项目）的 `workspace_root`（无绑定项目时回退到 `topic_scratch`）；保留 Lead 的 `cgear` Topic/Orchestration MCP 工具，自身执行权限仍受 `min(Host, Session, thread.runtime_mode)` 约束。
> - 切换 `lead_mode`（`read_only` ↔ `full`）或 `cwd` 变更时，下一回合强制关闭旧会话并重新打开新会话，并在 `open_session()` 返回后再次核验 `latest_topic.lead_mode` 防止异步切回 `read_only` 后被绕过。

> **重要区分**：本表区分**已验证的协议/CLI 握手能力**与**目标门控级别**；所有标注「目标 `enforced`」的引擎，均须在 **PR-1B** 通过真实写文件、写命令、额外 MCP 拦截与 compact 后恢复的端到端拒绝测试后，方可对 UI 正式宣称 `enforced`。

| Provider（实测版本） | 已验证协议/CLI 能力 & PR-1B 必须补齐的门控约束 | 目标级别（PR-1B 实测定级） | Prompt 注入渠道（实测） | 会话恢复与 `SessionOpenDisposition`（实测） |
| :--- | :--- | :--- | :--- | :--- |
| **Codex**（`codex-cli 0.179.0`） | `thread/start` 与 `thread/resume` 须传 `sandbox: "read-only"` + `approvalPolicy: "never"`，而 **`turn/start` 须同时传 `sandboxPolicy: {"type":"readOnly"}` 与 `approvalPolicy: "never"`**（传错为 `sandbox: "read-only"` 会静默保留 `workspaceWrite`，且现网 [adapter.rs:1021](../crates/cgear-provider-codex/src/adapter.rs#L1021) 每回合会按 `runtime_mode` 重算 `approvalPolicy`）；同进程恢复已加载线程也可能保留旧策略，且只读态仍暴露额外 MCP。PR-1B 须在三处按正确字段锁定、校验实际生效策略，并过滤非白名单外部 MCP | 目标 `enforced`（待 PR-1B 写入拒绝实测） | `developerInstructions`（现网已接）；`turn/start` `additionalContext` 为实验性接口且现网未接入，未来若接入可按 4,000 字节作保守分片策略（`0.179.0` 本机未复现该硬上限） | `thread/resume` 缺 rollout 时明确返回 `-32600: no rollout found`，据此区分 `Resumed` / `Created` |
| **Claude Code**（`2.1.353`） | 接受 `--tools Read,Grep,Glob --strict-mcp-config`（另提供 `--restricted`）并正常返回 `initialize`；但严格配置下仍可通过 `mcp_set_servers` 控制帧动态注入额外 MCP，且 `can_use_tool` 仅处理实际发出的权限请求。PR-1B 须在发 `mcp_set_servers` 前主动过滤外部 MCP 并配合 `can_use_tool` 兜底 | 目标 `enforced`（待 PR-1B 写入拒绝实测） | `--append-system-prompt`（现网已接，仅用于静态 L0；`2.1.353` 默认 `--system-prompt-snapshot on` 在 `--resume` 时会复用旧系统提示，故动态 L2 权威快照必须走回合消息注入） | `open_session` 仅登记本地 UUID，真实 `--resume` 延后至 `start_turn` 且缺失会话报执行错误 → `open_session` 须保守返回 `Unconfirmed` |
| **Pi**（`1.10.0`） | 接受 `--tools` / `--exclude-tools` 与 `tool_call` Hook；但实测仅传 `--tools read,grep,find,ls` **会一并排除 C-Gear 扩展注册的 MCP 工具**，服务端默认 `DeferredProxy`（[mcp.rs:54](../crates/cgear-server/src/mcp.rs#L54)）仅暴露 5 个 eager 工具且 [mcp_extension.rs:371](../crates/cgear-provider-pi/src/mcp_extension.rs#L371) 同时过滤了 `tool_search` / `tool_call` 与新增 `cgear_topic_*`，而 [mcp_extension.rs:490](../crates/cgear-provider-pi/src/mcp_extension.rs#L490) 在 `auto/full-access` 下直接放行、其他模式允许人工批准。PR-1B 须对 Lead 会话采用 eager 暴露 `cgear_topic_*`（或受控 Full/安全代理模式）并同步扩展注册白名单、使用 `--exclude-tools`（或显式保留 C-Gear MCP 工具）+ **独立于 `runtime_mode` 的 Lead 硬拒绝 `tool_call` 拦截**，并验证实际可见工具集合 | 目标 `enforced`（待 PR-1B 写入拒绝与工具发现实测） | `--append-system-prompt` + `before_agent_start` `systemPromptOptions.sections` | **实测反例**：缺失会话文件时 Pi 仍返回相同 `sessionFile` 路径但生成全新 `sessionId`，仅比对路径会误判恢复！PR-1B 须持久化并核验 `sessionId`，无法证明一致时一律返回 `Unconfirmed` |
| **Antigravity**（`agy 1.6.1`） | `session/new` 仅返回 `default` / `accept-edits` / `plan` 三态 mode（`--sandbox` 仅限终端约束，不能证明全面只读），依赖 ACP `session/request_permission` + 行为契约；且现网 [models.rs:121](../crates/cgear-provider-antigravity/src/models.rs#L121) 在 `FullAccess` / `AutoAcceptEdits` 下会自动放行权限请求，PR-1B 须让 Lead 协调模式**优先覆盖这些自动放行分支**，拒绝收到的写操作权限请求 | `advisory`（UI 明示「软约束」，`strict_enforcement=1` 时拒绝启动） | `initialize` 实测声明 `_meta.antigravity.systemPrompt.append: true`（PR-1B 升级走原生 `_meta`，替代首条用户消息拼接） | 须区分 `-32002`（Session not found → 仅在 `session/new` 实际成功后返回 `Created`）、`-32000`（未认证）与通信异常，避免对所有加载错误盲目新建 |

### 3.2 启动校验、全生命周期委派授权与 MCP 统一白名单
1. **启动与切换校验**：`unsupported` 一律拒绝启动 Lead；当 `strict_enforcement = 1` 时，`advisory` 也拒绝启动（禁止静默降级）。在**切换模型/Provider、恢复会话、Session 轮换**时全部重新校验。
2. **委派授权的全生命周期继承、取交集与撤销（杜绝权限放大）**：
   * **人类回合固化**：每次由人类发起的 Lead Run，在 HTTP/命令入口计算并持久化 `delegation_grant = min(Host, PairedSession, PeerLink, topic.worker_runtime_ceiling)`（记录 `grantedBySessionId`）至 `runs.delegation_grant_json`（不在 `topics` 上存「最近一次全局授权」）。
   * **自动唤醒沿原始任务继承**：Worker 完成触发自动唤醒 Lead 时（[orchestrator.rs:3805](../crates/cgear-core/src/orchestrator.rs#L3805) 已保留原始 `parent_run_id`），新 Lead Run **沿触发任务的原始 `parent_run_id` 继承授权**，并与当前 Host 上限、当前 `topic.worker_runtime_ceiling` 以及 `grantedBySessionId` 的实时吊销状态取交集（原会话已吊销则禁止新派发）。
   * **跨授权合并与 Steer 不得提权**：多个已完成任务合并唤醒时，若来自不同权限上限的 `parent_run_id`，新 Lead Run 的有效授权取**所有合并任务授权的交集**（或按授权分组投递）；向运行中的 Lead Steer 通知同样不得放大权限，提权必须由高权限人工回合显式触发。
   * **人工输入优先（2026-12-27，#124）**：排队的人工消息先于自动唤醒启动；含人工输入的 Lead 回合只接收它自己派发任务的结果，其他结果排队合并。完整规则与回放数据见 [orchestration.md](t3/orchestration.md#人工输入优先2026-12-27124)。
   * **覆盖全部 Worker 路径**：Worker 创建（[orchestrator.rs:9549](../crates/cgear-core/src/orchestrator.rs#L9549)）、续派（复用 Worker 线程的新 `DelegatedTask`）、排队恢复（[orchestrator.rs:10515](../crates/cgear-core/src/orchestrator.rs#L10515)）均以该 `delegation_grant` 为上限，并实时校验目标 Project 仍绑定在当前 Topic 中。
   * **从 Phase 1 即启用 Lead 门控**，人类审批守卫与首次开放委派（Phase 2）同步交付。
3. **统一 MCP 服务端白名单（[mcp.rs:1375](../crates/cgear-server/src/mcp.rs#L1375)）**：同时覆盖直接工具调用与 `tool_call` 代理调用：
   * **Lead 白名单**：放行只读仓库与代码检查工具（`cgear_file_read` / `cgear_file_search` / `cgear_git_status` / `cgear_git_diff` / `cgear_git_log`、只读 PR/Issue/CI `pull_request_read` / `pull_request_list` / `issue_read` / `issue_list` / `read_pull_request_guide` / `list_thread_pull_requests` / `ci_logs`、以及 `cgear_worktree_list` / `cgear_worktree_status`）、Issue/PR/CI 协作工具（`issue_create` / `issue_update` / `issue_comment` / `link_issue` / `unlink_issue` / `pull_request_update` / `pull_request_respond` / `pull_request_review` / `pull_request_merge` / `link_pull_request*` / `unlink_pull_request*` / `watch_pull_request` / `unwatch_pull_request` / `ci_rerun`）、浏览器预览（`preview_*` 与 `html_preview` / `html_render`）、Topic 级定时任务（`schedule_task` / `list_scheduled_tasks` / `delete_scheduled_task` / `run_scheduled_task_now`）、Topic Memory/Query 工具以及 `delegate_task` / `task_status` / `task_cancel` / `cgear_thread_send`（steer），并将操作范围严格限定到所属 Topic 绑定的 Project（经 `resolve_effective_project` 解析主项目或唯一绑定项目）与授权子线程；`Read-only` 模式下仍硬性阻断直接改仓文件与执行写仓 shell 命令，且对 `blind` Worker、`TopicAsk` 及 `result_recovery` 维持默认拒绝。
   * **双向边界防护（防外部普通 Agent 操控与不同权限 Steer）**：禁止非本 Topic 归属的外部普通 Agent 读取、Steer 或重启 Topic Worker（[mcp.rs:3151](../crates/cgear-server/src/mcp.rs#L3151)）；不同权限上限设备向运行中 Lead 发人工 Steer 时不直接塞进原 Run，退回普通排队按各自授权执行。
   * **普通 Topic Worker 边界**：封堵创建独立线程（[launch_tools.rs:158](../crates/cgear-server/src/mcp/launch_tools.rs#L158)）与代答高危审批；**嵌套委派**首版为收敛复杂度默认关闭（属 MVP 阶段性取舍而非永久限制，后续可在同项目 + 同 `delegation_grant` 下按需开放）。
   * **`contextPolicy: 'blind'` Worker 白名单（默认拒绝）**：强制新原生会话、不注入 Topic Brief/Memory、过滤非必需额外 MCP；在服务端采用**默认拒绝（default-deny）的 MCP 工具白名单**，仅放行明确允许的当前工作区/提交输出工具，默认封堵所有跨线程发现、历史读取与编排工具（包括线程列表预览 [orchestration_tools.rs:466](../crates/cgear-server/src/mcp/orchestration_tools.rs#L466)、搜索摘要、`cgear_thread_read`、`cgear_topic_thread_read`、`cgear_thread_wait`、`cgear_thread_import`、创建线程及嵌套 `delegate_task`）。对外诚实承诺：平台不提供先前讨论与 Topic 记忆；仓库文件本身仍属评审材料。
   * **密钥交付脱敏（防明文经补读泄露给 Lead）**：Topic Worker 首版禁用 `request_secret` 的 `inline` 明文交付（强制走 `file` 模式），并在事件持久化层过滤密钥工具返回值（[secret_tools.rs:222](../crates/cgear-server/src/mcp/secret_tools.rs#L222)、[orchestrator.rs:3277](../crates/cgear-core/src/orchestrator.rs#L3277)），确保 Lead 跨线程补读、历史与导出均无法获取明文。
4. **人类审批守卫与直接路由（避免无意义唤醒 Lead）**：
   * 收紧 [mcp.rs:3455](../crates/cgear-server/src/mcp.rs#L3455) 的 `cgear_pending_request_respond` 并移除 [effect_worker.rs:3441](../crates/cgear-core/src/effect_worker.rs#L3441) 提示父 Agent 调用 `accept` 的文案：凡属于 `command / file-change / permission` 等需要人类确认的高危 `runtime_request`，**禁止由 Lead 自动 `accept`**，且**直接投影到人类 `Needs You` 队列而不无意义唤醒 Lead**；Lead 仅能回复纯澄清类 `user-input`（UI 明确标注来源为 Lead）。
5. **禁止自然语言提权**：聊天中口头授权不修改服务端权限状态。

---

## 4. Memory、Prompt 组装与权威快照注入

### 4.1 记忆并发、权限与时间锚定
* **乐观锁与原子递增**：Brief 修改与 Memory 的 `create / update / supersede / restore` 均要求 `expected_revision`，冲突直接返回明确错误；每次变更与 `topics.revision` 同事务递增，写入 `topic_memory_history` 完整快照（保留 `topic_revision` 供审计与未来增量扩展）。
* **`locked` 防绕过**：`locked = 1` 的条目仅允许用户（非 Agent 会话）创建、修改、解锁、标过时或恢复；Lead 既不能覆写 `locked` 条目，也不能通过 `create / restore` 新建或篡改 `locked` 标记。
* **时间锚定**：在用户输入入口采集发送者时区（导入/缺失保留 `unknown`），Memory 显式保存 `source_anchors_json` 与可选 `event_date`，禁止用 `updated_at` 推断事件发生时间。

### 4.2 有预算的权威快照注入（纯函数 `assemble_lead_prompt` + Golden Tests）
* **L0（静态前缀）**：Lead 角色契约 + MCP 工具规范（按 §3.1 各 Provider 实测原生渠道注入；Codex 现网走 `developerInstructions`，未来若接入实验性 `additionalContext` 可按 `< 4,000` 字节作保守分片）。
* **L1（仓库原生）**：`AGENTS.md` / `CLAUDE.md` 由底层 CLI 原生加载，不重复拼装。
* **L2（有预算权威快照 — 每次原生上下文新建/重建必重注）**：
  * **分项预算**：`Brief` 独立预算（8,000 字节，超限 UI 显式预警）+ `locked` 约束优先常驻，分层摘要预算（`locked` 或 `constraint` 保留 1,200 字节；其余未锁定活跃条目按 200 字节紧凑索引并提示按需调用 `cgear_topic_memory_get`），总记忆预算 12,000 字节，明确标出「已注入 X 条，另有 Y 条可通过 `cgear_topic_memory_list` 查询」。
  * **触发重注条件（三态 `SessionOpenDisposition` + 会话内原生自动压缩事件）**：
    * `ProviderAdapter::open_session` 返回三态结果 `SessionOpenDisposition (resumed | created | unconfirmed)`——解决 Codex 静默恢复失败新建会话（[adapter.rs:912](../crates/cgear-provider-codex/src/adapter.rs#L912)）、Pi 缺失文件仍返回同路径但换 `sessionId` 以及 Claude 延后到 `start_turn` 才确认 `--resume`（[Claude lib.rs:200](../crates/cgear-provider-claude/src/lib.rs#L200)）的问题。凡返回 **`created` 或 `unconfirmed`**，一律保守重注完整权威快照。
    * **区分 C-Gear 主动 compact 与 Provider 会话内原生自动压缩**：现网复用活跃会话时不调用 `open_session`，而 Pi / Codex / Claude 均会发送原生 `ContextCompacted` 事件（Pi 监听 `compaction_end` / `auto_compaction_end`）。对缺乏原生压缩信号的 Provider（当前仅 `Antigravity`），不再每回合无条件重注，也不再根据累计计费 `TokenUsage` 误判回落，而是仅在 `topic_rev` 变化、新建/未确认会话或达到低频兜底间隔（20 回合）时重注；并在 `rollover_handoff` / `context_handoff` 构建历史摘要时严格校验并剥离完整 `[Topic Authoritative Context] ... <topic_brief untrusted_data="true">...</topic_brief> ... <topic_memory_context untrusted_data="true">...</topic_memory_context>` 信封。
  * 会话中途 Brief/Memory 发生更新时，首版在下一正式回合附带紧凑的当前权威快照（或明确 revision 提示引导按需读取），**不做脆弱的异步 Delta 确认状态机**，待后续按各 Provider 真实确认点演进。

### 4.3 Worker 委派上下文（#123，2026-12-28）
Worker 的可见提示仍是 Lead 写的 `task`（即 Lead 的执行计划）。服务端另外为每个 Topic 委派任务组装一份 `DelegationContextRecord`，存于 `delegated_task_contexts`（与 #125 的 `acceptance` 字段分离，本表不含验收条件；验收条件如何引用这些原话见 §4.4）：
* **用户原话**：沿委派运行的 `parent_run_id` 回溯到首个由人类发起的 Lead 运行，取其用户消息作为 `request`，并附上此后 Lead 线程中最新的最多 100 条人类消息作为 `correction`（按原文保存，在计入上限前排除自动通知、非人类与已回退消息，避免后台协调消息挤掉人工纠正；若真实人工纠正超过 100 条，以 `omittedCorrectionCount` / `sourcesTruncated` 及提示文案单独标明保留上限截断，与字节截断区分）。自动唤醒派发的任务因此保留原始请求。
* **约束选择**：必选为 Topic 内全部活跃 `locked` 条目；普通 Worker 另附活跃的未锁定 `constraint` / `decision`，不含 `fact` / `open_question`。`topic_memory_entries.project_id` 为空表示整个 Topic，否则只发给该项目的 Worker；Lead 经 `cgear_topic_memory_upsert(projectId)` 设定，`projectId` 必须是已绑定项目。
* **预算与溢出**：`locked` 条目永不截断，目标项目内合计超过 32 KB 时拒绝派发并列出各条目大小；请求原文 8 KB、每条更正 4 KB、合计 16 KB，未锁定条目 6 KB，Brief 4 KB，超出部分以截断标记或省略 ID 标明，可用 `cgear_task_context_get` 读取全文。
* **注入**：`EffectWorker` 在任务运行开始前按当前记录重建并保存上下文，以 `<delegation_context untrusted_data="true">` 段落置于 `[Current request]` 之前。同一 Worker 线程中的非委派运行仅在新建原生会话时重发最近一次上下文。
* **更正与过期**：上下文记录所用消息 ID 与条目修订号。Lead 收到新的人类消息、适用条目变化或 Brief 修订时，进行中任务的上下文标记 `stale` 并列出变化；运行中的 Worker 不被打断，由 Lead 决定 Steer 或取消。排队运行、重试、重启与 `targetThreadId` 续派均按当前记录重建，并在 `changes` 中列出相对上一版（续派时相对同线程上一任务）的变化，已撤回的约束不会复活。
* **盲审**：`blind` Worker 只收到用户原话与适用的 `locked` 条目，无 Brief、未锁定记忆或其他 Worker 内容；`cgear_task_context_get` 对其开放，但只读取本线程任务的上下文。
* **可见性**：`task_status` 返回 `delegationContext` 索引（来源、条目与修订号、过期变化）；Worker 时间线在委派提示上方显示只读的「Delegation context」折叠卡片与「Requirements changed」标记；Topic Memory 编辑器可选择适用项目并在列表中显示项目标签。


### 4.4 用户原话作为验收条件（2026-12-29）
用户在请求中写明的交付物与验收标准，由 Lead 逐字引用进 `delegate_task.acceptance.fromRequest`，不再手工改写进 `criteria`：
* **逐字核对**：服务端在 §4.3 同一批人类消息中查找每条引文（忽略空白差异与 `` ` ``、`*`），找不到即拒绝派发；找到则记录出处消息的 `itemId`、`request | correction` 与发送时间。Lead 因此无法替用户编造要求。
* **按任务选择**：一个请求拆成多个任务时，Lead 只引用该任务覆盖的那部分，不会把全部条件复制给每个 Worker。
* **标注段兜底**：请求带有明确标注的要求段（`Done:`、`Acceptance criteria:`、`Deliverables:`、`Checks:`、`验收标准：` 等，或任意 `- [ ]` 清单项）时，任务必须至少引用其中一行，或以 `acceptance.waive.reason` 说明原因（如先行调查），否则拒绝并列出这些行。没有标注段的请求与以往完全相同。
* **派发时生效，不设确认步骤**：引文是用户自己的话，派发即生效；之后的更正经 §4.3 的 `stale` 提示，不改写已记录的条件。
* **可见性**：Workers 结果卡逐条列出要求及其出处，点击出处跳到 Lead 线程中的原消息；Lead 自拟条件标为「Added by the Lead」，豁免显示理由和被豁免的行。

---

## 5. 编排、跨项目目标路由、暂停控制与 Session 轮换

### 5.1 跨项目目标路由（单项目 MVP 即需具备）与盲审参数
* 因为 Lead 永久驻留 `topic_scratch`，**即使只绑定 1 个用户仓库，Lead 派 Worker 也是跨 `project_id` 编排**。因此自 Phase 2（首次开放委派）起必须实现：
  * 明确的目标项目解析 `(environmentId, projectId)`（单绑仓库自动解析为主项目；多仓未设主项目且未传 `projectId` 时拒绝派发）；
  * 在目标用户仓库（而非 Lead 的 `topic_scratch`）上创建 Worktree 与子线程（修正 [orchestrator.rs:1101](../crates/cgear-core/src/orchestrator.rs#L1101) / [9577](../crates/cgear-core/src/orchestrator.rs#L9577)）；
  * 基于 **Topic 委派归属关系** 的跨项目线程访问授权（修正 [mcp.rs:3495–3521](../crates/cgear-server/src/mcp.rs#L3495) 仅允许同 `project_id` 访问的限制，允许 Lead 读取其在本 Topic 下派生的子线程，且严禁越界访问未授权项目）。
* `delegate_task` 正交参数：`isolation: 'shared' | 'worktree'`、`contextPolicy: 'normal' | 'blind'`、可选 `targetThreadId`（Phase 4 补齐多仓选择 UI 与 `blind` 盲审）。
* **Worker 续派必有完整回报闭环（单活跃委派 + 按 `run_id` 归属）**：
  * Lead 需要让已有 Worker 线程继续修改并汇报结果时，不走创建普通 Run（`delegated_task_id = NULL`）的 `cgear_thread_send`，而是通过 `delegate_task(targetThreadId)` 创建一条**新的 `DelegatedTask`（复用原 `child_thread_id`）**，独立记录本次续派的 `delegation_grant`、结果、确认与完成唤醒；`cgear_thread_send` 仅用于不要求独立任务回报的运行中轻量 Steer（且 Steer 失败不静默退化为丢失回报的普通排队消息）。
  * **身份不变量**：首版**只允许对空闲 Worker 执行续派**（同一 `child_thread_id` 至多存在 **1 条非终态 `DelegatedTask`**）；关键的**审批响应与完成确认入口**按 `run_id → delegated_task_id` 精确绑定，不对全仓无关历史查询做过度重构。
* **Worker 角色预设（#129 第一阶段，仅本机）**：预设存于 Lead 所在环境的 `worker_presets` 表，只能由用户通过 Settings → Worker Presets（`/api/worker-presets`，需 `access:write`）增删改和复制；Agent 只能经 `orchestrator_capabilities.workerPresets` 读取。`delegate_task(presetId)` 仅填充调用方未显式传入的 model/thinking、`interactionMode`、`isolation` 与 `role`，并以 `runtimeCeiling` 继续收窄 `runtimeMode`；`blind` 预设强制 `contextPolicy: 'blind'`。显式字段覆盖预设并记入 `preset.overrides`。预设模型缺失时报错，不静默换模型。`delegated_tasks.preset_json` 保存派发时的预设名、修订号、职责说明与覆盖项，EffectWorker 将职责说明作为 `## Worker role` 写入该 Worker 的开会话指令。预设不保存项目、Topic、任务或密钥，执行仓库仍由当前 Topic 解析。第一阶段拒绝 `presetId` 与 `targetThreadId` 或跨机目标同时使用；远端主机待 #128 的 Link 权限模型落地后再接入。
* 非 `blind` Worker 默认附带简洁**证据合同**（改动清单 / 运行命令与真实输出 / 未验证项及原因 / 阻塞选项与后果）。

### 5.2 复用既有汇报机制、四维正交状态与统一 `Needs You`
* **四维正交状态派生（互不覆盖）**：Topic 的运行时呈现严格拆分为四个独立派生维度：
  1. **自动推进态**：`active | paused`（源自 `topics.automation_paused`）；
  2. **执行态**：`runningWorkerCount`（活跃子线程/运行中 `delegated_tasks`）；
  3. **待办态**：`pendingAttentionCount`（源自服务端 `PendingAttentionItem` 投影）；
  4. **连接态**：`connected | stale`（源自所属 Environment 连接状态，断线时显式标明数据可能过期）。
  * **暂停与执行可同时存在**（例如「自动推进已暂停 · 2 个 Worker 运行中 · 1 项待处理」）；最后一个 Worker 完成后运行数归零，**绝不自动将 Topic 标为 `done`**。
* **一键暂停 Topic 自动推进（`topics.automation_paused`）与连续自动推进预算**：
  * 使用独立字段（不复用会被中断、手动排队恢复和重启恢复改写的 `threads.queue_held`）——暂停期间**用户仍可正常与 Lead 对话**，正在跑的 Worker 正常完成并保留结果与 `Needs You` 项，但服务端统一阻止**已排队唤醒、自动唤醒、`/goal` 续跑、重启自动续跑及新的自动派发**；用户显式恢复后再按合并规则统一投递积压结果。
  * **防无限烧额度**：`max_auto_turns_per_human_turn`（默认 15，0 为不限）限制单次人工触发后的连续自动推进回合数，耗尽时自动置 `automation_paused = 1`、`automation_pause_reason = 'auto_turn_budget'`，并向 `Needs You` 发出提示等待人类确认继续。手动暂停记为 `'manual'`，恢复时清空；通知只对预算耗尽打断用户，手动暂停只保留在 Needs You（#126）。
* **复用 `CompletionDelivery::Acknowledged` + 汇总中断兜底**（[orchestration.rs:621](../crates/cgear-contracts/src/orchestration.rs#L621)）：仅当 Lead 通过 `task_status` 或 `cgear_thread_read` **实际读取终态结果内容**时才标记 `Acknowledged`（列表查询不误消费）；`cgear_topic_thread_read` 历史补读只读不写，不触发 ACK。`Acknowledged` 只抑制重复唤醒，不代表结果已向用户汇报，汇报状态按下述结果身份记录判断。
  * **2026-12-27 更正（#121、#122）**：上一条原先写明 `cgear_topic_thread_read` 读取也会标记 `Acknowledged`（实际无此副作用，见 #122 的读取语义），并要求不引入单独 `ReportedState`、以“记录的回合异常结束”触发重新汇总入口，现均已更正。原投影按“同线程有更晚的成功回合”清除待办，无关对话也会让结果消失。现由 `delegated_result_reports` 按结果身份 `(taskId, childRunId)` 记录应汇报它的 Lead 回合，与服务商接收、结果读取分开：
    * 仅当该回合成功结束且确实收到结果时记为已汇报。尚未被服务商接收的中途 Steer 不算。
    * 汇总回合失败、中断或取消后（含在唤醒确认前手动停止），结果保留在 `Needs You`。无关的成功回合、打开 Chat、`task_status`、补读历史和 `cgear_task_dispose` 都不能清除它。
    * `Needs You` 与 `ApprovalBar` 的 `Re-summarize` 发送 `leadResummarize`。它按持久化结果生成一条人类消息，沿用普通消息的权限上限、授权快照和排队规则，暂停自动推进时仍可用；该回合不能派发或向 Worker 发消息，MCP 只开放读取类工具（不能写 Topic Memory，也不能经 `cgear_submit_output` 改写旧回合的结构化输出）。重复点击与多客户端只生成一个回合；批次中任一身份过期即整批拒绝，客户端随即重新拉取待办。排队中的请求只能开始或取消，不能编辑或 Steer。单次最多 40 个结果，只清除本次覆盖的结果。
    * 限制绑定在该回合上，因此它结束后（成功、失败或中断）都不会触发用量限额续跑、重启续跑或 `/goal` 续跑，回复中引用的目标完成或取消标记也不改变现有 Goal；未汇报的结果保留，等待人工再次请求。普通回合不变。
    * 迟到的自动 Steer 回退在入队事务内核对归属，只重发原回合仍欠的结果；已被重新汇总、汇报、读取或撤销的结果不再投递，全部失效时不产生回合。
    * 新回合不能复用已有的 `runId`（同一 `commandId` 重放仍返回原回执），避免无关对话接管旧回合应汇报的结果。
    * 跨机 Peer 委派（`remote_delegations`）不在本投影内。
* **2026-12-28 结果验收（#125，第一部分）**：`Acknowledged` 与 `Completed` 只表示结果已投递和已读取，不表示已验收。可选的 `delegate_task.acceptance` 策略让验收成为独立状态（`pending | accepted | changes_requested | blocked`），证据按 Worker 运行的检查点核对并绑定其 `revision`；只有策略中的 `acceptor`（Lead、用户或盲审 Worker）能决定，Lead 不能覆盖评审。不带策略的委派保持原流程。Workers 列表为这些任务显示结果卡（结论、证据、未验证项、阻塞项，用户为验收方时提供 Accept / Request changes / Mark blocked）。**2026-12-31 第二部分已落地**：支持有限返工链（`reworkOfTaskId` / 复用 `targetThreadId`，沿用逻辑链上限且不可上调，已验收或最新尝试仍在运行/待采集证据时拒绝继续返工）、基于规范化证据与失败签名的无进展早停（连续重复两次即 `no_progress` 停止）、预算耗尽或无进展后仅允许用户裁决并在 `Needs You` 按逻辑链去重为单一待办。细节见 [orchestration.md](t3/orchestration.md)。
* **投递前持久化合并窗口（8 秒）**：
  * 在 `notification_mailbox` 投递给 Lead **之前**设置持久化 `deliver_after` 合并窗口（最大 **8 秒**），避免空闲 Lead 收到第 1 个结果就立刻开回合、或运行中 Lead 被逐条 Steer；若该批次所有并发子任务提前全部完成则立刻投递；人类 `Ask` / 密钥请求立即呈现不等待。
  * **统一预算函数（覆盖首次合并与撤回重组）**：`merge_waiting_completion` 与 [withdraw_waiting_completion](../crates/cgear-core/src/orchestrator.rs#L10614) 必须共用同一个预算格式化函数，严格执行**总字节上限 `24,000` bytes**（远低于现有 [orchestrator.rs:10685](../crates/cgear-core/src/orchestrator.rs#L10685) 的 96,000 字节拆分阈值），且**省略引用索引计入总预算**；单条按头尾截断，若连紧凑引用索引自身也超出总预算，则只输出可容纳的前 K 条 `threadId / taskId / status` 并附带分页尾注（`... 另有 M 项已完成任务，请调用 cgear_topic_get 或 task_status 分页查看`）。
* **统一 `Needs You` 服务端投影（覆盖冷启动密钥请求）**：
  * 由于现有 `ThreadShell.pendingRequestCount` 不包含 `TurnItem` 中的密钥请求（[secret_tools.rs:186](../crates/cgear-server/src/mcp/secret_tools.rs#L186)），由服务端在 `ShellStream` 直接聚合下发 `PendingAttentionItem` 摘要（含 `runtime_requests`、待处理密钥请求、自动暂停与汇总中断，绝不含密钥值），确保从未打开过的折叠 Worker 在刷新冷启动后仍准确显示待办。
  * 回答前服务端实时核查该子线程当前请求是否仍为 `pending` 且 ID 匹配，否则返回冲突（HTTP 409 / WS 冲突回执）并刷新卡片。

### 5.3 Provider Session 轮换（基于 `session_epoch` 的严格代次隔离）
* **运行与审批护栏**：当 Lead 自身存在活跃 `Run` 或未决 `runtime_request` 时**禁止直接 Rollover**（须先完成/取消或处理完审批）。
* **持久化代次边界（防崩溃回滚到旧会话）**：
  * Rollover 在 SQLite 事务内递增 `threads.session_epoch += 1`、清空 `active_provider_thread_id`、写入异步 `StopSession(old_epoch)` Effect，并绑定新代次的 MCP 凭证。
  * 任何原生会话恢复逻辑（[effect_worker.rs:102](../crates/cgear-core/src/effect_worker.rs#L102) / [projection.rs:1958](../crates/cgear-core/src/projection.rs#L1958)）**只允许查询并恢复 `provider_sessions.session_epoch == threads.session_epoch` 的原生会话**，且结合三态 `SessionOpenDisposition (resumed | created | unconfirmed)` 判定是否重注权威快照（`created` / `unconfirmed` 均保守重注），彻底杜绝 Rollover 后立即崩溃重启时误恢复旧 Session 或静默新建会话失忆。
* **常驻 Thread 的热路径有界读取**：
  * `EffectWorker` 启动回合与 `ThreadStream` 首屏加载按当前 `session_epoch`（或最近 N 条 Run / Item / Delegation / Checkpoint）做有界分页读取，避免常驻数周、上万回合的 Topic 出现 O(N) 性能退化。
* 新代次会话按结构化优先顺序装载：
  1. 权威 `Topic Brief` + 活跃 `Memory`；
  2. 结构化状态引用（关联项目/Worktree、活跃任务/Thread/Run/Ask、已关联 PR/Checkpoint）；
  3. 按字节预算（对齐现有 16,000 字节便携上下文基准）保留最近完整对话项 + 明确省略数量与 `itemId` 范围，供 `cgear_topic_thread_read(threadId, itemId?, before?, after?, query?, cursor?, maxBytes?)` 精准补读，并做历史斜杠命令防误触发处理。

### 5.4 Lead 专用 MCP 工具清单
| 工具名 | 权限 | 说明 |
| :--- | :--- | :--- |
| `cgear_topic_get` | Lead / 非 blind Worker | 读取 Brief、关联项目、活跃子任务投影与 Memory 概览 |
| `cgear_topic_memory_list` | Lead / 非 blind Worker | 分页/按 `kind`/`status` 列出 Memory 摘要与 `slug` |
| `cgear_topic_memory_get` | Lead / 非 blind Worker | 按 `slug` 读取完整 Memory 与来源锚点 |
| `cgear_topic_memory_upsert` | **仅 Lead** | 按 `slug` 写入/更新（强制 `expectedRevision`，禁止触碰 `locked=1`；可选 `projectId` 限定适用项目） |
| `cgear_topic_memory_supersede` | **仅 Lead** | 将非 `locked` 条目标记为 `superseded`（强制 `expectedRevision`） |
| `cgear_task_context_get` | Topic Worker（含 blind） | 读取本线程任务的委派上下文：无参数返回索引与过期变化，`itemId` / `slug` / `brief` 按字节分页返回全文（见 §4.3） |
| `cgear_topic_thread_read` | **仅 Lead** | `(threadId, itemId?, before?, after?, query?, cursor?, maxBytes?)`，有界分页、精准与相邻补读（见下） |
| `cgear_topic_ask` | **仅 Lead** | 同环境跨 Topic 只读提问（Issue #182）：首次需用户允许（`once`/`always`，可从 UI/API 撤销）；目标 Lead 处于只读模式回答（不可委派、不可改 Memory、不可再发起跨 Topic 提问、不自动恢复暂停状态）；拒绝已归档目标；计入提问方 `max_auto_turns_per_human_turn` 预算；仅回传带来源与时间的有界摘要，绝不暴露原始 Memory、`topic_scratch` 或完整对话；双方时间线均可见。 |
| `cgear_git_status` | Lead（及普通线程） | 只读 Git 状态摘要（分支、HEAD、ahead/behind、有界 dirty/untracked 列表）；支持 `projectId` 或授权 Worker `threadId`，拒绝 `topic_scratch`、未绑定项目与 `blind` Worker |
| `cgear_git_diff` | Lead（及普通线程） | 只读、字节有界 Git diff（支持 `statOnly`、`staged`、`baseRef`/`headRef`、`path`、`maxBytes`）；禁用外部 diff/textconv/pager，严格校验 ref/path 并拒绝 `topic_scratch`、未绑定项目与 `blind` Worker |
| `cgear_git_log` | Lead（及普通线程） | 只读、条数与字节有界 Git 提交历史（`limit` 默认 20、最大 50，支持 `ref`、`path`、`maxBytes`）；拒绝内部目录、未绑定项目与 `blind` Worker |
| `cgear_file_read` | Lead（及普通线程） | 只读、路径监禁、字节/行有界的绑定项目或 Worker worktree 文件读取（`path`、`startLine`、`maxLines`、`maxBytes`）；拒绝绝对路径、越界 symlink、`ServerInternalPaths`、内部运行时 cwd 目录、未绑定项目与 `blind` Worker |
| `cgear_file_search` | Lead（及普通线程） | 只读、有界的文件内容（`mode: "content"`）或路径（`mode: "paths"`）检索；自动过滤越界与 `ServerInternalPaths` 命中，拒绝未绑定项目与 `blind` Worker |
| `pull_request_read` / `pull_request_list` / `issue_read` / `issue_list` / `read_pull_request_guide` / `list_thread_pull_requests` / `ci_logs` | Lead（及普通线程） | 复用既有只读 PR/Issue/CI 查询工具；支持 `projectId` 或授权 `threadId`（Lead 省略时默认解析为 primary 或唯一绑定项目），拒绝未绑定项目与 `blind` Worker |
| `issue_create` / `issue_update` / `issue_comment` / `link_issue` / `unlink_issue` | Lead（及普通线程） | Issue 创建（GitHub & Forgejo `title`/`body`/`labels`）、更新（`title`/`body`/`state`/`labels`）、评论与关联；Lead 通过 `resolve_effective_project` 自动解析主绑定项目并校验远端仓库归属，`blind` Worker、`TopicAsk` 与 `result_recovery` 一律禁止 |
| `preview_status` / `preview_open` / `preview_navigate` / `preview_snapshot` / `preview_click` / `preview_type` / `preview_screenshot` / `preview_console` | Lead（及普通线程） | 共享浏览器预览工具，保留既有 loopback URL/origin 与 archived/fenced/handoff 校验；`blind` Worker、`TopicAsk` 与 `result_recovery` 一律禁止 |
| `schedule_task` / `list_scheduled_tasks` / `delete_scheduled_task` / `run_scheduled_task_now` | Lead（及普通线程） | Topic 级与绑定项目级定时任务管理（无绑定项目的 Topic 仅允许针对 Lead 自身的 `reuse`，拒绝 `new_thread`；保持 `runtime_mode` 上限与跨 Topic 隔离）；`blind` Worker、Topic Worker、`TopicAsk` 与 `result_recovery` 一律禁止 |
| `delegate_task`（扩展） | Lead | `isolation`、`contextPolicy`、明确 `(environmentId, projectId)`、可选 `targetThreadId`（复用原 Worker 线程续派并生成独立 `DelegatedTask` 回报闭环） |

**`cgear_topic_thread_read` 读取语义（2026-12-27，#122）**：

* **范围**：仅返回用户/助手消息、错误和密钥请求元数据；工具调用、推理、系统记录以及已回退轮次一律不返回。可见性沿用线程可见性检查（解绑项目后立即失效）。读取不写库，不触发结果 ACK。
* **分页**：按不可变的 `turn_items.history_seq`（响应中的 `position`）从新到旧翻页，页内按插入顺序正序；排队消息提升时仅调整展示用 `turn_items.ordinal`（移至末尾），不影响历史游标与快照。单次最多检查 500 条可读消息；载入前先取载荷大小，下一条会使累计超过 2 MiB 时停止。首条总是处理，因此超过 2 MiB 的单条消息独占一次调用，不会卡住游标。工具调用不占扫描额度。
* **续查**：响应不含全局命中总数。`hasMore: true` 表示仍有未检索的历史，即使本页为空也须携带 `nextCursor` 继续；`scanned` 给出本次检查的条数与位置范围。
* **游标与快照**：`cursor` 为字符串，绑定线程、方向、边界位置和首次读取时的最大位置（`snapshotPosition`）。翻页期间追加消息或提升排队消息均不会造成重复或遗漏；回退过滤按每次调用的当前状态执行；流式中的消息按读到时的文本匹配。
* **相邻读取**：`itemId` 配合 `before`/`after`（各最多 10 条）返回原文及前后消息，预算内优先纳入后一条（提案与紧随的否定同时返回），长文本截断并标记 `truncated`。邻居载荷合计上限 2 MiB（锚点不计入，始终返回）；超出的邻居（含单条超过 2 MiB 者）不进入窗口。窗口外内容用 `olderCursor`/`newerCursor` 续读。`itemId` 不可与 `query`/`cursor` 同用。
* **预算**：`maxBytes`（256–24000，默认 16000）限定返回的 `items` 数组序列化后的 UTF-8 字节数，含 JSON 转义。截断按转义后的实际成本保留开头（约三分之一）和结尾；返回的条目总带有原文内容，放不下的邻居留给游标；首条或锚点连一个字符都放不下时报错。
* **参数校验**：类型错误、超出范围（含 `before`/`after` 大于 10）、空白字符串、`null`、未声明字段和未通过校验的游标一律拒绝，不做钳制或忽略；仅放行 Antigravity 附带的 `toolSummary`。游标只校验格式（规范写法）、所属线程、位置关系（`1 ≤` 边界 `≤` 快照）以及快照不超过该线程当前最大位置；不校验签发真实性，手工构造但满足这些条件的游标会被接受，调用方应原样使用返回值。
* **已知限制**：超过预算的单条消息只保留首尾，命中词位于中段时返回文本可能不含该词，且暂无按偏移分段读取。消息载荷本身没有大小上限，匹配和截断需要整条载入，单条超大消息的内存占用随其大小增长。

---

## 6. UI / UX 交互规范（纯两栏、复用 `nsh-shadcn` 现网组件）

遵循 [nsh.json](../nsh.json) 真实 Dark/Light 色板与 [primitives.tsx](../src/ui/primitives.tsx) 紧凑桌面密度（`h-11` 顶栏、`h-6`/`h-7` 控件、`COMPACT_TABS` 分段标签），**不为了 Topic 强行常驻第三个右边栏**：

**2026-12-27 · 跨机待办实现边界（PR #120）**：All Topics 按来源环境与 Topic 聚合待办，同一 Topic 内按执行环境、线程、请求种类及请求 ID 去重。Worker 数仅统计本环境未归档的 Lead 直属 subagent，排除普通 fork。PeerLink 可同步远程待办摘要。处理请求仍需客户端直连执行主机，未配对、断线或目标线程尚不可见时，保留 Needs You 并提示原因。远程审批通过 PeerLink 回传仍未实现。

### 6.1 左边栏（[Sidebar.tsx](../src/ui/Sidebar.tsx) — 方案 A 垂直分层）
* **条件 `Needs You` 入口**：扩展现有 `SidebarMainPage` 新增 `"needs-you"`（与 `Pull Requests`、`Issues` 平级），仅在全局存在待处理项时展示（带珊瑚红 `#EA5D49` 徽标），清零后彻底隐身；点开进入全宽收件箱，支持直接处理或跳入所属 Worker 上下文原地处理。
* **`Topics` 主区（视觉重心）**：
  * 置顶（Pinned）+ 活跃（Active）两段均采用**手动稳定顺序**（绝不因后台 Worker 完成或新回复上下跳位，护住空间记忆）；
  * 平时每个 Topic 严格占 **1 行**（状态点 + 标题 + `needs_you` 计数）；`Archived` 直接复用现网 `FILTER_OPTIONS` 下拉筛选，不在主列表单独占行；
  * **方案 3 临时单行 Worker 指示**：平时彻底隐藏 Worker；仅当用户在主区点开某个 Worker 的对话详情时，在父 Topic 下方**临时挂出 1 行缩进高亮 `↳ Worker`**（`‹ / ›` 切换待办时该行同步更新），点击父 Topic 行或切回 Lead 时立刻自动收起。
  * **跨目标巡检预留位（后续增强，不增首版范围）**：`Topics` 标题旁预留「查看全部（`All Topics`）」入口，与 `Needs You`、`Topic Overview` 形成清晰三入口分工（`All Topics` 看哪些目标还在推进，纯事实投影不调模型生成摘要，点行进 `Overview`、点待办数进按该 Topic 筛选的 `Needs You`；普通独立线程继续留在 `Projects`，不强迫迁移）。
* **`Projects` 次区**：保留现有 `Project → 普通 Thread` 树并支持整体一键折叠、默认折叠空闲仓库；隐藏 `topic_scratch` 内部项目；普通线程右键支持一键「升级为 Topic」或「归入已有 Topic」（归入后从原 Project 列表移走，单一归属不重复）。
* **多仓渐进显露**：单项目 Topic 隐藏仓库标签保持极简；绑定 ≥2 个 Project 时，自动在 Topic 绑定区（附带一句话职责说明）、Worker 列表/DAG 节点和 `Needs You` 卡片上亮出所属仓库标签。

### 6.2 主区（[Workspace.tsx](../src/ui/Workspace.tsx) — `Chat | Overview` 双视图）
在现网 `ChatHeader (h-11)` 右侧提供轻量分段切换 `Chat | Overview`：
1. **`Chat`（默认视图，90% 日常停留）**：
   * 默认展示 **Lead 主对话**；点击 `Needs You` 的 Worker 上下文或从 `Overview` 点进某个 Worker 时，**主消息区直接切到该 Worker 的完整对话**（Header 显示 `← Lead / Worker 名 + 仓库` 面包屑），**绝不强行弹右边栏**。
   * **原地闭环 `ApprovalBar` 与请求身份锚定（复用 [ApprovalBar.tsx](../src/ui/ApprovalBar.tsx) + [SecretRequestCard.tsx](../src/ui/SecretRequestCard.tsx)）**：
     * 待审批、提问与密钥卡直接停靠在消息区正下方、输入框正上方；多条并行待办时提供 `‹ 1/2 ›` 轻翻页，**左右切换同步更换上方的主消息上下文与左边栏临时 `↳ Worker` 指示行**。
     * **按请求身份锚定（防多端竞态误批）**：当前聚焦项按 `(environmentId, threadId, requestKind, requestId)` 定位，页码仅负责展示。若本 Topic 有 A、B 两条请求且用户正聚焦 B，另一设备处理了 A 时，主时间线、侧栏临时行与 `ApprovalBar` 均保持指向 B（页码从 `2/2` 平滑变为 `1/1`）；若 B 也被处理，旧操作返回冲突并刷新，绝不误落到下一条。2026-12-28 更正（#156）：锚定项消失后 `ApprovalBar` 不再回落到首条；当请求由别处解决而同一线程的后续请求已在等待或随同一次更新到达时，后续请求须经 `Next request` 才显示卡片，避免进行中的点击、数字快捷键或输入落到另一条请求上。
     * **清零停留与显式返回（2026-12-28 更正，#156）**：原条款「清零后自动回到 Lead 对话」作废（另一设备处理待办也会打断本端的阅读与输入）。待办变化本身不再切换线程、移动焦点或改动草稿，只有用户的显式操作才导航：
       * 正在查看的 Worker 所锚定的请求及本 Topic 其余待办全部清零时停在原处，显示不抢焦点的行内提示 `All requests handled` 与 `Return to Lead` 按钮；点击后按原有线程选择路径回到 Lead **并恢复原 Lead 输入框草稿**（即便其他 Topic 仍有待办）。切换线程、Topic 或环境、关闭提示或出现新待办时清除该提示；未锚定过本线程请求的 Worker 不显示。
       * 锚定请求消失而仍有其他待办时停在原处，提示 `Request handled`，点击 `Next request` 才打开下一条；`‹ / ›` 照旧。
       * 本端已解决且服务端接受（批准、拒绝、回答、密钥、恢复、重新汇总）时自动前进到当前线程的下一条请求并直接显示卡片；Lead 视图的翻页条可前进到本 Topic 的下一条。任何情况下都不切换当前线程：只剩其他线程的请求时仍提示 `Request handled` / `Next request`。失败或被拒绝的响应不算本端解决。
       * 锚定项消失后若已观察到本 Topic 列表在线且为空，之后到达当前线程的请求直接显示卡片并清除提示，不论旧请求由谁解决。
       * 环境断线或尚未同步完成时不作任何「已处理」判断。
   * **显式 Worker 执行权限**：在创建 Topic 与 [ComposerToolbar.tsx:161](../src/ui/ComposerToolbar.tsx#L161) 权限选择器中，显式展示并允许调整 Worker 实际生效权限上限（默认继承用户所选权限并与 Host/会话取交集）。
   * 支持 `cgear://thread/<id>` 反幻觉深链接（编造 ID 渲染灰字删除线）。
2. **`Overview`（Topic 详情页，按需全宽展开）**：
   * **Workers 区域（`List | Graph (DAG)` 切换）**：默认 `List` 按待处理/运行中/已完成分组；可一键切到全宽动态 **DAG 拓扑图**（以 Lead 为根连向各并行/续派 Worker 节点，标注仓库、分支与状态，卡点节点亮 `#EA5D49`），点击任意节点直接跳入该 Worker 的 `Chat` 上下文。
   * **Topic Brief & Memory**：全宽直接编辑 `Topic Brief` 与结构化 Memory（支持 `locked` 锁定、`superseded`、乐观锁冲突提示、完整 revision 历史对比/恢复、单向导出 Markdown）。
   * **Scope & Sessions**：管理 0~N 个关联 Project（主项目 + 一句话职责备注 + 解绑前检查）、`暂停 / 恢复自动推进`、连续自动推进上限配置、查看 Session 代次与一键 Rollover、归档 Topic。

### 6.3 既有 `RightPanel`（[RightPanel.tsx](../src/ui/RightPanel.tsx)）
* 回归纯粹的按需代码检查定位——**默认关闭**，仅在用户主动查看某个 Worker 的 `Changes / Files / Terminal / PR` 时打开。

---

## 7. 分阶段实施路线与必测集成用例

| 阶段 | 交付范围 | 关键验收 |
| :--- | :--- | :--- |
| **Phase 0：四 Provider 协议基线探针** | 零 LLM 协议握手实测 Codex/Claude/Pi/Antigravity 的只读参数、Prompt 注入渠道与会话恢复错误码（真实写拒绝与 compact 后重注验收移交 PR-1B） | 输出协议能力与陷阱基线矩阵，明确各引擎的目标门控级别与 PR-1B 行为验收项 |
| **Phase 1：Topic 最小闭环** | `AggregateKind::Topic` + 稳定 Lead Thread（固定驻留专属隐藏 `topic_scratch`、`threads/provider_sessions.session_epoch`、热路径有界读取）+ 首版 Lead 门控 + 单项目绑定 + Brief/版本化 Memory（含 `locked` 与完整历史）+ 有预算权威快照注入（含三态 `SessionOpenDisposition`）+ 左边栏 Topics 与 `Overview`（List 版） | 重启、断线重连、并发写冲突、拒绝误删项目/Scratch/Lead 均通过；万回合 Topic 启动回合耗时有界 |
| **Phase 2：委派编排与收口体验** | **跨项目目标路由（Scratch Lead → 目标 User Project Worktree 与跨项目访问授权）** + 沿原始任务继承并取交集的 `delegation_grant` + **`delegate_task(targetThreadId)` 空闲续派与 `run_id → delegated_task_id` 精确归属** + 统一 MCP 白名单（含普通 Topic Worker 边界）+ **人类审批守卫（直达人类不误唤醒 Lead）** + **独立 `topics.automation_paused` 暂停控制与连续推进预算** + 全局 `Needs You` + `ApprovalBar` 同步切主区 Worker 上下文 + 临时单行 `↳ Worker` 指示 + 证据合同 + 投递前 8 秒持久化合并窗口与 24 KB 统一预算 | 跨项目委派与 Worktree 归属正确；普通 Worker 无法越权建线程/代答高危审批；续派任务归属不串；低权限历史任务不被提权；暂停期间可正常与 Lead 对话且不自动唤醒；`‹ / ›` 切换同步换上方消息 |
| **Phase 3：Provider Session 轮换 & Overview DAG** | 基于 `threads/provider_sessions.session_epoch` 的强制新 Session（含轮换后立即崩溃重启不误恢复旧会话、运行/待审批时禁止轮换）+ `created / unconfirmed` 保守重注权威快照 + 结构化引用 + `cgear_topic_thread_read` 精准补读 + **`Overview` 的 `Graph (DAG)` 拓扑视图** | Worker 运行中轮换 Lead Provider，完成结果准确投递回同一 Lead；轮换后崩盘重启或静默恢复失败均不失忆；DAG 节点直跳 Worker 上下文 |
| **Phase 4：本机多仓选择与盲审策略** | 多项目 Topic 主项目/目标仓选择 UI 与校验 + `contextPolicy: blind`（默认拒绝 MCP 白名单封堵列表/搜索/历史/wait/import/嵌套委派） | 多仓派发落入正确仓库，盲审子线程无法读取平台历史与 Topic Memory |
| **Phase 5：跨机器与增强能力** | Peer 远程委派/Ask 完整联动 + **`All Topics` 跨目标巡检页** + 可撤销父子归档级联 + Markdown 导出 + 零散线程自动聚类建议 + 可选 Delta 增量优化 | 断网重连、撤销归档、重复投递均正确收敛；`All Topics` 纯事实投影零模型开销 |

### 第一批必过集成测试（12 项）
1. 两端以同一 `expectedRevision` 并发修改同一 Memory，一次成功，一次返回冲突；Lead 尝试改写/恢复 `locked=1` 条目被拒。
2. Worker 运行中对空闲 Lead 执行 Provider Session 轮换（`session_epoch += 1`）并模拟轮换后立即崩溃重启：不误恢复旧原生会话，Worker 完成后通知精准投递回同一 Lead 且仅投递一次；Lead 运行中或有未决审批时轮换被拒。
3. Worker 提问后自行取消或变更，旧 `Ask` 卡片提交返回冲突且无法批准；Lead 尝试通过 `cgear_pending_request_respond` 自动批准高危命令被拒；折叠 Worker 发起的密钥请求准确出现在 `Needs You` 安全入口中。
4. Lead 通过 `task_status` 或 `cgear_thread_read` 读到终态结果内容后标记 `Acknowledged`，自动合并汇报不再重复唤醒；普通分页列表查询不误消费，`cgear_topic_thread_read` 历史补读无 ACK 副作用。`Acknowledged` 本身不清除汇总待办：按 `(taskId, childRunId)`，仅应汇报该结果的回合成功结束且实际收到结果后才清除；汇总中断后可经 `leadResummarize` 显式恢复（2026-12-27 更正，#121、#122）。
5. 低权限设备派出的任务尚未完成时，高权限设备发普通消息不得放大旧任务完成后的自动唤醒授权（沿原始 `parent_run_id` 继承并取交集，原会话吊销后禁止新派发）；Lead 通过 `delegate_task(targetThreadId)` 续派原 Worker 后必收到独立完成回报；开启 `topics.automation_paused` 后仍可正常与 Lead 对话，运行中 Worker 正常完结但暂停自动唤醒，恢复后统一收口。
6. Lead 门控下逐一实测原生文件工具、命令执行、直接/代理 MCP 工具与子代理权限（`enforced` 引擎真拦截；普通 Topic Worker 默认无法调用建线程/嵌套委派/代答审批；单项目 Topic 下 Scratch Lead 派出的目标仓 Worker 正常按 `delegation_grant` 可写且 UI 显式展示实际生效权限）。
7. 两个 Topic 各自持有独立 `topic_scratch` 且不出现在普通项目列表/枚举中，跨 Topic 按 ID 直查 Scratch 被拒；禁止直接删除 Scratch 或仍绑定在 Topic 中的 Project。
8. 同一 Topic 关联两个本地仓库并分别派发任务，Worktree、Diff 与审批归属完全正确；未指定主项目且未传 `projectId` 时明确报错。
9. 超过 10 个 Worker 同时完成（含首次合并与撤回重组），合并汇报（含省略引用索引）严格 ≤ `24,000` 字节且可按 `threadId` 补读。
10. 解绑已关联的 `user` Project 时，Lead 保持在固定 `topic_scratch` 上不受影响、历史 Checkpoint/Diff 不串仓、原有 Worker 历史不丢失；且模拟 10,000 回合 Topic 时热路径启动回合与详情首屏保持有界耗时。
11. **冷启动密钥待办**：从未打开过的折叠 Worker 仅有一条待处理密钥请求，刷新页面冷启动后 `Needs You` 仍准确显示 1，处理后清零，且服务端 `PendingAttentionItem` 摘要绝不含密钥明文。
12. **多端竞态与四维状态正交**：同一 Topic 存在 A/B 两条待办，本端翻到 B（`2/2`）时另一设备处理 A → 本端主时间线、侧栏临时行与 `ApprovalBar` 保持锁定 B（页码变 `1/1`）；处理完 B 后停在当前线程，点击 `Return to Lead` 才回 Lead 并恢复原 Lead 草稿（即使其他 Topic 仍有待办；2026-12-28 更正，#156，原为自动回 Lead）；暂停自动推进期间并行 Worker 跑完后运行数归零，Topic 绝不自动变为 `done`，断线时显式标明状态可能过期。
