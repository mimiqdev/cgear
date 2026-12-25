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
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
    unread_override INTEGER NOT NULL DEFAULT 0,
    tags_json TEXT NOT NULL DEFAULT '[]',
    group_json TEXT,
    side_chat INTEGER NOT NULL DEFAULT 0,
    side_chat_context_thread_id TEXT
);

CREATE TABLE IF NOT EXISTS thread_settlements (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    settled_override TEXT NOT NULL CHECK (settled_override IN ('settled', 'active')),
    settled_at TEXT,
    unsettled_at TEXT,
    CHECK ((settled_override = 'settled') = (settled_at IS NOT NULL))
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
    UNIQUE (thread_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_runs_thread_status
    ON runs(thread_id, status, ordinal);

CREATE TABLE IF NOT EXISTS turn_items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    ordinal INTEGER NOT NULL,
    item_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (thread_id, ordinal)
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
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS delegated_completion_delivery (
    task_id TEXT PRIMARY KEY REFERENCES delegated_tasks(task_id) ON DELETE CASCADE,
    delivery_json TEXT NOT NULL CHECK (json_valid(delivery_json)
        AND json_extract(delivery_json, '$.state') IN
            ('pending', 'claimed', 'delivered', 'acknowledged', 'disposed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_tasks_client_request
    ON delegated_tasks(parent_run_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent
    ON delegated_tasks(parent_thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_delegated_tasks_child
    ON delegated_tasks(child_thread_id);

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
    aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('project', 'thread')),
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
    aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('project', 'thread')),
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
    ON effect_outbox(lane, status, available_at, lease_expires_at, created_at);

CREATE INDEX IF NOT EXISTS idx_effect_outbox_command
    ON effect_outbox(command_id, effect_id);

CREATE TABLE IF NOT EXISTS provider_sessions (
    session_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    provider_instance_id TEXT NOT NULL,
    driver TEXT NOT NULL,
    native_thread_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('starting', 'ready', 'running', 'waiting', 'stopped', 'error')),
    runtime_mode TEXT NOT NULL CHECK (runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
    interaction_mode TEXT NOT NULL CHECK (interaction_mode IN ('default', 'plan')),
    model_selection_json TEXT,
    cwd TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_provider_sessions_thread
    ON provider_sessions(thread_id, status);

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

CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    git_ref TEXT NOT NULL,
    tree_sha TEXT,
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
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_delegations_client_request
    ON remote_delegations(parent_run_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_remote_delegations_parent
    ON remote_delegations(parent_thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_remote_delegations_target
    ON remote_delegations(target_environment_id, status);

CREATE TABLE IF NOT EXISTS server_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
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
    project_id TEXT NOT NULL,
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

-- A provider rewind and a Git restore cannot share a transaction. Persist the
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
