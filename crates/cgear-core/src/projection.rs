use anyhow::{Context, Result};
use cgear_contracts::{
    Actor, AggregateKind, ChatAttachment, CheckpointRecord, CheckpointStatus, CommandId,
    CommandReceipt, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedTaskRecord,
    DelegatedTaskWorkState, DelegatedWakePolicy, DelegationContextRecord, DelegationGrant,
    EffectLane, EnvironmentId,
    ForgeKind, InboxLinkedThread, InteractionMode, IsoDateTime, IssueLinkSource, IssueState,
    LimitRecoveryState, LinkOrigin, ModelSelection, OrchestrationEvent, OutboxEffect, ProjectId,
    ProjectShell, ProviderDriverKind, ProviderInstanceId, PullRequestInfo,
    PullRequestLinkSource, PullRequestState, RequestId, RunId, RunRecord, RunStatus, RuntimeMode,
    RuntimeRequest, SessionId, ThreadContextPolicy, ThreadGroup, ThreadHandoffRecord, ThreadId,
    ThreadIssueLink, ThreadItemsPage, ThreadLineage, ThreadPullRequestLink, ThreadPullRequestWatch,
    ThreadRelationship, ThreadSearchResult, ThreadShell, ThreadStatus, TokenUsage, TopicDetail,
    TopicId, TopicMemoryAuthor, TopicMemoryCandidate, TopicMemoryCandidateId,
    TopicMemoryCandidateStatus, TopicMemoryEntry, TopicMemoryEntryId, TopicMemoryHistoryAction,
    TopicMemoryHistoryId, TopicMemoryHistoryRecord, TopicMemoryKind, TopicMemorySourceAnchor,
    TopicMemoryStatus, TopicProjectBinding, TopicShell, TopicStatus, TopicUnknownUsageCounts,
    TopicUsageSummaryResponse, TurnItem, TurnItemId, UsageDailyBucket, UsageModelBucket,
    UsageProjectBucket, UsageSummaryResponse, UsageTotals, WorkspaceBinding,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::thread_search;

pub mod topic_recall;

fn query_row_cached<T, P, F>(
    conn: &Connection,
    sql: &str,
    params: P,
    f: F,
) -> rusqlite::Result<T>
where
    P: rusqlite::Params,
    F: FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
{
    let mut stmt = conn.prepare_cached(sql)?;
    stmt.query_row(params, f)
}

fn execute_cached<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> rusqlite::Result<usize> {
    let mut stmt = conn.prepare_cached(sql)?;
    stmt.execute(params)
}

pub const DEFAULT_EVENT_RETENTION: i64 = 2_000;
pub const INITIAL_THREAD_RUN_LIMIT: usize = 200;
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
    max_user_turns: 4,
    max_raw_turns: THREAD_HISTORY_MAX_RAW_TURNS,
    max_items: 40,
    max_turn_items: 120,
    max_encoded_bytes: 262_144,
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

/// Normalizes a raw hostname string into a server display name, stripping
/// surrounding whitespace, trailing dots, and an optional `.local` mDNS suffix.
/// Falls back to `"c-gear"` if the sanitized value is empty.
pub fn sanitize_server_display_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('.');
    let without_local = trimmed
        .len()
        .checked_sub(".local".len())
        .filter(|&i| trimmed.is_char_boundary(i) && trimmed[i..].eq_ignore_ascii_case(".local"))
        .map(|i| trimmed[..i].trim_end_matches('.'))
        .unwrap_or(trimmed);
    let cleaned = without_local.trim();
    if cleaned.is_empty() {
        "c-gear".to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// Derives the default server display name from the machine's OS hostname
/// (with `.local` stripped), falling back to `"c-gear"` when unavailable or empty.
pub fn default_server_display_name() -> String {
    if let Ok(contents) = std::fs::read_to_string("/etc/hostname") {
        let name = sanitize_server_display_name(&contents);
        if name != "c-gear" {
            return name;
        }
    }
    if let Ok(output) = std::process::Command::new("hostname").output()
        && output.status.success()
        && let Ok(text) = String::from_utf8(output.stdout)
    {
        let name = sanitize_server_display_name(&text);
        if name != "c-gear" {
            return name;
        }
    }
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(var) {
            let name = sanitize_server_display_name(&value);
            if name != "c-gear" {
                return name;
            }
        }
    }
    "c-gear".to_owned()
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
    pub session_epoch: u64,
    pub provider_instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub native_thread_id: Option<String>,
    pub status: String,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub model_selection: Option<ModelSelection>,
    pub cwd: Option<String>,
    pub lead_gating: Option<cgear_contracts::LeadGatingPolicy>,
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
    pub topics: Vec<TopicShell>,
    pub pending_attention: Vec<cgear_contracts::PendingAttentionItem>,
}

/// Settlement restores the checkout only for the lifetime of the script.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LayerfsRemount {
    Rework,
    Settlement,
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

    pub fn set_environment_display_name(
        conn: &Connection,
        display_name: &str,
    ) -> Result<EnvironmentMeta> {
        let trimmed = display_name.trim();
        if trimmed.is_empty() {
            anyhow::bail!("Environment display name must not be empty.");
        }
        let current = Self::get_or_init_environment_meta(conn, trimmed)?;
        let now = IsoDateTime::now();
        conn.execute(
            "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![META_ENVIRONMENT_NAME, trimmed, now.as_str()],
        )?;
        Ok(EnvironmentMeta {
            environment_id: current.environment_id,
            display_name: trimmed.to_owned(),
            updated_at: now,
        })
    }

    pub fn latest_seq(conn: &Connection) -> Result<u64> {
        let seq: i64 = query_row_cached(
            conn,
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
        let raw: Option<String> = query_row_cached(
            conn,
            "SELECT value FROM environment_meta WHERE key = ?1",
            [META_PRUNED_THROUGH_SEQ],
            |row| row.get(0),
        )
        .optional()?;
        Ok(raw.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0))
    }

    pub fn set_pruned_through_seq(tx: &Transaction<'_>, seq: u64, now: &IsoDateTime) -> Result<()> {
        let current: u64 = query_row_cached(
            tx,
            "SELECT value FROM environment_meta WHERE key = ?1",
            [META_PRUNED_THROUGH_SEQ],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
        if seq > current {
            execute_cached(
                tx,
                "INSERT INTO environment_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![META_PRUNED_THROUGH_SEQ, seq.to_string(), now.as_str()],
            )?;
        }
        Ok(())
    }

    pub fn prune_old_events(
        tx: &Transaction<'_>,
        head_seq: u64,
        retention: i64,
        now: &IsoDateTime,
    ) -> Result<Option<u64>> {
        let head = head_seq as i64;
        let cutoff = head.saturating_sub(retention).min(head);
        if cutoff <= 0 {
            return Ok(None);
        }
        let deleted = execute_cached(
            tx,
            "DELETE FROM events WHERE sequence <= ?1",
            params![cutoff],
        )?;
        if deleted > 0 {
            Self::set_pruned_through_seq(tx, cutoff as u64, now)?;
            return Ok(Some(cutoff as u64));
        }
        Ok(None)
    }

    pub fn next_stream_version(
        tx: &Transaction<'_>,
        aggregate_kind: AggregateKind,
        stream_id: &str,
    ) -> Result<u64> {
        let kind_str = enum_to_str(&aggregate_kind)?;
        let current: i64 = query_row_cached(
            tx,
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
        let threads = Self::list_threads(conn, true)?;
        let topics = Self::list_topics(conn, true)?;
        let pending_attention =
            Self::list_pending_attention_with_preloaded(conn, Some(&topics), Some(&threads))?;
        Ok(ShellSnapshotData {
            seq,
            projects,
            threads,
            topics,
            pending_attention,
        })
    }

    /// Aggregates all actionable human-attention items across the environment:
    /// pending runtime requests, pending secret requests (metadata only, zero secret values),
    /// paused active Topics, and interrupted Lead summaries.
    pub fn list_pending_attention(
        conn: &Connection,
    ) -> Result<Vec<cgear_contracts::PendingAttentionItem>> {
        Self::list_pending_attention_with_preloaded(conn, None, None)
    }

    fn list_pending_attention_with_preloaded(
        conn: &Connection,
        preloaded_topics: Option<&[TopicShell]>,
        preloaded_threads: Option<&[ThreadShell]>,
    ) -> Result<Vec<cgear_contracts::PendingAttentionItem>> {
        use cgear_contracts::{AttentionRequestKind, PendingAttentionItem};

        // Build fast lookup maps for topic ownership and thread titles.
        let mut topic_by_lead: std::collections::HashMap<String, TopicId> =
            std::collections::HashMap::new();
        let mut archived_topic_ids: std::collections::HashSet<TopicId> =
            std::collections::HashSet::new();
        let mut paused_topics: Vec<(
            TopicId,
            ThreadId,
            String,
            String,
            Option<cgear_contracts::AutomationPauseReason>,
        )> = Vec::new();
        if let Some(topics) = preloaded_topics {
            topic_by_lead.reserve(topics.len());
            for topic in topics {
                topic_by_lead.insert(topic.lead_thread_id.as_str().to_owned(), topic.id.clone());
                if topic.status == TopicStatus::Archived {
                    archived_topic_ids.insert(topic.id.clone());
                } else if topic.status == TopicStatus::Active && topic.automation_paused {
                    paused_topics.push((
                        topic.id.clone(),
                        topic.lead_thread_id.clone(),
                        topic.title.clone(),
                        topic.updated_at.as_str().to_owned(),
                        topic.automation_pause_reason,
                    ));
                }
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT id, lead_thread_id, title, status, automation_paused, updated_at,
                        automation_pause_reason
                 FROM topics",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)? != 0,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            })?;
            for row in rows {
                let (tid_str, lead_str, title, status, paused, updated_at, reason) = row?;
                let reason = reason.map(|raw| enum_from_str(&raw)).transpose()?;
                let tid = TopicId::new(tid_str);
                topic_by_lead.insert(lead_str.clone(), tid.clone());
                if status == "archived" {
                    archived_topic_ids.insert(tid);
                } else if status == "active" && paused {
                    paused_topics.push((tid, ThreadId::new(lead_str), title, updated_at, reason));
                }
            }
        }

        let mut thread_meta: std::collections::HashMap<
            String,
            (String, Option<String>, Option<String>, Option<TopicId>),
        > = std::collections::HashMap::new();
        if let Some(threads) = preloaded_threads {
            thread_meta.reserve(threads.len());
            for thread in threads {
                if thread.archived_at.is_some() {
                    continue;
                }
                thread_meta.insert(
                    thread.id.as_str().to_owned(),
                    (
                        thread.title.clone(),
                        thread
                            .lineage
                            .parent_thread_id
                            .as_ref()
                            .map(|id| id.as_str().to_owned()),
                        thread
                            .attached_topic_id
                            .as_ref()
                            .map(|id| id.as_str().to_owned()),
                        thread
                            .link_origin
                            .as_ref()
                            .and_then(|o| o.source_topic_id.clone()),
                    ),
                );
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, parent_thread_id, attached_topic_id, link_origin_json
                 FROM threads
                 WHERE archived_at IS NULL",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })?;
            for row in rows {
                let (id, title, parent, attached_topic_id, link_origin_json) = row?;
                let source_topic_id = link_origin_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<cgear_contracts::LinkOrigin>(raw).ok())
                    .and_then(|origin| origin.source_topic_id);
                thread_meta.insert(id, (title, parent, attached_topic_id, source_topic_id));
            }
        }

        let resolve_topic_id = |thread_id: &str| -> Option<TopicId> {
            if let Some(tid) = topic_by_lead.get(thread_id) {
                return Some(tid.clone());
            }
            if let Some((_, parent, attached, source_topic_id)) = thread_meta.get(thread_id) {
                if let Some(tid) = attached {
                    return Some(TopicId::new(tid.clone()));
                }
                if let Some(parent) = parent
                    && let Some(tid) = topic_by_lead.get(parent)
                {
                    return Some(tid.clone());
                }
                if let Some(source_tid) = source_topic_id {
                    return Some(source_tid.clone());
                }
            }
            None
        };

        let mut items: Vec<PendingAttentionItem> = Vec::new();

        // 1. Pending runtime requests.
        {
            let mut stmt = conn.prepare_cached(
                "SELECT r.id,
                        r.thread_id,
                        r.kind,
                        json_extract(r.payload_json, '$.prompt'),
                        json_extract(r.payload_json, '$.reason'),
                        json_extract(r.payload_json, '$.toolName'),
                        r.created_at
                 FROM runtime_requests r
                 JOIN threads t ON t.id = r.thread_id
                 WHERE r.status = 'pending' AND t.archived_at IS NULL
                 ORDER BY r.created_at ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            })?;
            for row in rows {
                let (req_id, thread_id, kind_raw, prompt, reason, tool_name, created_at) = row?;
                let request_kind = match kind_raw.as_str() {
                    "command" => AttentionRequestKind::Command,
                    "file-change" | "file_change" => AttentionRequestKind::FileChange,
                    "file-read" | "file_read" => AttentionRequestKind::FileRead,
                    "permission" => AttentionRequestKind::Permission,
                    "mcp-elicitation" | "mcp_elicitation" => AttentionRequestKind::McpElicitation,
                    _ => AttentionRequestKind::UserInput,
                };
                let title = tool_name
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| thread_meta.get(&thread_id).map(|(t, _, _, _)| t.clone()))
                    .unwrap_or_else(|| "Pending approval".to_owned());
                let summary = prompt
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| reason.filter(|s| !s.trim().is_empty()));
                let topic_id = resolve_topic_id(&thread_id);
                // Keep active (non-archived) Worker runtime requests visible in Needs You even
                // if the owning Topic was archived (archive cascade intentionally skips active Workers).
                items.push(PendingAttentionItem {
                    topic_id,
                    target_environment_id: None,
                    thread_id: ThreadId::new(thread_id),
                    request_kind,
                    request_id: req_id,
                    title,
                    summary,
                    created_at: IsoDateTime::new(created_at),
                    interrupted_summary: None,
                    pause_reason: None,
                    topic_ask: None,
                    topic_handoff: None,
                    acceptance_decision: None,
                });
            }
        }

        // 2. Pending secret requests (metadata only — never contains plaintext secret values).
        {
            let mut stmt = conn.prepare_cached(
                "SELECT i.thread_id,
                        json_extract(i.payload_json, '$.requestId'),
                        json_extract(i.payload_json, '$.label'),
                        json_extract(i.payload_json, '$.reason'),
                        i.created_at
                 FROM turn_items i INDEXED BY idx_turn_items_pending_secret
                 JOIN threads t ON t.id = i.thread_id
                 WHERE i.item_type = 'secret_request'
                   AND json_extract(i.payload_json, '$.status') = 'pending'
                   AND t.archived_at IS NULL
                 ORDER BY i.created_at ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?;
            for row in rows {
                let (thread_id, req_id, label, reason, created_at) = row?;
                let Some(request_id) = req_id.filter(|s| !s.trim().is_empty()) else {
                    continue;
                };
                let topic_id = resolve_topic_id(&thread_id);
                // Keep active (non-archived) Worker secret requests visible in Needs You even
                // if the owning Topic was archived.
                items.push(PendingAttentionItem {
                    topic_id,
                    target_environment_id: None,
                    thread_id: ThreadId::new(thread_id),
                    request_kind: AttentionRequestKind::SecretRequest,
                    request_id,
                    title: label
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "Secret requested".to_owned()),
                    summary: reason.filter(|s| !s.trim().is_empty()),
                    created_at: IsoDateTime::new(created_at),
                    interrupted_summary: None,
                    pause_reason: None,
                    topic_ask: None,
                    topic_handoff: None,
                    acceptance_decision: None,
                });
            }
        }

        // 3. Paused active Topics.
        for (topic_id, lead_thread_id, title, updated_at, reason) in paused_topics {
            let summary = match reason {
                Some(cgear_contracts::AutomationPauseReason::AutoTurnBudget) => {
                    "The Lead used its auto-turn budget; resume automation to continue."
                }
                _ => "Automatic wakeups are paused; resume automation when ready.",
            };
            items.push(PendingAttentionItem {
                thread_id: lead_thread_id,
                topic_id: Some(topic_id.clone()),
                target_environment_id: None,
                request_kind: AttentionRequestKind::AutomationPaused,
                request_id: format!("topic-paused:{topic_id}"),
                title: format!("Topic paused: {title}"),
                summary: Some(summary.to_owned()),
                created_at: IsoDateTime::new(updated_at),
                interrupted_summary: None,
                pause_reason: reason,
                topic_ask: None,
                topic_handoff: None,
                acceptance_decision: None,
            });
        }

        // 4. Finished results no successful Lead run has reported.
        for result in crate::result_reports::list_unreported(conn)? {
            let topic_id = resolve_topic_id(result.parent_thread_id.as_str());
            if topic_id
                .as_ref()
                .is_some_and(|tid| archived_topic_ids.contains(tid))
            {
                continue;
            }
            let summary = if result.recovery_run_id.is_some() {
                "A re-summarize turn for this result is queued or running."
            } else {
                "Worker finished, but the Lead summary run ended abnormally."
            };
            items.push(PendingAttentionItem {
                topic_id,
                target_environment_id: None,
                thread_id: result.parent_thread_id,
                request_kind: AttentionRequestKind::SummaryInterrupted,
                request_id: result.task_id.to_string(),
                title: format!("Summary interrupted: {}", result.title),
                summary: Some(summary.to_owned()),
                created_at: result.updated_at,
                interrupted_summary: Some(cgear_contracts::InterruptedSummary {
                    child_run_id: result.child_run_id,
                    recovery_run_id: result.recovery_run_id,
                }),
                pause_reason: None,
                topic_ask: None,
                topic_handoff: None,
                acceptance_decision: None,
            });
        }

        // 4b. Pending cross-Topic ask approval requests.
        items.extend(crate::topic_asks::list_pending_approval_attention(conn)?);
        // 4b-2. Pending cross-Topic task handoff approval requests.
        items.extend(crate::topic_handoffs::list_pending_approval_attention(conn)?);

        // 4c. Delegated tasks awaiting a user acceptance decision, plus halted rework chains
        // escalated for a single human decision per logical task. Group ALL acceptance-bearing
        // tasks by logical chain and keep only the latest attempt before deciding whether to
        // emit attention so superseded or cleared earlier attempts never stay actionable.
        {
            let mut stmt = conn.prepare_cached(
                "SELECT dt.task_id, dt.parent_thread_id, dt.child_thread_id, dt.child_run_id,
                        dt.title, dt.status, dt.summary, dt.updated_at,
                        COALESCE(a.logical_task_id, json_extract(a.acceptance_json, '$.rework.logicalTaskId'), dt.task_id),
                        a.acceptance_json,
                        COALESCE(json_extract(a.acceptance_json, '$.rework.attempt'), 1)
                 FROM delegated_tasks dt
                 JOIN delegated_task_acceptance a ON a.task_id = dt.task_id
                 WHERE a.acceptance_json IS NOT NULL
                 ORDER BY dt.created_at ASC, dt.rowid ASC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, i64>(10)?,
                ))
            })?;
            let mut latest_by_chain = std::collections::BTreeMap::new();
            for row in rows {
                let row = row?;
                let chain_key = row.8.clone();
                let attempt = row.10;
                if latest_by_chain
                    .get(&chain_key)
                    .is_some_and(|(existing_attempt, _): &(i64, _)| *existing_attempt > attempt)
                {
                    continue;
                }
                latest_by_chain.insert(chain_key, (attempt, row));
            }
            for (_, row) in latest_by_chain.into_values() {
                let (
                    task_id,
                    parent_thread_id,
                    child_thread_id,
                    child_run_id,
                    title,
                    status,
                    task_summary,
                    updated_at,
                    _chain_key,
                    raw_json,
                    _attempt,
                ) = row;
                if !thread_meta.contains_key(&child_thread_id) {
                    continue;
                }
                let topic_id = resolve_topic_id(&parent_thread_id);
                if topic_id
                    .as_ref()
                    .is_some_and(|tid| archived_topic_ids.contains(tid))
                {
                    continue;
                }
                let Some(current_run_id) = child_run_id.as_deref() else {
                    continue;
                };
                let Ok(acceptance) =
                    serde_json::from_str::<cgear_contracts::DelegatedAcceptance>(&raw_json)
                else {
                    continue;
                };
                let evidence = acceptance
                    .evidence
                    .as_ref()
                    .filter(|e| e.child_run_id.as_str() == current_run_id);
                let rework = acceptance.rework.as_ref();
                let stop_reason = rework.and_then(|r| r.stop_reason);
                let is_escalated = crate::acceptance::is_escalated_to_user(&acceptance);
                if !is_escalated {
                    if status != "completed"
                        || acceptance.state != cgear_contracts::DelegatedAcceptanceState::Pending
                        || acceptance.policy.acceptor != cgear_contracts::DelegatedAcceptor::User
                        || evidence.is_none()
                    {
                        continue;
                    }
                }
                let missing_count = evidence.map_or(0, |e| e.missing.len());
                let unverified_count = evidence.map_or(0, |e| e.unverified.len());
                let can_accept = status == "completed" && evidence.is_some() && missing_count == 0;
                let mut prior_revisions: Vec<String> = Vec::new();
                if let Some(r) = rework {
                    for entry in &r.history {
                        if let Some(rev) = entry.revision.as_deref().filter(|s| !s.is_empty())
                            && !prior_revisions.iter().any(|existing| existing == rev)
                        {
                            prior_revisions.push(rev.to_owned());
                        }
                    }
                }
                let acceptance_decision = cgear_contracts::AcceptanceDecisionAttention {
                    task_id: DelegatedTaskId::new(task_id.clone()),
                    child_run_id: evidence
                        .map(|e| e.child_run_id.clone())
                        .unwrap_or_else(|| RunId::new(current_run_id.to_owned())),
                    revision: evidence.and_then(|e| e.revision.clone()),
                    can_accept,
                    missing_count: missing_count as u32,
                    attempt: rework.map(|r| r.attempt),
                    rework_attempts_used: rework.map(|r| r.rework_attempts_used),
                    max_rework_attempts: rework.map(|r| r.max_rework_attempts),
                    no_progress_streak: rework.map(|r| r.no_progress_streak),
                    stop_reason,
                    prior_revisions: prior_revisions.clone(),
                };
                let request_id = acceptance_decision.request_id();
                let trimmed_title = title.trim();
                let display_title = match (stop_reason, trimmed_title.is_empty()) {
                    (Some(cgear_contracts::DelegatedReworkStopReason::BudgetExhausted), true) => {
                        "Rework limit reached".to_owned()
                    }
                    (Some(cgear_contracts::DelegatedReworkStopReason::BudgetExhausted), false) => {
                        format!("Rework limit reached: {trimmed_title}")
                    }
                    (Some(cgear_contracts::DelegatedReworkStopReason::NoProgress), true) => {
                        "No progress detected".to_owned()
                    }
                    (Some(cgear_contracts::DelegatedReworkStopReason::NoProgress), false) => {
                        format!("No progress detected: {trimmed_title}")
                    }
                    (None, true) => "Review delegated result".to_owned(),
                    (None, false) => format!("Review result: {trimmed_title}"),
                };
                let summary = if let (Some(reason), Some(r)) = (stop_reason, rework) {
                    let mut parts = Vec::new();
                    match reason {
                        cgear_contracts::DelegatedReworkStopReason::BudgetExhausted => {
                            parts.push(format!(
                                "Rework budget exhausted ({}/{} reworks used, {} attempts)",
                                r.rework_attempts_used, r.max_rework_attempts, r.attempt
                            ));
                        }
                        cgear_contracts::DelegatedReworkStopReason::NoProgress => {
                            parts.push(format!(
                                "No progress across {} consecutive attempts ({}/{} reworks used)",
                                r.no_progress_streak + 1,
                                r.rework_attempts_used,
                                r.max_rework_attempts
                            ));
                        }
                    }
                    if missing_count > 0 {
                        parts.push(format!(
                            "{missing_count} missing {}",
                            if missing_count == 1 { "requirement" } else { "requirements" }
                        ));
                    } else if status != "completed" {
                        let detail = task_summary
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&status);
                        parts.push(format!("worker {detail}"));
                    }
                    if unverified_count > 0 {
                        parts.push(format!("{unverified_count} unverified"));
                    }
                    if !prior_revisions.is_empty() {
                        let short_revs: Vec<String> = prior_revisions
                            .iter()
                            .map(|rev| rev.chars().take(8).collect())
                            .collect();
                        parts.push(format!("revs: {}", short_revs.join(", ")));
                    }
                    format!("{}.", parts.join(" — "))
                } else {
                    match missing_count {
                        0 => "Evidence checked — ready for your decision.".to_owned(),
                        1 => "1 missing requirement — review before deciding.".to_owned(),
                        n => format!("{n} missing requirements — review before deciding."),
                    }
                };
                let created_at = evidence
                    .map(|e| e.recorded_at.clone())
                    .unwrap_or_else(|| IsoDateTime::new(updated_at));
                let item = PendingAttentionItem {
                    topic_id,
                    target_environment_id: None,
                    thread_id: ThreadId::new(child_thread_id),
                    request_kind: AttentionRequestKind::AcceptanceDecision,
                    request_id,
                    title: display_title,
                    summary: Some(summary),
                    created_at,
                    interrupted_summary: None,
                    pause_reason: None,
                    topic_ask: None,
                    topic_handoff: None,
                    acceptance_decision: Some(acceptance_decision),
                };
                items.push(item);
            }
        }

        // 5. Synced pending attention items from active cross-machine Peer remote delegations.
        // Do NOT filter by local Lead archived_at so active remote Workers keep their pending
        // approvals visible even if the owning Topic was archived.
        {
            let mut stmt = conn.prepare_cached(
                "SELECT rd.parent_thread_id, rd.pending_attention_json
                 FROM remote_delegations rd
                 WHERE rd.pending_attention_json IS NOT NULL",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (parent_thread_id, raw_json) = row?;
                let topic_id = resolve_topic_id(&parent_thread_id);
                if let Ok(remote_items) = serde_json::from_str::<Vec<PendingAttentionItem>>(&raw_json) {
                    for mut item in remote_items {
                        if item.topic_id.is_none() {
                            item.topic_id = topic_id.clone();
                        }
                        items.push(item);
                    }
                }
            }
        }

        items.sort_by(|a, b| {
            a.created_at
                .as_str()
                .cmp(b.created_at.as_str())
                .then_with(|| a.thread_id.as_str().cmp(b.thread_id.as_str()))
                .then_with(|| a.request_id.cmp(&b.request_id))
        });
        Ok(items)
    }

    pub fn list_projects(conn: &Connection, include_archived: bool) -> Result<Vec<ProjectShell>> {
        let sql = if include_archived {
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects ORDER BY updated_at DESC"
        } else {
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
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
        query_row_cached(
            conn,
            "SELECT id, title, workspace_root, default_model_selection_json, created_at, updated_at, archived_at
             FROM projects WHERE id = ?1",
            [project_id.as_str()],
            map_project_row,
        )
        .optional()
        .context("failed to query project shell")
    }

    pub fn has_user_project_overlapping_path(
        conn: &Connection,
        workspace_root: &str,
    ) -> Result<bool> {
        let canonical_candidate = normalize_path_for_overlap(workspace_root);
        let mut stmt = conn.prepare_cached("SELECT workspace_root FROM projects")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let root = row?;
            let canonical_existing = normalize_path_for_overlap(&root);
            if canonical_candidate == canonical_existing
                || canonical_candidate.starts_with(&canonical_existing)
                || canonical_existing.starts_with(&canonical_candidate)
            {
                return Ok(true);
            }
        }
        Ok(false)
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
            "DELETE FROM server_settings WHERE key = ?1",
            [crate::SettingsStore::project_scripts_key(project_id)],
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
                    queue_held, limit_recovery_json, settled_override, settled_at, unsettled_at,
                    snoozed_until, last_visited_at, unread_override, tags_json, group_json, side_chat,
                    side_chat_context_thread_id, forked_from_thread_id, forked_from_run_id,
                    session_epoch, attached_topic_id, context_policy, last_activity_at
             FROM threads LEFT JOIN thread_settlements ON thread_settlements.thread_id = threads.id ORDER BY updated_at DESC"
        } else {
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held, limit_recovery_json, settled_override, settled_at, unsettled_at,
                    snoozed_until, last_visited_at, unread_override, tags_json, group_json, side_chat,
                    side_chat_context_thread_id, forked_from_thread_id, forked_from_run_id,
                    session_epoch, attached_topic_id, context_policy, last_activity_at
             FROM threads LEFT JOIN thread_settlements ON thread_settlements.thread_id = threads.id WHERE archived_at IS NULL ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([], map_thread_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Self::hydrate_thread_issues(conn, &mut out)?;
        Self::hydrate_thread_pull_requests(conn, &mut out)?;
        Self::hydrate_thread_activities(conn, &mut out)?;
        Ok(out)
    }

    pub fn thread_exists(conn: &Connection, thread_id: &ThreadId) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1 FROM threads WHERE id = ?1 LIMIT 1",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .context("failed to check thread existence")?;
        Ok(found.is_some())
    }

    /// Sets `last_activity_at` on a thread shell about to be persisted. New
    /// items or a busy run settling count as activity stamped at `now`; any
    /// other update (rename, pin, visit, ...) keeps the stored value.
    /// Reports changes affecting attention visibility or a pending request's fallback title.
    pub fn stamp_thread_activity(
        conn: &Connection,
        thread: &mut ThreadShell,
        now: &IsoDateTime,
    ) -> Result<bool> {
        let Some((status, item_count, last_activity_at, attention_changed)) = query_row_cached(
            conn,
            "SELECT status, item_count, last_activity_at,
                    archived_at IS NOT ?2 OR (pending_request_count > 0 AND title != ?3)
             FROM threads WHERE id = ?1",
            params![thread.id.as_str(), thread.archived_at.as_ref().map(IsoDateTime::as_str), thread.title],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?
        else {
            return Ok(false);
        };
        let was_busy = status == "running" || status == "waiting_approval";
        let settled = was_busy
            && matches!(
                thread.status,
                ThreadStatus::Idle | ThreadStatus::Error | ThreadStatus::Interrupted
            );
        let grew = i64::from(thread.item_count) > item_count;
        thread.last_activity_at = if settled || grew {
            Some(now.clone())
        } else {
            last_activity_at.map(IsoDateTime::new)
        };
        Ok(attention_changed)
    }

    pub fn get_thread_shell(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<ThreadShell>> {
        let Some(mut shell) = query_row_cached(
            conn,
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held, limit_recovery_json, settled_override, settled_at, unsettled_at,
                    snoozed_until, last_visited_at, unread_override, tags_json, group_json, side_chat,
                    side_chat_context_thread_id, forked_from_thread_id, forked_from_run_id,
                    session_epoch, attached_topic_id, context_policy, last_activity_at
             FROM threads LEFT JOIN thread_settlements ON thread_settlements.thread_id = threads.id WHERE id = ?1",
                [thread_id.as_str()],
                map_thread_row,
            )
            .optional()
            .context("failed to query thread shell")?
        else {
            return Ok(None);
        };
        shell.issues = Self::list_thread_issues(conn, &shell.id)?;
        shell.pull_requests = Self::list_thread_pull_requests(conn, &shell.id, None)?;
        shell.active_activity = crate::activity::derive_thread_active_activity(
            conn,
            &shell.id,
            shell.status,
            shell.active_run_id.as_ref(),
            None,
        )?;
        Ok(Some(shell))
    }

    pub fn list_threads_with_limit_recovery(conn: &Connection) -> Result<Vec<ThreadShell>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, project_id, title, created_by, creation_source, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    parent_thread_id, relationship_to_parent, root_thread_id,
                    status, active_run_id, latest_run_id, active_provider_thread_id,
                    pending_request_count, item_count, last_error, latest_message_preview,
                    created_at, updated_at, archived_at,
                    workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                    queue_held, limit_recovery_json, settled_override, settled_at, unsettled_at,
                    snoozed_until, last_visited_at, unread_override, tags_json, group_json, side_chat,
                    side_chat_context_thread_id, forked_from_thread_id, forked_from_run_id,
                    session_epoch, attached_topic_id, context_policy, last_activity_at
             FROM threads LEFT JOIN thread_settlements ON thread_settlements.thread_id = threads.id
             WHERE limit_recovery_json IS NOT NULL
             ORDER BY updated_at ASC",
        )?;
        let rows = stmt.query_map([], map_thread_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Self::hydrate_thread_issues(conn, &mut out)?;
        Self::hydrate_thread_pull_requests(conn, &mut out)?;
        Self::hydrate_thread_activities(conn, &mut out)?;
        Ok(out)
    }

    /// Update only `workspace_json` on `threads` without overwriting unrelated columns.
    pub fn update_thread_workspace(
        conn: &Connection,
        thread_id: &ThreadId,
        workspace: &WorkspaceBinding,
    ) -> Result<bool> {
        let workspace_json = serde_json::to_string(workspace)?;
        let changed = execute_cached(
            conn,
            "UPDATE threads SET workspace_json = ?2 WHERE id = ?1",
            params![thread_id.as_str(), workspace_json],
        )?;
        Ok(changed > 0)
    }

    pub fn record_layerfs_unmount(conn: &Connection, handle: &str) -> Result<()> {
        conn.execute(
            "INSERT OR REPLACE INTO layerfs_mount_lifecycle(workspace_handle, remounted_at)
             VALUES (?1, NULL)", [handle],
        )?;
        Ok(())
    }

    /// Remount assigns a new live identity. Refresh every alias of the same mount.
    pub fn record_layerfs_remount(
        tx: &Transaction<'_>,
        old_handle: &str,
        workspace: &WorkspaceBinding,
        purpose: LayerfsRemount,
    ) -> Result<()> {
        let meta = workspace.layerfs.as_ref().context("missing LayerFS metadata")?;
        tx.execute(
            "UPDATE threads SET workspace_json = json_set(workspace_json, '$.layerfs', json(?2))
             WHERE json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?1",
            params![old_handle, serde_json::to_string(meta)?],
        )?;
        tx.execute("DELETE FROM layerfs_mount_lifecycle WHERE workspace_handle = ?1", [old_handle])?;
        if purpose == LayerfsRemount::Rework {
            tx.execute(
                "INSERT OR REPLACE INTO layerfs_mount_lifecycle(workspace_handle, remounted_at)
                 VALUES (?1, ?2)", params![meta.workspace_handle, IsoDateTime::now().as_str()],
            )?;
        }
        Ok(())
    }

    /// Derive deterministic LayerFS `--caller` provenance identity for `thread`.
    /// Provenance is strictly for audit/history, never for authorization.
    pub fn layerfs_caller_for_thread(
        conn: &Connection,
        thread: &ThreadShell,
    ) -> Result<String> {
        let tid = sanitize_layerfs_caller_segment(thread.id.as_str());
        if let Some(topic) = Self::get_topic_by_lead_thread_id(conn, &thread.id)? {
            let topic_id = sanitize_layerfs_caller_segment(topic.id.as_str());
            return Ok(format!("topic:{topic_id}:lead:{tid}"));
        }
        if let Some(ref topic_id) = thread.attached_topic_id {
            let topic_id = sanitize_layerfs_caller_segment(topic_id.as_str());
            return Ok(format!("topic:{topic_id}:worker:{tid}"));
        }
        if let Some(ref parent_id) = thread.lineage.parent_thread_id
            && let Some(topic) = Self::get_topic_by_lead_thread_id(conn, parent_id)?
        {
            let topic_id = sanitize_layerfs_caller_segment(topic.id.as_str());
            return Ok(format!("topic:{topic_id}:worker:{tid}"));
        }
        Ok(format!("thread:{tid}"))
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
        let limit_recovery_json = thread
            .limit_recovery
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let snoozed_until = thread.snoozed_until.as_ref().map(IsoDateTime::as_str);
        let last_visited_at = thread.last_visited_at.as_ref().map(IsoDateTime::as_str);
        let tags_json = serde_json::to_string(&thread.tags)?;
        let group_json = thread
            .group
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        execute_cached(
            tx,
            "INSERT INTO threads (
                id, project_id, title, created_by, creation_source, provider_instance_id,
                model_selection_json, runtime_mode, interaction_mode,
                parent_thread_id, relationship_to_parent, root_thread_id,
                status, active_run_id, latest_run_id, active_provider_thread_id,
                pending_request_count, item_count, last_error, latest_message_preview,
                created_at, updated_at, archived_at,
                workspace_json, link_origin_json, handoff_json, pinned_at, goal_json,
                queue_held, limit_recovery_json,
                snoozed_until, last_visited_at, unread_override, tags_json, group_json, side_chat,
                side_chat_context_thread_id, forked_from_thread_id, forked_from_run_id,
                session_epoch, attached_topic_id, context_policy, last_activity_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43)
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
                queue_held = excluded.queue_held,
                limit_recovery_json = excluded.limit_recovery_json,
                snoozed_until = excluded.snoozed_until,
                last_visited_at = excluded.last_visited_at,
                unread_override = excluded.unread_override,
                tags_json = excluded.tags_json,
                group_json = excluded.group_json,
                side_chat = excluded.side_chat,
                side_chat_context_thread_id = excluded.side_chat_context_thread_id,
                forked_from_thread_id = excluded.forked_from_thread_id,
                forked_from_run_id = excluded.forked_from_run_id,
                session_epoch = excluded.session_epoch,
                attached_topic_id = excluded.attached_topic_id,
                context_policy = excluded.context_policy,
                last_activity_at = excluded.last_activity_at",
            params![
                thread.id.as_str(),
                thread.project_id.as_ref().map(ProjectId::as_str),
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
                limit_recovery_json,
                snoozed_until,
                last_visited_at,
                if thread.unread_override { 1i64 } else { 0i64 },
                tags_json,
                group_json,
                if thread.side_chat { 1i64 } else { 0i64 },
                thread
                    .lineage
                    .side_chat_context_thread_id
                    .as_ref()
                    .map(ThreadId::as_str),
                thread
                    .forked_from_thread_id
                    .as_ref()
                    .map(ThreadId::as_str),
                thread.forked_from_run_id.as_ref().map(RunId::as_str),
                thread.session_epoch.max(1) as i64,
                thread.attached_topic_id.as_ref().map(TopicId::as_str),
                thread.context_policy.as_str(),
                thread.last_activity_at.as_ref().map(IsoDateTime::as_str),
            ],
        )?;
        if thread.settled_at.is_none() || thread.archived_at.is_some() {
            tx.execute("DELETE FROM pending_settle_scripts WHERE thread_id = ?1", [thread.id.as_str()])?;
        }
        if let Some(status) = thread.settled_override {
            tx.execute(
                "INSERT INTO thread_settlements(thread_id, settled_override, settled_at, unsettled_at)
                 VALUES (?1, ?2, ?3, ?4) ON CONFLICT(thread_id) DO UPDATE SET
                    settled_override = excluded.settled_override,
                    settled_at = excluded.settled_at, unsettled_at = excluded.unsettled_at",
                params![
                    thread.id.as_str(),
                    enum_to_str(&status)?,
                    thread.settled_at.as_ref().map(IsoDateTime::as_str),
                    thread.unsettled_at.as_ref().map(IsoDateTime::as_str),
                ],
            )?;
        } else {
            tx.execute("DELETE FROM thread_settlements WHERE thread_id = ?1", [thread.id.as_str()])?;
        }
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
        let mut stmt = conn.prepare_cached(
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
        let runs = Self::list_recent_runs(conn, thread_id, INITIAL_THREAD_RUN_LIMIT)?;
        let page = Self::list_turn_items_with_policy(
            conn,
            thread_id,
            None,
            INITIAL_THREAD_HISTORY_POLICY,
        )?;
        let pending_requests = Self::list_pending_requests(conn, thread_id)?;
        let delegated_tasks =
            Self::list_recent_delegated_tasks(conn, thread_id, INITIAL_THREAD_RUN_LIMIT)?;
        let checkpoints =
            Self::list_recent_checkpoints(conn, thread_id, INITIAL_THREAD_RUN_LIMIT)?;
        let delegation_contexts = Self::list_delegation_contexts_for_child(
            conn,
            thread_id,
            INITIAL_THREAD_RUN_LIMIT,
        )?;
        let seq = Self::latest_seq(conn)?;
        let import_source = query_row_cached(
            conn,
            "SELECT source_environment, source_thread, continuation_run_id
             FROM thread_imports WHERE thread_id=?1",
            [thread_id.as_str()],
            |row| Ok(cgear_contracts::ThreadImportSource {
                environment_id: cgear_contracts::EnvironmentId::new(row.get::<_, String>(0)?),
                thread_id: ThreadId::new(row.get::<_, String>(1)?),
                continuation_run_id: row.get::<_, Option<String>>(2)?.map(RunId::new),
            }),
        ).optional()?;
        Ok(Some(cgear_contracts::ThreadDetail {
            candidate_groups: Self::candidate_groups(conn, thread_id)?,
            thread,
            import_source,
            runs,
            items: page.items,
            pending_requests,
            delegated_tasks,
            delegation_contexts,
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
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread_id, run_id, git_ref, tree_sha, status, error, created_at, layerfs_commit_id
             FROM checkpoints WHERE thread_id = ?1 ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_checkpoint_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn has_any_checkpoint(conn: &Connection, thread_id: &ThreadId) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1 FROM checkpoints WHERE thread_id = ?1 LIMIT 1",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(found.is_some())
    }

    pub fn list_recent_checkpoints(
        conn: &Connection,
        thread_id: &ThreadId,
        limit: usize,
    ) -> Result<Vec<CheckpointRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread_id, run_id, git_ref, tree_sha, status, error, created_at, layerfs_commit_id
             FROM checkpoints WHERE thread_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![thread_id.as_str(), limit as i64], map_checkpoint_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out.reverse();
        Ok(out)
    }

    pub fn get_checkpoint(
        conn: &Connection,
        checkpoint_id: &str,
    ) -> Result<Option<CheckpointRecord>> {
        conn.query_row(
            "SELECT id, thread_id, run_id, git_ref, tree_sha, status, error, created_at, layerfs_commit_id
             FROM checkpoints WHERE id = ?1",
            [checkpoint_id],
            map_checkpoint_row,
        )
        .optional()
        .context("failed to query checkpoint")
    }

    pub fn get_checkpoint_layerfs_commit(
        conn: &Connection,
        checkpoint_id: &str,
    ) -> Result<Option<String>> {
        conn.query_row(
            "SELECT layerfs_commit_id FROM checkpoints WHERE id = ?1",
            [checkpoint_id],
            |row| row.get(0),
        )
        .optional()
        .context("failed to query checkpoint layerfs commit")
        .map(Option::flatten)
    }

    pub fn get_thread_checkpoint_layerfs_commit(
        conn: &Connection,
        checkpoint_id: &str,
        thread_id: &ThreadId,
    ) -> Result<Option<String>> {
        conn.query_row(
            "SELECT layerfs_commit_id FROM checkpoints
             WHERE id = ?1 AND thread_id = ?2
               AND layerfs_commit_id IS NOT NULL AND TRIM(layerfs_commit_id) != ''",
            params![checkpoint_id, thread_id.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("failed to query thread checkpoint layerfs commit")
    }

    pub fn get_latest_thread_layerfs_commit(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<String>> {
        conn.query_row(
            "SELECT layerfs_commit_id FROM checkpoints
             WHERE thread_id = ?1
               AND layerfs_commit_id IS NOT NULL AND TRIM(layerfs_commit_id) != ''
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
            [thread_id.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("failed to query latest thread checkpoint layerfs commit")
    }

    pub fn thread_has_checkpoint_layerfs_commit(
        conn: &Connection,
        thread_id: &ThreadId,
        layerfs_commit_id: &str,
    ) -> Result<bool> {
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM checkpoints
                 WHERE thread_id = ?1 AND layerfs_commit_id = ?2
                 LIMIT 1",
                params![thread_id.as_str(), layerfs_commit_id],
                |row| row.get(0),
            )
            .optional()
            .context("failed to check thread checkpoint layerfs commit")?;
        Ok(found.is_some())
    }

    pub fn get_captured_run_layerfs_commit(
        conn: &Connection,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<Option<String>> {
        // Resolve the same checkpoint as rollback, even if a previous capture
        // for this run succeeded and the current one has no filesystem commit.
        conn.query_row(
            "SELECT CASE WHEN status = 'captured' THEN NULLIF(TRIM(layerfs_commit_id), '') END
             FROM checkpoints WHERE thread_id = ?1 AND run_id = ?2
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
            params![thread_id.as_str(), run_id.as_str()],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map(Option::flatten)
        .context("failed to query captured run checkpoint layerfs commit")
    }

    // Git capture can already be marked "captured" while its paired LayerFS
    // commit is still running or waiting for a retry in the notification lane.
    pub fn has_pending_layerfs_capture(conn: &Connection, thread: &ThreadId) -> Result<bool> {
        Ok(query_row_cached(
            conn,
            "SELECT EXISTS (
                SELECT 1 FROM effect_outbox e JOIN threads t ON t.id = e.thread_id
                WHERE e.thread_id = ?1 AND e.effect_type = 'captureCheckpoint'
                  AND e.status IN ('pending', 'running')
                  AND json_extract(t.workspace_json, '$.backend') = 'layerfs'
             )",
            [thread.as_str()],
            |row| row.get(0),
        )?)
    }

    pub fn is_run_layerfs_capture_pending(
        conn: &Connection,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<bool> {
        let pending_checkpoint: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM checkpoints
                 WHERE thread_id = ?1 AND run_id = ?2 AND status = 'pending'
                 LIMIT 1",
                params![thread_id.as_str(), run_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .context("failed to check pending checkpoint status")?;
        if pending_checkpoint.is_some() {
            return Ok(true);
        }
        let pending_effect: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM effect_outbox
                 WHERE thread_id = ?1
                   AND effect_type = 'captureCheckpoint'
                   AND status IN ('pending', 'running')
                   AND json_extract(payload_json, '$.runId') = ?2
                 LIMIT 1",
                params![thread_id.as_str(), run_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .context("failed to check pending captureCheckpoint outbox effect")?;
        Ok(pending_effect.is_some())
    }

    pub fn get_latest_completed_run_id(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<RunId>> {
        conn.query_row(
            "SELECT r.id FROM runs r LEFT JOIN provider_turn_bindings b ON b.run_id = r.id
             WHERE r.thread_id = ?1 AND r.status = 'completed' AND b.rewound_to IS NULL
             ORDER BY b.dispatch_order DESC, r.ordinal DESC, r.completed_at DESC, r.rowid DESC
             LIMIT 1",
            [thread_id.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("failed to query latest completed run")
        .map(|opt| opt.map(RunId::new))
    }

    pub fn is_latest_completed_run_layerfs_capture_pending(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<bool> {
        match Self::get_latest_completed_run_id(conn, thread_id)? {
            Some(rid) => Self::is_run_layerfs_capture_pending(conn, thread_id, &rid),
            None => Ok(false),
        }
    }

    pub fn resolve_task_workspace_snapshot(
        conn: &Connection,
        task: &DelegatedTaskRecord,
    ) -> Result<Option<cgear_contracts::TaskWorkspaceSnapshot>> {
        let Some(run_id) = task.child_run_id.as_ref() else {
            return Ok(None);
        };
        let Some(layerfs_commit_id) =
            Self::get_captured_run_layerfs_commit(conn, &task.child_thread_id, run_id)?
        else {
            return Ok(None);
        };
        let Some(thread) = Self::get_thread_shell(conn, &task.child_thread_id)? else {
            return Ok(None);
        };
        let Some(ws) = thread
            .workspace
            .as_ref()
            .filter(|w| w.backend == cgear_contracts::WorkspaceBackendKind::Layerfs)
        else {
            return Ok(None);
        };
        let Some(meta) = ws.layerfs.as_ref() else {
            return Ok(None);
        };
        let workspace_handle = meta.workspace_handle.trim();
        if workspace_handle.is_empty() {
            return Ok(None);
        }
        let branch = (!meta.branch.trim().is_empty())
            .then(|| meta.branch.trim().to_owned())
            .or_else(|| {
                meta.parent_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            });
        Ok(Some(cgear_contracts::TaskWorkspaceSnapshot {
            layerfs_commit_id,
            workspace_handle: workspace_handle.to_owned(),
            branch,
        }))
    }

    /// Record the paired LayerFS commit on the checkpoint and advance the thread's
    /// `workspace.layerfs.last_commit_id` in the same transaction when the handle still matches.
    pub fn record_checkpoint_layerfs_commit(
        tx: &Transaction<'_>,
        checkpoint_id: &str,
        thread_id: &ThreadId,
        expected_handle: Option<&str>,
        layerfs_commit_id: &str,
    ) -> Result<()> {
        tx.execute(
            "UPDATE checkpoints SET layerfs_commit_id = ?2 WHERE id = ?1",
            params![checkpoint_id, layerfs_commit_id],
        )?;
        let Some(current_thread) = Self::get_thread_shell(tx, thread_id)? else {
            return Ok(());
        };
        let Some(mut current_ws) = current_thread.workspace else {
            return Ok(());
        };
        if current_ws.backend != cgear_contracts::WorkspaceBackendKind::Layerfs {
            return Ok(());
        }
        if let Some(ref mut meta) = current_ws.layerfs
            && expected_handle == Some(meta.workspace_handle.as_str())
        {
            meta.last_commit_id = Some(layerfs_commit_id.to_owned());
            Self::update_thread_workspace(tx, thread_id, &current_ws)?;
        }
        Ok(())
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
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order, follows_thread_selection,
                    output_schema_json, structured_output_json, fresh_context, delegation_grant_json
             FROM runs WHERE thread_id = ?1 ORDER BY ordinal ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], map_run_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_recent_runs(
        conn: &Connection,
        thread_id: &ThreadId,
        limit: usize,
    ) -> Result<Vec<RunRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order, follows_thread_selection,
                    output_schema_json, structured_output_json, fresh_context, delegation_grant_json
             FROM runs
             WHERE id IN (
                 SELECT id FROM runs WHERE thread_id = ?1 AND status IN ('queued', 'running')
                 UNION
                 SELECT id FROM (
                     SELECT id FROM runs WHERE thread_id = ?1 ORDER BY ordinal DESC LIMIT ?2
                 )
             )
             ORDER BY ordinal ASC",
        )?;
        let rows = stmt.query_map(params![thread_id.as_str(), limit as i64], map_run_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn has_prior_completed_started_run(
        conn: &Connection,
        thread_id: &ThreadId,
        exclude_run_id: &RunId,
    ) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1
             FROM effect_outbox e
             JOIN runs r ON r.id = json_extract(e.payload_json, '$.runId')
             WHERE e.thread_id = ?1
               AND e.effect_type = 'startTurn'
               AND e.status = 'succeeded'
               AND r.thread_id = ?1
               AND r.id != ?2
               AND r.status = 'completed'
             LIMIT 1",
            params![thread_id.as_str(), exclude_run_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(found.is_some())
    }

    pub fn has_pending_import_items(conn: &Connection, thread_id: &ThreadId) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1 FROM pending_import_items WHERE thread_id = ?1 LIMIT 1",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(found.is_some())
    }

    /// Checks whether a thread has an unconsumed system note (e.g., compaction or
    /// merge-fork note) with `prefix`. Uses `idx_turn_items_thread_type_ordinal` to locate
    /// the latest matching `system_note` (without a fixed count cutoff) and matches
    /// `is_note_consumed_after` semantics (excluding `system_note` items and rewound runs).
    pub fn has_unconsumed_system_note_with_prefix(
        conn: &Connection,
        thread_id: &ThreadId,
        prefix: &str,
        exclude_run_id: &RunId,
    ) -> Result<bool> {
        // Use exact substr(...) = literal predicates matching `idx_turn_items_compaction_note`
        // and `idx_turn_items_merge_fork_note` so SQLite's partial-index planner hits O(1).
        let latest_note_ordinal: Option<i64> = if prefix == crate::orchestrator::COMPACTION_NOTE_PREFIX {
            query_row_cached(
                conn,
                "SELECT ordinal
                 FROM turn_items
                 WHERE thread_id = ?1
                   AND item_type = 'system_note'
                   AND substr(json_extract(payload_json, '$.message'), 1, 17) = 'Context compacted'
                 ORDER BY ordinal DESC
                 LIMIT 1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .optional()?
        } else if prefix == crate::orchestrator::MERGE_FORK_NOTE_PREFIX {
            query_row_cached(
                conn,
                "SELECT ordinal
                 FROM turn_items
                 WHERE thread_id = ?1
                   AND item_type = 'system_note'
                   AND substr(json_extract(payload_json, '$.message'), 1, 12) = 'Merged fork '
                 ORDER BY ordinal DESC
                 LIMIT 1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .optional()?
        } else {
            let pattern = format!("{prefix}%");
            query_row_cached(
                conn,
                "SELECT ordinal
                 FROM turn_items
                 WHERE thread_id = ?1
                   AND item_type = 'system_note'
                   AND json_extract(payload_json, '$.message') LIKE ?2
                 ORDER BY ordinal DESC
                 LIMIT 1",
                params![thread_id.as_str(), pattern],
                |row| row.get(0),
            )
            .optional()?
        };
        let Some(note_ordinal) = latest_note_ordinal else {
            return Ok(false);
        };
        let consumed: Option<i64> = query_row_cached(
            conn,
            "SELECT 1
             FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
             JOIN runs r ON r.id = i.run_id
             WHERE i.thread_id = ?1
               AND i.ordinal > ?2
               AND i.run_id IS NOT NULL
               AND i.run_id != ?3
               AND i.item_type != 'system_note'
               AND b.rewound_to IS NULL
               AND r.status = 'completed'
               AND EXISTS (
                   SELECT 1 FROM effect_outbox e
                   WHERE e.thread_id = ?1
                     AND e.effect_type = 'startTurn'
                     AND e.status = 'succeeded'
                     AND json_extract(e.payload_json, '$.runId') = r.id
               )
             LIMIT 1",
            params![thread_id.as_str(), note_ordinal, exclude_run_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(consumed.is_none())
    }

    pub fn list_active_runs(conn: &Connection) -> Result<Vec<RunRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order, follows_thread_selection,
                    output_schema_json, structured_output_json, fresh_context, delegation_grant_json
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
        query_row_cached(
            conn,
            "SELECT id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                    attachments_json, usage_json, queue_order, follows_thread_selection,
                    output_schema_json, structured_output_json, fresh_context, delegation_grant_json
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
        let output_schema_json = run
            .output_schema
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let structured_output_json = run
            .structured_output
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let delegation_grant_json = run
            .delegation_grant
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        execute_cached(
            tx,
            "INSERT INTO runs (
                id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                runtime_mode, interaction_mode, created_by, creation_source,
                parent_run_id, delegated_task_id, requested_at, started_at, completed_at, error,
                attachments_json, usage_json, queue_order, follows_thread_selection,
                output_schema_json, structured_output_json, fresh_context, delegation_grant_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                provider_instance_id = excluded.provider_instance_id,
                model_selection_json = excluded.model_selection_json,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                error = excluded.error,
                attachments_json = excluded.attachments_json,
                usage_json = excluded.usage_json,
                queue_order = excluded.queue_order,
                follows_thread_selection = excluded.follows_thread_selection,
                output_schema_json = excluded.output_schema_json,
                structured_output_json = excluded.structured_output_json,
                fresh_context = excluded.fresh_context,
                delegation_grant_json = excluded.delegation_grant_json",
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
                run.follows_thread_selection as i64,
                output_schema_json,
                structured_output_json,
                if run.fresh_context { 1i64 } else { 0i64 },
                delegation_grant_json,
            ],
        )?;
        if run.status == cgear_contracts::RunStatus::Completed {
            crate::result_reports::record_reported(tx, &run.id)?;
        }
        Ok(())
    }

    /// Keep the transcript readable while excluding rewound runs from future prompts.
    pub fn list_context_items(conn: &Connection, thread_id: &ThreadId) -> Result<Vec<TurnItem>> {
        let mut stmt = conn.prepare_cached(
            "SELECT i.payload_json FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id=i.run_id
             WHERE i.thread_id=?1 AND b.rewound_to IS NULL ORDER BY i.ordinal ASC",
        )?;
        let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?;
        rows.map(|payload| Ok(serde_json::from_str(&payload?)?)).collect()
    }

    pub fn list_turn_items(conn: &Connection, thread_id: &ThreadId) -> Result<Vec<TurnItem>> {
        let mut stmt = conn.prepare_cached(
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

            let raw_item_bytes = row.payload_json.len();
            let item: TurnItem = serde_json::from_str(&row.payload_json)?;
            // The stored envelope already bounds the encoded input + output.
            let item = if raw_item_bytes <= TOOL_CALL_COMPACT_THRESHOLD_BYTES {
                item
            } else {
                compact_tool_call_for_page(item)
            };
            let item_bytes = match &item {
                TurnItem::ToolCall {
                    details_truncated: true,
                    ..
                } => serde_json::to_vec(&item)?.len(),
                _ => raw_item_bytes,
            };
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
            let item_bytes = row.payload_json.len();
            if !selected.is_empty()
                && encoded_bytes.saturating_add(item_bytes) > JUMP_THREAD_HISTORY_MAX_ENCODED_BYTES
            {
                break;
            }
            let item: TurnItem = serde_json::from_str(&row.payload_json)?;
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

        let upper = match before_item_id {
            Some(id) => match find_turn_item_ordinal(conn, thread_id, id)? {
                Some(ord) => Some(ord),
                None => return Ok(empty_turn_items_page(total_item_count, false)),
            },
            None => None,
        };
        let mut raw_rows =
            fetch_turn_item_rows_desc(conn, thread_id, upper, limit.saturating_add(1))?;
        let has_earlier_items = raw_rows.len() > limit;
        if has_earlier_items {
            raw_rows.truncate(limit);
        }
        raw_rows.reverse();

        let first_input_ord = load_first_input_ordinals(conn, thread_id, &raw_rows)?;
        let earliest_loaded_item_id = raw_rows.first().map(|row| TurnItemId::new(row.id.clone()));
        let mut items = Vec::with_capacity(raw_rows.len());
        let mut encoded_bytes = 0usize;
        let mut user_turn_count = 0usize;
        for row in raw_rows {
            let item_bytes = row.payload_json.len();
            let item: TurnItem = serde_json::from_str(&row.payload_json)?;
            encoded_bytes = encoded_bytes.saturating_add(item_bytes);
            if classify_history_turn_item(&item, row.ordinal, &first_input_ord).0 {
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
        let raw: Option<String> = query_row_cached(
            conn,
            "SELECT payload_json FROM turn_items WHERE id = ?1",
            [item_id.as_str()],
            |row| row.get(0),
        ).optional()?;
        raw.map(|json| Ok(serde_json::from_str(&json)?)).transpose()
    }

    /// Only the opening input owns a run's sender. Later steers have their own sender.
    pub(crate) fn run_input_origin(
        conn: &Connection,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<(Option<ThreadId>, Option<cgear_contracts::DelegatedNotification>)> {
        let row: Option<(Option<String>, Option<String>)> = conn.query_row(
            "SELECT json_extract(payload_json, '$.senderThreadId'),
                    json_extract(payload_json, '$.notification') FROM turn_items
             WHERE thread_id = ?1 AND run_id = ?2 AND item_type = 'user_message'
             ORDER BY ordinal LIMIT 1",
            params![thread_id.as_str(), run_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        let (sender, notification) = row.unwrap_or_default();
        Ok((sender.map(ThreadId::new), notification.as_deref().map(serde_json::from_str).transpose()?))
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

    pub(crate) fn insert_import_item(tx: &Transaction<'_>, item: &TurnItem) -> Result<()> {
        let (id, thread_id, ..) = turn_item_meta(item);
        anyhow::ensure!(Self::get_turn_item(tx, id)?.is_none(), "duplicate handoff item");
        Self::upsert_turn_item(tx, item)?;
        tx.execute(
            "INSERT INTO pending_import_items(thread_id, item_id) VALUES (?1, ?2)",
            params![thread_id.as_str(), id.as_str()],
        )?;
        Ok(())
    }

    // Starts are serialized per thread. A failed or skipped start leaves its rows
    // available for the next attempt, including after a process restart.
    pub(crate) fn bind_import_items(
        conn: &Connection,
        thread_id: &ThreadId,
        effect_id: &str,
        history: &[TurnItem],
    ) -> Result<Vec<TurnItem>> {
        let mut stmt = conn.prepare_cached(
            "UPDATE pending_import_items SET effect_id=?2 WHERE thread_id=?1 RETURNING item_id",
        )?;
        let ids = stmt.query_map(params![thread_id.as_str(), effect_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        Ok(history.iter()
            .filter(|item| ids.contains(turn_item_meta(item).0.as_str()))
            .cloned()
            .collect())
    }

    pub fn upsert_turn_item(tx: &Transaction<'_>, item: &TurnItem) -> Result<()> {
        Self::upsert_turn_item_json(tx, item, &serde_json::to_string(item)?)?;
        Ok(())
    }

    /// True only when the item grew the timeline. Provider IDs may be repeated.
    pub(crate) fn upsert_turn_item_json(
        tx: &Transaction<'_>,
        item: &TurnItem,
        payload_json: &str,
    ) -> Result<bool> {
        let (id, thread_id, run_id, item_type, created_at, updated_at) = turn_item_meta(item);
        let existing_ordinal: Option<i64> = query_row_cached(
            tx,
            "SELECT ordinal FROM turn_items WHERE id = ?1",
            [id.as_str()],
            |row| row.get(0),
        )
        .optional()?;

        if let Some(ordinal) = existing_ordinal {
            execute_cached(
                tx,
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
            let next_ordinal: i64 = query_row_cached(
                tx,
                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turn_items WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )?;
            let next_history_seq: i64 = query_row_cached(
                tx,
                "SELECT COALESCE(MAX(history_seq), 0) + 1 FROM turn_items WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )?;
            execute_cached(
                tx,
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    id.as_str(),
                    thread_id.as_str(),
                    run_id.as_ref().map(RunId::as_str),
                    next_ordinal,
                    next_history_seq,
                    item_type,
                    payload_json,
                    created_at.as_str(),
                    updated_at.as_str(),
                ],
            )?;
        }
        Ok(existing_ordinal.is_none())
    }

    /// Moves an unstarted run's user message to the end of its thread's timeline
    /// (`MAX(ordinal) + 1`) when the queued run is promoted to active.
    /// Returns the moved item so callers can broadcast `TurnItemUpserted` to live
    /// clients whose paginated snapshot may not include it.
    pub fn move_run_user_message_to_end(
        tx: &Transaction<'_>,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<Option<TurnItem>> {
        let row: Option<(String, i64, String)> = query_row_cached(
            tx,
            "SELECT id, ordinal, payload_json FROM turn_items
             WHERE thread_id = ?1 AND run_id = ?2 AND item_type = 'user_message'
             ORDER BY ordinal DESC LIMIT 1",
            params![thread_id.as_str(), run_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
        let Some((item_id, current_ordinal, payload_json)) = row else {
            return Ok(None);
        };
        let has_later_same_run_item: bool = query_row_cached(
            tx,
            "SELECT EXISTS(SELECT 1 FROM turn_items WHERE thread_id = ?1 AND run_id = ?2 AND ordinal > ?3)",
            params![thread_id.as_str(), run_id.as_str(), current_ordinal],
            |row| row.get(0),
        )?;
        if has_later_same_run_item {
            return Ok(None);
        }
        let max_ordinal: i64 = query_row_cached(
            tx,
            "SELECT COALESCE(MAX(ordinal), 0) FROM turn_items WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        if current_ordinal >= max_ordinal {
            return Ok(None);
        }
        execute_cached(
            tx,
            "UPDATE turn_items SET ordinal = ?1 WHERE id = ?2",
            params![max_ordinal + 1, item_id],
        )?;
        let item: TurnItem = serde_json::from_str(&payload_json)?;
        Ok(Some(item))
    }

    pub fn count_turn_items(conn: &Connection, thread_id: &ThreadId) -> Result<u32> {
        let count: i64 = query_row_cached(
            conn,
            "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    pub fn count_runs(conn: &Connection, thread_id: &ThreadId) -> Result<u32> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM runs WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    pub fn count_child_threads(conn: &Connection, parent_thread_id: &ThreadId) -> Result<u32> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM threads WHERE parent_thread_id = ?1 AND id != ?1",
            [parent_thread_id.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u32)
    }

    pub fn list_live_side_chat_ids(
        conn: &Connection,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<ThreadId>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id FROM threads WHERE parent_thread_id = ?1 AND side_chat = 1 ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([parent_thread_id.as_str()], |row| {
            Ok(ThreadId::new(row.get::<_, String>(0)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Searches non-archived threads in non-archived projects (title and user/assistant message
    /// text) with Unicode-aware matching, quality/frequency/recency ranking, grapheme-safe
    /// snippets, and bounded SQLite scans. Caps results at `limit` (default 30, max 100).
    pub fn search_threads(
        conn: &Connection,
        query: &str,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<ThreadSearchResult> {
        thread_search::search_threads(conn, query, project_id, limit)
    }

    pub fn list_pending_requests(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<RuntimeRequest>> {
        let mut stmt = conn.prepare_cached(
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
        let count: i64 = query_row_cached(
            conn,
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
        let mut stmt = conn.prepare_cached(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at, preset_json,
                    (SELECT delivery_json FROM delegated_completion_delivery d
                     WHERE d.task_id = delegated_tasks.task_id),
                    (SELECT acceptance_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id),
                    (SELECT review_target_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id)
             FROM delegated_tasks WHERE parent_thread_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([parent_thread_id.as_str()], map_delegated_task_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_recent_delegated_tasks(
        conn: &Connection,
        parent_thread_id: &ThreadId,
        limit: usize,
    ) -> Result<Vec<DelegatedTaskRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT dt.task_id, dt.parent_thread_id, dt.parent_run_id, dt.child_thread_id, dt.child_run_id,
                    dt.title, dt.role, dt.model_selection_json, dt.runtime_mode, dt.interaction_mode,
                    dt.work_state, dt.status, dt.summary, dt.has_pending_question, dt.has_pending_approval,
                    dt.client_request_id, dt.wake_policy, dt.observed_by_parent_run_id,
                    dt.created_at, dt.updated_at, dt.completed_at, dt.notification_disposed_at, dt.preset_json,
                    d.delivery_json,
                    a.acceptance_json,
                    a.review_target_json
             FROM delegated_tasks dt
             LEFT JOIN delegated_completion_delivery d ON d.task_id = dt.task_id
             LEFT JOIN delegated_task_acceptance a ON a.task_id = dt.task_id
             WHERE dt.task_id IN (
                 SELECT task_id FROM delegated_tasks
                 WHERE parent_thread_id = ?1
                   AND (status IN ('queued', 'running')
                        OR work_state IN ('working', 'waiting_for_children', 'result_available'))
                 UNION
                 SELECT task_id FROM (
                     SELECT task_id FROM delegated_tasks
                     WHERE parent_thread_id = ?1
                     ORDER BY created_at DESC, rowid DESC LIMIT ?2
                 )
             )
             ORDER BY dt.created_at ASC",
        )?;
        let rows =
            stmt.query_map(params![parent_thread_id.as_str(), limit as i64], map_delegated_task_row)?;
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
        query_row_cached(
            conn,
            "SELECT dt.task_id, dt.parent_thread_id, dt.parent_run_id, dt.child_thread_id, dt.child_run_id,
                    dt.title, dt.role, dt.model_selection_json, dt.runtime_mode, dt.interaction_mode,
                    dt.work_state, dt.status, dt.summary, dt.has_pending_question, dt.has_pending_approval,
                    dt.client_request_id, dt.wake_policy, dt.observed_by_parent_run_id,
                    dt.created_at, dt.updated_at, dt.completed_at, dt.notification_disposed_at, dt.preset_json,
                    d.delivery_json,
                    a.acceptance_json,
                    a.review_target_json
             FROM delegated_tasks dt
             LEFT JOIN delegated_completion_delivery d ON d.task_id = dt.task_id
             LEFT JOIN delegated_task_acceptance a ON a.task_id = dt.task_id
             WHERE dt.task_id = ?1",
            [task_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task")
    }

    pub fn list_delegated_tasks_in_logical_chain(
        conn: &Connection,
        logical_task_id: &DelegatedTaskId,
    ) -> Result<Vec<DelegatedTaskRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT dt.task_id, dt.parent_thread_id, dt.parent_run_id, dt.child_thread_id, dt.child_run_id,
                    dt.title, dt.role, dt.model_selection_json, dt.runtime_mode, dt.interaction_mode,
                    dt.work_state, dt.status, dt.summary, dt.has_pending_question, dt.has_pending_approval,
                    dt.client_request_id, dt.wake_policy, dt.observed_by_parent_run_id,
                    dt.created_at, dt.updated_at, dt.completed_at, dt.notification_disposed_at, dt.preset_json,
                    d.delivery_json,
                    a.acceptance_json,
                    a.review_target_json
             FROM delegated_tasks dt
             JOIN delegated_task_acceptance a ON a.task_id = dt.task_id
             LEFT JOIN delegated_completion_delivery d ON d.task_id = dt.task_id
             WHERE a.logical_task_id = ?1
             ORDER BY dt.created_at ASC, dt.rowid ASC",
        )?;
        let rows = stmt.query_map([logical_task_id.as_str()], map_delegated_task_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn find_latest_acceptance_task_for_child_thread(
        conn: &Connection,
        parent_thread_id: &ThreadId,
        child_thread_id: &ThreadId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        conn.query_row(
            "SELECT dt.task_id, dt.parent_thread_id, dt.parent_run_id, dt.child_thread_id, dt.child_run_id,
                    dt.title, dt.role, dt.model_selection_json, dt.runtime_mode, dt.interaction_mode,
                    dt.work_state, dt.status, dt.summary, dt.has_pending_question, dt.has_pending_approval,
                    dt.client_request_id, dt.wake_policy, dt.observed_by_parent_run_id,
                    dt.created_at, dt.updated_at, dt.completed_at, dt.notification_disposed_at, dt.preset_json,
                    (SELECT delivery_json FROM delegated_completion_delivery d
                     WHERE d.task_id = dt.task_id),
                    a.acceptance_json,
                    a.review_target_json
             FROM delegated_tasks dt
             JOIN delegated_task_acceptance a ON a.task_id = dt.task_id
             WHERE dt.parent_thread_id = ?1
               AND dt.child_thread_id = ?2
               AND a.acceptance_json IS NOT NULL
             ORDER BY dt.created_at DESC, dt.rowid DESC
             LIMIT 1",
            params![parent_thread_id.as_str(), child_thread_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query latest acceptance task for child thread")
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
                    created_at, updated_at, completed_at, notification_disposed_at, preset_json,
                    (SELECT delivery_json FROM delegated_completion_delivery d
                     WHERE d.task_id = delegated_tasks.task_id),
                    (SELECT acceptance_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id),
                    (SELECT review_target_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id)
             FROM delegated_tasks WHERE child_thread_id = ?1 ORDER BY created_at DESC LIMIT 1",
            [child_thread_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task by child thread")
    }

    pub fn has_active_delegated_task_for_child_thread(
        conn: &Connection,
        child_thread_id: &ThreadId,
    ) -> Result<bool> {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM delegated_tasks
                 WHERE child_thread_id = ?1
                   AND status NOT IN ('completed', 'failed', 'interrupted', 'cancelled')",
                [child_thread_id.as_str()],
                |row| row.get(0),
            )
            .context("failed to count active delegated tasks for child thread")?;
        Ok(count > 0)
    }

    pub fn find_delegated_task_by_child_run_id(
        conn: &Connection,
        child_run_id: &RunId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        conn.query_row(
            "SELECT task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                    title, role, model_selection_json, runtime_mode, interaction_mode,
                    work_state, status, summary, has_pending_question, has_pending_approval,
                    client_request_id, wake_policy, observed_by_parent_run_id,
                    created_at, updated_at, completed_at, notification_disposed_at, preset_json,
                    (SELECT delivery_json FROM delegated_completion_delivery d
                     WHERE d.task_id = delegated_tasks.task_id),
                    (SELECT acceptance_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id),
                    (SELECT review_target_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id)
             FROM delegated_tasks WHERE child_run_id = ?1 LIMIT 1",
            [child_run_id.as_str()],
            map_delegated_task_row,
        )
        .optional()
        .context("failed to query delegated task by child run id")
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
                    created_at, updated_at, completed_at, notification_disposed_at, preset_json,
                    (SELECT delivery_json FROM delegated_completion_delivery d
                     WHERE d.task_id = delegated_tasks.task_id),
                    (SELECT acceptance_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id),
                    (SELECT review_target_json FROM delegated_task_acceptance a
                     WHERE a.task_id = delegated_tasks.task_id)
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
        let preset_json = task.preset.as_ref().map(serde_json::to_string).transpose()?;
        let previous_delivery = tx
            .query_row(
                "SELECT delivery_json FROM delegated_completion_delivery WHERE task_id = ?1",
                [task.task_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|json| serde_json::from_str(&json))
            .transpose()?;

        tx.execute(
            "INSERT INTO delegated_tasks (
                task_id, parent_thread_id, parent_run_id, child_thread_id, child_run_id,
                title, role, model_selection_json, runtime_mode, interaction_mode,
                work_state, status, summary, has_pending_question, has_pending_approval,
                client_request_id, wake_policy, observed_by_parent_run_id,
                created_at, updated_at, completed_at, notification_disposed_at, preset_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)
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
                preset_json,
            ],
        )?;
        if let Some(delivery) = &task.completion_delivery {
            tx.execute(
                "INSERT INTO delegated_completion_delivery(task_id, delivery_json) VALUES (?1, ?2)
                 ON CONFLICT(task_id) DO UPDATE SET delivery_json = excluded.delivery_json",
                params![task.task_id.as_str(), serde_json::to_string(delivery)?],
            )?;
        } else {
            tx.execute("DELETE FROM delegated_completion_delivery WHERE task_id = ?1",
                [task.task_id.as_str()])?;
        }
        if task.acceptance.is_some() || task.review_target.is_some() {
            let logical_task_id = task
                .acceptance
                .as_ref()
                .and_then(|a| a.rework.as_ref())
                .map(|r| r.logical_task_id.as_str());
            tx.execute(
                "INSERT INTO delegated_task_acceptance(task_id, logical_task_id, acceptance_json, review_target_json)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(task_id) DO UPDATE SET
                    logical_task_id = excluded.logical_task_id,
                    acceptance_json = excluded.acceptance_json,
                    review_target_json = excluded.review_target_json",
                params![
                    task.task_id.as_str(),
                    logical_task_id,
                    task.acceptance.as_ref().map(serde_json::to_string).transpose()?,
                    task.review_target.as_ref().map(serde_json::to_string).transpose()?,
                ],
            )?;
        } else {
            tx.execute("DELETE FROM delegated_task_acceptance WHERE task_id = ?1",
                [task.task_id.as_str()])?;
        }
        crate::result_reports::record_consumer(tx, task, previous_delivery.as_ref())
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
        let mut stmt = conn.prepare_cached(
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
        let lead_gating = session
            .lead_gating
            .as_ref()
            .map(enum_to_str)
            .transpose()?;
        tx.execute(
            "INSERT INTO provider_sessions (
                session_id, thread_id, session_epoch, provider_instance_id, driver, native_thread_id,
                status, runtime_mode, interaction_mode, model_selection_json, cwd, lead_gating,
                created_at, updated_at, closed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(session_id) DO UPDATE SET
                session_epoch = excluded.session_epoch,
                native_thread_id = excluded.native_thread_id,
                status = excluded.status,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                model_selection_json = COALESCE(excluded.model_selection_json, provider_sessions.model_selection_json),
                cwd = COALESCE(excluded.cwd, provider_sessions.cwd),
                lead_gating = excluded.lead_gating,
                updated_at = excluded.updated_at,
                closed_at = excluded.closed_at",
            params![
                session.session_id.as_str(),
                session.thread_id.as_str(),
                session.session_epoch.max(1) as i64,
                session.provider_instance_id.as_str(),
                driver,
                session.native_thread_id,
                session.status,
                runtime_mode,
                interaction_mode,
                model_selection_json,
                session.cwd,
                lead_gating,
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
                    created_at, updated_at, closed_at, session_epoch, lead_gating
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
            "SELECT ps.session_id, ps.thread_id, ps.provider_instance_id, ps.driver, ps.native_thread_id,
                    ps.status, ps.runtime_mode, ps.interaction_mode, ps.model_selection_json, ps.cwd,
                    ps.created_at, ps.updated_at, ps.closed_at, ps.session_epoch, ps.lead_gating
             FROM provider_sessions ps
             JOIN threads t ON t.id = ps.thread_id
             WHERE ps.thread_id = ?1 AND ps.session_epoch = t.session_epoch
             ORDER BY ps.created_at DESC, ps.rowid DESC LIMIT 1",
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
        query_row_cached(
            conn,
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
        execute_cached(
            tx,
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
        Self::append_encoded_event(
            tx, event_id, aggregate_kind, stream_id, event, command_id, occurred_at,
            &serde_json::to_string(event)?,
        )
    }

    pub(crate) fn append_encoded_event(
        tx: &Transaction<'_>,
        event_id: &str,
        aggregate_kind: AggregateKind,
        stream_id: &str,
        event: &OrchestrationEvent,
        command_id: Option<&CommandId>,
        occurred_at: &IsoDateTime,
        payload_json: &str,
    ) -> Result<StoredEvent> {
        let stream_version = Self::next_stream_version(tx, aggregate_kind, stream_id)?;
        let kind_str = enum_to_str(&aggregate_kind)?;
        let event_type = orchestration_event_type(event);

        execute_cached(
            tx,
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

    pub fn apply_event(
        tx: &Transaction<'_>,
        event: &OrchestrationEvent,
    ) -> Result<Option<TurnItem>> {
        match event {
            OrchestrationEvent::ProjectUpserted { project } => {
                Self::upsert_project(tx, project)?;
            }
            OrchestrationEvent::ProjectDeleted { project_id } => {
                Self::delete_project(tx, project_id)?;
            }
            OrchestrationEvent::ThreadCreated { thread } => {
                Self::upsert_thread(tx, thread)?;
            }
            OrchestrationEvent::ThreadUpdated { thread } => {
                let prev_active_run_id: Option<String> = query_row_cached(
                    tx,
                    "SELECT active_run_id FROM threads WHERE id = ?1",
                    [thread.id.as_str()],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
                Self::upsert_thread(tx, thread)?;
                if let Some(ref active_run_id) = thread.active_run_id
                    && prev_active_run_id.as_deref() != Some(active_run_id.as_str())
                {
                    let is_unstarted_queued = query_row_cached(
                        tx,
                        "SELECT status = 'queued' AND started_at IS NULL FROM runs WHERE id = ?1 AND thread_id = ?2",
                        params![active_run_id.as_str(), thread.id.as_str()],
                        |row| row.get::<_, bool>(0),
                    )
                    .optional()?
                    .unwrap_or(false);
                    if is_unstarted_queued {
                        return Self::move_run_user_message_to_end(tx, &thread.id, active_run_id);
                    }
                }
            }
            OrchestrationEvent::ThreadDeleted { thread_id } => {
                Self::delete_thread(tx, thread_id)?;
            }
            OrchestrationEvent::RunUpdated { run } => {
                Self::upsert_run(tx, run)?;
            }
            OrchestrationEvent::TurnItemUpserted { item } => {
                Self::upsert_turn_item(tx, item)?;
            }
            OrchestrationEvent::RuntimeRequestUpdated { request } => {
                Self::upsert_runtime_request(tx, request)?;
            }
            OrchestrationEvent::DelegatedTaskUpdated { task } => {
                Self::upsert_delegated_task(tx, task)?;
            }
            OrchestrationEvent::TopicCreated { topic } => {
                Self::upsert_topic(tx, topic)?;
                for binding in &topic.projects {
                    Self::upsert_topic_project(tx, binding)?;
                }
            }
            OrchestrationEvent::TopicUpdated { topic } => {
                Self::upsert_topic(tx, topic)?;
            }
            OrchestrationEvent::TopicProjectLinked { topic, binding } => {
                Self::upsert_topic(tx, topic)?;
                Self::upsert_topic_project(tx, binding)?;
            }
            OrchestrationEvent::TopicProjectUnlinked { topic, project_id } => {
                Self::delete_topic_project(tx, &topic.id, project_id)?;
                Self::upsert_topic(tx, topic)?;
            }
            OrchestrationEvent::TopicMemoryChanged {
                topic_id,
                topic_revision,
                entry,
                history,
            } => {
                Self::bump_topic_revision(tx, topic_id, *topic_revision, &entry.updated_at)?;
                Self::upsert_topic_memory_entry(tx, entry)?;
                Self::insert_topic_memory_history(tx, history)?;
            }
            OrchestrationEvent::TopicMemoryCandidateChanged { candidate, .. } => {
                Self::upsert_topic_memory_candidate(tx, candidate)?;
            }
            OrchestrationEvent::TopicThreadAttachmentChanged { thread, .. } => {
                Self::upsert_thread(tx, thread)?;
            }
            OrchestrationEvent::DelegationContextUpdated { context } => {
                Self::upsert_delegation_context(tx, context)?;
            }
        }
        Ok(None)
    }

    pub fn upsert_delegation_context(
        tx: &Transaction<'_>,
        context: &DelegationContextRecord,
    ) -> Result<()> {
        execute_cached(
            tx,
            "INSERT INTO delegated_task_contexts (
                task_id, child_thread_id, parent_thread_id, context_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(task_id) DO UPDATE SET
                context_json = excluded.context_json,
                updated_at = excluded.updated_at",
            params![
                context.task_id.as_str(),
                context.child_thread_id.as_str(),
                context.parent_thread_id.as_str(),
                serde_json::to_string(context)?,
                context
                    .stale
                    .as_ref()
                    .map_or(context.assembled_at.as_str(), |stale| stale.since.as_str()),
            ],
        )?;
        Ok(())
    }

    pub fn get_delegation_context(
        conn: &Connection,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegationContextRecord>> {
        let json: Option<String> = query_row_cached(
            conn,
            "SELECT context_json FROM delegated_task_contexts WHERE task_id = ?1",
            [task_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        json.map(|json| serde_json::from_str(&json).context("invalid delegation context"))
            .transpose()
    }

    /// Contexts of tasks that run in `child_thread_id`, oldest first, keeping the latest `limit`.
    pub fn list_delegation_contexts_for_child(
        conn: &Connection,
        child_thread_id: &ThreadId,
        limit: usize,
    ) -> Result<Vec<DelegationContextRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT c.context_json FROM delegated_task_contexts c
             JOIN delegated_tasks t ON t.task_id = c.task_id
             WHERE c.child_thread_id = ?1
             ORDER BY t.created_at DESC, t.task_id DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(
            params![child_thread_id.as_str(), limit as i64],
            |row| row.get::<_, String>(0),
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?).context("invalid delegation context")?);
        }
        out.reverse();
        Ok(out)
    }

    /// Contexts of a Lead's tasks that are still queued or running.
    pub fn list_active_delegation_contexts(
        conn: &Connection,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<DelegationContextRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT c.context_json FROM delegated_task_contexts c
             JOIN delegated_tasks t ON t.task_id = c.task_id
             WHERE c.parent_thread_id = ?1
               AND (t.status IN ('queued', 'running')
                    OR t.work_state IN ('working', 'waiting_for_children'))
             ORDER BY t.created_at ASC, t.task_id ASC",
        )?;
        let rows = stmt.query_map([parent_thread_id.as_str()], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?).context("invalid delegation context")?);
        }
        Ok(out)
    }

    pub fn upsert_topic(tx: &Transaction<'_>, topic: &TopicShell) -> Result<()> {
        let model_json = topic
            .default_model_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let worker_ceiling = enum_to_str(&topic.worker_runtime_ceiling)?;
        execute_cached(
            tx,
            "INSERT INTO topics (
                id, slug, title, brief_md, brief_revision, lead_thread_id,
                lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                max_auto_turns_per_human_turn, default_model_selection_json,
                status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                brief_md = excluded.brief_md,
                brief_revision = excluded.brief_revision,
                lead_mode = excluded.lead_mode,
                strict_enforcement = excluded.strict_enforcement,
                worker_runtime_ceiling = excluded.worker_runtime_ceiling,
                auto_dream_enabled = excluded.auto_dream_enabled,
                last_dream_at = excluded.last_dream_at,
                last_dream_run_ordinal = excluded.last_dream_run_ordinal,
                dream_state = excluded.dream_state,
                automation_paused = excluded.automation_paused,
                automation_pause_reason = excluded.automation_pause_reason,
                max_auto_turns_per_human_turn = excluded.max_auto_turns_per_human_turn,
                default_model_selection_json = excluded.default_model_selection_json,
                status = excluded.status,
                revision = excluded.revision,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at",
            params![
                topic.id.as_str(),
                topic.slug,
                topic.title,
                topic.brief_md,
                topic.brief_revision as i64,
                topic.lead_thread_id.as_str(),
                topic.lead_mode.as_str(),
                if topic.strict_enforcement { 1i64 } else { 0i64 },
                worker_ceiling,
                if topic.automation_paused { 1i64 } else { 0i64 },
                topic.max_auto_turns_per_human_turn as i64,
                model_json,
                topic.status.as_str(),
                topic.revision as i64,
                topic.created_at.as_str(),
                topic.updated_at.as_str(),
                topic.archived_at.as_ref().map(IsoDateTime::as_str),
                topic
                    .automation_pause_reason
                    .as_ref()
                    .map(enum_to_str)
                    .transpose()?,
                topic.auto_dream_enabled,
                topic.last_dream_at.as_ref().map(IsoDateTime::as_str),
                topic.last_dream_run_ordinal,
                topic.dream_state.as_ref().map(enum_to_str).transpose()?,
            ],
        )?;
        Ok(())
    }

    pub fn bump_topic_revision(
        tx: &Transaction<'_>,
        topic_id: &TopicId,
        revision: u64,
        updated_at: &IsoDateTime,
    ) -> Result<()> {
        execute_cached(
            tx,
            "UPDATE topics SET revision = ?2, updated_at = ?3 WHERE id = ?1",
            params![topic_id.as_str(), revision as i64, updated_at.as_str()],
        )?;
        Ok(())
    }

    pub fn list_topics(conn: &Connection, include_archived: bool) -> Result<Vec<TopicShell>> {
        let sql = if include_archived {
            "SELECT id, slug, title, brief_md, brief_revision, lead_thread_id,
                    lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                    max_auto_turns_per_human_turn, default_model_selection_json,
                    status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             FROM topics ORDER BY updated_at DESC"
        } else {
            "SELECT id, slug, title, brief_md, brief_revision, lead_thread_id,
                    lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                    max_auto_turns_per_human_turn, default_model_selection_json,
                    status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             FROM topics WHERE status != 'archived' ORDER BY updated_at DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([], map_topic_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        if !out.is_empty() {
            let mut idx_by_topic: std::collections::HashMap<String, usize> =
                std::collections::HashMap::with_capacity(out.len());
            for (idx, topic) in out.iter().enumerate() {
                idx_by_topic.insert(topic.id.as_str().to_owned(), idx);
            }
            let mut bindings_stmt = conn.prepare_cached(
                "SELECT topic_id, project_id, is_primary, note, added_at
                 FROM topic_projects
                 ORDER BY is_primary DESC, added_at ASC",
            )?;
            let bindings = bindings_stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?;
            for row in bindings {
                let (topic_id_str, project_id_str, is_primary, note, added_at) = row?;
                if let Some(&idx) = idx_by_topic.get(&topic_id_str) {
                    out[idx].projects.push(TopicProjectBinding {
                        topic_id: TopicId::new(topic_id_str),
                        project_id: ProjectId::new(project_id_str),
                        is_primary,
                        note,
                        added_at: IsoDateTime::new(added_at),
                    });
                }
            }
        }
        Ok(out)
    }

    pub fn get_topic_shell(conn: &Connection, topic_id: &TopicId) -> Result<Option<TopicShell>> {
        let Some(mut topic) = query_row_cached(
            conn,
            "SELECT id, slug, title, brief_md, brief_revision, lead_thread_id,
                    lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                    max_auto_turns_per_human_turn, default_model_selection_json,
                    status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             FROM topics WHERE id = ?1",
            [topic_id.as_str()],
            map_topic_row,
        )
        .optional()
        .context("failed to query topic shell")?
        else {
            return Ok(None);
        };
        topic.projects = Self::list_topic_projects(conn, &topic.id)?;
        Ok(Some(topic))
    }

    pub fn get_topic_by_slug(conn: &Connection, slug: &str) -> Result<Option<TopicShell>> {
        let Some(mut topic) = query_row_cached(
            conn,
            "SELECT id, slug, title, brief_md, brief_revision, lead_thread_id,
                    lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                    max_auto_turns_per_human_turn, default_model_selection_json,
                    status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             FROM topics WHERE slug = ?1",
            [slug],
            map_topic_row,
        )
        .optional()
        .context("failed to query topic by slug")?
        else {
            return Ok(None);
        };
        topic.projects = Self::list_topic_projects(conn, &topic.id)?;
        Ok(Some(topic))
    }

    /// Resolves the effective user `ProjectId` for a thread:
    /// - Regular / Worker / attached threads return `thread.project_id`.
    /// - Topic Lead threads return the Topic's bound primary project (or first bound project
    ///   when no primary is set), or `None` when the Topic has 0 bound projects.
    pub fn resolve_effective_project_id(
        conn: &Connection,
        thread: &ThreadShell,
    ) -> Result<Option<ProjectId>> {
        if let Some(topic) = Self::get_topic_by_lead_thread_id(conn, &thread.id)? {
            if let Some(primary) = topic.projects.iter().find(|b| b.is_primary) {
                return Ok(Some(primary.project_id.clone()));
            }
            if let Some(first) = topic.projects.first() {
                return Ok(Some(first.project_id.clone()));
            }
            return Ok(None);
        }
        Ok(thread.project_id.clone())
    }

    /// Resolves the effective user `ProjectShell` for a thread via
    /// [`Self::resolve_effective_project_id`].
    pub fn resolve_effective_project(
        conn: &Connection,
        thread: &ThreadShell,
    ) -> Result<Option<ProjectShell>> {
        let Some(pid) = Self::resolve_effective_project_id(conn, thread)? else {
            return Ok(None);
        };
        Self::get_project_shell(conn, &pid)
    }

    pub fn get_topic_by_lead_thread_id(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Option<TopicShell>> {
        let Some(mut topic) = query_row_cached(
            conn,
            "SELECT id, slug, title, brief_md, brief_revision, lead_thread_id,
                    lead_mode, strict_enforcement, worker_runtime_ceiling, automation_paused,
                    max_auto_turns_per_human_turn, default_model_selection_json,
                    status, revision, created_at, updated_at, archived_at, automation_pause_reason,
                    auto_dream_enabled, last_dream_at, last_dream_run_ordinal, dream_state
             FROM topics WHERE lead_thread_id = ?1",
            [thread_id.as_str()],
            map_topic_row,
        )
        .optional()
        .context("failed to query topic by lead thread id")?
        else {
            return Ok(None);
        };
        topic.projects = Self::list_topic_projects(conn, &topic.id)?;
        Ok(Some(topic))
    }

    pub fn get_topic_detail(conn: &Connection, topic_id: &TopicId) -> Result<Option<TopicDetail>> {
        let Some(topic) = Self::get_topic_shell(conn, topic_id)? else {
            return Ok(None);
        };
        let memory_entries = Self::list_topic_memory_entries(conn, topic_id, true)?;
        let memory_candidates = Self::list_topic_memory_candidates(conn, topic_id, true)?;
        Ok(Some(TopicDetail {
            memory_promotion_ids: conn.prepare_cached(
                "SELECT e.id FROM topic_memory_promotions p JOIN topic_memory_entries e
                 ON e.id = p.entry_id AND e.revision = p.revision
                 WHERE e.topic_id = ?1 AND NOT p.dismissed"
            )?.query_map([topic_id.as_str()], |row| Ok(TopicMemoryEntryId::new(row.get::<_, String>(0)?)))?
              .collect::<rusqlite::Result<_>>()?,
            memory_injection_counts: Default::default(),
            candidate_groups: Self::candidate_groups(conn, &topic.lead_thread_id)?,
            topic,
            memory_entries,
            memory_candidates,
        }))
    }

    /// Overview-only aggregate. Avoid scanning prior task contexts on each Lead turn.
    pub fn load_memory_injection_counts(conn: &Connection, detail: &mut TopicDetail) -> Result<()> {
        detail.memory_injection_counts = Self::memory_injection_counts(conn, &detail.topic.lead_thread_id)?;
        Ok(())
    }

    pub(crate) fn memory_injection_counts(conn: &Connection, lead: &ThreadId) -> Result<std::collections::BTreeMap<TopicMemoryEntryId, u64>> {
        // One stored context per task. Reassembly replaces it, so retries cannot inflate usage.
        let mut counts = conn.prepare_cached(
            "SELECT item.value ->> 'entryId', count(*)
             FROM delegated_task_contexts d, json_each(d.context_json, '$.constraints') item
             WHERE d.parent_thread_id = ?1 AND item.value ->> 'injected'
             GROUP BY item.value ->> 'entryId'",
        )?;
        Ok(counts
            .query_map([lead.as_str()], |row| {
                Ok((TopicMemoryEntryId::new(row.get::<_, String>(0)?), row.get::<_, u64>(1)?))
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn list_topic_projects(
        conn: &Connection,
        topic_id: &TopicId,
    ) -> Result<Vec<TopicProjectBinding>> {
        let mut stmt = conn.prepare_cached(
            "SELECT topic_id, project_id, is_primary, note, added_at
             FROM topic_projects
             WHERE topic_id = ?1
             ORDER BY is_primary DESC, added_at ASC",
        )?;
        let rows = stmt.query_map([topic_id.as_str()], |row| {
            Ok(TopicProjectBinding {
                topic_id: TopicId::new(row.get::<_, String>(0)?),
                project_id: ProjectId::new(row.get::<_, String>(1)?),
                is_primary: row.get::<_, i64>(2)? != 0,
                note: row.get(3)?,
                added_at: IsoDateTime::new(row.get::<_, String>(4)?),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_topics_for_project(
        conn: &Connection,
        project_id: &ProjectId,
    ) -> Result<Vec<(TopicId, String)>> {
        let mut stmt = conn.prepare_cached(
            "SELECT t.id, t.title
             FROM topic_projects tp
             JOIN topics t ON t.id = tp.topic_id
             WHERE tp.project_id = ?1
             ORDER BY t.updated_at DESC",
        )?;
        let rows = stmt.query_map([project_id.as_str()], |row| {
            Ok((TopicId::new(row.get::<_, String>(0)?), row.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_topic_project(
        tx: &Transaction<'_>,
        binding: &TopicProjectBinding,
    ) -> Result<()> {
        if binding.is_primary {
            execute_cached(
                tx,
                "UPDATE topic_projects SET is_primary = 0 WHERE topic_id = ?1 AND project_id != ?2 AND is_primary = 1",
                params![binding.topic_id.as_str(), binding.project_id.as_str()],
            )?;
        }
        execute_cached(
            tx,
            "INSERT INTO topic_projects (topic_id, project_id, is_primary, note, added_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(topic_id, project_id) DO UPDATE SET
                is_primary = excluded.is_primary,
                note = excluded.note",
            params![
                binding.topic_id.as_str(),
                binding.project_id.as_str(),
                if binding.is_primary { 1i64 } else { 0i64 },
                binding.note,
                binding.added_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn delete_topic_project(
        tx: &Transaction<'_>,
        topic_id: &TopicId,
        project_id: &ProjectId,
    ) -> Result<()> {
        execute_cached(
            tx,
            "DELETE FROM topic_projects WHERE topic_id = ?1 AND project_id = ?2",
            params![topic_id.as_str(), project_id.as_str()],
        )?;
        Ok(())
    }

    pub fn has_active_topic_workers_in_project(
        conn: &Connection,
        lead_thread_id: &ThreadId,
        project_id: &ProjectId,
    ) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1
             FROM delegated_tasks dt
             JOIN threads t ON t.id = dt.child_thread_id
             WHERE dt.parent_thread_id = ?1
               AND t.project_id = ?2
               AND (
                   dt.status IN ('queued', 'running')
                   OR dt.work_state IN ('working', 'waiting_for_children')
                   OR t.status IN ('running', 'waiting_approval')
               )
             LIMIT 1",
            params![lead_thread_id.as_str(), project_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(found.is_some())
    }

    pub fn is_thread_member_of_topic(
        conn: &Connection,
        thread_id: &ThreadId,
        topic_id: &TopicId,
    ) -> Result<bool> {
        let found: Option<i64> = query_row_cached(
            conn,
            "SELECT 1
             FROM topics tp
             WHERE tp.id = ?2
               AND (
                   tp.lead_thread_id = ?1
                   OR EXISTS (SELECT 1 FROM threads t WHERE t.id = ?1 AND t.attached_topic_id = ?2)
                   OR EXISTS (
                       SELECT 1 FROM delegated_tasks dt
                       WHERE dt.parent_thread_id = tp.lead_thread_id AND dt.child_thread_id = ?1
                   )
               )
             LIMIT 1",
            params![thread_id.as_str(), topic_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
        Ok(found.is_some())
    }

    pub fn list_topic_memory_entries(
        conn: &Connection,
        topic_id: &TopicId,
        include_superseded: bool,
    ) -> Result<Vec<TopicMemoryEntry>> {
        let sql = if include_superseded {
            "SELECT id, topic_id, slug, kind, content, status, locked, author, revision,
                    source_anchors_json, event_date, review_after, created_at, updated_at, project_id, summary, injection_scope
             FROM topic_memory_entries
             WHERE topic_id = ?1
             ORDER BY locked DESC, status ASC, updated_at DESC"
        } else {
            "SELECT id, topic_id, slug, kind, content, status, locked, author, revision,
                    source_anchors_json, event_date, review_after, created_at, updated_at, project_id, summary, injection_scope
             FROM topic_memory_entries
             WHERE topic_id = ?1 AND status = 'active'
             ORDER BY locked DESC, updated_at DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([topic_id.as_str()], map_topic_memory_entry_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_topic_memory_entry(
        conn: &Connection,
        entry_id: &TopicMemoryEntryId,
    ) -> Result<Option<TopicMemoryEntry>> {
        query_row_cached(
            conn,
            "SELECT id, topic_id, slug, kind, content, status, locked, author, revision,
                    source_anchors_json, event_date, review_after, created_at, updated_at, project_id, summary, injection_scope
             FROM topic_memory_entries WHERE id = ?1",
            [entry_id.as_str()],
            map_topic_memory_entry_row,
        )
        .optional()
        .context("failed to query topic memory entry")
    }

    pub fn get_topic_memory_entry_by_slug(
        conn: &Connection,
        topic_id: &TopicId,
        slug: &str,
    ) -> Result<Option<TopicMemoryEntry>> {
        query_row_cached(
            conn,
            "SELECT id, topic_id, slug, kind, content, status, locked, author, revision,
                    source_anchors_json, event_date, review_after, created_at, updated_at, project_id, summary, injection_scope
             FROM topic_memory_entries WHERE topic_id = ?1 AND slug = ?2",
            params![topic_id.as_str(), slug],
            map_topic_memory_entry_row,
        )
        .optional()
        .context("failed to query topic memory entry by slug")
    }

    pub fn upsert_topic_memory_entry(
        tx: &Transaction<'_>,
        entry: &TopicMemoryEntry,
    ) -> Result<()> {
        let anchors_json = serde_json::to_string(&entry.source_anchors)?;
        execute_cached(
            tx,
            "INSERT INTO topic_memory_entries (
                id, topic_id, slug, kind, content, status, locked, author, revision,
                source_anchors_json, event_date, review_after, created_at, updated_at, project_id, summary, injection_scope
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                content = excluded.content,
                summary = excluded.summary,
                injection_scope = excluded.injection_scope,
                status = excluded.status,
                locked = excluded.locked,
                author = excluded.author,
                revision = excluded.revision,
                source_anchors_json = excluded.source_anchors_json,
                event_date = excluded.event_date,
                review_after = excluded.review_after,
                project_id = excluded.project_id,
                updated_at = excluded.updated_at",
            params![
                entry.id.as_str(),
                entry.topic_id.as_str(),
                entry.slug,
                entry.kind.as_str(),
                entry.content,
                entry.status.as_str(),
                if entry.locked { 1i64 } else { 0i64 },
                entry.author.as_str(),
                entry.revision as i64,
                anchors_json,
                entry.event_date,
                entry.review_after,
                entry.created_at.as_str(),
                entry.updated_at.as_str(),
                entry.project_id.as_ref().map(ProjectId::as_str),
                entry.summary,
                enum_to_str(&entry.injection_scope)?,
            ],
        )?;
        Ok(())
    }

    pub fn insert_topic_memory_history(
        tx: &Transaction<'_>,
        history: &TopicMemoryHistoryRecord,
    ) -> Result<()> {
        let snapshot_json = serde_json::to_string(&history.snapshot)?;
        execute_cached(
            tx,
            "INSERT INTO topic_memory_history (
                id, entry_id, revision, topic_revision, action, snapshot_json, author, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                history.id.as_str(),
                history.entry_id.as_str(),
                history.revision as i64,
                history.topic_revision as i64,
                history.action.as_str(),
                snapshot_json,
                history.author.as_str(),
                history.created_at.as_str(),
            ],
        )?;
        Ok(())
    }

    pub fn list_topic_memory_history(
        conn: &Connection,
        entry_id: &TopicMemoryEntryId,
    ) -> Result<Vec<TopicMemoryHistoryRecord>> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, entry_id, revision, topic_revision, action, snapshot_json, author, created_at
             FROM topic_memory_history
             WHERE entry_id = ?1
             ORDER BY revision ASC",
        )?;
        let rows = stmt.query_map([entry_id.as_str()], map_topic_memory_history_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_topic_memory_candidates(
        conn: &Connection,
        topic_id: &TopicId,
        pending_only: bool,
    ) -> Result<Vec<TopicMemoryCandidate>> {
        let sql = if pending_only {
            "SELECT candidate_id, topic_id, source_thread_id, source_message_id, slug, kind, content,
                    project_id, source_anchors_json, existing_entry_id, expected_revision,
                    existing_content, existing_kind, existing_locked, status, created_at, updated_at, summary, injection_scope
             FROM topic_memory_candidates
             WHERE topic_id = ?1 AND status = 'pending'
             ORDER BY created_at DESC"
        } else {
            "SELECT candidate_id, topic_id, source_thread_id, source_message_id, slug, kind, content,
                    project_id, source_anchors_json, existing_entry_id, expected_revision,
                    existing_content, existing_kind, existing_locked, status, created_at, updated_at, summary, injection_scope
             FROM topic_memory_candidates
             WHERE topic_id = ?1
             ORDER BY created_at DESC"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([topic_id.as_str()], map_topic_memory_candidate_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_topic_memory_candidate(
        conn: &Connection,
        candidate_id: &TopicMemoryCandidateId,
    ) -> Result<Option<TopicMemoryCandidate>> {
        query_row_cached(
            conn,
            "SELECT candidate_id, topic_id, source_thread_id, source_message_id, slug, kind, content,
                    project_id, source_anchors_json, existing_entry_id, expected_revision,
                    existing_content, existing_kind, existing_locked, status, created_at, updated_at, summary, injection_scope
             FROM topic_memory_candidates
             WHERE candidate_id = ?1",
            [candidate_id.as_str()],
            map_topic_memory_candidate_row,
        )
        .optional()
        .context("failed to query topic memory candidate")
    }

    pub fn upsert_topic_memory_candidate(
        tx: &Transaction<'_>,
        candidate: &TopicMemoryCandidate,
    ) -> Result<()> {
        let anchors_json = serde_json::to_string(&candidate.source_anchors)?;
        execute_cached(
            tx,
            "INSERT INTO topic_memory_candidates (
                candidate_id, topic_id, source_thread_id, source_message_id, slug, kind, content,
                project_id, source_anchors_json, existing_entry_id, expected_revision,
                existing_content, existing_kind, existing_locked, status, created_at, updated_at, summary, injection_scope
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(candidate_id) DO UPDATE SET
                slug = excluded.slug,
                kind = excluded.kind,
                content = excluded.content,
                summary = excluded.summary,
                injection_scope = excluded.injection_scope,
                project_id = excluded.project_id,
                source_anchors_json = excluded.source_anchors_json,
                existing_entry_id = excluded.existing_entry_id,
                expected_revision = excluded.expected_revision,
                existing_content = excluded.existing_content,
                existing_kind = excluded.existing_kind,
                existing_locked = excluded.existing_locked,
                status = excluded.status,
                updated_at = excluded.updated_at",
            params![
                candidate.candidate_id.as_str(),
                candidate.topic_id.as_str(),
                candidate.source_thread_id.as_str(),
                candidate.source_message_id,
                candidate.slug,
                candidate.kind.as_str(),
                candidate.content,
                candidate.project_id.as_ref().map(ProjectId::as_str),
                anchors_json,
                candidate.existing_entry_id.as_ref().map(TopicMemoryEntryId::as_str),
                candidate.expected_revision.map(|r| r as i64),
                candidate.existing_content,
                candidate.existing_kind.map(TopicMemoryKind::as_str),
                if candidate.existing_locked { 1i64 } else { 0i64 },
                candidate.status.as_str(),
                candidate.created_at.as_str(),
                candidate.updated_at.as_str(),
                candidate.summary,
                enum_to_str(&candidate.injection_scope)?,
            ],
        )?;
        Ok(())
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
            query_row_cached(
                conn,
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM events
                 WHERE aggregate_kind = 'thread' AND stream_id = ?1
                   AND sequence > ?2 AND sequence <= ?3",
                params![tid.as_str(), after_seq as i64, through_seq as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
        } else if shell_only {
            query_row_cached(
                conn,
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
                 FROM events
                 WHERE sequence > ?1 AND sequence <= ?2
                   AND event_type IN ('projectUpserted', 'projectDeleted', 'threadCreated', 'threadUpdated', 'threadDeleted', 'topicCreated', 'topicUpdated', 'topicProjectLinked', 'topicProjectUnlinked', 'topicThreadAttachmentChanged', 'topicMemoryCandidateChanged')",
                params![after_seq as i64, through_seq as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
        } else {
            query_row_cached(
                conn,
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
        let mut stmt = conn.prepare_cached(
            "SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, payload_json, command_id, occurred_at
             FROM events
             WHERE sequence > ?1 AND sequence <= ?2
               AND event_type IN ('projectUpserted', 'projectDeleted', 'threadCreated', 'threadUpdated', 'threadDeleted', 'topicCreated', 'topicUpdated', 'topicProjectLinked', 'topicProjectUnlinked', 'topicThreadAttachmentChanged', 'topicMemoryCandidateChanged')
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
            let mut stmt = conn.prepare_cached(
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
            let mut stmt = conn.prepare_cached(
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
        Self::enqueue_outbox_effect_at(tx, effect_id, command_id, thread_id, effect, now, now)
    }

    pub fn enqueue_outbox_effect_at(
        tx: &Transaction<'_>,
        effect_id: &str,
        command_id: &CommandId,
        thread_id: &ThreadId,
        effect: &OutboxEffect,
        available_at: &IsoDateTime,
        now: &IsoDateTime,
    ) -> Result<()> {
        let lane = enum_to_str(&effect.lane())?;
        let effect_type = outbox_effect_type(effect);
        let payload_json = serde_json::to_string(effect)?;
        execute_cached(
            tx,
            "INSERT INTO effect_outbox (
                effect_id, command_id, thread_id, lane, effect_type, payload_json,
                status, attempt_count, available_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', 0, ?7, ?8, ?8)",
            params![
                effect_id,
                command_id.as_str(),
                thread_id.as_str(),
                lane,
                effect_type,
                payload_json,
                available_at.as_str(),
                now.as_str(),
            ],
        )?;
        Ok(())
    }

    pub(crate) fn next_outbox_deadline(
        conn: &Connection,
        lane: EffectLane,
        after: &IsoDateTime,
    ) -> Result<Option<chrono::DateTime<chrono::Utc>>> {
        let next: Option<String> = query_row_cached(
            conn,
            "SELECT MIN(available_at) FROM effect_outbox
             WHERE lane = ?1 AND status = 'pending' AND available_at > ?2",
            params![enum_to_str(&lane)?, after.as_str()],
            |row| row.get(0),
        )?;
        Ok(next.map(|at| at.parse()).transpose()?)
    }

    pub fn claim_next_outbox_effect(
        tx: &Transaction<'_>,
        lane: EffectLane,
        worker_id: &str,
        busy_threads: &[ThreadId],
        now: &IsoDateTime,
    ) -> Result<Option<StoredOutboxEffect>> {
        let lane_str = enum_to_str(&lane)?;
        let mut stmt = tx.prepare_cached(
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
            if busy_threads.contains(&eff.thread_id) {
                continue;
            }
            if lane == EffectLane::TurnStart && Self::has_pending_layerfs_capture(tx, &eff.thread_id)? {
                continue;
            }
            chosen = Some(eff);
            break;
        }
        drop(stmt);

        let Some(mut eff) = chosen else {
            return Ok(None);
        };
        let next_attempt = eff.attempt_count + 1;
        execute_cached(
            tx,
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
        execute_cached(
            tx,
            "UPDATE effect_outbox
             SET status = ?1, completed_at = ?2, updated_at = ?2, last_error = ?3
             WHERE effect_id = ?4",
            params![status, now.as_str(), error, effect_id],
        )?;
        if succeeded {
            execute_cached(tx, "DELETE FROM pending_import_items WHERE effect_id=?1", [effect_id])?;
        }
        Ok(())
    }

    pub fn latest_assistant_text_for_run(
        conn: &Connection,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<Option<String>> {
        let mut stmt = conn.prepare_cached(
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

    pub fn get_thread_pull_request(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
    ) -> Result<Option<ThreadPullRequestLink>> {
        let host_norm = host.trim().to_ascii_lowercase();
        let repo_norm = repository.trim();
        let row = conn
            .query_row(
                "SELECT thread_id, host, repository, number, url, source, linked_at,
                        snapshot_json, watch_json, ended_watch_json
                 FROM thread_pull_requests
                 WHERE thread_id = ?1
                   AND LOWER(host) = ?2
                   AND LOWER(repository) = LOWER(?3)
                   AND number = ?4",
                params![thread_id.as_str(), host_norm, repo_norm, number as i64],
                map_thread_pull_request_row,
            )
            .optional()?;
        Ok(row)
    }

    /// Inserts or updates a linked PR row on a thread.
    /// Returns `(link, already_linked)`. When inserting fresh or reviving a `stack-dismissed`
    /// tombstone, `already_linked` is `false`.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_thread_pull_request(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
        url: &str,
        source: PullRequestLinkSource,
        linked_at: &IsoDateTime,
        snapshot: Option<&PullRequestInfo>,
    ) -> Result<(ThreadPullRequestLink, bool)> {
        let host_norm = host.trim().to_ascii_lowercase();
        let repo_norm = repository.trim();
        let snapshot_json = snapshot.map(serde_json::to_string).transpose()?;

        if let Some(existing) =
            Self::get_thread_pull_request(conn, thread_id, &host_norm, repo_norm, number)?
        {
            let already_linked = existing.source != PullRequestLinkSource::StackDismissed;
            let next_source = if !already_linked {
                source
            } else {
                existing.source
            };
            let next_linked_at = if !already_linked {
                linked_at.as_str()
            } else {
                existing.linked_at.as_str()
            };
            let next_snapshot_json = snapshot_json.as_deref();
            conn.execute(
                "UPDATE thread_pull_requests
                 SET url = ?5,
                     source = ?6,
                     linked_at = ?7,
                     snapshot_json = COALESCE(?8, snapshot_json)
                 WHERE thread_id = ?1
                   AND host = ?2
                   AND repository = ?3
                   AND number = ?4",
                params![
                    thread_id.as_str(),
                    existing.host,
                    existing.repository,
                    number as i64,
                    url.trim(),
                    next_source.as_str(),
                    next_linked_at,
                    next_snapshot_json,
                ],
            )?;
            let updated = Self::get_thread_pull_request(
                conn,
                thread_id,
                &existing.host,
                &existing.repository,
                number,
            )?
            .context("updated thread_pull_requests row missing")?;
            return Ok((updated, already_linked));
        }

        conn.execute(
            "INSERT INTO thread_pull_requests (
                thread_id, host, repository, number, url, source, linked_at,
                snapshot_json, watch_json, ended_watch_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
            params![
                thread_id.as_str(),
                host_norm,
                repo_norm,
                number as i64,
                url.trim(),
                source.as_str(),
                linked_at.as_str(),
                snapshot_json,
            ],
        )?;
        let created = Self::get_thread_pull_request(conn, thread_id, &host_norm, repo_norm, number)?
            .context("inserted thread_pull_requests row missing")?;
        Ok((created, false))
    }

    /// Unlinks a PR from a thread. Stack-sourced links are tombstoned as `stack-dismissed`
    /// so stack sync does not re-link them; all other sources are deleted.
    /// Returns `true` if a visible link was removed or tombstoned.
    pub fn unlink_thread_pull_request(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
    ) -> Result<bool> {
        let Some(existing) =
            Self::get_thread_pull_request(conn, thread_id, host, repository, number)?
        else {
            return Ok(false);
        };
        if existing.source == PullRequestLinkSource::StackDismissed {
            return Ok(false);
        }
        if existing.source == PullRequestLinkSource::Stack {
            conn.execute(
                "UPDATE thread_pull_requests
                 SET source = 'stack-dismissed',
                     watch_json = NULL
                 WHERE thread_id = ?1
                   AND host = ?2
                   AND repository = ?3
                   AND number = ?4",
                params![
                    thread_id.as_str(),
                    existing.host,
                    existing.repository,
                    number as i64,
                ],
            )?;
        } else {
            conn.execute(
                "DELETE FROM thread_pull_requests
                 WHERE thread_id = ?1
                   AND host = ?2
                   AND repository = ?3
                   AND number = ?4",
                params![
                    thread_id.as_str(),
                    existing.host,
                    existing.repository,
                    number as i64,
                ],
            )?;
        }
        Ok(true)
    }

    /// Unlinks all visible PRs on `thread_id` whose known snapshot state is in `states`.
    /// PRs without a snapshot stay linked. `Draft` matches `Open` when `states` includes `Open`.
    pub fn unlink_thread_pull_requests_by_states(
        conn: &Connection,
        thread_id: &ThreadId,
        states: &[PullRequestState],
    ) -> Result<Vec<ThreadPullRequestLink>> {
        if states.is_empty() {
            return Ok(Vec::new());
        }
        let all = Self::list_thread_pull_requests(conn, thread_id, None)?;
        let mut unlinked = Vec::new();
        for link in all {
            let Some(ref snap) = link.snapshot else {
                continue;
            };
            if pr_state_matches_filter(snap.state, states)
                && Self::unlink_thread_pull_request(
                    conn,
                    thread_id,
                    &link.host,
                    &link.repository,
                    link.number,
                )?
            {
                unlinked.push(link);
            }
        }
        Ok(unlinked)
    }

    /// Lists visible (non-dismissed) linked PRs for a thread, optionally filtered by state.
    /// An empty `states` slice applies no filter. Unknown snapshots default to `Open`.
    pub fn list_thread_pull_requests(
        conn: &Connection,
        thread_id: &ThreadId,
        states: Option<&[PullRequestState]>,
    ) -> Result<Vec<ThreadPullRequestLink>> {
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, host, repository, number, url, source, linked_at,
                    snapshot_json, watch_json, ended_watch_json
             FROM thread_pull_requests
             WHERE thread_id = ?1
               AND source != 'stack-dismissed'
             ORDER BY linked_at ASC, host ASC, repository ASC, number ASC",
        )?;
        let rows = stmt
            .query_map([thread_id.as_str()], map_thread_pull_request_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let Some(filter) = states.filter(|s| !s.is_empty()) else {
            return Ok(rows);
        };
        Ok(rows
            .into_iter()
            .filter(|link| {
                let state = link
                    .snapshot
                    .as_ref()
                    .map(|snap| snap.state)
                    .unwrap_or(PullRequestState::Open);
                pr_state_matches_filter(state, filter)
            })
            .collect())
    }

    pub fn list_thread_issues(
        conn: &Connection,
        thread_id: &ThreadId,
    ) -> Result<Vec<ThreadIssueLink>> {
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, forge, host, repository, number, url, display_key,
                    title, state, source, linked_at
             FROM thread_issues
             WHERE thread_id = ?1
             ORDER BY linked_at DESC, host ASC, repository ASC, number ASC",
        )?;
        let rows = stmt
            .query_map([thread_id.as_str()], map_thread_issue_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_thread_issue(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
    ) -> Result<Option<ThreadIssueLink>> {
        let host_norm = host.trim().to_ascii_lowercase();
        let repo_norm = repository.trim();
        let row = conn
            .query_row(
                "SELECT thread_id, forge, host, repository, number, url, display_key,
                        title, state, source, linked_at
                 FROM thread_issues
                 WHERE thread_id = ?1
                   AND lower(host) = ?2
                   AND lower(repository) = lower(?3)
                   AND number = ?4",
                params![thread_id.as_str(), host_norm, repo_norm, number as i64],
                map_thread_issue_row,
            )
            .optional()
            .context("failed to query thread issue link")?;
        Ok(row)
    }

    /// Idempotently links an issue to a thread. Returns `(link, already_linked)`.
    /// When already linked, refreshes canonical metadata (`url`, `display_key`, `title`, `state`)
    /// while preserving the original `source` and `linked_at`.
    pub fn link_thread_issue(
        conn: &Connection,
        link: &ThreadIssueLink,
    ) -> Result<(ThreadIssueLink, bool)> {
        let host_norm = link.host.trim().to_ascii_lowercase();
        let repo_norm = link.repository.trim();
        let forge_str = enum_to_str(&link.forge)?;

        if let Some(existing) =
            Self::get_thread_issue(conn, &link.thread_id, &host_norm, repo_norm, link.number)?
        {
            conn.execute(
                "UPDATE thread_issues
                 SET forge = ?5,
                     url = ?6,
                     display_key = ?7,
                     title = ?8,
                     state = ?9
                 WHERE thread_id = ?1
                   AND host = ?2
                   AND repository = ?3
                   AND number = ?4",
                params![
                    link.thread_id.as_str(),
                    existing.host,
                    existing.repository,
                    link.number as i64,
                    forge_str,
                    link.url.trim(),
                    link.display_key.trim(),
                    link.title.trim(),
                    link.state.as_str(),
                ],
            )?;
            let updated = Self::get_thread_issue(
                conn,
                &link.thread_id,
                &existing.host,
                &existing.repository,
                link.number,
            )?
            .context("updated thread_issues row missing")?;
            return Ok((updated, true));
        }

        conn.execute(
            "INSERT INTO thread_issues (
                thread_id, forge, host, repository, number, url, display_key,
                title, state, source, linked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                link.thread_id.as_str(),
                forge_str,
                host_norm,
                repo_norm,
                link.number as i64,
                link.url.trim(),
                link.display_key.trim(),
                link.title.trim(),
                link.state.as_str(),
                link.source.as_str(),
                link.linked_at.as_str(),
            ],
        )?;
        let created =
            Self::get_thread_issue(conn, &link.thread_id, &host_norm, repo_norm, link.number)?
                .context("inserted thread_issues row missing")?;
        Ok((created, false))
    }

    /// Unlinks an issue from a thread. Returns `true` if a link was removed.
    pub fn unlink_thread_issue(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
    ) -> Result<bool> {
        let Some(existing) =
            Self::get_thread_issue(conn, thread_id, host, repository, number)?
        else {
            return Ok(false);
        };
        let deleted = conn.execute(
            "DELETE FROM thread_issues
             WHERE thread_id = ?1
               AND host = ?2
               AND repository = ?3
               AND number = ?4",
            params![
                thread_id.as_str(),
                existing.host,
                existing.repository,
                number as i64,
            ],
        )?;
        Ok(deleted > 0)
    }

    fn hydrate_thread_issues(conn: &Connection, threads: &mut [ThreadShell]) -> Result<()> {
        if threads.is_empty() {
            return Ok(());
        }
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, forge, host, repository, number, url, display_key,
                    title, state, source, linked_at
             FROM thread_issues
             ORDER BY linked_at DESC, host ASC, repository ASC, number ASC",
        )?;
        let rows = stmt
            .query_map([], map_thread_issue_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if rows.is_empty() {
            return Ok(());
        }
        let mut by_thread: std::collections::HashMap<ThreadId, Vec<ThreadIssueLink>> =
            std::collections::HashMap::new();
        for issue in rows {
            by_thread
                .entry(issue.thread_id.clone())
                .or_default()
                .push(issue);
        }
        for thread in threads {
            if let Some(issues) = by_thread.remove(&thread.id) {
                thread.issues = issues;
            }
        }
        Ok(())
    }

    fn hydrate_thread_pull_requests(conn: &Connection, threads: &mut [ThreadShell]) -> Result<()> {
        if threads.is_empty() {
            return Ok(());
        }
        let mut stmt = conn.prepare_cached(
            "SELECT thread_id, host, repository, number, url, source, linked_at,
                    snapshot_json, watch_json, ended_watch_json
             FROM thread_pull_requests
             WHERE source != 'stack-dismissed'
             ORDER BY linked_at ASC, host ASC, repository ASC, number ASC",
        )?;
        let rows = stmt
            .query_map([], map_thread_pull_request_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if rows.is_empty() {
            return Ok(());
        }
        let mut by_thread: std::collections::HashMap<ThreadId, Vec<ThreadPullRequestLink>> =
            std::collections::HashMap::new();
        for link in rows {
            by_thread
                .entry(link.thread_id.clone())
                .or_default()
                .push(link);
        }
        for thread in threads {
            if let Some(links) = by_thread.remove(&thread.id) {
                thread.pull_requests = links;
            }
        }
        Ok(())
    }

    fn hydrate_thread_activities(conn: &Connection, threads: &mut [ThreadShell]) -> Result<()> {
        crate::activity::derive_threads_active_activities(conn, threads)
    }

    /// Lists `(host, repository, number, InboxLinkedThread)` across all unarchived threads
    /// with linked pull requests (excluding dismissed stack links).
    pub fn list_all_thread_pull_request_links(
        conn: &Connection,
    ) -> Result<Vec<(String, String, u64, InboxLinkedThread)>> {
        let mut stmt = conn.prepare_cached(
            "SELECT p.host, p.repository, p.number, t.id, t.title, t.status
             FROM thread_pull_requests p
             INNER JOIN threads t ON t.id = p.thread_id
             WHERE p.source != 'stack-dismissed'
               AND t.archived_at IS NULL
             ORDER BY t.updated_at DESC, t.id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let host: String = row.get(0)?;
                let repository: String = row.get(1)?;
                let number: i64 = row.get(2)?;
                let thread_id = ThreadId::new(row.get::<_, String>(3)?);
                let title: String = row.get(4)?;
                let status: ThreadStatus =
                    enum_from_str(&row.get::<_, String>(5)?).map_err(from_sql_err)?;
                Ok((
                    host,
                    repository,
                    number.max(0) as u64,
                    InboxLinkedThread {
                        thread_id,
                        title,
                        status,
                    },
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Lists `(host, repository, number, InboxLinkedThread)` across all unarchived threads
    /// with linked issues.
    pub fn list_all_thread_issue_links(
        conn: &Connection,
    ) -> Result<Vec<(String, String, u64, InboxLinkedThread)>> {
        let mut stmt = conn.prepare_cached(
            "SELECT i.host, i.repository, i.number, t.id, t.title, t.status
             FROM thread_issues i
             INNER JOIN threads t ON t.id = i.thread_id
             WHERE t.archived_at IS NULL
             ORDER BY t.updated_at DESC, t.id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let host: String = row.get(0)?;
                let repository: String = row.get(1)?;
                let number: i64 = row.get(2)?;
                let thread_id = ThreadId::new(row.get::<_, String>(3)?);
                let title: String = row.get(4)?;
                let status: ThreadStatus =
                    enum_from_str(&row.get::<_, String>(5)?).map_err(from_sql_err)?;
                Ok((
                    host,
                    repository,
                    number.max(0) as u64,
                    InboxLinkedThread {
                        thread_id,
                        title,
                        status,
                    },
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Lists all active watched PRs belonging to unarchived, unsettled threads.
    pub fn list_active_watched_pull_requests(
        conn: &Connection,
    ) -> Result<Vec<ThreadPullRequestLink>> {
        let mut stmt = conn.prepare_cached(
            "SELECT p.thread_id, p.host, p.repository, p.number, p.url, p.source, p.linked_at,
                    p.snapshot_json, p.watch_json, p.ended_watch_json
             FROM thread_pull_requests p
             INNER JOIN threads t ON t.id = p.thread_id
             LEFT JOIN thread_settlements s ON s.thread_id = p.thread_id
             WHERE p.watch_json IS NOT NULL
               AND p.source != 'stack-dismissed'
               AND t.archived_at IS NULL
               AND coalesce(s.settled_override, 'active') != 'settled'
             ORDER BY p.linked_at ASC, p.host ASC, p.repository ASC, p.number ASC",
        )?;
        let rows = stmt
            .query_map([], map_thread_pull_request_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Returns `true` if the thread exists and is neither archived nor settled.
    pub fn is_thread_watch_eligible(conn: &Connection, thread_id: &ThreadId) -> Result<bool> {
        let eligible: Option<i64> = conn
            .query_row(
                "SELECT 1
                 FROM threads t
                 LEFT JOIN thread_settlements s ON s.thread_id = t.id
                 WHERE t.id = ?1
                   AND t.archived_at IS NULL
                   AND coalesce(s.settled_override, 'active') != 'settled'",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        Ok(eligible.is_some())
    }

    /// Updates watch state for a linked PR.
    /// `ended_watch`: `None` preserves existing `ended_watch_json`; `Some(value)` overwrites it.
    /// `snapshot`: `None` preserves existing `snapshot_json`; `Some(value)` overwrites it.
    #[allow(clippy::too_many_arguments)]
    pub fn update_thread_pull_request_watch(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
        watch: Option<&ThreadPullRequestWatch>,
        ended_watch: Option<Option<&ThreadPullRequestWatch>>,
        snapshot: Option<&PullRequestInfo>,
    ) -> Result<bool> {
        let Some(existing) =
            Self::get_thread_pull_request(conn, thread_id, host, repository, number)?
        else {
            return Ok(false);
        };
        let watch_json = watch.map(serde_json::to_string).transpose()?;
        let snapshot_json = snapshot.map(serde_json::to_string).transpose()?;
        let changed = match ended_watch {
            Some(new_ended) => {
                let ended_json = new_ended.map(serde_json::to_string).transpose()?;
                conn.execute(
                    "UPDATE thread_pull_requests
                     SET watch_json = ?5,
                         ended_watch_json = ?6,
                         snapshot_json = COALESCE(?7, snapshot_json)
                     WHERE thread_id = ?1
                       AND host = ?2
                       AND repository = ?3
                       AND number = ?4",
                    params![
                        thread_id.as_str(),
                        existing.host,
                        existing.repository,
                        number as i64,
                        watch_json,
                        ended_json,
                        snapshot_json,
                    ],
                )?
            }
            None => conn.execute(
                "UPDATE thread_pull_requests
                 SET watch_json = ?5,
                     snapshot_json = COALESCE(?6, snapshot_json)
                 WHERE thread_id = ?1
                   AND host = ?2
                   AND repository = ?3
                   AND number = ?4",
                params![
                    thread_id.as_str(),
                    existing.host,
                    existing.repository,
                    number as i64,
                    watch_json,
                    snapshot_json,
                ],
            )?,
        };
        Ok(changed > 0)
    }

    /// Updates the stored snapshot (and optionally URL) for a linked PR if it exists.
    pub fn update_thread_pull_request_snapshot(
        conn: &Connection,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
        snapshot: &PullRequestInfo,
    ) -> Result<bool> {
        let Some(existing) =
            Self::get_thread_pull_request(conn, thread_id, host, repository, number)?
        else {
            return Ok(false);
        };
        let snapshot_json = serde_json::to_string(snapshot)?;
        let changed = conn.execute(
            "UPDATE thread_pull_requests
             SET snapshot_json = ?5,
                 url = CASE WHEN ?6 != '' THEN ?6 ELSE url END
             WHERE thread_id = ?1
               AND host = ?2
               AND repository = ?3
               AND number = ?4",
            params![
                thread_id.as_str(),
                existing.host,
                existing.repository,
                number as i64,
                snapshot_json,
                snapshot.url.trim(),
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn query_usage_summary(
        conn: &Connection,
        days: Option<u32>,
        project_id: Option<&ProjectId>,
        provider_instance_id: Option<&ProviderInstanceId>,
    ) -> Result<UsageSummaryResponse> {
        use std::collections::{BTreeMap, HashMap};

        let date_range = usage_date_range(days);

        let mut sql = String::from(
            "SELECT r.thread_id,
                    t.project_id,
                    p.title,
                    r.provider_instance_id,
                    r.model_selection_json,
                    r.usage_json,
                    COALESCE(NULLIF(r.completed_at, ''), NULLIF(r.started_at, ''), r.requested_at)
             FROM runs r
             INNER JOIN threads t ON t.id = r.thread_id
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE r.usage_json IS NOT NULL
               AND trim(r.usage_json) != ''",
        );
        let mut bound: Vec<String> = Vec::new();
        if let Some(pid) = project_id {
            bound.push(pid.as_str().to_owned());
            sql.push_str(&format!(" AND t.project_id = ?{}", bound.len()));
        }
        if let Some(inst) = provider_instance_id {
            bound.push(inst.as_str().to_owned());
            sql.push_str(&format!(" AND r.provider_instance_id = ?{}", bound.len()));
        }

        if let Some((cutoff, today)) = &date_range {
            // A local calendar day can differ from UTC by one day. Index the
            // date prefix, then let chrono resolve offsets and non-ISO dates.
            // Separate seeks keep SQLite from scanning the whole index for OR.
            let day = "date(substr(COALESCE(NULLIF(r.completed_at, ''), NULLIF(r.started_at, ''), r.requested_at), 1, 10) || 'T00:00:00')";
            sql = format!(
                "{sql} AND {day} BETWEEN date(?, '-1 day') AND date(?, '+1 day')
                 UNION ALL {sql} AND {day} IS NULL"
            );
            bound.extend([cutoff.clone(), today.clone()]);
        }

        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?;

        let mut total_acc = UsageBucketAcc::new();
        let mut daily_map: BTreeMap<String, UsageBucketAcc> = BTreeMap::new();
        let mut model_map: HashMap<(String, String), UsageBucketAcc> = HashMap::new();
        let mut project_map: HashMap<String, (String, UsageBucketAcc)> = HashMap::new();

        for row in rows {
            let (thread_id, proj_id, proj_name, inst_id, model_json, usage_json, event_at) = row?;
            let Ok(usage) = serde_json::from_str::<TokenUsage>(&usage_json) else {
                continue;
            };
            let date = parse_usage_utc_date(&event_at);
            if !date_in_usage_range(date.as_deref(), date_range.as_ref()) {
                continue;
            }
            let effective_total = effective_usage_total(&usage);
            let model_id = parse_usage_model_id(&model_json);

            total_acc.record(&thread_id, &usage, effective_total);
            daily_map
                .entry(date.unwrap_or_else(|| "unknown".to_owned()))
                .or_insert_with(UsageBucketAcc::new)
                .record(&thread_id, &usage, effective_total);
            model_map
                .entry((inst_id, model_id))
                .or_insert_with(UsageBucketAcc::new)
                .record(&thread_id, &usage, effective_total);
            if let (Some(pid), Some(name)) = (proj_id, proj_name) {
                project_map
                    .entry(pid)
                    .or_insert_with(|| (name, UsageBucketAcc::new()))
                    .1
                    .record(&thread_id, &usage, effective_total);
            }
        }

        let daily = daily_map
            .into_iter()
            .map(|(date, acc)| UsageDailyBucket {
                date,
                totals: acc.finish(),
            })
            .collect();

        let by_model = finalize_usage_model_buckets(model_map);

        let mut by_project: Vec<UsageProjectBucket> = project_map
            .into_iter()
            .map(|(proj_id, (project_name, acc))| UsageProjectBucket {
                project_id: ProjectId::new(proj_id),
                project_name,
                totals: acc.finish(),
            })
            .collect();
        by_project.sort_by(|a, b| {
            b.totals
                .total_tokens
                .cmp(&a.totals.total_tokens)
                .then_with(|| a.project_name.cmp(&b.project_name))
                .then_with(|| a.project_id.as_str().cmp(b.project_id.as_str()))
        });

        Ok(UsageSummaryResponse {
            days,
            totals: total_acc.finish(),
            daily,
            by_model,
            by_project,
        })
    }

    /// Aggregates token usage for a Topic's Lead thread (including unbound Lead runs)
    /// and its local unarchived direct subagent Worker threads (matching All Topics scope;
    /// plain forks and archived Workers are excluded).
    pub fn query_topic_usage_summary(
        conn: &Connection,
        topic_id: &TopicId,
        days: Option<u32>,
    ) -> Result<Option<TopicUsageSummaryResponse>> {
        use std::collections::HashMap;

        let Some(topic) = Self::get_topic_shell(conn, topic_id)? else {
            return Ok(None);
        };
        let lead_id = topic.lead_thread_id.as_str();
        let date_range = usage_date_range(days);

        let (worker_count, archived_worker_count): (i64, i64) = conn.query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0)
             FROM threads
             WHERE parent_thread_id = ?1
               AND relationship_to_parent = 'subagent'
               AND id != ?1",
            [lead_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;

        let mut remote_stmt = conn.prepare(
            "SELECT COALESCE(NULLIF(updated_at, ''), created_at)
             FROM remote_delegations
             WHERE parent_thread_id = ?1",
        )?;
        let remote_rows = remote_stmt.query_map([lead_id], |row| row.get::<_, String>(0))?;
        let mut remote_delegation_count: u64 = 0;
        for row in remote_rows {
            let event_at = row?;
            if !date_in_usage_range(
                parse_usage_utc_date(&event_at).as_deref(),
                date_range.as_ref(),
            ) {
                continue;
            }
            remote_delegation_count = remote_delegation_count.saturating_add(1);
        }

        let mut stmt = conn.prepare(
            "SELECT r.thread_id,
                    r.status,
                    r.created_by,
                    r.provider_instance_id,
                    r.model_selection_json,
                    r.usage_json,
                    COALESCE(NULLIF(r.completed_at, ''), NULLIF(r.started_at, ''), r.requested_at)
             FROM runs r
             INNER JOIN threads t ON t.id = r.thread_id
             WHERE t.id = ?1
                OR (
                    t.parent_thread_id = ?1
                    AND t.relationship_to_parent = 'subagent'
                    AND t.id != ?1
                    AND t.archived_at IS NULL
                )",
        )?;
        let rows = stmt.query_map([lead_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?;

        let mut total_acc = UsageBucketAcc::new();
        let mut lead_acc = UsageBucketAcc::new();
        let mut workers_acc = UsageBucketAcc::new();
        let mut human_acc = UsageBucketAcc::new();
        let mut auto_acc = UsageBucketAcc::new();
        let mut lead_auto_acc = UsageBucketAcc::new();
        let mut unknown_runs = TopicUnknownUsageCounts::default();
        let mut model_map: HashMap<(String, String), UsageBucketAcc> = HashMap::new();

        for row in rows {
            let (thread_id, status, created_by, inst_id, model_json, usage_json, event_at) = row?;
            let date = parse_usage_utc_date(&event_at);
            if !date_in_usage_range(date.as_deref(), date_range.as_ref()) {
                continue;
            }

            let is_lead = thread_id == lead_id;
            let is_human = created_by == "user";

            let parsed_usage = usage_json.as_deref().and_then(parse_token_usage);

            let Some(usage) = parsed_usage else {
                // Only count terminal runs without valid usage as unknown; in-flight runs have not reported yet.
                if matches!(
                    status.as_str(),
                    "completed" | "failed" | "interrupted" | "cancelled"
                ) {
                    unknown_runs.total = unknown_runs.total.saturating_add(1);
                    if is_lead {
                        unknown_runs.lead = unknown_runs.lead.saturating_add(1);
                    } else {
                        unknown_runs.workers = unknown_runs.workers.saturating_add(1);
                    }
                    if is_human {
                        unknown_runs.human = unknown_runs.human.saturating_add(1);
                    } else {
                        unknown_runs.auto = unknown_runs.auto.saturating_add(1);
                        if is_lead {
                            unknown_runs.lead_auto = unknown_runs.lead_auto.saturating_add(1);
                        }
                    }
                }
                continue;
            };

            let effective_total = effective_usage_total(&usage);
            let model_id = parse_usage_model_id(&model_json);

            total_acc.record(&thread_id, &usage, effective_total);
            if is_lead {
                lead_acc.record(&thread_id, &usage, effective_total);
            } else {
                workers_acc.record(&thread_id, &usage, effective_total);
            }
            if is_human {
                human_acc.record(&thread_id, &usage, effective_total);
            } else {
                auto_acc.record(&thread_id, &usage, effective_total);
                if is_lead {
                    lead_auto_acc.record(&thread_id, &usage, effective_total);
                }
            }
            model_map
                .entry((inst_id, model_id))
                .or_insert_with(UsageBucketAcc::new)
                .record(&thread_id, &usage, effective_total);
        }

        let by_model = finalize_usage_model_buckets(model_map);

        Ok(Some(TopicUsageSummaryResponse {
            topic_id: topic.id,
            days,
            includes_archived_workers: false,
            worker_count: worker_count.max(0) as u64,
            archived_worker_count: archived_worker_count.max(0) as u64,
            remote_delegation_count,
            totals: total_acc.finish(),
            lead: lead_acc.finish(),
            workers: workers_acc.finish(),
            human: human_acc.finish(),
            auto: auto_acc.finish(),
            lead_auto: lead_auto_acc.finish(),
            unknown_runs,
            by_model,
        }))
    }
}

struct UsageBucketAcc {
    totals: UsageTotals,
    threads: std::collections::HashSet<String>,
}

impl UsageBucketAcc {
    fn new() -> Self {
        Self {
            totals: UsageTotals::default(),
            threads: std::collections::HashSet::new(),
        }
    }

    fn record(&mut self, thread_id: &str, usage: &TokenUsage, effective_total: u64) {
        self.totals.input_tokens = self.totals.input_tokens.saturating_add(usage.input_tokens);
        self.totals.output_tokens = self.totals.output_tokens.saturating_add(usage.output_tokens);
        self.totals.cache_read_tokens = self
            .totals
            .cache_read_tokens
            .saturating_add(usage.cache_read_tokens);
        self.totals.cache_write_tokens = self
            .totals
            .cache_write_tokens
            .saturating_add(usage.cache_write_tokens);
        self.totals.total_tokens = self.totals.total_tokens.saturating_add(effective_total);
        self.totals.run_count = self.totals.run_count.saturating_add(1);
        self.threads.insert(thread_id.to_owned());
    }

    fn finish(mut self) -> UsageTotals {
        self.totals.thread_count = self.threads.len() as u64;
        self.totals
    }
}

fn usage_date_range(days: Option<u32>) -> Option<(String, String)> {
    days.filter(|d| *d > 0).map(|d| {
        let today = chrono::Utc::now().date_naive();
        let lookback = (d.min(36_500).saturating_sub(1)) as i64;
        let cutoff = today - chrono::Duration::days(lookback);
        (
            cutoff.format("%Y-%m-%d").to_string(),
            today.format("%Y-%m-%d").to_string(),
        )
    })
}

fn date_in_usage_range(date: Option<&str>, range: Option<&(String, String)>) -> bool {
    match range {
        None => true,
        Some((cutoff, today)) => date.is_some_and(|d| d >= cutoff.as_str() && d <= today.as_str()),
    }
}

fn effective_usage_total(usage: &TokenUsage) -> u64 {
    if usage.total_tokens > 0 {
        usage.total_tokens
    } else {
        usage
            .input_tokens
            .saturating_add(usage.output_tokens)
            .saturating_add(usage.cache_read_tokens)
            .saturating_add(usage.cache_write_tokens)
    }
}

fn finalize_usage_model_buckets(
    model_map: std::collections::HashMap<(String, String), UsageBucketAcc>,
) -> Vec<UsageModelBucket> {
    let mut by_model: Vec<UsageModelBucket> = model_map
        .into_iter()
        .map(|((inst_id, model_id), acc)| UsageModelBucket {
            provider_instance_id: ProviderInstanceId::new(inst_id),
            model_id,
            totals: acc.finish(),
        })
        .collect();
    by_model.sort_by(|a, b| {
        b.totals
            .total_tokens
            .cmp(&a.totals.total_tokens)
            .then_with(|| {
                a.provider_instance_id
                    .as_str()
                    .cmp(b.provider_instance_id.as_str())
            })
            .then_with(|| a.model_id.cmp(&b.model_id))
    });
    by_model
}

fn parse_token_usage(raw: &str) -> Option<TokenUsage> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let obj = value.as_object()?;
    const TOKEN_FIELDS: &[&str] = &[
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "totalTokens",
    ];
    if !TOKEN_FIELDS.iter().any(|field| obj.contains_key(*field)) {
        return None;
    }
    serde_json::from_value::<TokenUsage>(value).ok()
}

fn parse_usage_utc_date(timestamp: &str) -> Option<String> {
    let trimmed = timestamp.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&chrono::Utc).format("%Y-%m-%d").to_string());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f") {
        return Some(dt.date().format("%Y-%m-%d").to_string());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
        return Some(dt.date().format("%Y-%m-%d").to_string());
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        return Some(date.format("%Y-%m-%d").to_string());
    }
    None
}

fn parse_usage_model_id(model_selection_json: &str) -> String {
    if let Ok(sel) = serde_json::from_str::<ModelSelection>(model_selection_json)
        && !sel.model.trim().is_empty()
    {
        return sel.model;
    }
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(model_selection_json)
        && let Some(model) = val.get("model").and_then(|v| v.as_str())
        && !model.trim().is_empty()
    {
        return model.to_owned();
    }
    "unknown".to_owned()
}

fn pr_state_matches_filter(state: PullRequestState, filter: &[PullRequestState]) -> bool {
    filter.contains(&state)
        || (state == PullRequestState::Draft && filter.contains(&PullRequestState::Open))
}

fn map_thread_pull_request_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadPullRequestLink> {
    let source_raw: String = row.get(5)?;
    let source = PullRequestLinkSource::parse(&source_raw).ok_or_else(|| {
        from_sql_err(anyhow::anyhow!(
            "invalid thread_pull_requests source `{source_raw}`"
        ))
    })?;
    let snapshot: Option<PullRequestInfo> = row
        .get::<_, Option<String>>(7)?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let watch: Option<ThreadPullRequestWatch> = row
        .get::<_, Option<String>>(8)?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let ended_watch: Option<ThreadPullRequestWatch> = row
        .get::<_, Option<String>>(9)?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    Ok(ThreadPullRequestLink {
        thread_id: ThreadId::new(row.get::<_, String>(0)?),
        host: row.get(1)?,
        repository: row.get(2)?,
        number: row.get::<_, i64>(3)?.max(0) as u64,
        url: row.get(4)?,
        source,
        linked_at: IsoDateTime::new(row.get::<_, String>(6)?),
        snapshot,
        watch,
        ended_watch,
    })
}

fn map_thread_issue_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadIssueLink> {
    let forge_raw: String = row.get(1)?;
    let forge: ForgeKind = enum_from_str(&forge_raw).map_err(from_sql_err)?;
    let state_raw: String = row.get(8)?;
    let state = IssueState::parse(&state_raw).ok_or_else(|| {
        from_sql_err(anyhow::anyhow!(
            "invalid thread_issues state `{state_raw}`"
        ))
    })?;
    let source_raw: String = row.get(9)?;
    let source = IssueLinkSource::parse(&source_raw).ok_or_else(|| {
        from_sql_err(anyhow::anyhow!(
            "invalid thread_issues source `{source_raw}`"
        ))
    })?;
    Ok(ThreadIssueLink {
        thread_id: ThreadId::new(row.get::<_, String>(0)?),
        forge,
        host: row.get(2)?,
        repository: row.get(3)?,
        number: row.get::<_, i64>(4)?.max(0) as u64,
        url: row.get(5)?,
        display_key: row.get(6)?,
        title: row.get(7)?,
        state,
        source,
        linked_at: IsoDateTime::new(row.get::<_, String>(10)?),
    })
}

pub(crate) fn sanitize_layerfs_caller_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    if out.is_empty() {
        "unknown".to_owned()
    } else {
        out
    }
}

pub fn enum_to_str<T: Serialize>(value: &T) -> Result<String> {
    struct StrEnumSerializer;

    #[derive(Debug)]
    struct NotStrError(String);

    impl std::fmt::Display for NotStrError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(&self.0)
        }
    }

    impl std::error::Error for NotStrError {}

    impl serde::ser::Error for NotStrError {
        fn custom<E: std::fmt::Display>(msg: E) -> Self {
            Self(msg.to_string())
        }
    }

    impl serde::Serializer for StrEnumSerializer {
        type Ok = String;
        type Error = NotStrError;
        type SerializeSeq = serde::ser::Impossible<String, NotStrError>;
        type SerializeTuple = serde::ser::Impossible<String, NotStrError>;
        type SerializeTupleStruct = serde::ser::Impossible<String, NotStrError>;
        type SerializeTupleVariant = serde::ser::Impossible<String, NotStrError>;
        type SerializeMap = serde::ser::Impossible<String, NotStrError>;
        type SerializeStruct = serde::ser::Impossible<String, NotStrError>;
        type SerializeStructVariant = serde::ser::Impossible<String, NotStrError>;

        fn serialize_bool(self, v: bool) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_i8(self, v: i8) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_i16(self, v: i16) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_i32(self, v: i32) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_i64(self, v: i64) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_u8(self, v: u8) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_u16(self, v: u16) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_u32(self, v: u32) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_u64(self, v: u64) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_f32(self, v: f32) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_f64(self, v: f64) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_char(self, v: char) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {v}")))
        }
        fn serialize_str(self, v: &str) -> std::result::Result<String, Self::Error> {
            Ok(v.to_owned())
        }
        fn serialize_bytes(self, _v: &[u8]) -> std::result::Result<String, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got bytes".to_owned()))
        }
        fn serialize_none(self) -> std::result::Result<String, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got null".to_owned()))
        }
        fn serialize_some<U: ?Sized + Serialize>(
            self,
            _value: &U,
        ) -> std::result::Result<String, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got option".to_owned()))
        }
        fn serialize_unit(self) -> std::result::Result<String, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got unit".to_owned()))
        }
        fn serialize_unit_struct(self, name: &'static str) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!("expected enum to serialize as string, got {name}")))
        }
        fn serialize_unit_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            variant: &'static str,
        ) -> std::result::Result<String, Self::Error> {
            Ok(variant.to_owned())
        }
        fn serialize_newtype_struct<U: ?Sized + Serialize>(
            self,
            _name: &'static str,
            value: &U,
        ) -> std::result::Result<String, Self::Error> {
            value.serialize(self)
        }
        fn serialize_newtype_variant<U: ?Sized + Serialize>(
            self,
            name: &'static str,
            _variant_index: u32,
            variant: &'static str,
            _value: &U,
        ) -> std::result::Result<String, Self::Error> {
            Err(NotStrError(format!(
                "expected enum to serialize as string, got {name}::{variant}"
            )))
        }
        fn serialize_seq(
            self,
            _len: Option<usize>,
        ) -> std::result::Result<Self::SerializeSeq, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got seq".to_owned()))
        }
        fn serialize_tuple(
            self,
            _len: usize,
        ) -> std::result::Result<Self::SerializeTuple, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got tuple".to_owned()))
        }
        fn serialize_tuple_struct(
            self,
            _name: &'static str,
            _len: usize,
        ) -> std::result::Result<Self::SerializeTupleStruct, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got tuple struct".to_owned()))
        }
        fn serialize_tuple_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            _variant: &'static str,
            _len: usize,
        ) -> std::result::Result<Self::SerializeTupleVariant, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got tuple variant".to_owned()))
        }
        fn serialize_map(
            self,
            _len: Option<usize>,
        ) -> std::result::Result<Self::SerializeMap, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got map".to_owned()))
        }
        fn serialize_struct(
            self,
            _name: &'static str,
            _len: usize,
        ) -> std::result::Result<Self::SerializeStruct, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got struct".to_owned()))
        }
        fn serialize_struct_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            _variant: &'static str,
            _len: usize,
        ) -> std::result::Result<Self::SerializeStructVariant, Self::Error> {
            Err(NotStrError("expected enum to serialize as string, got struct variant".to_owned()))
        }
    }

    value.serialize(StrEnumSerializer).map_err(anyhow::Error::new)
}

pub fn enum_from_str<T: DeserializeOwned>(raw: &str) -> Result<T> {
    use serde::de::IntoDeserializer as _;
    let deserializer: serde::de::value::StrDeserializer<'_, serde::de::value::Error> =
        raw.into_deserializer();
    T::deserialize(deserializer).map_err(anyhow::Error::new)
}

fn from_sql_err(err: anyhow::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, err.into())
}

fn normalize_path_for_overlap(raw: &str) -> std::path::PathBuf {
    use std::path::Component;
    let trimmed = raw.trim();
    let path = std::path::PathBuf::from(trimmed);
    if let Ok(canonical) = std::fs::canonicalize(&path) {
        return canonical;
    }
    // Lexically normalize `.` and `..` first so non-existent intermediate segments never drop `..`.
    let mut lexical = std::path::PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !lexical.pop() {
                    lexical.push(comp.as_os_str());
                }
            }
            other => lexical.push(other.as_os_str()),
        }
    }
    if let Ok(canonical) = std::fs::canonicalize(&lexical) {
        return canonical;
    }
    let mut cur = lexical.as_path();
    let mut tail = Vec::new();
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(canonical_parent) = std::fs::canonicalize(parent) {
            let mut out = canonical_parent;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        cur = parent;
    }
    lexical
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

fn map_topic_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TopicShell> {
    let lead_mode: cgear_contracts::TopicLeadMode =
        enum_from_str(&row.get::<_, String>(6)?).map_err(from_sql_err)?;
    let worker_runtime_ceiling: RuntimeMode =
        enum_from_str(&row.get::<_, String>(8)?).map_err(from_sql_err)?;
    let model_json: Option<String> = row.get(11)?;
    let default_model_selection: Option<ModelSelection> = model_json
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let status: TopicStatus =
        enum_from_str(&row.get::<_, String>(12)?).map_err(from_sql_err)?;
    let archived_at: Option<String> = row.get(16)?;
    let automation_pause_reason = row
        .get::<_, Option<String>>(17)?
        .map(|raw| enum_from_str(&raw))
        .transpose()
        .map_err(from_sql_err)?;
    Ok(TopicShell {
        id: TopicId::new(row.get::<_, String>(0)?),
        slug: row.get(1)?,
        title: row.get(2)?,
        brief_md: row.get(3)?,
        brief_revision: row.get::<_, i64>(4)?.max(1) as u64,
        lead_thread_id: ThreadId::new(row.get::<_, String>(5)?),
        lead_mode,
        strict_enforcement: row.get::<_, i64>(7)? != 0,
        worker_runtime_ceiling,
        automation_paused: row.get::<_, i64>(9)? != 0,
        automation_pause_reason,
        auto_dream_enabled: row.get(18)?,
        last_dream_at: row.get::<_, Option<String>>(19)?.map(IsoDateTime::new),
        last_dream_run_ordinal: row.get(20)?,
        dream_state: row.get::<_, Option<String>>(21)?.map(|s| enum_from_str(&s)).transpose().map_err(from_sql_err)?,
        max_auto_turns_per_human_turn: row.get::<_, i64>(10)?.max(0) as u32,
        default_model_selection,
        status,
        revision: row.get::<_, i64>(13)?.max(1) as u64,
        projects: Vec::new(),
        created_at: IsoDateTime::new(row.get::<_, String>(14)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(15)?),
        archived_at: archived_at.map(IsoDateTime::new),
    })
}

fn map_topic_memory_entry_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TopicMemoryEntry> {
    let kind: TopicMemoryKind =
        enum_from_str(&row.get::<_, String>(3)?).map_err(from_sql_err)?;
    let status: TopicMemoryStatus =
        enum_from_str(&row.get::<_, String>(5)?).map_err(from_sql_err)?;
    let author: TopicMemoryAuthor =
        enum_from_str(&row.get::<_, String>(7)?).map_err(from_sql_err)?;
    let anchors_json: String = row.get(9)?;
    let source_anchors: Vec<TopicMemorySourceAnchor> = serde_json::from_str(&anchors_json)
        .map_err(|e| from_sql_err(e.into()))?;
    Ok(TopicMemoryEntry {
        id: TopicMemoryEntryId::new(row.get::<_, String>(0)?),
        topic_id: TopicId::new(row.get::<_, String>(1)?),
        slug: row.get(2)?,
        kind,
        summary: row.get(15)?,
        injection_scope: enum_from_str(&row.get::<_, String>(16)?).map_err(from_sql_err)?,
        content: row.get(4)?,
        status,
        locked: row.get::<_, i64>(6)? != 0,
        author,
        revision: row.get::<_, i64>(8)?.max(1) as u64,
        source_anchors,
        event_date: row.get(10)?,
        review_after: row.get(11)?,
        created_at: IsoDateTime::new(row.get::<_, String>(12)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(13)?),
        project_id: row.get::<_, Option<String>>(14)?.map(ProjectId::new),
    })
}

fn map_topic_memory_history_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<TopicMemoryHistoryRecord> {
    let action: TopicMemoryHistoryAction =
        enum_from_str(&row.get::<_, String>(4)?).map_err(from_sql_err)?;
    let snapshot: TopicMemoryEntry =
        serde_json::from_str(&row.get::<_, String>(5)?).map_err(|e| from_sql_err(e.into()))?;
    let author: TopicMemoryAuthor =
        enum_from_str(&row.get::<_, String>(6)?).map_err(from_sql_err)?;
    Ok(TopicMemoryHistoryRecord {
        id: TopicMemoryHistoryId::new(row.get::<_, String>(0)?),
        entry_id: TopicMemoryEntryId::new(row.get::<_, String>(1)?),
        revision: row.get::<_, i64>(2)?.max(1) as u64,
        topic_revision: row.get::<_, i64>(3)?.max(1) as u64,
        action,
        snapshot,
        author,
        created_at: IsoDateTime::new(row.get::<_, String>(7)?),
    })
}

fn map_topic_memory_candidate_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<TopicMemoryCandidate> {
    let kind: TopicMemoryKind =
        enum_from_str(&row.get::<_, String>(5)?).map_err(from_sql_err)?;
    let anchors_json: String = row.get(8)?;
    let source_anchors: Vec<TopicMemorySourceAnchor> = serde_json::from_str(&anchors_json)
        .map_err(|e| from_sql_err(e.into()))?;
    let existing_kind_raw: Option<String> = row.get(12)?;
    let existing_kind: Option<TopicMemoryKind> = existing_kind_raw
        .as_deref()
        .map(enum_from_str)
        .transpose()
        .map_err(from_sql_err)?;
    let status: TopicMemoryCandidateStatus =
        enum_from_str(&row.get::<_, String>(14)?).map_err(from_sql_err)?;
    Ok(TopicMemoryCandidate {
        candidate_id: TopicMemoryCandidateId::new(row.get::<_, String>(0)?),
        topic_id: TopicId::new(row.get::<_, String>(1)?),
        source_thread_id: ThreadId::new(row.get::<_, String>(2)?),
        source_message_id: row.get(3)?,
        slug: row.get(4)?,
        kind,
        summary: row.get(17)?,
        injection_scope: enum_from_str(&row.get::<_, String>(18)?).map_err(from_sql_err)?,
        content: row.get(6)?,
        project_id: row.get::<_, Option<String>>(7)?.map(ProjectId::new),
        source_anchors,
        existing_entry_id: row.get::<_, Option<String>>(9)?.map(TopicMemoryEntryId::new),
        expected_revision: row.get::<_, Option<i64>>(10)?.map(|r| r.max(1) as u64),
        existing_content: row.get(11)?,
        existing_kind,
        existing_locked: row.get::<_, i64>(13)? != 0,
        status,
        created_at: IsoDateTime::new(row.get::<_, String>(15)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(16)?),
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
    let limit_recovery_json: Option<String> = row.get(29)?;
    let limit_recovery: Option<LimitRecoveryState> = limit_recovery_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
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

    let settled_override = row
        .get::<_, Option<String>>(30)?
        .as_deref()
        .map(enum_from_str)
        .transpose()
        .map_err(from_sql_err)?;
    let settled_at = row.get::<_, Option<String>>(31)?.map(IsoDateTime::new);
    let unsettled_at = row.get::<_, Option<String>>(32)?.map(IsoDateTime::new);
    let snoozed_until = row.get::<_, Option<String>>(33)?.map(IsoDateTime::new);
    let last_visited_at = row.get::<_, Option<String>>(34)?.map(IsoDateTime::new);
    let unread_override = row.get::<_, i64>(35)? != 0;
    let tags_json: String = row.get(36)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    let group_json: Option<String> = row.get(37)?;
    let group: Option<ThreadGroup> = group_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|e| from_sql_err(e.into()))?;
    let side_chat = row.get::<_, i64>(38)? != 0;
    let side_chat_context_thread_id = row.get::<_, Option<String>>(39)?.map(ThreadId::new);
    let forked_from_thread_id = row.get::<_, Option<String>>(40)?.map(ThreadId::new);
    let forked_from_run_id = row.get::<_, Option<String>>(41)?.map(RunId::new);
    let session_epoch = row.get::<_, i64>(42)?.max(1) as u64;
    let attached_topic_id = row.get::<_, Option<String>>(43)?.map(TopicId::new);
    let context_policy: ThreadContextPolicy =
        enum_from_str(&row.get::<_, String>(44)?).map_err(from_sql_err)?;
    let last_activity_at = row.get::<_, Option<String>>(45)?.map(IsoDateTime::new);

    Ok(ThreadShell {
        id: ThreadId::new(row.get::<_, String>(0)?),
        project_id: row.get::<_, Option<String>>(1)?.map(ProjectId::new),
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
            side_chat_context_thread_id,
        },
        forked_from_thread_id,
        forked_from_run_id,
        status,
        active_activity: None,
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
        settled_override,
        settled_at,
        unsettled_at,
        snoozed_until,
        last_visited_at,
        last_activity_at,
        unread_override,
        tags,
        group,
        workspace,
        link_origin,
        handoff,
        goal,
        side_chat,
        queue_held,
        limit_recovery,
        issues: Vec::new(),
        pull_requests: Vec::new(),
        session_epoch,
        attached_topic_id,
        context_policy,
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
        layerfs_commit_id: row.get(8)?,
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
    let follows_thread_selection: bool = row.get::<_, i64>(19)? != 0;
    let output_schema_json: Option<String> = row.get(20)?;
    let output_schema = output_schema_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| from_sql_err(error.into()))?;
    let structured_output_json: Option<String> = row.get(21)?;
    let structured_output = structured_output_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| from_sql_err(error.into()))?;
    let fresh_context = row.get::<_, i64>(22)? != 0;
    let delegation_grant_json: Option<String> = row.get(23)?;
    let delegation_grant: Option<DelegationGrant> = delegation_grant_json
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| from_sql_err(error.into()))?;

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
        follows_thread_selection,
        fresh_context,
        output_schema,
        structured_output,
        delegation_grant,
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
        completion_delivery: row.get::<_, Option<String>>(23)?.as_deref()
            .map(serde_json::from_str).transpose().map_err(|e| from_sql_err(e.into()))?,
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
        acceptance: row.get::<_, Option<String>>(24)?.as_deref()
            .map(serde_json::from_str).transpose().map_err(|e| from_sql_err(e.into()))?,
        review_target: row.get::<_, Option<String>>(25)?.as_deref()
            .map(serde_json::from_str).transpose().map_err(|e| from_sql_err(e.into()))?,
        created_at: IsoDateTime::new(row.get::<_, String>(18)?),
        updated_at: IsoDateTime::new(row.get::<_, String>(19)?),
        completed_at: completed_at.map(IsoDateTime::new),
        preset: row.get::<_, Option<String>>(22)?.as_deref()
            .map(serde_json::from_str::<Box<cgear_contracts::DelegatedTaskPreset>>).transpose()
            .map_err(|e| from_sql_err(e.into()))?,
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
    let lead_gating_raw: Option<String> = row.get(14)?;
    let lead_gating: Option<cgear_contracts::LeadGatingPolicy> = lead_gating_raw
        .as_deref()
        .map(enum_from_str)
        .transpose()
        .map_err(from_sql_err)?;
    Ok(ProviderSessionRecord {
        session_id: SessionId::new(row.get::<_, String>(0)?),
        thread_id: ThreadId::new(row.get::<_, String>(1)?),
        session_epoch: row.get::<_, i64>(13)?.max(1) as u64,
        provider_instance_id: ProviderInstanceId::new(row.get::<_, String>(2)?),
        driver,
        native_thread_id: row.get(4)?,
        status: row.get(5)?,
        runtime_mode,
        interaction_mode,
        model_selection,
        cwd,
        lead_gating,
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
    query_row_cached(
        conn,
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
        let mut stmt = conn.prepare_cached(
            "SELECT id, run_id, ordinal, payload_json FROM turn_items
             WHERE thread_id = ?1 AND ordinal < ?2
             ORDER BY ordinal DESC LIMIT ?3",
        )?;
        for row in stmt.query_map(params![thread_id.as_str(), ord, fetch_limit], map_row)? {
            out.push(row?);
        }
    } else {
        let mut stmt = conn.prepare_cached(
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
    let found: Option<i64> = query_row_cached(
        conn,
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
        TurnItem::SecretRequest {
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
            "secret_request",
            created_at,
            resolved_at.as_ref().unwrap_or(created_at),
        ),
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
        OrchestrationEvent::TopicCreated { .. } => "topicCreated",
        OrchestrationEvent::TopicUpdated { .. } => "topicUpdated",
        OrchestrationEvent::TopicProjectLinked { .. } => "topicProjectLinked",
        OrchestrationEvent::TopicProjectUnlinked { .. } => "topicProjectUnlinked",
        OrchestrationEvent::TopicMemoryChanged { .. } => "topicMemoryChanged",
        OrchestrationEvent::TopicMemoryCandidateChanged { .. } => "topicMemoryCandidateChanged",
        OrchestrationEvent::TopicThreadAttachmentChanged { .. } => "topicThreadAttachmentChanged",
        OrchestrationEvent::DelegationContextUpdated { .. } => "delegationContextUpdated",
    }
}

pub fn outbox_effect_type(effect: &OutboxEffect) -> &'static str {
    match effect {
        OutboxEffect::StartTurn { .. } => "startTurn",
        OutboxEffect::SteerTurn { .. } => "steerTurn",
        OutboxEffect::InterruptTurn { .. } => "interruptTurn",
        OutboxEffect::RespondRuntimeRequest { .. } => "respondRuntimeRequest",
        OutboxEffect::CloseSession { .. } => "closeSession",
        OutboxEffect::ForceStopSession { .. } => "forceStopSession",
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
            let mut thread = thread.clone();
            if thread.status != ThreadStatus::Running {
                thread.active_activity = None;
            }
            Some(cgear_contracts::ShellStreamMessage::ThreadUpserted { seq, thread })
        }
        OrchestrationEvent::ThreadDeleted { thread_id } => {
            Some(cgear_contracts::ShellStreamMessage::ThreadRemoved {
                seq,
                thread_id: thread_id.clone(),
            })
        }
        OrchestrationEvent::TopicCreated { topic }
        | OrchestrationEvent::TopicUpdated { topic }
        | OrchestrationEvent::TopicProjectLinked { topic, .. }
        | OrchestrationEvent::TopicProjectUnlinked { topic, .. } => {
            Some(cgear_contracts::ShellStreamMessage::TopicUpserted {
                seq,
                topic: topic.clone(),
            })
        }
        OrchestrationEvent::TopicMemoryCandidateChanged { candidate, .. } => {
            Some(cgear_contracts::ShellStreamMessage::TopicMemoryCandidateUpdated {
                seq,
                candidate: candidate.clone(),
            })
        }
        _ => None,
    }
}

pub const TOOL_CALL_COMPACT_THRESHOLD_BYTES: usize = 2_048;
const TOOL_CALL_SUMMARY_STRING_MAX_CHARS: usize = 256;
const TOOL_CALL_SUMMARY_KEYS: &[&str] = &[
    "path",
    "Path",
    "filePath",
    "file_path",
    "target_file",
    "filename",
    "file",
    "command",
    "CommandLine",
    "cmd",
    "script",
    "toolSummary",
    "query",
    "Query",
    "url",
    "pattern",
    "title",
    "name",
    "description",
    "cwd",
    "action",
    "Action",
    "method",
    "target",
    "Target",
];

fn is_html_preview_token(raw: &str) -> bool {
    let lowered = raw.trim().to_ascii_lowercase();
    if lowered == "html_render" || lowered == "html_preview" {
        return true;
    }
    lowered.ends_with("_html_render")
        || lowered.ends_with("_html_preview")
        || lowered.ends_with(":html_render")
        || lowered.ends_with(":html_preview")
        || lowered.ends_with(".html_render")
        || lowered.ends_with(".html_preview")
        || lowered.ends_with("/html_render")
        || lowered.ends_with("/html_preview")
}

fn is_inline_preview_tool(tool_name: &str, input: &serde_json::Value) -> bool {
    if is_html_preview_token(tool_name) {
        return true;
    }
    let lowered = tool_name.trim().to_ascii_lowercase();
    if lowered == "tool_call"
        || lowered.ends_with("__tool_call")
        || lowered.ends_with(":tool_call")
    {
        if let Some(wrapped) = input
            .as_object()
            .and_then(|obj| obj.get("name").or_else(|| obj.get("toolName")))
            .and_then(serde_json::Value::as_str)
        {
            return is_html_preview_token(wrapped);
        }
    }
    false
}

/// Compacts large terminal `TurnItem::ToolCall` entries for thread snapshot and history pages.
///
/// Leaves non-`ToolCall` items, pending/in-progress tool calls, inline preview tools
/// (`html_render`, `html_preview`, and prefixed variants), and tool calls whose serialized
/// `input` + `output` fits within [`TOOL_CALL_COMPACT_THRESHOLD_BYTES`] untouched.
pub fn compact_tool_call_for_page(item: TurnItem) -> TurnItem {
    let TurnItem::ToolCall {
        id,
        thread_id,
        run_id,
        native_item_id,
        tool_name,
        input,
        output,
        status,
        exit_code,
        details_truncated,
        started_at,
        completed_at,
        updated_at,
    } = item
    else {
        return item;
    };

    if details_truncated
        || matches!(
            status,
            cgear_contracts::ToolCallStatus::Pending
                | cgear_contracts::ToolCallStatus::InProgress
        )
        || is_inline_preview_tool(&tool_name, &input)
    {
        return TurnItem::ToolCall {
            id,
            thread_id,
            run_id,
            native_item_id,
            tool_name,
            input,
            output,
            status,
            exit_code,
            details_truncated,
            started_at,
            completed_at,
            updated_at,
        };
    }

    struct CountingWriter {
        bytes: usize,
        limit: usize,
    }

    impl std::io::Write for CountingWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.bytes = self.bytes.saturating_add(buf.len());
            if self.bytes > self.limit {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "threshold exceeded",
                ));
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let mut counter = CountingWriter {
        bytes: 0,
        limit: TOOL_CALL_COMPACT_THRESHOLD_BYTES,
    };
    let mut exceeded = serde_json::to_writer(&mut counter, &input).is_err()
        && counter.bytes > TOOL_CALL_COMPACT_THRESHOLD_BYTES;
    if !exceeded
        && let Some(out) = output.as_ref()
        && serde_json::to_writer(&mut counter, out).is_err()
        && counter.bytes > TOOL_CALL_COMPACT_THRESHOLD_BYTES
    {
        exceeded = true;
    }
    if !exceeded && counter.bytes <= TOOL_CALL_COMPACT_THRESHOLD_BYTES {
        return TurnItem::ToolCall {
            id,
            thread_id,
            run_id,
            native_item_id,
            tool_name,
            input,
            output,
            status,
            exit_code,
            details_truncated: false,
            started_at,
            completed_at,
            updated_at,
        };
    }

    let mut compact_input = serde_json::Map::new();
    if let Some(obj) = input.as_object() {
        for &key in TOOL_CALL_SUMMARY_KEYS {
            if let Some(val) = obj.get(key) {
                match val {
                    serde_json::Value::String(s) => {
                        let capped = if s.chars().count() > TOOL_CALL_SUMMARY_STRING_MAX_CHARS {
                            s.chars()
                                .take(TOOL_CALL_SUMMARY_STRING_MAX_CHARS)
                                .collect::<String>()
                        } else {
                            s.clone()
                        };
                        compact_input.insert(key.to_owned(), serde_json::Value::String(capped));
                    }
                    serde_json::Value::Bool(_)
                    | serde_json::Value::Number(_)
                    | serde_json::Value::Null => {
                        compact_input.insert(key.to_owned(), val.clone());
                    }
                    serde_json::Value::Array(_) | serde_json::Value::Object(_) => {}
                }
            }
        }
    }

    TurnItem::ToolCall {
        id,
        thread_id,
        run_id,
        native_item_id,
        tool_name,
        input: serde_json::Value::Object(compact_input),
        output: None,
        status,
        exit_code,
        details_truncated: true,
        started_at,
        completed_at,
        updated_at,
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
        OrchestrationEvent::DelegationContextUpdated { context } => Some((
            context.child_thread_id.clone(),
            cgear_contracts::ThreadStreamMessage::DelegationContextUpdated {
                seq,
                context: context.clone(),
            },
        )),
        OrchestrationEvent::ProjectUpserted { .. }
        | OrchestrationEvent::ProjectDeleted { .. }
        | OrchestrationEvent::ThreadDeleted { .. }
        | OrchestrationEvent::TopicCreated { .. }
        | OrchestrationEvent::TopicUpdated { .. }
        | OrchestrationEvent::TopicProjectLinked { .. }
        | OrchestrationEvent::TopicProjectUnlinked { .. }
        | OrchestrationEvent::TopicMemoryChanged { .. }
        | OrchestrationEvent::TopicMemoryCandidateChanged { .. }
        | OrchestrationEvent::TopicThreadAttachmentChanged { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::ToolCallStatus;
    use serde_json::json;

    fn sample_tool_call(
        id: &str,
        thread_id: &str,
        tool_name: &str,
        input: serde_json::Value,
        output: Option<serde_json::Value>,
        status: ToolCallStatus,
    ) -> TurnItem {
        let ts = IsoDateTime::new("2026-12-25T00:00:00.000Z");
        TurnItem::ToolCall {
            id: TurnItemId::new(id),
            thread_id: ThreadId::new(thread_id),
            run_id: None,
            native_item_id: None,
            tool_name: tool_name.to_owned(),
            input,
            output,
            status,
            exit_code: Some(0),
            details_truncated: false,
            started_at: Some(ts.clone()),
            completed_at: matches!(
                status,
                ToolCallStatus::Completed
                    | ToolCallStatus::Failed
                    | ToolCallStatus::Declined
                    | ToolCallStatus::Cancelled
            )
            .then(|| ts.clone()),
            updated_at: ts,
        }
    }

    #[test]
    fn compact_tool_call_truncates_large_terminal_calls_and_preserves_summary_keys() {
        let long_path = format!("/workspace/{}.rs", "a".repeat(300));
        let large_output = "line\n".repeat(1_000);
        let item = sample_tool_call(
            "tc-1",
            "t-1",
            "read_file",
            json!({
                "path": long_path,
                "CommandLine": "cargo test --workspace",
                "toolSummary": "Run tests",
                "content": "ignored huge input".repeat(200),
                "nested": { "big": "x".repeat(500) },
                "target": { "nested_obj": true },
            }),
            Some(json!({ "text": large_output })),
            ToolCallStatus::Completed,
        );

        let compacted = compact_tool_call_for_page(item);
        match compacted {
            TurnItem::ToolCall {
                input,
                output,
                details_truncated,
                ..
            } => {
                assert!(details_truncated);
                assert!(output.is_none());
                let obj = input.as_object().expect("input object");
                assert_eq!(obj.get("CommandLine").and_then(|v| v.as_str()), Some("cargo test --workspace"));
                assert_eq!(obj.get("toolSummary").and_then(|v| v.as_str()), Some("Run tests"));
                assert_eq!(
                    obj.get("path").and_then(|v| v.as_str()).map(|s| s.chars().count()),
                    Some(TOOL_CALL_SUMMARY_STRING_MAX_CHARS)
                );
                assert!(!obj.contains_key("content"));
                assert!(!obj.contains_key("nested"));
                assert!(!obj.contains_key("target"));
            }
            other => panic!("expected ToolCall, got {other:?}"),
        }

        // Failed and cancelled large tool calls are also compacted.
        for status in [ToolCallStatus::Failed, ToolCallStatus::Cancelled, ToolCallStatus::Declined] {
            let item = sample_tool_call(
                "tc-term",
                "t-1",
                "bash",
                json!({ "command": "false" }),
                Some(json!("x".repeat(3_000))),
                status,
            );
            match compact_tool_call_for_page(item) {
                TurnItem::ToolCall {
                    details_truncated,
                    output,
                    ..
                } => {
                    assert!(details_truncated, "status {status:?} should be truncated");
                    assert!(output.is_none());
                }
                _ => panic!("expected ToolCall"),
            }
        }
    }

    #[test]
    fn compact_tool_call_preserves_small_active_preview_and_non_tool_items() {
        let small = sample_tool_call(
            "tc-small",
            "t-1",
            "read_file",
            json!({ "path": "/tmp/a.rs" }),
            Some(json!({ "text": "ok" })),
            ToolCallStatus::Completed,
        );
        assert_eq!(compact_tool_call_for_page(small.clone()), small);

        for status in [ToolCallStatus::Pending, ToolCallStatus::InProgress] {
            let active = sample_tool_call(
                "tc-active",
                "t-1",
                "bash",
                json!({ "command": "cargo build" }),
                Some(json!("x".repeat(4_000))),
                status,
            );
            assert_eq!(compact_tool_call_for_page(active.clone()), active);
        }

        for name in [
            "html_render",
            "html_preview",
            "mcp__cgear__html_render",
            "mcp_custom_html_preview",
        ] {
            let preview = sample_tool_call(
                "tc-preview",
                "t-1",
                name,
                json!({ "html": "<div>hello</div>" }),
                Some(json!({ "attachmentId": "att-1", "extra": "x".repeat(4_000) })),
                ToolCallStatus::Completed,
            );
            assert_eq!(
                compact_tool_call_for_page(preview.clone()),
                preview,
                "preview tool {name} must not be truncated"
            );
        }

        let wrapped_preview = sample_tool_call(
            "tc-wrapped",
            "t-1",
            "mcp__cgear__tool_call",
            json!({ "name": "html_render", "arguments": { "html": "<h1>hi</h1>" } }),
            Some(json!("x".repeat(4_000))),
            ToolCallStatus::Completed,
        );
        assert_eq!(
            compact_tool_call_for_page(wrapped_preview.clone()),
            wrapped_preview
        );

        let ts = IsoDateTime::new("2026-12-25T00:00:00.000Z");
        let msg = TurnItem::AssistantMessage {
            id: TurnItemId::new("a-1"),
            thread_id: ThreadId::new("t-1"),
            run_id: None,
            text: "x".repeat(4_000),
            streaming: false,
            created_at: ts.clone(),
            updated_at: ts,
        };
        assert_eq!(compact_tool_call_for_page(msg.clone()), msg);
    }

    #[test]
    fn list_turn_items_with_policy_compacts_before_budget_and_keeps_full_item_in_sqlite() {
        let mut db = crate::persistence::Database::open_in_memory().expect("open db");
        let project_id = ProjectId::new("p-compact");
        let thread_id = ThreadId::new("t-compact");
        let ts = IsoDateTime::new("2026-12-25T00:00:00.000Z");
        let large_output = "o".repeat(5_000);

        db.transaction(|tx| -> Result<()> {
            ProjectionStore::upsert_project(
                tx,
                &ProjectShell {
                    id: project_id.clone(),
                    title: "Compact".to_owned(),
                    workspace_root: "/tmp/compact".to_owned(),
                    default_model_selection: None,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                    archived_at: None,
                },
            )?;
            ProjectionStore::upsert_thread(
                tx,
                &ThreadShell {
                    id: thread_id.clone(),
                    project_id: Some(project_id.clone()),
                    title: "Compact thread".to_owned(),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: ModelSelection {
                        instance_id: ProviderInstanceId::new("pi"),
                        model: "test".to_owned(),
                        options: Vec::new(),
                    },
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    lineage: ThreadLineage::root(thread_id.clone()),
                    forked_from_thread_id: None,
                    forked_from_run_id: None,
                    status: ThreadStatus::Idle,
                    active_activity: None,
                    active_run_id: None,
                    latest_run_id: None,
                    active_provider_thread_id: None,
                    pending_request_count: 0,
                    item_count: 0,
                    last_error: None,
                    latest_message_preview: None,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                    archived_at: None,
                    pinned_at: None,
                    settled_override: None,
                    settled_at: None,
                    unsettled_at: None,
                    snoozed_until: None,
                    last_visited_at: None,
                    last_activity_at: None,
                    unread_override: false,
                    tags: Vec::new(),
                    group: None,
                    workspace: None,
                    link_origin: None,
                    handoff: None,
                    goal: None,
                    side_chat: false,
                    queue_held: false,
                    limit_recovery: None,
                    issues: Vec::new(),
                    pull_requests: Vec::new(),
                    session_epoch: 1,
                    attached_topic_id: None,
                    context_policy: ThreadContextPolicy::Normal,
                },
            )?;
            for i in 1..=3 {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &sample_tool_call(
                        &format!("tc-{i}"),
                        thread_id.as_str(),
                        "bash",
                        json!({ "command": format!("cmd-{i}"), "extra": "e".repeat(1_000) }),
                        Some(json!({ "stdout": large_output })),
                        ToolCallStatus::Completed,
                    ),
                )?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed db");

        // Tight budget would only fit 0-1 uncompacted items, but all 3 compacted items fit easily.
        let policy = ThreadHistoryPagePolicy {
            max_user_turns: 10,
            max_raw_turns: 10,
            max_items: 10,
            max_turn_items: 10,
            max_encoded_bytes: 2_000,
            trim_unmatched_turn: false,
        };
        let page = ProjectionStore::list_turn_items_with_policy(
            db.connection(),
            &thread_id,
            None,
            policy,
        )
        .expect("page");
        assert_eq!(page.items.len(), 3);
        assert!(page.encoded_bytes < 2_000);
        for item in &page.items {
            match item {
                TurnItem::ToolCall {
                    details_truncated,
                    output,
                    input,
                    ..
                } => {
                    assert!(*details_truncated);
                    assert!(output.is_none());
                    assert!(input.get("command").is_some());
                    assert!(input.get("extra").is_none());
                }
                other => panic!("expected ToolCall, got {other:?}"),
            }
        }

        // Single-item read returns the full un-truncated payload from SQLite.
        let full = ProjectionStore::get_turn_item_for_thread(
            db.connection(),
            &thread_id,
            &TurnItemId::new("tc-2"),
        )
        .expect("get_turn_item_for_thread")
        .expect("item exists");
        match full {
            TurnItem::ToolCall {
                details_truncated,
                output,
                input,
                ..
            } => {
                assert!(!details_truncated);
                assert_eq!(
                    output.as_ref().and_then(|v| v.get("stdout")).and_then(|v| v.as_str()),
                    Some(large_output.as_str())
                );
                assert!(input.get("extra").is_some());
            }
            other => panic!("expected ToolCall, got {other:?}"),
        }

        let small = sample_tool_call(
            "tc-small", thread_id.as_str(), "bash", json!({"command": "pwd"}),
            Some(json!("ok")), ToolCallStatus::Completed,
        );
        db.transaction(|tx| ProjectionStore::upsert_turn_item(tx, &small)).unwrap();
        let page = ProjectionStore::list_turn_items_with_policy(
            db.connection(), &thread_id, None, policy,
        ).unwrap();
        assert_eq!(page.items.last(), Some(&small));
    }

    #[test]
    fn parse_token_usage_requires_recognized_field_and_preserves_explicit_zero() {
        assert_eq!(parse_token_usage(""), None);
        assert_eq!(parse_token_usage("{}"), None);
        assert_eq!(parse_token_usage("[]"), None);
        assert_eq!(parse_token_usage(r#"{"bad":1}"#), None);
        assert_eq!(parse_token_usage(r#"{"totalTokens":"oops"}"#), None);
        assert_eq!(parse_token_usage(r#"{"totalTokens":null}"#), None);

        let zero = parse_token_usage(r#"{"totalTokens":0}"#).expect("explicit zero usage");
        assert_eq!(zero, TokenUsage::default());

        let partial = parse_token_usage(r#"{"inputTokens":12,"outputTokens":8}"#).expect("partial");
        assert_eq!(partial.input_tokens, 12);
        assert_eq!(partial.output_tokens, 8);
        assert_eq!(partial.total_tokens, 0);
    }

    #[test]
    fn parse_usage_utc_date_rejects_invalid_or_unparseable_timestamps() {
        assert_eq!(
            parse_usage_utc_date("2026-12-29T01:30:00+08:00").as_deref(),
            Some("2026-12-28")
        );
        assert_eq!(
            parse_usage_utc_date("2026-12-29 10:00:00").as_deref(),
            Some("2026-12-29")
        );
        assert_eq!(
            parse_usage_utc_date("2026-12-29 10:00:00.250").as_deref(),
            Some("2026-12-29")
        );
        assert_eq!(
            parse_usage_utc_date("2026-12-29").as_deref(),
            Some("2026-12-29")
        );
        assert_eq!(parse_usage_utc_date(""), None);
        assert_eq!(parse_usage_utc_date("not-a-date"), None);
        assert_eq!(parse_usage_utc_date("2026-12-2日"), None);
        assert_eq!(parse_usage_utc_date("2026-12-29T25:99:00Z"), None);
        assert_eq!(parse_usage_utc_date("2026-12-29garbage"), None);
        assert_eq!(parse_usage_utc_date("9999-99-99T00:00:00Z"), None);
        assert_eq!(parse_usage_utc_date("2026-02-30T00:00:00Z"), None);
    }

    #[test]
    fn date_in_usage_range_excludes_missing_old_and_future_dates_when_bounded() {
        let range = ("2026-12-23".to_owned(), "2026-12-29".to_owned());
        assert!(date_in_usage_range(Some("2026-12-23"), Some(&range)));
        assert!(date_in_usage_range(Some("2026-12-29"), Some(&range)));
        assert!(!date_in_usage_range(Some("2026-12-22"), Some(&range)));
        assert!(!date_in_usage_range(Some("2026-12-30"), Some(&range)));
        assert!(!date_in_usage_range(None, Some(&range)));
        assert!(date_in_usage_range(Some("2026-12-30"), None));
        assert!(date_in_usage_range(None, None));
    }

    #[test]
    fn sanitize_server_display_name_strips_whitespace_dots_and_local_suffix() {
        assert_eq!(sanitize_server_display_name("studio-box\n"), "studio-box");
        assert_eq!(sanitize_server_display_name("  Tonis-MacBook.local  "), "Tonis-MacBook");
        assert_eq!(sanitize_server_display_name("host.LOCAL."), "host");
        assert_eq!(sanitize_server_display_name("build.corp.example.com"), "build.corp.example.com");
        assert_eq!(sanitize_server_display_name(""), "c-gear");
        assert_eq!(sanitize_server_display_name("   .local.  "), "c-gear");
        assert_eq!(sanitize_server_display_name("服务器.local"), "服务器");
        assert_eq!(sanitize_server_display_name("测试主机"), "测试主机");
    }

    #[test]
    fn default_server_display_name_is_non_empty_and_sanitized() {
        let name = default_server_display_name();
        assert!(!name.is_empty());
        assert_eq!(name, name.trim());
        assert!(!name.to_ascii_lowercase().ends_with(".local"));
    }

    #[test]
    fn set_environment_display_name_updates_name_and_preserves_id() {
        let db = crate::persistence::Database::open_in_memory().expect("open db");
        let initial =
            ProjectionStore::get_or_init_environment_meta(db.connection(), "initial-host")
                .expect("init meta");
        assert_eq!(initial.display_name, "initial-host");

        let renamed =
            ProjectionStore::set_environment_display_name(db.connection(), "  renamed-host  ")
                .expect("rename meta");
        assert_eq!(renamed.environment_id, initial.environment_id);
        assert_eq!(renamed.display_name, "renamed-host");

        let reloaded =
            ProjectionStore::get_or_init_environment_meta(db.connection(), "ignored-default")
                .expect("reload meta");
        assert_eq!(reloaded.environment_id, initial.environment_id);
        assert_eq!(reloaded.display_name, "renamed-host");

        let err = ProjectionStore::set_environment_display_name(db.connection(), "   ")
            .expect_err("blank name rejected");
        assert!(err.to_string().contains("empty"));
    }

    #[test]
    fn compact_tool_call_threshold_boundary_is_exact() {
        let base_input = json!({});
        let base_input_len = serde_json::to_vec(&base_input).unwrap().len();
        // JSON string adds 2 bytes for surrounding quotes.
        let exact_str_len = TOOL_CALL_COMPACT_THRESHOLD_BYTES - base_input_len - 2;

        let exact = sample_tool_call(
            "tc-exact",
            "t-1",
            "read_file",
            base_input.clone(),
            Some(json!("x".repeat(exact_str_len))),
            ToolCallStatus::Completed,
        );
        assert_eq!(compact_tool_call_for_page(exact.clone()), exact);

        let over = sample_tool_call(
            "tc-over",
            "t-1",
            "read_file",
            base_input,
            Some(json!("x".repeat(exact_str_len + 1))),
            ToolCallStatus::Completed,
        );
        match compact_tool_call_for_page(over) {
            TurnItem::ToolCall {
                details_truncated,
                output,
                ..
            } => {
                assert!(details_truncated);
                assert!(output.is_none());
            }
            other => panic!("expected compacted tool call, got {other:?}"),
        }
    }

    #[test]
    fn enum_helpers_round_trip_and_reject_non_strings() {
        let mode = RuntimeMode::ApprovalRequired;
        let encoded = enum_to_str(&mode).expect("encode runtime mode");
        assert_eq!(encoded, "approval-required");
        assert_eq!(enum_from_str::<RuntimeMode>(&encoded).unwrap(), mode);

        let forge = ForgeKind::Forgejo;
        let forge_str = enum_to_str(&forge).expect("encode forge");
        assert_eq!(enum_from_str::<ForgeKind>(&forge_str).unwrap(), forge);

        let kind = AggregateKind::Topic;
        let kind_str = enum_to_str(&kind).expect("encode aggregate kind");
        assert_eq!(enum_from_str::<AggregateKind>(&kind_str).unwrap(), kind);

        let status = ThreadStatus::WaitingApproval;
        let status_str = enum_to_str(&status).expect("encode thread status");
        assert_eq!(status_str, "waiting_approval");
        assert_eq!(enum_from_str::<ThreadStatus>(&status_str).unwrap(), status);

        let reason = cgear_contracts::AutomationPauseReason::AutoTurnBudget;
        let reason_str = enum_to_str(&reason).expect("encode pause reason");
        assert_eq!(
            enum_from_str::<cgear_contracts::AutomationPauseReason>(&reason_str).unwrap(),
            reason
        );

        assert!(enum_to_str(&42i64).is_err());
        assert!(enum_to_str(&true).is_err());
        assert!(enum_to_str(&json!({ "a": 1 })).is_err());
        assert!(enum_from_str::<RuntimeMode>("not-a-valid-mode").is_err());
    }

    #[test]
    fn list_topics_batch_hydrates_bindings_and_snapshot_matches_attention() {
        let mut db = crate::persistence::Database::open_in_memory().expect("open db");
        let ts1 = IsoDateTime::new("2026-12-30T00:00:00.000Z");
        let ts2 = IsoDateTime::new("2026-12-31T00:00:00.000Z");
        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "default".to_owned(),
            options: Vec::new(),
        };
        let make_thread = |id: &str, title: &str, parent: Option<&str>, source_topic: Option<&str>| {
            ThreadShell {
                id: ThreadId::new(id),
                project_id: Some(ProjectId::new("p1")),
                title: title.to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage {
                    parent_thread_id: parent.map(ThreadId::new),
                    relationship_to_parent: parent.map(|_| ThreadRelationship::Subagent),
                    root_thread_id: ThreadId::new(parent.unwrap_or(id)),
                    side_chat_context_thread_id: None,
                },
                forked_from_thread_id: None,
                forked_from_run_id: None,
                status: ThreadStatus::Idle,
                active_run_id: None,
                latest_run_id: None,
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 0,
                last_error: None,
                latest_message_preview: None,
                created_at: ts1.clone(),
                updated_at: ts2.clone(),
                archived_at: None,
                workspace: None,
                link_origin: source_topic.map(|tid| LinkOrigin {
                    source_environment_id: EnvironmentId::new("env-1"),
                    link_id: cgear_contracts::PeerLinkId::new("link-1"),
                    fenced: false,
                    source_topic_id: Some(TopicId::new(tid)),
                }),
                handoff: None,
                pinned_at: None,
                goal: None,
                queue_held: false,
                limit_recovery: None,
                settled_override: None,
                settled_at: None,
                unsettled_at: None,
                snoozed_until: None,
                last_visited_at: None,
                last_activity_at: None,
                unread_override: false,
                tags: Vec::new(),
                group: None,
                side_chat: false,
                session_epoch: 1,
                attached_topic_id: None,
                context_policy: ThreadContextPolicy::Normal,
                issues: Vec::new(),
                pull_requests: Vec::new(),
                active_activity: None,
            }
        };
        let make_topic = |id: &str, lead: &str, status: TopicStatus, paused: bool| TopicShell {
            id: TopicId::new(id),
            slug: id.to_owned(),
            title: format!("Title {id}"),
            brief_md: String::new(),
            brief_revision: 1,
            lead_thread_id: ThreadId::new(lead),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: RuntimeMode::FullAccess,
            auto_dream_enabled: true,
            last_dream_at: None,
            last_dream_run_ordinal: 0,
            dream_state: None,
            automation_paused: paused,
            automation_pause_reason: paused.then_some(cgear_contracts::AutomationPauseReason::Manual),
            max_auto_turns_per_human_turn: 15,
            default_model_selection: None,
            status,
            revision: 1,
            created_at: ts1.clone(),
            updated_at: if id == "top-1" { ts2.clone() } else { ts1.clone() },
            archived_at: (status == TopicStatus::Archived).then(|| ts2.clone()),
            projects: Vec::new(),
        };

        db.transaction(|tx| {
            for pid in ["p1", "p2"] {
                ProjectionStore::upsert_project(
                    tx,
                    &ProjectShell {
                        id: ProjectId::new(pid),
                        title: pid.to_owned(),
                        workspace_root: format!("/tmp/{pid}"),
                        default_model_selection: None,
                        created_at: ts1.clone(),
                        updated_at: ts1.clone(),
                        archived_at: None,
                    },
                )?;
            }
            ProjectionStore::upsert_thread(tx, &make_thread("lead-1", "Lead 1", None, None))?;
            ProjectionStore::upsert_thread(tx, &make_thread("lead-2", "Lead 2", None, None))?;
            ProjectionStore::upsert_thread(tx, &make_thread("lead-3", "Lead 3", None, None))?;
            ProjectionStore::upsert_thread(
                tx,
                &make_thread("worker-origin", "Origin Worker", None, Some("top-1")),
            )?;
            ProjectionStore::upsert_topic(tx, &make_topic("top-1", "lead-1", TopicStatus::Active, true))?;
            ProjectionStore::upsert_topic(tx, &make_topic("top-2", "lead-2", TopicStatus::Active, false))?;
            ProjectionStore::upsert_topic(tx, &make_topic("top-3", "lead-3", TopicStatus::Archived, false))?;

            ProjectionStore::upsert_topic_project(
                tx,
                &TopicProjectBinding {
                    topic_id: TopicId::new("top-1"),
                    project_id: ProjectId::new("p1"),
                    is_primary: false,
                    note: "secondary".to_owned(),
                    added_at: ts1.clone(),
                },
            )?;
            ProjectionStore::upsert_topic_project(
                tx,
                &TopicProjectBinding {
                    topic_id: TopicId::new("top-1"),
                    project_id: ProjectId::new("p2"),
                    is_primary: true,
                    note: "primary".to_owned(),
                    added_at: ts2.clone(),
                },
            )?;
            ProjectionStore::upsert_topic_project(
                tx,
                &TopicProjectBinding {
                    topic_id: TopicId::new("top-3"),
                    project_id: ProjectId::new("p1"),
                    is_primary: true,
                    note: "archived".to_owned(),
                    added_at: ts1.clone(),
                },
            )?;

            ProjectionStore::upsert_runtime_request(
                tx,
                &RuntimeRequest {
                    id: RequestId::new("req-1"),
                    thread_id: ThreadId::new("worker-origin"),
                    run_id: None,
                    turn_item_id: None,
                    native_request_id: None,
                    kind: cgear_contracts::RuntimeRequestKind::Command,
                    status: cgear_contracts::RequestStatus::Pending,
                    tool_name: Some("bash".to_owned()),
                    prompt: Some("Run cargo check?".to_owned()),
                    reason: None,
                    input: Some(json!({ "command": "cargo check" })),
                    questions: Vec::new(),
                    decision: None,
                    feedback: None,
                    answers: None,
                    answered_by: None,
                    created_at: ts1.clone(),
                    resolved_at: None,
                },
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::SecretRequest {
                    id: TurnItemId::new("sec-item-1"),
                    thread_id: ThreadId::new("lead-2"),
                    run_id: None,
                    request_id: "sec-1".to_owned(),
                    label: "API Key".to_owned(),
                    reason: "needed for test".to_owned(),
                    kind: None,
                    delivery: cgear_contracts::SecretDeliveryMode::File,
                    placeholder: None,
                    url: None,
                    fields: Vec::new(),
                    ttl_seconds: 300,
                    status: cgear_contracts::SecretRequestStatus::Pending,
                    created_at: ts2.clone(),
                    resolved_at: None,
                },
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed db");

        let active_topics = ProjectionStore::list_topics(db.connection(), false).expect("active topics");
        assert_eq!(active_topics.len(), 2);
        assert_eq!(active_topics[0].id.as_str(), "top-1");
        assert_eq!(active_topics[0].projects.len(), 2);
        assert!(active_topics[0].projects[0].is_primary);
        assert_eq!(active_topics[0].projects[0].project_id.as_str(), "p2");
        assert_eq!(active_topics[1].id.as_str(), "top-2");
        assert!(active_topics[1].projects.is_empty());

        let all_topics = ProjectionStore::list_topics(db.connection(), true).expect("all topics");
        assert_eq!(all_topics.len(), 3);
        for topic in &all_topics {
            let expected =
                ProjectionStore::list_topic_projects(db.connection(), &topic.id).unwrap();
            assert_eq!(topic.projects, expected);
        }

        let snap = ProjectionStore::get_shell_snapshot(db.connection()).expect("snapshot");
        let direct_attention =
            ProjectionStore::list_pending_attention(db.connection()).expect("attention");
        assert_eq!(snap.pending_attention, direct_attention);
        assert_eq!(snap.pending_attention.len(), 3);
    }

    #[test]
    fn delegated_task_left_joins_hydrate_optional_and_present_records() {
        let mut db = crate::persistence::Database::open_in_memory().expect("open db");
        let ts = IsoDateTime::new("2026-12-31T00:00:00.000Z");
        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "default".to_owned(),
            options: Vec::new(),
        };
        let make_thread = |id: &str, parent: Option<&str>| ThreadShell {
            id: ThreadId::new(id),
            project_id: None,
            title: id.to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lineage: ThreadLineage {
                parent_thread_id: parent.map(ThreadId::new),
                relationship_to_parent: parent.map(|_| ThreadRelationship::Subagent),
                root_thread_id: ThreadId::new(parent.unwrap_or(id)),
                side_chat_context_thread_id: None,
            },
            forked_from_thread_id: None,
            forked_from_run_id: None,
            status: ThreadStatus::Idle,
            active_run_id: None,
            latest_run_id: None,
            active_provider_thread_id: None,
            pending_request_count: 0,
            item_count: 0,
            last_error: None,
            latest_message_preview: None,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            archived_at: None,
            workspace: None,
            link_origin: None,
            handoff: None,
            pinned_at: None,
            goal: None,
            queue_held: false,
            limit_recovery: None,
            settled_override: None,
            settled_at: None,
            unsettled_at: None,
            snoozed_until: None,
            last_visited_at: None,
            last_activity_at: None,
            unread_override: false,
            tags: Vec::new(),
            group: None,
            side_chat: false,
            session_epoch: 1,
            attached_topic_id: None,
            context_policy: ThreadContextPolicy::Normal,
            issues: Vec::new(),
            pull_requests: Vec::new(),
            active_activity: None,
        };
        let make_run = |id: &str, tid: &str| RunRecord {
            id: RunId::new(id),
            thread_id: ThreadId::new(tid),
            ordinal: 1,
            status: RunStatus::Running,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: ts.clone(),
            started_at: Some(ts.clone()),
            completed_at: None,
            error: None,
            attachments: Vec::new(),
            usage: None,
            queue_order: None,
            follows_thread_selection: false,
            output_schema: None,
            structured_output: None,
            fresh_context: false,
            delegation_grant: None,
        };

        let task_plain = DelegatedTaskRecord {
            completion_delivery: None,
            task_id: DelegatedTaskId::new("task-plain"),
            parent_thread_id: ThreadId::new("p"),
            parent_run_id: RunId::new("rp"),
            child_thread_id: ThreadId::new("c1"),
            child_run_id: Some(RunId::new("rc1")),
            title: "Plain".to_owned(),
            role: None,
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            work_state: DelegatedTaskWorkState::Completed,
            status: RunStatus::Completed,
            summary: None,
            has_pending_question: false,
            has_pending_approval: false,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            observed_by_parent_run_id: None,
            notification_disposed_at: None,
            preset: None,
            acceptance: None,
            review_target: None,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            completed_at: Some(ts.clone()),
        };
        let task_rich = DelegatedTaskRecord {
            task_id: DelegatedTaskId::new("task-rich"),
            child_thread_id: ThreadId::new("c2"),
            child_run_id: Some(RunId::new("rc2")),
            title: "Rich".to_owned(),
            completion_delivery: Some(cgear_contracts::CompletionDelivery::Pending),
            acceptance: Some(Box::new(cgear_contracts::DelegatedAcceptance {
                policy: cgear_contracts::DelegatedAcceptancePolicy {
                    acceptor: cgear_contracts::DelegatedAcceptor::User,
                    ..Default::default()
                },
                state: cgear_contracts::DelegatedAcceptanceState::Pending,
                evidence: None,
                decision: None,
                reviewer_task_id: None,
                rework: Some(cgear_contracts::DelegatedReworkState {
                    logical_task_id: DelegatedTaskId::new("logical-1"),
                    attempt: 1,
                    rework_attempts_used: 0,
                    max_rework_attempts: 2,
                    no_progress_streak: 0,
                    stop_reason: None,
                    history: Vec::new(),
                }),
            })),
            review_target: Some(Box::new(cgear_contracts::DelegatedReviewTarget {
                task_id: DelegatedTaskId::new("task-plain"),
                child_run_id: RunId::new("rc1"),
                revision: Some("abc123".to_owned()),
            })),
            ..task_plain.clone()
        };

        db.transaction(|tx| {
            ProjectionStore::upsert_thread(tx, &make_thread("p", None))?;
            ProjectionStore::upsert_thread(tx, &make_thread("c1", Some("p")))?;
            ProjectionStore::upsert_thread(tx, &make_thread("c2", Some("p")))?;
            ProjectionStore::upsert_run(tx, &make_run("rp", "p"))?;
            ProjectionStore::upsert_run(tx, &make_run("rc1", "c1"))?;
            ProjectionStore::upsert_run(tx, &make_run("rc2", "c2"))?;
            ProjectionStore::upsert_delegated_task(tx, &task_plain)?;
            ProjectionStore::upsert_delegated_task(tx, &task_rich)?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed delegated tasks");

        let recent =
            ProjectionStore::list_recent_delegated_tasks(db.connection(), &ThreadId::new("p"), 10)
                .expect("list recent");
        assert_eq!(recent.len(), 2);
        let fetched_plain =
            ProjectionStore::get_delegated_task(db.connection(), &DelegatedTaskId::new("task-plain"))
                .unwrap()
                .unwrap();
        assert!(fetched_plain.completion_delivery.is_none());
        assert!(fetched_plain.acceptance.is_none());
        assert!(fetched_plain.review_target.is_none());

        let fetched_rich =
            ProjectionStore::get_delegated_task(db.connection(), &DelegatedTaskId::new("task-rich"))
                .unwrap()
                .unwrap();
        assert!(fetched_rich.completion_delivery.is_some());
        assert!(fetched_rich.acceptance.is_some());
        assert_eq!(
            fetched_rich.review_target.as_ref().unwrap().revision.as_deref(),
            Some("abc123")
        );

        let chain = ProjectionStore::list_delegated_tasks_in_logical_chain(
            db.connection(),
            &DelegatedTaskId::new("logical-1"),
        )
        .expect("logical chain");
        assert_eq!(chain.len(), 1);
        assert_eq!(chain[0].task_id.as_str(), "task-rich");
        assert!(chain[0].completion_delivery.is_some());
    }

    #[test]
    fn query_plans_use_new_partial_indexes() {
        let db = crate::persistence::Database::open_in_memory().expect("open db");
        let explain = |sql: &str| -> String {
            let mut stmt = db.connection().prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            stmt.query_map([], |row| row.get::<_, String>(3))
                .unwrap()
                .map(|r| r.unwrap())
                .collect::<Vec<_>>()
                .join(" | ")
        };

        for (index, sql) in [
            ("idx_runtime_requests_pending",
             "SELECT id FROM runtime_requests WHERE status = 'pending' ORDER BY created_at"),
            ("idx_turn_items_pending_secret",
             "SELECT i.thread_id FROM turn_items i INDEXED BY idx_turn_items_pending_secret
              JOIN threads t ON t.id = i.thread_id WHERE i.item_type = 'secret_request'
              AND json_extract(i.payload_json, '$.status') = 'pending'
              AND t.archived_at IS NULL ORDER BY i.created_at"),
            ("idx_topic_asks_pending",
             "SELECT id FROM topic_asks WHERE status = 'pending_approval' ORDER BY created_at"),
            ("idx_topic_handoffs_pending",
             "SELECT id FROM topic_handoffs WHERE status = 'pending_approval' ORDER BY created_at"),
            ("idx_remote_delegations_attention",
             "SELECT parent_thread_id, pending_attention_json FROM remote_delegations
              WHERE pending_attention_json IS NOT NULL"),
            ("SEARCH runs USING INDEX idx_runs_usage_time",
             "SELECT usage_json FROM runs WHERE usage_json IS NOT NULL AND trim(usage_json) != ''
              AND date(substr(COALESCE(NULLIF(completed_at, ''), NULLIF(started_at, ''), requested_at), 1, 10) || 'T00:00:00')
              BETWEEN date('2026-12-01', '-1 day') AND date('2026-12-31', '+1 day')"),
        ] {
            let plan = explain(sql);
            assert!(plan.contains(index), "expected {index} in {plan}");
        }

        let active_tool_plan = explain(
            "SELECT thread_id, run_id, payload_json
             FROM turn_items INDEXED BY idx_turn_items_active_tool
             WHERE item_type = 'tool_call'
               AND json_extract(payload_json, '$.status') IN ('inProgress', 'pending')
             ORDER BY thread_id ASC, ordinal DESC",
        );
        assert!(
            active_tool_plan.contains("idx_turn_items_active_tool"),
            "unexpected active tool plan: {active_tool_plan}"
        );

        let child_run_plan = explain(
            "SELECT task_id FROM delegated_tasks WHERE child_run_id = 'r1'",
        );
        assert!(
            child_run_plan.contains("idx_delegated_tasks_child_run"),
            "unexpected child_run plan: {child_run_plan}"
        );

        let outbox_plan = explain(
            "SELECT effect_id FROM effect_outbox
             WHERE lane = 'turnStart' AND status = 'pending' AND available_at <= '2026-12-31T00:00:00Z'
             ORDER BY created_at ASC, rowid ASC",
        );
        assert!(
            outbox_plan.contains("idx_effect_outbox_claim"),
            "unexpected outbox plan: {outbox_plan}"
        );
    }
}
