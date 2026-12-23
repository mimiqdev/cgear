use anyhow::{Context, Result};
use cgear_contracts::{
    Actor, AggregateKind, ChatAttachment, CheckpointRecord, CheckpointStatus, CommandId,
    CommandReceipt, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedTaskRecord,
    DelegatedTaskWorkState, DelegatedWakePolicy, EffectLane, EnvironmentId, InteractionMode,
    IsoDateTime, LinkOrigin, ModelSelection, OrchestrationEvent, OutboxEffect, ProjectId,
    ProjectShell, ProviderDriverKind, ProviderInstanceId, RequestId, RunId, RunRecord, RunStatus,
    RuntimeMode, RuntimeRequest, SessionId, ThreadHandoffRecord, ThreadId, ThreadItemsPage,
    ThreadLineage, ThreadRelationship, ThreadSearchHit, ThreadSearchResult, ThreadShell,
    ThreadStatus, TurnItem, TurnItemId, WorkspaceBinding,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

pub const DEFAULT_EVENT_RETENTION: i64 = 2_000;
pub const DEFAULT_INITIAL_THREAD_ITEMS_LIMIT: usize = 150;

/// Byte-budget and turn-bounded thread history paging policy, aligned with T3 Code's
/// `threadHistoryPaging.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThreadHistoryPagePolicy {
    pub max_user_turns: usize,
    pub max_raw_turns: usize,
    pub max_items: usize,
    pub max_turn_items: usize,
    pub max_encoded_bytes: usize,
    pub trim_unmatched_turn: bool,
}

pub const INITIAL_THREAD_HISTORY_POLICY: ThreadHistoryPagePolicy = ThreadHistoryPagePolicy {
    max_user_turns: 10,
    max_raw_turns: THREAD_HISTORY_MAX_RAW_TURNS,
    max_items: 75,
    max_turn_items: 500,
    max_encoded_bytes: 1_048_576,
    trim_unmatched_turn: true,
};

pub const OLDER_THREAD_HISTORY_POLICY: ThreadHistoryPagePolicy = ThreadHistoryPagePolicy {
    max_user_turns: 40,
    max_raw_turns: OLDER_THREAD_HISTORY_MAX_RAW_TURNS,
    max_items: 150,
    max_turn_items: 1_000,
    max_encoded_bytes: 2_097_152,
    trim_unmatched_turn: false,
};

/// Upstream `THREAD_HISTORY_MAX_RAW_TURNS` (initial cold-open and default cap).
pub const THREAD_HISTORY_MAX_RAW_TURNS: usize = 150;
/// Upstream `OLDER_THREAD_HISTORY_PAGE_POLICY.maxRawTurns`.
pub const OLDER_THREAD_HISTORY_MAX_RAW_TURNS: usize = 300;
const JUMP_THREAD_HISTORY_MAX_ITEMS: usize = 4_000;
const JUMP_THREAD_HISTORY_MAX_ENCODED_BYTES: usize = 8 * 1_048_576;
const RUN_ID_QUERY_CHUNK_SIZE: usize = 400;
const META_ENVIRONMENT_ID: &str = "environment_id";
const META_ENVIRONMENT_NAME: &str = "environment_name";
const META_PRUNED_THROUGH_SEQ: &str = "events_pruned_through_seq";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvironmentMeta {
    pub environment_id: EnvironmentId,
    pub display_name: String,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationMailboxEntry {
    pub id: String,
    pub thread_id: ThreadId,
    pub source_kind: String,
    pub source_id: String,
    pub payload_json: String,
    pub status: String,
    pub created_at: IsoDateTime,
    pub delivered_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartRecoveryState {
    pub thread_id: ThreadId,
    pub interrupted_run_id: Option<RunId>,
    pub interrupted_at: IsoDateTime,
    pub continuation_count: u32,
    pub last_continuation_run_id: Option<RunId>,
    pub updated_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSessionRecord {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub provider_instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub native_thread_id: Option<String>,
    pub status: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub model_selection: Option<ModelSelection>,
    pub cwd: Option<String>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub closed_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoredEvent {
    pub seq: u64,
    pub event_id: String,
    pub aggregate_kind: AggregateKind,
    pub stream_id: String,
    pub stream_version: u64,
    pub event: OrchestrationEvent,
    pub command_id: Option<CommandId>,
    pub occurred_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoredOutboxEffect {
    pub effect_id: String,
    pub command_id: CommandId,
    pub thread_id: ThreadId,
    pub lane: EffectLane,
    pub effect: OutboxEffect,
    pub status: String,
    pub attempt_count: u32,
    pub available_at: IsoDateTime,
    pub lease_owner: Option<String>,
    pub lease_expires_at: Option<IsoDateTime>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub completed_at: Option<IsoDateTime>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ShellSnapshotData {
    pub seq: u64,
    pub projects: Vec<ProjectShell>,
    pub threads: Vec<ThreadShell>,
}

/// Stateless SQLite projection reader and writer.
///
/// All mutating methods accept a `&Transaction<'_>` so callers (`EventSink`) can
/// compose event append, projection updates, outbox enqueues, and command receipts
/// inside a single atomic transaction.
pub struct ProjectionStore;

impl ProjectionStore {
    pub fn get_or_init_environment_meta(
        conn: &Connection,
        display_name: &str,
    ) -> Result<EnvironmentMeta> {
        let existing_id: Option<(String, String)> = conn
            .query_row(
                "SELECT value, updated_at FROM environment_meta WHERE key = ?1",
                [META_ENVIRONMENT_ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        if let Some((env_id, updated_at)) = existing_id {
            let name: String = conn
                .query_row(
                    "SELECT value FROM environment_meta WHERE key = ?1",
                    [META_ENVIRONMENT_NAME],
                    |row| row.get(0),
                )
                .optional()?
                .unwrap_or_else(|| display_name.to_owned());
            return Ok(EnvironmentMeta {
                environment_id: EnvironmentId::new(env_id),
                display_name: name,
                updated_at: IsoDateTime::new(updated_at),
            });
        }

        let now = IsoDateTime::now();
        let env_id = EnvironmentId::generate();
        conn.execute(
            "INSERT OR IGNORE INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![META_ENVIRONMENT_ID, env_id.as_str(), now.as_str()],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![META_ENVIRONMENT_NAME, display_name, now.as_str()],
        )?;

        let (stored_id, stored_updated): (String, String) = conn.query_row(
            "SELECT value, updated_at FROM environment_meta WHERE key = ?1",
            [META_ENVIRONMENT_ID],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let stored_name: String = conn
            .query_row(
                "SELECT value FROM environment_meta WHERE key = ?1",
                [META_ENVIRONMENT_NAME],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or_else(|| display_name.to_owned());

        Ok(EnvironmentMeta {
            environment_id: EnvironmentId::new(stored_id),
            display_name: stored_name,
            updated_at: IsoDateTime::new(stored_updated),
        })
    }

    pub fn latest_seq(conn: &Connection) -> Result<u64> {
        let seq: i64 = conn.query_row(
            "SELECT MAX(
                COALESCE((SELECT MAX(sequence) FROM events), 0),
                COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)
            )",
            [],
            |row| row.get(0),
        )?;
        Ok(seq.max(0) as u64)
    }

    pub fn pruned_through_seq(conn: &Connection) -> Result<u64> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM environment_meta WHERE key = ?1",
                [META_PRUNED_THROUGH_SEQ],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0))
    }

    pub fn set_pruned_through_seq(tx: &Transaction<'_>, seq: u64, now: &IsoDateTime) -> Result<()> {
        let current: u64 = tx
            .query_row(
                "SELECT value FROM environment_meta WHERE key = ?1",
                [META_PRUNED_THROUGH_SEQ],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if seq > current {
            tx.execute(
                "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![META_PRUNED_THROUGH_SEQ, seq.to_string(), now.as_str()],
            )?;
        }
        Ok(())
    }

    pub fn prune_old_events(tx: &Transaction<'_>, retention: i64, now: &IsoDateTime) -> Result<u64> {
        let head = tx.query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM events",
            [],
            |row| row.get::<_, i64>(0),
        )?;
        let cutoff = head.saturating_sub(retention).min(head);
        if cutoff <= 0 {
            return Ok(0);
        }
        let deleted = tx.execute("DELETE FROM events WHERE sequence <= ?1", params![cutoff])?;
        if deleted > 0 {
            Self::set_pruned_through_seq(tx, cutoff as u64, now)?;
        }
        Ok(deleted as u64)
    }

    pub fn next_stream_version(
        tx: &Transaction<'_>,
        aggregate_kind: AggregateKind,
        stream_id: &str,
    ) -> Result<u64> {
        let kind_str = enum_to_str(&aggregate_kind)?;
        let current: i64 = tx.query_row(
            "SELECT COALESCE(MAX(stream_version), 0) FROM events
             WHERE aggregate_kind = ?1 AND stream_id = ?2",
            params![kind_str, stream_id],
            |row| row.get(0),
        )?;
        Ok((current + 1) as u64)
    }

    pub fn get_shell_snapshot(conn: &Connection) -> Result<ShellSnapshotData> {
        let seq = Self::latest_seq(conn)?;
        let projects = Self::list_projects(conn, false)?;
        let threads = Self::list_threads(conn, false)?;
        Ok(ShellSnapshotData {
            seq,
            projects,
            threads,
        })
    }

    pub fn list_projects(conn: &Connection, include_archived: bool) -> Result<Vec<ProjectShell>> {
        let sql = if include_archived {
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects ORDER BY updated_at DESC"
        } else {
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], map_project_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_project_shell(
        conn: &Connection,
        project_id: &ProjectId,
    ) -> Result<Option<ProjectShell>> {
        conn.query_row(
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects WHERE id = ?1",
            [project_id.as_str()],
            map_project_row,
        )
        .optional()
        .context("failed to query project shell")
    }

    pub fn upsert_project(tx: &Transaction<'_>, project: &ProjectShell) -> Result<()> {
        let model_json = project
            .default_model_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        tx.execute(
            "INSERT INTO projects (id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               workspace_root = excluded.workspace_root,
               default_model_selection_json = excluded.default_model_selection_json,
               updated_at = excluded.updated_at,
               archived_at = excluded.archived_at",
            params![
                project.id.as_str(),
                project.title,
                project.workspace_root,
                model_json,
                project.created_at.as_str(),
                project.updated_at.as_str(),
                project.archived_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        Ok(())
    }

    pub fn delete_project(tx: &Transaction<'_>, project_id: &ProjectId) -> Result<()> {
        tx.execute(
            "DELETE FROM environment_meta WHERE key IN
             (SELECT ?1 || id FROM threads WHERE project_id = ?2)",
            params![crate::thread_title::TITLE_ORIGIN_KEY_PREFIX, project_id.as_str()],
        )?;
        tx.execute(
            "DELETE FROM projects WHERE id = ?1",
            [project_id.as_str()],
        )?;
        Ok(())
    }

    pub fn list_threads(conn: &Connection, include_archived: bool) -> Result<Vec<ThreadShell>> {
        let sql = if include_archived {
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held
             FROM threads ORDER BY updated_at DESC"
        } else {
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held
             FROM threads WHERE archived_at IS NULL ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], map_thread_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_thread_shell(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<ThreadShell>> {
        conn.query_row(
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held
             FROM threads WHERE id = ?1",
            [thread_id.as_str()],
            map_thread_row,
        )
        .optional()
        .context("failed to query thread shell")
    }

    pub fn upsert_thread(tx: &Transaction<'_>, thread: &ThreadShell) -> Result<()> {
        let model_json = serde_json::to_string(&thread.model_selection)?;
        let created_by = enum_to_str(&thread.created_by)?;
        let creation_source = enum_to_str(&thread.creation_source)?;
        let runtime_mode = enum_to_str(&thread.runtime_mode)?;
        let interaction_mode = enum_to_str(&thread.interaction_mode)?;
        let relationship = thread
            .lineage
            .relationship_to_parent
            .as_ref()
            .map(enum_to_str)
            .transpose()?;
        let status = enum_to_str(&thread.status)?;
        let workspace_json = thread
            .workspace
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let link_origin_json = thread
            .link_origin
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let handoff_json = thread
            .handoff
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let pinned_at = thread.pinned_at.as_ref().map(IsoDateTime::as_str);
        let goal_json = thread
            .goal
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        tx.execute(
            "INSERT INTO threads (
                id, project_id, title, created_by, creation_source, provider_instance_id,
                model_selection_json, runtime_mode, interaction_mode,
                parent_thread_id, relationship_to_parent, root_thread_id,
                status, active_run_id, latest_run_id, active_provider_thread_id,
                pending_request_count, item_count, last_error, latest_message_preview,
                created_at, updated_at, archived_at,
                workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                queue_held
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                provider_instance_id = excluded.provider_instance_id,
                model_selection_json = excluded.model_selection_json,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                status = excluded.status,
                active_run_id = excluded.active_run_id,
                latest_run_id = excluded.latest_run_id,
                active_provider_thread_id = excluded.active_provider_thread_id,
                pending_request_count = excluded.pending_request_count,
                item_count = excluded.item_count,
                last_error = excluded.last_error,
                latest_message_preview = excluded.latest_message_preview,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at,
                workspace_json = excluded.workspace_json,
                link_origin_json = excluded.link_origin_json,
                handoff_json = excluded.handoff_json,
                pinned_at = excluded.pinned_at,
                goal_json = excluded.goal_json,
                queue_held = excluded.queue_held",
            params![
                thread.id.as_str(),
                thread.project_id.as_str(),
                thread.title,
                created_by,
                creation_source,
                thread.provider_instance_id.as_str(),
                model_json,
                runtime_mode,
                interaction_mode,
                thread.lineage.parent_thread_id.as_ref().map(ThreadId::as_str),
                relationship,
                thread.lineage.root_thread_id.as_str(),
                status,
                thread.active_run_id.as_ref().map(RunId::as_str),
                thread.latest_run_id.as_ref().map(RunId::as_str),
                thread.active_provider_thread_id,
                thread.pending_request_count as i64,
                thread.item_count as i64,
                thread.last_error,
                thread.latest_message_preview,
                thread.created_at.as_str(),
                thread.updated_at.as_str(),
                thread.archived_at.as_ref().map(IsoDateTime::as_str),
                workspace_json,
                link_origin_json,
                handoff_json,
                pinned_at,
                goal_json,
                if thread.queue_held { 1i64 } else { 0i64 },
            ],
        )?;
        Ok(())
    }

    pub fn delete_thread(tx: &Transaction<'_>, thread_id: &ThreadId) -> Result<()> {
        crate::thread_title::delete_title_origin(tx, thread_id)?;
        tx.execute("DELETE FROM threads WHERE id = ?1", [thread_id.as_str()])?;
        Ok(())
    }

    pub fn get_restart_recovery_state(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<RestartRecoveryState>> {
        conn.query_row(
            "SELECT thread_id, interrupted_run_id, interrupted_at, continuation_count,
                    last_continuation_run_id, updated_at
             FROM restart_recovery_state WHERE thread_id = ?1",
            [thread_id.as_str()],
            map_restart_recovery_state_row,
        )
        .optional()
        .context("failed to query restart recovery state")
    }

    pub fn list_restart_recovery_states(conn: &Connection) -> Result<Vec<RestartRecoveryState>> {
        let mut stmt = conn.prepare(
            "SELECT thread_id, interrupted_run_id, interrupted_at, continuation_count,
                    last_continuation_run_id, updated_at
             FROM restart_recovery_state ORDER BY interrupted_at ASC",
        )?;
        let rows = stmt.query_map([], map_restart_recovery_state_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_restart_recovery_state(
        tx: &Transaction<'_>,
        state: &RestartRecoveryState,
    ) -> Result<()> {
        tx.execute(
            "INSERT INTO restart_recovery_state (
                thread_id, interrupted_run_id, interrupted_at, continuation_count,
                last_continuation_run_id, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(thread_id) DO UPDATE SET
                interrupted_run_id = excluded.interrupted_run_id,
                interrupted_at = excluded.interrupted_at,
                continuation_count = excluded.continuation_count,
                last_continuation_run_id = excluded.last_continuation_run_id,
                updated_at = excluded.updated_at",
            params![
                state.thread_id.as_str(),
                state.interrupted_run_id.as_ref().map(RunId::as_str),
                state.interrupted_at.as_str(),
                state.continuation_count as i64,
                state.last_continuation_run_id.as_ref().map(RunId::as_str),
                state.updated_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn delete_restart_recovery_state(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
    ) -> Result<()> {
        tx.execute(
            "DELETE FROM restart_recovery_state WHERE thread_id = ?1",
            [thread_id.as_str()],
        )?;
        Ok(())
    }

    pub fn record_restart_interruption(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
        interrupted_run_id: Option<&RunId>,
        now: &IsoDateTime,
    ) -> Result<RestartRecoveryState> {
        let existing = Self::get_restart_recovery_state(tx, thread_id)?;
        let (continuation_count, last_continuation_run_id) = match existing {
            Some(state)
                if interrupted_run_id.is_some_and(|run_id| {
                    state.last_continuation_run_id.as_ref() == Some(run_id)
                        || state.interrupted_run_id.as_ref() == Some(run_id)
                }) => (state.continuation_count, state.last_continuation_run_id),
            _ => (0, None),
        };
        let state = RestartRecoveryState {
            thread_id: thread_id.clone(),
            interrupted_run_id: interrupted_run_id.cloned(),
            interrupted_at: now.clone(),
            continuation_count,
            last_continuation_run_id,
            updated_at: now.clone(),
        };
        Self::upsert_restart_recovery_state(tx, &state)?;
        Ok(state)
    }

    pub fn mark_restart_continuation(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
        continuation_run_id: &RunId,
        now: &IsoDateTime,
    ) -> Result<RestartRecoveryState> {
        let mut state = Self::get_restart_recovery_state(tx, thread_id)?.unwrap_or(
            RestartRecoveryState {
                thread_id: thread_id.clone(),
                interrupted_run_id: None,
                interrupted_at: now.clone(),
                continuation_count: 0,
                last_continuation_run_id: None,
                updated_at: now.clone(),
            },
        );
        state.continuation_count = state.continuation_count.saturating_add(1);
        state.last_continuation_run_id = Some(continuation_run_id.clone());
        state.updated_at = now.clone();
        Self::upsert_restart_recovery_state(tx, &state)?;
        Ok(state)
    }

    pub fn get_thread_detail(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<cgear_contracts::ThreadDetail>> {
        let Some(thread) = Self::get_thread_shell(conn, thread_id)? else {
            return Ok(None);
        };
        let runs = Self::list_runs(conn, thread_id)?;
        let page = Self::list_turn_items_with_policy(
            conn,
            thread_id,
            None,
            INITIAL_THREAD_HISTORY_POLICY,
        )?;
        let pending_requests = Self::list_pending_requests(conn, thread_id)?;
        let delegated_tasks = Self::list_delegated_tasks(conn, thread_id)?;
        let checkpoints = Self::list_checkpoints(conn, thread_id)?;
        let seq = Self::latest_seq(conn)?;
        Ok(Some(cgear_contracts::ThreadDetail {
            thread,
            runs,
            items: page.items,
            pending_requests,
            delegated_tasks,
            checkpoints,
            has_earlier_items: page.has_earlier_items,
            total_item_count: page.total_item_count,
            earliest_loaded_item_id: page.earliest_loaded_item_id,
            seq,
        }))
    }

    pub fn list_checkpoints(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<CheckpointRecord>> {
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, run_id, git_ref, tree_sha, status, error, created_at
             FROM checkpoints WHERE thread_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_checkpoint_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_checkpoint(
        conn: &Connection,
        checkpoint_id: &str,
    ) -> Result<Option<CheckpointRecord>> {
        conn.query_row(
            "SELECT id, thread_id, run_id, git_ref, tree_sha, status, error, created_at
             FROM checkpoints WHERE id = ?1",
            [checkpoint_id],
            map_checkpoint_row,
        )
        .optional()
        .context("failed to query checkpoint")
    }

    pub fn upsert_checkpoint(tx: &Transaction<'_>, checkpoint: &CheckpointRecord) -> Result<()> {
        let status = enum_to_str(&checkpoint.status)?;
        tx.execute(
            "INSERT INTO checkpoints (
                id, thread_id, run_id, git_ref, tree_sha, status, error, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                git_ref = excluded.git_ref,
                tree_sha = excluded.tree_sha,
                status = excluded.status,
                error = excluded.error",
            params![
                checkpoint.id,
                checkpoint.thread_id.as_str(),
                checkpoint.run_id.as_str(),
                checkpoint.git_ref,
                checkpoint.tree_sha,
                status,
                checkpoint.error,
                checkpoint.created_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn next_run_ordinal(conn: &Connection, thread_id: &ThreadId) -> Result<u64> {
        let max_ord: i64 = conn.query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM runs WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok((max_ord + 1) as u64)
    }

    pub fn list_runs(conn: &Connection, thread_id: &ThreadId) -> Result<Vec<RunRecord>> {
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order
             FROM runs WHERE thread_id = ?1 ORDER BY ordinal ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_run_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_active_runs(conn: &Connection) -> Result<Vec<RunRecord>> {
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order
             FROM runs WHERE status IN ('queued', 'running') ORDER BY requested_at ASC",
        )?;
        let rows = stmt.query_map([], map_run_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_run(conn: &Connection, run_id: &RunId) -> Result<Option<RunRecord>> {
        conn.query_row(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order
             FROM runs WHERE id = ?1",
            [run_id.as_str()],
            map_run_row,
        )
        .optional()
        .context("failed to query run")
    }

    pub fn upsert_run(tx: &Transaction<'_>, run: &RunRecord) -> Result<()> {
        let status = enum_to_str(&run.status)?;
        let model_json = serde_json::to_string(&run.model_selection)?;
        let runtime_mode = enum_to_str(&run.runtime_mode)?;
        let interaction_mode = enum_to_str(&run.interaction_mode)?;
        let created_by = enum_to_str(&run.created_by)?;
        let creation_source = enum_to_str(&run.creation_source)?;
        let attachments_json = if run.attachments.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&run.attachments)?)
        };
        let usage_json = run
            .usage
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        tx.execute(
            "INSERT INTO runs (
                id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                runtime_mode, interaction_mode, created_by, creation_source,
                parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                attachments_json, usage_json, queue_order
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                model_selection_json = excluded.model_selection_json,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                error = excluded.error,
                attachments_json = excluded.attachments_json,
                usage_json = excluded.usage_json,
                queue_order = excluded.queue_order",
            params![
                run.id.as_str(),
                run.thread_id.as_str(),
                run.ordinal as i64,
                status,
                run.provider_instance_id.as_str(),
                model_json,
                runtime_mode,
                interaction_mode,
                created_by,
                creation_source,
                run.parent_run_id.as_ref().map(RunId::as_str),
                run.delegated_task_id.as_ref().map(DelegatedTaskId::as_str),
                run.requested_at.as_str(),
                run.started_at.as_ref().map(IsoDateTime::as_str),
                run.completed_at.as_ref().map(IsoDateTime::as_str),
                run.error,
                attachments_json,
                usage_json,
                run.queue_order,
            ],
        )?;
        Ok(())
    }

    /// Keep the transcript readable while excluding rewound runs from future prompts.
    pub fn list_context_items(conn: &Connection, thread_id: &ThreadId) -> Result<Vec<TurnItem>> {
        let mut stmt = conn.prepare(
            "SELECT i.payload_json FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id=i.run_id
             WHERE i.thread_id=?1 AND b.rewound_to IS NULL ORDER BY i.ordinal ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?;
        rows.map(|payload| Ok(serde_json::from_str(&payload?)?)).collect()
    }

    pub fn list_turn_items(conn: &Connection, thread_id: &ThreadId) -> Result<Vec<TurnItem>> {
        let mut stmt = conn.prepare(
            "SELECT payload_json FROM turn_items WHERE thread_id = ?1 ORDER BY ordinal ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            let json = row?;
            out.push(serde_json::from_str(&json)?);
        }
        Ok(out)
    }

    /// Returns a chronologically ordered page of turn items bounded by both real human user turns,
    /// raw wake/input turns, and serialized JSON byte budget, aligned with T3 Code's
    /// `threadHistoryPaging.ts`.
    pub fn list_turn_items_with_policy(
        conn: &Connection,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        policy: ThreadHistoryPagePolicy,
    ) -> Result<ThreadItemsPage> {
        let max_raw_turns = policy.max_raw_turns;
        let total_item_count = Self::count_turn_items(conn, thread_id)? as usize;
        let max_rows = policy.max_turn_items.max(policy.max_items);
        let upper_ordinal = match before_item_id {
            Some(cursor_id) => {
                let ord = find_turn_item_ordinal(conn, thread_id, cursor_id)?;
                if ord.is_none() {
                    return Ok(empty_turn_items_page(total_item_count, false));
                }
                ord
            }
            None => None,
        };
        if max_rows == 0 {
            let has_earlier_items = match upper_ordinal {
                None => total_item_count > 0,
                Some(ord) => {
                    let count_before: i64 = conn.query_row(
                        "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1 AND ordinal < ?2",
                        params![thread_id.as_str(), ord],
                        |row| row.get(0),
                    )?;
                    count_before > 0
                }
            };
            return Ok(empty_turn_items_page(total_item_count, has_earlier_items));
        }

        let raw_rows = fetch_turn_item_rows_desc(
            conn,
            thread_id,
            upper_ordinal,
            max_rows.saturating_add(1),
        )?;
        if raw_rows.is_empty() {
            return Ok(empty_turn_items_page(total_item_count, false));
        }

        let first_input_ord = load_first_input_ordinals(conn, thread_id, &raw_rows)?;

        // Match T3 `selectOlderTimelinePage` (threadHistoryPaging.ts:922-955):
        // check whether ANY row strictly before the page boundary is a real human user turn
        // (`created_by == User` and opening input of its run or standalone), rather than counting
        // steers or agent/system wake turns.
        let has_user_turn = has_earlier_user_turn(conn, thread_id, upper_ordinal)?;
        let effective_max_items = if has_user_turn {
            policy.max_turn_items
        } else {
            policy.max_items
        };

        let mut selected: Vec<(String, TurnItem, usize)> = Vec::new();
        let mut encoded_bytes: usize = 0;
        let mut user_turn_count: usize = 0;
        let mut raw_turn_count: usize = 0;

        for row in &raw_rows {
            if !selected.is_empty() {
                if selected.len() >= effective_max_items {
                    break;
                }
                if has_user_turn
                    && ((policy.max_user_turns > 0 && user_turn_count >= policy.max_user_turns)
                        || (max_raw_turns > 0 && raw_turn_count >= max_raw_turns))
                {
                    break;
                }
            }

            let item: TurnItem = serde_json::from_str(&row.payload_json)?;
            let item_bytes = serde_json::to_string(&item)?.len();
            if !selected.is_empty()
                && encoded_bytes.saturating_add(item_bytes) > policy.max_encoded_bytes
            {
                break;
            }

            let (is_user_turn, is_raw_turn) =
                classify_history_turn_item(&item, row.ordinal, &first_input_ord);
            if is_user_turn {
                user_turn_count = user_turn_count.saturating_add(1);
            }
            if is_raw_turn {
                raw_turn_count = raw_turn_count.saturating_add(1);
            }
            encoded_bytes = encoded_bytes.saturating_add(item_bytes);
            selected.push((row.id.clone(), item, item_bytes));
        }

        // Inside a single turn longer than the cold-open window (e.g. row/raw-turn/byte budget hit
        // before reaching the opening human UserMessage), trim to `max_items` to match T3 cold-open
        // selection and recompute `encoded_bytes` for the retained slice.
        if user_turn_count == 0
            && policy.trim_unmatched_turn
            && selected.len() > policy.max_items
        {
            selected.truncate(policy.max_items);
            encoded_bytes = selected.iter().map(|(_, _, bytes)| *bytes).sum();
        }

        let has_earlier_items = raw_rows.len() > selected.len();
        selected.reverse();

        let earliest_loaded_item_id = selected.first().map(|(id, _, _)| TurnItemId::new(id.clone()));
        let items = selected.into_iter().map(|(_, item, _)| item).collect();

        Ok(ThreadItemsPage {
            items,
            has_earlier_items,
            total_item_count,
            earliest_loaded_item_id,
            encoded_bytes,
            user_turn_count,
        })
    }

    /// Jump-load items strictly before `before_item_id` (or from latest when `None`) back through
    /// and including `until_item_id`, extending back to the opening human `UserMessage` when the
    /// target lies inside a human-started run and budget permits. Bounded by T3's
    /// `THREAD_HISTORY_JUMP_PAGE_POLICY` (`maxItems: 4_000`, `maxEncodedBytes: 8 MiB`).
    pub fn list_turn_items_until_item(
        conn: &Connection,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        until_item_id: &str,
    ) -> Result<ThreadItemsPage> {
        let total_item_count = Self::count_turn_items(conn, thread_id)? as usize;
        let upper_ordinal = match before_item_id {
            Some(cursor_id) => {
                let ord = find_turn_item_ordinal(conn, thread_id, cursor_id)?;
                if ord.is_none() {
                    return Ok(empty_turn_items_page(total_item_count, false));
                }
                ord
            }
            None => None,
        };

        let raw_rows = fetch_turn_item_rows_desc(
            conn,
            thread_id,
            upper_ordinal,
            JUMP_THREAD_HISTORY_MAX_ITEMS.saturating_add(1),
        )?;
        if raw_rows.is_empty() {
            return Ok(empty_turn_items_page(total_item_count, false));
        }

        let first_input_ord = load_first_input_ordinals(conn, thread_id, &raw_rows)?;

        let mut selected: Vec<(String, TurnItem)> = Vec::new();
        let mut encoded_bytes: usize = 0;
        let mut user_turn_count: usize = 0;
        let mut target_stop_ordinal: Option<i64> = None;

        for row in &raw_rows {
            if !selected.is_empty() && selected.len() >= JUMP_THREAD_HISTORY_MAX_ITEMS {
                break;
            }
            let item: TurnItem = serde_json::from_str(&row.payload_json)?;
            let item_bytes = serde_json::to_string(&item)?.len();
            if !selected.is_empty()
                && encoded_bytes.saturating_add(item_bytes) > JUMP_THREAD_HISTORY_MAX_ENCODED_BYTES
            {
                break;
            }
            let (is_user_turn, _) =
                classify_history_turn_item(&item, row.ordinal, &first_input_ord);
            if is_user_turn {
                user_turn_count = user_turn_count.saturating_add(1);
            }
            encoded_bytes = encoded_bytes.saturating_add(item_bytes);
            selected.push((row.id.clone(), item));

            if let Some(stop_ord) = target_stop_ordinal {
                if row.ordinal <= stop_ord {
                    break;
                }
                continue;
            }

            if row.id == until_item_id {
                let opening_ord = row
                    .run_id
                    .as_deref()
                    .and_then(|rid| first_input_ord.get(rid).copied());
                match opening_ord {
                    Some(open_ord)
                        if open_ord < row.ordinal
                            && is_ordinal_human_user_message(conn, thread_id, open_ord)? =>
                    {
                        target_stop_ordinal = Some(open_ord);
                    }
                    _ => break,
                }
            }
        }

        let has_earlier_items = raw_rows.len() > selected.len();
        selected.reverse();
        let earliest_loaded_item_id = selected.first().map(|(id, _)| TurnItemId::new(id.clone()));
        let items = selected.into_iter().map(|(_, item)| item).collect();

        Ok(ThreadItemsPage {
            items,
            has_earlier_items,
            total_item_count,
            earliest_loaded_item_id,
            encoded_bytes,
            user_turn_count,
        })
    }

    /// Returns a chronologically ordered page of turn items for `thread_id`.
    /// When `before_item_id` is `None`, returns the latest `limit` items.
    /// When `before_item_id` is `Some(id)`, returns up to `limit` items strictly before that item.
    pub fn list_turn_items_page(
        conn: &Connection,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        limit: usize,
    ) -> Result<ThreadItemsPage> {
        let total_item_count = Self::count_turn_items(conn, thread_id)? as usize;
        if limit == 0 {
            let has_earlier_items = match before_item_id {
                None => total_item_count > 0,
                Some(cursor_id) => {
                    let cursor_ordinal: Option<i64> = conn
                        .query_row(
                            "SELECT ordinal FROM turn_items WHERE thread_id = ?1 AND id = ?2",
                            params![thread_id.as_str(), cursor_id],
                            |row| row.get(0),
                        )
                        .optional()?;
                    match cursor_ordinal {
                        Some(ord) => {
                            let count_before: i64 = conn.query_row(
                                "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1 AND ordinal < ?2",
                                params![thread_id.as_str(), ord],
                                |row| row.get(0),
                            )?;
                            count_before > 0
                        }
                        None => false,
                    }
                }
            };
            return Ok(ThreadItemsPage {
                items: Vec::new(),
                has_earlier_items,
                total_item_count,
                earliest_loaded_item_id: None,
                encoded_bytes: 0,
                user_turn_count: 0,
            });
        }

        let fetch_limit = (limit.saturating_add(1)) as i64;
        let mut raw_rows: Vec<(String, String)> = Vec::new();
        if let Some(cursor_id) = before_item_id {
            let cursor_ordinal: Option<i64> = conn
                .query_row(
                    "SELECT ordinal FROM turn_items WHERE thread_id = ?1 AND id = ?2",
                    params![thread_id.as_str(), cursor_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(ord) = cursor_ordinal else {
                return Ok(ThreadItemsPage {
                    items: Vec::new(),
                    has_earlier_items: false,
                    total_item_count,
                    earliest_loaded_item_id: None,
                    encoded_bytes: 0,
                    user_turn_count: 0,
                });
            };
            let mut stmt = conn.prepare(
                "SELECT id, payload_json FROM turn_items
                 WHERE thread_id = ?1 AND ordinal < ?2
                 ORDER BY ordinal DESC LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![thread_id.as_str(), ord, fetch_limit], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                raw_rows.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, payload_json FROM turn_items
                 WHERE thread_id = ?1
                 ORDER BY ordinal DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![thread_id.as_str(), fetch_limit], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                raw_rows.push(row?);
            }
        }

        let has_earlier_items = raw_rows.len() > limit;
        if has_earlier_items {
            raw_rows.truncate(limit);
        }
        raw_rows.reverse();

        let earliest_loaded_item_id = raw_rows.first().map(|(id, _)| TurnItemId::new(id.clone()));
        let mut items = Vec::with_capacity(raw_rows.len());
        let mut encoded_bytes = 0usize;
        let mut user_turn_count = 0usize;
        for (_, json) in raw_rows {
            let item: TurnItem = serde_json::from_str(&json)?;
            encoded_bytes = encoded_bytes.saturating_add(serde_json::to_string(&item)?.len());
            if matches!(item, TurnItem::UserMessage { .. }) {
                user_turn_count = user_turn_count.saturating_add(1);
            }
            items.push(item);
        }

        Ok(ThreadItemsPage {
            items,
            has_earlier_items,
            total_item_count,
            earliest_loaded_item_id,
            encoded_bytes,
            user_turn_count,
        })
    }

    pub fn get_turn_item(conn: &Connection, item_id: &TurnItemId) -> Result<Option<TurnItem>> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM turn_items WHERE id = ?1",
                [item_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|json| Ok(serde_json::from_str(&json)?)).transpose()
    }

    /// Reads a single turn item scoped to `thread_id` so callers cannot fetch items
    /// belonging to another thread (e.g. when hydrating an item trimmed by byte budget).
    pub fn get_turn_item_for_thread(
        conn: &Connection,
        thread_id: &ThreadId,
        item_id: &TurnItemId,
    ) -> Result<Option<TurnItem>> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM turn_items WHERE thread_id = ?1 AND id = ?2",
                params![thread_id.as_str(), item_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|json| Ok(serde_json::from_str(&json)?)).transpose()
    }

    pub fn upsert_turn_item(tx: &Transaction<'_>, item: &TurnItem) -> Result<()> {
        let (id, thread_id, run_id, item_type, created_at, updated_at) = turn_item_meta(item);
        let payload_json = serde_json::to_string(item)?;
        let existing_ordinal: Option<i64> = tx
            .query_row(
                "SELECT ordinal FROM turn_items WHERE id = ?1",
                [id.as_str()],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(ordinal) = existing_ordinal {
            tx.execute(
                "UPDATE turn_items SET payload_json = ?1, updated_at = ?2, item_type = ?3, run_id = ?4
                 WHERE id = ?5 AND ordinal = ?6",
                params![
                    payload_json,
                    updated_at.as_str(),
                    item_type,
                    run_id.as_ref().map(RunId::as_str),
                    id.as_str(),
                    ordinal,
                ],
            )?;
        } else {
            let next_ordinal: i64 = tx.query_row(
                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turn_items WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )?;
            tx.execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, item_type, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id.as_str(),
                    thread_id.as_str(),
                    run_id.as_ref().map(RunId::as_str),
                    next_ordinal,
                    item_type,
                    payload_json,
                    created_at.as_str(),
                    updated_at.as_str(),
                ],
            )?;
        }
        Ok(())
    }

    pub fn count_turn_items(conn: &Connection, thread_id: &ThreadId) -> Result<u32> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    /// Searches non-archived threads (title and user/assistant message text) case-insensitively.
    /// Deduplicates per thread (preferring the latest matching message snippet over title),
    /// sorts by `updated_at DESC`, and caps at `limit` (default 30).
    pub fn search_threads(
        conn: &Connection,
        query: &str,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<ThreadSearchResult> {
        let trimmed = query.trim();
        let cap = if limit == 0 { 30 } else { limit.min(100) };
        if trimmed.is_empty() {
            return Ok(ThreadSearchResult {
                query: query.to_owned(),
                hits: Vec::new(),
            });
        }
        let needle_lower = trimmed.to_lowercase();
        let project_filter = project_id.map(str::trim).filter(|s| !s.is_empty());

        let mut best_by_thread: std::collections::HashMap<String, ThreadSearchHit> =
            std::collections::HashMap::new();

        // 1. Scan user/assistant messages newest-first so the first match per thread is latest.
        let mut msg_sql = String::from(
            "SELECT t.id, t.project_id, t.title, t.updated_at, ti.id, ti.payload_json
             FROM turn_items ti
             INNER JOIN threads t ON t.id = ti.thread_id
             WHERE t.archived_at IS NULL
               AND ti.item_type IN ('user_message', 'assistant_message')",
        );
        if project_filter.is_some() {
            msg_sql.push_str(" AND t.project_id = ?1");
        }
        msg_sql.push_str(" ORDER BY t.updated_at DESC, ti.ordinal DESC");

        let mut msg_stmt = conn.prepare(&msg_sql)?;
        let handle_msg_row = |row: &rusqlite::Row<'_>| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        };
        let msg_rows: Vec<_> = if let Some(pid) = project_filter {
            msg_stmt
                .query_map([pid], handle_msg_row)?
                .collect::<rusqlite::Result<_>>()?
        } else {
            msg_stmt
                .query_map([], handle_msg_row)?
                .collect::<rusqlite::Result<_>>()?
        };

        for (thread_id, proj_id, thread_title, updated_at, item_id, payload_json) in msg_rows {
            if best_by_thread.contains_key(&thread_id) {
                continue;
            }
            let Ok(payload) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
                continue;
            };
            let Some(text) = payload.get("text").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if let Some(snippet) = extract_match_snippet(text, &needle_lower, 140) {
                best_by_thread.insert(
                    thread_id.clone(),
                    ThreadSearchHit {
                        thread_id: ThreadId::new(thread_id),
                        project_id: ProjectId::new(proj_id),
                        thread_title,
                        item_id: Some(TurnItemId::new(item_id)),
                        snippet,
                        updated_at,
                    },
                );
            }
        }

        // 2. Check thread titles for threads without a message match.
        let mut title_sql = String::from(
            "SELECT id, project_id, title, updated_at
             FROM threads
             WHERE archived_at IS NULL",
        );
        if project_filter.is_some() {
            title_sql.push_str(" AND project_id = ?1");
        }
        title_sql.push_str(" ORDER BY updated_at DESC");

        let mut title_stmt = conn.prepare(&title_sql)?;
        let handle_title_row = |row: &rusqlite::Row<'_>| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        };
        let title_rows: Vec<_> = if let Some(pid) = project_filter {
            title_stmt
                .query_map([pid], handle_title_row)?
                .collect::<rusqlite::Result<_>>()?
        } else {
            title_stmt
                .query_map([], handle_title_row)?
                .collect::<rusqlite::Result<_>>()?
        };

        for (thread_id, proj_id, thread_title, updated_at) in title_rows {
            if best_by_thread.contains_key(&thread_id) {
                continue;
            }
            if let Some(snippet) = extract_match_snippet(&thread_title, &needle_lower, 140) {
                best_by_thread.insert(
                    thread_id.clone(),
                    ThreadSearchHit {
                        thread_id: ThreadId::new(thread_id),
                        project_id: ProjectId::new(proj_id),
                        thread_title,
                        item_id: None,
                        snippet,
                        updated_at,
                    },
                );
            }
        }

        let mut hits: Vec<ThreadSearchHit> = best_by_thread.into_values().collect();
        hits.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.thread_id.as_str().cmp(right.thread_id.as_str()))
        });
        hits.truncate(cap);

        Ok(ThreadSearchResult {
            query: query.to_owned(),
            hits,
        })
    }

    pub fn list_pending_requests(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<RuntimeRequest>> {
        let mut stmt = conn.prepare(
            "SELECT payload_json FROM runtime_requests
             WHERE thread_id = ?1 AND status = 'pending' ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            let json = row?;
            out.push(serde_json::from_str(&json)?);
        }
        Ok(out)
    }

    pub fn get_runtime_request(
        conn: &Connection,
        request_id: &RequestId,
    ) -> Result<Option<RuntimeRequest>> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM runtime_requests WHERE id = ?1",
                [request_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|json| Ok(serde_json::from_str(&json)?)).transpose()
    }

    pub fn count_pending_requests(conn: &Connection, thread_id: &ThreadId) -> Result<u32> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM runtime_requests WHERE thread_id = ?1 AND status = 'pending'",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    pub fn upsert_runtime_request(tx: &Transaction<'_>, req: &RuntimeRequest) -> Result<()> {
        let kind = enum_to_str(&req.kind)?;
        let status = enum_to_str(&req.status)?;
        let decision = req.decision.as_ref().map(enum_to_str).transpose()?;
        let answers_json = req.answers.as_ref().map(serde_json::to_string).transpose()?;
        let answered_by = req.answered_by.as_ref().map(enum_to_str).transpose()?;
        let payload_json = serde_json::to_string(req)?;

        tx.execute(
            "INSERT INTO runtime_requests (
                id, thread_id, run_id, turn_item_id, native_request_id, kind, status,
                payload_json, decision, feedback, answers_json, answered_by, created_at, resolved_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                payload_json = excluded.payload_json,
                decision = excluded.decision,
                feedback = excluded.feedback,
                answers_json = excluded.answers_json,
                answered_by = excluded.answered_by,
                resolved_at = excluded.resolved_at",
            params![
                req.id.as_str(),
                req.thread_id.as_str(),
                req.run_id.as_ref().map(RunId::as_str),
                req.turn_item_id.as_ref().map(TurnItemId::as_str),
                req.native_request_id,
                kind,
                status,
                payload_json,
                decision,
                req.feedback,
                answers_json,
                answered_by,
                req.created_at.as_str(),
                req.resolved_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        Ok(())
    }

    /// Only the run that spawned the task can still be waiting for it inline.
    /// A later run on the same thread must not suppress a late result.
    pub(crate) fn should_wake_for_result(
        conn: &Connection,
        task: &DelegatedTaskRecord,
    ) -> Result<bool> {
        if task.notification_disposed_at.is_some() {
            return Ok(false);
        }
        Ok(match task.wake_policy {
            DelegatedWakePolicy::OnComplete => true,
            DelegatedWakePolicy::Silent => false,
            DelegatedWakePolicy::SettledOnly => Self::get_run(conn, &task.parent_run_id)?
                .is_none_or(|run| run.status.is_terminal()),
        })
    }

    /// A result wake replaces a synthetic goal turn. Check the whole parent thread:
    /// sibling tasks can outlive both the delegating run and earlier result wakes.
    pub(crate) fn expects_delegated_wake(
        conn: &Connection,
        parent_thread_id: &ThreadId,
    ) -> Result<bool> {
        conn.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM delegated_tasks t
                WHERE t.parent_thread_id = ?1 AND t.notification_disposed_at IS NULL
                  AND t.wake_policy IN ('on_complete', 'settled_only')
                  AND t.status IN ('queued', 'running')
             ) OR EXISTS (
                SELECT 1 FROM notification_mailbox n
                JOIN delegated_tasks t ON t.task_id = n.source_id
                WHERE n.thread_id = ?1 AND n.source_kind = 'delegated_task'
                  AND n.status IN ('pending', 'claimed')
                  AND t.notification_disposed_at IS NULL
                  AND t.wake_policy IN ('on_complete', 'settled_only')
                  AND t.work_state IN ('result_available', 'failed')
                  AND EXISTS (
                    SELECT 1 FROM effect_outbox e
                    WHERE e.lane = 'notification' AND e.thread_id = ?1
                      AND e.effect_type = 'deliverDelegatedResult'
                      AND json_extract(e.payload_json, '$.taskId') = t.task_id
                      AND (e.status = 'running' OR (e.status = 'pending' AND n.status = 'pending'))
                  )
             )",
            [parent_thread_id.as_str()],
            |row| row.get(0),
        )
        .context("failed to check delegated goal wake")
    }

    pub fn list_delegated_tasks(
        conn: &Connection,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<DelegatedTaskRecord>> {
        let mut stmt = conn.prepare(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at
             FROM delegated_tasks WHERE parent_thread_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([parent_thread_id.as_str()], map_delegated_task_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_delegated_task(
        conn: &Connection,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        conn.query_row(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at
             FROM delegated_tasks WHERE task_id = ?1",
            [task_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task")
    }

    pub fn find_delegated_task_by_child_thread(
        conn: &Connection,
        child_thread_id: &ThreadId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        conn.query_row(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at
             FROM delegated_tasks WHERE child_thread_id = ?1 ORDER BY created_at DESC LIMIT 1",
            [child_thread_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task by child thread")
    }

    pub fn find_delegated_task_by_client_request(
        conn: &Connection,
        parent_run_id: &RunId,
        client_request_id: &str,
    ) -> Result<Option<DelegatedTaskRecord>> {
        conn.query_row(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at
             FROM delegated_tasks WHERE parent_run_id = ?1 AND client_request_id = ?2",
            params![parent_run_id.as_str(), client_request_id],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task by client_request_id")
    }

    pub fn upsert_delegated_task(
        tx: &Transaction<'_>,
        task: &DelegatedTaskRecord,
    ) -> Result<()> {
        let model_json = serde_json::to_string(&task.model_selection)?;
        let runtime_mode = enum_to_str(&task.runtime_mode)?;
        let interaction_mode = enum_to_str(&task.interaction_mode)?;
        let work_state = enum_to_str(&task.work_state)?;
        let status = enum_to_str(&task.status)?;
        let wake_policy = enum_to_str(&task.wake_policy)?;

        tx.execute(
            "INSERT INTO delegated_tasks (
                task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                title, role, model_selection_json, runtime_mode, interaction_mode,
                work_state, status, summary, has_pending_question, has_pending_approval,
                client_request_id, wake_policy, observed_by_parent_run_id,
                created_at, updated_at, completed_at, notification_disposed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
             ON CONFLICT(task_id) DO UPDATE SET
                child_run_id = excluded.child_run_id,
                work_state = excluded.work_state,
                status = excluded.status,
                summary = excluded.summary,
                has_pending_question = excluded.has_pending_question,
                has_pending_approval = excluded.has_pending_approval,
                wake_policy = excluded.wake_policy,
                observed_by_parent_run_id = excluded.observed_by_parent_run_id,
                notification_disposed_at = excluded.notification_disposed_at,
                updated_at = excluded.updated_at,
                completed_at = excluded.completed_at",
            params![
                task.task_id.as_str(),
                task.parent_thread_id.as_str(),
                task.parent_run_id.as_str(),
                task.child_thread_id.as_str(),
                task.child_run_id.as_ref().map(RunId::as_str),
                task.title,
                task.role,
                model_json,
                runtime_mode,
                interaction_mode,
                work_state,
                status,
                task.summary,
                i64::from(task.has_pending_question),
                i64::from(task.has_pending_approval),
                task.client_request_id,
                wake_policy,
                task.observed_by_parent_run_id.as_ref().map(RunId::as_str),
                task.created_at.as_str(),
                task.updated_at.as_str(),
                task.completed_at.as_ref().map(IsoDateTime::as_str),
                task.notification_disposed_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        Ok(())
    }

    pub fn insert_notification_mailbox(
        tx: &Transaction<'_>,
        entry: &NotificationMailboxEntry,
    ) -> Result<()> {
        tx.execute(
            "INSERT INTO notification_mailbox (id, thread_id, source_kind, source_id, payload_json, status, created_at, delivered_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                entry.id,
                entry.thread_id.as_str(),
                entry.source_kind,
                entry.source_id,
                entry.payload_json,
                entry.status,
                entry.created_at.as_str(),
                entry.delivered_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        Ok(())
    }

    pub fn list_pending_notifications(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<NotificationMailboxEntry>> {
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, source_kind, source_id, payload_json, status, created_at, delivered_at
             FROM notification_mailbox WHERE thread_id = ?1 AND status = 'pending'
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_notification_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn claim_notification_for_source(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
        source_kind: &str,
        source_id: &str,
    ) -> Result<Option<NotificationMailboxEntry>> {
        let entry = tx
            .query_row(
                "SELECT id, thread_id, source_kind, source_id, payload_json, status, created_at, delivered_at
                 FROM notification_mailbox
                 WHERE thread_id = ?1 AND source_kind = ?2 AND source_id = ?3 AND status = 'pending'
                 ORDER BY created_at ASC LIMIT 1",
                params![thread_id.as_str(), source_kind, source_id],
                map_notification_row,
            )
            .optional()?;
        if let Some(ref e) = entry {
            tx.execute(
                "UPDATE notification_mailbox SET status = 'claimed' WHERE id = ?1",
                [e.id.as_str()],
            )?;
        }
        Ok(entry)
    }

    pub fn mark_notification_delivered(
        tx: &Transaction<'_>,
        id: &str,
        delivered_at: &IsoDateTime,
    ) -> Result<()> {
        tx.execute(
            "UPDATE notification_mailbox SET status = 'delivered', delivered_at = ?1 WHERE id = ?2",
            params![delivered_at.as_str(), id],
        )?;
        Ok(())
    }

    pub fn dismiss_notifications_for_source(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
        source_kind: &str,
        source_id: &str,
    ) -> Result<usize> {
        let count = tx.execute(
            "UPDATE notification_mailbox
             SET status = 'dismissed'
             WHERE thread_id = ?1 AND source_kind = ?2 AND source_id = ?3 AND status IN ('pending', 'claimed')",
            params![thread_id.as_str(), source_kind, source_id],
        )?;
        Ok(count)
    }

    pub fn upsert_provider_session(
        tx: &Transaction<'_>,
        session: &ProviderSessionRecord,
    ) -> Result<()> {
        let driver = enum_to_str(&session.driver)?;
        let runtime_mode = enum_to_str(&session.runtime_mode)?;
        let interaction_mode = enum_to_str(&session.interaction_mode)?;
        let model_selection_json = session
            .model_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        tx.execute(
            "INSERT INTO provider_sessions (
                session_id, thread_id, provider_instance_id, driver, native_thread_id,
                status, runtime_mode, interaction_mode, model_selection_json, cwd,
                created_at, updated_at, closed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(session_id) DO UPDATE SET
                native_thread_id = excluded.native_thread_id,
                status = excluded.status,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                model_selection_json = COALESCE(excluded.model_selection_json, provider_sessions.model_selection_json),
                cwd = COALESCE(excluded.cwd, provider_sessions.cwd),
                updated_at = excluded.updated_at,
                closed_at = excluded.closed_at",
            params![
                session.session_id.as_str(),
                session.thread_id.as_str(),
                session.provider_instance_id.as_str(),
                driver,
                session.native_thread_id,
                session.status,
                runtime_mode,
                interaction_mode,
                model_selection_json,
                session.cwd,
                session.created_at.as_str(),
                session.updated_at.as_str(),
                session.closed_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        Ok(())
    }

    pub fn update_provider_session_model(
        tx: &Transaction<'_>,
        session_id: &SessionId,
        model_selection: &ModelSelection,
    ) -> Result<()> {
        let model_selection_json = serde_json::to_string(model_selection)?;
        tx.execute(
            "UPDATE provider_sessions
             SET model_selection_json = ?2, updated_at = ?3
             WHERE session_id = ?1",
            params![
                session_id.as_str(),
                model_selection_json,
                IsoDateTime::now().as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn get_active_provider_session(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<ProviderSessionRecord>> {
        conn.query_row(
            "SELECT session_id, thread_id, provider_instance_id, driver, native_thread_id,
                    status, runtime_mode, interaction_mode, model_selection_json, cwd,
                    created_at, updated_at, closed_at
             FROM provider_sessions
             WHERE thread_id = ?1 AND status IN ('starting', 'ready', 'running', 'waiting')
             ORDER BY updated_at DESC LIMIT 1",
            [thread_id.as_str()],
            map_provider_session_row,
        )
        .optional()
        .context("failed to query active provider session")
    }

    pub fn get_latest_provider_session(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<ProviderSessionRecord>> {
        conn.query_row(
            "SELECT session_id, thread_id, provider_instance_id, driver, native_thread_id,
                    status, runtime_mode, interaction_mode, model_selection_json, cwd,
                    created_at, updated_at, closed_at
             FROM provider_sessions
             WHERE thread_id = ?1
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [thread_id.as_str()],
            map_provider_session_row,
        )
        .optional()
        .context("failed to query latest provider session")
    }

    pub fn get_command_receipt(
        conn: &Connection,
        command_id: &CommandId,
    ) -> Result<Option<CommandReceipt>> {
        conn.query_row(
            "SELECT command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error
             FROM command_receipts WHERE command_id = ?1",
            [command_id.as_str()],
            map_command_receipt_row,
        )
        .optional()
        .context("failed to query command receipt")
    }

    pub fn insert_command_receipt(tx: &Transaction<'_>, receipt: &CommandReceipt) -> Result<()> {
        let aggregate_kind = enum_to_str(&receipt.aggregate_kind)?;
        let status = enum_to_str(&receipt.status)?;
        tx.execute(
            "INSERT INTO command_receipts (
                command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                receipt.command_id.as_str(),
                aggregate_kind,
                receipt.aggregate_id,
                receipt.command_type,
                receipt.accepted_at.as_str(),
                receipt.result_sequence as i64,
                status,
                receipt.error,
            ],
        )?;
        Ok(())
    }

    pub fn append_event(
        tx: &Transaction<'_>,
        event_id: &str,
        aggregate_kind: AggregateKind,
        stream_id: &str,
        event: &OrchestrationEvent,
        command_id: Option<&CommandId>,
        occurred_at: &IsoDateTime,
    ) -> Result<StoredEvent> {
        let stream_version = Self::next_stream_version(tx, aggregate_kind, stream_id)?;
        let kind_str = enum_to_str(&aggregate_kind)?;
        let event_type = orchestration_event_type(event);
        let payload_json = serde_json::to_string(event)?;

        tx.execute(
            "INSERT INTO events (event_id, aggregate_kind, stream_id, stream_version, event_type, command_id, payload_json, occurred_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                event_id,
                kind_str,
                stream_id,
                stream_version as i64,
                event_type,
                command_id.map(CommandId::as_str),
                payload_json,
                occurred_at.as_str(),
            ],
        )?;
        let seq = tx.last_insert_rowid() as u64;
        Ok(StoredEvent {
            seq,
            event_id: event_id.to_owned(),
            aggregate_kind,
            stream_id: stream_id.to_owned(),
            stream_version,
            event: event.clone(),
            command_id: command_id.cloned(),
            occurred_at: occurred_at.clone(),
        })
    }

    pub fn apply_event(tx: &Transaction<'_>, event: &OrchestrationEvent) -> Result<()> {
        match event {
            OrchestrationEvent::ProjectUpserted { project } => Self::upsert_project(tx, project),
            OrchestrationEvent::ProjectDeleted { project_id } => {
                Self::delete_project(tx, project_id)
            }
            OrchestrationEvent::ThreadCreated { thread }
            | OrchestrationEvent::ThreadUpdated { thread } => Self::upsert_thread(tx, thread),
            OrchestrationEvent::ThreadDeleted { thread_id } => Self::delete_thread(tx, thread_id),
            OrchestrationEvent::RunUpdated { run } => Self::upsert_run(tx, run),
            OrchestrationEvent::TurnItemUpserted { item } => Self::upsert_turn_item(tx, item),
            OrchestrationEvent::RuntimeRequestUpdated { request } => {
                Self::upsert_runtime_request(tx, request)
            }
            OrchestrationEvent::DelegatedTaskUpdated { task } => {
                Self::upsert_delegated_task(tx, task)
            }
        }
    }

    pub fn read_replay_stats(
        conn: &Connection,
        after_seq: u64,
        through_seq: u64,
        thread_id: Option<&ThreadId>,
        shell_only: bool,
    ) -> Result<(u64, u64)> {
        if through_seq <= after_seq {
            return Ok((0, 0));
        }
        let (count, raw_bytes): (i64, i64) = if let Some(tid) = thread_id {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM events
                 WHERE aggregate_kind = 'thread' AND stream_id = ?1
                   AND sequence > ?2 AND sequence <= ?3",
                params![tid.as_str(), after_seq as i64, through_seq as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
        } else if shell_only {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM events
                 WHERE sequence > ?1 AND sequence <= ?2
                   AND event_type IN ('projectUpserted', 'projectDeleted', 'threadCreated', 'threadUpdated', 'threadDeleted')",
                params![after_seq as i64, through_seq as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
        } else {
            conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM events
                 WHERE sequence > ?1 AND sequence <= ?2",
                params![after_seq as i64, through_seq as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
        };
        Ok((count.max(0) as u64, raw_bytes.max(0) as u64))
    }

    pub fn read_shell_events_range(
        conn: &Connection,
        after_seq: u64,
        through_seq: u64,
    ) -> Result<Vec<StoredEvent>> {
        if through_seq <= after_seq {
            return Ok(Vec::new());
        }
        let mut stmt = conn.prepare(
            "SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, payload_json, command_id, occurred_at
             FROM events
             WHERE sequence > ?1 AND sequence <= ?2
               AND event_type IN ('projectUpserted', 'projectDeleted', 'threadCreated', 'threadUpdated', 'threadDeleted')
             ORDER BY sequence ASC",
        )?;
        let rows = stmt.query_map(
            params![after_seq as i64, through_seq as i64],
            map_stored_event_row,
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn read_events_range(
        conn: &Connection,
        after_seq: u64,
        through_seq: u64,
        thread_id: Option<&ThreadId>,
    ) -> Result<Vec<StoredEvent>> {
        let mut out = Vec::new();
        if let Some(tid) = thread_id {
            let mut stmt = conn.prepare(
                "SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, payload_json, command_id, occurred_at
                 FROM events
                 WHERE aggregate_kind = 'thread' AND stream_id = ?1 AND sequence > ?2 AND sequence <= ?3
                 ORDER BY sequence ASC",
            )?;
            let rows = stmt.query_map(
                params![tid.as_str(), after_seq as i64, through_seq as i64],
                map_stored_event_row,
            )?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, payload_json, command_id, occurred_at
                 FROM events
                 WHERE sequence > ?1 AND sequence <= ?2
                 ORDER BY sequence ASC",
            )?;
            let rows = stmt.query_map(
                params![after_seq as i64, through_seq as i64],
                map_stored_event_row,
            )?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn enqueue_outbox_effect(
        tx: &Transaction<'_>,
        effect_id: &str,
        command_id: &CommandId,
        thread_id: &ThreadId,
        effect: &OutboxEffect,
        now: &IsoDateTime,
    ) -> Result<()> {
        let lane = enum_to_str(&effect.lane())?;
        let effect_type = outbox_effect_type(effect);
        let payload_json = serde_json::to_string(effect)?;
        tx.execute(
            "INSERT INTO effect_outbox (
                effect_id, command_id, thread_id, lane, effect_type, payload_json,
                status, attempt_count, available_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', 0, ?7, ?7, ?7)",
            params![
                effect_id,
                command_id.as_str(),
                thread_id.as_str(),
                lane,
                effect_type,
                payload_json,
                now.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn claim_next_outbox_effect(
        tx: &Transaction<'_>,
        lane: EffectLane,
        worker_id: &str,
        busy_threads: &[ThreadId],
        now: &IsoDateTime,
    ) -> Result<Option<StoredOutboxEffect>> {
        let lane_str = enum_to_str(&lane)?;
        let mut stmt = tx.prepare(
            "SELECT effect_id, command_id, thread_id, lane, payload_json, status,
                    attempt_count, available_at, lease_owner, lease_expires_at,
                    created_at, updated_at, completed_at, last_error
             FROM effect_outbox
             WHERE lane = ?1 AND status = 'pending' AND available_at <= ?2
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![lane_str, now.as_str()], map_outbox_row)?;
        let mut chosen = None;
        for row in rows {
            let eff = row?;
            if !busy_threads.iter().any(|t| t == &eff.thread_id) {
                chosen = Some(eff);
                break;
            }
        }
        drop(stmt);

        let Some(mut eff) = chosen else {
            return Ok(None);
        };
        let next_attempt = eff.attempt_count + 1;
        tx.execute(
            "UPDATE effect_outbox
             SET status = 'running', attempt_count = ?1, lease_owner = ?2, updated_at = ?3
             WHERE effect_id = ?4 AND status = 'pending'",
            params![
                next_attempt as i64,
                worker_id,
                now.as_str(),
                eff.effect_id,
            ],
        )?;
        eff.status = "running".to_owned();
        eff.attempt_count = next_attempt;
        eff.lease_owner = Some(worker_id.to_owned());
        eff.updated_at = now.clone();
        Ok(Some(eff))
    }

    pub fn settle_outbox_effect(
        tx: &Transaction<'_>,
        effect_id: &str,
        succeeded: bool,
        error: Option<&str>,
        now: &IsoDateTime,
    ) -> Result<()> {
        let status = if succeeded { "succeeded" } else { "failed" };
        tx.execute(
            "UPDATE effect_outbox
             SET status = ?1, completed_at = ?2, updated_at = ?2, last_error = ?3
             WHERE effect_id = ?4",
            params![status, now.as_str(), error, effect_id],
        )?;
        Ok(())
    }

    pub fn latest_assistant_text_for_run(
        conn: &Connection,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<Option<String>> {
        let mut stmt = conn.prepare(
            "SELECT payload_json FROM turn_items
             WHERE thread_id = ?1 AND run_id = ?2 AND item_type = 'assistant_message'
             ORDER BY ordinal DESC LIMIT 1",
        )?;
        let raw: Option<String> = stmt
            .query_row(params![thread_id.as_str(), run_id.as_str()], |row| {
                row.get(0)
            })
            .optional()?;
        match raw {
            Some(json) => {
                let item: TurnItem = serde_json::from_str(&json)?;
                match item {
                    TurnItem::AssistantMessage { text, .. } => Ok(Some(text)),
                    _ => Ok(None),
                }
            }
            None => Ok(None),
        }
    }
}

pub fn enum_to_str<T: Serialize>(value: &T) -> Result<String> {
    match serde_json::to_value(value)? {
        serde_json::Value::String(s) => Ok(s),
        other => anyhow::bail!("expected enum to serialize as string, got {other}"),
    }
}

pub fn enum_from_str<T: DeserializeOwned>(raw: &str) -> Result<T> {
    Ok(serde_json::from_value(serde_json::Value::String(
        raw.to_owned(),
    ))?)
}

fn from_sql_err(err: anyhow::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, err.into())
}

fn map_project_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectShell> {
    let model_json: Option<String> = row.get(3)?;
    let default_model_selection: Option<ModelSelection> = model_json
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let archived_at: Option<String> = row.get(6)?;
    Ok(ProjectShell {
        id: ProjectId::new(row.get::<_, String>(0)?),
        title: row.get(1)?,
        workspace_root: row.get(2)?,
        default_model_selection,
        created_at: IsoDateTime::new(row.get::<_, String>(4)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(5)?),
        archived_at: archived_at.map(IsoDateTime::new),
    })
}

fn map_thread_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadShell> {
    let created_by: Actor =
        enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let creation_source: CreationSource =
        enum_from_str(&row.get::<_, String>(4)?).map_err(from_sql_err)?;
    let model_selection: ModelSelection =
        serde_json::from_str(&row.get::<_, String>(6)?).map_err(|e| from_sql_err(e.into()))?;
    let runtime_mode: RuntimeMode =
        enum_from_str(&row.get::<_, String>(7)?).map_err(from_sql_err)?;
    let interaction_mode: InteractionMode =
        enum_from_str(&row.get::<_, String>(8)?).map_err(from_sql_err)?;
    let parent_thread_id: Option<String> = row.get(9)?;
    let rel_raw: Option<String> = row.get(10)?;
    let relationship_to_parent: Option<ThreadRelationship> = rel_raw
        .as_deref()
        .map(enum_from_str)
        .transpose()
        .map_err(from_sql_err)?;
    let root_thread_id: String = row.get(11)?;
    let status: ThreadStatus =
        enum_from_str(&row.get::<_, String>(12)?).map_err(from_sql_err)?;
    let active_run_id: Option<String> = row.get(13)?;
    let latest_run_id: Option<String> = row.get(14)?;
    let archived_at: Option<String> = row.get(22)?;
    let workspace_json: Option<String> = row.get(23)?;
    let link_origin_json: Option<String> = row.get(24)?;
    let handoff_json: Option<String> = row.get(25)?;
    let pinned_at: Option<String> = row.get(26)?;
    let goal_json: Option<String> = row.get(27)?;
    let queue_held = row.get::<_, i64>(28)? != 0;
    let goal = goal_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let workspace: Option<WorkspaceBinding> = workspace_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let link_origin: Option<LinkOrigin> = link_origin_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let handoff: Option<ThreadHandoffRecord> = handoff_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;

    Ok(ThreadShell {
        id: ThreadId::new(row.get::<_, String>(0)?),
        project_id: ProjectId::new(row.get::<_, String>(1)?),
        title: row.get(2)?,
        created_by,
        creation_source,
        provider_instance_id: ProviderInstanceId::new(row.get::<_, String>(5)?),
        model_selection,
        runtime_mode,
        interaction_mode,
        lineage: ThreadLineage {
            parent_thread_id: parent_thread_id.map(ThreadId::new),
            relationship_to_parent,
            root_thread_id: ThreadId::new(root_thread_id),
        },
        status,
        active_run_id: active_run_id.map(RunId::new),
        latest_run_id: latest_run_id.map(RunId::new),
        active_provider_thread_id: row.get(15)?,
        pending_request_count: row.get::<_, i64>(16)?.max(0) as u32,
        item_count: row.get::<_, i64>(17)?.max(0) as u32,
        last_error: row.get(18)?,
        latest_message_preview: row.get(19)?,
        created_at: IsoDateTime::new(row.get::<_, String>(20)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(21)?),
        archived_at: archived_at.map(IsoDateTime::new),
        pinned_at: pinned_at.map(IsoDateTime::new),
        workspace,
        link_origin,
        handoff,
        goal,
        queue_held,
    })
}

fn map_checkpoint_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CheckpointRecord> {
    let status: CheckpointStatus =
        enum_from_str(&row.get::<_, String>(5)?).map_err(from_sql_err)?;
    Ok(CheckpointRecord {
        id: row.get(0)?,
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        run_id: RunId::new(row.get::<_, String>(2)?),
        git_ref: row.get(3)?,
        tree_sha: row.get(4)?,
        status,
        error: row.get(6)?,
        created_at: IsoDateTime::new(row.get::<_, String>(7)?),
    })
}

fn map_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunRecord> {
    let status: RunStatus =
        enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let model_selection: ModelSelection =
        serde_json::from_str(&row.get::<_, String>(5)?).map_err(|e| from_sql_err(e.into()))?;
    let runtime_mode: RuntimeMode =
        enum_from_str(&row.get::<_, String>(6)?).map_err(from_sql_err)?;
    let interaction_mode: InteractionMode =
        enum_from_str(&row.get::<_, String>(7)?).map_err(from_sql_err)?;
    let created_by: Actor =
        enum_from_str(&row.get::<_, String>(8)?).map_err(from_sql_err)?;
    let creation_source: CreationSource =
        enum_from_str(&row.get::<_, String>(9)?).map_err(from_sql_err)?;
    let parent_run_id: Option<String> = row.get(10)?;
    let delegated_task_id: Option<String> = row.get(11)?;
    let started_at: Option<String> = row.get(13)?;
    let completed_at: Option<String> = row.get(14)?;
    let attachments_json: Option<String> = row.get(16)?;
    let attachments: Vec<ChatAttachment> = attachments_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| from_sql_err(error.into()))?
        .unwrap_or_default();
    let usage_json: Option<String> = row.get(17)?;
    let usage = usage_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| from_sql_err(error.into()))?;
    let queue_order: Option<i64> = row.get(18)?;

    Ok(RunRecord {
        id: RunId::new(row.get::<_, String>(0)?),
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        ordinal: row.get::<_, i64>(2)?.max(0) as u64,
        status,
        provider_instance_id: ProviderInstanceId::new(row.get::<_, String>(4)?),
        model_selection,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        parent_run_id: parent_run_id.map(RunId::new),
        delegated_task_id: delegated_task_id.map(DelegatedTaskId::new),
        requested_at: IsoDateTime::new(row.get::<_, String>(12)?),
        started_at: started_at.map(IsoDateTime::new),
        completed_at: completed_at.map(IsoDateTime::new),
        error: row.get(15)?,
        attachments,
        usage,
        queue_order,
    })
}

fn map_delegated_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DelegatedTaskRecord> {
    let child_run_id: Option<String> = row.get(4)?;
    let model_selection: ModelSelection =
        serde_json::from_str(&row.get::<_, String>(7)?).map_err(|e| from_sql_err(e.into()))?;
    let runtime_mode: RuntimeMode =
        enum_from_str(&row.get::<_, String>(8)?).map_err(from_sql_err)?;
    let interaction_mode: InteractionMode =
        enum_from_str(&row.get::<_, String>(9)?).map_err(from_sql_err)?;
    let work_state: DelegatedTaskWorkState =
        enum_from_str(&row.get::<_, String>(10)?).map_err(from_sql_err)?;
    let status: RunStatus =
        enum_from_str(&row.get::<_, String>(11)?).map_err(from_sql_err)?;
    let wake_policy_raw: Option<String> = row.get(16)?;
    let wake_policy: DelegatedWakePolicy = match wake_policy_raw.as_deref() {
        Some(raw) => enum_from_str(raw).map_err(from_sql_err)?,
        None => DelegatedWakePolicy::OnComplete,
    };
    let observed_by_parent_run_id: Option<String> = row.get(17)?;
    let completed_at: Option<String> = row.get(20)?;
    let notification_disposed_at: Option<String> = row.get(21)?;

    Ok(DelegatedTaskRecord {
        task_id: DelegatedTaskId::new(row.get::<_, String>(0)?),
        parent_thread_id: ThreadId::new(row.get::<_, String>(1)?),
        parent_run_id: RunId::new(row.get::<_, String>(2)?),
        child_thread_id: ThreadId::new(row.get::<_, String>(3)?),
        child_run_id: child_run_id.map(RunId::new),
        title: row.get(5)?,
        role: row.get(6)?,
        model_selection,
        runtime_mode,
        interaction_mode,
        work_state,
        status,
        summary: row.get(12)?,
        has_pending_question: row.get::<_, i64>(13)? != 0,
        has_pending_approval: row.get::<_, i64>(14)? != 0,
        client_request_id: row.get(15)?,
        wake_policy,
        observed_by_parent_run_id: observed_by_parent_run_id.map(RunId::new),
        notification_disposed_at: notification_disposed_at.map(IsoDateTime::new),
        created_at: IsoDateTime::new(row.get::<_, String>(18)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(19)?),
        completed_at: completed_at.map(IsoDateTime::new),
    })
}

fn map_notification_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<NotificationMailboxEntry> {
    let delivered_at: Option<String> = row.get(7)?;
    Ok(NotificationMailboxEntry {
        id: row.get(0)?,
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        source_kind: row.get(2)?,
        source_id: row.get(3)?,
        payload_json: row.get(4)?,
        status: row.get(5)?,
        created_at: IsoDateTime::new(row.get::<_, String>(6)?),
        delivered_at: delivered_at.map(IsoDateTime::new),
    })
}

fn map_restart_recovery_state_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<RestartRecoveryState> {
    let interrupted_run_id: Option<String> = row.get(1)?;
    let last_continuation_run_id: Option<String> = row.get(4)?;
    Ok(RestartRecoveryState {
        thread_id: ThreadId::new(row.get::<_, String>(0)?),
        interrupted_run_id: interrupted_run_id.map(RunId::new),
        interrupted_at: IsoDateTime::new(row.get::<_, String>(2)?),
        continuation_count: row.get::<_, i64>(3)?.max(0) as u32,
        last_continuation_run_id: last_continuation_run_id.map(RunId::new),
        updated_at: IsoDateTime::new(row.get::<_, String>(5)?),
    })
}

fn map_provider_session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProviderSessionRecord> {
    let driver: ProviderDriverKind =
        enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let runtime_mode: RuntimeMode =
        enum_from_str(&row.get::<_, String>(6)?).map_err(from_sql_err)?;
    let interaction_mode: InteractionMode =
        enum_from_str(&row.get::<_, String>(7)?).map_err(from_sql_err)?;
    let model_selection_json: Option<String> = row.get(8)?;
    let model_selection: Option<ModelSelection> = model_selection_json
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|err| from_sql_err(err.into()))?;
    let cwd: Option<String> = row.get(9)?;
    let closed_at: Option<String> = row.get(12)?;
    Ok(ProviderSessionRecord {
        session_id: SessionId::new(row.get::<_, String>(0)?),
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        provider_instance_id: ProviderInstanceId::new(row.get::<_, String>(2)?),
        driver,
        native_thread_id: row.get(4)?,
        status: row.get(5)?,
        runtime_mode,
        interaction_mode,
        model_selection,
        cwd,
        created_at: IsoDateTime::new(row.get::<_, String>(10)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(11)?),
        closed_at: closed_at.map(IsoDateTime::new),
    })
}

fn map_command_receipt_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CommandReceipt> {
    let aggregate_kind: AggregateKind =
        enum_from_str(&row.get::<_, String>(1)?).map_err(from_sql_err)?;
    let status: CommandReceiptStatus =
        enum_from_str(&row.get::<_, String>(6)?).map_err(from_sql_err)?;
    Ok(CommandReceipt {
        command_id: CommandId::new(row.get::<_, String>(0)?),
        aggregate_kind,
        aggregate_id: row.get(2)?,
        command_type: row.get(3)?,
        accepted_at: IsoDateTime::new(row.get::<_, String>(4)?),
        result_sequence: row.get::<_, i64>(5)?.max(0) as u64,
        status,
        error: row.get(7)?,
    })
}

fn map_stored_event_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredEvent> {
    let aggregate_kind: AggregateKind =
        enum_from_str(&row.get::<_, String>(2)?).map_err(from_sql_err)?;
    let event: OrchestrationEvent =
        serde_json::from_str(&row.get::<_, String>(5)?).map_err(|e| from_sql_err(e.into()))?;
    let command_id: Option<String> = row.get(6)?;
    Ok(StoredEvent {
        seq: row.get::<_, i64>(0)?.max(0) as u64,
        event_id: row.get(1)?,
        aggregate_kind,
        stream_id: row.get(3)?,
        stream_version: row.get::<_, i64>(4)?.max(0) as u64,
        event,
        command_id: command_id.map(CommandId::new),
        occurred_at: IsoDateTime::new(row.get::<_, String>(7)?),
    })
}

fn map_outbox_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredOutboxEffect> {
    let lane: EffectLane = enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let effect: OutboxEffect =
        serde_json::from_str(&row.get::<_, String>(4)?).map_err(|e| from_sql_err(e.into()))?;
    let lease_expires_at: Option<String> = row.get(9)?;
    let completed_at: Option<String> = row.get(12)?;
    Ok(StoredOutboxEffect {
        effect_id: row.get(0)?,
        command_id: CommandId::new(row.get::<_, String>(1)?),
        thread_id: ThreadId::new(row.get::<_, String>(2)?),
        lane,
        effect,
        status: row.get(5)?,
        attempt_count: row.get::<_, i64>(6)?.max(0) as u32,
        available_at: IsoDateTime::new(row.get::<_, String>(7)?),
        lease_owner: row.get(8)?,
        lease_expires_at: lease_expires_at.map(IsoDateTime::new),
        created_at: IsoDateTime::new(row.get::<_, String>(10)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(11)?),
        completed_at: completed_at.map(IsoDateTime::new),
        last_error: row.get(13)?,
    })
}

fn empty_turn_items_page(total_item_count: usize, has_earlier_items: bool) -> ThreadItemsPage {
    ThreadItemsPage {
        items: Vec::new(),
        has_earlier_items,
        total_item_count,
        earliest_loaded_item_id: None,
        encoded_bytes: 0,
        user_turn_count: 0,
    }
}

struct RawTurnItemRow {
    id: String,
    run_id: Option<String>,
    ordinal: i64,
    payload_json: String,
}

fn find_turn_item_ordinal(
    conn: &Connection,
    thread_id: &ThreadId,
    item_id: &str,
) -> Result<Option<i64>> {
    conn.query_row(
        "SELECT ordinal FROM turn_items WHERE thread_id = ?1 AND id = ?2",
        params![thread_id.as_str(), item_id],
        |row| row.get(0),
    )
    .optional()
    .context("failed to query turn item ordinal")
}

fn fetch_turn_item_rows_desc(
    conn: &Connection,
    thread_id: &ThreadId,
    upper_ordinal: Option<i64>,
    limit: usize,
) -> Result<Vec<RawTurnItemRow>> {
    let fetch_limit = limit as i64;
    let map_row = |row: &rusqlite::Row<'_>| {
        Ok(RawTurnItemRow {
            id: row.get(0)?,
            run_id: row.get(1)?,
            ordinal: row.get(2)?,
            payload_json: row.get(3)?,
        })
    };
    let mut out = Vec::new();
    if let Some(ord) = upper_ordinal {
        let mut stmt = conn.prepare(
            "SELECT id, run_id, ordinal, payload_json FROM turn_items
             WHERE thread_id = ?1 AND ordinal < ?2
             ORDER BY ordinal DESC LIMIT ?3",
        )?;
        for row in stmt.query_map(params![thread_id.as_str(), ord, fetch_limit], map_row)? {
            out.push(row?);
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, run_id, ordinal, payload_json FROM turn_items
             WHERE thread_id = ?1
             ORDER BY ordinal DESC LIMIT ?2",
        )?;
        for row in stmt.query_map(params![thread_id.as_str(), fetch_limit], map_row)? {
            out.push(row?);
        }
    }
    Ok(out)
}

fn load_first_input_ordinals(
    conn: &Connection,
    thread_id: &ThreadId,
    rows: &[RawTurnItemRow],
) -> Result<std::collections::HashMap<String, i64>> {
    let mut unique_run_ids: Vec<&str> = rows
        .iter()
        .filter_map(|row| row.run_id.as_deref())
        .collect();
    unique_run_ids.sort_unstable();
    unique_run_ids.dedup();

    let mut out = std::collections::HashMap::with_capacity(unique_run_ids.len());
    for chunk in unique_run_ids.chunks(RUN_ID_QUERY_CHUNK_SIZE) {
        let placeholders = (0..chunk.len())
            .map(|idx| format!("?{}", idx + 2))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT run_id, MIN(ordinal)
             FROM turn_items
             WHERE thread_id = ?1
               AND item_type IN ('user_message', 'system_note')
               AND run_id IN ({placeholders})
             GROUP BY run_id"
        );
        let mut param_values: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
        let tid = thread_id.as_str();
        param_values.push(&tid);
        for rid in chunk {
            param_values.push(rid);
        }
        let mut stmt = conn.prepare(&sql)?;
        let iter = stmt.query_map(rusqlite::params_from_iter(param_values), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for entry in iter {
            let (rid, ord) = entry?;
            out.insert(rid, ord);
        }
    }
    Ok(out)
}

fn has_earlier_user_turn(
    conn: &Connection,
    thread_id: &ThreadId,
    upper_ordinal: Option<i64>,
) -> Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM turn_items ti
             WHERE ti.thread_id = ?1
               AND (?2 IS NULL OR ti.ordinal < ?2)
               AND ti.item_type = 'user_message'
               AND json_extract(ti.payload_json, '$.createdBy') = 'user'
               AND (
                 ti.run_id IS NULL
                 OR ti.ordinal = (
                   SELECT MIN(prev.ordinal)
                   FROM turn_items prev
                   WHERE prev.thread_id = ti.thread_id
                     AND prev.run_id = ti.run_id
                     AND prev.item_type IN ('user_message', 'system_note')
                 )
               )
             LIMIT 1",
            params![thread_id.as_str(), upper_ordinal],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn is_ordinal_human_user_message(
    conn: &Connection,
    thread_id: &ThreadId,
    ordinal: i64,
) -> Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM turn_items
             WHERE thread_id = ?1
               AND ordinal = ?2
               AND item_type = 'user_message'
               AND json_extract(payload_json, '$.createdBy') = 'user'
             LIMIT 1",
            params![thread_id.as_str(), ordinal],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Classifies a turn item as `(is_user_turn, is_raw_turn)`, mirroring T3 Code's
/// `isThreadHistoryUserTurn` and `threadHistoryTurnStarts` using C-Gear's persisted
/// `(run_id, ordinal, created_by)` model:
/// - Human `UserMessage` at the start of a run (or standalone with `run_id: None`) starts both
///   a user turn and a raw turn.
/// - Later `UserMessage` rows sharing an already-started `run_id` are steers (neither).
/// - Agent/System `UserMessage` at the start of a run starts a raw turn only (not a user turn).
/// - `SystemNote` starts a raw turn only when it is the earliest input of a run; standalone
///   or mid-run notes start neither.
fn classify_history_turn_item(
    item: &TurnItem,
    ordinal: i64,
    first_input_ord: &std::collections::HashMap<String, i64>,
) -> (bool, bool) {
    match item {
        TurnItem::UserMessage {
            run_id, created_by, ..
        } => {
            let is_turn_start = match run_id {
                Some(rid) => first_input_ord.get(rid.as_str()) == Some(&ordinal),
                None => true,
            };
            if !is_turn_start {
                return (false, false);
            }
            (*created_by == Actor::User, true)
        }
        TurnItem::SystemNote { run_id, .. } => {
            let is_wake_start = run_id
                .as_ref()
                .is_some_and(|rid| first_input_ord.get(rid.as_str()) == Some(&ordinal));
            (false, is_wake_start)
        }
        _ => (false, false),
    }
}

fn turn_item_meta(
    item: &TurnItem,
) -> (
    &TurnItemId,
    &ThreadId,
    &Option<RunId>,
    &'static str,
    &IsoDateTime,
    &IsoDateTime,
) {
    match item {
        TurnItem::UserMessage {
            id,
            thread_id,
            run_id,
            created_at,
            ..
        } => (id, thread_id, run_id, "user_message", created_at, created_at),
        TurnItem::AssistantMessage {
            id,
            thread_id,
            run_id,
            created_at,
            updated_at,
            ..
        } => (
            id,
            thread_id,
            run_id,
            "assistant_message",
            created_at,
            updated_at,
        ),
        TurnItem::Reasoning {
            id,
            thread_id,
            run_id,
            created_at,
            updated_at,
            ..
        } => (id, thread_id, run_id, "reasoning", created_at, updated_at),
        TurnItem::ToolCall {
            id,
            thread_id,
            run_id,
            started_at,
            updated_at,
            ..
        } => (
            id,
            thread_id,
            run_id,
            "tool_call",
            started_at.as_ref().unwrap_or(updated_at),
            updated_at,
        ),
        TurnItem::RuntimeRequest {
            id,
            thread_id,
            run_id,
            created_at,
            resolved_at,
            ..
        } => (
            id,
            thread_id,
            run_id,
            "runtime_request",
            created_at,
            resolved_at.as_ref().unwrap_or(created_at),
        ),
        TurnItem::Error {
            id,
            thread_id,
            run_id,
            created_at,
            ..
        } => (id, thread_id, run_id, "error", created_at, created_at),
        TurnItem::SystemNote {
            id,
            thread_id,
            run_id,
            created_at,
            ..
        } => (id, thread_id, run_id, "system_note", created_at, created_at),
    }
}

pub fn orchestration_event_type(event: &OrchestrationEvent) -> &'static str {
    match event {
        OrchestrationEvent::ProjectUpserted { .. } => "projectUpserted",
        OrchestrationEvent::ProjectDeleted { .. } => "projectDeleted",
        OrchestrationEvent::ThreadCreated { .. } => "threadCreated",
        OrchestrationEvent::ThreadUpdated { .. } => "threadUpdated",
        OrchestrationEvent::ThreadDeleted { .. } => "threadDeleted",
        OrchestrationEvent::RunUpdated { .. } => "runUpdated",
        OrchestrationEvent::TurnItemUpserted { .. } => "turnItemUpserted",
        OrchestrationEvent::RuntimeRequestUpdated { .. } => "runtimeRequestUpdated",
        OrchestrationEvent::DelegatedTaskUpdated { .. } => "delegatedTaskUpdated",
    }
}

pub fn outbox_effect_type(effect: &OutboxEffect) -> &'static str {
    match effect {
        OutboxEffect::StartTurn { .. } => "startTurn",
        OutboxEffect::SteerTurn { .. } => "steerTurn",
        OutboxEffect::InterruptTurn { .. } => "interruptTurn",
        OutboxEffect::RespondRuntimeRequest { .. } => "respondRuntimeRequest",
        OutboxEffect::CloseSession { .. } => "closeSession",
        OutboxEffect::DeliverDelegatedResult { .. } => "deliverDelegatedResult",
        OutboxEffect::NotifyDelegatedQuestion { .. } => "notifyDelegatedQuestion",
        OutboxEffect::CaptureCheckpoint { .. } => "captureCheckpoint",
    }
}

pub fn shell_message_from_event(stored: &StoredEvent) -> Option<cgear_contracts::ShellStreamMessage> {
    let seq = stored.seq;
    match &stored.event {
        OrchestrationEvent::ProjectUpserted { project } => {
            Some(cgear_contracts::ShellStreamMessage::ProjectUpserted {
                seq,
                project: project.clone(),
            })
        }
        OrchestrationEvent::ProjectDeleted { project_id } => {
            Some(cgear_contracts::ShellStreamMessage::ProjectRemoved {
                seq,
                project_id: project_id.clone(),
            })
        }
        OrchestrationEvent::ThreadCreated { thread }
        | OrchestrationEvent::ThreadUpdated { thread } => {
            Some(cgear_contracts::ShellStreamMessage::ThreadUpserted {
                seq,
                thread: thread.clone(),
            })
        }
        OrchestrationEvent::ThreadDeleted { thread_id } => {
            Some(cgear_contracts::ShellStreamMessage::ThreadRemoved {
                seq,
                thread_id: thread_id.clone(),
            })
        }
        _ => None,
    }
}

pub fn thread_message_from_event(
    stored: &StoredEvent,
) -> Option<(ThreadId, cgear_contracts::ThreadStreamMessage)> {
    let seq = stored.seq;
    match &stored.event {
        OrchestrationEvent::ThreadCreated { thread }
        | OrchestrationEvent::ThreadUpdated { thread } => Some((
            thread.id.clone(),
            cgear_contracts::ThreadStreamMessage::ThreadUpdated {
                seq,
                thread: thread.clone(),
            },
        )),
        OrchestrationEvent::RunUpdated { run } => Some((
            run.thread_id.clone(),
            cgear_contracts::ThreadStreamMessage::RunUpdated {
                seq,
                run: run.clone(),
            },
        )),
        OrchestrationEvent::TurnItemUpserted { item } => {
            let (_, thread_id, _, _, _, _) = turn_item_meta(item);
            Some((
                thread_id.clone(),
                cgear_contracts::ThreadStreamMessage::ItemUpserted {
                    seq,
                    item: item.clone(),
                },
            ))
        }
        OrchestrationEvent::RuntimeRequestUpdated { request } => Some((
            request.thread_id.clone(),
            cgear_contracts::ThreadStreamMessage::RequestUpdated {
                seq,
                request: request.clone(),
            },
        )),
        OrchestrationEvent::DelegatedTaskUpdated { task } => Some((
            task.parent_thread_id.clone(),
            cgear_contracts::ThreadStreamMessage::DelegatedTaskUpdated {
                seq,
                task: task.clone(),
            },
        )),
        OrchestrationEvent::ProjectUpserted { .. }
        | OrchestrationEvent::ProjectDeleted { .. }
        | OrchestrationEvent::ThreadDeleted { .. } => None,
    }
}

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = true;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn extract_match_snippet(text: &str, needle_lower: &str, max_chars: usize) -> Option<String> {
    if needle_lower.is_empty() {
        return None;
    }
    let normalized = collapse_whitespace(text);
    if normalized.is_empty() {
        return None;
    }
    let needle_chars: Vec<char> = needle_lower.chars().collect();
    let mut orig_chars: Vec<char> = Vec::new();
    let mut folded_chars: Vec<char> = Vec::new();
    let mut folded_to_orig: Vec<usize> = Vec::new();

    for ch in normalized.chars() {
        let orig_idx = orig_chars.len();
        orig_chars.push(ch);
        for lower_ch in ch.to_lowercase() {
            folded_chars.push(lower_ch);
            folded_to_orig.push(orig_idx);
        }
    }

    if needle_chars.len() > folded_chars.len() {
        return None;
    }
    let match_pos = (0..=(folded_chars.len() - needle_chars.len()))
        .find(|&start| folded_chars[start..start + needle_chars.len()] == needle_chars[..])?;

    let orig_start = folded_to_orig[match_pos];
    let orig_end = folded_to_orig[match_pos + needle_chars.len() - 1] + 1;
    let total = orig_chars.len();
    if total <= max_chars {
        return Some(normalized);
    }

    let match_len = orig_end.saturating_sub(orig_start);
    let budget = max_chars.saturating_sub(match_len);
    let left_pad = budget / 2;
    let mut win_start = orig_start.saturating_sub(left_pad);
    let win_end = (win_start + max_chars).min(total);
    if win_end - win_start < max_chars && win_start > 0 {
        win_start = win_end.saturating_sub(max_chars);
    }

    let mut snippet = String::new();
    if win_start > 0 {
        snippet.push('…');
    }
    for &ch in &orig_chars[win_start..win_end] {
        snippet.push(ch);
    }
    if win_end < total {
        snippet.push('…');
    }
    Some(snippet)
}
