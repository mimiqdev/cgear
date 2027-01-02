-- c-gear SQLite schema (greenfield MVP, zero migrations)
-- Pragmas (WAL + foreign_keys) are applied by Database::open / Database::open_in_memory.

CREATE TABLE IF NOT EXISTS environment_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    default_model_selection_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_projects_updated_at
    ON projects(archived_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    created_by TEXT NOT NULL,
    creation_source TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    model_selection_json TEXT NOT NULL,
    runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
    parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    relationship_to_parent TEXT CHECK (relationship_to_parent IS NULL OR relationship_to_parent IN ('fork', 'subagent')),
    root_thread_id TEXT NOT NULL,
    forked_from_thread_id TEXT,
    forked_from_run_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'waiting_approval', 'error', 'interrupted')),
    active_run_id TEXT,
    latest_run_id TEXT,
    active_provider_thread_id TEXT,
    pending_request_count INTEGER NOT NULL DEFAULT 0,
    item_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    latest_message_preview TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    workspace_json TEXT,
    link_origin_json TEXT,
    handoff_json TEXT,
    pinned_at TEXT,
    goal_json TEXT,
    queue_held INTEGER NOT NULL DEFAULT 0,
    limit_recovery_json TEXT,
    snoozed_until TEXT,
    last_visited_at TEXT,
    last_activity_at TEXT,
    unread_override INTEGER NOT NULL DEFAULT 0,
    tags_json TEXT NOT NULL DEFAULT '[]',
    group_json TEXT,
    side_chat INTEGER NOT NULL DEFAULT 0,
    side_chat_context_thread_id TEXT,
    session_epoch INTEGER NOT NULL DEFAULT 1,
    attached_topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
    context_policy TEXT NOT NULL DEFAULT 'normal' CHECK (context_policy IN ('normal', 'blind')),
    lead_status_cascade_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_threads_attached_topic
    ON threads(attached_topic_id) WHERE attached_topic_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS thread_settlements (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    settled_override TEXT NOT NULL CHECK (settled_override IN ('settled', 'active')),
    settled_at TEXT,
    unsettled_at TEXT,
    CHECK ((settled_override = 'settled') = (settled_at IS NOT NULL))
);

-- One mount may back multiple threads. NULL means intentionally unmounted.
CREATE TABLE IF NOT EXISTS layerfs_mount_lifecycle (
    workspace_handle TEXT PRIMARY KEY,
    remounted_at TEXT
);

-- Setup is staged in the creation command before its ThreadCreated projection.
CREATE TABLE IF NOT EXISTS worktree_setup (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
    attempt TEXT NOT NULL UNIQUE,
    settings_revision TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','starting','waiting','background','failed','background_failed')),
    terminal_id TEXT,
    error TEXT
);

-- The command itself stays in project settings. A changed revision invalidates this job.
CREATE TABLE IF NOT EXISTS pending_settle_scripts (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    command_id TEXT NOT NULL UNIQUE,
    worktree_path TEXT NOT NULL,
    settings_revision TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_threads_project_updated
    ON threads(project_id, archived_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_threads_parent
    ON threads(parent_thread_id);

CREATE TABLE IF NOT EXISTS restart_recovery_state (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    interrupted_run_id TEXT,
    interrupted_at TEXT NOT NULL,
    continuation_count INTEGER NOT NULL DEFAULT 0,
    last_continuation_run_id TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_restart_recovery_state_interrupted
    ON restart_recovery_state(interrupted_at);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
    provider_instance_id TEXT NOT NULL,
    model_selection_json TEXT NOT NULL,
    runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
    created_by TEXT NOT NULL,
    creation_source TEXT NOT NULL,
    parent_run_id TEXT,
    delegated_task_id TEXT,
    requested_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    error TEXT,
    attachments_json TEXT,
    usage_json TEXT,
    queue_order INTEGER,
    follows_thread_selection INTEGER NOT NULL DEFAULT 0,
    output_schema_json TEXT,
    structured_output_json TEXT,
    fresh_context INTEGER NOT NULL DEFAULT 0,
    delegation_grant_json TEXT,
    UNIQUE (thread_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_runs_usage_time
    ON runs(date(substr(COALESCE(NULLIF(completed_at, ''), NULLIF(started_at, ''), requested_at), 1, 10) || 'T00:00:00'))
    WHERE usage_json IS NOT NULL AND trim(usage_json) != '';

CREATE INDEX IF NOT EXISTS idx_runs_thread_status
    ON runs(thread_id, status, ordinal);

CREATE TABLE IF NOT EXISTS turn_items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    ordinal INTEGER NOT NULL,
    history_seq INTEGER NOT NULL,
    item_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (thread_id, ordinal),
    UNIQUE (thread_id, history_seq)
);

-- Bind imported history to the attempted start, consuming only on successful settlement.
CREATE TABLE IF NOT EXISTS pending_import_items (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES turn_items(id) ON DELETE CASCADE,
    effect_id TEXT,
    PRIMARY KEY (thread_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_pending_import_effect ON pending_import_items(effect_id)
    WHERE effect_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_turn_items_thread_ordinal
    ON turn_items(thread_id, ordinal ASC);

CREATE INDEX IF NOT EXISTS idx_turn_items_run
    ON turn_items(run_id, ordinal ASC);

CREATE INDEX IF NOT EXISTS idx_turn_items_type_thread_ordinal
    ON turn_items(item_type, thread_id, ordinal DESC);

CREATE INDEX IF NOT EXISTS idx_turn_items_thread_type_ordinal
    ON turn_items(thread_id, item_type, ordinal DESC);

CREATE INDEX IF NOT EXISTS idx_turn_items_thread_type_history_seq
    ON turn_items(thread_id, item_type, history_seq DESC);

CREATE INDEX IF NOT EXISTS idx_turn_items_compaction_note
    ON turn_items(thread_id, item_type, substr(json_extract(payload_json, '$.message'), 1, 17), ordinal DESC)
    WHERE item_type = 'system_note'
      AND substr(json_extract(payload_json, '$.message'), 1, 17) = 'Context compacted';

CREATE INDEX IF NOT EXISTS idx_turn_items_merge_fork_note
    ON turn_items(thread_id, item_type, substr(json_extract(payload_json, '$.message'), 1, 12), ordinal DESC)
    WHERE item_type = 'system_note'
      AND substr(json_extract(payload_json, '$.message'), 1, 12) = 'Merged fork ';

CREATE INDEX IF NOT EXISTS idx_turn_items_pending_secret
    ON turn_items(created_at ASC)
    WHERE item_type = 'secret_request' AND json_extract(payload_json, '$.status') = 'pending';

CREATE INDEX IF NOT EXISTS idx_turn_items_active_tool
    ON turn_items(thread_id, run_id, ordinal DESC)
    WHERE item_type = 'tool_call'
      AND json_extract(payload_json, '$.status') IN ('inProgress', 'pending');

CREATE TABLE IF NOT EXISTS runtime_requests (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    turn_item_id TEXT REFERENCES turn_items(id) ON DELETE SET NULL,
    native_request_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('command', 'file-read', 'file-change', 'mcp-elicitation', 'permission', 'user-input')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'answered', 'cancelled')),
    payload_json TEXT NOT NULL,
    decision TEXT,
    feedback TEXT,
    answers_json TEXT,
    answered_by TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_runtime_requests_pending
    ON runtime_requests(created_at ASC) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_runtime_requests_thread_status
    ON runtime_requests(thread_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS delegated_tasks (
    task_id TEXT PRIMARY KEY,
    parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    child_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    child_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    role TEXT,
    model_selection_json TEXT NOT NULL,
    runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
    work_state TEXT NOT NULL CHECK (work_state IN ('working', 'waiting_for_children', 'result_available', 'completed', 'failed', 'cancelled')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
    summary TEXT,
    has_pending_question INTEGER NOT NULL DEFAULT 0,
    has_pending_approval INTEGER NOT NULL DEFAULT 0,
    client_request_id TEXT,
    wake_policy TEXT NOT NULL DEFAULT 'on_complete',
    observed_by_parent_run_id TEXT,
    notification_disposed_at TEXT,
    preset_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS candidate_groups (
    group_id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    base_layerfs_commit_id TEXT NOT NULL,
    promotion_policy TEXT NOT NULL CHECK (promotion_policy IN ('manual','lead')),
    verify_command TEXT,
    winner_task_id TEXT,
    workspace_snapshot_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_candidate_groups_topic ON candidate_groups(topic_id, created_at DESC);

-- The group and all delegated tasks commit in the same event-sink transaction.
CREATE TABLE IF NOT EXISTS candidate_group_entries (
    group_id TEXT NOT NULL REFERENCES candidate_groups(group_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    task_id TEXT NOT NULL UNIQUE REFERENCES delegated_tasks(task_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
    workspace_handle TEXT NOT NULL,
    diff_stats_json TEXT,
    verify_result_json TEXT,
    snapshot_json TEXT,
    eliminated INTEGER NOT NULL DEFAULT 0,
    retiring_workspace_json TEXT,
    PRIMARY KEY (group_id, position)
);

-- Server-assembled user intent and Topic constraints for one delegated Topic task
-- (`DelegationContextRecord`). Rebuilt when the task's run starts; `stale` marks
-- requirements that changed while the task was still active.
CREATE TABLE IF NOT EXISTS delegated_task_contexts (
    task_id TEXT PRIMARY KEY REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    child_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    context_json TEXT NOT NULL CHECK (json_valid(context_json)),
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delegated_task_contexts_child
    ON delegated_task_contexts(child_thread_id);

CREATE INDEX IF NOT EXISTS idx_delegated_task_contexts_parent
    ON delegated_task_contexts(parent_thread_id);

CREATE TABLE IF NOT EXISTS delegated_completion_delivery (
    task_id TEXT PRIMARY KEY REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    delivery_json TEXT NOT NULL CHECK (json_valid(delivery_json)
        AND json_extract(delivery_json, '$.state') IN
            ('pending', 'claimed', 'delivered', 'acknowledged', 'disposed'))
);

-- Optional acceptance policy, verified evidence and decision for one delegated task,
-- and the result a blind review task judges. Independent of work_state and delivery:
-- reading or acknowledging a result never writes here.
CREATE TABLE IF NOT EXISTS delegated_task_acceptance (
    task_id TEXT PRIMARY KEY REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    logical_task_id TEXT,
    acceptance_json TEXT CHECK (acceptance_json IS NULL OR json_valid(acceptance_json)),
    review_target_json TEXT CHECK (review_target_json IS NULL OR json_valid(review_target_json))
);

CREATE INDEX IF NOT EXISTS idx_delegated_task_acceptance_logical_task
    ON delegated_task_acceptance(logical_task_id)
    WHERE logical_task_id IS NOT NULL;

-- Which Lead run owes the report for one delegated result, identified by
-- (task_id, child_run_id). Independent of transport acceptance and result reads:
-- reported_at is set only when summary_run_id completes successfully.
CREATE TABLE IF NOT EXISTS delegated_result_reports (
    task_id TEXT NOT NULL REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    child_run_id TEXT NOT NULL,
    summary_run_id TEXT NOT NULL,
    recovery INTEGER NOT NULL DEFAULT 0 CHECK (recovery IN (0, 1)),
    reported_at TEXT,
    PRIMARY KEY (task_id, child_run_id)
);

CREATE INDEX IF NOT EXISTS idx_delegated_result_reports_open
    ON delegated_result_reports(summary_run_id) WHERE reported_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_tasks_client_request
    ON delegated_tasks(parent_run_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent
    ON delegated_tasks(parent_thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent_active
    ON delegated_tasks(parent_thread_id)
    WHERE status IN ('queued', 'running')
       OR work_state IN ('working', 'waiting_for_children', 'result_available');

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_child
    ON delegated_tasks(child_thread_id);

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_child_run
    ON delegated_tasks(child_run_id)
    WHERE child_run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS notification_mailbox (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'delivered', 'dismissed')),
    created_at TEXT NOT NULL,
    delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_notification_mailbox_pending
    ON notification_mailbox(thread_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('project', 'thread', 'topic')),
    stream_id TEXT NOT NULL,
    stream_version INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    command_id TEXT,
    payload_json TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    UNIQUE (aggregate_kind, stream_id, stream_version)
);

CREATE INDEX IF NOT EXISTS idx_events_stream_sequence
    ON events(aggregate_kind, stream_id, sequence ASC);

CREATE INDEX IF NOT EXISTS idx_events_command_id
    ON events(command_id)
    WHERE command_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS command_receipts (
    command_id TEXT PRIMARY KEY,
    aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('project', 'thread', 'topic')),
    aggregate_id TEXT NOT NULL,
    command_type TEXT NOT NULL,
    accepted_at TEXT NOT NULL,
    result_sequence INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_command_receipts_aggregate
    ON command_receipts(aggregate_kind, aggregate_id);

CREATE TABLE IF NOT EXISTS effect_outbox (
    effect_id TEXT PRIMARY KEY,
    command_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    lane TEXT NOT NULL CHECK (lane IN ('turnStart', 'control', 'notification')),
    effect_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    lease_owner TEXT,
    lease_expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_effect_outbox_claim
    ON effect_outbox(lane, status, available_at, created_at)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_effect_outbox_command
    ON effect_outbox(command_id, effect_id);

CREATE INDEX IF NOT EXISTS idx_effect_outbox_pending_capture
    ON effect_outbox(thread_id)
    WHERE effect_type = 'captureCheckpoint' AND status IN ('pending', 'running');

CREATE INDEX IF NOT EXISTS idx_effect_outbox_start_turn_run
    ON effect_outbox(thread_id, json_extract(payload_json, '$.runId'))
    WHERE effect_type = 'startTurn' AND status = 'succeeded';

CREATE TABLE IF NOT EXISTS provider_sessions (
    session_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    session_epoch INTEGER NOT NULL DEFAULT 1,
    provider_instance_id TEXT NOT NULL,
    driver TEXT NOT NULL,
    native_thread_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('starting', 'ready', 'running', 'waiting', 'stopped', 'error')),
    runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
    model_selection_json TEXT,
    cwd TEXT,
    lead_gating TEXT CHECK (lead_gating IS NULL OR lead_gating IN ('coordinator-read-only')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_provider_sessions_thread
    ON provider_sessions(thread_id, status);

CREATE INDEX IF NOT EXISTS idx_provider_sessions_thread_epoch
    ON provider_sessions(thread_id, session_epoch, created_at DESC);

CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    brief_md TEXT NOT NULL DEFAULT '',
    brief_revision INTEGER NOT NULL DEFAULT 1,
    lead_thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE RESTRICT,
    lead_mode TEXT NOT NULL DEFAULT 'read_only' CHECK (lead_mode IN ('read_only', 'full')),
    strict_enforcement INTEGER NOT NULL DEFAULT 0 CHECK (strict_enforcement IN (0, 1)),
    worker_runtime_ceiling TEXT NOT NULL DEFAULT 'full-access'
        CHECK (worker_runtime_ceiling IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    automation_paused INTEGER NOT NULL DEFAULT 0 CHECK (automation_paused IN (0, 1)),
    auto_dream_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_dream_enabled IN (0, 1)),
    last_dream_at TEXT,
    last_dream_run_ordinal INTEGER NOT NULL DEFAULT 0,
    dream_state TEXT CHECK (dream_state IN ('queued', 'running', 'failed')),
    automation_pause_reason TEXT CHECK (automation_pause_reason IN ('manual', 'auto_turn_budget')),
    max_auto_turns_per_human_turn INTEGER NOT NULL DEFAULT 15 CHECK (max_auto_turns_per_human_turn >= 0),
    default_model_selection_json TEXT,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'done', 'archived')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_topics_dream_queue ON topics(updated_at) WHERE dream_state = 'queued';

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

CREATE TABLE IF NOT EXISTS topic_memory_entries (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('decision', 'constraint', 'fact', 'open_question')),
    summary TEXT NOT NULL DEFAULT '',
    injection_scope TEXT NOT NULL DEFAULT 'on_demand' CHECK (injection_scope IN ('always', 'on_demand', 'lead_only')),
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
    locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    author TEXT NOT NULL CHECK (author IN ('user', 'lead')),
    revision INTEGER NOT NULL DEFAULT 1,
    source_anchors_json TEXT NOT NULL DEFAULT '[]',
    event_date TEXT,
    review_after TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (topic_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_topic_memory_topic_status
    ON topic_memory_entries(topic_id, status, kind);

-- A decision applies only to the exact text reviewed.
CREATE TABLE IF NOT EXISTS topic_memory_promotions (
    entry_id TEXT PRIMARY KEY REFERENCES topic_memory_entries(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    dismissed INTEGER NOT NULL DEFAULT 0
);

-- Worker settlement order is independent of Lead run order.
CREATE TABLE IF NOT EXISTS topic_dream_settlements (
    task_id TEXT PRIMARY KEY REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    completed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_memory_history (
    id TEXT PRIMARY KEY NOT NULL,
    entry_id TEXT NOT NULL REFERENCES topic_memory_entries(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    topic_revision INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'supersede', 'restore')),
    snapshot_json TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('user', 'lead')),
    created_at TEXT NOT NULL,
    UNIQUE (entry_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_topic_memory_history_topic_rev
    ON topic_memory_history(topic_revision);

CREATE TABLE IF NOT EXISTS topic_memory_candidates (
    candidate_id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    source_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    source_message_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('decision', 'constraint', 'fact', 'open_question')),
    summary TEXT NOT NULL DEFAULT '',
    injection_scope TEXT NOT NULL DEFAULT 'on_demand' CHECK (injection_scope IN ('always', 'on_demand', 'lead_only')),
    content TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    source_anchors_json TEXT NOT NULL DEFAULT '[]',
    existing_entry_id TEXT REFERENCES topic_memory_entries(id) ON DELETE SET NULL,
    expected_revision INTEGER,
    existing_content TEXT,
    existing_kind TEXT CHECK (existing_kind IS NULL OR existing_kind IN ('decision', 'constraint', 'fact', 'open_question')),
    existing_locked INTEGER NOT NULL DEFAULT 0 CHECK (existing_locked IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'discarded')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_topic_memory_candidates_topic_status
    ON topic_memory_candidates(topic_id, status, created_at DESC);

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

CREATE TRIGGER IF NOT EXISTS trg_topics_lead_not_attached_update
BEFORE UPDATE OF lead_thread_id ON topics
WHEN (SELECT attached_topic_id FROM threads WHERE id = NEW.lead_thread_id) IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'attached thread cannot become a topic lead');
END;

CREATE TRIGGER IF NOT EXISTS trg_topics_forbid_delete_active
BEFORE DELETE ON topics
WHEN OLD.status != 'archived'
BEGIN
    SELECT RAISE(ABORT, 'archive topic before deletion');
END;

CREATE TABLE IF NOT EXISTS pairing_links (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    label TEXT,
    scopes_json TEXT NOT NULL,
    max_runtime_mode TEXT NOT NULL CHECK (max_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pairing_links_active
    ON pairing_links(revoked_at, consumed_at, expires_at);

CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    device_label TEXT NOT NULL,
    device_os TEXT,
    device_type TEXT,
    scopes_json TEXT NOT NULL,
    max_runtime_mode TEXT NOT NULL CHECK (max_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_connected_at TEXT,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_active
    ON auth_sessions(revoked_at, expires_at, issued_at);

-- Web origins trusted via an active session (either a cross-origin web client that paired
-- with a valid invite code, or a peer link that vouched for a client origin). This host
-- answers CORS for an origin only while at least one associated session remains active.
CREATE TABLE IF NOT EXISTS trusted_web_origins (
    session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
    origin TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, origin)
);

CREATE INDEX IF NOT EXISTS idx_trusted_web_origins_origin
    ON trusted_web_origins(origin);

CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    git_ref TEXT NOT NULL,
    tree_sha TEXT,
    layerfs_commit_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'captured', 'failed')),
    error TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_created
    ON checkpoints(thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_checkpoints_run
    ON checkpoints(run_id);

CREATE TABLE IF NOT EXISTS peer_links (
    id TEXT PRIMARY KEY,
    peer_environment_id TEXT NOT NULL,
    peer_name TEXT NOT NULL,
    peer_base_url TEXT NOT NULL,
    max_runtime_mode TEXT NOT NULL CHECK (max_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    access_token_hint TEXT NOT NULL,
    peer_access_token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    last_checked_at TEXT,
    last_reachable_at TEXT,
    last_error TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_links_active_environment
    ON peer_links(peer_environment_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_peer_links_created
    ON peer_links(revoked_at, created_at DESC);

CREATE TABLE IF NOT EXISTS thread_handoffs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('conversation-only', 'with-workspace')),
    status TEXT NOT NULL CHECK (status IN ('offered', 'transferring', 'released', 'adopted', 'cancelled', 'failed')),
    source_environment_id TEXT NOT NULL,
    target_environment_id TEXT NOT NULL,
    target_project_id TEXT,
    summary_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Immutable outbound payload until adoption is confirmed or the initial offer is refused.
CREATE TABLE IF NOT EXISTS pending_handoff_exports (
    handoff_id TEXT PRIMARY KEY REFERENCES thread_handoffs(id) ON DELETE CASCADE,
    payload BLOB NOT NULL
);

-- An unattended retry is authorized only by the originating session and peer link.
CREATE TABLE IF NOT EXISTS handoff_retry_authority (
    handoff_id TEXT PRIMARY KEY REFERENCES pending_handoff_exports(handoff_id) ON DELETE CASCADE,
    link_id TEXT NOT NULL REFERENCES peer_links(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_thread_handoffs_thread
    ON thread_handoffs(thread_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_thread_handoffs_status
    ON thread_handoffs(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS remote_delegations (
    task_id TEXT PRIMARY KEY,
    parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    target_environment_id TEXT NOT NULL,
    remote_thread_id TEXT,
    remote_run_id TEXT,
    client_request_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
    summary TEXT,
    pending_attention_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_delegations_client_request
    ON remote_delegations(parent_run_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_remote_delegations_attention
    ON remote_delegations(parent_thread_id) WHERE pending_attention_json IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_remote_delegations_parent
    ON remote_delegations(parent_thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_remote_delegations_target
    ON remote_delegations(target_environment_id, status);

CREATE TABLE IF NOT EXISTS server_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    preset_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    transport_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    thread_id TEXT,
    name TEXT NOT NULL,
    cron_expression TEXT,
    run_at TEXT,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    thread_strategy TEXT NOT NULL DEFAULT 'reuse',
    model_selection_json TEXT,
    runtime_mode TEXT,
    workspace_mode TEXT,
    last_run_at TEXT,
    next_run_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- The provider session used to dispatch each run is distinct from the turn ID.
CREATE TABLE IF NOT EXISTS provider_turn_bindings (
    dispatch_order INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES provider_sessions(session_id) ON DELETE CASCADE,
    native_turn_id TEXT,
    rewound_to TEXT
);

-- A provider rewind and a workspace restore cannot share a transaction. Persist the
-- requested boundary so a failed restore can be retried without a second rewind.
CREATE TABLE IF NOT EXISTS checkpoint_recovery (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    files_pending INTEGER NOT NULL CHECK(files_pending IN (0, 1))
);

-- An external transcript is independent of a peer's live handoff.
CREATE TABLE IF NOT EXISTS thread_imports (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    source_environment TEXT NOT NULL,
    source_thread TEXT NOT NULL,
    handoff_id TEXT NOT NULL,
    continuation_run_id TEXT,
    UNIQUE(source_environment, source_thread, handoff_id)
);

CREATE TABLE IF NOT EXISTS thread_pull_requests (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('manual', 'created', 'agent', 'stack', 'stack-dismissed')),
    linked_at TEXT NOT NULL,
    snapshot_json TEXT,
    watch_json TEXT,
    ended_watch_json TEXT,
    PRIMARY KEY (thread_id, host, repository, number)
);

CREATE INDEX IF NOT EXISTS idx_thread_pull_requests_active_watch
    ON thread_pull_requests(thread_id)
    WHERE watch_json IS NOT NULL;

CREATE TABLE IF NOT EXISTS thread_issues (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    forge TEXT NOT NULL,
    host TEXT NOT NULL,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    display_key TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
    source TEXT NOT NULL CHECK (source IN ('manual', 'agent')),
    linked_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, host, repository, number)
);

CREATE INDEX IF NOT EXISTS idx_thread_issues_thread_id
    ON thread_issues(thread_id, linked_at DESC);

CREATE TABLE IF NOT EXISTS saved_secrets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    env_var TEXT NOT NULL,
    description TEXT,
    ciphertext_b64 TEXT NOT NULL,
    nonce_b64 TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_secrets_name
    ON saved_secrets(name ASC);

-- Per-target (or single-use) authorization allowing one Topic Lead to ask another Topic Lead
-- within the same environment. Revoked grants immediately block subsequent asks.
CREATE TABLE IF NOT EXISTS topic_ask_grants (
    id TEXT PRIMARY KEY NOT NULL,
    source_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    target_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('once', 'always')),
    created_at TEXT NOT NULL,
    consumed_at TEXT,
    revoked_at TEXT,
    CHECK (source_topic_id != target_topic_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_ask_grants_pair
    ON topic_ask_grants(source_topic_id, target_topic_id, revoked_at, consumed_at);

-- Same-environment cross-Topic ask requests and bounded summary answers.
-- Never stores raw target Memory entries, scratch paths, or full transcripts.
CREATE TABLE IF NOT EXISTS topic_asks (
    id TEXT PRIMARY KEY NOT NULL,
    source_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    source_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    source_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    target_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    target_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    target_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    question TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending_approval', 'queued', 'running', 'answered', 'denied', 'failed')),
    answer_summary TEXT,
    answer_truncated INTEGER NOT NULL DEFAULT 0 CHECK (answer_truncated IN (0, 1)),
    answer_total_bytes INTEGER,
    answer_item_id TEXT,
    error TEXT,
    grant_id TEXT REFERENCES topic_ask_grants(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    answered_at TEXT,
    CHECK (source_topic_id != target_topic_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_asks_pending
    ON topic_asks(created_at ASC) WHERE status = 'pending_approval';

CREATE INDEX IF NOT EXISTS idx_topic_asks_source
    ON topic_asks(source_topic_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_asks_target
    ON topic_asks(target_topic_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_asks_target_run
    ON topic_asks(target_run_id) WHERE target_run_id IS NOT NULL;

-- Per-target (or single-use) write authorization allowing one Topic Lead to hand off
-- executable tasks to another Topic Lead within the same environment.
-- Distinct from read-only `topic_ask_grants`.
CREATE TABLE IF NOT EXISTS topic_handoff_grants (
    id TEXT PRIMARY KEY NOT NULL,
    source_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    target_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('once', 'always')),
    created_at TEXT NOT NULL,
    consumed_at TEXT,
    revoked_at TEXT,
    CHECK (source_topic_id != target_topic_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_handoff_grants_pair
    ON topic_handoff_grants(source_topic_id, target_topic_id, revoked_at, consumed_at);

-- Same-environment cross-Topic task handoffs with provenance, hop-depth anti-loop tracking,
-- deliverable links, and automatic reply summaries (delivery != acceptance, #125).
CREATE TABLE IF NOT EXISTS topic_handoffs (
    id TEXT PRIMARY KEY NOT NULL,
    source_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    source_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    source_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    source_card_item_id TEXT,
    target_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    target_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    target_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    sender_agent TEXT NOT NULL,
    task_brief TEXT NOT NULL,
    expected_output TEXT NOT NULL,
    hop_depth INTEGER NOT NULL DEFAULT 1 CHECK (hop_depth >= 1),
    root_handoff_id TEXT NOT NULL,
    visited_topic_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(visited_topic_ids_json)),
    status TEXT NOT NULL CHECK (status IN ('pending_approval', 'dispatched', 'replied', 'rejected', 'failed')),
    reply_summary TEXT,
    deliverables_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(deliverables_json)),
    reply_truncated INTEGER NOT NULL DEFAULT 0 CHECK (reply_truncated IN (0, 1)),
    reply_total_bytes INTEGER,
    reply_item_id TEXT,
    error TEXT,
    grant_id TEXT REFERENCES topic_handoff_grants(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    dispatched_at TEXT,
    replied_at TEXT,
    CHECK (source_topic_id != target_topic_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_handoffs_pending
    ON topic_handoffs(created_at ASC) WHERE status = 'pending_approval';

CREATE INDEX IF NOT EXISTS idx_topic_handoffs_source
    ON topic_handoffs(source_topic_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_handoffs_target
    ON topic_handoffs(target_topic_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_handoffs_target_run
    ON topic_handoffs(target_run_id) WHERE target_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_topic_handoffs_root
    ON topic_handoffs(root_handoff_id, hop_depth ASC);

-- Topic recall. Index the current memory revision only. Scope and status are
-- evaluated against the live projections, never copied into search metadata.
SAVEPOINT topic_recall;
CREATE VIRTUAL TABLE IF NOT EXISTS topic_memory_fts USING fts5(slug, summary, content);

CREATE TRIGGER IF NOT EXISTS topic_memory_fts_insert AFTER INSERT ON topic_memory_entries
BEGIN
    INSERT INTO topic_memory_fts(rowid, slug, summary, content) VALUES (NEW.rowid, NEW.slug, NEW.summary, NEW.content);
END;
CREATE TRIGGER IF NOT EXISTS topic_memory_fts_update AFTER UPDATE OF slug, summary, content ON topic_memory_entries
WHEN OLD.slug IS NOT NEW.slug OR OLD.summary IS NOT NEW.summary OR OLD.content IS NOT NEW.content
BEGIN
    UPDATE topic_memory_fts SET slug = NEW.slug, summary = NEW.summary, content = NEW.content WHERE rowid = OLD.rowid;
END;
CREATE TRIGGER IF NOT EXISTS topic_memory_fts_delete AFTER DELETE ON topic_memory_entries
BEGIN
    DELETE FROM topic_memory_fts WHERE rowid = OLD.rowid;
END;

-- One document per source keeps completing a turn independent of the length
-- of the thread. The source key maps the different primary keys to FTS rowids.
CREATE TABLE IF NOT EXISTS topic_thread_documents (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_topic_thread_documents_thread ON topic_thread_documents(thread_id, id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS topic_thread_fts USING fts5(
    body, content='topic_thread_documents', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS topic_thread_fts_insert AFTER INSERT ON topic_thread_documents
BEGIN
    INSERT INTO topic_thread_fts(rowid, body) VALUES (NEW.id, NEW.body);
END;
CREATE TRIGGER IF NOT EXISTS topic_thread_fts_delete AFTER DELETE ON topic_thread_documents
BEGIN
    INSERT INTO topic_thread_fts(topic_thread_fts, rowid, body) VALUES ('delete', OLD.id, OLD.body);
END;

CREATE TRIGGER IF NOT EXISTS recall_title_insert AFTER INSERT ON threads
BEGIN
    INSERT INTO topic_thread_documents(source, thread_id, body) VALUES ('title:' || NEW.id, NEW.id, NEW.title);
END;
CREATE TRIGGER IF NOT EXISTS recall_title_update AFTER UPDATE OF title ON threads
WHEN OLD.title IS NOT NEW.title
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'title:' || OLD.id;
    INSERT INTO topic_thread_documents(source, thread_id, body) VALUES ('title:' || NEW.id, NEW.id, NEW.title);
END;
CREATE TRIGGER IF NOT EXISTS recall_title_delete AFTER DELETE ON threads
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'title:' || OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS recall_issue_insert AFTER INSERT ON thread_issues
BEGIN
    INSERT INTO topic_thread_documents(source, thread_id, body)
    VALUES (json_array('issue', NEW.thread_id, NEW.host, NEW.repository, NEW.number),
            NEW.thread_id, 'Issue #' || NEW.number || ' ' || NEW.title);
END;
CREATE TRIGGER IF NOT EXISTS recall_issue_update AFTER UPDATE OF title ON thread_issues
WHEN NEW.title IS NOT OLD.title
BEGIN
    DELETE FROM topic_thread_documents WHERE source = json_array('issue', OLD.thread_id, OLD.host, OLD.repository, OLD.number);
    INSERT INTO topic_thread_documents(source, thread_id, body)
    VALUES (json_array('issue', NEW.thread_id, NEW.host, NEW.repository, NEW.number),
            NEW.thread_id, 'Issue #' || NEW.number || ' ' || NEW.title);
END;
CREATE TRIGGER IF NOT EXISTS recall_issue_delete AFTER DELETE ON thread_issues
BEGIN
    DELETE FROM topic_thread_documents WHERE source = json_array('issue', OLD.thread_id, OLD.host, OLD.repository, OLD.number);
END;

CREATE TRIGGER IF NOT EXISTS recall_pr_insert AFTER INSERT ON thread_pull_requests
WHEN NEW.source != 'stack-dismissed'
BEGIN
    INSERT INTO topic_thread_documents(source, thread_id, body)
    VALUES (json_array('pr', NEW.thread_id, NEW.host, NEW.repository, NEW.number),
            NEW.thread_id, 'PR #' || NEW.number || ' ' || coalesce(NEW.snapshot_json ->> 'title', ''));
END;
CREATE TRIGGER IF NOT EXISTS recall_pr_update AFTER UPDATE OF snapshot_json, source ON thread_pull_requests
WHEN (OLD.source = 'stack-dismissed') != (NEW.source = 'stack-dismissed')
  OR OLD.snapshot_json ->> 'title' IS NOT NEW.snapshot_json ->> 'title'
BEGIN
    DELETE FROM topic_thread_documents WHERE source = json_array('pr', OLD.thread_id, OLD.host, OLD.repository, OLD.number);
    INSERT INTO topic_thread_documents(source, thread_id, body)
    SELECT json_array('pr', NEW.thread_id, NEW.host, NEW.repository, NEW.number),
           NEW.thread_id, 'PR #' || NEW.number || ' ' || coalesce(NEW.snapshot_json ->> 'title', '')
    WHERE NEW.source != 'stack-dismissed';
END;
CREATE TRIGGER IF NOT EXISTS recall_pr_delete AFTER DELETE ON thread_pull_requests
BEGIN
    DELETE FROM topic_thread_documents WHERE source = json_array('pr', OLD.thread_id, OLD.host, OLD.repository, OLD.number);
END;

CREATE TRIGGER IF NOT EXISTS recall_task_insert AFTER INSERT ON delegated_tasks
WHEN NEW.summary IS NOT NULL
BEGIN
    INSERT INTO topic_thread_documents(source, thread_id, run_id, body)
    VALUES ('task:' || NEW.task_id, NEW.child_thread_id, NEW.child_run_id, NEW.summary);
END;
CREATE TRIGGER IF NOT EXISTS recall_task_update AFTER UPDATE OF summary, child_run_id ON delegated_tasks
WHEN OLD.summary IS NOT NEW.summary OR OLD.child_run_id IS NOT NEW.child_run_id
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'task:' || OLD.task_id;
    INSERT INTO topic_thread_documents(source, thread_id, run_id, body)
    SELECT 'task:' || NEW.task_id, NEW.child_thread_id, NEW.child_run_id, NEW.summary WHERE NEW.summary IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recall_task_delete AFTER DELETE ON delegated_tasks
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'task:' || OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS recall_message_insert AFTER INSERT ON turn_items
WHEN NEW.item_type = 'assistant_message' AND NEW.payload_json ->> 'streaming' = 0
BEGIN
    INSERT INTO topic_thread_documents(source, thread_id, run_id, body)
    VALUES ('message:' || NEW.id, NEW.thread_id, NEW.run_id, NEW.payload_json ->> 'text');
END;
CREATE TRIGGER IF NOT EXISTS recall_message_update AFTER UPDATE OF payload_json, item_type, run_id ON turn_items
WHEN (OLD.item_type = 'assistant_message' AND OLD.payload_json ->> 'streaming' = 0)
  OR (NEW.item_type = 'assistant_message' AND NEW.payload_json ->> 'streaming' = 0)
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'message:' || OLD.id;
    INSERT INTO topic_thread_documents(source, thread_id, run_id, body)
    SELECT 'message:' || NEW.id, NEW.thread_id, NEW.run_id, NEW.payload_json ->> 'text'
    WHERE NEW.item_type = 'assistant_message' AND NEW.payload_json ->> 'streaming' = 0;
END;
CREATE TRIGGER IF NOT EXISTS recall_message_delete AFTER DELETE ON turn_items
WHEN OLD.item_type = 'assistant_message'
BEGIN
    DELETE FROM topic_thread_documents WHERE source = 'message:' || OLD.id;
END;

-- The initial population and trigger installation commit together. On later
-- opens LIMIT 0 skips the source scans, including the turn payloads.
INSERT INTO topic_memory_fts(rowid, slug, summary, content)
SELECT rowid, slug, summary, content FROM topic_memory_entries
LIMIT CASE WHEN EXISTS (SELECT 1 FROM topic_memory_fts) THEN 0 ELSE -1 END;

INSERT INTO topic_thread_documents(source, thread_id, run_id, body)
SELECT 'title:' || id, id, NULL, title FROM threads
UNION ALL
SELECT json_array('issue', thread_id, host, repository, number), thread_id, NULL, 'Issue #' || number || ' ' || title FROM thread_issues
UNION ALL
SELECT json_array('pr', thread_id, host, repository, number), thread_id, NULL, 'PR #' || number || ' ' || coalesce(snapshot_json ->> 'title', '')
FROM thread_pull_requests WHERE source != 'stack-dismissed'
UNION ALL
SELECT 'task:' || task_id, child_thread_id, child_run_id, summary FROM delegated_tasks WHERE summary IS NOT NULL
UNION ALL
SELECT 'message:' || id, thread_id, run_id, payload_json ->> 'text' FROM turn_items
WHERE item_type = 'assistant_message' AND payload_json ->> 'streaming' = 0
LIMIT CASE WHEN EXISTS (SELECT 1 FROM topic_thread_documents) THEN 0 ELSE -1 END;
RELEASE topic_recall;
