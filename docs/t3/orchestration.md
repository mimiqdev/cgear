# Agent Orchestration, MCP & Peer Collaboration

C-Gear exposes workbench orchestration to managed agents over `/mcp`, sharing the same Rust `Orchestrator` commands, transactional receipts, and permission ceilings used by the UI and CLI.

See also: [Architecture](architecture.md) · [Topic + Lead Spec](../topic-lead.md)

## 1. Execution Model & Permission Ceilings

- **Single orchestration kernel**: Domain orchestration commands from UI actions, CLI, PeerLink relays, and MCP orchestration tools dispatch through `Orchestrator` with idempotent `CommandId` / `clientRequestId` receipts. Non-orchestration MCP tools (such as `schedule_task` writing to `SettingsStore` or `issue_create` calling GitHub/Forgejo directly) run through their dedicated server handlers without `command_receipts`.
- **Monotonic permission narrowing**: Effective runtime mode for any delegated run is the intersection of `Host (--max-permission)`, `PairedSession` (or `PeerLink` ceiling), `Topic.worker_runtime_ceiling` (when inside a Topic), and parent run `delegation_grant`. Changing provider/model or receiving an automatic wakeup can never escalate permissions.
- **Isolated vs shared workspaces**: `delegate_task` supports `isolation: "shared"` (same workspace) or `"worktree"` (new Git worktree or LayerFS branch forked from parent commit).

## 2. Delegation Lifecycle, Delivery & Queuing

- **Core delegation tools**: `orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`, and `cgear_thread_{list,read,update,send,wait,interrupt,force_stop}`.
- **5-state delivery vs reporting**:
  - `delegated_completion_delivery` tracks mailbox/adapter/acknowledgment state (`pending`, `claimed`, `delivered`, `acknowledged`, `disposed`). Reading terminal output via `task_status` or `cgear_thread_read` marks `acknowledged` and withdraws redundant pending wakeups.
  - `delegated_result_reports` tracks separately whether the parent run that received `(taskId, childRunId)` actually settled successfully. If a summary turn fails or is interrupted, the result stays in **Needs You** until retried via the client `leadResummarize` command (read-only turn, max 40 results, does not trigger `/goal` or auto-continuation).
- **Human-turn priority (`#124`)**: Queued human messages (`created_by = user`, including `leadResummarize`) always start before queued automatic wakeups (completions, asks, scheduled triggers). An active run with human input only accepts completion steers from tasks dispatched by that same run; unrelated completions queue for the next wakeup.
- **`/goal` child-wait semantics**: When a parent turn settles while a `/goal` is active, `Orchestrator` checks for in-flight or undelivered `on_complete` / `settled_only` child tasks across the thread. While children can still wake the parent, the goal stays active without burning an iteration. `settled_only` suppresses wakeups only while the dispatching parent turn is still running; `silent` never wakes the parent.

## 3. Acceptance Policies & Bounded Rework (`#125`)

`delegate_task` accepts an optional `acceptance` policy (`fromRequest`, `resultSchema`, `requiredArtifacts`, `criteria`, `acceptor: "lead" | "user" | "reviewer"`, optional `waive`):

- **Verbatim user requirements (`fromRequest`)**: Quotes are verified server-side against the user's original request and later corrections in the Topic (`delegated_task_contexts`). When a user request contains labeled criteria sections (`Done:`, `Acceptance criteria:`, `Deliverables:`, `Checks:`, or `- [ ]` checklists), Topic tasks must quote at least one line or provide `acceptance.waive.reason`.
- **Checkpoint-bound evidence**: Workers submit structured output via `cgear_submit_output`. On turn completion, checkpoint capture verifies required artifacts and commits against the checkpoint snapshot (not the live mutable tree) and records `acceptance.evidence` bound to the checkpoint `revision`.
- **Strict acceptor authority**: Only the configured `acceptor` can record `accepted | changes_requested | blocked` (Lead via `cgear_task_accept`, User via UI command, or a `contextPolicy: "blind"` reviewer task with `reviewsTaskId`). Decisions must match the current `childRunId` and evidence `revision`.
- **Bounded rework & no-progress early stop**: Rework tasks (`reworkOfTaskId` or reusing `targetThreadId`) share a logical rework chain capped by the Topic's `max_auto_turns_per_human_turn` (default 3 when unset/0, monotonically non-increasing). Normalized evidence/failure fingerprints trigger early stop (`no_progress`) after 2 consecutive identical non-advancing attempts; both `no_progress` and `budget_exhausted` lock the chain to user adjudication and deduplicate to a single **Needs You** item.

## 4. Orchestrator v2

Orchestrator v2 is capability-gated inside the single `Orchestrator` kernel via per-environment `ServerSettings.orchestrator_mode` (`"v1"` default | `"v2"`):

- **LayerFS requirement (fail-closed)**: Enabling `"v2"` via `PUT /api/settings` requires a registered, probe-ready `LayerfsBackend` (returns `400` otherwise). At runtime, `v2` never falls back to Git worktrees.
- **Snapshot visibility**: `task_status` includes `workspaceSnapshot: { layerfsCommitId, workspaceHandle, branch }` for LayerFS workers, and completion wakeup text inlines `layerfsCommitId`.
- **Snapshot handoff (`fromSnapshot`)**: In `v2` with a registered LayerFS backend, `delegate_task` exposes `fromSnapshot` in its MCP schema. The server validates same-project and same-Topic/lineage scope, resolves the target `layerfsCommitId` (from explicit checkpoint/commit or latest recorded snapshot), and mounts the new Worker directly at `--at <commit>` via `prepare_child_from_parent_for`.

### Arena comparisons (#482)

MCP exposes Arena tools to Topic Leads in v2 when the host has a registered LayerFS backend. Call `delegate_candidates` with 2–6 `candidates`. Supply a shared `task` or one per candidate. Each entry can set its own `task` (or `prompt`), `title`, `role` and `modelSelection`. The optional `fromSnapshot` follows the scope rules above. Otherwise the Lead’s LayerFS base or the project checkout supplies the common commit. Each Worker gets its own mount.

Capture saves each candidate’s LayerFS snapshot receipt and available diff counts even if v2 is disabled while Workers finish. A group is ready after terminal results and checkpoint processing.

The optional `verifyCommand` runs through `sh` in each mount. Immediately before launch, the server rechecks v2, the granting session and the full-access Worker ceiling. A denied check records a failure without an exit code. The shell receives an allowlist of environment and build variables. Use read-only checks and keep secrets out of commands and logs.

The runner allows five minutes and records pass/fail, the exit code and up to 8 KiB of combined output. It masks known environment secrets and common credential patterns before storage. The HTTP UI and the Topic Lead can read the stored output. In `cgear_topic_get`, other Topic Workers see only `passed` and `exitCode` for each check.

- With the default `manual` policy the Lead recommends a winner. The user selects **Promote Winner** in Topic Overview, which calls `POST /api/candidate-groups/{id}/promote` with `winnerTaskId`. This explicit action can override a failed check.
- With `promotionPolicy: "lead"` the Topic Lead can call `promote_candidate(groupId, winnerTaskId)`. A configured check must pass.
- Promotion records the completed winner’s `workspaceSnapshot` and eliminates the other entries. Repeating the same choice is safe. A conflicting winner is rejected. Use the winner’s `threadId` and `layerfsCommitId` with `fromSnapshot`, hand off the workspace or export a Git branch. Promotion itself never merges Git changes.

## 5. MCP Tooling & Secrets

Tools are exposed per session via `DeferredProxy` (eager core tools + `tool_search` / `tool_call`), filtered by instance capabilities, thread role (`Lead`, `Worker`, `blind` Worker, `TopicAsk`, `result_recovery`), and workspace locks:

- **Workspace & VCS**: `cgear_file_read`, `cgear_file_search`, `cgear_git_status`, `cgear_git_diff`, `cgear_git_log`, `cgear_worktree_list`, `cgear_worktree_status`.
- **PR, Issue & CI (GitHub + Forgejo)**: `pull_request_{read,list,update,respond,review,merge}`, `link_pull_request*`, `unlink_pull_request*`, `watch_pull_request`, `unwatch_pull_request`, `read_pull_request_guide`, `list_thread_pull_requests`, `ci_logs`, `ci_rerun`, `issue_{read,list,create,update,comment}`, `link_issue`, `unlink_issue`.
- **Preview, HTML & Attachments**: `preview_{status,open,navigate,snapshot,click,type,screenshot,console}` (server-managed lazy headless Chromium + CDP with strict loopback/SSRF guards), `html_preview`, `html_render`, `cgear_attachment_{prepare_upload,discard}`, `cgear_thread_send_attachments`.
- **Dynamic MCP & Scheduler**: `cgear_mcp_servers_read`, `cgear_mcp_server_update` (`full-access` top-level threads, hot-reloads idle cached provider sessions), `schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now`.
- **Secrets (`request_secret`)**: Supports single or multi-field (`fields`, max 8) secret prompts with `delivery="file"` (`0600` ephemeral file zeroized on TTL) and `delivery="secret_ref"` (one-time opaque server handle); `inline` is disabled in Topic sessions. `UserInputQuestion.isSecret` answers are delivered in memory (`Zeroizing<String>`) and persisted as `"[REDACTED]"` across SQLite, events, and projections.

### Topic recall

Use `cgear_topic_thread_find` to locate earlier work and `cgear_topic_memory_list` to search durable decisions. Leads can inspect a matching thread with `cgear_topic_thread_read`. See [search filters and visibility](../topic-lead.md#recalling-past-work).

C-Gear uses the bundled SQLite FTS5 engine. Startup populates the indexes from existing projections in the same transaction that installs the triggers. Subsequent memory, title, link, task summary and finished assistant message changes update the indexes transactionally. Each search checks current Topic and project bindings before returning results. No network service is involved.

### Background memory consolidation

Use the authenticated `POST /api/rpc/dispatch` endpoint or WS command dispatch. `topicUpdate.autoDreamEnabled` controls automatic runs. `topicDreamNow` takes `commandId` and `topicId`. An accepted receipt queues the request. `topicUpserted` reports `dreamState` as `queued`, `running` or `failed`, cleared on success. `GET /api/topics/{topic_id}` returns pending `memoryPromotionIds` alongside entries. Review with `topicMemoryPromotionReview` using `commandId`, `topicId`, `entryId`, `expectedRevision` and `accept`.

The scheduler polls the manual queue every two seconds and checks automatic eligibility every five minutes. A claim rechecks [idle and activity conditions](../topic-lead.md#auto-dreaming-231) under the writer lock. A manual request bypasses those gates. Both paths share a single-flight claim per Topic. Each Topic uses the current Pi registry entry. Disabling Pi lets the current completion finish and skips the remaining automatic candidates. Manual requests while disabled report failure and can be retried after enabling Pi. On startup, queued requests remain eligible and interrupted running jobs become failed.

Each snapshot covers up to 32 human turns (1,500 characters each), 24 Worker outcomes (1,200 characters each), active entries, injection counts and up to 100 closed links. The input ceiling is 256 KiB and the output ceiling is 128 KiB. Oversize input, a two-minute timeout, invalid output or a concurrent Topic revision change leaves both cursors untouched. Manual retry is immediate. Automatic retry waits at least an hour after failure.

## 6. Peer Links & Cross-Machine Collaboration

- **Peer address selection.** Selecting a connected target loads its advertised addresses. The client excludes loopback, ranks Tailscale before LAN and prefers HTTPS within each group. Automatic pairing sends the highest-ranked address and its alternatives. Choosing a specific address sends only that origin. The optional reverse link uses the source server’s own ranked addresses. If discovery fails, the client can use a saved non-loopback address. A successful loopback-only response requires a settings change or manual entry.
- **Cross-machine delegation**: `delegate_task` can target a linked peer environment (`environmentId`), preserving permission ceilings, origin fencing, and remote task tracking without falling back to local execution on disconnect.
- **Remote observation & `Connect to act`**: Remote Worker attention items open in read-only mode via the PeerLink (`RemoteThreadView`). Clicking **Connect to act** reuses an existing direct session, or brokers a 60-second single-use pairing code through the link (when `allowPeerClientPairing` is enabled and ceilings permit) so the client acts directly on the execution host.
- **ThreadHandoff**: Transfers execution ownership between linked servers. Active runs and running terminals block handoff; the source commits `released` state together with `pending_handoff_exports` before transmission and retries unconfirmed exports on startup and every 30 seconds while authorization holds.
