# C-Gear `Topic + Lead Agent` Specification

A **Topic** pairs a long-lived goal, structured memory, and 0..N bound projects with a single persistent **Lead Agent** thread. Execution, delegation, approvals, and notification delivery reuse C-Gear's existing `Orchestrator` and SQLite WAL database ([schema.sql](../crates/cgear-core/src/persistence/schema.sql)).

---

## 1. Domain Boundaries

| Concept | Responsibility |
| :--- | :--- |
| **Project** | User workspace directory, Git repo(s), project scripts, and access scope. |
| **Thread Group** | Visual sidebar grouping and bulk organization. |
| **Thread** | Conversation timeline, Runs, RuntimeRequests, and DelegatedTasks. |
| **Provider Session** | Native CLI context session (Pi / Codex / Claude / Antigravity / ACP). |
| **`/goal`** | Single-thread autonomous continuation loop. |
| **Topic** | Long-lived Brief, versioned Memory, 0..N Project bindings, and a stable Lead Thread. |

- **Lead Thread ownership**: Lead threads have `threads.project_id = NULL` (owned directly by the Topic; there is no `topic_scratch` pseudo-project). When running in `read_only` mode, `TopicAsk`, or with 0 bound projects, the Lead runs in an internal runtime directory `<data_dir>/topic-cwd/<topic_id>` (protected by bidirectional `overlaps_topic_cwd_root` guards and never registered in `projects`). When projects are bound, project-scoped operations resolve via `resolve_effective_project(thread)`; 0 bound projects returns `409 topic_no_bound_project`.
- **Lifecycle**: Topics support archiving (`status = 'active' | 'done' | 'archived'`). Deleting a bound user Project is blocked (`ON DELETE RESTRICT`) until unlinked from the Topic; unlinking is blocked while Topic Workers are actively running in that Project.

---

## 2. Data Model & Invariants

Authoritative DDL lives in [crates/cgear-core/src/persistence/schema.sql](../crates/cgear-core/src/persistence/schema.sql). Key tables and extensions:

- **`topics`**: `id`, `slug`, `title`, `brief_md`, `brief_revision`, `lead_thread_id` (UNIQUE), `lead_mode` (`read_only | full`), `strict_enforcement`, `worker_runtime_ceiling`, `auto_dream_enabled`, `last_dream_at`, `last_dream_run_ordinal`, `dream_state`, `automation_paused`, `automation_pause_reason` (`manual | auto_turn_budget`), `max_auto_turns_per_human_turn` (default 15, 0 = unlimited), `default_model_selection_json`, `status`, `revision`.
- **`topic_projects`**: Many-to-many bindings `(topic_id, project_id)` with single `is_primary = 1` unique partial index and `ON DELETE RESTRICT` on `project_id`.
- **`topic_memory_entries` & `topic_memory_history`**: Slug-keyed structured entries (`decision | constraint | fact | open_question`), `status` (`active | superseded`), `locked`, optional `project_id` scope, `source_anchors_json`, optimistic-lock `revision`, and full revision snapshots keyed by `topic_revision`.
- **Core table extensions**:
  - `threads`: `session_epoch` (monotonic rollover generation), `attached_topic_id`, `context_policy` (`normal | blind`), `lead_status_cascade_json`.
  - `provider_sessions`: `session_epoch` (recovery queries strictly filter `session_epoch = thread.session_epoch`).
  - `runs`: `delegation_grant_json` (persisted per-run permission ceiling snapshot).
  - `delegated_task_contexts` / `delegated_task_acceptance` / `delegated_result_reports`: Server-assembled worker context, checkpoint-bound acceptance policies, and per-result reporting state.
- **Unified attention projection**: `ShellSnapshot` / `ShellStream` emit lightweight `PendingAttentionItem` records keyed by `(environmentId, threadId, requestKind, requestId)` covering pending `runtime_requests`, pending secret requests, auto-turn budget pauses, and interrupted Lead summaries (never containing secret plaintext).

---

## 3. Permission Model, Lead Modes & MCP Allowlists

### 3.1 Lead Modes (`read_only` vs `full`)
- **`read_only` (default)**: Coordinator-only gating (`CoordinatorReadOnly`), external MCP isolated, `cwd = <data_dir>/topic-cwd/<topic_id>`. Providers declare gating enforcement (`enforced` for Codex/Claude/Pi with tool/sandbox restrictions; `advisory` for Antigravity). `strict_enforcement` defaults to `0` (`false`, allowing advisory providers) and is opt-in per Topic to reject `advisory` providers; `TopicAsk` always enforces strict gating.
- **`full`**: Disables read-only coordinator gating and external MCP isolation; `cwd` resolves to the primary (or sole) bound project's workspace root. Execution remains bounded by `min(Host, Session, thread.runtime_mode)`.
- Switching `lead_mode` or `cwd` forces session close/reopen on the next turn and re-verifies `latest_topic.lead_mode` after `open_session()`.

### 3.2 Delegation Grant Inheritance & MCP Boundaries
1. **Per-run grant**: Human-initiated Lead runs snapshot `delegation_grant = min(Host, PairedSession, PeerLink, topic.worker_runtime_ceiling)` plus `grantedBySessionId`. Automatic wakeups inherit from the triggering task's `parent_run_id`, intersecting across merged batches and checking live session revocation. Steers never escalate permissions.
2. **Lead MCP allowlist**: Allows read-only repo inspection (`cgear_file_read`, `cgear_file_search`, `cgear_git_status`, `cgear_git_diff`, `cgear_git_log`, `cgear_worktree_*`), PR/Issue/CI read & collaboration tools, browser preview/HTML tools, Topic-scoped scheduled tasks, Topic Memory/Query tools, and delegation (`delegate_task`, `task_status`, `task_cancel`, `cgear_thread_send`). Scoped strictly to bound Projects and authorized child threads.
3. **Worker boundaries**: Ordinary Topic Workers cannot create standalone threads, answer high-risk approvals, or use `request_secret` with `delivery="inline"` (forced to `file` / `secret_ref`, redacted in persistence).
4. **`contextPolicy: "blind"` Workers**: Start fresh native sessions with only locked `always` memory and no Topic Brief or source messages, and run under a **default-deny** MCP allowlist blocking cross-thread discovery, history reads, waits, imports, and nested delegation.
5. **Human approval guard**: High-risk `runtime_requests` (`command`, `file-change`, `permission`) cannot be auto-accepted by Lead via `cgear_pending_request_respond` and route directly to human **Needs You** without waking Lead. Lead may only answer clarification `user-input` prompts.

---

## 4. Memory, Prompt Assembly & Delegation Context

### 4.1 Memory Concurrency, `locked` Entries & Anchors
- Brief updates and edits to existing Memory entries require `expectedRevision`. Omit it for creation. Each mutation increments `topics.revision` in the same transaction.
- `locked = 1` entries can only be created, edited, unlocked, superseded, or restored by human callers (never by Lead).
- Entries record `source_anchors_json` (`threadId`, `messageId`, `sentAt`, optional `timeZone`) and optional `event_date`.

The Overview editor and `cgear_topic_memory_upsert` accept a one-line `summary` of up to 120 characters. A blank or omitted summary uses the first line of the body, truncated to that limit. The `injectionScope` setting applies to all four memory kinds. Omit it on update to keep the existing scope.

| Injection scope | Lead | Normal Worker | Blind Worker |
| --- | --- | --- | --- |
| `on_demand` (default) | Index | Index | Hidden |
| `always` | Bounded body | Body | Body only when locked |
| `lead_only` | Index | Hidden | Hidden |

Index rows show slug, kind, summary and any review date. Fetch relevant bodies by slug with `cgear_topic_memory_get`. Workers cannot list, read or retrieve history for Lead-only notes. The Lead snapshot flags due entries with `[needs_review]`. Overview shows **Needs review** and counts saved task contexts that included the row or body in the prompt, once per task. Counts exclude budget omissions, Lead turns and retrievals.

The Lead saves user corrections, preferences and cross-task decisions immediately with a summary and source anchor. Keep one-off implementation details, repository facts, secrets and transient state out of memory. Supersede stage-specific decisions and resolved questions when their Issue or PR merges.

#### Auto-Dreaming (#231)

**Settings → Auto-Dreaming** defaults to on. An active Topic qualifies after 24 hours since creation or the last successful consolidation, with at least 10 new human Lead turns or 5 newly settled Workers. Automation must be unpaused, the Lead idle and Workers inactive. **Memory → Consolidate Now** also works with automatic consolidation disabled or paused. Archived Topics cannot start a run. The header shows progress and the time of the last success.

The server uses the enabled Pi instance and defaults to `auto/deepseek-v4.1-flash`. Set `CGEAR_DREAM_MODEL` on the server to choose a different Pi model. The model receives human messages, Worker outcomes, active memory including locked and Lead-only entries, injection counts and cached closed Issue/PR links. The run has no tools, repository context or persistent session. This is a C-Gear extension. Comparison with `t3code@ac5b1a90c1f54f702863aa65dd91047645248774` found no equivalent Topic loop.

One completion extracts missed durable rules with source anchors, consolidates overlapping entries and resolves relative dates, identifies obsolete entries to supersede, then suggests frequently injected constraints. Pruning requires an elapsed review date or a matching closed Issue or closed/merged PR in the saved snapshots. A bare `#N` requires a matching Git remote host and repository for the entry’s scoped project or the Topic’s sole bound project. When that identity is unavailable, use an exact `owner/repo#N` or full URL. A full URL also disambiguates repositories with the same name on different hosts. The model judges relevance. The server enforces locked-entry immutability and rejects stale batches.

**Promote to Always + Locked** is offered only for unchanged, active, unlocked `on_demand` constraints injected in at least two saved task contexts. **Accept** records a human revision that also shares the body with blind Workers. **Dismiss** suppresses further suggestions for that revision. Editing the entry invalidates an outstanding suggestion.

### 4.2 Bounded Authoritative Snapshot Injection (`assemble_lead_prompt`)
- **L0 (static prefix)**: Lead role contract + MCP tool rules, delivered via each provider's native system/developer instruction channel.
- **L1 (repo native)**: `AGENTS.md` / `CLAUDE.md` loaded natively by the CLI.
- **L2 (bounded authoritative snapshot)**:
  - The Brief has an 8,000-byte budget. Memory has 12,000 bytes total, with locked entries first and up to 1,200 bytes per `always` body. The snapshot reports omissions and points to `cgear_topic_memory_list`.
  - **Re-injection triggers**: `ProviderAdapter::open_session` returns 3-state `SessionOpenDisposition` (`resumed | created | unconfirmed`). Any `created` or `unconfirmed` session conservatively re-injects the full snapshot. Native `ContextCompacted` events also trigger re-injection; providers without native compaction signals re-inject on `topic_rev` changes or every 20 turns. Context handoff strips prior `[Topic Authoritative Context]` envelopes before summarizing.

### 4.3 Worker Delegation Context
Each Topic delegated task receives a server-assembled `DelegationContextRecord` stored in `delegated_task_contexts` and injected before `[Current request]` inside `<delegation_context untrusted_data="true">`:
- Normal Workers receive the originating human request and up to 100 subsequent human corrections, excluding automated wakeups and rolled-back turns. The request has 8 KB and each correction has 4 KB, with a shared 16 KB cap. The Brief has 4 KB.
- The table in §4.1 applies to active Topic-wide and target-project entries. Locked `always` bodies must fit in 32 KB or dispatch fails. Other Worker memory shares 6 KB. `cgear_task_context_get` pages through the retained text of the Worker's own tasks, including summaries for indexed rows.
- Changes to applicable messages, memory or Brief mark active contexts stale without interrupting Workers. Re-dispatches, retries and queued runs rebuild against current state. Blind contexts exclude source messages and the Brief.

### 4.4 Verbatim User Words as Acceptance Criteria
When a user's request specifies deliverables or acceptance checks, Lead quotes them verbatim in `delegate_task.acceptance.fromRequest`:
- **Exact verification**: The server matches each quote against the §4.3 human messages (ignoring whitespace and `` ` `` / `*` formatting), rejecting fabricated quotes and recording `{ itemId, role, sentAt }`.
- **Labeled-section guard**: Requests containing labeled criteria (`Done:`, `Acceptance criteria:`, `Deliverables:`, `Checks:`, `验收标准:`, or `- [ ]` checklists) must quote at least one line or supply `acceptance.waive.reason`, otherwise dispatch is rejected with the unquoted lines listed.
- **Visibility**: Workers result cards show each requirement with clickable links back to the original Lead message (`From your request` / `From your later message`), distinguishing Lead-added `criteria` (`Added by the Lead`) and waived lines.

---

## 5. Orchestration, State, Session Rollover & Lead MCP Tools

### 5.1 Cross-Project Routing, Presets & Orchestrator v2
- **Cross-project routing**: `delegate_task` resolves `(environmentId, projectId)` from bound projects (auto-resolving the primary/sole project; rejecting ambiguous multi-repo dispatches) and creates worktrees/LayerFS branches in the target repository.
- **Follow-up dispatch**: Re-engaging an idle Worker uses `delegate_task(targetThreadId)` to create a new `DelegatedTask` with its own grant, acceptance, and completion loop (at most one non-terminal task per `child_thread_id`).
- **Worker Presets**: Stored per environment in `worker_presets` (managed in **Settings → Worker Presets**; read by agents via `orchestrator_capabilities.workerPresets`). `delegate_task(presetId)` fills omitted model/thinking, `interactionMode`, `isolation`, and `role`, narrows `runtimeMode` via `runtimeCeiling`, and forces `blind` when configured.
- **Arena** is available to Topic Leads in v2 with a registered LayerFS backend. Compare 2–6 Workers with `delegate_candidates` and inspect `candidateGroups` via `cgear_topic_get`. The Lead can read redacted verification logs. Workers can read check results and exit codes. Recommend one winner for the user to promote in Topic Overview. Only a group created with `promotionPolicy: "lead"` permits autonomous `promote_candidate`, subject to any configured check.
- **Orchestrator v2 (`fromSnapshot`)**: When `ServerSettings.orchestrator_mode == "v2"` (LayerFS enabled), Lead can chain workers directly from a prior worker's `workspaceSnapshot` (`layerfsCommitId`). See [orchestration.md](t3/orchestration.md).

### 5.2 Orthogonal State, Pause Control, Reporting & `Needs You`
- **Four orthogonal dimensions**:
  1. Automation: `active | paused` (`topics.automation_paused`)
  2. Execution: `runningWorkerCount`
  3. Attention: `pendingAttentionCount` (`PendingAttentionItem`)
  4. Connectivity: `connected | stale`
- **Pause & auto-turn budget**: `topics.automation_paused` is independent of `threads.queue_held` — users can still chat with Lead while paused, and running Workers finish normally, while automated wakeups, `/goal`, and new auto-dispatches pause. Exceeding `max_auto_turns_per_human_turn` sets `automation_pause_reason = 'auto_turn_budget'` and alerts **Needs You**.
- **Delivery vs reporting (`delegated_result_reports`)**: `CompletionDelivery::Acknowledged` suppresses duplicate wakeups once Lead reads terminal results via `task_status` or `cgear_thread_read` (`cgear_topic_thread_read` is strictly read-only). A result is marked reported only when the receiving Lead run settles successfully; interrupted summaries remain in **Needs You** for explicit `leadResummarize` recovery (read-only turn, max 40 results).
- **Pre-delivery coalescing**: `notification_mailbox` coalesces concurrent worker completions for up to 8 seconds (flushing immediately if all sibling tasks finish) under a shared 24,000-byte budget covering both initial merges and post-withdrawal recomposition.

### 5.3 Provider Session Rollover (`session_epoch`)
- Rollover is rejected while Lead has an active run or pending `runtime_request`.
- In a single SQLite transaction, rollover increments `threads.session_epoch += 1`, clears `active_provider_thread_id`, queues `StopSession(old_epoch)`, and binds fresh MCP credentials. Session recovery strictly requires `provider_sessions.session_epoch == threads.session_epoch`, preventing crash-recovery back to stale sessions.
- Hot paths (`EffectWorker` turn start and initial `ThreadStream` load) read bounded windows per `session_epoch` so multi-week Topics stay fast.

### 5.4 Lead MCP Tool Catalog
| Tool | Access | Summary |
| :--- | :--- | :--- |
| `cgear_topic_get` | Lead / non-blind Worker | Read Brief, bound projects, active worker summary, and Memory overview. |
| `cgear_topic_memory_list` / `get` | Lead / non-blind Worker | Search and page through Memory entries or fetch one entry and its source anchors by `slug`. |
| `cgear_topic_memory_upsert` / `supersede` | **Lead only** | Optimistic-locked (`expectedRevision`) writes; rejects `locked=1` entries; optional `projectId` scope. |
| `cgear_task_context_get` | Topic Worker (incl. blind) | Read own task's delegation context index, staleness diff, or paginated full text (§4.3). |
| `cgear_topic_thread_find` | Lead / non-blind Worker | Find compact thread cards by keywords, file path, Issue or PR. |
| `cgear_topic_thread_read` | **Lead only** | Bounded cursor-paginated history & neighbor reads (see semantics below). |
| `cgear_topic_ask` | **Lead only** | Same-environment read-only cross-Topic question (first call requires user approval `once`/`always`; target answers read-only; returns bounded summary only). |
| `cgear_file_{read,search}` / `cgear_git_{status,diff,log}` / `cgear_worktree_{list,status}` | Lead / normal thread | Read-only jailed inspection of bound Projects or authorized Worker worktrees. |
| `pull_request_*` / `issue_*` / `ci_logs` / `ci_rerun` | Lead / normal thread | GitHub & Forgejo PR/Issue/CI read and collaboration tools scoped to bound Projects. |
| `preview_*` / `html_preview` / `html_render` | Lead / normal thread | Shared headless browser preview and sandboxed HTML rendering. |
| `schedule_task` / `list_scheduled_tasks` / `delete_scheduled_task` / `run_scheduled_task_now` | Lead / normal thread | Topic-level and bound-project cron tasks (no `new_thread` when 0 projects bound). |
| `delegate_task` / `task_status` / `task_cancel` / `cgear_task_accept` | Lead | Delegation, status/snapshot inspection, cancellation, and acceptance decisions. |

### Recalling past work

Use `cgear_topic_thread_find` for one-off Issue or PR details. Leads can pass a returned `threadId` to `cgear_topic_thread_read` for the exact conversation. Neither call acknowledges delegated results.

- Leads search their own thread and Workers in currently bound projects. Normal Workers search Workers in their own Topic and project. Sharing a repository or granting a cross-Topic ask does not grant search access. Blind Workers cannot search.
- All filters are optional and combine by intersection. `query` matches thread titles, linked Issue and PR numbers or titles, task summaries and finished assistant messages. `filePath` matches structured path fields in recorded tool inputs, including nested file changes and absolute worktree paths ending in the requested repository path. It does not fetch diffs or inspect live worktrees. `issueNumber` and `prNumber` require current links.
- `includeArchived` defaults to true. `limit` defaults to 10 and caps at 25. Each thread appears once with its title, role, status, update time, snippet, `issueNumbers` and `prNumbers`. Keyword hits rank by the best matching record, then recent activity. Without keywords the latest updates come first.
- For durable decisions, `cgear_topic_memory_list` accepts optional `query` on slug, summary and content. An optional `injectionScope` filter selects one row of the table in §4.1. `scope` selects `topic` for Topic-wide entries, `project` for entries in visible bound projects, or `all` (default). `needsReview: true` selects entries whose `reviewAfter` has arrived. False includes future and unset dates. These filters combine with `status` (default `active`) and `kind` before pagination.
- Both keyword searches use SQLite FTS5 BM25. Each space-separated term is literal and all terms must match one record. Punctuation in names such as `Sidebar.tsx` and `#199` is safe. Raw FTS expressions are unsupported. Rewound turns, reasoning and tool output never supply snippets.

**`cgear_topic_thread_read` semantics**:
- Returns user/assistant messages, errors, and secret-request metadata only (never tool calls, reasoning, system records, or rolled-back turns); strictly read-only (no ACK).
- Paginates newest-to-oldest by immutable `turn_items.history_seq` (`position`), scanning up to 500 readable items or 2 MiB per call with snapshot-bound `cursor` strings.
- Neighbor mode (`itemId` + `before`/`after` ≤ 10, mutually exclusive with `query`/`cursor`) returns surrounding context within a 2 MiB neighbor cap and `maxBytes` (256–24,000, default 16,000) UTF-8 JSON-escaped budget.

---

## 6. UI / UX Architecture

C-Gear uses a two-pane layout (`Sidebar` + `Workspace`) with an on-demand `RightPanel` (closed by default, opened when inspecting `Changes / Files / Terminal / PR / Issues / Preview`):

- **Sidebar (`src/ui/Sidebar.tsx`)**:
  - Conditional **Needs You** inbox entry (hidden when count is 0).
  - **Topics** primary section (Pinned + Active in manual stable order, single-line rows, temporary indented `↳ Worker` row when viewing a Worker, plus **All Topics** overview).
  - **Projects** secondary section (`Project → Thread` tree, collapsible, supports promoting or attaching threads to Topics).
- **Workspace (`src/ui/Workspace.tsx` — `Chat | Overview`)**:
  - **Chat**: Defaults to Lead conversation; clicking a Worker opens its full thread in place with a `← Lead / Worker` breadcrumb. `ApprovalBar` / `SecretRequestCard` dock above the composer, anchored by `(environmentId, threadId, requestKind, requestId)` so remote resolution never shifts focus or misdirects clicks; when requests clear on a Worker, an inline non-focus-stealing `Return to Lead` banner restores the Lead thread and draft.
  - **Overview**: Full-width **Workers** (`List | Graph (DAG)` toggle with acceptance result cards), **Brief & Memory** editor (with `locked` toggle, revision history, and Markdown export), and **Scope & Sessions** (project bindings, pause/resume automation, auto-turn budget, session rollover, archive).
