use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex as StdMutex, RwLock};

use anyhow::{Context, Result};
use cgear_contracts::{
    Actor, AggregateKind, ApprovalDecision, CheckpointRecord, CheckpointStatus, CommandId,
    CommandReceipt, CommandReceiptStatus, CreationSource, CompletionDelivery, DelegatedNotification, DelegatedTaskId, DelegatedTaskRecord,
    DelegatedAcceptor, DelegatedReviewTarget, DelegatedTaskWorkState, DelegatedWakePolicy,
    EnvironmentId, HandoffId, HandoffTransferPayload,
    HandoffWorkspaceSummary, InteractionMode, IsoDateTime, LinkOrigin, ModelSelection,
    NativeForkAtTurnRequest, OrchestrationCommand, OrchestrationEvent, OrchestratorMode, OutboxEffect, PeerLinkId,
    ProjectId, ProjectShell, ProviderEvent, ProviderInstanceId, ProviderRateLimitWindow,
    ProviderRuntimePolicy, RequestId, RequestStatus, RunId, RunRecord, RunStatus, RuntimeMode,
    RuntimeRequest, RuntimeRequestKind, SecretRequestStatus, SessionActivityState, SessionId,
    SettlementOverride, SubagentEventKind, SystemNoteLevel, TaskWorkspaceSnapshot, ThreadContextPolicy, ThreadDetail,
    ThreadGoal, ThreadGoalAction, ThreadGoalStatus, ThreadHandoffMode, ThreadHandoffRecord,
    ThreadHandoffStatus, ThreadId, ThreadItemsPage, ThreadLineage, ThreadRelationship,
    ThreadSearchResult, ThreadShell, ThreadStatus, TokenUsage, ToolCallStatus, TopicDetail,
    TopicId, TopicMemoryEntryId, TopicMemoryHistoryRecord, TopicShell, TurnItem, TurnItemId,
    WorkspaceBackend, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode, WorkspaceSnapshotRef, WorktreeBranch,
    narrow_runtime_mode,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::json;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::event_sink::{
    CommandCommit, CommandDecision, EventSink, InternalWrite, PendingEffect, PendingEvent,
    StreamHub,
};
use crate::peer_store::PeerStore;
use crate::persistence::{Database, ReadPool};
use crate::result_reports;
use crate::topic_asks;
use crate::topic_handoffs;
use crate::projection::{
    EnvironmentMeta, NotificationMailboxEntry, ProjectionStore, ShellSnapshotData,
};
use crate::settings_store::SettingsStore;
use crate::streams::{ShellStream, ShellSubscription, ThreadStream, ThreadSubscription};
use crate::thread_title;
use crate::workspace_hooks::{CheckpointEngine, WorktreeSetup};

const MAX_PORTABLE_ITEMS: usize = 100;
const MAX_PORTABLE_BYTES: usize = 32_000;
const MAX_SUBAGENT_EVENTS_PER_THREAD: usize = 200;
const MAX_TELEMETRY_THREADS: usize = 512;
const MAX_RUN_USAGE_ENTRIES: usize = 1024;
const MAX_SUBAGENT_TEXT_BYTES: usize = 16 * 1024;

fn truncate_utf8_bytes(mut s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    s
}

/// Latest provider-reported session activity state for a thread (full-state replacement).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionActivitySnapshot {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub state: SessionActivityState,
    pub background_task_count: u32,
}

/// In-memory live usage snapshot reported via `ProviderEvent::UsageUpdated`.
/// Keeps per-request `context_tokens` strictly separate from cumulative totals.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveUsageSnapshot {
    pub latest_run_id: Option<RunId>,
    pub run_usage: HashMap<RunId, TokenUsage>,
    pub thread_usage: Option<TokenUsage>,
    pub model_usage: BTreeMap<String, TokenUsage>,
    pub scope_id: Option<String>,
}

/// Provider-native subagent event retained separately from C-Gear Topic Worker threads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSubagentEvent {
    pub session_id: SessionId,
    pub thread_id: ThreadId,
    pub run_id: String,
    pub kind: SubagentEventKind,
    pub label: Option<String>,
    pub status: Option<String>,
    pub summary: Option<String>,
    pub output: Option<String>,
}

#[derive(Default)]
struct RuntimeTelemetry {
    next_seq: u64,
    session_activity: HashMap<ThreadId, SessionActivitySnapshot>,
    activity_seq: HashMap<ThreadId, u64>,
    rate_limits: HashMap<ProviderInstanceId, Vec<ProviderRateLimitWindow>>,
    live_usage: HashMap<ThreadId, LiveUsageSnapshot>,
    usage_seq: HashMap<ThreadId, u64>,
    run_usage_seq: HashMap<RunId, (ThreadId, u64)>,
    subagent_events: HashMap<ThreadId, Vec<StoredSubagentEvent>>,
    subagent_seq: HashMap<ThreadId, u64>,
}

impl RuntimeTelemetry {
    fn bump_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.wrapping_add(1);
        self.next_seq
    }

    fn set_session_activity(&mut self, snapshot: SessionActivitySnapshot) {
        let tid = snapshot.thread_id.clone();
        if !self.session_activity.contains_key(&tid)
            && self.session_activity.len() >= MAX_TELEMETRY_THREADS
        {
            let evict_idle = self
                .session_activity
                .iter()
                .filter(|(_, s)| s.state == SessionActivityState::Idle)
                .min_by_key(|(id, _)| self.activity_seq.get(*id).copied().unwrap_or(0))
                .map(|(id, _)| id.clone());
            let evict_id = evict_idle.or_else(|| {
                self.session_activity
                    .keys()
                    .min_by_key(|id| self.activity_seq.get(*id).copied().unwrap_or(0))
                    .cloned()
            });
            if let Some(id) = evict_id {
                self.session_activity.remove(&id);
                self.activity_seq.remove(&id);
            }
        }
        let seq = self.bump_seq();
        self.activity_seq.insert(tid.clone(), seq);
        self.session_activity.insert(tid, snapshot);
    }

    fn record_live_usage(
        &mut self,
        thread_id: ThreadId,
        run_id: Option<RunId>,
        usage: TokenUsage,
        model_usage: Option<BTreeMap<String, TokenUsage>>,
        delta: Option<TokenUsage>,
        scope_id: Option<String>,
    ) {
        if !self.live_usage.contains_key(&thread_id)
            && self.live_usage.len() >= MAX_TELEMETRY_THREADS
        {
            let evict_id = self
                .live_usage
                .keys()
                .min_by_key(|id| self.usage_seq.get(*id).copied().unwrap_or(0))
                .cloned();
            if let Some(id) = evict_id {
                if let Some(removed) = self.live_usage.remove(&id) {
                    for rid in removed.run_usage.keys() {
                        self.run_usage_seq.remove(rid);
                    }
                }
                self.usage_seq.remove(&id);
            }
        }
        if let Some(ref rid) = run_id
            && !self.run_usage_seq.contains_key(rid)
            && self.run_usage_seq.len() >= MAX_RUN_USAGE_ENTRIES
        {
            let evict_run = self
                .run_usage_seq
                .iter()
                .min_by_key(|(_, (_, seq))| *seq)
                .map(|(r, (t, _))| (r.clone(), t.clone()));
            if let Some((old_rid, old_tid)) = evict_run {
                self.run_usage_seq.remove(&old_rid);
                if let Some(entry) = self.live_usage.get_mut(&old_tid) {
                    entry.run_usage.remove(&old_rid);
                }
            }
        }
        let seq = self.bump_seq();
        self.usage_seq.insert(thread_id.clone(), seq);
        if let Some(ref rid) = run_id {
            self.run_usage_seq
                .insert(rid.clone(), (thread_id.clone(), seq));
        }
        let entry = self.live_usage.entry(thread_id).or_default();
        if let Some(ref rid) = run_id {
            entry.latest_run_id = Some(rid.clone());
            let prev = entry.run_usage.get(rid).copied();
            let next = match (prev, delta) {
                (Some(existing), Some(step)) => existing.accumulate(step),
                (Some(existing), None) => TokenUsage {
                    context_tokens: usage.context_tokens.or(existing.context_tokens),
                    ..usage
                },
                (None, _) => usage,
            };
            entry.run_usage.insert(rid.clone(), next);
        }
        entry.thread_usage = Some(match (entry.thread_usage, delta) {
            (Some(existing), Some(step)) => existing.accumulate(step),
            (Some(existing), None) => TokenUsage {
                context_tokens: usage.context_tokens.or(existing.context_tokens),
                ..usage
            },
            (None, _) => usage,
        });
        if let Some(models) = model_usage {
            for (model, mu) in models {
                let existing = entry.model_usage.get(&model).copied();
                let next = match existing {
                    Some(prev) => TokenUsage {
                        context_tokens: mu.context_tokens.or(prev.context_tokens),
                        ..mu
                    },
                    None => mu,
                };
                entry.model_usage.insert(model, next);
            }
        }
        if let Some(scope) = scope_id {
            entry.scope_id = Some(scope);
        }
    }

    fn push_subagent_event(&mut self, mut event: StoredSubagentEvent) {
        event.summary = event
            .summary
            .map(|s| truncate_utf8_bytes(s, MAX_SUBAGENT_TEXT_BYTES));
        event.output = event
            .output
            .map(|s| truncate_utf8_bytes(s, MAX_SUBAGENT_TEXT_BYTES));
        let tid = event.thread_id.clone();
        if !self.subagent_events.contains_key(&tid)
            && self.subagent_events.len() >= MAX_TELEMETRY_THREADS
        {
            let evict_id = self
                .subagent_events
                .keys()
                .min_by_key(|id| self.subagent_seq.get(*id).copied().unwrap_or(0))
                .cloned();
            if let Some(id) = evict_id {
                self.subagent_events.remove(&id);
                self.subagent_seq.remove(&id);
            }
        }
        let seq = self.bump_seq();
        self.subagent_seq.insert(tid.clone(), seq);
        let list = self.subagent_events.entry(tid).or_default();
        if list.len() >= MAX_SUBAGENT_EVENTS_PER_THREAD {
            let drop_count = list.len() - MAX_SUBAGENT_EVENTS_PER_THREAD + 1;
            list.drain(0..drop_count);
        }
        list.push(event);
    }

    fn remove_thread(&mut self, thread_id: &ThreadId) {
        self.session_activity.remove(thread_id);
        self.activity_seq.remove(thread_id);
        if let Some(removed) = self.live_usage.remove(thread_id) {
            for rid in removed.run_usage.keys() {
                self.run_usage_seq.remove(rid);
            }
        }
        self.usage_seq.remove(thread_id);
        self.subagent_events.remove(thread_id);
        self.subagent_seq.remove(thread_id);
    }
}

#[derive(Debug, Clone)]
pub struct OrchestratorConfig {
    pub host_max_runtime_mode: RuntimeMode,
    pub display_name: String,
    pub event_retention: i64,
}

impl Default for OrchestratorConfig {
    fn default() -> Self {
        Self {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: crate::projection::default_server_display_name(),
            event_retention: crate::projection::DEFAULT_EVENT_RETENTION,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegatedResultDeliveryOutcome {
    Deferred,
    Delivered,
    Skipped,
}

#[derive(Debug, Clone)]
pub enum TopicAskSubmitOutcome {
    ApprovalRequired(cgear_contracts::TopicAskRecord),
    Dispatched {
        ask: cgear_contracts::TopicAskRecord,
        target_paused: bool,
    },
    Rejected {
        code: &'static str,
        message: String,
    },
}

#[derive(Debug, Clone)]
pub enum TopicHandoffSubmitOutcome {
    ApprovalRequired(cgear_contracts::TopicHandoffRecord),
    Dispatched {
        handoff: cgear_contracts::TopicHandoffRecord,
        target_paused: bool,
    },
    Rejected {
        code: &'static str,
        message: String,
    },
}

#[derive(Debug, Clone)]
pub struct SubmitTopicHandoffInput {
    pub source_topic_id: TopicId,
    pub source_thread_id: ThreadId,
    pub source_run_id: RunId,
    pub target_topic_id: TopicId,
    pub sender_agent: Option<String>,
    pub task_brief: String,
    pub expected_output: String,
    pub deliverables: Vec<cgear_contracts::TopicHandoffDeliverable>,
}

#[derive(Debug, Clone)]
pub struct CreateDelegatedTaskInput {
    pub command_id: Option<CommandId>,
    pub task_id: Option<DelegatedTaskId>,
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub title: String,
    pub task: String,
    pub role: Option<String>,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: InteractionMode,
    pub client_request_id: Option<String>,
    pub wake_policy: DelegatedWakePolicy,
}

#[derive(Debug)]
struct StreamingBuffer {
    text: String,
    is_reasoning: bool,
    run_id: Option<RunId>,
    created_at: IsoDateTime,
}

#[derive(Debug)]
struct ThreadLifecycleCleanup {
    thread_id: ThreadId,
    interrupt_run_id: Option<RunId>,
    session_ids: Vec<cgear_contracts::SessionId>,
    force_close_any: bool,
    remove_workspace: Option<WorkspaceBinding>,
}

type TerminalSettlement = dyn Fn(&ThreadId, &CommandId) + Send + Sync;
type TerminalCleanup = dyn Fn(&[ThreadId]) + Send + Sync;
pub(crate) type SessionActiveCheck = dyn Fn(&str) -> bool + Send + Sync;

struct PendingSecretAnswer {
    value: zeroize::Zeroizing<String>,
    expires_at: std::time::Instant,
}

const SECRET_ANSWER_TTL: std::time::Duration = std::time::Duration::from_secs(300);

fn sweep_expired_secret_answers(map: &mut HashMap<RequestId, PendingSecretAnswer>) {
    let now = std::time::Instant::now();
    map.retain(|_, entry| entry.expires_at > now);
}

/// Core orchestration engine that serializes commands, enforces unified permission
/// narrowing, manages delegations and the notification mailbox, and commits every state
/// transition atomically through `EventSink`.
#[derive(Clone)]
pub struct Orchestrator {
    config: OrchestratorConfig,
    db: Arc<StdMutex<Database>>,
    read_pool: ReadPool,
    hub: Arc<StreamHub>,
    sink: EventSink,
    shell_stream: ShellStream,
    thread_stream: ThreadStream,
    command_lock: Arc<AsyncMutex<()>>,
    snapshot_prep_locks: Arc<StdMutex<HashMap<ThreadId, std::sync::Weak<AsyncMutex<()>>>>>,
    streaming_buffers: Arc<StdMutex<HashMap<(ThreadId, TurnItemId), StreamingBuffer>>>,
    workspace_backend: Arc<RwLock<Option<Arc<dyn WorkspaceBackend>>>>,
    checkpoint_engine: Arc<RwLock<Option<Arc<dyn CheckpointEngine>>>>,
    attachment_store: Arc<RwLock<Option<Arc<crate::attachments::AttachmentStore>>>>,
    mcp_sessions: Arc<RwLock<Option<std::sync::Weak<dyn crate::McpSessionFactory>>>>,
    worktree_setup: Arc<RwLock<Option<Arc<dyn WorktreeSetup>>>>,
    terminal_settlement: Arc<RwLock<Option<Arc<TerminalSettlement>>>>,
    terminal_cleanup: Arc<RwLock<Option<Arc<TerminalCleanup>>>>,
    session_closer: Arc<RwLock<Option<crate::effect_worker::ThreadSessionCloser>>>,
    provider_registry: Arc<RwLock<Option<crate::effect_worker::ProviderRegistry>>>,
    runtime_telemetry: Arc<RwLock<RuntimeTelemetry>>,
    topic_cwd_root: Arc<RwLock<Option<std::path::PathBuf>>>,
    session_active_check: Arc<RwLock<Option<Arc<SessionActiveCheck>>>>,
    secret_answers: Arc<StdMutex<HashMap<RequestId, PendingSecretAnswer>>>,
    shutting_down: Arc<std::sync::atomic::AtomicBool>,
}

/// Maximum overdue window (24 hours) for automatically arming/resuming a persisted
/// usage-limit recovery entry, aligned with upstream `MAX_OVERDUE_ARM_MS`.
pub const MAX_OVERDUE_ARM_MS: i64 = 24 * 60 * 60 * 1000;

impl Orchestrator {
    pub fn new(db: Database, config: OrchestratorConfig) -> Self {
        let read_pool = db.read_pool();
        let db = Arc::new(StdMutex::new(db));
        let hub = Arc::new(StreamHub::new());
        let sink = EventSink::new(Arc::clone(&db), Arc::clone(&hub))
            .with_retention(config.event_retention);
        let shell_stream = ShellStream::new(Arc::clone(&db), Arc::clone(&hub));
        let thread_stream = ThreadStream::new(Arc::clone(&db), Arc::clone(&hub));
        Self {
            config,
            db,
            read_pool,
            hub,
            sink,
            shell_stream,
            thread_stream,
            command_lock: Arc::new(AsyncMutex::new(())),
            snapshot_prep_locks: Arc::new(StdMutex::new(HashMap::new())),
            streaming_buffers: Arc::new(StdMutex::new(HashMap::new())),
            workspace_backend: Arc::new(RwLock::new(None)),
            checkpoint_engine: Arc::new(RwLock::new(None)),
            attachment_store: Arc::new(RwLock::new(None)),
            mcp_sessions: Arc::new(RwLock::new(None)),
            worktree_setup: Arc::new(RwLock::new(None)),
            terminal_settlement: Arc::new(RwLock::new(None)),
            terminal_cleanup: Arc::new(RwLock::new(None)),
            session_closer: Arc::new(RwLock::new(None)),
            provider_registry: Arc::new(RwLock::new(None)),
            runtime_telemetry: Arc::new(RwLock::new(RuntimeTelemetry::default())),
            topic_cwd_root: Arc::new(RwLock::new(None)),
            session_active_check: Arc::new(RwLock::new(None)),
            secret_answers: Arc::new(StdMutex::new(HashMap::new())),
            shutting_down: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub fn set_provider_registry(&self, registry: crate::effect_worker::ProviderRegistry) {
        *self
            .provider_registry
            .write()
            .expect("provider_registry lock poisoned") = Some(registry);
    }

    pub fn provider_registry(&self) -> Option<crate::effect_worker::ProviderRegistry> {
        self.provider_registry
            .read()
            .expect("provider_registry lock poisoned")
            .clone()
    }

    pub fn session_activity(&self, thread_id: &ThreadId) -> Option<SessionActivitySnapshot> {
        self.runtime_telemetry
            .read()
            .expect("runtime_telemetry lock poisoned")
            .session_activity
            .get(thread_id)
            .cloned()
    }

    pub fn rate_limits(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<Vec<ProviderRateLimitWindow>> {
        self.runtime_telemetry
            .read()
            .expect("runtime_telemetry lock poisoned")
            .rate_limits
            .get(instance_id)
            .cloned()
    }

    pub fn record_rate_limits(
        &self,
        instance_id: ProviderInstanceId,
        windows: Vec<ProviderRateLimitWindow>,
    ) {
        self.runtime_telemetry
            .write()
            .expect("runtime_telemetry lock poisoned")
            .rate_limits
            .insert(instance_id, windows);
    }

    pub fn live_usage(&self, thread_id: &ThreadId) -> Option<LiveUsageSnapshot> {
        self.runtime_telemetry
            .read()
            .expect("runtime_telemetry lock poisoned")
            .live_usage
            .get(thread_id)
            .cloned()
    }

    pub fn subagent_events(&self, thread_id: &ThreadId) -> Vec<StoredSubagentEvent> {
        self.runtime_telemetry
            .read()
            .expect("runtime_telemetry lock poisoned")
            .subagent_events
            .get(thread_id)
            .cloned()
            .unwrap_or_default()
    }

    fn clear_thread_telemetry(&self, thread_id: &ThreadId) {
        self.runtime_telemetry
            .write()
            .expect("runtime_telemetry lock poisoned")
            .remove_thread(thread_id);
    }

    async fn maybe_native_fork_at_turn(
        &self,
        source_thread_id: &ThreadId,
        new_thread_id: &ThreadId,
        up_to_run_id: Option<&RunId>,
    ) {
        let Some(registry) = self.provider_registry() else {
            return;
        };
        let lookup = self.with_read_connection(|conn| {
            let Some(source_thread) = ProjectionStore::get_thread_shell(conn, source_thread_id)?
            else {
                return Ok(None);
            };
            let Some(latest_session) =
                ProjectionStore::get_latest_provider_session(conn, source_thread_id)?
            else {
                return Ok(None);
            };
            let Some(source_native_thread_id) = latest_session
                .native_thread_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(None);
            };
            let up_to_native_turn_id = if let Some(rid) = up_to_run_id {
                conn.query_row(
                    "SELECT native_turn_id FROM provider_turn_bindings WHERE run_id = ?1",
                    params![rid.as_str()],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten()
            } else {
                None
            };
            Ok(Some((
                source_thread,
                latest_session,
                source_native_thread_id,
                up_to_native_turn_id,
            )))
        });
        let Ok(Some((source_thread, latest_session, source_native_thread_id, up_to_native_turn_id))) =
            lookup
        else {
            return;
        };
        let Some(registered) = registry.get(&source_thread.provider_instance_id) else {
            return;
        };
        if !registered.enabled || !registered.adapter.capabilities().native_fork_at_turn {
            return;
        }
        let runtime_policy = ProviderRuntimePolicy {
            runtime_mode: source_thread.runtime_mode,
            interaction_mode: source_thread.interaction_mode,
            cwd: latest_session
                .cwd
                .clone()
                .or_else(|| source_thread.workspace.as_ref().map(|w| w.root_path.clone())),
            max_runtime_mode: Some(self.config.host_max_runtime_mode),
            env: BTreeMap::new(),
            lead_gating: None,
            isolate_external_mcp: false,
        };
        let req = NativeForkAtTurnRequest {
            source_session_id: Some(latest_session.session_id.clone()),
            source_native_thread_id,
            target_thread_id: new_thread_id.clone(),
            up_to_run_id: up_to_run_id.cloned(),
            up_to_native_turn_id,
            runtime_policy: runtime_policy.clone(),
            model_selection: source_thread.model_selection.clone(),
        };
        match registered.adapter.native_fork_at_turn(req).await {
            Ok(result) if !result.native_thread_id.trim().is_empty() => {
                let now = IsoDateTime::now();
                let record = crate::projection::ProviderSessionRecord {
                    session_id: SessionId::generate(),
                    thread_id: new_thread_id.clone(),
                    session_epoch: 1,
                    provider_instance_id: source_thread.provider_instance_id.clone(),
                    driver: registered.adapter.driver(),
                    native_thread_id: Some(result.native_thread_id),
                    status: "ready".to_owned(),
                    runtime_mode: runtime_policy.runtime_mode,
                    interaction_mode: runtime_policy.interaction_mode,
                    model_selection: Some(source_thread.model_selection.clone()),
                    cwd: runtime_policy.cwd,
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now,
                    closed_at: None,
                };
                if let Err(err) = self.sink.write_internal_with(|tx| {
                    ProjectionStore::upsert_provider_session(tx, &record)?;
                    Ok(InternalWrite::default())
                }) {
                    tracing::warn!(
                        thread_id = %new_thread_id,
                        error = %err,
                        "failed to persist native fork provider session"
                    );
                }
            }
            Ok(_) => {
                tracing::debug!(
                    thread_id = %new_thread_id,
                    "native forkAtTurn returned empty native_thread_id; using history-copy fork"
                );
            }
            Err(err) => {
                tracing::debug!(
                    thread_id = %new_thread_id,
                    error = %err,
                    "native forkAtTurn failed; keeping history-copy fork"
                );
            }
        }
    }

    /// Consumes and removes one-time in-memory secret `UserInput` answers for `request_id`.
    /// Sweeps any expired entries on every call. Never stored in SQLite, events, projections, or logs.
    pub fn take_secret_answers(&self, request_id: &RequestId) -> Option<serde_json::Value> {
        let entry = {
            let mut map = self
                .secret_answers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            sweep_expired_secret_answers(&mut map);
            map.remove(request_id)
        }?;
        serde_json::from_str::<serde_json::Value>(&entry.value).ok()
    }

    /// Stores one-time in-memory secret answers with an explicit TTL (sweeps expired entries first).
    pub fn store_secret_answers_with_ttl(
        &self,
        request_id: RequestId,
        raw_json: zeroize::Zeroizing<String>,
        ttl: std::time::Duration,
    ) {
        let mut map = self
            .secret_answers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        sweep_expired_secret_answers(&mut map);
        map.insert(
            request_id,
            PendingSecretAnswer {
                value: raw_json,
                expires_at: std::time::Instant::now() + ttl,
            },
        );
    }

    /// Number of undelivered in-memory secret answer entries (after sweeping expired ones).
    pub fn pending_secret_answer_count(&self) -> usize {
        let mut map = self
            .secret_answers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        sweep_expired_secret_answers(&mut map);
        map.len()
    }

    pub fn set_session_active_check(&self, check: impl Fn(&str) -> bool + Send + Sync + 'static) {
        *self
            .session_active_check
            .write()
            .expect("session_active_check lock poisoned") = Some(Arc::new(check));
    }

    fn session_active_check(&self) -> Option<Arc<SessionActiveCheck>> {
        self.session_active_check
            .read()
            .expect("session_active_check lock poisoned")
            .clone()
    }

    pub fn set_topic_cwd_root(&self, root: std::path::PathBuf) {
        *self
            .topic_cwd_root
            .write()
            .expect("topic_cwd_root lock poisoned") = Some(root);
    }

    pub fn topic_cwd_root(&self) -> Option<std::path::PathBuf> {
        self.topic_cwd_root
            .read()
            .expect("topic_cwd_root lock poisoned")
            .clone()
    }

    /// Root directory containing plain on-disk runtime working directories for Topic Leads.
    /// Never registered in `projects`.
    pub fn effective_topic_cwd_root(&self) -> std::path::PathBuf {
        self.topic_cwd_root()
            .unwrap_or_else(|| std::env::temp_dir().join("cgear-topic-cwd"))
    }

    /// Plain on-disk runtime directory for a Topic Lead in read-only mode, with 0 bound
    /// projects, or executing an incoming `TopicAsk` turn. Never registered in `projects`.
    pub fn topic_runtime_cwd(&self, topic_id: &TopicId) -> std::path::PathBuf {
        self.effective_topic_cwd_root().join(topic_id.as_str())
    }

    /// Plain on-disk runtime directory for a standalone project-free thread.
    /// Nested under `effective_topic_cwd_root()` so server-internal path guards apply.
    /// Never registered in `projects`.
    pub fn standalone_runtime_cwd(&self, thread_id: &ThreadId) -> std::path::PathBuf {
        self.effective_topic_cwd_root()
            .join("_standalone")
            .join(thread_id.as_str())
    }

    /// Returns true if `path` overlaps the server-internal Topic runtime cwd root.
    pub fn overlaps_topic_cwd_root(&self, path: &str) -> bool {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return false;
        }
        let normalize = |p: &std::path::Path| -> std::path::PathBuf {
            let mut cur = p.to_path_buf();
            let mut suffix = Vec::new();
            while !cur.exists() {
                let Some(name) = cur.file_name() else {
                    break;
                };
                suffix.push(name.to_os_string());
                if !cur.pop() {
                    break;
                }
            }
            let mut base = std::fs::canonicalize(&cur).unwrap_or(cur);
            for part in suffix.into_iter().rev() {
                base.push(part);
            }
            // Collapse lexical `.` and `..` without touching disk.
            let mut out = std::path::PathBuf::new();
            for comp in base.components() {
                match comp {
                    std::path::Component::CurDir => {}
                    std::path::Component::ParentDir => {
                        out.pop();
                    }
                    other => out.push(other.as_os_str()),
                }
            }
            out
        };
        let root = normalize(&self.effective_topic_cwd_root());
        let candidate = normalize(std::path::Path::new(trimmed));
        candidate == root || candidate.starts_with(&root) || root.starts_with(&candidate)
    }

    /// Freezes provider event ingestion during graceful shutdown so late callbacks
    /// (e.g. TurnSettled/TurnFailed from exiting child processes) cannot overwrite
    /// active runs before shutdown reconciliation commits.
    pub fn begin_shutdown(&self) {
        self.shutting_down
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Called after commit under command serialization. Detach immediately, reap asynchronously.
    pub fn set_terminal_cleanup(&self, cleanup: impl Fn(&[ThreadId]) + Send + Sync + 'static) {
        *self.terminal_cleanup.write().expect("terminal cleanup poisoned") = Some(Arc::new(cleanup));
    }

    pub fn set_worktree_setup(&self, setup: Arc<dyn WorktreeSetup>) {
        *self.worktree_setup.write().expect("worktree setup poisoned") = Some(setup);
    }

    pub fn worktree_setup(&self) -> Option<Arc<dyn WorktreeSetup>> {
        self.worktree_setup.read().expect("worktree setup poisoned").clone()
    }

    pub fn set_terminal_settlement(&self, settle: impl Fn(&ThreadId, &CommandId) + Send + Sync + 'static) {
        *self.terminal_settlement.write().expect("terminal settlement poisoned") = Some(Arc::new(settle));
    }

    pub fn set_mcp_sessions(&self, factory: Arc<dyn crate::McpSessionFactory>) {
        // The server registry owns the factory, which itself holds this orchestrator.
        *self.mcp_sessions.write().expect("mcp sessions poisoned") = Some(Arc::downgrade(&factory));
    }

    pub(crate) fn set_session_closer(&self, closer: crate::effect_worker::ThreadSessionCloser) {
        let mut slot = self
            .session_closer
            .write()
            .expect("session_closer lock poisoned");
        *slot = Some(closer);
    }

    fn session_closer(&self) -> Option<crate::effect_worker::ThreadSessionCloser> {
        let slot = self
            .session_closer
            .read()
            .expect("session_closer lock poisoned");
        slot.clone()
    }

    pub fn set_workspace_backend(&self, backend: Arc<dyn WorkspaceBackend>) {
        let mut slot = self
            .workspace_backend
            .write()
            .expect("workspace_backend lock poisoned");
        *slot = Some(backend);
    }

    pub fn workspace_backend(&self) -> Option<Arc<dyn WorkspaceBackend>> {
        let slot = self
            .workspace_backend
            .read()
            .expect("workspace_backend lock poisoned");
        slot.clone()
    }

    pub fn set_checkpoint_engine(&self, engine: Arc<dyn CheckpointEngine>) {
        let mut slot = self
            .checkpoint_engine
            .write()
            .expect("checkpoint_engine lock poisoned");
        *slot = Some(engine);
    }

    pub fn checkpoint_engine(&self) -> Option<Arc<dyn CheckpointEngine>> {
        let slot = self
            .checkpoint_engine
            .read()
            .expect("checkpoint_engine lock poisoned");
        slot.clone()
    }

    pub fn set_attachment_store(&self, store: Arc<crate::attachments::AttachmentStore>) {
        let mut slot = self
            .attachment_store
            .write()
            .expect("attachment_store lock poisoned");
        *slot = Some(store);
    }

    pub fn attachment_store(&self) -> Option<Arc<crate::attachments::AttachmentStore>> {
        let slot = self
            .attachment_store
            .read()
            .expect("attachment_store lock poisoned");
        slot.clone()
    }

    pub fn config(&self) -> &OrchestratorConfig {
        &self.config
    }

    pub fn db(&self) -> &Arc<StdMutex<Database>> {
        &self.db
    }

    pub fn read_pool(&self) -> &ReadPool {
        &self.read_pool
    }

    pub fn with_read_connection<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        self.read_pool.with_connection(&self.db, f)
    }

    pub fn with_read_transaction<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Transaction<'_>) -> Result<T>,
    {
        self.read_pool.with_read_transaction(&self.db, f)
    }

    pub fn hub(&self) -> &Arc<StreamHub> {
        &self.hub
    }

    pub fn event_sink(&self) -> &EventSink {
        &self.sink
    }

    pub fn subscribe_shell(&self, after_seq: Option<i64>) -> Result<ShellSubscription> {
        self.shell_stream.subscribe(after_seq)
    }

    pub fn subscribe_thread(
        &self,
        thread_id: &ThreadId,
        after_seq: Option<i64>,
    ) -> Result<Option<ThreadSubscription>> {
        self.thread_stream.subscribe(thread_id, after_seq)
    }

    pub fn get_or_init_environment_meta(&self) -> Result<EnvironmentMeta> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::get_or_init_environment_meta(db.connection(), &self.config.display_name)
    }

    pub fn set_environment_display_name(&self, display_name: &str) -> Result<EnvironmentMeta> {
        let db = self.db.lock().expect("database mutex poisoned");
        ProjectionStore::set_environment_display_name(db.connection(), display_name)
    }

    pub fn get_shell_snapshot(&self) -> Result<ShellSnapshotData> {
        self.with_read_transaction(|tx| ProjectionStore::get_shell_snapshot(tx))
    }

    pub fn get_project_shell(&self, project_id: &ProjectId) -> Result<Option<ProjectShell>> {
        self.with_read_connection(|conn| ProjectionStore::get_project_shell(conn, project_id))
    }

    pub fn get_thread_shell(&self, thread_id: &ThreadId) -> Result<Option<ThreadShell>> {
        self.with_read_connection(|conn| ProjectionStore::get_thread_shell(conn, thread_id))
    }

    pub fn list_topics(&self, include_archived: bool) -> Result<Vec<TopicShell>> {
        self.with_read_transaction(|tx| ProjectionStore::list_topics(tx, include_archived))
    }

    pub fn get_topic_shell(&self, topic_id: &TopicId) -> Result<Option<TopicShell>> {
        self.with_read_transaction(|tx| ProjectionStore::get_topic_shell(tx, topic_id))
    }

    pub fn get_topic_detail(&self, topic_id: &TopicId) -> Result<Option<TopicDetail>> {
        self.with_read_transaction(|tx| ProjectionStore::get_topic_detail(tx, topic_id))
    }

    pub fn list_topic_memory_history(
        &self,
        entry_id: &TopicMemoryEntryId,
    ) -> Result<Vec<TopicMemoryHistoryRecord>> {
        self.with_read_connection(|conn| ProjectionStore::list_topic_memory_history(conn, entry_id))
    }

    pub fn publish_attention_snapshot(&self) {
        let payload = self
            .with_read_transaction(|tx| {
                let seq = ProjectionStore::latest_seq(tx).unwrap_or(0);
                let items = ProjectionStore::list_pending_attention(tx).unwrap_or_default();
                Ok((seq, items))
            })
            .unwrap_or_default();
        self.hub
            .publish_shell(cgear_contracts::ShellStreamMessage::AttentionUpdated {
                seq: payload.0,
                items: payload.1,
            });
    }

    pub fn list_topic_ask_grants(
        &self,
        source_topic_id: &TopicId,
    ) -> Result<Vec<cgear_contracts::TopicAskGrant>> {
        self.with_read_connection(|conn| topic_asks::list_grants_for_topic(conn, source_topic_id))
    }

    pub fn list_topic_asks(
        &self,
        topic_id: &TopicId,
        limit: usize,
    ) -> Result<Vec<cgear_contracts::TopicAskRecord>> {
        self.with_read_connection(|conn| topic_asks::list_asks_for_topic(conn, topic_id, limit))
    }

    pub fn get_topic_ask(
        &self,
        ask_id: &cgear_contracts::TopicAskId,
    ) -> Result<Option<cgear_contracts::TopicAskRecord>> {
        self.with_read_connection(|conn| topic_asks::get_ask(conn, ask_id))
    }

    pub fn create_topic_ask_grant(
        &self,
        source_topic_id: &TopicId,
        target_topic_id: &TopicId,
        scope: cgear_contracts::TopicAskGrantScope,
    ) -> Result<cgear_contracts::TopicAskGrant> {
        let now = IsoDateTime::now();
        let grant = {
            let mut db = self.db.lock().expect("database mutex poisoned");
            db.transaction(|tx| {
                let source = ProjectionStore::get_topic_shell(tx, source_topic_id)?
                    .with_context(|| format!("Source Topic `{source_topic_id}` not found"))?;
                let target = ProjectionStore::get_topic_shell(tx, target_topic_id)?
                    .with_context(|| format!("Target Topic `{target_topic_id}` not found"))?;
                if source.id == target.id {
                    anyhow::bail!("A Topic cannot grant cross-Topic ask access to itself.");
                }
                if target.status == cgear_contracts::TopicStatus::Archived {
                    anyhow::bail!("Cannot grant ask access to archived Topic `{target_topic_id}`.");
                }
                topic_asks::create_grant(tx, &source.id, &target.id, scope, &now)
            })?
        };
        Ok(grant)
    }

    pub fn revoke_topic_ask_grant(
        &self,
        source_topic_id: &TopicId,
        grant_id: &cgear_contracts::TopicAskGrantId,
    ) -> Result<Option<cgear_contracts::TopicAskGrant>> {
        let now = IsoDateTime::now();
        let mut db = self.db.lock().expect("database mutex poisoned");
        db.transaction(|tx| topic_asks::revoke_grant(tx, source_topic_id, grant_id, &now))
    }

    pub async fn submit_topic_ask(
        &self,
        source_topic_id: &TopicId,
        source_thread_id: &ThreadId,
        source_run_id: &RunId,
        target_topic_id: &TopicId,
        question: &str,
    ) -> Result<TopicAskSubmitOutcome> {
        let _guard = self.command_lock.lock().await;
        let trimmed = question.trim();
        if trimmed.is_empty() {
            return Ok(TopicAskSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: "`question` must be non-empty.".to_owned(),
            });
        }
        if trimmed.len() > topic_asks::MAX_TOPIC_ASK_QUESTION_BYTES {
            return Ok(TopicAskSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: format!(
                    "`question` exceeds maximum allowed size ({} bytes).",
                    topic_asks::MAX_TOPIC_ASK_QUESTION_BYTES
                ),
            });
        }
        if source_topic_id == target_topic_id {
            return Ok(TopicAskSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: "A Topic Lead cannot ask its own Topic.".to_owned(),
            });
        }

        let now = IsoDateTime::now();
        let mut outcome: Option<TopicAskSubmitOutcome> = None;
        self.sink.write_internal_with(|tx| {
            if topic_asks::is_topic_ask_run(tx, source_thread_id, source_run_id)? {
                outcome = Some(TopicAskSubmitOutcome::Rejected {
                    code: "loop_prevented",
                    message: "Cannot issue another cross-Topic ask while answering an incoming cross-Topic ask.".to_owned(),
                });
                return Ok(InternalWrite::default());
            }
            let Some(source_topic) = ProjectionStore::get_topic_shell(tx, source_topic_id)? else {
                outcome = Some(TopicAskSubmitOutcome::Rejected {
                    code: "not_found",
                    message: format!("Source Topic `{source_topic_id}` not found."),
                });
                return Ok(InternalWrite::default());
            };
            let Some(target_topic) = ProjectionStore::get_topic_shell(tx, target_topic_id)? else {
                outcome = Some(TopicAskSubmitOutcome::Rejected {
                    code: "not_found",
                    message: format!("Target Topic `{target_topic_id}` not found."),
                });
                return Ok(InternalWrite::default());
            };
            if target_topic.status == cgear_contracts::TopicStatus::Archived {
                outcome = Some(TopicAskSubmitOutcome::Rejected {
                    code: "target_archived",
                    message: format!(
                        "Target Topic `{}` ({}) is archived and cannot receive cross-Topic asks.",
                        target_topic.title, target_topic.id
                    ),
                });
                return Ok(InternalWrite::default());
            }

            let mut events = Vec::new();
            let mut effects = Vec::new();
            // Count against the asking Topic's `max_auto_turns_per_human_turn` budget.
            if !try_consume_topic_auto_turn_budget(tx, &source_topic, &now, &mut events)? {
                outcome = Some(TopicAskSubmitOutcome::Rejected {
                    code: "auto_turn_budget_exhausted",
                    message: format!(
                        "Asking Topic `{}` exhausted its max_auto_turns_per_human_turn budget ({}) and was paused.",
                        source_topic.title, source_topic.max_auto_turns_per_human_turn
                    ),
                });
                return Ok(InternalWrite {
                    events,
                    effects,
                    ..Default::default()
                });
            }

            let ask_id = cgear_contracts::TopicAskId::generate();
            let mut ask = cgear_contracts::TopicAskRecord {
                id: ask_id.clone(),
                source_topic_id: source_topic.id.clone(),
                source_topic_title: source_topic.title.clone(),
                source_thread_id: source_thread_id.clone(),
                source_run_id: source_run_id.clone(),
                target_topic_id: target_topic.id.clone(),
                target_topic_title: target_topic.title.clone(),
                target_thread_id: target_topic.lead_thread_id.clone(),
                target_run_id: None,
                question: trimmed.to_owned(),
                status: cgear_contracts::TopicAskStatus::PendingApproval,
                answer_summary: None,
                answer_truncated: false,
                answer_total_bytes: None,
                answer_item_id: None,
                error: None,
                grant_id: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                answered_at: None,
            };

            let active_grant =
                topic_asks::find_active_grant(tx, &source_topic.id, &target_topic.id)?;
            let Some(grant) = active_grant else {
                topic_asks::insert_ask(tx, &ask)?;
                if let Some(mut source_lead) =
                    ProjectionStore::get_thread_shell(tx, source_thread_id)?
                {
                    let note = TurnItem::SystemNote {
                        id: TurnItemId::generate(),
                        thread_id: source_lead.id.clone(),
                        run_id: Some(source_run_id.clone()),
                        message: format!(
                            "Cross-Topic ask `{}` to {} (`{}`) requires user approval before sending: {}",
                            ask.id, target_topic.title, target_topic.id, trimmed
                        ),
                        level: SystemNoteLevel::Info,
                        created_at: now.clone(),
                    };
                    ProjectionStore::upsert_turn_item(tx, &note)?;
                    events.push(thread_event(
                        &source_lead.id,
                        OrchestrationEvent::TurnItemUpserted { item: note },
                    ));
                    source_lead.item_count =
                        ProjectionStore::count_turn_items(tx, &source_lead.id)?;
                    source_lead.updated_at = now.clone();
                    events.push(thread_event(
                        &source_lead.id.clone(),
                        OrchestrationEvent::ThreadUpdated {
                            thread: source_lead,
                        },
                    ));
                }
                outcome = Some(TopicAskSubmitOutcome::ApprovalRequired(ask));
                return Ok(InternalWrite {
                    events,
                    effects,
                    ..Default::default()
                });
            };

            topic_asks::consume_grant_if_once(tx, &grant, &now)?;
            ask.grant_id = Some(grant.id);
            ask.status = cgear_contracts::TopicAskStatus::Queued;
            topic_asks::insert_ask(tx, &ask)?;
            topic_asks::dispatch_ask_to_target_tx(
                tx,
                &mut ask,
                &target_topic,
                &now,
                &mut events,
                &mut effects,
            )?;

            if let Some(mut source_lead) = ProjectionStore::get_thread_shell(tx, source_thread_id)?
            {
                let note_msg = if target_topic.automation_paused {
                    format!(
                        "Cross-Topic ask `{}` to {} (`{}`) queued (target Topic is paused): {}",
                        ask.id, target_topic.title, target_topic.id, trimmed
                    )
                } else {
                    format!(
                        "Cross-Topic ask `{}` sent to {} (`{}`): {}",
                        ask.id, target_topic.title, target_topic.id, trimmed
                    )
                };
                let note = TurnItem::SystemNote {
                    id: TurnItemId::generate(),
                    thread_id: source_lead.id.clone(),
                    run_id: Some(source_run_id.clone()),
                    message: note_msg,
                    level: SystemNoteLevel::Info,
                    created_at: now.clone(),
                };
                ProjectionStore::upsert_turn_item(tx, &note)?;
                events.push(thread_event(
                    &source_lead.id,
                    OrchestrationEvent::TurnItemUpserted { item: note },
                ));
                source_lead.item_count = ProjectionStore::count_turn_items(tx, &source_lead.id)?;
                source_lead.updated_at = now.clone();
                events.push(thread_event(
                    &source_lead.id.clone(),
                    OrchestrationEvent::ThreadUpdated {
                        thread: source_lead,
                    },
                ));
            }

            outcome = Some(TopicAskSubmitOutcome::Dispatched {
                ask,
                target_paused: target_topic.automation_paused,
            });
            Ok(InternalWrite {
                events,
                effects,
                ..Default::default()
            })
        })?;

        let result = outcome.unwrap_or_else(|| TopicAskSubmitOutcome::Rejected {
            code: "internal",
            message: "Cross-Topic ask submission produced no outcome.".to_owned(),
        });
        if matches!(result, TopicAskSubmitOutcome::ApprovalRequired(_)) {
            self.publish_attention_snapshot();
        }
        Ok(result)
    }

    pub async fn respond_topic_ask_approval(
        &self,
        source_topic_id: &TopicId,
        ask_id: &cgear_contracts::TopicAskId,
        decision: cgear_contracts::TopicAskApprovalDecision,
    ) -> Result<Result<cgear_contracts::TopicAskRecord, (u16, String)>> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut response: Option<Result<cgear_contracts::TopicAskRecord, (u16, String)>> = None;
        self.sink.write_internal_with(|tx| {
            let Some(mut ask) = topic_asks::get_ask(tx, ask_id)? else {
                response = Some(Err((404, format!("Topic ask `{ask_id}` not found."))));
                return Ok(InternalWrite::default());
            };
            if &ask.source_topic_id != source_topic_id {
                response = Some(Err((
                    404,
                    format!("Topic ask `{ask_id}` does not belong to Topic `{source_topic_id}`."),
                )));
                return Ok(InternalWrite::default());
            }
            if ask.status != cgear_contracts::TopicAskStatus::PendingApproval {
                response = Some(Err((
                    409,
                    format!(
                        "Topic ask `{ask_id}` is no longer pending approval (status: {}).",
                        ask.status.as_str()
                    ),
                )));
                return Ok(InternalWrite::default());
            }
            let mut events = Vec::new();
            let mut effects = Vec::new();
            match decision {
                cgear_contracts::TopicAskApprovalDecision::Deny => {
                    tx.execute(
                        "UPDATE topic_asks SET status = 'denied', updated_at = ?1 WHERE id = ?2",
                        params![now.as_str(), ask.id.as_str()],
                    )?;
                    ask.status = cgear_contracts::TopicAskStatus::Denied;
                    ask.updated_at = now.clone();
                    if let Some(mut source_lead) =
                        ProjectionStore::get_thread_shell(tx, &ask.source_thread_id)?
                    {
                        let note = TurnItem::SystemNote {
                            id: TurnItemId::generate(),
                            thread_id: source_lead.id.clone(),
                            run_id: None,
                            message: format!(
                                "Cross-Topic ask `{}` to {} (`{}`) was denied by user.",
                                ask.id, ask.target_topic_title, ask.target_topic_id
                            ),
                            level: SystemNoteLevel::Warning,
                            created_at: now.clone(),
                        };
                        ProjectionStore::upsert_turn_item(tx, &note)?;
                        events.push(thread_event(
                            &source_lead.id,
                            OrchestrationEvent::TurnItemUpserted { item: note },
                        ));
                        source_lead.item_count =
                            ProjectionStore::count_turn_items(tx, &source_lead.id)?;
                        source_lead.updated_at = now.clone();
                        events.push(thread_event(
                            &source_lead.id.clone(),
                            OrchestrationEvent::ThreadUpdated {
                                thread: source_lead,
                            },
                        ));
                    }
                    response = Some(Ok(ask));
                }
                cgear_contracts::TopicAskApprovalDecision::AllowOnce
                | cgear_contracts::TopicAskApprovalDecision::AllowAlways => {
                    let Some(target_topic) =
                        ProjectionStore::get_topic_shell(tx, &ask.target_topic_id)?
                    else {
                        tx.execute(
                            "UPDATE topic_asks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                            params!["Target Topic not found.", now.as_str(), ask.id.as_str()],
                        )?;
                        response = Some(Err((404, "Target Topic not found.".to_owned())));
                        return Ok(InternalWrite::default());
                    };
                    if target_topic.status == cgear_contracts::TopicStatus::Archived {
                        tx.execute(
                            "UPDATE topic_asks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                            params!["Target Topic is archived.", now.as_str(), ask.id.as_str()],
                        )?;
                        response = Some(Err((409, "Target Topic is archived.".to_owned())));
                        return Ok(InternalWrite::default());
                    }
                    let scope = match decision {
                        cgear_contracts::TopicAskApprovalDecision::AllowOnce => {
                            cgear_contracts::TopicAskGrantScope::Once
                        }
                        cgear_contracts::TopicAskApprovalDecision::AllowAlways => {
                            cgear_contracts::TopicAskGrantScope::Always
                        }
                        cgear_contracts::TopicAskApprovalDecision::Deny => unreachable!(),
                    };
                    let grant = topic_asks::create_grant(
                        tx,
                        &ask.source_topic_id,
                        &ask.target_topic_id,
                        scope,
                        &now,
                    )?;
                    topic_asks::consume_grant_if_once(tx, &grant, &now)?;
                    ask.grant_id = Some(grant.id);
                    topic_asks::dispatch_ask_to_target_tx(
                        tx,
                        &mut ask,
                        &target_topic,
                        &now,
                        &mut events,
                        &mut effects,
                    )?;
                    if let Some(mut source_lead) =
                        ProjectionStore::get_thread_shell(tx, &ask.source_thread_id)?
                    {
                        let note_msg = if target_topic.automation_paused {
                            format!(
                                "Cross-Topic ask `{}` approved ({}) and queued (target Topic {} is paused).",
                                ask.id,
                                scope.as_str(),
                                target_topic.title
                            )
                        } else {
                            format!(
                                "Cross-Topic ask `{}` approved ({}) and sent to {} (`{}`).",
                                ask.id,
                                scope.as_str(),
                                target_topic.title,
                                target_topic.id
                            )
                        };
                        let note = TurnItem::SystemNote {
                            id: TurnItemId::generate(),
                            thread_id: source_lead.id.clone(),
                            run_id: None,
                            message: note_msg,
                            level: SystemNoteLevel::Info,
                            created_at: now.clone(),
                        };
                        ProjectionStore::upsert_turn_item(tx, &note)?;
                        events.push(thread_event(
                            &source_lead.id,
                            OrchestrationEvent::TurnItemUpserted { item: note },
                        ));
                        source_lead.item_count =
                            ProjectionStore::count_turn_items(tx, &source_lead.id)?;
                        source_lead.updated_at = now.clone();
                        events.push(thread_event(
                            &source_lead.id.clone(),
                            OrchestrationEvent::ThreadUpdated {
                                thread: source_lead,
                            },
                        ));
                    }
                    response = Some(Ok(ask));
                }
            }
            Ok(InternalWrite {
                events,
                effects,
                ..Default::default()
            })
        })?;
        self.publish_attention_snapshot();
        Ok(response.unwrap_or_else(|| Err((500, "No approval response produced.".to_owned()))))
    }

    pub fn list_topic_handoff_grants(
        &self,
        source_topic_id: &TopicId,
    ) -> Result<Vec<cgear_contracts::TopicHandoffGrant>> {
        self.with_read_connection(|conn| {
            topic_handoffs::list_grants_for_topic(conn, source_topic_id)
        })
    }

    pub fn list_topic_handoffs(
        &self,
        topic_id: &TopicId,
        limit: usize,
    ) -> Result<Vec<cgear_contracts::TopicHandoffRecord>> {
        self.with_read_connection(|conn| {
            topic_handoffs::list_handoffs_for_topic(conn, topic_id, limit)
        })
    }

    pub fn get_topic_handoff(
        &self,
        handoff_id: &cgear_contracts::TopicHandoffId,
    ) -> Result<Option<cgear_contracts::TopicHandoffRecord>> {
        self.with_read_connection(|conn| topic_handoffs::get_handoff(conn, handoff_id))
    }

    pub fn create_topic_handoff_grant(
        &self,
        source_topic_id: &TopicId,
        target_topic_id: &TopicId,
        scope: cgear_contracts::TopicHandoffGrantScope,
    ) -> Result<cgear_contracts::TopicHandoffGrant> {
        let now = IsoDateTime::now();
        let mut db = self.db.lock().expect("database mutex poisoned");
        db.transaction(|tx| {
            let source = ProjectionStore::get_topic_shell(tx, source_topic_id)?
                .with_context(|| format!("Source Topic `{source_topic_id}` not found"))?;
            let target = ProjectionStore::get_topic_shell(tx, target_topic_id)?
                .with_context(|| format!("Target Topic `{target_topic_id}` not found"))?;
            if source.id == target.id {
                anyhow::bail!("A Topic cannot grant cross-Topic handoff access to itself.");
            }
            if target.status == cgear_contracts::TopicStatus::Archived {
                anyhow::bail!(
                    "Cannot grant handoff access to archived Topic `{target_topic_id}`."
                );
            }
            topic_handoffs::create_grant(tx, &source.id, &target.id, scope, &now)
        })
    }

    pub fn revoke_topic_handoff_grant(
        &self,
        source_topic_id: &TopicId,
        grant_id: &cgear_contracts::TopicHandoffGrantId,
    ) -> Result<Option<cgear_contracts::TopicHandoffGrant>> {
        let now = IsoDateTime::now();
        let mut db = self.db.lock().expect("database mutex poisoned");
        db.transaction(|tx| topic_handoffs::revoke_grant(tx, source_topic_id, grant_id, &now))
    }

    pub async fn submit_topic_handoff(
        &self,
        input: SubmitTopicHandoffInput,
    ) -> Result<TopicHandoffSubmitOutcome> {
        let _guard = self.command_lock.lock().await;
        let task_brief = input.task_brief.trim();
        let expected_output = input.expected_output.trim();
        if task_brief.is_empty() {
            return Ok(TopicHandoffSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: "`taskBrief` must be non-empty.".to_owned(),
            });
        }
        if task_brief.len() > topic_handoffs::MAX_TOPIC_HANDOFF_BRIEF_BYTES {
            return Ok(TopicHandoffSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: format!(
                    "`taskBrief` exceeds maximum allowed size ({} bytes).",
                    topic_handoffs::MAX_TOPIC_HANDOFF_BRIEF_BYTES
                ),
            });
        }
        if expected_output.is_empty() {
            return Ok(TopicHandoffSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: "`expectedOutput` must be non-empty.".to_owned(),
            });
        }
        if expected_output.len() > topic_handoffs::MAX_TOPIC_HANDOFF_EXPECTED_OUTPUT_BYTES {
            return Ok(TopicHandoffSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: format!(
                    "`expectedOutput` exceeds maximum allowed size ({} bytes).",
                    topic_handoffs::MAX_TOPIC_HANDOFF_EXPECTED_OUTPUT_BYTES
                ),
            });
        }
        if input.source_topic_id == input.target_topic_id {
            return Ok(TopicHandoffSubmitOutcome::Rejected {
                code: "invalid_arguments",
                message: "A Topic Lead cannot hand off a task to its own Topic.".to_owned(),
            });
        }
        let sender_agent_raw = input
            .sender_agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Lead");
        let sender_agent_sanitized =
            crate::topic_prompt::sanitize_inline_field(sender_agent_raw);
        let (sender_slice, _) = crate::topic_prompt::utf8_safe_truncate(
            &sender_agent_sanitized,
            topic_handoffs::MAX_TOPIC_HANDOFF_SENDER_AGENT_BYTES,
        );
        let sender_agent = if sender_slice.is_empty() {
            "Lead".to_owned()
        } else {
            sender_slice.to_owned()
        };

        let now = IsoDateTime::now();
        let mut outcome: Option<TopicHandoffSubmitOutcome> = None;
        self.sink.write_internal_with(|tx| {
            if topic_asks::is_topic_ask_run(tx, &input.source_thread_id, &input.source_run_id)? {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "loop_prevented",
                    message: "Cannot initiate a cross-Topic handoff while answering a read-only cross-Topic ask.".to_owned(),
                });
                return Ok(InternalWrite::default());
            }
            if topic_handoffs::is_topic_handoff_reply_run(
                tx,
                &input.source_thread_id,
                &input.source_run_id,
            )? {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "loop_prevented",
                    message: "Cannot initiate another cross-Topic handoff while processing an automatic handoff reply.".to_owned(),
                });
                return Ok(InternalWrite::default());
            }
            let Some(source_topic) =
                ProjectionStore::get_topic_shell(tx, &input.source_topic_id)?
            else {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "not_found",
                    message: format!("Source Topic `{}` not found.", input.source_topic_id),
                });
                return Ok(InternalWrite::default());
            };
            if source_topic.automation_paused {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "source_paused",
                    message: format!(
                        "Cannot hand off task while Topic `{}` ({}) automation is paused.",
                        source_topic.title, source_topic.id
                    ),
                });
                return Ok(InternalWrite::default());
            }
            let Some(target_topic) =
                ProjectionStore::get_topic_shell(tx, &input.target_topic_id)?
            else {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "not_found",
                    message: format!("Target Topic `{}` not found.", input.target_topic_id),
                });
                return Ok(InternalWrite::default());
            };
            if target_topic.status == cgear_contracts::TopicStatus::Archived {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "target_archived",
                    message: format!(
                        "Target Topic `{}` ({}) is archived and cannot receive cross-Topic handoffs.",
                        target_topic.title, target_topic.id
                    ),
                });
                return Ok(InternalWrite::default());
            }

            let handoff_id = cgear_contracts::TopicHandoffId::generate();
            let (hop_depth, root_handoff_id, mut visited_topic_ids) =
                match topic_handoffs::active_incoming_handoff(
                    tx,
                    &input.source_thread_id,
                    &input.source_run_id,
                )? {
                    Some(parent) => {
                        let next_hop = parent.hop_depth.saturating_add(1);
                        let mut visited = parent.visited_topic_ids;
                        if !visited.contains(&source_topic.id) {
                            visited.push(source_topic.id.clone());
                        }
                        if visited.contains(&target_topic.id) {
                            outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                                code: "loop_prevented",
                                message: format!(
                                    "Cross-Topic handoff cycle detected: Topic `{}` ({}) is already in this handoff chain.",
                                    target_topic.title, target_topic.id
                                ),
                            });
                            return Ok(InternalWrite::default());
                        }
                        if next_hop > topic_handoffs::MAX_TOPIC_HANDOFF_HOPS {
                            outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                                code: "loop_prevented",
                                message: format!(
                                    "Cross-Topic handoff hop limit exceeded ({} max hops).",
                                    topic_handoffs::MAX_TOPIC_HANDOFF_HOPS
                                ),
                            });
                            return Ok(InternalWrite::default());
                        }
                        (next_hop, parent.root_handoff_id, visited)
                    }
                    None => (1, handoff_id.clone(), vec![source_topic.id.clone()]),
                };
            visited_topic_ids.push(target_topic.id.clone());

            let mut events = Vec::new();
            let mut effects = Vec::new();
            if !try_consume_topic_auto_turn_budget(tx, &source_topic, &now, &mut events)? {
                outcome = Some(TopicHandoffSubmitOutcome::Rejected {
                    code: "auto_turn_budget_exhausted",
                    message: format!(
                        "Source Topic `{}` exhausted its max_auto_turns_per_human_turn budget ({}) and was paused.",
                        source_topic.title, source_topic.max_auto_turns_per_human_turn
                    ),
                });
                return Ok(InternalWrite {
                    events,
                    effects,
                    ..Default::default()
                });
            }

            let deliverables = topic_handoffs::sanitize_deliverables(
                input.deliverables,
                &source_topic.id,
                &source_topic.title,
            );
            let mut handoff = cgear_contracts::TopicHandoffRecord {
                id: handoff_id,
                source_topic_id: source_topic.id.clone(),
                source_topic_title: source_topic.title.clone(),
                source_thread_id: input.source_thread_id.clone(),
                source_run_id: input.source_run_id.clone(),
                source_card_item_id: None,
                target_topic_id: target_topic.id.clone(),
                target_topic_title: target_topic.title.clone(),
                target_thread_id: target_topic.lead_thread_id.clone(),
                target_run_id: None,
                sender_agent,
                task_brief: task_brief.to_owned(),
                expected_output: expected_output.to_owned(),
                hop_depth,
                root_handoff_id,
                visited_topic_ids,
                status: cgear_contracts::TopicHandoffStatus::PendingApproval,
                reply_summary: None,
                deliverables,
                reply_truncated: false,
                reply_total_bytes: None,
                reply_item_id: None,
                error: None,
                grant_id: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                dispatched_at: None,
                replied_at: None,
            };

            let active_grant =
                topic_handoffs::find_active_grant(tx, &source_topic.id, &target_topic.id)?;
            let Some(grant) = active_grant else {
                topic_handoffs::insert_handoff(tx, &handoff)?;
                topic_handoffs::upsert_source_outgoing_card_tx(tx, &mut handoff, &now, &mut events)?;
                outcome = Some(TopicHandoffSubmitOutcome::ApprovalRequired(handoff));
                return Ok(InternalWrite {
                    events,
                    effects,
                    ..Default::default()
                });
            };

            topic_handoffs::consume_grant_if_once(tx, &grant, &now)?;
            handoff.grant_id = Some(grant.id);
            handoff.status = cgear_contracts::TopicHandoffStatus::Dispatched;
            topic_handoffs::insert_handoff(tx, &handoff)?;
            let session_active = self.session_active_check();
            topic_handoffs::dispatch_handoff_to_target_tx(
                tx,
                &mut handoff,
                &target_topic,
                self.config.host_max_runtime_mode,
                session_active.as_deref(),
                &now,
                &mut events,
                &mut effects,
            )?;

            outcome = Some(TopicHandoffSubmitOutcome::Dispatched {
                handoff,
                target_paused: target_topic.automation_paused,
            });
            Ok(InternalWrite {
                events,
                effects,
                ..Default::default()
            })
        })?;

        let result = outcome.unwrap_or_else(|| TopicHandoffSubmitOutcome::Rejected {
            code: "internal",
            message: "Cross-Topic handoff submission produced no outcome.".to_owned(),
        });
        if matches!(result, TopicHandoffSubmitOutcome::ApprovalRequired(_)) {
            self.publish_attention_snapshot();
        }
        Ok(result)
    }

    pub async fn respond_topic_handoff_approval(
        &self,
        source_topic_id: &TopicId,
        handoff_id: &cgear_contracts::TopicHandoffId,
        decision: cgear_contracts::TopicHandoffApprovalDecision,
    ) -> Result<Result<cgear_contracts::TopicHandoffRecord, (u16, String)>> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut response: Option<Result<cgear_contracts::TopicHandoffRecord, (u16, String)>> = None;
        self.sink.write_internal_with(|tx| {
            let Some(mut handoff) = topic_handoffs::get_handoff(tx, handoff_id)? else {
                response = Some(Err((404, format!("Topic handoff `{handoff_id}` not found."))));
                return Ok(InternalWrite::default());
            };
            if &handoff.source_topic_id != source_topic_id {
                response = Some(Err((
                    404,
                    format!(
                        "Topic handoff `{handoff_id}` does not belong to Topic `{source_topic_id}`."
                    ),
                )));
                return Ok(InternalWrite::default());
            }
            if handoff.status != cgear_contracts::TopicHandoffStatus::PendingApproval {
                response = Some(Err((
                    409,
                    format!(
                        "Topic handoff `{handoff_id}` is no longer pending approval (status: {}).",
                        handoff.status.as_str()
                    ),
                )));
                return Ok(InternalWrite::default());
            }
            let mut events = Vec::new();
            let mut effects = Vec::new();
            match decision {
                cgear_contracts::TopicHandoffApprovalDecision::Deny => {
                    tx.execute(
                        "UPDATE topic_handoffs SET status = 'rejected', updated_at = ?1 WHERE id = ?2",
                        params![now.as_str(), handoff.id.as_str()],
                    )?;
                    handoff.status = cgear_contracts::TopicHandoffStatus::Rejected;
                    handoff.updated_at = now.clone();
                    topic_handoffs::upsert_source_outgoing_card_tx(
                        tx,
                        &mut handoff,
                        &now,
                        &mut events,
                    )?;
                    response = Some(Ok(handoff));
                }
                cgear_contracts::TopicHandoffApprovalDecision::AllowOnce
                | cgear_contracts::TopicHandoffApprovalDecision::AllowAlways => {
                    let Some(target_topic) =
                        ProjectionStore::get_topic_shell(tx, &handoff.target_topic_id)?
                    else {
                        let msg = "Target Topic not found.";
                        tx.execute(
                            "UPDATE topic_handoffs SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                            params![msg, now.as_str(), handoff.id.as_str()],
                        )?;
                        handoff.status = cgear_contracts::TopicHandoffStatus::Failed;
                        handoff.error = Some(msg.to_owned());
                        handoff.updated_at = now.clone();
                        topic_handoffs::upsert_source_outgoing_card_tx(
                            tx,
                            &mut handoff,
                            &now,
                            &mut events,
                        )?;
                        response = Some(Err((404, msg.to_owned())));
                        return Ok(InternalWrite {
                            events,
                            effects,
                            ..Default::default()
                        });
                    };
                    if target_topic.status == cgear_contracts::TopicStatus::Archived {
                        let msg = "Target Topic is archived.";
                        tx.execute(
                            "UPDATE topic_handoffs SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
                            params![msg, now.as_str(), handoff.id.as_str()],
                        )?;
                        handoff.status = cgear_contracts::TopicHandoffStatus::Failed;
                        handoff.error = Some(msg.to_owned());
                        handoff.updated_at = now.clone();
                        topic_handoffs::upsert_source_outgoing_card_tx(
                            tx,
                            &mut handoff,
                            &now,
                            &mut events,
                        )?;
                        response = Some(Err((409, msg.to_owned())));
                        return Ok(InternalWrite {
                            events,
                            effects,
                            ..Default::default()
                        });
                    }
                    let scope = match decision {
                        cgear_contracts::TopicHandoffApprovalDecision::AllowOnce => {
                            cgear_contracts::TopicHandoffGrantScope::Once
                        }
                        cgear_contracts::TopicHandoffApprovalDecision::AllowAlways => {
                            cgear_contracts::TopicHandoffGrantScope::Always
                        }
                        cgear_contracts::TopicHandoffApprovalDecision::Deny => unreachable!(),
                    };
                    let grant = topic_handoffs::create_grant(
                        tx,
                        &handoff.source_topic_id,
                        &handoff.target_topic_id,
                        scope,
                        &now,
                    )?;
                    topic_handoffs::consume_grant_if_once(tx, &grant, &now)?;
                    handoff.grant_id = Some(grant.id);
                    let session_active = self.session_active_check();
                    topic_handoffs::dispatch_handoff_to_target_tx(
                        tx,
                        &mut handoff,
                        &target_topic,
                        self.config.host_max_runtime_mode,
                        session_active.as_deref(),
                        &now,
                        &mut events,
                        &mut effects,
                    )?;
                    response = Some(Ok(handoff));
                }
            }
            Ok(InternalWrite {
                events,
                effects,
                ..Default::default()
            })
        })?;
        self.publish_attention_snapshot();
        Ok(response.unwrap_or_else(|| Err((500, "No approval response produced.".to_owned()))))
    }

    pub fn is_thread_member_of_topic(
        &self,
        thread_id: &ThreadId,
        topic_id: &TopicId,
    ) -> Result<bool> {
        self.with_read_connection(|conn| {
            ProjectionStore::is_thread_member_of_topic(conn, thread_id, topic_id)
        })
    }

    /// Idempotently links an issue to a thread and broadcasts `ThreadUpdated`.
    pub fn link_thread_issue(
        &self,
        link: &cgear_contracts::ThreadIssueLink,
    ) -> Result<(cgear_contracts::ThreadIssueLink, bool)> {
        let mut outcome: Option<(cgear_contracts::ThreadIssueLink, bool)> = None;
        self.sink.write_internal_with(|tx| {
            let (saved, already_linked) = ProjectionStore::link_thread_issue(tx, link)?;
            let mut events = Vec::new();
            if let Some(shell) = ProjectionStore::get_thread_shell(tx, &link.thread_id)? {
                events.push(thread_event(
                    &link.thread_id,
                    OrchestrationEvent::ThreadUpdated { thread: shell },
                ));
            }
            outcome = Some((saved, already_linked));
            Ok(InternalWrite {
                command_id: None,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            })
        })?;
        outcome.context("link_thread_issue outcome missing")
    }

    /// Unlinks an issue from a thread and broadcasts `ThreadUpdated` if removed.
    pub fn unlink_thread_issue(
        &self,
        thread_id: &ThreadId,
        host: &str,
        repository: &str,
        number: u64,
    ) -> Result<bool> {
        let mut was_linked = false;
        self.sink.write_internal_with(|tx| {
            let removed = ProjectionStore::unlink_thread_issue(tx, thread_id, host, repository, number)?;
            was_linked = removed;
            let mut events = Vec::new();
            if removed
                && let Some(shell) = ProjectionStore::get_thread_shell(tx, thread_id)?
            {
                events.push(thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread: shell },
                ));
            }
            Ok(InternalWrite {
                command_id: None,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            })
        })?;
        Ok(was_linked)
    }

    /// Re-reads a thread shell and broadcasts `ThreadUpdated` to shell and thread streams.
    /// Used after out-of-band link mutations (such as `thread_pull_requests`).
    pub fn broadcast_thread_updated(&self, thread_id: &ThreadId) -> Result<()> {
        self.sink.write_internal_with(|tx| {
            let mut events = Vec::new();
            if let Some(shell) = ProjectionStore::get_thread_shell(tx, thread_id)? {
                events.push(thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread: shell },
                ));
            }
            Ok(InternalWrite {
                command_id: None,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            })
        })?;
        Ok(())
    }

    /// Atomically transfers an active worktree `WorkspaceBinding` from `source_thread_id`
    /// to `target_thread_id` in the same project, detaching `source_thread_id`.
    /// Rejects archived threads, fenced peer links, handoff locks, active runs (unless
    /// matching `allowed_source_run_id`), cross-project targets, or a target already
    /// bound to a worktree.
    pub fn handoff_worktree(
        &self,
        source_thread_id: &ThreadId,
        target_thread_id: &ThreadId,
        allowed_source_run_id: Option<&RunId>,
    ) -> Result<WorkspaceBinding> {
        if source_thread_id == target_thread_id {
            anyhow::bail!("source and target threads must be different");
        }
        let mut transferred: Option<WorkspaceBinding> = None;
        self.sink.write_internal_with(|tx| {
            let mut source = ProjectionStore::get_thread_shell(tx, source_thread_id)?
                .with_context(|| format!("source thread {source_thread_id} not found"))?;
            let mut target = ProjectionStore::get_thread_shell(tx, target_thread_id)?
                .with_context(|| format!("target thread {target_thread_id} not found"))?;
            if source.archived_at.is_some() {
                anyhow::bail!("source thread {source_thread_id} is archived");
            }
            if target.archived_at.is_some() {
                anyhow::bail!("target thread {target_thread_id} is archived");
            }
            if source.project_id != target.project_id {
                anyhow::bail!(
                    "cannot hand off worktree across projects ({:?} -> {:?})",
                    source.project_id,
                    target.project_id
                );
            }
            if source.link_origin.as_ref().is_some_and(|l| l.fenced) {
                anyhow::bail!("source thread {source_thread_id} is fenced by a peer link");
            }
            if target.link_origin.as_ref().is_some_and(|l| l.fenced) {
                anyhow::bail!("target thread {target_thread_id} is fenced by a peer link");
            }
            if let Some(reason) = check_handoff_mutation_lock(&source) {
                anyhow::bail!("source thread {source_thread_id}: {reason}");
            }
            if let Some(reason) = check_handoff_mutation_lock(&target) {
                anyhow::bail!("target thread {target_thread_id}: {reason}");
            }
            if let Some(ref active) = source.active_run_id
                && allowed_source_run_id != Some(active)
            {
                anyhow::bail!("cannot hand off worktree while source thread has an active run ({active})");
            }
            if let Some(ref active) = target.active_run_id {
                anyhow::bail!("cannot hand off worktree while target thread has an active run ({active})");
            }
            let binding = match source.workspace.clone() {
                Some(ws) if ws.mode == WorkspaceMode::Worktree => ws,
                _ => anyhow::bail!("source thread {source_thread_id} does not own an active worktree"),
            };
            if target
                .workspace
                .as_ref()
                .is_some_and(|ws| ws.mode == WorkspaceMode::Worktree)
            {
                anyhow::bail!("target thread {target_thread_id} is already attached to a worktree");
            }

            let now = IsoDateTime::now();
            source.workspace = None;
            source.updated_at = now.clone();
            target.workspace = Some(binding.clone());
            target.updated_at = now;

            ProjectionStore::upsert_thread(tx, &source)?;
            ProjectionStore::upsert_thread(tx, &target)?;
            transferred = Some(binding);
            Ok(InternalWrite {
                command_id: None,
                events: vec![
                    thread_event(source_thread_id, OrchestrationEvent::ThreadUpdated { thread: source }),
                    thread_event(target_thread_id, OrchestrationEvent::ThreadUpdated { thread: target }),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            })
        })?;
        transferred.context("handoff_worktree outcome missing")
    }

    pub fn get_thread_detail(&self, thread_id: &ThreadId) -> Result<Option<ThreadDetail>> {
        self.with_read_transaction(|tx| ProjectionStore::get_thread_detail(tx, thread_id))
    }

    pub fn get_turn_item(
        &self,
        thread_id: &ThreadId,
        item_id: &TurnItemId,
    ) -> Result<Option<TurnItem>> {
        self.with_read_connection(|conn| {
            ProjectionStore::get_turn_item_for_thread(conn, thread_id, item_id)
        })
    }

    pub fn get_thread_items_page(
        &self,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        limit: usize,
    ) -> Result<Option<ThreadItemsPage>> {
        self.with_read_transaction(|tx| {
            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                return Ok(None);
            }
            Ok(Some(ProjectionStore::list_turn_items_page(
                tx,
                thread_id,
                before_item_id,
                limit,
            )?))
        })
    }

    pub fn get_thread_items_page_with_policy(
        &self,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        policy: crate::projection::ThreadHistoryPagePolicy,
    ) -> Result<Option<ThreadItemsPage>> {
        self.with_read_transaction(|tx| {
            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                return Ok(None);
            }
            Ok(Some(ProjectionStore::list_turn_items_with_policy(
                tx,
                thread_id,
                before_item_id,
                policy,
            )?))
        })
    }

    pub fn get_thread_items_until(
        &self,
        thread_id: &ThreadId,
        before_item_id: Option<&str>,
        until_item_id: &str,
    ) -> Result<Option<ThreadItemsPage>> {
        self.with_read_transaction(|tx| {
            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                return Ok(None);
            }
            Ok(Some(ProjectionStore::list_turn_items_until_item(
                tx,
                thread_id,
                before_item_id,
                until_item_id,
            )?))
        })
    }

    pub fn search_threads(
        &self,
        query: &str,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<ThreadSearchResult> {
        self.with_read_connection(|conn| {
            ProjectionStore::search_threads(conn, query, project_id, limit)
        })
    }

    pub fn list_delegated_tasks(
        &self,
        parent_thread_id: &ThreadId,
    ) -> Result<Vec<DelegatedTaskRecord>> {
        self.with_read_connection(|conn| {
            ProjectionStore::list_delegated_tasks(conn, parent_thread_id)
        })
    }

    pub fn get_delegated_task(
        &self,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        self.with_read_connection(|conn| ProjectionStore::get_delegated_task(conn, task_id))
    }

    /// Dispatches a command with the host's configured maximum runtime mode.
    pub async fn dispatch(&self, command: OrchestrationCommand) -> Result<CommandReceipt> {
        self.dispatch_with_ceiling(command, self.config.host_max_runtime_mode)
            .await
    }

    /// Dispatches a command with an explicit caller runtime-mode ceiling (e.g., from a
    /// paired device session). Effective mode is strictly narrowed against both the host
    /// ceiling and the caller ceiling (and parent thread mode for child threads).
    pub async fn dispatch_with_ceiling(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
    ) -> Result<CommandReceipt> {
        self.dispatch_with_origin(command, caller_max_mode, None)
            .await
    }

    /// Dispatches a command with an explicit caller runtime-mode ceiling and authenticated
    /// session ID so Topic Lead runs can freeze an auditable `DelegationGrant`.
    pub async fn dispatch_with_session(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
        caller_session_id: Option<String>,
    ) -> Result<CommandReceipt> {
        self.dispatch_internal(
            command,
            caller_max_mode,
            None,
            None,
            None,
            caller_session_id,
            None,
        )
        .await
    }

    pub async fn dispatch_with_origin_and_session(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
        caller_link_origin: Option<LinkOrigin>,
        caller_session_id: Option<String>,
    ) -> Result<CommandReceipt> {
        self.dispatch_internal(
            command,
            caller_max_mode,
            caller_link_origin,
            None,
            None,
            caller_session_id,
            None,
        )
        .await
    }

    pub async fn dispatch_with_origin(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
        caller_link_origin: Option<LinkOrigin>,
    ) -> Result<CommandReceipt> {
        self.dispatch_internal(
            command,
            caller_max_mode,
            caller_link_origin,
            None,
            None,
            None,
            None,
        )
        .await
    }

    pub(crate) async fn dispatch_steer_fallback(
        &self,
        command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
        inherited_grant: Option<cgear_contracts::DelegationGrant>,
        notification: Option<DelegatedNotification>,
        target_run_id: &RunId,
    ) -> Result<CommandReceipt> {
        let session_id = inherited_grant
            .as_ref()
            .and_then(|g| g.granted_by_session_id.clone());
        self.dispatch_internal(
            command,
            caller_max_mode,
            None,
            Some(Precondition::SteerFallback(target_run_id)),
            notification,
            session_id,
            inherited_grant,
        )
        .await
    }

    pub async fn resume_after_usage_limit(
        &self,
        thread_id: ThreadId,
        failed_run_id: &RunId,
    ) -> Result<CommandReceipt> {
        let command = OrchestrationCommand::RunSendMessage {
            command_id: crate::effect_worker::usage_limit_resume_command_id(&thread_id, failed_run_id),
            thread_id,
            run_id: RunId::generate(),
            text: "Continue where you left off.".to_owned(),
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        };
        self.dispatch_internal(command, self.config.host_max_runtime_mode, None, Some(Precondition::UsageLimit(failed_run_id)), None, None, None).await
    }

    /// On-demand context compaction for `thread_id`.
    ///
    /// Persists a compaction boundary note so subsequent provider turns start from the
    /// compacted summary plus recent turns instead of replaying full unbounded history.
    pub async fn compact_thread(
        &self,
        thread_id: ThreadId,
        summary: Option<String>,
    ) -> Result<CommandReceipt> {
        self.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id,
            summary,
        })
        .await
    }

    /// Cancels a pending usage-limit auto-recovery on `thread_id`.
    ///
    /// Returns `Ok(true)` when a pending recovery was cancelled, or `Ok(false)` when none
    /// was active.
    pub async fn cancel_limit_recovery(&self, thread_id: ThreadId) -> Result<bool> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut cancelled = false;
        self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                anyhow::bail!("thread {thread_id} not found");
            };
            let Some(recovery) = thread.limit_recovery.take() else {
                return Ok(InternalWrite::default());
            };
            let note = make_system_note(
                &thread_id,
                Some(recovery.failed_run_id),
                "Usage-limit auto-resume cancelled.".to_owned(),
                &now,
            );
            ProjectionStore::upsert_turn_item(tx, &note)?;
            thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
            thread.updated_at = now.clone();
            ProjectionStore::upsert_thread(tx, &thread)?;
            cancelled = true;
            Ok(InternalWrite {
                events: vec![
                    thread_event(&thread_id, OrchestrationEvent::TurnItemUpserted { item: note }),
                    thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                ..Default::default()
            })
        })?;
        Ok(cancelled)
    }

    /// Immediately retries a thread's pending usage-limit recovery run, bypassing the
    /// countdown wait while preserving idempotency and run eligibility checks.
    pub async fn retry_limit_recovery_now(&self, thread_id: ThreadId) -> Result<CommandReceipt> {
        let failed_run_id = self.with_read_connection(|conn| {
            let thread = ProjectionStore::get_thread_shell(conn, &thread_id)?
                .with_context(|| format!("thread {thread_id} not found"))?;
            let recovery = thread
                .limit_recovery
                .with_context(|| format!("thread {thread_id} has no pending usage-limit recovery"))?;
            Ok(recovery.failed_run_id)
        })?;
        self.resume_after_usage_limit(thread_id, &failed_run_id).await
    }

    /// Scans threads with a persisted `limit_recovery` entry whose `resume_at <= now`,
    /// clears stale/ineligible/overdue entries, and dispatches deterministic retry commands
    /// for eligible threads. Safe to call repeatedly and across process restarts.
    pub async fn process_due_limit_recoveries(&self, now: &IsoDateTime) -> Result<usize> {
        let now_dt = chrono::DateTime::parse_from_rfc3339(now.as_str())
            .context("invalid `now` RFC3339 timestamp for limit recovery sweep")?;
        let now_ms = now_dt.timestamp_millis();
        let due_candidates: Vec<(ThreadId, cgear_contracts::LimitRecoveryState, bool)> =
            self.with_read_transaction(|conn| {
                let threads = ProjectionStore::list_threads_with_limit_recovery(conn)?;
                let mut out = Vec::new();
                for thread in threads {
                    let Some(recovery) = thread.limit_recovery else {
                        continue;
                    };
                    let (is_due, overdue) =
                        match chrono::DateTime::parse_from_rfc3339(recovery.resume_at.as_str()) {
                            Ok(resume_dt) => {
                                let resume_ms = resume_dt.timestamp_millis();
                                (resume_ms <= now_ms, now_ms - resume_ms > MAX_OVERDUE_ARM_MS)
                            }
                            Err(_) => (true, false),
                        };
                    if !is_due {
                        continue;
                    }
                    let eligible = !overdue
                        && crate::effect_worker::is_usage_limit_retry_eligible(
                            conn,
                            &thread.id,
                            &recovery.failed_run_id,
                        )?;
                    out.push((thread.id, recovery, eligible));
                }
                Ok(out)
            })?;

        let mut resumed = 0usize;
        for (thread_id, recovery, eligible) in due_candidates {
            if !eligible {
                self.clear_limit_recovery_if_matches(&thread_id, &recovery.failed_run_id, now);
                continue;
            }
            match self
                .resume_after_usage_limit(thread_id.clone(), &recovery.failed_run_id)
                .await
            {
                Ok(receipt) if receipt.status == CommandReceiptStatus::Accepted => {
                    resumed += 1;
                }
                Ok(_) => {
                    // Raced with a state change (user turn, interrupt, archive, settle).
                    self.clear_limit_recovery_if_matches(&thread_id, &recovery.failed_run_id, now);
                }
                Err(err) => {
                    tracing::warn!(
                        thread_id = %thread_id,
                        failed_run_id = %recovery.failed_run_id,
                        error = %err,
                        "failed to dispatch due usage-limit recovery"
                    );
                }
            }
        }
        Ok(resumed)
    }

    fn clear_limit_recovery_if_matches(
        &self,
        thread_id: &ThreadId,
        failed_run_id: &RunId,
        now: &IsoDateTime,
    ) {
        let _ = self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                return Ok(InternalWrite::default());
            };
            if thread
                .limit_recovery
                .as_ref()
                .is_none_or(|r| &r.failed_run_id != failed_run_id)
            {
                return Ok(InternalWrite::default());
            }
            thread.limit_recovery = None;
            thread.updated_at = now.clone();
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(InternalWrite {
                events: vec![thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                ..Default::default()
            })
        });
    }

    pub(crate) async fn dispatch_worker_message(
        &self,
        command: OrchestrationCommand,
        notification: Option<DelegatedNotification>,
    ) -> Result<CommandReceipt> {
        self.dispatch_internal(command, self.config.host_max_runtime_mode, None, None, notification, None, None).await
    }

    async fn dispatch_internal(
        &self,
        mut command: OrchestrationCommand,
        caller_max_mode: RuntimeMode,
        caller_link_origin: Option<LinkOrigin>,
        precondition: Option<Precondition<'_>>,
        notification: Option<DelegatedNotification>,
        caller_session_id: Option<String>,
        explicit_grant: Option<cgear_contracts::DelegationGrant>,
    ) -> Result<CommandReceipt> {
        match &mut command {
            OrchestrationCommand::RunSendMessage { attachments, .. } if !attachments.is_empty() => {
                if let Some(store) = self.attachment_store() {
                    let offloaded = store.offload_attachments(std::mem::take(attachments))?;
                    *attachments = offloaded;
                }
            }
            OrchestrationCommand::TopicBroadcastMessage { attachments, .. }
                if !attachments.is_empty() =>
            {
                if let Some(store) = self.attachment_store() {
                    let offloaded = store.offload_attachments(std::mem::take(attachments))?;
                    *attachments = offloaded;
                }
            }
            OrchestrationCommand::RunEditQueued {
                attachments: Some(attachments),
                ..
            } if !attachments.is_empty() => {
                if let Some(store) = self.attachment_store() {
                    let offloaded = store.offload_attachments(std::mem::take(attachments))?;
                    *attachments = offloaded;
                }
            }
            _ => {}
        }
        let expected_receipt = CommandReceiptExpectation::from_command(&command);
        // A host lookup or git fetch may stall. Only the final local checkout belongs
        // under the global command lock. Recheck the receipt and project afterwards.
        let pr_base = if let OrchestrationCommand::ThreadCreate {
            command_id, project_id: Some(project_id), thread_id, worktree_pull_request: Some(selection),
            workspace_mode, workspace_backend, worktree_base_ref: None,
            worktree_repositories, worktree_branch: None | Some(WorktreeBranch::New { .. }), ..
        } = &command
            && worktree_repositories.is_empty()
            && effective_workspace_mode_for_backend(*workspace_mode, *workspace_backend)
                == Some(WorkspaceMode::Worktree)
        {
            if let Some(existing) = self.with_read_connection(|conn| {
                if let Some(existing) = ProjectionStore::get_command_receipt(conn, command_id)? {
                    verify_existing_command_receipt(conn, &expected_receipt, &existing)?;
                    return Ok(Some(existing));
                }
                Ok(None)
            })? {
                return Ok(existing);
            }
            if let (Some(backend), Some(project), None) = (
                self.workspace_backend(), self.get_project_shell(project_id)?, self.get_thread_shell(thread_id)?,
            ) {
                let root = project.workspace_root;
                let requested_backend = self.resolve_requested_workspace_backend(*workspace_backend);
                let result = backend
                    .fetch_pull_request_base_for(requested_backend, &root, selection)
                    .await;
                Some((root, result))
            } else {
                None
            }
        } else {
            None
        };
        let max_mode_pre_lock = narrow_runtime_mode(self.config.host_max_runtime_mode, caller_max_mode);
        let pre_lock_fencing_origin = caller_link_origin.as_ref().filter(|o| o.fenced);
        let layerfs_prewarm = if let Some(backend) = self.workspace_backend() {
            let explicit_backend = match &command {
                OrchestrationCommand::ThreadCreate { workspace_backend, .. }
                | OrchestrationCommand::ThreadFork { workspace_backend, .. }
                | OrchestrationCommand::DelegatedTaskCreate { workspace_backend, .. } => {
                    *workspace_backend
                }
                _ => None,
            };
            let requested_backend = self.resolve_command_workspace_backend(&command, explicit_backend);
            if requested_backend == WorkspaceBackendKind::Layerfs {
                let command_id = command.command_id();
                if let Some(existing) = self.with_read_connection(|conn| {
                    if let Some(existing) = ProjectionStore::get_command_receipt(conn, command_id)? {
                        verify_existing_command_receipt(conn, &expected_receipt, &existing)?;
                        return Ok(Some(existing));
                    }
                    Ok(None)
                })? {
                    return Ok(existing);
                }
                if let Ok(Some((_target_thread_id, root))) = self.resolve_workspace_target(
                    &command,
                    pre_lock_fencing_origin,
                    max_mode_pre_lock,
                    caller_session_id.as_deref(),
                ) {
                    let skips_prewarm = matches!(
                        &command,
                        OrchestrationCommand::DelegatedTaskCreate {
                            from_snapshot: Some(_),
                            ..
                        }
                    ) || self
                        .resolve_layerfs_parent_fork(&command)
                        .ok()
                        .flatten()
                        .is_some();
                    if skips_prewarm {
                        None
                    } else {
                        let result = backend
                            .prewarm_project_for(WorkspaceBackendKind::Layerfs, &root)
                            .await;
                        Some((root, result))
                    }
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        let mut _snapshot_prep_guard: Option<tokio::sync::OwnedMutexGuard<()>> = None;
        let pre_prepared_snapshot = if let OrchestrationCommand::DelegatedTaskCreate {
            command_id,
            parent_thread_id,
            child_thread_id,
            isolation,
            workspace_backend,
            target_thread_id: None,
            from_snapshot: Some(_),
            ..
        } = &command
            && *isolation != Some(WorkspaceMode::Shared)
            && *workspace_backend != Some(WorkspaceBackendKind::GitWorktree)
            && let Some(backend) = self.workspace_backend()
        {
            let prep_lock = self.snapshot_prep_lock_for(child_thread_id);
            _snapshot_prep_guard = Some(prep_lock.lock_owned().await);
            if let Some(existing) = self.with_read_connection(|conn| {
                if let Some(existing) = ProjectionStore::get_command_receipt(conn, command_id)? {
                    verify_existing_command_receipt(conn, &expected_receipt, &existing)?;
                    return Ok(Some(existing));
                }
                Ok(None)
            })? {
                return Ok(existing);
            }
            match self.resolve_workspace_target(
                &command,
                pre_lock_fencing_origin,
                max_mode_pre_lock,
                caller_session_id.as_deref(),
            ) {
                Ok(Some((target_child_id, _root))) => {
                    match self.resolve_layerfs_parent_fork(&command) {
                        Ok(Some((parent_binding, at_commit, caller))) => {
                            let created_fresh = backend.worktree_path_exists_for(
                                WorkspaceBackendKind::Layerfs,
                                &target_child_id,
                            ) == Some(false);
                            let result = backend
                                .prepare_child_from_parent_for(
                                    WorkspaceBackendKind::Layerfs,
                                    &parent_binding,
                                    &target_child_id,
                                    at_commit.as_deref(),
                                    &caller,
                                    None,
                                )
                                .await
                                .map(|ws| Some((ws, created_fresh)))
                                .map_err(|err| {
                                    (
                                        parent_thread_id.to_string(),
                                        format!("{}: failed to prepare worktree: {err}", err.code()),
                                    )
                                });
                            Some(result)
                        }
                        Ok(None) => None,
                        Err(err) => Some(Err((parent_thread_id.to_string(), err.to_string()))),
                    }
                }
                _ => None,
            }
        } else {
            None
        };
        let pre_prepared_for_cleanup = pre_prepared_snapshot
            .as_ref()
            .and_then(|res| res.as_ref().ok())
            .and_then(|opt| opt.as_ref())
            .filter(|(ws, created_fresh)| *created_fresh && ws.mode == WorkspaceMode::Worktree)
            .map(|(ws, _)| ws.clone());
        let _guard = self.command_lock.lock().await;
        if let OrchestrationCommand::CheckpointRollback {
            command_id,
            thread_id,
            run_id,
        } = command
        {
            if let Some(existing) = self.with_read_connection(|conn| {
                if let Some(existing) = ProjectionStore::get_command_receipt(conn, &command_id)? {
                    verify_existing_command_receipt(conn, &expected_receipt, &existing)?;
                    return Ok(Some(existing));
                }
                Ok(None)
            })? {
                return Ok(existing);
            }
            if let Some(origin) = caller_link_origin.as_ref().filter(|o| o.fenced) {
                let allowed = self.with_read_connection(|conn| {
                    Ok(ProjectionStore::get_thread_shell(conn, &thread_id)?
                        .and_then(|t| t.link_origin)
                        .is_some_and(|existing| {
                            existing.source_environment_id == origin.source_environment_id
                                && existing.link_id == origin.link_id
                        }))
                })?;
                if !allowed {
                    let outcome = self.sink.commit_command_checked(
                        &command_id,
                        |tx, existing| {
                            verify_existing_command_receipt(tx, &expected_receipt, existing)
                        },
                        move |_| {
                            Ok(CommandDecision::Reject {
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type: "checkpointRollback".to_owned(),
                                error: "fenced peer link cannot roll back a thread owned by another origin".to_owned(),
                            })
                        },
                    )?;
                    return Ok(outcome.receipt);
                }
            }
            match self.rollback_locked(&thread_id, &run_id, Some(&command_id)).await {
                Ok(()) => {
                    return self
                        .with_read_connection(|conn| {
                            ProjectionStore::get_command_receipt(conn, &command_id)
                        })?
                        .context("missing checkpoint rollback receipt");
                }
                Err(err) => {
                    let outcome = self.sink.commit_command_checked(
                        &command_id,
                        |tx, existing| {
                            verify_existing_command_receipt(tx, &expected_receipt, existing)
                        },
                        move |_| {
                            Ok(CommandDecision::Reject {
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type: "checkpointRollback".to_owned(),
                                error: err.to_string(),
                            })
                        },
                    )?;
                    return Ok(outcome.receipt);
                }
            }
        }

        let max_mode = narrow_runtime_mode(self.config.host_max_runtime_mode, caller_max_mode);
        let command_id = command.command_id().clone();
        let fencing_origin = caller_link_origin.as_ref().filter(|o| o.fenced);

        let (prepared_workspace, worktree_created_fresh) = match self
            .prepare_workspace_if_needed(
                &command,
                fencing_origin,
                pr_base,
                layerfs_prewarm,
                pre_prepared_snapshot,
                max_mode,
                caller_session_id.as_deref(),
            )
            .await
        {
            Ok(Some((ws, created_fresh))) => (Some(ws), created_fresh),
            Ok(None) => (None, false),
            Err((aggregate_id, error)) => {
                let command_type = command.command_type().to_owned();
                let res = self.sink.commit_command_checked(
                    &command_id,
                    |tx, existing| verify_existing_command_receipt(tx, &expected_receipt, existing),
                    move |_| {
                        Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id,
                            command_type,
                            error,
                        })
                    },
                );
                drop(_guard);
                if let Some(ws) = pre_prepared_for_cleanup {
                    self.cleanup_unused_prepared_workspace(&ws).await;
                }
                return res.map(|outcome| outcome.receipt);
            }
        };

        let prepared_workspace_for_cleanup = if worktree_created_fresh {
            prepared_workspace
                .as_ref()
                .filter(|ws| ws.mode == WorkspaceMode::Worktree)
                .cloned()
        } else {
            pre_prepared_for_cleanup
        };
        let prepared = prepared_workspace.is_some() && fencing_origin.is_none();
        let mut setup_owner = None;
        let settlement_owner = match &command {
            OrchestrationCommand::ThreadSettle { thread_id, .. } => Some(thread_id.clone()),
            _ => None,
        };
        let mut terminal_owners = Vec::new();
        let mut lifecycle_cleanup: Vec<ThreadLifecycleCleanup> = Vec::new();
        let mut inserted_secret_request_id: Option<RequestId> = None;
        let mut native_fork_info: Option<(ThreadId, ThreadId, Option<RunId>)> = None;
        let outcome = match self.sink.commit_command_checked(
            &command_id,
            |tx, existing| verify_existing_command_receipt(tx, &expected_receipt, existing),
            |tx| {
                // The projection cascades project deletion to threads in this transaction.
                if let OrchestrationCommand::ProjectDelete { project_id, .. } = &command {
                    let mut ids = tx.prepare("SELECT id FROM threads WHERE project_id = ?1")?;
                    terminal_owners = ids.query_map([project_id.as_str()], |row| {
                        Ok(ThreadId::new(row.get::<_, String>(0)?))
                    })?.collect::<rusqlite::Result<Vec<_>>>()?;
                }
                let mut command = command;
                let mut notification = notification;
                if let Some(Precondition::SteerFallback(target)) = precondition
                    && !retain_owed_fallback(tx, &mut command, &mut notification, target)?
                {
                    let OrchestrationCommand::RunSendMessage { thread_id, .. } = &command else {
                        anyhow::bail!("steer fallback requires a message");
                    };
                    return Ok(CommandDecision::Commit(CommandCommit {
                        command_id: command_id.clone(),
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: command.command_type().to_owned(),
                        events: Vec::new(),
                        effects: Vec::new(),
                        notifications: Vec::new(),
                    }));
                }
                // Check the failed run in the same transaction that would start its continuation.
                if let Some(Precondition::UsageLimit(failed)) = precondition {
                    let OrchestrationCommand::RunSendMessage { thread_id, .. } = &command else {
                        anyhow::bail!("usage-limit continuation requires a message");
                    };
                    if !crate::effect_worker::is_usage_limit_retry_eligible(tx, thread_id, failed)? {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type: command.command_type().to_owned(),
                            error: "Usage-limit continuation is no longer eligible.".to_owned(),
                        });
                    }
                }
                let topic_cwd_root = self.topic_cwd_root();
                let session_active = self.session_active_check();
                let mut pending_secret_answer: Option<(RequestId, zeroize::Zeroizing<String>)> =
                    None;
                if let OrchestrationCommand::ThreadFork {
                    source_thread_id,
                    new_thread_id,
                    up_to_run_id,
                    side_chat: false,
                    ..
                } = &command
                {
                    native_fork_info = Some((
                        source_thread_id.clone(),
                        new_thread_id.clone(),
                        up_to_run_id.clone(),
                    ));
                }
                let decision = plan_command(
                    tx,
                    command,
                    max_mode,
                    caller_link_origin.as_ref(),
                    prepared_workspace,
                    &mut lifecycle_cleanup,
                    notification,
                    topic_cwd_root.as_deref(),
                    caller_session_id.as_deref(),
                    session_active.as_deref(),
                    explicit_grant,
                    &mut pending_secret_answer,
                )?;
                if let Some((req_id, secret_json)) = pending_secret_answer
                    && matches!(decision, CommandDecision::Commit(_))
                {
                    inserted_secret_request_id = Some(req_id.clone());
                    self.store_secret_answers_with_ttl(req_id, secret_json, SECRET_ANSWER_TTL);
                }
                if prepared && let CommandDecision::Commit(commit) = &decision {
                    for event in &commit.events {
                        if let OrchestrationEvent::ThreadCreated { thread } = &event.event
                            && let Some(ws) = &thread.workspace
                            && ws.mode == WorkspaceMode::Worktree
                            && setup_authorized(tx, thread, max_mode)?
                            && let Some(ref project_id) = thread.project_id
                        {
                            let settings = SettingsStore::get_project_scripts(tx, project_id)?;
                            if settings.scripts.iter().any(|s| s.source == "settings" && s.options.run_on_worktree_create) {
                                tx.execute(
                                    "INSERT INTO worktree_setup(thread_id,attempt,settings_revision,worktree_path,status)
                                     VALUES (?1,?2,?3,?4,'pending')",
                                    [thread.id.as_str(), command_id.as_str(), &settings.revision, &ws.root_path],
                                )?;
                                setup_owner = Some(thread.id.clone());
                            }
                        }
                    }
                }
                Ok(decision)
            },
        ) {
            Ok(outcome) => outcome,
            Err(err) => {
                if let Some(req_id) = inserted_secret_request_id {
                    self.secret_answers
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&req_id);
                }
                drop(_guard);
                if let Some(ws) = prepared_workspace_for_cleanup {
                    self.cleanup_unused_prepared_workspace(&ws).await;
                }
                return Err(err);
            }
        };
        if let Some(req_id) = inserted_secret_request_id
            && (outcome.already_applied || outcome.receipt.status != CommandReceiptStatus::Accepted)
        {
            self.secret_answers
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&req_id);
        }
        let cleanup = if !outcome.already_applied
            && outcome.receipt.status == CommandReceiptStatus::Accepted
        {
            // A redundant settle under a fresh command ID has no state transition.
            if let Some(owner) = settlement_owner
                && !outcome.stored_events.is_empty()
                && let Some(callback) = self.terminal_settlement.read().expect("terminal settlement poisoned").clone()
            {
                callback(&owner, &command_id);
            }
            for cleanup in &lifecycle_cleanup {
                terminal_owners.push(cleanup.thread_id.clone());
            }
            if !terminal_owners.is_empty() {
                for owner in &terminal_owners {
                    self.clear_thread_telemetry(owner);
                }
                let callback = self.terminal_cleanup.read().expect("terminal cleanup poisoned").clone();
                if let Some(callback) = callback {
                    callback(&terminal_owners);
                }
            }
            lifecycle_cleanup
        } else {
            Vec::new()
        };
        if !cleanup.is_empty() {
            let factory = self.mcp_sessions.read().expect("mcp sessions poisoned")
                .as_ref().and_then(std::sync::Weak::upgrade);
            for entry in &cleanup {
                self.clear_streaming_buffers(&entry.thread_id);
                if let Some(ref factory) = factory {
                    factory.revoke_thread(&entry.thread_id);
                }
            }
        }
        // Release command_lock before awaiting provider interrupt/close so slow CLIs
        // never stall unrelated threads.
        drop(_guard);
        if !outcome.already_applied
            && outcome.receipt.status == CommandReceiptStatus::Accepted
            && let Some((source_tid, new_tid, up_to_run_id)) = native_fork_info
        {
            self.maybe_native_fork_at_turn(&source_tid, &new_tid, up_to_run_id.as_ref())
                .await;
        }
        let prepared_unused = outcome.receipt.status == CommandReceiptStatus::Rejected
            || outcome.already_applied
            || (outcome.receipt.status == CommandReceiptStatus::Accepted
                && outcome.stored_events.is_empty());
        if prepared_unused
            && let Some(ws) = prepared_workspace_for_cleanup
        {
            self.cleanup_unused_prepared_workspace(&ws).await;
        }
        if let (Some(owner), Some(setup)) = (setup_owner, self.worktree_setup()) {
            tokio::spawn(async move {
                if let Err(error) = setup.prepare(&owner).await {
                    tracing::warn!(%owner, %error, "worktree setup failed");
                }
            });
        }
        if !cleanup.is_empty() {
            if let Some(closer) = self.session_closer() {
                for entry in &cleanup {
                    closer
                        .interrupt_and_close_thread(
                            &entry.thread_id,
                            entry.interrupt_run_id.as_ref(),
                            &entry.session_ids,
                            entry.force_close_any,
                        )
                        .await;
                }
            }
            if let Some(backend) = self.workspace_backend() {
                for entry in cleanup {
                    let Some(ws) = entry.remove_workspace else {
                        continue;
                    };
                    let handle = ws.layerfs.as_ref().map(|m| m.workspace_handle.as_str());
                    let still_referenced = self
                        .with_read_connection(|conn| {
                            let count: i64 = conn.query_row(
                                "SELECT COUNT(*) FROM threads
                                 WHERE json_extract(workspace_json, '$.rootPath') = ?1
                                    OR (?2 IS NOT NULL AND json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?2)",
                                rusqlite::params![ws.root_path.as_str(), handle],
                                |row| row.get(0),
                            )?;
                            Ok(count > 0)
                        })
                        .unwrap_or(true);
                    if !still_referenced
                        && let Err(err) = backend.remove_worktree(&ws).await
                    {
                        tracing::warn!(
                            thread_id = %entry.thread_id,
                            worktree = %ws.root_path,
                            error = %err,
                            "failed to clean up deleted side-chat sandbox workspace"
                        );
                    }
                }
            }
        }
        Ok(outcome.receipt)
    }

    fn resolve_requested_workspace_backend(
        &self,
        explicit: Option<WorkspaceBackendKind>,
    ) -> WorkspaceBackendKind {
        if let Some(kind) = explicit {
            return kind;
        }
        self.with_read_connection(|conn| {
            Ok(SettingsStore::get_server_settings(conn)?.default_workspace_backend)
        })
        .unwrap_or(WorkspaceBackendKind::GitWorktree)
    }

    fn thread_fork_inherits_layerfs(&self, command: &OrchestrationCommand) -> bool {
        let OrchestrationCommand::ThreadFork {
            source_thread_id,
            workspace_mode,
            workspace_backend: None,
            side_chat: false,
            ..
        } = command
        else {
            return false;
        };
        if *workspace_mode == Some(WorkspaceMode::Shared) {
            return false;
        }
        self.with_read_connection(|conn| {
            Ok(ProjectionStore::get_thread_shell(conn, source_thread_id)?.is_some_and(|source| {
                source.project_id.is_some()
                    && source
                        .workspace
                        .as_ref()
                        .is_some_and(|w| w.backend == WorkspaceBackendKind::Layerfs)
            }))
        })
        .unwrap_or(false)
    }

    fn resolve_command_workspace_backend(
        &self,
        command: &OrchestrationCommand,
        explicit: Option<WorkspaceBackendKind>,
    ) -> WorkspaceBackendKind {
        if let OrchestrationCommand::DelegatedTaskCreate {
            from_snapshot: Some(_),
            ..
        } = command
        {
            return explicit.unwrap_or(WorkspaceBackendKind::Layerfs);
        }
        if let Some(kind) = explicit {
            return kind;
        }
        if self.thread_fork_inherits_layerfs(command) {
            return WorkspaceBackendKind::Layerfs;
        }
        self.resolve_requested_workspace_backend(None)
    }

    fn resolve_workspace_target(
        &self,
        command: &OrchestrationCommand,
        fencing_origin: Option<&LinkOrigin>,
        max_mode: RuntimeMode,
        caller_session_id: Option<&str>,
    ) -> std::result::Result<Option<(ThreadId, String)>, (String, String)> {
        let explicit_backend = match command {
            OrchestrationCommand::ThreadCreate {
                workspace_backend, ..
            }
            | OrchestrationCommand::ThreadFork {
                workspace_backend, ..
            } => *workspace_backend,
            OrchestrationCommand::DelegatedTaskCreate {
                workspace_backend,
                from_snapshot,
                ..
            } => (*workspace_backend)
                .or_else(|| from_snapshot.is_some().then_some(WorkspaceBackendKind::Layerfs)),
            _ => None,
        }
        .or_else(|| self.thread_fork_inherits_layerfs(command).then_some(WorkspaceBackendKind::Layerfs));
        let target = match command {
            OrchestrationCommand::ThreadCreate {
                command_id,
                thread_id,
                project_id: Some(project_id),
                workspace_mode,
                ..
            } if effective_workspace_mode_for_backend(*workspace_mode, explicit_backend)
                == Some(WorkspaceMode::Worktree) =>
            {
                let Some(root) = self.with_read_connection(|conn| {
                    if ProjectionStore::get_command_receipt(conn, command_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    if ProjectionStore::get_thread_shell(conn, thread_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    Ok(ProjectionStore::get_project_shell(conn, project_id)
                        .ok()
                        .flatten()
                        .map(|project| project.workspace_root))
                })
                .map_err(|err| (thread_id.to_string(), err.to_string()))?
                else {
                    return Ok(None);
                };
                (thread_id.clone(), root)
            }
            OrchestrationCommand::ThreadFork {
                command_id,
                source_thread_id,
                new_thread_id,
                workspace_mode,
                side_chat,
                ..
            } if (!*side_chat
                || is_side_chat_cow_sandbox(*side_chat, *workspace_mode, explicit_backend))
                && effective_workspace_mode_for_backend(*workspace_mode, explicit_backend)
                    == Some(WorkspaceMode::Worktree) =>
            {
                let Some(root) = self.with_read_connection(|conn| {
                    if ProjectionStore::get_command_receipt(conn, command_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    if ProjectionStore::get_thread_shell(conn, new_thread_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    let Some(source) = ProjectionStore::get_thread_shell(conn, source_thread_id)
                        .ok()
                        .flatten()
                    else {
                        return Ok(None);
                    };
                    if check_link_origin_for_thread(fencing_origin, &source).is_some() {
                        return Ok(None);
                    }
                    let Some(source_pid) = source.project_id.as_ref() else {
                        return Ok(None);
                    };
                    Ok(ProjectionStore::get_project_shell(conn, source_pid)
                        .ok()
                        .flatten()
                        .map(|project| project.workspace_root))
                })
                .map_err(|err| (new_thread_id.to_string(), err.to_string()))?
                else {
                    return Ok(None);
                };
                (new_thread_id.clone(), root)
            }
            OrchestrationCommand::DelegatedTaskCreate {
                command_id,
                parent_thread_id,
                parent_run_id,
                child_thread_id,
                client_request_id,
                isolation,
                workspace_backend,
                target_project_id,
                target_thread_id,
                from_snapshot,
                ..
            } if effective_workspace_mode_for_backend(*isolation, explicit_backend)
                == Some(WorkspaceMode::Worktree) =>
            {
                if target_thread_id.is_some() {
                    return Ok(None);
                }
                if from_snapshot.is_some()
                    && (*isolation == Some(WorkspaceMode::Shared)
                        || *workspace_backend == Some(WorkspaceBackendKind::GitWorktree))
                {
                    return Ok(None);
                }
                let Some(root) = self.with_read_connection(|conn| {
                    if ProjectionStore::get_command_receipt(conn, command_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    if let Some(req_id) = client_request_id
                        && ProjectionStore::find_delegated_task_by_client_request(
                            conn,
                            parent_run_id,
                            req_id,
                        )
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    let Some(parent) = ProjectionStore::get_thread_shell(conn, parent_thread_id)
                        .ok()
                        .flatten()
                    else {
                        return Ok(None);
                    };
                    if check_link_origin_for_thread(fencing_origin, &parent).is_some() {
                        return Ok(None);
                    }
                    let Some(parent_run) = ProjectionStore::get_run(conn, parent_run_id)
                        .ok()
                        .flatten()
                        .filter(|run| &run.thread_id == parent_thread_id)
                    else {
                        return Ok(None);
                    };
                    if result_reports::is_result_recovery_run(conn, parent_thread_id, parent_run_id)? {
                        return Ok(None);
                    }
                    if ProjectionStore::get_thread_shell(conn, child_thread_id)
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return Ok(None);
                    }
                    let session_active = self.session_active_check();
                    let effective_project_id =
                        if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(
                            conn,
                            parent_thread_id,
                        )
                        .ok()
                        .flatten()
                        {
                            let Some(ref grant) = parent_run.delegation_grant else {
                                return Ok(None);
                            };
                            if let Some(caller_sid) = caller_session_id
                                && (grant.granted_by_session_id.as_deref() != Some(caller_sid)
                                    || grant.runtime_ceiling.is_above(max_mode))
                            {
                                return Ok(None);
                            }
                            if let Some(ref sid) = grant.granted_by_session_id
                                && is_session_revoked_in_conn(conn, session_active.as_deref(), sid)
                                    .unwrap_or(true)
                            {
                                return Ok(None);
                            }
                            match resolve_topic_delegation_project(&topic, target_project_id.as_ref()) {
                                Ok(pid) => pid,
                                Err(_) => return Ok(None),
                            }
                        } else {
                            let Some(pid) = target_project_id
                                .clone()
                                .or_else(|| parent.project_id.clone())
                            else {
                                return Ok(None);
                            };
                            pid
                        };
                    Ok(ProjectionStore::get_project_shell(conn, &effective_project_id)
                        .ok()
                        .flatten()
                        .map(|project| project.workspace_root))
                })
                .map_err(|err| (parent_thread_id.to_string(), err.to_string()))?
                else {
                    return Ok(None);
                };
                (child_thread_id.clone(), root)
            }
            _ => return Ok(None),
        };
        Ok(Some(target))
    }

    fn resolve_layerfs_parent_fork(
        &self,
        command: &OrchestrationCommand,
    ) -> Result<Option<(WorkspaceBinding, Option<String>, String)>> {
        self.with_read_connection(|conn| {
            match command {
                OrchestrationCommand::DelegatedTaskCreate {
                    parent_thread_id,
                    child_thread_id,
                    target_project_id,
                    target_thread_id: None,
                    isolation,
                    workspace_backend,
                    from_snapshot: Some(snapshot),
                    ..
                } => {
                    if *isolation == Some(WorkspaceMode::Shared) {
                        anyhow::bail!(
                            "fromSnapshot requires isolated LayerFS workspace mode (cannot use isolation: 'shared')"
                        );
                    }
                    if *workspace_backend == Some(WorkspaceBackendKind::GitWorktree) {
                        anyhow::bail!(
                            "fromSnapshot requires LayerFS workspace backend (cannot use workspaceBackend: 'git-worktree')"
                        );
                    }
                    let Some(parent) = ProjectionStore::get_thread_shell(conn, parent_thread_id)?
                    else {
                        return Ok(None);
                    };
                    let topic =
                        ProjectionStore::get_topic_by_lead_thread_id(conn, parent_thread_id)?;
                    let effective_project_id = if let Some(ref topic) = topic {
                        resolve_topic_delegation_project(topic, target_project_id.as_ref())
                            .map_err(anyhow::Error::msg)?
                    } else {
                        parent
                            .project_id
                            .clone()
                            .or_else(|| target_project_id.clone())
                            .ok_or_else(|| {
                                anyhow::anyhow!(
                                    "parent thread has no projectId; bind a project before delegating"
                                )
                            })?
                    };
                    resolve_from_snapshot_fork(
                        conn,
                        &parent,
                        topic.as_ref(),
                        child_thread_id,
                        snapshot,
                        &effective_project_id,
                    )
                    .map(Some)
                    .map_err(anyhow::Error::msg)
                }
                OrchestrationCommand::DelegatedTaskCreate {
                    parent_thread_id,
                    child_thread_id,
                    target_project_id,
                    target_thread_id: None,
                    from_snapshot: None,
                    ..
                } => {
                    let Some(parent) = ProjectionStore::get_thread_shell(conn, parent_thread_id)? else {
                        return Ok(None);
                    };
                    let Some(parent_binding) = parent
                        .workspace
                        .as_ref()
                        .filter(|w| w.backend == WorkspaceBackendKind::Layerfs)
                    else {
                        return Ok(None);
                    };
                    let Some(parent_meta) = parent_binding.layerfs.as_ref() else {
                        return Ok(None);
                    };
                    let topic = ProjectionStore::get_topic_by_lead_thread_id(conn, parent_thread_id)?;
                    let effective_project_id = if let Some(ref topic) = topic {
                        match resolve_topic_delegation_project(topic, target_project_id.as_ref()) {
                            Ok(pid) => pid,
                            Err(_) => return Ok(None),
                        }
                    } else {
                        let Some(pid) = target_project_id
                            .clone()
                            .or_else(|| parent.project_id.clone())
                        else {
                            return Ok(None);
                        };
                        pid
                    };
                    let parent_effective_project =
                        ProjectionStore::resolve_effective_project(conn, &parent)?
                            .map(|p| p.id);
                    if parent_effective_project.as_ref() != Some(&effective_project_id) {
                        return Ok(None);
                    }
                    let child_seg = crate::projection::sanitize_layerfs_caller_segment(
                        child_thread_id.as_str(),
                    );
                    let caller = if let Some(ref topic) = topic {
                        let topic_seg = crate::projection::sanitize_layerfs_caller_segment(
                            topic.id.as_str(),
                        );
                        format!("topic:{topic_seg}:worker:{child_seg}")
                    } else if let Some(ref topic_id) = parent.attached_topic_id {
                        let topic_seg = crate::projection::sanitize_layerfs_caller_segment(
                            topic_id.as_str(),
                        );
                        format!("topic:{topic_seg}:worker:{child_seg}")
                    } else {
                        format!("thread:{child_seg}")
                    };
                    let at_commit = parent_meta
                        .last_commit_id
                        .clone()
                        .or_else(|| parent_meta.base_layerfs_commit.clone());
                    Ok(Some((parent_binding.clone(), at_commit, caller)))
                }
                OrchestrationCommand::ThreadFork {
                    source_thread_id,
                    new_thread_id,
                    up_to_run_id,
                    side_chat,
                    workspace_mode,
                    workspace_backend,
                    ..
                } if !*side_chat
                    || is_side_chat_cow_sandbox(*side_chat, *workspace_mode, *workspace_backend) => {
                    let Some(source) = ProjectionStore::get_thread_shell(conn, source_thread_id)? else {
                        return Ok(None);
                    };
                    if source.project_id.is_none() {
                        return Ok(None);
                    }
                    let Some(parent_binding) = source
                        .workspace
                        .as_ref()
                        .filter(|w| w.backend == WorkspaceBackendKind::Layerfs)
                    else {
                        return Ok(None);
                    };
                    let Some(parent_meta) = parent_binding.layerfs.as_ref() else {
                        return Ok(None);
                    };
                    let child_seg = crate::projection::sanitize_layerfs_caller_segment(
                        new_thread_id.as_str(),
                    );
                    let caller = if let Some(ref topic_id) = source.attached_topic_id {
                        let topic_seg = crate::projection::sanitize_layerfs_caller_segment(
                            topic_id.as_str(),
                        );
                        format!("topic:{topic_seg}:worker:{child_seg}")
                    } else {
                        format!("thread:{child_seg}")
                    };
                    let at_commit = if let Some(run_id) = up_to_run_id {
                        ProjectionStore::get_run_layerfs_commit(conn, source_thread_id, run_id)?
                            .or_else(|| {
                                parent_meta
                                    .last_commit_id
                                    .clone()
                                    .or_else(|| parent_meta.base_layerfs_commit.clone())
                            })
                    } else {
                        parent_meta
                            .last_commit_id
                            .clone()
                            .or_else(|| parent_meta.base_layerfs_commit.clone())
                    };
                    Ok(Some((parent_binding.clone(), at_commit, caller)))
                }
                _ => Ok(None),
            }
        })
    }

    fn snapshot_prep_lock_for(&self, child_thread_id: &ThreadId) -> Arc<AsyncMutex<()>> {
        let mut map = self
            .snapshot_prep_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(child_thread_id).and_then(std::sync::Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        map.insert(child_thread_id.clone(), Arc::downgrade(&lock));
        lock
    }

    async fn cleanup_unused_prepared_workspace(&self, ws: &WorkspaceBinding) {
        let Some(backend) = self.workspace_backend() else {
            return;
        };
        let handle = ws.layerfs.as_ref().map(|m| m.workspace_handle.as_str());
        let still_referenced = self
            .with_read_connection(|conn| {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM threads
                     WHERE json_extract(workspace_json, '$.rootPath') = ?1
                        OR (?2 IS NOT NULL AND json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?2)",
                    rusqlite::params![ws.root_path.as_str(), handle],
                    |row| row.get(0),
                )?;
                Ok(count > 0)
            })
            .unwrap_or(true);
        if !still_referenced
            && let Err(err) = backend.remove_worktree(ws).await
        {
            tracing::warn!(worktree = %ws.root_path, error = %err, "failed to clean up unused prepared worktree");
        }
    }

    async fn prepare_workspace_if_needed(
        &self,
        command: &OrchestrationCommand,
        fencing_origin: Option<&LinkOrigin>,
        pr_base: Option<(String, std::result::Result<String, cgear_contracts::WorkspaceBackendError>)>,
        layerfs_prewarm: Option<(String, std::result::Result<(), cgear_contracts::WorkspaceBackendError>)>,
        pre_prepared_snapshot: Option<std::result::Result<Option<(WorkspaceBinding, bool)>, (String, String)>>,
        max_mode: RuntimeMode,
        caller_session_id: Option<&str>,
    ) -> std::result::Result<Option<(WorkspaceBinding, bool)>, (String, String)> {
        let explicit_backend = match command {
            OrchestrationCommand::ThreadCreate {
                workspace_backend, ..
            }
            | OrchestrationCommand::ThreadFork {
                workspace_backend, ..
            }
            | OrchestrationCommand::DelegatedTaskCreate {
                workspace_backend, ..
            } => *workspace_backend,
            _ => None,
        };
        if explicit_backend == Some(WorkspaceBackendKind::Layerfs) {
            match command {
                OrchestrationCommand::ThreadCreate {
                    thread_id,
                    workspace_mode: Some(WorkspaceMode::Shared),
                    ..
                } => {
                    return Err((
                        thread_id.to_string(),
                        "layerfs workspace backend requires isolated workspace mode".to_owned(),
                    ));
                }
                OrchestrationCommand::ThreadFork {
                    new_thread_id,
                    workspace_mode,
                    side_chat,
                    ..
                } if (*side_chat && *workspace_mode != Some(WorkspaceMode::Worktree))
                    || *workspace_mode == Some(WorkspaceMode::Shared) => {
                    return Err((
                        new_thread_id.to_string(),
                        "layerfs workspace backend requires isolated workspace mode".to_owned(),
                    ));
                }
                OrchestrationCommand::DelegatedTaskCreate {
                    parent_thread_id,
                    isolation: Some(WorkspaceMode::Shared),
                    ..
                } => {
                    return Err((
                        parent_thread_id.to_string(),
                        "layerfs workspace backend requires isolated workspace mode".to_owned(),
                    ));
                }
                _ => {}
            }
        }
        if let OrchestrationCommand::DelegatedTaskCreate {
            parent_thread_id,
            isolation,
            workspace_backend,
            target_thread_id,
            from_snapshot: Some(_),
            ..
        } = command
        {
            if target_thread_id.is_some() {
                return Err((
                    parent_thread_id.to_string(),
                    "fromSnapshot requires a fresh Worker thread and cannot reuse targetThreadId"
                        .to_owned(),
                ));
            }
            if *isolation == Some(WorkspaceMode::Shared) {
                return Err((
                    parent_thread_id.to_string(),
                    "fromSnapshot requires isolated LayerFS workspace mode (cannot use isolation: 'shared')"
                        .to_owned(),
                ));
            }
            if *workspace_backend == Some(WorkspaceBackendKind::GitWorktree) {
                return Err((
                    parent_thread_id.to_string(),
                    "fromSnapshot requires LayerFS workspace backend (cannot use workspaceBackend: 'git-worktree')"
                        .to_owned(),
                ));
            }
            let orchestrator_mode = self
                .with_read_connection(|conn| {
                    Ok(SettingsStore::get_server_settings(conn)?.orchestrator_mode)
                })
                .map_err(|err| (parent_thread_id.to_string(), err.to_string()))?;
            if orchestrator_mode != OrchestratorMode::V2 {
                return Err((
                    parent_thread_id.to_string(),
                    "fromSnapshot requires Orchestrator v2 (enable orchestratorMode: 'v2' in Settings)"
                        .to_owned(),
                ));
            }
            if self.workspace_backend().is_none() {
                return Err((
                    parent_thread_id.to_string(),
                    "workspace_backend_unavailable: fromSnapshot requires LayerFS backend to be available on this host"
                        .to_owned(),
                ));
            }
        }
        let Some(backend) = self.workspace_backend() else {
            return Ok(None);
        };
        let requested_backend = self.resolve_command_workspace_backend(command, explicit_backend);

        let Some((target_thread_id, repo_root)) =
            self.resolve_workspace_target(command, fencing_origin, max_mode, caller_session_id)?
        else {
            return Ok(None);
        };
        let receipt_aggregate_id = match command {
            OrchestrationCommand::DelegatedTaskCreate {
                parent_thread_id, ..
            } => parent_thread_id.to_string(),
            _ => target_thread_id.to_string(),
        };
        let parent_fork = if requested_backend == WorkspaceBackendKind::Layerfs {
            self.resolve_layerfs_parent_fork(command)
                .map_err(|err| (receipt_aggregate_id.clone(), err.to_string()))?
        } else {
            None
        };
        if let Some(pre_prepared) = pre_prepared_snapshot {
            let (ws, created_fresh) = match pre_prepared {
                Ok(Some(pair)) => pair,
                Ok(None) => return Ok(None),
                Err(err) => return Err(err),
            };
            let Some((parent_binding, at_commit, _caller)) = &parent_fork else {
                return Err((
                    receipt_aggregate_id,
                    "fromSnapshot source changed before commit; retry delegation".to_owned(),
                ));
            };
            let expected_branch = parent_binding
                .layerfs
                .as_ref()
                .map(|m| m.branch.as_str());
            let actual_meta = ws.layerfs.as_ref();
            if actual_meta.and_then(|m| m.parent_branch.as_deref()) != expected_branch
                || actual_meta.and_then(|m| m.base_layerfs_commit.as_deref())
                    != at_commit.as_deref()
            {
                return Err((
                    receipt_aggregate_id,
                    "fromSnapshot source changed while preparing workspace; retry delegation"
                        .to_owned(),
                ));
            }
            return Ok(Some((ws, created_fresh)));
        }
        if matches!(
            command,
            OrchestrationCommand::DelegatedTaskCreate {
                from_snapshot: Some(_),
                ..
            }
        ) {
            return Err((
                receipt_aggregate_id,
                "fromSnapshot workspace must be prepared outside command_lock; retry delegation"
                    .to_owned(),
            ));
        }
        if parent_fork.is_none()
            && requested_backend == WorkspaceBackendKind::Layerfs
            && let Some((prewarm_root, Err(err))) = layerfs_prewarm
            && prewarm_root == repo_root
        {
            return Err((
                receipt_aggregate_id,
                format!("{}: failed to initialize LayerFS project: {err}", err.code()),
            ));
        }
        let pinned_revision;
        let base_ref = match command {
            OrchestrationCommand::ThreadCreate {
                worktree_pull_request: Some(selection), worktree_base_ref, worktree_repositories, ..
            } => {
                let reject = |message: &str| (receipt_aggregate_id.clone(), message.to_owned());
                if worktree_base_ref.is_some() || !worktree_repositories.is_empty() {
                    return Err(reject("Choose either a pull request or a branch and repositories"));
                }
                let (_, fetched) = pr_base.filter(|(root, _)| root == &repo_root)
                    .ok_or_else(|| reject("Project changed before pull request checkout"))?;
                let sha = fetched.map_err(|err| reject(&format!("{}: {err}", err.code())))?;
                if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit())
                    || sha != selection.head_sha {
                    return Err(reject("Pull request head changed. Refresh before creating a thread."));
                }
                // A revision expression cannot be mistaken for a local branch named after an OID.
                pinned_revision = format!("{sha}^{{commit}}");
                Some(pinned_revision.as_str())
            }
            OrchestrationCommand::ThreadCreate { worktree_base_ref: Some(name), .. } => {
                if name.trim() != name || !(name.starts_with("refs/heads/") || name.starts_with("refs/remotes/")) {
                    return Err((receipt_aggregate_id.clone(), "expected a qualified local or remote branch".to_owned()));
                }
                Some(name.as_str())
            }
            _ => None,
        };
        let new_branch = match command {
            OrchestrationCommand::ThreadCreate { worktree_branch: Some(WorktreeBranch::New { name }), .. } => Some(name.as_str()),
            _ => None,
        };
        let created_fresh = backend.worktree_path_exists_for(requested_backend, &target_thread_id) == Some(false);
        let prepared = match command {
            OrchestrationCommand::ThreadCreate {
                worktree_branch: Some(WorktreeBranch::Existing { name, head_sha }),
                worktree_repositories, worktree_pull_request, ..
            } => {
                if base_ref.is_some() || worktree_pull_request.is_some() || !worktree_repositories.is_empty() {
                    return Err((receipt_aggregate_id, "An existing branch requires a single checkout with no separate base or pull request".to_owned()));
                }
                backend
                    .checkout_existing_branch_for(
                        requested_backend,
                        &repo_root,
                        &target_thread_id,
                        name,
                        head_sha,
                    )
                    .await
            }
            OrchestrationCommand::ThreadCreate { worktree_repositories, .. }
                if !worktree_repositories.is_empty() =>
            {
                if worktree_repositories.len() > 128 {
                    return Err((receipt_aggregate_id, "select at most 128 repositories".to_owned()));
                }
                backend
                    .prepare_task_folder_for(
                        requested_backend,
                        &repo_root,
                        &target_thread_id,
                        base_ref,
                        new_branch,
                        worktree_repositories,
                    )
                    .await
            }
            _ if parent_fork.is_some() => {
                let (parent_binding, at_commit, caller) =
                    parent_fork.expect("checked parent_fork.is_some()");
                backend
                    .prepare_child_from_parent_for(
                        WorkspaceBackendKind::Layerfs,
                        &parent_binding,
                        &target_thread_id,
                        at_commit.as_deref(),
                        &caller,
                        new_branch,
                    )
                    .await
            }
            _ => {
                backend
                    .prepare_worktree_for(
                        requested_backend,
                        &repo_root,
                        &target_thread_id,
                        base_ref,
                        new_branch,
                    )
                    .await
            }
        };
        match prepared {
            Ok(binding) if matches!(command,
                OrchestrationCommand::ThreadCreate { worktree_pull_request: Some(pr), .. }
                    if binding.base_commit.as_deref() != Some(pr.head_sha.as_str())
            ) => Err((receipt_aggregate_id,
                "Existing worktree does not match the confirmed pull request commit".to_owned())),
            Ok(binding) => {
                if let OrchestrationCommand::ThreadCreate { worktree_pull_request: Some(pr), .. } = command {
                    backend.finish_pull_request_checkout(&binding, pr)
                        .map_err(|err| (receipt_aggregate_id, format!("{}: {err}", err.code())))?;
                }
                Ok(Some((binding, created_fresh)))
            }
            Err(err) => Err((
                receipt_aggregate_id,
                format!("{}: failed to prepare worktree: {err}", err.code()),
            )),
        }
    }

    /// Runs checkpoint rollback safety checks, restores the workspace via the registered
    /// `CheckpointEngine`, and records a `SystemNote` turn item on the thread.
    pub async fn execute_checkpoint_rollback(
        &self,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<()> {
        let _guard = self.command_lock.lock().await;
        self.rollback_locked(thread_id, run_id, None).await
    }

    async fn rollback_locked(
        &self,
        thread_id: &ThreadId,
        run_id: &RunId,
        command_id: Option<&CommandId>,
    ) -> Result<()> {
        let engine = self
            .checkpoint_engine()
            .context("no CheckpointEngine registered")?;

        let (root_path, checkpoint, rewind, pending) = self.with_read_transaction(|conn| {
            let thread = ProjectionStore::get_thread_shell(conn, thread_id)?
                .with_context(|| format!("thread {thread_id} not found"))?;
            if let Some(reason) = check_handoff_mutation_lock(&thread) {
                anyhow::bail!("checkpoint rollback refused: {reason}");
            }
            anyhow::ensure!(thread.archived_at.is_none(), "checkpoint rollback refused: archived thread");
            anyhow::ensure!(ProjectionStore::count_pending_requests(conn, thread_id)? == 0,
                "checkpoint rollback refused: pending requests");
            let runs = ProjectionStore::list_runs(conn, thread_id)?;
            if thread.active_run_id.is_some() || runs.iter().any(|r| r.status.is_active()) {
                anyhow::bail!("thread {thread_id} has an active run; cannot roll back checkpoint");
            }
            let target = runs.iter().find(|r| &r.id == run_id).context("checkpoint run not found in thread")?;
            let pending = checkpoint_recovery(conn, thread_id)?;
            if let Some((id, _)) = &pending {
                anyhow::ensure!(id == run_id.as_str(), "checkpoint rollback refused: finish restoring run {id} first");
            }
            let checkpoints = ProjectionStore::list_checkpoints(conn, thread_id)?;
            anyhow::ensure!(!checkpoints.iter().any(|c| c.status == CheckpointStatus::Pending),
                "checkpoint rollback refused: checkpoint capture still pending");
            let cp = checkpoints
                .into_iter()
                .rev()
                .find(|cp| cp.run_id == *run_id)
                .with_context(|| format!("no checkpoint found for run {run_id}"))?;
            match cp.status {
                CheckpointStatus::Captured => {}
                CheckpointStatus::Pending => {
                    anyhow::bail!("checkpoint for run {run_id} is still pending");
                }
                CheckpointStatus::Failed => {
                    anyhow::bail!(
                        "checkpoint for run {run_id} failed: {}",
                        cp.error.as_deref().unwrap_or("unknown error")
                    );
                }
            }
            let project = match thread.project_id.as_ref() {
                Some(pid) => ProjectionStore::get_project_shell(conn, pid)?,
                None => None,
            };
            let root_path = thread
                .workspace
                .as_ref()
                .map(|ws| ws.root_path.clone())
                .filter(|p| !p.trim().is_empty())
                .or_else(|| project.map(|p| p.workspace_root))
                .with_context(|| format!("no workspace root path for thread {thread_id}"))?;
            let supports_checkpoint_rewind = self
                .session_closer()
                .is_some_and(|closer| closer.supports_checkpoint_rewind(&thread.provider_instance_id));
            let rewind = plan_checkpoint_rewind(
                conn,
                &thread,
                target,
                &runs,
                pending.is_some(),
                supports_checkpoint_rewind,
            )?;
            Ok((root_path, cp, rewind, pending))
        })?;

        let safety = engine
            .check_rollback_safety(&root_path, &checkpoint.git_ref)
            .await?;
        if !safety.safe {
            let reason = safety
                .reason
                .unwrap_or_else(|| "rollback safety check failed".to_owned());
            if safety.dirty_files.is_empty() {
                anyhow::bail!("checkpoint rollback refused: {reason}");
            }
            anyhow::bail!(
                "checkpoint rollback refused: {reason} (dirty files: {})",
                safety.dirty_files.join(", ")
            );
        }

        if let Some(input) = &rewind && !matches!(pending, Some((_, true))) {
            let closer = self.session_closer().context("checkpoint rollback refused: no session manager")?;
            let adapter = closer.rewind_adapter(input).await?;
            {
                let db = self.db.lock().expect("database mutex poisoned");
                db.connection().execute(
                    "INSERT OR IGNORE INTO checkpoint_recovery(thread_id,run_id,files_pending) VALUES (?1,?2,0)",
                    params![thread_id.as_str(),run_id.as_str()])?;
            }
            match adapter.rewind_checkpoint(input.clone()).await {
                Ok(()) => {}
                Err(cgear_contracts::ProviderRewindFailure::Refused(reason)) => {
                    if pending.is_none() {
                        let db = self.db.lock().expect("database mutex poisoned");
                        db.connection().execute("DELETE FROM checkpoint_recovery WHERE thread_id=?1", [thread_id.as_str()])?;
                    }
                    anyhow::bail!("native checkpoint rollback refused: {reason}. Files untouched.");
                }
                Err(cgear_contracts::ProviderRewindFailure::Unconfirmed(reason)) => {
                    anyhow::bail!("native checkpoint rollback failed: {reason}. Files untouched. Retry the same checkpoint.");
                }
            }
            let db = self.db.lock().expect("database mutex poisoned");
            db.connection().execute("UPDATE checkpoint_recovery SET files_pending=1 WHERE thread_id=?1",
                [thread_id.as_str()])?;
        }
        engine.rollback(&root_path, &checkpoint.git_ref).await.map_err(|e| {
            if rewind.is_some() {
                anyhow::anyhow!("workspace restore failed after native rewind: {e}. Retry the same checkpoint to finish.")
            } else { e }
        })?;

        let now = IsoDateTime::now();
        let note_message = format!(
            "Rolled back workspace to checkpoint for run {run_id} ({}).{}",
            checkpoint.git_ref,
            if rewind.is_some() { " Provider history was rewound. Later messages remain visible for review." } else { "" }
        );
        let receipt = command_id.map(|_| (AggregateKind::Thread, thread_id.as_str(), "checkpointRollback"));
        self.sink.write_internal_and_record(receipt, |tx| {
            if let Some(input) = &rewind {
                for (removed, _) in input.turns.iter().skip(1) {
                    tx.execute("UPDATE provider_turn_bindings SET rewound_to=?1 WHERE run_id=?2",
                        params![run_id.as_str(),removed.as_str()])?;
                }
                tx.execute("DELETE FROM checkpoint_recovery WHERE thread_id=?1", [thread_id.as_str()])?;
            }
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                return Ok(InternalWrite::default());
            };
            if rewind.is_some() {
                thread.latest_run_id = Some(run_id.clone());
            }
            let note = TurnItem::SystemNote {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: Some(run_id.clone()),
                message: note_message,
                level: SystemNoteLevel::Info,
                created_at: now.clone(),
            };
            ProjectionStore::upsert_turn_item(tx, &note)?;
            thread.item_count = ProjectionStore::count_turn_items(tx, thread_id)?;
            thread.updated_at = now;
            Ok(InternalWrite {
                command_id: command_id.cloned(),
                events: vec![
                    thread_event(thread_id, OrchestrationEvent::TurnItemUpserted { item: note }),
                    thread_event(thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                ..Default::default()
            })
        })?;
        Ok(())
    }

    // --- ThreadHandoff state machine ---

    /// Explicit local takeover. Keep provenance and runtime mode unchanged.
    pub async fn adopt_link_origin(
        &self,
        thread_id: &ThreadId,
        expected_link: &PeerLinkId,
    ) -> Result<ThreadShell> {
        let _guard = self.command_lock.lock().await;
        let mut result = None;
        self.sink.write_internal_with(|tx| {
            let mut thread = ProjectionStore::get_thread_shell(tx, thread_id)?
                .context("thread not found")?;
            if let Some(reason) = check_handoff_mutation_lock(&thread) {
                anyhow::bail!("{reason}");
            }
            let origin = thread.link_origin.as_mut().context("thread has no link origin")?;
            if &origin.link_id != expected_link {
                anyhow::bail!("thread origin changed; refresh before adopting");
            }
            if !origin.fenced {
                result = Some(thread);
                return Ok(InternalWrite::default());
            }
            if thread.active_run_id.is_some() || thread.pending_request_count > 0 {
                anyhow::bail!("finish the active run and pending requests before adopting");
            }
            origin.fenced = false;
            thread.updated_at = IsoDateTime::now();
            result = Some(thread.clone());
            Ok(InternalWrite {
                events: vec![thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                ..Default::default()
            })
        })?;
        result.context("failed to adopt thread origin")
    }

    /// Locks `thread_id` with an `Offered` handoff record so no new turns start while
    /// transferring. Rejects if the thread has an active run, pending requests, or is
    /// already locked/released in an active handoff.
    pub async fn offer_handoff(
        &self,
        thread_id: &ThreadId,
        mode: ThreadHandoffMode,
        target_environment_id: EnvironmentId,
        target_project_id: Option<ProjectId>,
        summary: Option<HandoffWorkspaceSummary>,
    ) -> Result<ThreadHandoffRecord> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let display_name = self.config.display_name.clone();
        let mut created: Option<ThreadHandoffRecord> = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                anyhow::bail!("thread {thread_id} not found");
            };
            if ProjectionStore::get_topic_by_lead_thread_id(tx, thread_id)?.is_some() {
                anyhow::bail!("cannot hand off topic lead thread {thread_id}");
            }
            anyhow::ensure!(checkpoint_recovery(tx, thread_id)?.is_none(), "finish checkpoint recovery before handoff");
            if mode == ThreadHandoffMode::WithWorkspace
                && thread.workspace.as_ref().is_some_and(|ws| !ws.repositories.is_empty())
            {
                anyhow::bail!("workspace handoff cannot transfer multiple repositories");
            }
            if thread.link_origin.as_ref().is_some_and(|o| o.fenced) {
                anyhow::bail!("{HANDOFF_STILL_FENCED}");
            }
            let has_active_run = thread.active_run_id.is_some()
                || ProjectionStore::list_runs(tx, thread_id)?
                    .iter()
                    .any(|r| r.status.is_active());
            if has_active_run {
                anyhow::bail!("cannot hand off thread {thread_id} while a run is active");
            }
            let pending_reqs = ProjectionStore::list_pending_requests(tx, thread_id)?;
            if thread.pending_request_count > 0 || !pending_reqs.is_empty() {
                anyhow::bail!(
                    "cannot hand off thread {thread_id} while runtime requests are pending"
                );
            }
            if let Some(ref existing) = thread.handoff {
                match existing.status {
                    ThreadHandoffStatus::Released => {
                        // Allow resuming an interrupted Released handoff to the exact same target
                        // using the same handoff_id (idempotent delivery on target).
                        if existing.error.is_some()
                            && existing.mode == mode
                            && existing.target_environment_id == target_environment_id
                            && existing.target_project_id == target_project_id
                        {
                            created = Some(existing.clone());
                            return Ok(InternalWrite::default());
                        }
                        anyhow::bail!("thread {thread_id} has already been handed off");
                    }
                    ThreadHandoffStatus::Offered | ThreadHandoffStatus::Transferring => {
                        anyhow::bail!("thread {thread_id} already has an active handoff");
                    }
                    ThreadHandoffStatus::Adopted
                    | ThreadHandoffStatus::Cancelled
                    | ThreadHandoffStatus::Failed => {}
                }
            }

            let source_env =
                ProjectionStore::get_or_init_environment_meta(tx, &display_name)?.environment_id;
            let record = ThreadHandoffRecord {
                id: HandoffId::generate(),
                thread_id: thread_id.clone(),
                mode,
                status: ThreadHandoffStatus::Offered,
                source_environment_id: source_env,
                target_environment_id,
                target_project_id,
                summary,
                error: None,
                created_at: now.clone(),
                updated_at: now.clone(),
            };
            PeerStore::save_handoff(tx, &record)?;
            thread.handoff = Some(record.clone());
            thread.updated_at = now;
            created = Some(record);

            Ok(InternalWrite {
                events: vec![thread_event(
                    thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                ..Default::default()
            })
        })?;

        created.context("failed to persist offered handoff")
    }

    /// Read the original export without consulting the potentially missing checkout.
    pub fn pending_handoff_export(&self, record: &ThreadHandoffRecord) -> Result<HandoffTransferPayload> {
        let bytes: Vec<u8> = self.with_read_connection(|conn| {
            conn.query_row(
                "SELECT payload FROM pending_handoff_exports WHERE handoff_id = ?1",
                [record.id.as_str()],
                |row| row.get(0),
            )
            .context("pending handoff export unavailable")
        })?;
        let payload: HandoffTransferPayload = serde_json::from_slice(&bytes)?;
        validate_handoff_export(&payload, record)?;
        Ok(payload)
    }

    /// Persist the export and release the source atomically before the first network attempt.
    pub async fn mark_handoff_released(
        &self,
        payload: &HandoffTransferPayload,
        authority: Option<(&cgear_contracts::PeerLinkId, &cgear_contracts::SessionId)>,
    ) -> Result<ThreadHandoffRecord> {
        let handoff_id = &payload.handoff_id;
        let bytes = serde_json::to_vec(payload)?;
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut updated: Option<ThreadHandoffRecord> = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut record) = PeerStore::get_handoff(tx, handoff_id)? else {
                anyhow::bail!("handoff {handoff_id} not found");
            };
            if record.status == ThreadHandoffStatus::Released {
                updated = Some(record);
                return Ok(InternalWrite::default());
            }
            if matches!(
                record.status,
                ThreadHandoffStatus::Cancelled
                    | ThreadHandoffStatus::Adopted
                    | ThreadHandoffStatus::Failed
            ) {
                anyhow::bail!(
                    "cannot release handoff {handoff_id} from status {:?}",
                    record.status
                );
            }
            let meta = validate_handoff_export(payload, &record)?;
            tx.execute("INSERT INTO pending_handoff_exports (handoff_id, payload) VALUES (?1, ?2)",
                params![handoff_id.as_str(), bytes])?;
            if let Some((link, session)) = authority {
                tx.execute(
                    "INSERT INTO handoff_retry_authority (handoff_id, link_id, session_id) VALUES (?1, ?2, ?3)",
                    params![handoff_id.as_str(), link.as_str(), session.as_str()],
                )?;
            }
            record.summary = meta.summary.clone();
            record.status = ThreadHandoffStatus::Released;
            // A lost HTTP response or host restart must leave a resumable, read-only source.
            record.error = Some("Target confirmation pending.".into());
            record.updated_at = now.clone();
            PeerStore::save_handoff(tx, &record)?;

            let mut events = Vec::new();
            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &record.thread_id)? {
                thread.handoff = Some(record.clone());
                thread.updated_at = now;
                events.push(thread_event(
                    &record.thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            updated = Some(record);
            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;

        updated.context("failed to release handoff")
    }

    /// Keep the durable receipt and the thread shell in the same transaction.
    pub async fn record_handoff_delivery(
        &self,
        handoff_id: &HandoffId,
        error: Option<String>,
    ) -> Result<ThreadHandoffRecord> {
        let _guard = self.command_lock.lock().await;
        let mut updated = None;
        self.sink.write_internal_with(|tx| {
            let mut record = PeerStore::get_handoff(tx, handoff_id)?.context("handoff missing")?;
            let mut thread = ProjectionStore::get_thread_shell(tx, &record.thread_id)?
                .context("source thread missing")?;
            anyhow::ensure!(
                record.status == ThreadHandoffStatus::Released
                    && thread.handoff.as_ref().is_some_and(|current| current.id == record.id),
                "handoff is no longer current"
            );
            if record.error.is_none() || record.error == error {
                updated = Some(record);
                return Ok(InternalWrite::default());
            }
            record.error = error;
            if record.error.is_none() {
                tx.execute("DELETE FROM pending_handoff_exports WHERE handoff_id = ?1", [handoff_id.as_str()])?;
            }
            record.updated_at = IsoDateTime::now();
            PeerStore::save_handoff(tx, &record)?;
            thread.handoff = Some(record.clone());
            thread.updated_at = record.updated_at.clone();
            let event = thread_event(&record.thread_id, OrchestrationEvent::ThreadUpdated { thread });
            updated = Some(record);
            Ok(InternalWrite { events: vec![event], ..Default::default() })
        })?;
        updated.context("failed to record handoff delivery")
    }

    /// Cancels a handoff before it reaches `Released` and clears the lock on the source thread.
    pub async fn cancel_handoff(&self, handoff_id: &HandoffId) -> Result<ThreadHandoffRecord> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut updated: Option<ThreadHandoffRecord> = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut record) = PeerStore::get_handoff(tx, handoff_id)? else {
                anyhow::bail!("handoff {handoff_id} not found");
            };
            if record.status == ThreadHandoffStatus::Released {
                anyhow::bail!("cannot cancel handoff {handoff_id} after it has been released");
            }
            if record.status == ThreadHandoffStatus::Adopted {
                anyhow::bail!("cannot cancel handoff {handoff_id} after it has been adopted");
            }
            record.status = ThreadHandoffStatus::Cancelled;
            record.updated_at = now.clone();
            PeerStore::save_handoff(tx, &record)?;

            let mut events = Vec::new();
            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &record.thread_id)?
                && thread
                    .handoff
                    .as_ref()
                    .is_some_and(|h| h.id == record.id)
            {
                thread.handoff = None;
                thread.updated_at = now;
                events.push(thread_event(
                    &record.thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            updated = Some(record);
            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;

        updated.context("failed to cancel handoff")
    }

    /// Marks an offered or released handoff as `Failed` (e.g. deterministic 4xx peer rejection)
    /// so the source thread is unlocked and not permanently bricked.
    pub async fn fail_handoff(
        &self,
        handoff_id: &HandoffId,
        error: String,
    ) -> Result<ThreadHandoffRecord> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut updated: Option<ThreadHandoffRecord> = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut record) = PeerStore::get_handoff(tx, handoff_id)? else {
                anyhow::bail!("handoff {handoff_id} not found");
            };
            if record.status == ThreadHandoffStatus::Adopted {
                anyhow::bail!("cannot fail handoff {handoff_id} after it has been adopted");
            }
            tx.execute("DELETE FROM pending_handoff_exports WHERE handoff_id = ?1", [handoff_id.as_str()])?;
            record.status = ThreadHandoffStatus::Failed;
            record.error = Some(error.clone());
            record.updated_at = now.clone();
            PeerStore::save_handoff(tx, &record)?;

            let mut events = Vec::new();
            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &record.thread_id)?
                && thread
                    .handoff
                    .as_ref()
                    .is_some_and(|h| h.id == record.id)
            {
                thread.handoff = Some(record.clone());
                thread.updated_at = now;
                events.push(thread_event(
                    &record.thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            updated = Some(record);
            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;

        updated.context("failed to mark handoff failed")
    }

    /// Records a failed `RespondRuntimeRequest` provider delivery without auto-retrying.
    ///
    /// Reopens the request to `Pending` only when the failure is retryable, the same live
    /// provider session is still active, and the owning thread/run are still active. Otherwise
    /// marks the request `Cancelled` so it never stays falsely resolved, emits a deterministic
    /// `TurnItem::Error`, and keeps request/item/thread/pending counts consistent without
    /// resurrecting terminal or archived threads.
    #[allow(clippy::too_many_arguments)]
    pub async fn record_runtime_request_delivery_failure(
        &self,
        thread_id: &ThreadId,
        request_id: &cgear_contracts::RequestId,
        effect_session_id: Option<&cgear_contracts::SessionId>,
        effect_decision: Option<ApprovalDecision>,
        effect_feedback: Option<&str>,
        effect_answers: Option<&serde_json::Value>,
        message: &str,
        can_retry: bool,
        has_active_session: bool,
    ) -> Result<()> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let message = message.to_owned();

        self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                return Ok(InternalWrite::default());
            };
            let Some(mut req) = ProjectionStore::get_runtime_request(tx, request_id)? else {
                return Ok(InternalWrite::default());
            };
            if req.thread_id != *thread_id {
                return Ok(InternalWrite::default());
            }
            if req.status == RequestStatus::Pending {
                return Ok(InternalWrite::default());
            }

            let matches_attempt = req.decision == effect_decision
                && req.feedback.as_deref() == effect_feedback
                && req.answers.as_ref() == effect_answers;
            if !matches_attempt {
                return Ok(InternalWrite::default());
            }

            let thread_is_active = thread.archived_at.is_none()
                && matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                );
            let run_is_active = match req.run_id.as_ref() {
                Some(run_id) => {
                    thread.active_run_id.as_ref() == Some(run_id)
                        && ProjectionStore::get_run(tx, run_id)?
                            .is_some_and(|run| !run.status.is_terminal())
                }
                None => thread.active_run_id.is_some(),
            };
            let session_is_active = has_active_session
                && ProjectionStore::get_active_provider_session(tx, thread_id)?.is_some_and(
                    |session| {
                        effect_session_id
                            .is_none_or(|expected| session.session_id == *expected)
                    },
                );

            let mut events = Vec::new();
            let retryable = if req.status == RequestStatus::Cancelled {
                // Preserve requests already cancelled by turn failure/interrupt/restart;
                // only surface a delivery error for an explicit user `Cancel` response.
                if !(effect_decision == Some(ApprovalDecision::Cancel)
                    && req.decision == Some(ApprovalDecision::Cancel))
                {
                    return Ok(InternalWrite::default());
                }
                false
            } else {
                let reopen = can_retry && thread_is_active && run_is_active && session_is_active;
                let new_status = if reopen {
                    RequestStatus::Pending
                } else {
                    RequestStatus::Cancelled
                };
                req.status = new_status;
                req.decision = None;
                req.feedback = None;
                req.answers = None;
                req.answered_by = None;
                req.resolved_at = if reopen { None } else { Some(now.clone()) };
                ProjectionStore::upsert_runtime_request(tx, &req)?;

                if let Some(ref item_id) = req.turn_item_id
                    && let Some(TurnItem::RuntimeRequest {
                        id,
                        thread_id: tid,
                        run_id,
                        request_id: rid,
                        kind,
                        prompt,
                        reason,
                        questions,
                        created_at,
                        ..
                    }) = ProjectionStore::get_turn_item(tx, item_id)?
                {
                    let updated_item = TurnItem::RuntimeRequest {
                        id,
                        thread_id: tid,
                        run_id,
                        request_id: rid,
                        kind,
                        status: new_status,
                        prompt,
                        reason,
                        questions,
                        decision: None,
                        answers: None,
                        created_at,
                        resolved_at: if reopen { None } else { Some(now.clone()) },
                    };
                    ProjectionStore::upsert_turn_item(tx, &updated_item)?;
                    events.push(thread_event(
                        thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: updated_item },
                    ));
                }

                events.push(thread_event(
                    thread_id,
                    OrchestrationEvent::RuntimeRequestUpdated {
                        request: req.clone(),
                    },
                ));
                reopen
            };

            let err_item = TurnItem::Error {
                id: TurnItemId::new(format!(
                    "turn-item:runtime-request-delivery-failure:{request_id}"
                )),
                thread_id: thread_id.clone(),
                run_id: req.run_id.clone(),
                message: message.clone(),
                code: Some("runtime_request_delivery_failed".to_owned()),
                retryable,
                created_at: now.clone(),
            };
            ProjectionStore::upsert_turn_item(tx, &err_item)?;
            events.push(thread_event(
                thread_id,
                OrchestrationEvent::TurnItemUpserted { item: err_item },
            ));

            let remaining = ProjectionStore::count_pending_requests(tx, thread_id)?;
            thread.pending_request_count = remaining;
            thread.item_count = ProjectionStore::count_turn_items(tx, thread_id)?;
            if retryable {
                thread.status = ThreadStatus::WaitingApproval;
                thread.last_error = Some(message);
            } else if thread_is_active {
                if remaining == 0 && thread.status == ThreadStatus::WaitingApproval {
                    thread.status = if run_is_active {
                        ThreadStatus::Running
                    } else {
                        ThreadStatus::Idle
                    };
                }
                thread.last_error = Some(message);
            } else if thread.last_error.is_none() {
                thread.last_error = Some(message);
            }
            thread.updated_at = now;
            events.push(thread_event(
                thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;

        Ok(())
    }

    /// Idempotently adopts a transferred thread on this host (keyed by `payload.handoff_id`).
    ///
    /// - If the thread already exists on this host (handback), unlocks it (`status = Adopted`),
    ///   preserves its existing `WorkspaceBinding` when present, and appends any new portable
    ///   transcript items without auto-executing any prompt.
    /// - Otherwise creates the thread in `RuntimeMode::ApprovalRequired` (never auto-executes)
    ///   with bounded portable transcript items (up to 100 items / 32,000 bytes) and
    ///   `adopted_workspace`.
    pub async fn adopt_handoff(
        &self,
        payload: HandoffTransferPayload,
        adopted_workspace: Option<WorkspaceBinding>,
    ) -> Result<ThreadShell> {
        self.adopt_handoff_with_authority(
            payload,
            adopted_workspace,
            self.config.host_max_runtime_mode,
            None,
        )
        .await
    }

    /// Pre-checks incoming handoff target binding and fenced `LinkOrigin` rules without
    /// mutating state or applying workspace bundles.
    pub fn validate_handoff_receive(
        &self,
        payload: &HandoffTransferPayload,
        caller_max_mode: RuntimeMode,
        caller_link_origin: Option<&LinkOrigin>,
    ) -> Result<Option<ThreadHandoffRecord>> {
        let db = self.db.lock().expect("database mutex poisoned");
        let conn = db.connection();
        let local_env =
            ProjectionStore::get_or_init_environment_meta(conn, &self.config.display_name)?
                .environment_id;
        let effective_ceiling =
            narrow_runtime_mode(self.config.host_max_runtime_mode, caller_max_mode);
        let (_, source_env, caller_fencing) = resolve_handoff_origin(
            payload,
            &local_env,
            effective_ceiling,
            caller_link_origin,
        );

        if let Some((receipt, _)) = received_handoff(
            conn, payload, &local_env, &source_env, caller_fencing.as_ref(),
        )? {
            return Ok(Some(receipt));
        }
        if let Some(existing) = ProjectionStore::get_thread_shell(conn, &payload.thread.id)? {
            check_handoff_existing_thread(&existing, caller_fencing.as_ref(), &source_env)?;
            check_receive_project(payload, &existing)?;
        }
        Ok(None)
    }

    /// Idempotently adopts a transferred thread while enforcing the trusted caller
    /// permission ceiling and `LinkOrigin` fencing rules (upstream `ThreadHandoff.ts`
    /// and `linkOriginIsFenced`).
    pub async fn adopt_handoff_with_authority(
        &self,
        payload: HandoffTransferPayload,
        adopted_workspace: Option<WorkspaceBinding>,
        caller_max_mode: RuntimeMode,
        caller_link_origin: Option<LinkOrigin>,
    ) -> Result<ThreadShell> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let display_name = self.config.display_name.clone();
        let effective_ceiling =
            narrow_runtime_mode(self.config.host_max_runtime_mode, caller_max_mode);
        let mut result_thread: Option<ThreadShell> = None;

        self.sink.write_internal_with(|tx| {
            let local_env =
                ProjectionStore::get_or_init_environment_meta(tx, &display_name)?.environment_id;
            let (effective_origin, source_env, caller_fencing) = resolve_handoff_origin(
                &payload,
                &local_env,
                effective_ceiling,
                caller_link_origin.as_ref(),
            );
            let incoming_fencing = effective_origin.as_ref().filter(|o| o.fenced);

            if let Some((_, thread)) = received_handoff(
                tx, &payload, &local_env, &source_env, caller_fencing.as_ref(),
            )? {
                result_thread = Some(thread);
                return Ok(InternalWrite::default());
            }

            let portable_items = bound_portable_items(&payload.transcript_items, MAX_PORTABLE_BYTES);
            let mode = payload
                .thread
                .handoff
                .as_ref()
                .map(|h| h.mode)
                .unwrap_or(if payload.workspace_bundle.is_some() {
                    ThreadHandoffMode::WithWorkspace
                } else {
                    ThreadHandoffMode::ConversationOnly
                });
            let summary = payload.thread.handoff.as_ref().and_then(|h| h.summary.clone());

            let mut events = Vec::new();
            if let Some(mut existing) = ProjectionStore::get_thread_shell(tx, &payload.thread.id)? {
                if ProjectionStore::get_topic_by_lead_thread_id(tx, &existing.id)?.is_some() {
                    anyhow::bail!(
                        "cannot receive handoff into topic lead thread {}",
                        existing.id
                    );
                }
                check_handoff_existing_thread(&existing, caller_fencing.as_ref(), &source_env)?;
                check_receive_project(&payload, &existing)?;
                // A valid handback also settles a missing acknowledgement of the move out.
                if let Some(previous) = &existing.handoff {
                    tx.execute("DELETE FROM pending_handoff_exports WHERE handoff_id = ?1", [previous.id.as_str()])?;
                }

                let handoff_record = ThreadHandoffRecord {
                    id: payload.handoff_id.clone(),
                    thread_id: existing.id.clone(),
                    mode,
                    status: ThreadHandoffStatus::Adopted,
                    source_environment_id: source_env,
                    target_environment_id: local_env,
                    target_project_id: existing.project_id.clone(),
                    summary,
                    error: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                };
                PeerStore::save_handoff(tx, &handoff_record)?;

                for mut item in portable_items {
                    let item_id = turn_item_id(&item).clone();
                    if ProjectionStore::get_turn_item_for_thread(tx, &existing.id, &item_id)?.is_some() {
                        continue;
                    }
                    set_turn_item_thread(&mut item, existing.id.clone());
                    if let Some(preview) = turn_item_preview(&item) {
                        existing.latest_message_preview = Some(preview);
                    }
                    ProjectionStore::insert_import_item(tx, &item)?;
                    events.push(thread_event(
                        &existing.id,
                        OrchestrationEvent::TurnItemUpserted { item },
                    ));
                }

                // Never widen permissions on handback, and never clear an existing fence.
                existing.runtime_mode =
                    narrow_runtime_mode(existing.runtime_mode, effective_ceiling);
                if !existing.link_origin.as_ref().is_some_and(|o| o.fenced)
                    && let Some(origin) = incoming_fencing
                {
                    existing.link_origin = Some(origin.clone());
                }
                existing.handoff = Some(handoff_record);
                existing.active_run_id = None;
                existing.status = ThreadStatus::Idle;
                if existing.workspace.is_none() {
                    existing.workspace = adopted_workspace;
                }
                existing.item_count = ProjectionStore::count_turn_items(tx, &existing.id)?;
                existing.updated_at = now;
                events.push(thread_event(
                    &existing.id,
                    OrchestrationEvent::ThreadUpdated {
                        thread: existing.clone(),
                    },
                ));
                result_thread = Some(existing);
            } else {
                let target_project_id = payload
                    .target_project_id
                    .clone()
                    .or_else(|| payload.thread.project_id.clone())
                    .context("handoff payload is missing target project_id")?;
                let Some(_target_project) =
                    ProjectionStore::get_project_shell(tx, &target_project_id)?
                else {
                    anyhow::bail!("target project {target_project_id} not found");
                };

                let thread_id = payload.thread.id.clone();
                let handoff_record = ThreadHandoffRecord {
                    id: payload.handoff_id.clone(),
                    thread_id: thread_id.clone(),
                    mode,
                    status: ThreadHandoffStatus::Adopted,
                    source_environment_id: source_env,
                    target_environment_id: local_env,
                    target_project_id: Some(target_project_id.clone()),
                    summary,
                    error: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                };

                let mut thread = ThreadShell {
                    id: thread_id.clone(),
                    project_id: Some(target_project_id),
                    title: payload.thread.title,
                    created_by: payload.thread.created_by,
                    creation_source: payload.thread.creation_source,
                    provider_instance_id: payload.thread.provider_instance_id,
                    model_selection: payload.thread.model_selection,
                    // Never auto-escalate permissions on adopted threads.
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: payload.thread.interaction_mode,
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
                    created_at: payload.thread.created_at,
                    updated_at: now.clone(),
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
                    workspace: adopted_workspace,
                    link_origin: effective_origin,
                    handoff: Some(handoff_record.clone()),
                    goal: None,
                    side_chat: false,
                    queue_held: false,
                    limit_recovery: None,
                    issues: Vec::new(),
                    pull_requests: Vec::new(),
                session_epoch: 1,
                attached_topic_id: None,
                context_policy: ThreadContextPolicy::Normal,
                };

                // Insert thread row before handoff and turn items for FK constraints.
                ProjectionStore::upsert_thread(tx, &thread)?;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadCreated {
                        thread: thread.clone(),
                    },
                ));
                PeerStore::save_handoff(tx, &handoff_record)?;

                for mut item in portable_items {
                    set_turn_item_thread(&mut item, thread_id.clone());
                    if let Some(preview) = turn_item_preview(&item) {
                        thread.latest_message_preview = Some(preview);
                    }
                    ProjectionStore::insert_import_item(tx, &item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item },
                    ));
                }

                thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated {
                        thread: thread.clone(),
                    },
                ));
                result_thread = Some(thread);
            }

            Ok(InternalWrite {
                events,
                ..Default::default()
            })
        })?;

        result_thread.context("failed to adopt handoff thread")
    }

    /// Builds a bounded portable transcript summary (up to 100 recent user/assistant
    /// items within 32,000 bytes), stripping run IDs, provider session IDs, requests,
    /// and credentials.
    pub fn build_portable_context(&self, thread_id: &ThreadId) -> Result<(Vec<TurnItem>, String)> {
        let items = self.with_read_transaction(|tx| {
            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                anyhow::bail!("thread {thread_id} not found");
            }
            ProjectionStore::list_context_items(tx, thread_id)
        })?;

        let bounded = bound_portable_items(&items, MAX_PORTABLE_BYTES);
        let summary = format_portable_context(&bounded, MAX_PORTABLE_BYTES);
        Ok((bounded, summary))
    }

    /// Formats a bounded portable digest of `items` (excluding any caller-filtered items
    /// such as the currently starting run's user message) capped at `max_bytes`.
    pub fn format_portable_context_digest(items: &[TurnItem], max_bytes: usize) -> Option<String> {
        let bounded = bound_portable_items(items, max_bytes);
        if bounded.is_empty() {
            return None;
        }
        Some(format_portable_context_body(&bounded, max_bytes))
    }

    /// Enqueues an automatic restart continuation run while preserving any delegated task
    /// association. Only called by `ProviderRuntimeRecoveryService::recover_on_startup`.
    pub async fn enqueue_restart_continuation(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
        text: String,
        delegated_task_id: Option<DelegatedTaskId>,
    ) -> Result<CommandReceipt> {
        let _guard = self.command_lock.lock().await;
        let max_mode = self.config.host_max_runtime_mode;
        let session_active = self.session_active_check();
        let command_id = CommandId::generate();
        let commit_command_id = command_id.clone();
        let outcome = self.sink.commit_command_with(&command_id, move |tx| {
            let now = IsoDateTime::now();
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: format!("thread {thread_id} not found"),
                });
            };
            if thread.archived_at.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: format!("thread {thread_id} is archived"),
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: err,
                });
            }
            if thread.queue_held {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: "Restart requires explicit user action for this thread.".to_owned(),
                });
            }
            let interrupted_run_id = ProjectionStore::get_restart_recovery_state(tx, &thread_id)?
                .and_then(|state| state.interrupted_run_id);
            if let Some(ref run_id) = interrupted_run_id
                && result_reports::is_result_recovery_run(tx, &thread_id, run_id)?
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: "An interrupted re-summarize turn must be requested again.".to_owned(),
                });
            }
            let has_active = thread.active_run_id.is_some()
                && matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                );
            if has_active {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "runRestartContinue".to_owned(),
                    error: format!("thread {thread_id} already has an active run"),
                });
            }
            let delegated_task = if let Some(task_id) = delegated_task_id.as_ref() {
                let Some(task) = ProjectionStore::get_delegated_task(tx, task_id)? else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: format!("delegated task {task_id} not found"),
                    });
                };
                if task.child_thread_id != thread_id {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: format!(
                            "delegated task {task_id} does not belong to thread {thread_id}"
                        ),
                    });
                }
                if matches!(task.status, RunStatus::Cancelled | RunStatus::Completed)
                    || matches!(
                        task.work_state,
                        DelegatedTaskWorkState::Cancelled
                            | DelegatedTaskWorkState::Completed
                            | DelegatedTaskWorkState::ResultAvailable
                    )
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: format!("delegated task {task_id} is already settled"),
                    });
                }
                if crate::effect_worker::is_delegated_parent_stopped(tx, &task)? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: format!(
                            "delegated task {task_id} skipped because parent thread was stopped"
                        ),
                    });
                }
                Some(task)
            } else {
                None
            };
            let topic = topic_for_thread(tx, &thread)?;
            if let Some(ref topic) = topic {
                if topic.automation_paused {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: format!("Topic {} automation is paused", topic.id),
                    });
                }
                if thread.id == topic.lead_thread_id && topic.max_auto_turns_per_human_turn > 0 {
                    let used = read_topic_auto_turns_used(tx, &topic.id)?;
                    if used >= u64::from(topic.max_auto_turns_per_human_turn) {
                        let mut paused_topic = topic.clone();
                        paused_topic.automation_paused = true;
                        paused_topic.automation_pause_reason =
                            Some(cgear_contracts::AutomationPauseReason::AutoTurnBudget);
                        paused_topic.revision += 1;
                        paused_topic.updated_at = now.clone();
                        return Ok(CommandDecision::Commit(CommandCommit {
                            command_id: commit_command_id,
                            aggregate_kind: AggregateKind::Topic,
                            aggregate_id: paused_topic.id.to_string(),
                            command_type: "runRestartContinue".to_owned(),
                            events: vec![PendingEvent {
                                aggregate_kind: AggregateKind::Topic,
                                stream_id: paused_topic.id.to_string(),
                                event: OrchestrationEvent::TopicUpdated {
                                    topic: paused_topic,
                                },
                            }],
                            effects: Vec::new(),
                            notifications: Vec::new(),
                        }));
                    }
                    set_topic_auto_turns_used(tx, &topic.id, used + 1, &now)?;
                }
            }

            let effective_selection = thread.model_selection.clone();
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
            let mut run = RunRecord {
                id: run_id.clone(),
                thread_id: thread_id.clone(),
                ordinal,
                status: RunStatus::Queued,
                provider_instance_id: effective_selection.instance_id.clone(),
                model_selection: effective_selection.clone(),
                runtime_mode: thread.runtime_mode,
                interaction_mode: thread.interaction_mode,
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                parent_run_id: None,
                delegated_task_id: delegated_task_id.clone(),
                requested_at: now.clone(),
                started_at: None,
                completed_at: None,
                error: None,
                attachments: Vec::new(),
                usage: None,
                queue_order: None,
                follows_thread_selection: true,
                fresh_context: false,
                output_schema: None,
                structured_output: None,
                delegation_grant: None,
            };
            let effective_mode = if let Some(ref topic) = topic
                && thread.id != topic.lead_thread_id
            {
                let grant_source_run_id = interrupted_run_id
                    .as_ref()
                    .or_else(|| delegated_task.as_ref().and_then(|t| t.child_run_id.as_ref()));
                let mut grant = match grant_source_run_id {
                    Some(rid) => ProjectionStore::get_run(tx, rid)?
                        .filter(|r| r.thread_id == thread_id)
                        .and_then(|r| r.delegation_grant),
                    None => None,
                };
                run.delegation_grant = grant.clone();
                if let Some(err) = validate_topic_queued_run_start(
                    tx,
                    &thread,
                    &run,
                    max_mode,
                    None,
                    session_active.as_deref(),
                )? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type: "runRestartContinue".to_owned(),
                        error: err,
                    });
                }
                if let Some(ref mut g) = grant {
                    g.runtime_ceiling = renarrow_grant_ceiling_in_tx(
                        tx,
                        g,
                        max_mode,
                        topic.worker_runtime_ceiling,
                        Some(thread.runtime_mode),
                    )?;
                    g.topic_revision = Some(topic.revision);
                }
                run.delegation_grant = grant;
                effective_queued_runtime_mode(
                    tx,
                    &thread,
                    &mut run,
                    max_mode,
                    session_active.as_deref(),
                    None,
                )?
            } else {
                if let Some(ref topic) = topic {
                    let mut grant = match interrupted_run_id.as_ref() {
                        Some(rid) => ProjectionStore::get_run(tx, rid)?
                            .filter(|r| r.thread_id == thread_id)
                            .and_then(|r| r.delegation_grant),
                        None => None,
                    };
                    if let Some(ref g) = grant
                        && let Some(ref sid) = g.granted_by_session_id
                        && is_session_revoked_in_tx(tx, session_active.as_deref(), sid)?
                    {
                        grant = None;
                    }
                    if let Some(ref mut g) = grant {
                        // Do not cap the Lead's delegation grant by thread.runtime_mode:
                        // Topic Leads run read-only (ApprovalRequired) while delegating workers.
                        g.runtime_ceiling = renarrow_grant_ceiling_in_tx(
                            tx,
                            g,
                            max_mode,
                            topic.worker_runtime_ceiling,
                            None,
                        )?;
                        g.topic_revision = Some(topic.revision);
                    }
                    run.delegation_grant = grant;
                }
                let mut ceiling = max_mode;
                if let Some(ref parent_id) = thread.lineage.parent_thread_id
                    && let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)?
                {
                    ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
                }
                narrow_runtime_mode(ceiling, thread.runtime_mode)
            };
            run.runtime_mode = effective_mode;
            let user_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: Some(run_id.clone()),
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                notification: None,
                sender_thread_id: None,
                text: text.clone(),
                attachments: Vec::new(),
                created_at: now.clone(),
            };
            let mut events = vec![
                thread_event(&thread_id, OrchestrationEvent::RunUpdated { run }),
                thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: user_item },
                ),
            ];
            if let Some(mut task) = delegated_task {
                task.status = RunStatus::Running;
                task.work_state = DelegatedTaskWorkState::Working;
                task.child_run_id = Some(run_id.clone());
                task.summary = None;
                task.has_pending_question = false;
                task.has_pending_approval = false;
                task.completed_at = None;
                task.updated_at = now.clone();
                let parent_thread_id = task.parent_thread_id.clone();
                events.push(thread_event(
                    &parent_thread_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                ));
            }
            thread.status = ThreadStatus::Running;
            thread.active_run_id = Some(run_id.clone());
            thread.latest_run_id = Some(run_id.clone());
            thread.model_selection = effective_selection.clone();
            thread.provider_instance_id = effective_selection.instance_id;
            thread.runtime_mode = effective_mode;
            thread.latest_message_preview = Some(preview_text(&text));
            thread.item_count = thread.item_count.saturating_add(1);
            thread.last_error = None;
            thread.updated_at = now.clone();
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));
            ProjectionStore::mark_restart_continuation(tx, &thread_id, &run_id, &now)?;
            let effects = vec![PendingEffect::new(
                thread_id.clone(),
                OutboxEffect::StartTurn {
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    prompt: text,
                },
            )];
            Ok(CommandDecision::Commit(CommandCommit {
                command_id: commit_command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type: "runRestartContinue".to_owned(),
                events,
                effects,
                notifications: Vec::new(),
            }))
        })?;
        Ok(outcome.receipt)
    }

    /// Idempotent delegation helper for M3's `OrchestratorMcpService`.
    /// Deduplicates by `(parent_run_id, client_request_id)` when `client_request_id` is set.
    pub async fn create_delegated_task(
        &self,
        input: CreateDelegatedTaskInput,
    ) -> Result<(DelegatedTaskRecord, CommandReceipt)> {
        let _guard = self.command_lock.lock().await;
        let max_mode = self.config.host_max_runtime_mode;

        if let Some(ref req_id) = input.client_request_id {
            let existing = self.with_read_connection(|conn| {
                let Some(task) = ProjectionStore::find_delegated_task_by_client_request(
                    conn,
                    &input.parent_run_id,
                    req_id,
                )?
                else {
                    return Ok(None);
                };
                let seq = ProjectionStore::latest_seq(conn)?;
                Ok(Some((task, seq)))
            })?;
            if let Some((task, seq)) = existing {
                let receipt = CommandReceipt {
                    command_id: input.command_id.unwrap_or_else(CommandId::generate),
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: task.parent_thread_id.to_string(),
                    command_type: "delegatedTaskCreate".to_owned(),
                    accepted_at: task.created_at.clone(),
                    result_sequence: seq,
                    status: CommandReceiptStatus::Accepted,
                    error: None,
                };
                return Ok((task, receipt));
            }
        }

        let command_id = input.command_id.unwrap_or_else(CommandId::generate);
        let task_id = input.task_id.unwrap_or_else(DelegatedTaskId::generate);
        let child_thread_id = ThreadId::generate();
        let child_run_id = RunId::generate();

        let cmd = OrchestrationCommand::DelegatedTaskCreate {
            command_id: command_id.clone(),
            task_id: task_id.clone(),
            parent_thread_id: input.parent_thread_id,
            parent_run_id: input.parent_run_id,
            child_thread_id,
            child_run_id,
            title: input.title,
            task: input.task,
            role: input.role,
            model_selection: input.model_selection,
            runtime_mode: input.runtime_mode,
            interaction_mode: input.interaction_mode,
            client_request_id: input.client_request_id,
            isolation: None,
            workspace_backend: None,
            wake_policy: input.wake_policy,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        };

        let mut _lifecycle_cleanup: Vec<ThreadLifecycleCleanup> = Vec::new();
        let outcome = self
            .sink
            .commit_command_with(&command_id, |tx| {
                let topic_cwd_root = self.topic_cwd_root();
                let session_active = self.session_active_check();
                build_command(
                    tx,
                    cmd,
                    max_mode,
                    None,
                    None,
                    &mut _lifecycle_cleanup,
                    None,
                    topic_cwd_root.as_deref(),
                    None,
                    session_active.as_deref(),
                    None,
                    &mut None,
                )
            })?;

        let task = self
            .with_read_connection(|conn| ProjectionStore::get_delegated_task(conn, &task_id))?
            .with_context(|| {
                format!(
                    "delegated task {task_id} was not persisted (receipt status: {:?}, error: {:?})",
                    outcome.receipt.status, outcome.receipt.error
                )
            })?;
        Ok((task, outcome.receipt))
    }

    pub async fn cancel_delegated_task(
        &self,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        reason: Option<String>,
    ) -> Result<CommandReceipt> {
        self.dispatch(OrchestrationCommand::DelegatedTaskCancel {
            command_id: CommandId::generate(),
            parent_thread_id,
            task_id,
            reason,
        })
        .await
    }

    pub async fn update_delegated_task_wake_policy(
        &self,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
        wake_policy: DelegatedWakePolicy,
    ) -> Result<CommandReceipt> {
        self.dispatch(OrchestrationCommand::DelegatedTaskUpdateWakePolicy {
            command_id: CommandId::generate(),
            parent_thread_id,
            task_id,
            wake_policy,
        })
        .await
    }

    pub async fn dispose_delegated_task_notification(
        &self,
        parent_thread_id: ThreadId,
        task_id: DelegatedTaskId,
    ) -> Result<CommandReceipt> {
        self.dispatch(OrchestrationCommand::DelegatedTaskDisposeNotification {
            command_id: CommandId::generate(),
            parent_thread_id,
            task_id,
        })
        .await
    }

    /// Transitions a finished delegated task from `ResultAvailable` to `Completed`
    /// after the parent thread reads its result via `task_status` or receives a completion wake.
    pub async fn mark_delegated_task_delivered(
        &self,
        task_id: &DelegatedTaskId,
    ) -> Result<Option<DelegatedTaskRecord>> {
        self.mark_delegated_task_delivered_by(task_id, None).await
    }

    /// Transitions a finished delegated task from `ResultAvailable` to `Completed` and
    /// optionally records `observer_run_id` as `observed_by_parent_run_id`.
    pub async fn mark_delegated_task_delivered_by(
        &self,
        task_id: &DelegatedTaskId,
        observer_run_id: Option<&RunId>,
    ) -> Result<Option<DelegatedTaskRecord>> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let observer = observer_run_id.cloned();
        let mut updated_task = None;

        self.sink.write_internal_with(|tx| {
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)? else {
                return Ok(InternalWrite::default());
            };
            if !task.status.is_terminal() || task.notification_disposed_at.is_some()
                || matches!(task.completion_delivery, Some(CompletionDelivery::Acknowledged { .. }))
            {
                updated_task = Some(task);
                return Ok(InternalWrite::default());
            }
            if let Some(id) = &observer {
                anyhow::ensure!(
                    ProjectionStore::get_run(tx, id)?.is_some_and(|r| r.thread_id == task.parent_thread_id),
                    "observer does not belong to the parent thread"
                );
            }
            let mut events = Vec::new();
            let withdrawn = withdraw_waiting_completion(tx, &task, &now, &mut events)?;
            let previous = task.clone();
            task.completion_delivery = Some(CompletionDelivery::Acknowledged {
                observed_by_run_id: observer.clone(),
            });
            if task.work_state == DelegatedTaskWorkState::ResultAvailable {
                task.work_state = DelegatedTaskWorkState::Completed;
            }
            if withdrawn || task.observed_by_parent_run_id.is_none() {
                task.observed_by_parent_run_id = observer.clone();
            }
            ProjectionStore::dismiss_notifications_for_source(
                tx, &task.parent_thread_id, "delegated_task", task.task_id.as_str(),
            )?;
            if task != previous {
                task.updated_at = now.clone();
                events.push(thread_event(&task.parent_thread_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() }));
            }
            updated_task = Some(task);
            Ok(InternalWrite { events, ..Default::default() })
        })?;

        Ok(updated_task)
    }

    /// Paths and commits to look up in `run_id`'s checkpoint, when the run is a delegated
    /// Worker run whose acceptance evidence is not recorded yet.
    pub fn delegated_evidence_request(
        &self,
        run_id: &RunId,
    ) -> Result<Option<(Vec<String>, Vec<String>)>> {
        let db = self.db().lock().expect("database mutex poisoned");
        let conn = db.connection();
        Ok(pending_evidence_task(conn, run_id)?.map(|(run, task)| {
            let policy = &task.acceptance.as_ref().expect("pending evidence has a policy").policy;
            crate::acceptance::lookup_request(policy, run.structured_output.as_ref())
        }))
    }

    /// Records the evidence for `run_id` from what its checkpoint holds. Records once per run.
    pub async fn record_delegated_evidence(
        &self,
        run_id: &RunId,
        lookup: crate::acceptance::EvidenceLookup,
    ) -> Result<()> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        self.sink.write_internal_with(|tx| {
            let Some((run, mut task)) = pending_evidence_task(tx, run_id)? else {
                return Ok(InternalWrite::default());
            };
            let acc = task.acceptance.as_mut().expect("pending evidence has a policy");
            acc.evidence = Some(crate::acceptance::build_evidence(
                &acc.policy,
                run_id,
                run.structured_output.as_ref(),
                &lookup,
                &now,
            ));
            crate::acceptance::record_evidence_progress(&mut task);
            task.updated_at = now.clone();
            Ok(InternalWrite {
                events: vec![thread_event(
                    &task.parent_thread_id.clone(),
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                )],
                ..Default::default()
            })
        })?;
        Ok(())
    }

    /// Preserve the original prompt for explicit resume. Never loop on a
    /// provider refusal or silently replay an ambiguous transport failure.
    pub(crate) async fn hold_unstarted_completion(
        &self, effect_id: &str, thread_id: &ThreadId, run_id: &RunId, error: &str,
    ) -> Result<bool> {
        let _guard = self.command_lock.lock().await;
        let mut held = false;
        self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                return Ok(InternalWrite::default());
            };
            let Some(run) = ProjectionStore::get_run(tx, run_id)? else {
                return Ok(InternalWrite::default());
            };
            if thread.archived_at.is_some() || thread.active_run_id.as_ref() != Some(run_id)
                || run.thread_id != *thread_id || run.status != RunStatus::Queued || run.started_at.is_some()
            {
                return Ok(InternalWrite::default());
            }
            let now = IsoDateTime::now();
            ProjectionStore::settle_outbox_effect(tx, effect_id, false, Some(error), &now)?;
            thread.active_run_id = None;
            thread.queue_held = true;
            thread.status = ThreadStatus::Error;
            thread.last_error = Some(format!("Delegated result delivery unconfirmed. Check before resuming the queue. {error}"));
            thread.updated_at = now;
            held = true;
            Ok(InternalWrite {
                events: vec![thread_event(thread_id, OrchestrationEvent::ThreadUpdated { thread })],
                ..Default::default()
            })
        })?;
        Ok(held)
    }

    /// Commit provider acceptance and the successful outbox receipt together.
    /// A concurrent explicit observation or disposal takes precedence.
    pub(crate) async fn settle_completion_delivery(
        &self, effect_id: &str, parent: &ThreadId, run_id: &RunId,
        ids: &[DelegatedTaskId], now: &IsoDateTime,
    ) -> Result<()> {
        let _guard = self.command_lock.lock().await;
        self.sink.write_internal_with(|tx| {
            ProjectionStore::settle_outbox_effect(tx, effect_id, true, None, now)?;
            let mut events = Vec::new();
            for id in ids {
                let Some(mut task) = ProjectionStore::get_delegated_task(tx, id)? else { continue };
                if &task.parent_thread_id != parent ||
                    !matches!(&task.completion_delivery, Some(CompletionDelivery::Claimed { run_id: owner }) if owner == run_id) {
                    continue;
                }
                task.completion_delivery = Some(CompletionDelivery::Delivered { run_id: run_id.clone() });
                task.observed_by_parent_run_id = Some(run_id.clone());
                task.updated_at = now.clone();
                events.push(thread_event(parent, OrchestrationEvent::DelegatedTaskUpdated { task }));
            }
            Ok(InternalWrite { events, ..Default::default() })
        })?;
        Ok(())
    }

    /// Returns an unstarted automatic run back to `Queued` and transitions its thread to `Idle`
    /// if its Topic is STILL paused under `command_lock`. Returns `Ok(true)` if requeued, or
    /// `Ok(false)` if the Topic was already resumed before acquiring `command_lock` (caller
    /// should proceed with starting the turn).
    pub async fn requeue_paused_auto_run(
        &self,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<bool> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let mut requeued = false;
        self.sink.write_internal_with(|tx| {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, thread_id)? else {
                return Ok(InternalWrite::default());
            };
            let Some(mut run) = ProjectionStore::get_run(tx, run_id)? else {
                return Ok(InternalWrite::default());
            };
            if thread.active_run_id.as_ref() != Some(run_id) || !run.status.is_active() {
                return Ok(InternalWrite::default());
            }
            if !is_thread_topic_automation_paused(tx, &thread)? {
                return Ok(InternalWrite::default());
            }
            run.status = RunStatus::Queued;
            run.started_at = None;
            thread.active_run_id = None;
            thread.status = ThreadStatus::Idle;
            thread.updated_at = now.clone();
            topic_asks::mark_target_run_queued_tx(tx, run_id, &now)?;
            if !topic_asks::is_budget_exempt_topic_ask_run(tx, thread_id, run_id)?
                && !topic_handoffs::is_budget_exempt_topic_handoff_run(tx, thread_id, run_id)?
                && let Some(topic) = topic_for_thread(tx, &thread)?
                && thread.id == topic.lead_thread_id
            {
                let used = read_topic_auto_turns_used(tx, &topic.id)?;
                if used > 0 {
                    set_topic_auto_turns_used(tx, &topic.id, used - 1, &now)?;
                }
            }
            requeued = true;
            Ok(InternalWrite {
                events: vec![
                    thread_event(thread_id, OrchestrationEvent::RunUpdated { run }),
                    thread_event(thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                ..Default::default()
            })
        })?;
        Ok(requeued)
    }

    /// Atomically delivers at most one pending/claimed delegated-task completion or failure
    /// notification to the parent thread under `command_lock`, avoiding TOCTOU races with
    /// dispose/policy changes, ignoring stale/archived states, honoring `queue_held`, and
    /// keeping mailbox status, parent wake, receipt, and task observation consistent.
    pub async fn deliver_delegated_result(
        &self,
        parent_thread_id: &ThreadId,
        task_id: &DelegatedTaskId,
        steerable_session_id: Option<&SessionId>,
    ) -> Result<DelegatedResultDeliveryOutcome> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let max_mode = self.config.host_max_runtime_mode;
        let steerable_session = steerable_session_id.cloned();
        let mut outcome = DelegatedResultDeliveryOutcome::Skipped;
        let mut deferred_error: Option<String> = None;

        let receipt = (AggregateKind::Thread, parent_thread_id.as_str(), "deliverDelegatedResult");
        self.sink.write_internal_and_record(Some(receipt), |tx| {
            let Some(entry) =
                find_active_delegated_notification(tx, parent_thread_id, task_id)?
            else {
                return Ok(InternalWrite::default());
            };

            let command_id =
                CommandId::new(format!("deliver-delegated:{parent_thread_id}:{task_id}:{}", entry.id));
            let wake_run_id = RunId::new(format!("run_del_{}", entry.id));
            let mut events = Vec::new();
            let mut effects = Vec::new();

            if let Some(existing) = ProjectionStore::get_command_receipt(tx, &command_id)?
                && existing.status == CommandReceiptStatus::Accepted
            {
                ProjectionStore::mark_notification_delivered(tx, &entry.id, &now)?;
                if let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)? {
                    let existing_run = ProjectionStore::get_run(tx, &wake_run_id)?;
                    let mut changed = false;
                    if task.work_state == DelegatedTaskWorkState::ResultAvailable {
                        task.work_state = DelegatedTaskWorkState::Completed;
                        changed = true;
                    }
                    if task.observed_by_parent_run_id.is_none()
                        && existing_run.is_some()
                    {
                        task.observed_by_parent_run_id = Some(wake_run_id);
                        changed = true;
                    }
                    if changed {
                        task.updated_at = now.clone();
                        events.push(thread_event(
                            parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task },
                        ));
                    }
                }
                return Ok(InternalWrite {
                    events,
                    ..Default::default()
                });
            }

            let Some(task) = ProjectionStore::get_delegated_task(tx, task_id)? else {
                dismiss_notification_by_id(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            };
            if &task.parent_thread_id != parent_thread_id {
                dismiss_notification_by_id(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            }
            if task.work_state == DelegatedTaskWorkState::Completed {
                ProjectionStore::mark_notification_delivered(tx, &entry.id, &now)?;
                return Ok(InternalWrite::default());
            }
            if task.work_state == DelegatedTaskWorkState::Cancelled
                || !ProjectionStore::should_wake_for_result(tx, &task)?
            {
                dismiss_notification_by_id(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            }

            let Some(mut parent_thread) =
                ProjectionStore::get_thread_shell(tx, parent_thread_id)?
            else {
                dismiss_notification_by_id(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            };
            if parent_thread.archived_at.is_some() {
                dismiss_notification_by_id(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            }
            if let Some(err) = check_handoff_mutation_lock(&parent_thread) {
                release_claimed_notification(tx, &entry.id)?;
                if parent_thread.handoff.as_ref().is_some_and(|h| matches!(
                    h.status, ThreadHandoffStatus::Offered | ThreadHandoffStatus::Transferring
                )) {
                    outcome = DelegatedResultDeliveryOutcome::Deferred;
                } else {
                    deferred_error = Some(err);
                }
                return Ok(InternalWrite::default());
            }

            let topic_for_parent =
                ProjectionStore::get_topic_by_lead_thread_id(tx, parent_thread_id)?;
            if let Some(ref topic) = topic_for_parent
                && topic.automation_paused
            {
                release_claimed_notification(tx, &entry.id)?;
                return Ok(InternalWrite::default());
            }
            let session_active = self.session_active_check();
            let inherited_grant = if let Some(ref topic) = topic_for_parent {
                let origin_grant = ProjectionStore::get_run(tx, &task.parent_run_id)?
                    .and_then(|r| r.delegation_grant);
                origin_grant.map(|mut grant| {
                    grant.runtime_ceiling = narrow_runtime_mode(
                        narrow_runtime_mode(max_mode, grant.runtime_ceiling),
                        topic.worker_runtime_ceiling,
                    );
                    grant.topic_revision = Some(topic.revision);
                    grant
                })
            } else {
                None
            };

            // For Topic Lead threads, coalesce all currently pending sibling notifications
            // from the same parent_run_id into one atomic wake turn.
            let mut batch_entries: Vec<(NotificationMailboxEntry, DelegatedTaskRecord)> =
                vec![(entry.clone(), task.clone())];
            if topic_for_parent.is_some() {
                let extra = find_ready_sibling_delegated_notifications(
                    tx,
                    parent_thread_id,
                    &task.parent_run_id,
                    &entry.id,
                    &task.task_id,
                )?;
                batch_entries.extend(extra);
            }
            let batch_tasks: Vec<DelegatedTaskRecord> =
                batch_entries.iter().map(|(_, t)| t.clone()).collect();
            let batch_snapshots = resolve_batch_snapshots(tx, &batch_tasks)?;
            let text = if batch_tasks.len() == 1 {
                format_delegated_completion_wake_with_snapshot(
                    &batch_tasks[0],
                    batch_snapshots.first().and_then(Option::as_ref),
                )
            } else {
                crate::wake_budget::format_delegated_completion_batch_with_snapshots(
                    &batch_tasks,
                    &batch_snapshots,
                    crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES,
                )
            };
            let batch_task_ids: Vec<DelegatedTaskId> =
                batch_tasks.iter().map(|t| t.task_id.clone()).collect();
            let batch_status = batch_tasks
                .iter()
                .skip(1)
                .fold(batch_tasks[0].status, |acc, t| {
                    combined_completion_status(acc, t.status)
                });
            let batch_title = if batch_tasks.len() == 1 {
                batch_tasks[0].title.clone()
            } else {
                format!("{} delegated tasks", batch_tasks.len())
            };
            let notification = Some(DelegatedNotification::DelegatedTask {
                title: batch_title,
                task_ids: batch_task_ids,
                parent_run_id: task.parent_run_id.clone(),
                status: batch_status,
            });
            let sender_thread_id = if batch_tasks.len() == 1 {
                Some(task.child_thread_id.clone())
            } else {
                None
            };
            let has_active = parent_thread.active_run_id.is_some()
                && matches!(
                    parent_thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                );

            let active_run_allows_steer = if topic_for_parent.is_some() {
                if let Some(ref active_run_id) = parent_thread.active_run_id
                    && let Some(active_run) = ProjectionStore::get_run(tx, active_run_id)?
                {
                    grant_allows_steering_into_in_tx(
                        tx,
                        inherited_grant.as_ref(),
                        active_run.delegation_grant.as_ref(),
                        session_active.as_deref(),
                    )?
                } else {
                    false
                }
            } else {
                true
            };

            let waits_for_human = match parent_thread.active_run_id {
                Some(ref active_run_id) => ProjectionStore::get_run(tx, active_run_id)?
                    .map(|run| result_waits_for_human(tx, &run, &task))
                    .transpose()?
                    .unwrap_or(false),
                None => false,
            };
            let active_is_topic_ask = match parent_thread.active_run_id {
                Some(ref active_run_id) => {
                    topic_asks::is_topic_ask_run(tx, parent_thread_id, active_run_id)?
                }
                None => false,
            };
            let can_steer = !parent_thread.queue_held
                && parent_thread.status == ThreadStatus::Running
                && steerable_session.as_ref().is_some()
                && parent_thread.active_run_id.as_ref().is_some()
                && active_run_allows_steer
                && !waits_for_human
                && !active_is_topic_ask;
            let observer_run_id = if let Some((run_id, item)) =
                merge_waiting_completion(tx, &parent_thread, &batch_tasks)?
            {
                // Cross-grant merge must never escalate permissions: intersect grants on the queued wake run.
                if topic_for_parent.is_some()
                    && let Some(mut queued_run) = ProjectionStore::get_run(tx, &run_id)?
                {
                    let narrowed = intersect_delegation_grants_in_tx(
                        tx,
                        queued_run.delegation_grant.as_ref(),
                        inherited_grant.as_ref(),
                        session_active.as_deref(),
                    )?;
                    if queued_run.delegation_grant != narrowed {
                        queued_run.delegation_grant = narrowed;
                        events.push(thread_event(
                            parent_thread_id,
                            OrchestrationEvent::RunUpdated { run: queued_run },
                        ));
                    }
                }
                // The item keeps its ordinal and id. Promotion reads its current text.
                if parent_thread.latest_run_id.as_ref() == Some(&run_id)
                    && let TurnItem::UserMessage { text, .. } = &item
                {
                    parent_thread.latest_message_preview = Some(preview_text(text));
                }
                parent_thread.updated_at = now.clone();
                events.push(thread_event(parent_thread_id, OrchestrationEvent::TurnItemUpserted { item }));
                events.push(thread_event(parent_thread_id, OrchestrationEvent::ThreadUpdated { thread: parent_thread }));
                run_id
            } else if can_steer
                && let (Some(active_run_id), Some(sid)) = (
                    parent_thread.active_run_id.clone(),
                    steerable_session.as_ref(),
                )
                && ProjectionStore::get_run(tx, &active_run_id)?
                    .is_some_and(|r| r.status.is_active())
                && ProjectionStore::get_active_provider_session(tx, parent_thread_id)?
                    .is_some_and(|s| &s.session_id == sid)
            {
                let item_id = TurnItemId::generate();
                let steer_item = TurnItem::UserMessage {
                    id: item_id.clone(),
                    thread_id: parent_thread_id.clone(),
                    run_id: Some(active_run_id.clone()),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    notification,
                    sender_thread_id: sender_thread_id.clone(),
                    text: text.clone(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                };
                parent_thread.item_count = parent_thread.item_count.saturating_add(1);
                parent_thread.latest_message_preview = Some(preview_text(&text));
                parent_thread.updated_at = now.clone();
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: steer_item },
                ));
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::ThreadUpdated {
                        thread: parent_thread,
                    },
                ));
                effects.push(PendingEffect::new(
                    parent_thread_id.clone(),
                    OutboxEffect::SteerTurn {
                        session_id: sid.clone(),
                        thread_id: parent_thread_id.clone(),
                        run_id: active_run_id.clone(),
                        item_id,
                    },
                ));
                active_run_id
            } else {
                let effective_selection = parent_thread.model_selection.clone();
                let mut ceiling = max_mode;
                if let Some(ref grand_parent_id) = parent_thread.lineage.parent_thread_id
                    && let Some(grand_parent) =
                        ProjectionStore::get_thread_shell(tx, grand_parent_id)?
                {
                    ceiling = narrow_runtime_mode(ceiling, grand_parent.runtime_mode);
                }
                let effective_mode = narrow_runtime_mode(ceiling, parent_thread.runtime_mode);
                let ordinal = ProjectionStore::next_run_ordinal(tx, parent_thread_id)?;
                let mut start_immediately = !has_active && !parent_thread.queue_held;
                let mut promoted_run_id = None;
                if start_immediately
                    && promote_pending_human_run(
                        tx,
                        &mut parent_thread,
                        max_mode,
                        session_active.as_deref(),
                        &now,
                        &mut events,
                        &mut effects,
                    )?
                {
                    start_immediately = false;
                    promoted_run_id = parent_thread.active_run_id.clone();
                }
                if start_immediately
                    && let Some(ref topic) = topic_for_parent
                    && !try_consume_topic_auto_turn_budget(tx, topic, &now, &mut events)?
                {
                    release_claimed_notification(tx, &entry.id)?;
                    return Ok(InternalWrite {
                        events,
                        ..Default::default()
                    });
                }

                let run = RunRecord {
                    id: wake_run_id.clone(),
                    thread_id: parent_thread_id.clone(),
                    ordinal,
                    status: RunStatus::Queued,
                    provider_instance_id: effective_selection.instance_id.clone(),
                    model_selection: effective_selection.clone(),
                    runtime_mode: effective_mode,
                    interaction_mode: parent_thread.interaction_mode,
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    parent_run_id: Some(task.parent_run_id.clone()),
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: true,
                    fresh_context: false,
                    output_schema: None,
                    structured_output: None,
                    delegation_grant: inherited_grant,
                };
                let user_item = TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: parent_thread_id.clone(),
                    run_id: Some(wake_run_id.clone()),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Server,
                    notification,
                    sender_thread_id: sender_thread_id.clone(),
                    text: text.clone(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                };
                if start_immediately {
                    parent_thread.status = ThreadStatus::Running;
                    parent_thread.active_run_id = Some(wake_run_id.clone());
                    parent_thread.model_selection = effective_selection.clone();
                    parent_thread.provider_instance_id = effective_selection.instance_id;
                    parent_thread.runtime_mode = effective_mode;
                    parent_thread.last_error = None;
                    effects.push(PendingEffect::new(
                        parent_thread_id.clone(),
                        OutboxEffect::StartTurn {
                            thread_id: parent_thread_id.clone(),
                            run_id: wake_run_id.clone(),
                            prompt: text.clone(),
                        },
                    ));
                }
                parent_thread.latest_run_id =
                    promoted_run_id.or_else(|| Some(wake_run_id.clone()));
                parent_thread.latest_message_preview = Some(preview_text(&text));
                parent_thread.item_count = parent_thread.item_count.saturating_add(1);
                parent_thread.updated_at = now.clone();
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: user_item },
                ));
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::ThreadUpdated {
                        thread: parent_thread,
                    },
                ));
                wake_run_id
            };

            for (batch_entry, mut batch_task) in batch_entries {
                ProjectionStore::mark_notification_delivered(tx, &batch_entry.id, &now)?;
                batch_task.completion_delivery = Some(CompletionDelivery::Claimed {
                    run_id: observer_run_id.clone(),
                });
                if batch_task.work_state == DelegatedTaskWorkState::ResultAvailable {
                    batch_task.work_state = DelegatedTaskWorkState::Completed;
                }
                batch_task.observed_by_parent_run_id = Some(observer_run_id.clone());
                batch_task.updated_at = now.clone();
                events.push(thread_event(
                    parent_thread_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task: batch_task },
                ));
            }

            outcome = DelegatedResultDeliveryOutcome::Delivered;
            Ok(InternalWrite {
                command_id: Some(command_id),
                events,
                effects,
                notifications: Vec::new(),
            })
        })?;

        if let Some(err) = deferred_error {
            anyhow::bail!("delegated result delivery deferred: {err}");
        }
        Ok(outcome)
    }

    /// Compacts idle, non-archived, non-locked threads whose cumulative token usage since
    /// the last compaction exceeds `ServerSettings::auto_compact_threshold_tokens`,
    /// honoring `ServerSettings::auto_compact_idle_minutes` when configured.
    pub async fn maybe_idle_compact(&self) -> Result<usize> {
        let _guard = self.command_lock.lock().await;
        let now = IsoDateTime::now();
        let (threshold, idle_minutes) = self.with_read_connection(|conn| {
            let settings = SettingsStore::get_server_settings(conn)?;
            Ok((
                settings.auto_compact_threshold_tokens,
                settings.auto_compact_idle_minutes,
            ))
        })?;
        let Some(threshold) = threshold.filter(|t| *t > 0) else {
            return Ok(0);
        };
        let min_idle_secs: Option<i64> = idle_minutes
            .filter(|m| *m > 0)
            .map(|m| i64::from(m) * 60);
        let candidate_ids: Vec<ThreadId> = self.with_read_connection(|conn| {
            Ok(ProjectionStore::list_threads(conn, false)?
                .into_iter()
                .filter(|t| {
                    t.status == ThreadStatus::Idle
                        && t.active_run_id.is_none()
                        && t.pending_request_count == 0
                        && t.snoozed_until.is_none()
                        && t.settled_override != Some(SettlementOverride::Settled)
                        && t.settled_at.is_none()
                        && check_handoff_mutation_lock(t).is_none()
                })
                .map(|t| t.id)
                .collect())
        })?;

        let mut compacted = 0usize;
        for thread_id in candidate_ids {
            let did_compact = self.sink.write_internal_with(|tx| {
                let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                    return Ok(InternalWrite::default());
                };
                if checkpoint_recovery(tx, &thread_id)?.is_some()
                    || compaction_blocker_reason(tx, &thread, CompactionTrigger::Idle)?.is_some() {
                    return Ok(InternalWrite::default());
                }
                let runs = ProjectionStore::list_runs(tx, &thread_id)?;
                // Ignore cancelled runs that never started (e.g. removed/steered queued messages),
                // matching upstream `IdleCompaction.ts`.
                let Some(latest_run) = runs
                    .iter()
                    .filter(|r| r.status != RunStatus::Cancelled || r.started_at.is_some())
                    .max_by_key(|r| r.ordinal)
                else {
                    return Ok(InternalWrite::default());
                };
                if latest_run.status != RunStatus::Completed {
                    return Ok(InternalWrite::default());
                }
                let Some(completed_at) = latest_run.completed_at.as_ref() else {
                    return Ok(InternalWrite::default());
                };
                if let Some(idle_secs) = min_idle_secs
                    && completed_at
                        .age_secs()
                        .is_none_or(|age| age < idle_secs)
                {
                    return Ok(InternalWrite::default());
                }
                if latest_run.provider_instance_id != thread.provider_instance_id
                    || latest_run.model_selection.model != thread.model_selection.model
                {
                    return Ok(InternalWrite::default());
                }
                if !needs_auto_compaction(tx, &thread_id, threshold)? {
                    return Ok(InternalWrite::default());
                }
                let (events, effects) =
                    apply_compaction(tx, &mut thread, None, &now)?;
                Ok(InternalWrite {
                    events,
                    effects,
                    ..Default::default()
                })
            })?;
            if !did_compact.is_empty() {
                compacted += 1;
            }
        }
        Ok(compacted)
    }

    /// Feeds a normalized `ProviderEvent` from an active adapter session into the
    /// orchestrator, buffering ephemeral text deltas in memory and flushing them cleanly
    /// on tool boundaries and turn completion.
    pub async fn ingest_provider_event(&self, event: ProviderEvent) -> Result<()> {
        if self.is_shutting_down() {
            return Ok(());
        }
        match event {
            ProviderEvent::TextDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            } => {
                self.ingest_delta(thread_id, run_id, item_id, delta, false)
                    .await
            }
            ProviderEvent::ReasoningDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            } => {
                self.ingest_delta(thread_id, run_id, item_id, delta, true)
                    .await
            }
            ProviderEvent::TurnStarted {
                thread_id,
                run_id,
                native_turn_id,
                started_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    if self.is_shutting_down() {
                        return Ok(InternalWrite::default());
                    }
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if thread.archived_at.is_some() || run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    if run.thread_id != thread_id {
                        anyhow::bail!("provider event does not belong to this thread");
                    }
                    if let Some(id) = native_turn_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
                        tx.execute("UPDATE provider_turn_bindings SET native_turn_id=?1 WHERE run_id=?2",
                            params![id,run_id.as_str()])?;
                    }
                    let mut events = Vec::new();
                    run.status = RunStatus::Running;
                    run.started_at.get_or_insert_with(|| started_at.clone());
                    topic_asks::mark_target_run_started_tx(tx, &run_id, &started_at)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));

                    thread.status = ThreadStatus::Running;
                    thread.active_run_id = Some(run_id.clone());
                    thread.latest_run_id = Some(run_id.clone());
                    thread.updated_at = started_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                        && !task.status.is_terminal()
                    {
                        task.status = RunStatus::Running;
                        task.work_state = DelegatedTaskWorkState::Working;
                        task.updated_at = started_at;
                        let parent_id = task.parent_thread_id.clone();
                        events.push(thread_event(
                            &parent_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task },
                        ));
                    }

                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallStarted {
                thread_id,
                run_id,
                item_id,
                native_item_id,
                tool_name,
                input,
                started_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &started_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let mut events = Vec::new();
                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }
                    let next_activity = if thread.status == ThreadStatus::Running {
                        Some(crate::activity::classify_tool_call_activity(&tool_name, &input))
                    } else {
                        None
                    };
                    let tool_item = TurnItem::ToolCall {
                        id: item_id,
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id),
                        native_item_id,
                        tool_name,
                        input,
                        output: None,
                        status: ToolCallStatus::InProgress,
                        exit_code: None,
                        details_truncated: false,
                        started_at: Some(started_at.clone()),
                        completed_at: None,
                        updated_at: started_at.clone(),
                    };
                    ProjectionStore::upsert_turn_item(tx, &tool_item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: tool_item },
                    ));
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.active_activity = next_activity;
                    thread.updated_at = started_at;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallUpdated {
                thread_id,
                run_id,
                item_id,
                output,
                status,
                updated_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let existing = ProjectionStore::get_turn_item(tx, &item_id)?;
                    let updated = match existing {
                        Some(TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid,
                            native_item_id,
                            tool_name,
                            input,
                            output: prev_out,
                            exit_code,
                            started_at,
                            completed_at,
                            ..
                        }) => {
                            let sanitized_output =
                                redact_secret_tool_output(&tool_name, &input, output.or(prev_out));
                            TurnItem::ToolCall {
                                id,
                                thread_id: tid,
                                run_id: rid.or(Some(run_id)),
                                native_item_id,
                                tool_name,
                                input,
                                output: sanitized_output,
                                status,
                                exit_code,
                                details_truncated: false,
                                started_at,
                                completed_at,
                                updated_at: updated_at.clone(),
                            }
                        }
                        _ => TurnItem::ToolCall {
                            id: item_id.clone(),
                            thread_id: thread_id.clone(),
                            run_id: Some(run_id),
                            native_item_id: None,
                            tool_name: "tool".to_owned(),
                            input: json!({}),
                            output: redact_secret_tool_output("tool", &json!({}), output),
                            status,
                            exit_code: None,
                            details_truncated: false,
                            started_at: Some(updated_at.clone()),
                            completed_at: None,
                            updated_at: updated_at.clone(),
                        },
                    };
                    let next_activity = if thread.status == ThreadStatus::Running {
                        if crate::activity::is_active_tool_status(status) {
                            match &updated {
                                TurnItem::ToolCall {
                                    tool_name, input, ..
                                } => Some(crate::activity::classify_tool_call_activity(
                                    tool_name, input,
                                )),
                                _ => None,
                            }
                        } else {
                            crate::activity::derive_thread_active_activity(
                                tx,
                                &thread_id,
                                thread.status,
                                thread.active_run_id.as_ref(),
                                Some(item_id.as_str()),
                            )?
                        }
                    } else {
                        None
                    };
                    let mut events = vec![thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: updated },
                    )];
                    if next_activity != thread.active_activity {
                        thread.active_activity = next_activity;
                        if updated_at > thread.updated_at {
                            thread.updated_at = updated_at;
                        }
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::ThreadUpdated { thread },
                        ));
                    }
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ToolCallCompleted {
                thread_id,
                run_id,
                item_id,
                output,
                exit_code,
                status,
                completed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let existing = ProjectionStore::get_turn_item(tx, &item_id)?;
                    let updated = match existing {
                        Some(TurnItem::ToolCall {
                            id,
                            thread_id: tid,
                            run_id: rid,
                            native_item_id,
                            tool_name,
                            input,
                            output: prev_out,
                            started_at,
                            ..
                        }) => {
                            let sanitized_output =
                                redact_secret_tool_output(&tool_name, &input, output.or(prev_out));
                            TurnItem::ToolCall {
                                id,
                                thread_id: tid,
                                run_id: rid.or(Some(run_id)),
                                native_item_id,
                                tool_name,
                                input,
                                output: sanitized_output,
                                status,
                                exit_code,
                                details_truncated: false,
                                started_at,
                                completed_at: Some(completed_at.clone()),
                                updated_at: completed_at.clone(),
                            }
                        }
                        _ => TurnItem::ToolCall {
                            id: item_id.clone(),
                            thread_id: thread_id.clone(),
                            run_id: Some(run_id),
                            native_item_id: None,
                            tool_name: "tool".to_owned(),
                            input: json!({}),
                            output: redact_secret_tool_output("tool", &json!({}), output),
                            status,
                            exit_code,
                            details_truncated: false,
                            started_at: Some(completed_at.clone()),
                            completed_at: Some(completed_at.clone()),
                            updated_at: completed_at.clone(),
                        },
                    };
                    let next_activity = if thread.status == ThreadStatus::Running {
                        if crate::activity::is_active_tool_status(status) {
                            match &updated {
                                TurnItem::ToolCall {
                                    tool_name, input, ..
                                } => Some(crate::activity::classify_tool_call_activity(
                                    tool_name, input,
                                )),
                                _ => None,
                            }
                        } else {
                            crate::activity::derive_thread_active_activity(
                                tx,
                                &thread_id,
                                thread.status,
                                thread.active_run_id.as_ref(),
                                Some(item_id.as_str()),
                            )?
                        }
                    } else {
                        None
                    };
                    let mut events = vec![thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: updated },
                    )];
                    if next_activity != thread.active_activity {
                        thread.active_activity = next_activity;
                        if completed_at > thread.updated_at {
                            thread.updated_at = completed_at;
                        }
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::ThreadUpdated { thread },
                        ));
                    }
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::RuntimeRequestOpened {
                thread_id,
                run_id,
                request_id,
                native_request_id,
                kind,
                prompt,
                reason,
                tool_name,
                input,
                questions,
                created_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &created_at);
                self.sink.write_internal_with(|tx| {
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    if thread.archived_at.is_some() {
                        return Ok(InternalWrite::default());
                    }
                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();

                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }

                    let turn_item_id = TurnItemId::generate();
                    let req = RuntimeRequest {
                        id: request_id.clone(),
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id),
                        turn_item_id: Some(turn_item_id.clone()),
                        native_request_id,
                        kind,
                        status: RequestStatus::Pending,
                        prompt: prompt.clone(),
                        reason: reason.clone(),
                        tool_name,
                        input,
                        questions: questions.clone(),
                        decision: None,
                        feedback: None,
                        answers: None,
                        answered_by: None,
                        created_at: created_at.clone(),
                        resolved_at: None,
                    };
                    let item = TurnItem::RuntimeRequest {
                        id: turn_item_id,
                        thread_id: thread_id.clone(),
                        run_id: req.run_id.clone(),
                        request_id: request_id.clone(),
                        kind,
                        status: RequestStatus::Pending,
                        prompt,
                        reason,
                        questions,
                        decision: None,
                        answers: None,
                        created_at: created_at.clone(),
                        resolved_at: None,
                    };
                    // Persist item before request because runtime_requests.turn_item_id references turn_items.id.
                    ProjectionStore::upsert_turn_item(tx, &item)?;
                    ProjectionStore::upsert_runtime_request(tx, &req)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item },
                    ));
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RuntimeRequestUpdated {
                            request: req.clone(),
                        },
                    ));

                    thread.pending_request_count =
                        ProjectionStore::count_pending_requests(tx, &thread_id)?;
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.status = ThreadStatus::WaitingApproval;
                    thread.updated_at = created_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    // DelegatedTaskQuestionReactor: surface child requests to parent thread.
                    let owning_task = match req.run_id.as_ref() {
                        Some(rid) => ProjectionStore::find_delegated_task_by_child_run_id(tx, rid)?,
                        None => None,
                    }
                    .or(ProjectionStore::find_delegated_task_by_child_thread(
                        tx, &thread_id,
                    )?);
                    if let Some(mut task) = owning_task
                        && !task.status.is_terminal()
                    {
                        if kind == RuntimeRequestKind::UserInput {
                            task.has_pending_question = true;
                        } else {
                            task.has_pending_approval = true;
                        }
                        task.updated_at = created_at.clone();
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        let parent_is_topic_lead = ProjectionStore::get_topic_by_lead_thread_id(
                            tx,
                            &task.parent_thread_id,
                        )?
                        .is_some();
                        // High-risk approvals on Topic Workers route directly to the human Needs You queue
                        // instead of pointlessly waking the Lead coordinator (which cannot approve them).
                        if !parent_is_topic_lead || kind == RuntimeRequestKind::UserInput {
                            notifications.push(NotificationMailboxEntry {
                                id: format!("ntf_{}", Uuid::new_v4()),
                                thread_id: task.parent_thread_id.clone(),
                                source_kind: "delegated_question".to_owned(),
                                source_id: request_id.to_string(),
                                payload_json: json!({
                                    "taskId": task.task_id,
                                    "requestId": request_id,
                                    "childThreadId": thread_id,
                                    "kind": kind,
                                })
                                .to_string(),
                                status: "pending".to_owned(),
                                created_at,
                                delivered_at: None,
                            });
                            effects.push(PendingEffect::new(
                                task.parent_thread_id.clone(),
                                OutboxEffect::NotifyDelegatedQuestion {
                                    parent_thread_id: task.parent_thread_id,
                                    task_id: task.task_id,
                                    request_id,
                                },
                            ));
                        }
                    }

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::TurnSettled {
                thread_id,
                run_id,
                native_turn_id,
                summary,
                usage,
                completed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &completed_at);
                self.sink.write_internal_with(|tx| {
                    if self.is_shutting_down() {
                        return Ok(InternalWrite::default());
                    }
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    if run.thread_id != thread_id {
                        anyhow::bail!("provider event does not belong to this thread");
                    }
                    if let Some(id) = native_turn_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
                        tx.execute("UPDATE provider_turn_bindings SET native_turn_id=?1 WHERE run_id=?2",
                            params![id,run_id.as_str()])?;
                    }
                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();
                    let mut latest_preview = None;
                    let mut latest_assistant_text: Option<String> = None;

                    for item in flushed {
                        if let TurnItem::AssistantMessage { ref text, .. } = item {
                            latest_preview = Some(preview_text(text));
                            latest_assistant_text = Some(text.clone());
                        }
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }
                    if latest_assistant_text.is_none() {
                        latest_assistant_text = ProjectionStore::latest_assistant_text_for_run(
                            tx, &thread_id, &run_id,
                        )?;
                    }

                    run.status = RunStatus::Completed;
                    run.completed_at = Some(completed_at.clone());
                    run.usage = usage;
                    // Apply now so `find_next_queued_run` below does not re-promote this run
                    // when a provider settles directly from `queued` without `TurnStarted`.
                    ProjectionStore::upsert_run(tx, &run)?;
                    ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));

                    // Record a pending checkpoint and enqueue background capture without
                    // blocking the run from showing as completed.
                    let skips_checkpoint =
                        ProjectionStore::get_topic_by_lead_thread_id(tx, &thread_id)?.is_some()
                            || thread.project_id.is_none();
                    if !skips_checkpoint {
                        let pending_checkpoint = CheckpointRecord {
                            id: format!("cp_{run_id}"),
                            thread_id: thread_id.clone(),
                            run_id: run_id.clone(),
                            git_ref: String::new(),
                            tree_sha: None,
                            layerfs_commit_id: None,
                            status: CheckpointStatus::Pending,
                            error: None,
                            created_at: completed_at.clone(),
                        };
                        ProjectionStore::upsert_checkpoint(tx, &pending_checkpoint)?;
                        effects.push(PendingEffect::new(
                            thread_id.clone(),
                            OutboxEffect::CaptureCheckpoint {
                                thread_id: thread_id.clone(),
                                run_id: run_id.clone(),
                            },
                        ));
                    }

                    if let Some(preview) = latest_preview {
                        thread.latest_message_preview = Some(preview);
                    } else if let Some(ref s) = summary {
                        thread.latest_message_preview = Some(preview_text(s));
                    }
                    // Dismiss any stale pending runtime_requests so approval cards never linger
                    // after a turn settles.
                    cancel_pending_requests_for_thread(
                        tx,
                        &thread_id,
                        &completed_at,
                        &mut events,
                    )?;
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.pending_request_count = 0;
                    thread.last_error = None;
                    thread.updated_at = completed_at.clone();

                    let topic_for_settled = topic_for_thread(tx, &thread)?;
                    let is_archived = thread.archived_at.is_some()
                        || topic_for_settled
                            .as_ref()
                            .is_some_and(|t| t.status == cgear_contracts::TopicStatus::Archived);
                    let mut topic_automation_paused = topic_for_settled
                        .as_ref()
                        .is_some_and(|t| t.automation_paused);
                    let queued_candidate = if is_archived {
                        None
                    } else {
                        find_next_queued_run_filtered(tx, &thread_id, topic_automation_paused)?
                    };
                    let has_queued_runs = queued_candidate.is_some();
                    let next_queued = if thread.queue_held {
                        None
                    } else {
                        queued_candidate
                    };
                    let mut continuation: Option<(RunRecord, String)> = None;
                    let is_antigravity =
                        thread.model_selection.instance_id.as_str() == "antigravity";
                    let is_topic_ask_settled =
                        topic_asks::is_topic_ask_run(tx, &thread_id, &run_id)?;
                    // A re-summarize only quotes Worker output, so its goal markers
                    // carry no authority and it never advances the goal. A cross-Topic ask
                    // turn ignores goal markers and does not count as a goal iteration, but
                    // still lets B's active goal resume once the ask settles.
                    if !is_archived
                        && !result_reports::is_result_recovery_run(tx, &thread_id, &run_id)?
                        && let Some(goal) = thread.goal.as_mut()
                        && goal.status == ThreadGoalStatus::Active
                    {
                        let check_text = latest_assistant_text
                            .as_deref()
                            .or(summary.as_deref())
                            .unwrap_or("");
                        if !is_topic_ask_settled && check_text.contains("<!-- GOAL_COMPLETE -->") {
                            goal.status = ThreadGoalStatus::Completed;
                            goal.updated_at = completed_at.clone();
                        } else if !is_topic_ask_settled
                            && check_text.contains("<!-- GOAL_CANCELLED -->")
                        {
                            goal.status = ThreadGoalStatus::Cancelled;
                            goal.updated_at = completed_at.clone();
                        } else if !topic_automation_paused
                            && !ProjectionStore::expects_delegated_wake(tx, &thread_id)?
                        {
                            // Waiting for a child neither consumes the goal budget nor
                            // schedules a competing turn. User queue promotion stays independent.
                            if !is_topic_ask_settled {
                                goal.iterations = goal.iterations.saturating_add(1);
                                goal.updated_at = completed_at.clone();
                            }
                            if !is_antigravity
                                && goal.iterations < 20
                                && !thread.queue_held
                                && !has_queued_runs
                            {
                                let budget_ok = if let Some(ref topic) = topic_for_settled {
                                    let ok = try_consume_topic_auto_turn_budget(
                                        tx,
                                        topic,
                                        &completed_at,
                                        &mut events,
                                    )?;
                                    if !ok {
                                        topic_automation_paused = true;
                                    }
                                    ok
                                } else {
                                    true
                                };
                                if budget_ok {
                                let objective = goal.objective.clone();
                                let continuation_text = format!(
                                    "Continue working toward the goal: {objective}. Emit <!-- GOAL_COMPLETE --> when verified."
                                );
                                let new_run_id = RunId::generate();
                                let ordinal =
                                    ProjectionStore::next_run_ordinal(tx, &thread_id)?;
                                let cont_run = RunRecord {
                                    id: new_run_id.clone(),
                                    thread_id: thread_id.clone(),
                                    ordinal,
                                    status: RunStatus::Queued,
                                    provider_instance_id: thread.provider_instance_id.clone(),
                                    model_selection: thread.model_selection.clone(),
                                    runtime_mode: thread.runtime_mode,
                                    interaction_mode: thread.interaction_mode,
                                    created_by: Actor::Agent,
                                    creation_source: CreationSource::Server,
                                    parent_run_id: None,
                                    delegated_task_id: None,
                                    requested_at: completed_at.clone(),
                                    started_at: None,
                                    completed_at: None,
                                    error: None,
                                    attachments: Vec::new(),
                                    usage: None,
                                    queue_order: None,
                                    follows_thread_selection: true,
                                    fresh_context: false,
                                    output_schema: None,
                                    structured_output: None,
                delegation_grant: None,
                                };
                                let cont_item = TurnItem::UserMessage {
                                    id: TurnItemId::generate(),
                                    thread_id: thread_id.clone(),
                                    run_id: Some(new_run_id.clone()),
                                    created_by: Actor::Agent,
                                    creation_source: CreationSource::Server,
                                    notification: None,
                                    sender_thread_id: None,
                                    text: continuation_text.clone(),
                                    attachments: Vec::new(),
                                    created_at: completed_at.clone(),
                                };
                                ProjectionStore::upsert_run(tx, &cont_run)?;
                                ProjectionStore::upsert_turn_item(tx, &cont_item)?;
                                events.push(thread_event(
                                    &thread_id,
                                    OrchestrationEvent::RunUpdated {
                                        run: cont_run.clone(),
                                    },
                                ));
                                events.push(thread_event(
                                    &thread_id,
                                    OrchestrationEvent::TurnItemUpserted { item: cont_item },
                                ));
                                thread.item_count = thread.item_count.saturating_add(1);
                                continuation = Some((cont_run, continuation_text));
                                }
                            }
                        }
                    }

                    // Skip and cancel any queued runs whose Topic grant/session/binding is no longer valid,
                    // releasing any Claimed delegated completions so results are never orphaned.
                    let session_active = self.session_active_check();
                    let mut promotable_next: Option<RunRecord> = None;
                    let mut candidate_opt = next_queued;
                    while let Some(mut candidate) = candidate_opt {
                        if let Some(block_reason) = validate_topic_queued_run_start(
                            tx,
                            &thread,
                            &candidate,
                            self.config.host_max_runtime_mode,
                            None,
                            session_active.as_deref(),
                        )? {
                            let cancelled_run_id = candidate.id.clone();
                            candidate.status = RunStatus::Cancelled;
                            candidate.queue_order = None;
                            candidate.error = Some(block_reason);
                            candidate.completed_at = Some(completed_at.clone());
                            let _ = take_topic_broadcast_lead_run(tx, &cancelled_run_id)?;
                            ProjectionStore::upsert_run(tx, &candidate)?;
                            topic_handoffs::settle_target_run_failed_tx(
                                tx,
                                &cancelled_run_id,
                                topic_handoffs::TopicHandoffFailureKind::Cancelled,
                                &completed_at,
                                &mut events,
                            )?;
                            events.push(thread_event(
                                &thread_id,
                                OrchestrationEvent::RunUpdated { run: candidate },
                            ));
                            // Release any delegated task completions that were Claimed by this cancelled wake run.
                            for mut dt in ProjectionStore::list_delegated_tasks(tx, &thread_id)? {
                                let claimed_by_cancelled = matches!(
                                    &dt.completion_delivery,
                                    Some(CompletionDelivery::Claimed { run_id }) if run_id == &cancelled_run_id
                                );
                                let observed_by_cancelled =
                                    dt.observed_by_parent_run_id.as_ref() == Some(&cancelled_run_id);
                                if claimed_by_cancelled || observed_by_cancelled {
                                    if claimed_by_cancelled {
                                        dt.completion_delivery = Some(CompletionDelivery::Pending);
                                        if dt.work_state == DelegatedTaskWorkState::Completed {
                                            dt.work_state = DelegatedTaskWorkState::ResultAvailable;
                                        }
                                    }
                                    if observed_by_cancelled {
                                        dt.observed_by_parent_run_id = None;
                                    }
                                    dt.updated_at = completed_at.clone();
                                    ProjectionStore::upsert_delegated_task(tx, &dt)?;
                                    events.push(thread_event(
                                        &thread_id,
                                        OrchestrationEvent::DelegatedTaskUpdated { task: dt },
                                    ));
                                }
                            }
                            candidate_opt = if thread.queue_held || is_archived {
                                None
                            } else {
                                find_next_queued_run_filtered(
                                    tx,
                                    &thread_id,
                                    topic_automation_paused,
                                )?
                            };
                        } else {
                            promotable_next = Some(candidate);
                            break;
                        }
                    }

                    // Enforce max_auto_turns_per_human_turn right before promoting an automatic
                    // queued run on a Topic Lead (keeping the run safely Queued if exhausted).
                    if let Some(ref next_run) = promotable_next
                        && next_run.created_by == Actor::Agent
                        && let Some(ref topic) = topic_for_settled
                        && thread.id == topic.lead_thread_id
                        && !topic_asks::is_budget_exempt_topic_ask_run(tx, &thread_id, &next_run.id)?
                        && !topic_handoffs::is_budget_exempt_topic_handoff_run(
                            tx,
                            &thread_id,
                            &next_run.id,
                        )?
                        && !try_consume_topic_auto_turn_budget(
                            tx,
                            topic,
                            &completed_at,
                            &mut events,
                        )?
                    {
                        promotable_next = None;
                    }

                    // Promote next queued run if any, otherwise a goal continuation.
                    if let Some(mut next_run) = promotable_next {
                        consume_topic_broadcast_lead_run_on_promote(
                            tx,
                            &thread_id,
                            &next_run,
                            topic_for_settled.as_ref(),
                            &completed_at,
                        )?;
                        let effective_selection = queued_run_model_selection(&thread, &next_run);
                        let effective_mode = effective_queued_runtime_mode(
                            tx,
                            &thread,
                            &mut next_run,
                            self.config.host_max_runtime_mode,
                            session_active.as_deref(),
                            None,
                        )?;
                        next_run.provider_instance_id = effective_selection.instance_id.clone();
                        next_run.model_selection = effective_selection.clone();
                        next_run.queue_order = None;
                        next_run.runtime_mode = effective_mode;
                        ProjectionStore::upsert_run(tx, &next_run)?;
                        topic_asks::mark_target_run_started_tx(tx, &next_run.id, &completed_at)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::RunUpdated {
                                run: next_run.clone(),
                            },
                        ));
                        thread.active_run_id = Some(next_run.id.clone());
                        thread.latest_run_id = Some(next_run.id.clone());
                        thread.provider_instance_id = effective_selection.instance_id.clone();
                        thread.model_selection = effective_selection;
                        if effective_mode == thread.runtime_mode
                            || !topic_handoffs::is_topic_handoff_or_reply_run(
                                tx,
                                &thread_id,
                                &next_run.id,
                            )?
                        {
                            thread.runtime_mode = effective_mode;
                        }
                        thread.status = ThreadStatus::Running;
                        let prompt = latest_user_prompt_for_run(tx, &thread_id, &next_run.id)?
                            .unwrap_or_default();
                        effects.push(PendingEffect::new(
                            thread_id.clone(),
                            OutboxEffect::StartTurn {
                                thread_id: thread_id.clone(),
                                run_id: next_run.id,
                                prompt,
                            },
                        ));
                    } else if let Some((cont_run, cont_prompt)) = continuation {
                        thread.active_run_id = Some(cont_run.id.clone());
                        thread.latest_run_id = Some(cont_run.id.clone());
                        thread.status = ThreadStatus::Running;
                        effects.push(PendingEffect::new(
                            thread_id.clone(),
                            OutboxEffect::StartTurn {
                                thread_id: thread_id.clone(),
                                run_id: cont_run.id,
                                prompt: cont_prompt,
                            },
                        ));
                    } else {
                        thread.active_run_id = None;
                        thread.status = ThreadStatus::Idle;
                    }
                    let server_settings = SettingsStore::get_server_settings(tx)?;
                    let should_auto_compact = if server_settings
                        .auto_compact_idle_minutes
                        .unwrap_or(0)
                        == 0
                        && let Some(threshold) = server_settings
                            .auto_compact_threshold_tokens
                            .filter(|t| *t > 0)
                    {
                        compaction_blocker_reason(tx, &thread, CompactionTrigger::Auto)?
                            .is_none()
                            && needs_auto_compaction(tx, &thread_id, threshold)?
                    } else {
                        false
                    };
                    if should_auto_compact {
                        let (compact_events, compact_effects) =
                            apply_compaction(tx, &mut thread, None, &completed_at)?;
                        events.extend(compact_events);
                        effects.extend(compact_effects);
                    } else {
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::ThreadUpdated { thread },
                        ));
                    }

                    // Notify parent thread if this was a delegated task run.
                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                        && task.child_run_id.as_ref().is_none_or(|cid| cid == &run_id)
                        && task.status != RunStatus::Cancelled
                        && !matches!(
                            task.work_state,
                            DelegatedTaskWorkState::Cancelled | DelegatedTaskWorkState::Completed
                        )
                    {
                        let derived_summary = summary.clone().or_else(|| {
                            ProjectionStore::latest_assistant_text_for_run(
                                tx, &thread_id, &run_id,
                            )
                            .ok()
                            .flatten()
                        });
                        task.status = RunStatus::Completed;
                        task.work_state = DelegatedTaskWorkState::ResultAvailable;
                        task.completion_delivery.get_or_insert(CompletionDelivery::Pending);
                        task.summary = derived_summary;
                        task.has_pending_approval = false;
                        task.has_pending_question = false;
                        task.updated_at = completed_at.clone();
                        task.completed_at = Some(completed_at.clone());
                        // Evidence is normally checked after the checkpoint capture below;
                        // a workspace without checkpoints records it now as unverifiable.
                        if skips_checkpoint
                            && task.acceptance.as_ref().is_some_and(|acc| acc.evidence.is_none())
                        {
                            let evidence = {
                                let acc = task.acceptance.as_ref().expect("checked Some");
                                crate::acceptance::build_evidence(
                                    &acc.policy,
                                    &run_id,
                                    run.structured_output.as_ref(),
                                    &crate::acceptance::EvidenceLookup::Unavailable(
                                        "the Topic Lead workspace has no checkpoint".to_owned(),
                                    ),
                                    &completed_at,
                                )
                            };
                            task.acceptance.as_mut().expect("checked Some").evidence = Some(evidence);
                            crate::acceptance::record_evidence_progress(&mut task);
                        }
                        if let Some(target) = task.review_target.clone()
                            && let Some((verdict, note)) = crate::acceptance::parse_review_verdict(
                                run.structured_output.as_ref(),
                            )
                            && let Some(mut reviewed) =
                                ProjectionStore::get_delegated_task(tx, &target.task_id)?
                            && reviewed.acceptance.as_ref().is_some_and(|a| {
                                a.reviewer_task_id.as_ref() == Some(&task.task_id)
                            })
                            && crate::acceptance::apply_decision(
                                &mut reviewed,
                                DelegatedAcceptor::Reviewer,
                                &target.child_run_id,
                                target.revision.as_deref(),
                                verdict,
                                note,
                                &completed_at,
                            )
                            .is_ok()
                        {
                            reviewed.updated_at = completed_at.clone();
                            events.push(thread_event(
                                &reviewed.parent_thread_id.clone(),
                                OrchestrationEvent::DelegatedTaskUpdated { task: reviewed },
                            ));
                        }
                        cancel_queued_question_wakes(
                            tx,
                            &task.parent_thread_id,
                            None,
                            Some(&task.task_id),
                            "delegated task settled",
                            &completed_at,
                            &mut events,
                        )?;
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        // Even Silent last siblings must release any earlier delayed siblings in
                        // the same cohort so they do not wait out the full 8s coalesce window.
                        if ProjectionStore::get_topic_by_lead_thread_id(tx, &task.parent_thread_id)?
                            .is_some()
                        {
                            let _ = release_coalesced_delegated_deliveries_if_cohort_settled(
                                tx,
                                &task.parent_thread_id,
                                &task.parent_run_id,
                                &task.task_id,
                                &completed_at,
                            )?;
                        }
                        if ProjectionStore::should_wake_for_result(tx, &task)?
                            && !has_delegated_result_notification(
                                tx,
                                &task.parent_thread_id,
                                &task.task_id,
                                &run_id,
                            )?
                        {
                            notifications.push(NotificationMailboxEntry {
                                id: format!("ntf_{}", Uuid::new_v4()),
                                thread_id: task.parent_thread_id.clone(),
                                source_kind: "delegated_task".to_owned(),
                                source_id: task.task_id.to_string(),
                                payload_json: json!({
                                    "taskId": task.task_id,
                                    "childThreadId": task.child_thread_id,
                                    "childRunId": run_id,
                                    "status": "completed",
                                    "summary": task.summary,
                                })
                                .to_string(),
                                status: "pending".to_owned(),
                                created_at: completed_at.clone(),
                                delivered_at: None,
                            });
                            effects.push(build_delegated_delivery_effect(
                                tx,
                                &task,
                                &completed_at,
                            )?);
                        }
                    }

                    topic_asks::settle_target_run_completed_tx(
                        tx,
                        &thread_id,
                        &run_id,
                        latest_assistant_text.as_deref().or(summary.as_deref()),
                        &completed_at,
                        &mut events,
                        &mut effects,
                    )?;
                    topic_handoffs::settle_target_run_completed_tx(
                        tx,
                        &thread_id,
                        &run_id,
                        latest_assistant_text.as_deref().or(summary.as_deref()),
                        self.config.host_max_runtime_mode,
                        session_active.as_deref(),
                        &completed_at,
                        &mut events,
                        &mut effects,
                    )?;

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::TurnFailed {
                thread_id,
                run_id,
                native_turn_id,
                message,
                code,
                retryable,
                failed_at,
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &failed_at);
                self.sink.write_internal_with(|tx| {
                    if self.is_shutting_down() {
                        return Ok(InternalWrite::default());
                    }
                    let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                    else {
                        return Ok(InternalWrite::default());
                    };
                    let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                        return Ok(InternalWrite::default());
                    };
                    if run.status.is_terminal() {
                        return Ok(InternalWrite::default());
                    }

                    if run.thread_id != thread_id {
                        anyhow::bail!("provider event does not belong to this thread");
                    }
                    if let Some(id) = native_turn_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
                        tx.execute("UPDATE provider_turn_bindings SET native_turn_id=?1 WHERE run_id=?2",
                            params![id,run_id.as_str()])?;
                    }
                    let mut events = Vec::new();
                    let mut effects = Vec::new();
                    let mut notifications = Vec::new();

                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }

                    let err_item = TurnItem::Error {
                        id: TurnItemId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: Some(run_id.clone()),
                        message: message.clone(),
                        code,
                        retryable,
                        created_at: failed_at.clone(),
                    };
                    ProjectionStore::upsert_turn_item(tx, &err_item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: err_item },
                    ));

                    run.status = RunStatus::Failed;
                    run.completed_at = Some(failed_at.clone());
                    run.error = Some(message.clone());
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: run.clone() },
                    ));
                    ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;

                    // Dismiss any stale pending runtime_requests so approval cards never linger
                    // after a turn fails.
                    cancel_pending_requests_for_thread(
                        tx,
                        &thread_id,
                        &failed_at,
                        &mut events,
                    )?;
                    thread.active_run_id = None;
                    thread.status = ThreadStatus::Error;
                    thread.last_error = Some(message.clone());
                    thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                    thread.pending_request_count = 0;
                    thread.updated_at = failed_at.clone();
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::ThreadUpdated { thread },
                    ));

                    if let Some(ref task_id) = run.delegated_task_id
                        && let Some(mut task) = ProjectionStore::get_delegated_task(tx, task_id)?
                        && task.child_run_id.as_ref().is_none_or(|cid| cid == &run_id)
                        && task.status != RunStatus::Cancelled
                        && !matches!(
                            task.work_state,
                            DelegatedTaskWorkState::Cancelled | DelegatedTaskWorkState::Completed
                        )
                    {
                        task.status = RunStatus::Failed;
                        task.work_state = DelegatedTaskWorkState::Failed;
                        task.completion_delivery.get_or_insert(CompletionDelivery::Pending);
                        task.summary = Some(message.clone());
                        task.has_pending_approval = false;
                        task.has_pending_question = false;
                        task.updated_at = failed_at.clone();
                        task.completed_at = Some(failed_at.clone());
                        if task.acceptance.is_some() {
                            crate::acceptance::record_terminal_failure(&mut task, &message);
                        }
                        cancel_queued_question_wakes(
                            tx,
                            &task.parent_thread_id,
                            None,
                            Some(&task.task_id),
                            "delegated task failed",
                            &failed_at,
                            &mut events,
                        )?;
                        events.push(thread_event(
                            &task.parent_thread_id,
                            OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
                        ));
                        if ProjectionStore::get_topic_by_lead_thread_id(tx, &task.parent_thread_id)?
                            .is_some()
                        {
                            let _ = release_coalesced_delegated_deliveries_if_cohort_settled(
                                tx,
                                &task.parent_thread_id,
                                &task.parent_run_id,
                                &task.task_id,
                                &failed_at,
                            )?;
                        }
                        if ProjectionStore::should_wake_for_result(tx, &task)?
                            && !has_delegated_result_notification(
                                tx,
                                &task.parent_thread_id,
                                &task.task_id,
                                &run_id,
                            )?
                        {
                            notifications.push(NotificationMailboxEntry {
                                id: format!("ntf_{}", Uuid::new_v4()),
                                thread_id: task.parent_thread_id.clone(),
                                source_kind: "delegated_task".to_owned(),
                                source_id: task.task_id.to_string(),
                                payload_json: json!({
                                    "taskId": task.task_id,
                                    "childThreadId": task.child_thread_id,
                                    "childRunId": run_id,
                                    "status": "failed",
                                    "error": message,
                                })
                                .to_string(),
                                status: "pending".to_owned(),
                                created_at: failed_at.clone(),
                                delivered_at: None,
                            });
                            effects.push(build_delegated_delivery_effect(
                                tx,
                                &task,
                                &failed_at,
                            )?);
                        }
                    }

                    topic_asks::settle_target_run_failed_tx(
                        tx,
                        &run_id,
                        topic_asks::TopicAskFailureKind::Failed,
                        &failed_at,
                        &mut events,
                    )?;
                    topic_handoffs::settle_target_run_failed_tx(
                        tx,
                        &run_id,
                        topic_handoffs::TopicHandoffFailureKind::Failed,
                        &failed_at,
                        &mut events,
                    )?;

                    Ok(InternalWrite {
                        events,
                        effects,
                        notifications,
                        ..Default::default()
                    })
                })?;
                Ok(())
            }
            ProviderEvent::ContextCompacted { .. } => Ok(()),
            ProviderEvent::SessionClosed {
                session_id,
                thread_id,
                closed_at,
                ..
            } => {
                let _guard = self.command_lock.lock().await;
                let flushed = self.flush_buffered_items(&thread_id, false, &closed_at);
                self.sink.write_internal_with(|tx| {
                    tx.execute(
                        "UPDATE provider_sessions
                         SET status = 'stopped', closed_at = ?1, updated_at = ?1
                         WHERE session_id = ?2",
                        rusqlite::params![closed_at.as_str(), session_id.as_str()],
                    )?;
                    if ProjectionStore::get_thread_shell(tx, &thread_id)?.is_none() {
                        return Ok(InternalWrite::default());
                    }
                    let mut events = Vec::new();
                    for item in flushed {
                        ProjectionStore::upsert_turn_item(tx, &item)?;
                        events.push(thread_event(
                            &thread_id,
                            OrchestrationEvent::TurnItemUpserted { item },
                        ));
                    }
                    Ok(InternalWrite {
                        events,
                        ..Default::default()
                    })
                })?;
                // Reset session activity to Idle with 0 background tasks on provider process exit.
                self.runtime_telemetry
                    .write()
                    .expect("runtime_telemetry lock poisoned")
                    .set_session_activity(SessionActivitySnapshot {
                        session_id,
                        thread_id,
                        state: SessionActivityState::Idle,
                        background_task_count: 0,
                    });
                Ok(())
            }
            ProviderEvent::SessionActivityChanged {
                session_id,
                thread_id,
                state,
                background_task_count,
            } => {
                self.runtime_telemetry
                    .write()
                    .expect("runtime_telemetry lock poisoned")
                    .set_session_activity(SessionActivitySnapshot {
                        session_id,
                        thread_id,
                        state,
                        background_task_count,
                    });
                Ok(())
            }
            ProviderEvent::UsageUpdated {
                thread_id,
                run_id,
                usage,
                model_usage,
                delta,
                scope_id,
                ..
            } => {
                self.runtime_telemetry
                    .write()
                    .expect("runtime_telemetry lock poisoned")
                    .record_live_usage(thread_id, run_id, usage, model_usage, delta, scope_id);
                Ok(())
            }
            ProviderEvent::RateLimitsUpdated {
                instance_id,
                windows,
            } => {
                self.record_rate_limits(instance_id, windows);
                Ok(())
            }
            ProviderEvent::SubagentEvent {
                session_id,
                thread_id,
                run_id,
                kind,
                label,
                status,
                summary,
                output,
            } => {
                self.runtime_telemetry
                    .write()
                    .expect("runtime_telemetry lock poisoned")
                    .push_subagent_event(StoredSubagentEvent {
                        session_id,
                        thread_id,
                        run_id,
                        kind,
                        label,
                        status,
                        summary,
                        output,
                    });
                Ok(())
            }
        }
    }

    async fn ingest_delta(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        delta: String,
        is_reasoning: bool,
    ) -> Result<()> {
        // Fast path: if this thread already has an active streaming buffer, we already verified
        // it exists (and ThreadDelete clears streaming_buffers), so skip the global SQLite lock
        // and full ThreadShell JSON deserialization on every streaming token delta.
        let thread_exists = if self.has_streaming_buffer(&thread_id) {
            true
        } else {
            self.with_read_connection(|conn| ProjectionStore::thread_exists(conn, &thread_id))?
        };
        if !thread_exists {
            self.clear_streaming_buffers(&thread_id);
            return Ok(());
        }
        let now = IsoDateTime::now();
        let flushed_opposite = self.take_opposite_kind_buffers(&thread_id, is_reasoning, &now);
        if !flushed_opposite.is_empty() {
            let _guard = self.command_lock.lock().await;
            let flushed_ok = self.sink.write_internal_with(|tx| {
                let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                    return Ok(InternalWrite::default());
                };
                let mut events = Vec::new();
                for item in flushed_opposite {
                    ProjectionStore::upsert_turn_item(tx, &item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item },
                    ));
                }
                thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                thread.updated_at = now.clone();
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
                Ok(InternalWrite {
                    events,
                    ..Default::default()
                })
            })?;
            if flushed_ok.is_empty() {
                self.clear_streaming_buffers(&thread_id);
                return Ok(());
            }
        }
        self.record_delta(&thread_id, run_id, item_id, delta, is_reasoning);
        Ok(())
    }

    fn has_streaming_buffer(&self, thread_id: &ThreadId) -> bool {
        let buffers = self
            .streaming_buffers
            .lock()
            .expect("streaming_buffers mutex poisoned");
        buffers.keys().any(|(tid, _)| tid == thread_id)
    }

    fn clear_streaming_buffers(&self, thread_id: &ThreadId) {
        let mut buffers = self
            .streaming_buffers
            .lock()
            .expect("streaming_buffers mutex poisoned");
        buffers.retain(|(tid, _), _| tid != thread_id);
    }

    fn take_opposite_kind_buffers(
        &self,
        thread_id: &ThreadId,
        incoming_is_reasoning: bool,
        now: &IsoDateTime,
    ) -> Vec<TurnItem> {
        let mut buffers = self
            .streaming_buffers
            .lock()
            .expect("streaming_buffers mutex poisoned");
        let keys: Vec<(ThreadId, TurnItemId)> = buffers
            .iter()
            .filter(|((tid, _), b)| tid == thread_id && b.is_reasoning != incoming_is_reasoning)
            .map(|(key, _)| key.clone())
            .collect();
        let mut items = Vec::with_capacity(keys.len());
        for key in keys {
            if let Some(b) = buffers.remove(&key) {
                items.push(build_buffered_turn_item(key.0, key.1, b, false, now));
            }
        }
        items
    }

    fn record_delta(
        &self,
        thread_id: &ThreadId,
        run_id: RunId,
        item_id: TurnItemId,
        delta: String,
        is_reasoning: bool,
    ) {
        {
            let mut buffers = self
                .streaming_buffers
                .lock()
                .expect("streaming_buffers mutex poisoned");
            let entry = buffers
                .entry((thread_id.clone(), item_id.clone()))
                .or_insert_with(|| StreamingBuffer {
                    text: String::new(),
                    is_reasoning,
                    run_id: Some(run_id.clone()),
                    created_at: IsoDateTime::now(),
                });
            entry.text.push_str(&delta);
            entry.is_reasoning = is_reasoning;
            entry.run_id = Some(run_id.clone());
        }
        self.sink
            .emit_ephemeral_delta(thread_id, Some(run_id), item_id, delta, is_reasoning);
    }

    fn flush_buffered_items(
        &self,
        thread_id: &ThreadId,
        streaming: bool,
        now: &IsoDateTime,
    ) -> Vec<TurnItem> {
        let mut buffers = self
            .streaming_buffers
            .lock()
            .expect("streaming_buffers mutex poisoned");
        let keys: Vec<(ThreadId, TurnItemId)> = buffers
            .keys()
            .filter(|(tid, _)| tid == thread_id)
            .cloned()
            .collect();
        let mut items = Vec::with_capacity(keys.len());
        for key in keys {
            let buffer = if streaming {
                buffers.get(&key).map(|b| StreamingBuffer {
                    text: b.text.clone(),
                    is_reasoning: b.is_reasoning,
                    run_id: b.run_id.clone(),
                    created_at: b.created_at.clone(),
                })
            } else {
                buffers.remove(&key)
            };
            if let Some(b) = buffer {
                items.push(build_buffered_turn_item(key.0, key.1, b, streaming, now));
            }
        }
        items
    }
}

fn build_buffered_turn_item(
    thread_id: ThreadId,
    item_id: TurnItemId,
    buffer: StreamingBuffer,
    streaming: bool,
    now: &IsoDateTime,
) -> TurnItem {
    if buffer.is_reasoning {
        TurnItem::Reasoning {
            id: item_id,
            thread_id,
            run_id: buffer.run_id,
            text: buffer.text,
            streaming,
            created_at: buffer.created_at,
            updated_at: now.clone(),
        }
    } else {
        TurnItem::AssistantMessage {
            id: item_id,
            thread_id,
            run_id: buffer.run_id,
            text: buffer.text,
            streaming,
            created_at: buffer.created_at,
            updated_at: now.clone(),
        }
    }
}

fn cancel_pending_requests_for_thread(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    resolved_at: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<()> {
    let pending_reqs = ProjectionStore::list_pending_requests(tx, thread_id)?;
    for mut req in pending_reqs {
        req.status = RequestStatus::Cancelled;
        req.resolved_at = Some(resolved_at.clone());
        ProjectionStore::upsert_runtime_request(tx, &req)?;
        if let Some(ref item_id) = req.turn_item_id
            && let Some(TurnItem::RuntimeRequest {
                id,
                thread_id: tid,
                run_id,
                request_id: rid,
                kind,
                prompt,
                reason,
                questions,
                decision,
                answers,
                created_at,
                ..
            }) = ProjectionStore::get_turn_item(tx, item_id)?
        {
            let updated_item = TurnItem::RuntimeRequest {
                id,
                thread_id: tid,
                run_id,
                request_id: rid,
                kind,
                status: RequestStatus::Cancelled,
                prompt,
                reason,
                questions,
                decision,
                answers,
                created_at,
                resolved_at: Some(resolved_at.clone()),
            };
            ProjectionStore::upsert_turn_item(tx, &updated_item)?;
            events.push(thread_event(
                thread_id,
                OrchestrationEvent::TurnItemUpserted { item: updated_item },
            ));
        }
        events.push(thread_event(
            thread_id,
            OrchestrationEvent::RuntimeRequestUpdated { request: req },
        ));
    }
    Ok(())
}

pub const DELEGATED_RESULT_INLINE_BYTES: usize = 16_000;

pub fn format_delegated_completion_wake(task: &DelegatedTaskRecord) -> String {
    format_delegated_completion_wake_with_snapshot(task, None)
}

pub fn format_delegated_completion_wake_with_snapshot(
    task: &DelegatedTaskRecord,
    snapshot: Option<&TaskWorkspaceSnapshot>,
) -> String {
    let snapshots = [snapshot.cloned()];
    crate::wake_budget::format_delegated_completion_batch_with_snapshots(
        std::slice::from_ref(task),
        &snapshots,
        DELEGATED_RESULT_INLINE_BYTES.min(crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES),
    )
}

fn resolve_batch_snapshots(
    conn: &Connection,
    tasks: &[DelegatedTaskRecord],
) -> Result<Vec<Option<TaskWorkspaceSnapshot>>> {
    tasks
        .iter()
        .map(|task| ProjectionStore::resolve_task_workspace_snapshot(conn, task))
        .collect()
}

pub fn delegated_completion_text(task_id: &DelegatedTaskId) -> String {
    format!(
        "Delegated task finished. Read the result with task_status {}",
        json!({ "taskId": task_id })
    )
}

enum ParsedGoalCommand {
    Show,
    Clear,
    Pause,
    Resume,
    Set(String),
}

fn parse_goal_command(text: &str) -> Option<ParsedGoalCommand> {
    let trimmed = text.trim();
    let rest = trimmed.strip_prefix("/goal")?;
    if !rest.is_empty() && !rest.chars().next().is_some_and(char::is_whitespace) {
        return None;
    }
    let arg = rest.trim();
    match arg.to_ascii_lowercase().as_str() {
        "" | "edit" => Some(ParsedGoalCommand::Show),
        "clear" => Some(ParsedGoalCommand::Clear),
        "pause" => Some(ParsedGoalCommand::Pause),
        "resume" => Some(ParsedGoalCommand::Resume),
        _ => Some(ParsedGoalCommand::Set(arg.to_owned())),
    }
}

fn parse_compact_command(text: &str) -> Option<Option<String>> {
    let trimmed = text.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower == "/compact" {
        return Some(None);
    }
    if lower.starts_with("/compact")
        && trimmed
            .as_bytes()
            .get(8)
            .is_some_and(|b| b.is_ascii_whitespace())
    {
        let note = trimmed[8..].trim();
        return Some(if note.is_empty() {
            None
        } else {
            Some(note.to_owned())
        });
    }
    None
}

fn goal_status_label(status: ThreadGoalStatus) -> &'static str {
    match status {
        ThreadGoalStatus::Active => "active",
        ThreadGoalStatus::Paused => "paused",
        ThreadGoalStatus::Completed => "completed",
        ThreadGoalStatus::Cancelled => "cancelled",
    }
}

fn make_system_note(
    thread_id: &ThreadId,
    run_id: Option<RunId>,
    message: impl Into<String>,
    now: &IsoDateTime,
) -> TurnItem {
    TurnItem::SystemNote {
        id: TurnItemId::generate(),
        thread_id: thread_id.clone(),
        run_id,
        message: message.into(),
        level: SystemNoteLevel::Info,
        created_at: now.clone(),
    }
}

pub(crate) const COMPACTION_NOTE_PREFIX: &str = crate::compaction::COMPACTION_NOTE_PREFIX;
pub(crate) const MERGE_FORK_NOTE_PREFIX: &str = "Merged fork ";
const MERGE_FORK_DELTA_MAX_BYTES: usize = 8_000;
const MERGE_FORK_DELTA_MAX_ITEMS: usize = 16;

pub(crate) fn list_succeeded_start_turn_run_ids(
    conn: &Connection,
    thread_id: &ThreadId,
) -> Result<std::collections::HashSet<RunId>> {
    let mut stmt = conn.prepare(
        "SELECT json_extract(payload_json, '$.runId')
         FROM effect_outbox
         WHERE thread_id = ?1
           AND effect_type = 'startTurn'
           AND status = 'succeeded'",
    )?;
    let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, Option<String>>(0))?;
    let mut out = std::collections::HashSet::new();
    for row in rows {
        if let Some(run_id) = row?
            && !run_id.is_empty()
        {
            out.insert(RunId::new(run_id));
        }
    }
    Ok(out)
}

pub(crate) fn is_note_consumed_after(
    items_after: &[TurnItem],
    run_map: &HashMap<&RunId, &RunRecord>,
    succeeded_start_turn_run_ids: &std::collections::HashSet<RunId>,
    current_run_id: Option<&RunId>,
) -> bool {
    items_after.iter().any(|item| {
        if let Some(current) = current_run_id
            && turn_item_run_id(item) == Some(current)
        {
            return false;
        }
        match item {
            TurnItem::AssistantMessage { .. } => true,
            TurnItem::UserMessage { run_id: None, .. } => true,
            TurnItem::UserMessage {
                run_id: Some(rid), ..
            } => match run_map.get(rid) {
                None => true,
                Some(run) => {
                    run.started_at.is_some()
                        || matches!(run.status, RunStatus::Running | RunStatus::Completed)
                        || (succeeded_start_turn_run_ids.contains(rid)
                            && run.status != RunStatus::Cancelled)
                }
            },
            _ => false,
        }
    })
}

pub(crate) fn format_merge_fork_note(
    fork_title: &str,
    fork_id: &ThreadId,
    source_run_id: Option<&RunId>,
    source_item_id: Option<&TurnItemId>,
    body: &str,
) -> String {
    let source_point_label = match (source_run_id, source_item_id) {
        (Some(run_id), Some(item_id)) => format!(", up to run {run_id}, item {item_id}"),
        (Some(run_id), None) => format!(", up to run {run_id}"),
        (None, Some(item_id)) => format!(", up to item {item_id}"),
        (None, None) => String::new(),
    };
    let escaped_title = serde_json::to_string(fork_title)
        .unwrap_or_else(|_| format!("\"{}\"", fork_title.replace(['\r', '\n'], " ")));
    format!("{MERGE_FORK_NOTE_PREFIX}{escaped_title} ({fork_id}{source_point_label}):\n{body}")
}

pub(crate) fn parse_merge_fork_source_thread_id(message: &str) -> Option<ThreadId> {
    let rest = message.strip_prefix(MERGE_FORK_NOTE_PREFIX)?;
    let header = rest.lines().next()?.strip_suffix(':')?;
    // Title is JSON-quoted; splitting from the right avoids matching quoted substrings inside title.
    let (_, meta) = header.rsplit_once("\" (")?;
    let inner = meta.strip_suffix(')')?;
    let fork_id = inner.split(", ").next()?.trim();
    if fork_id.is_empty() {
        return None;
    }
    Some(ThreadId::new(fork_id.to_owned()))
}

pub(crate) fn find_pending_merge_fork_note(
    items: &[TurnItem],
    runs: &[RunRecord],
    succeeded_start_turn_run_ids: &std::collections::HashSet<RunId>,
    current_run_id: Option<&RunId>,
) -> Option<String> {
    let run_map: HashMap<&RunId, &RunRecord> = runs.iter().map(|r| (&r.id, r)).collect();
    if let Some(current) = current_run_id
        && succeeded_start_turn_run_ids.contains(current)
        && run_map
            .get(current)
            .is_none_or(|r| r.status != RunStatus::Cancelled)
    {
        return None;
    }
    let (idx, message) = items.iter().enumerate().rev().find_map(|(i, item)| match item {
        TurnItem::SystemNote { message, .. } if message.starts_with(MERGE_FORK_NOTE_PREFIX) => {
            Some((i, message))
        }
        _ => None,
    })?;
    if is_note_consumed_after(
        &items[idx + 1..],
        &run_map,
        succeeded_start_turn_run_ids,
        current_run_id,
    ) {
        None
    } else {
        Some(message.clone())
    }
}

fn find_pending_merge_fork_note_in_db(
    conn: &Connection,
    thread_id: &ThreadId,
    items: &[TurnItem],
    runs: &[RunRecord],
    current_run_id: Option<&RunId>,
) -> Result<Option<String>> {
    if !items.iter().any(|item| {
        matches!(item, TurnItem::SystemNote { message, .. } if message.starts_with(MERGE_FORK_NOTE_PREFIX))
    }) {
        return Ok(None);
    }
    let succeeded_starts = list_succeeded_start_turn_run_ids(conn, thread_id)?;
    Ok(find_pending_merge_fork_note(
        items,
        runs,
        &succeeded_starts,
        current_run_id,
    ))
}

fn inherited_item_signature(item: &TurnItem) -> Option<(&'static str, String, String)> {
    match item {
        TurnItem::UserMessage {
            text, created_at, ..
        } => Some(("user", created_at.as_str().to_owned(), text.clone())),
        TurnItem::AssistantMessage {
            text, created_at, ..
        } => Some(("assistant", created_at.as_str().to_owned(), text.clone())),
        TurnItem::ToolCall {
            tool_name,
            input,
            started_at,
            updated_at,
            ..
        } => Some((
            "tool",
            started_at.as_ref().unwrap_or(updated_at).as_str().to_owned(),
            format!("{tool_name}:{}", input),
        )),
        _ => None,
    }
}

fn summarize_merge_fork_item(item: &TurnItem) -> Option<String> {
    match item {
        TurnItem::UserMessage { text, .. } if !text.trim().is_empty() => {
            Some(format!("- User: {}", truncate_utf8_prefix(text.trim(), 1_200)))
        }
        TurnItem::AssistantMessage { text, .. } if !text.trim().is_empty() => Some(format!(
            "- Assistant: {}",
            truncate_utf8_prefix(text.trim(), 4_000)
        )),
        TurnItem::ToolCall {
            tool_name, status, ..
        } => Some(format!("- Tool: {tool_name} ({status:?})")),
        _ => None,
    }
}

fn build_merge_fork_delta_body(
    sliced_items: &[TurnItem],
    run_ordinals: &HashMap<RunId, u64>,
    explicit_summary: Option<&str>,
) -> String {
    let mut from_ord = u64::MAX;
    let mut to_ord = 0u64;
    for item in sliced_items {
        if let Some(ord) = turn_item_run_id(item).and_then(|rid| run_ordinals.get(rid).copied()) {
            from_ord = from_ord.min(ord);
            to_ord = to_ord.max(ord);
        }
    }
    let coverage_line = if from_ord != u64::MAX {
        Some(format!("Covered fork runs: {from_ord}-{to_ord}"))
    } else {
        None
    };

    if let Some(explicit) = explicit_summary.map(str::trim).filter(|s| !s.is_empty()) {
        let truncated = truncate_utf8_prefix(explicit, 16_000);
        return match coverage_line {
            Some(line) => format!("{line}\n{truncated}"),
            None => truncated,
        };
    }

    let all_lines: Vec<String> = sliced_items
        .iter()
        .filter_map(summarize_merge_fork_item)
        .collect();
    if all_lines.is_empty() {
        return match coverage_line {
            Some(line) => format!("{line}\nNo assistant findings recorded."),
            None => "No assistant findings recorded.".to_owned(),
        };
    }

    let mut selected_rev: Vec<String> = Vec::new();
    let mut used_bytes = 0usize;
    for line in all_lines.iter().rev() {
        if selected_rev.len() >= MERGE_FORK_DELTA_MAX_ITEMS {
            break;
        }
        let line_bytes = line.len() + usize::from(!selected_rev.is_empty());
        if !selected_rev.is_empty() && used_bytes + line_bytes > MERGE_FORK_DELTA_MAX_BYTES {
            break;
        }
        if selected_rev.is_empty() && line.len() > MERGE_FORK_DELTA_MAX_BYTES {
            selected_rev.push(truncate_utf8_prefix(line, MERGE_FORK_DELTA_MAX_BYTES));
            break;
        }
        used_bytes += line_bytes;
        selected_rev.push(line.clone());
    }
    let omitted = all_lines.len().saturating_sub(selected_rev.len());
    selected_rev.reverse();

    let mut out = Vec::new();
    if let Some(line) = coverage_line {
        out.push(line);
    }
    out.push("Fork delta:".to_owned());
    if omitted > 0 {
        out.push(format!("- ... ({omitted} earlier delta items omitted)"));
    }
    out.extend(selected_rev);
    out.join("\n")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompactionTrigger {
    Manual,
    Auto,
    Idle,
}

fn compaction_blocker_reason(
    tx: &Transaction<'_>,
    thread: &ThreadShell,
    trigger: CompactionTrigger,
) -> Result<Option<String>> {
    if let Some(err) = check_thread_not_archived(thread) {
        return Ok(Some(err));
    }
    if let Some(err) = check_handoff_mutation_lock(thread) {
        return Ok(Some(err));
    }
    match trigger {
        CompactionTrigger::Manual => {
            if matches!(
                thread.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            ) {
                return Ok(Some(format!(
                    "thread {} has an active turn; wait or interrupt before compacting",
                    thread.id
                )));
            }
        }
        CompactionTrigger::Auto | CompactionTrigger::Idle => {
            if thread.status != ThreadStatus::Idle {
                return Ok(Some(format!("thread {} is not idle", thread.id)));
            }
        }
    }
    if thread.active_run_id.is_some() {
        return Ok(Some(format!(
            "thread {} already has an active run",
            thread.id
        )));
    }
    if thread.pending_request_count > 0
        || !ProjectionStore::list_pending_requests(tx, &thread.id)?.is_empty()
    {
        return Ok(Some(format!(
            "thread {} has pending requests; resolve them before compacting",
            thread.id
        )));
    }
    let runs = ProjectionStore::list_runs(tx, &thread.id)?;
    if runs.iter().any(|r| r.status.is_active()) {
        return Ok(Some(format!(
            "thread {} has active or queued runs",
            thread.id
        )));
    }
    let items = ProjectionStore::list_context_items(tx, &thread.id)?;
    if find_pending_merge_fork_note_in_db(tx, &thread.id, &items, &runs, None)?.is_some() {
        return Ok(Some(format!(
            "thread {} has pending merge-back context; send a message first to apply it",
            thread.id
        )));
    }
    if matches!(trigger, CompactionTrigger::Auto | CompactionTrigger::Idle) {
        if thread.snoozed_until.is_some() {
            return Ok(Some(format!("thread {} is snoozed", thread.id)));
        }
        if thread.settled_override == Some(SettlementOverride::Settled)
            || thread.settled_at.is_some()
        {
            return Ok(Some(format!("thread {} is settled", thread.id)));
        }
        if ProjectionStore::expects_delegated_wake(tx, &thread.id)? {
            return Ok(Some(format!(
                "thread {} has pending delegated wakes",
                thread.id
            )));
        }
        if ProjectionStore::list_delegated_tasks(tx, &thread.id)?
            .iter()
            .any(|task| task.status.is_active())
        {
            return Ok(Some(format!(
                "thread {} has active delegated child tasks",
                thread.id
            )));
        }
        let last_compact_idx = items.iter().rposition(|item| {
            matches!(item, TurnItem::SystemNote { message, .. } if message.starts_with(COMPACTION_NOTE_PREFIX))
        });
        let run_map: HashMap<&RunId, &RunRecord> = runs.iter().map(|r| (&r.id, r)).collect();
        let start = last_compact_idx.map_or(0, |i| i + 1);
        let has_pending_tool = items[start..].iter().any(|item| match item {
            TurnItem::ToolCall {
                status: ToolCallStatus::Pending | ToolCallStatus::InProgress,
                run_id,
                ..
            } => match run_id.as_ref().and_then(|rid| run_map.get(rid)) {
                None => true,
                Some(run) => !matches!(
                    run.status,
                    RunStatus::Failed | RunStatus::Interrupted | RunStatus::Cancelled
                ),
            },
            _ => false,
        });
        if has_pending_tool {
            return Ok(Some(format!(
                "thread {} has pending tool calls",
                thread.id
            )));
        }
    }
    Ok(None)
}

fn needs_auto_compaction(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    threshold_tokens: u64,
) -> Result<bool> {
    let items = ProjectionStore::list_context_items(tx, thread_id)?;
    let runs = ProjectionStore::list_runs(tx, thread_id)?;
    let run_map: HashMap<&RunId, &RunRecord> = runs.iter().map(|r| (&r.id, r)).collect();
    let last_compact_idx = items.iter().rposition(|item| {
        matches!(item, TurnItem::SystemNote { message, .. } if message.starts_with(COMPACTION_NOTE_PREFIX))
    });
    // Never auto-compact twice in a row with no new completed conversation items in between.
    if let Some(idx) = last_compact_idx {
        let has_new_turn = items[idx + 1..].iter().any(|item| match item {
            TurnItem::AssistantMessage { .. } => true,
            TurnItem::UserMessage { run_id: None, .. } => true,
            TurnItem::UserMessage {
                run_id: Some(rid), ..
            } => run_map
                .get(rid)
                .is_some_and(|r| r.status == RunStatus::Completed),
            _ => false,
        });
        if !has_new_turn {
            return Ok(false);
        }
    }

    let cutoff_ordinal: u64 = match last_compact_idx {
        Some(idx) => items[..idx]
            .iter()
            .filter_map(|item| {
                let rid = turn_item_run_id(item)?;
                let run = run_map.get(rid)?;
                if run.started_at.is_some() || run.status == RunStatus::Completed {
                    Some(run.ordinal)
                } else {
                    None
                }
            })
            .max()
            .unwrap_or(0),
        None => 0,
    };

    let used_tokens: u64 = runs
        .iter()
        .filter(|r| r.ordinal > cutoff_ordinal && r.status == RunStatus::Completed)
        .filter_map(|r| r.usage.as_ref())
        .map(|u| {
            if u.total_tokens > 0 {
                u.total_tokens
            } else {
                u.input_tokens
                    .saturating_add(u.output_tokens)
                    .saturating_add(u.cache_read_tokens)
                    .saturating_add(u.cache_write_tokens)
            }
        })
        .fold(0u64, u64::saturating_add);

    Ok(crate::compaction::should_auto_compact(
        &items,
        used_tokens,
        threshold_tokens,
        crate::compaction::DEFAULT_AUTO_COMPACT_MIN_TURNS,
    ))
}

fn apply_compaction(
    tx: &Transaction<'_>,
    thread: &mut ThreadShell,
    summary: Option<&str>,
    now: &IsoDateTime,
) -> Result<(Vec<PendingEvent>, Vec<PendingEffect>)> {
    let mut events = Vec::new();
    let mut effects = Vec::new();
    let items = ProjectionStore::list_context_items(tx, &thread.id)?;
    let note_text = crate::compaction::build_compaction_summary(
        &items,
        summary,
        crate::compaction::COMPACTION_MAX_SUMMARY_CHARS,
    );
    let note = make_system_note(&thread.id, None, note_text, now);
    ProjectionStore::upsert_turn_item(tx, &note)?;
    events.push(thread_event(
        &thread.id,
        OrchestrationEvent::TurnItemUpserted { item: note },
    ));
    for session_id in list_non_stopped_provider_session_ids(tx, &thread.id)? {
        effects.push(PendingEffect::new(
            thread.id.clone(),
            OutboxEffect::CloseSession {
                session_id,
                thread_id: thread.id.clone(),
            },
        ));
    }
    thread.active_provider_thread_id = None;
    thread.item_count = ProjectionStore::count_turn_items(tx, &thread.id)?;
    thread.updated_at = now.clone();
    events.push(thread_event(
        &thread.id,
        OrchestrationEvent::ThreadUpdated { thread: thread.clone() },
    ));
    Ok((events, effects))
}

fn check_thread_not_archived(thread: &ThreadShell) -> Option<String> {
    thread
        .archived_at
        .as_ref()
        .map(|_| format!("thread {} is archived", thread.id))
}

fn is_side_chat_cow_sandbox(
    side_chat: bool,
    workspace_mode: Option<WorkspaceMode>,
    workspace_backend: Option<WorkspaceBackendKind>,
) -> bool {
    side_chat
        && workspace_mode == Some(WorkspaceMode::Worktree)
        && workspace_backend == Some(WorkspaceBackendKind::Layerfs)
}

fn sanitized_thread_dir_name(thread_id: &ThreadId) -> Option<String> {
    let sanitized: String = thread_id
        .as_str()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        None
    } else {
        Some(sanitized)
    }
}

fn isolated_layerfs_side_chat_workspace(
    thread: &ThreadShell,
    parent: Option<&ThreadShell>,
) -> Option<WorkspaceBinding> {
    if !thread.side_chat {
        return None;
    }
    let ws = thread.workspace.as_ref()?;
    if ws.backend != WorkspaceBackendKind::Layerfs || ws.mode != WorkspaceMode::Worktree {
        return None;
    }
    let meta = ws.layerfs.as_ref()?;
    if meta.workspace_handle.trim().is_empty() {
        return None;
    }
    // Only auto-remove a workspace provisioned for this specific Side-Chat thread.
    // A handed-off workspace (e.g. via `cgear_worktree_handoff`) or a shared parent
    // workspace keeps its original owner's mount directory name and must never be
    // deleted when this Side-Chat closes. `meta.caller` is provenance only and is
    // intentionally not used for ownership checks.
    let expected_dir = sanitized_thread_dir_name(&thread.id)?;
    let actual_dir = std::path::Path::new(&ws.root_path)
        .file_name()
        .and_then(|name| name.to_str())?;
    if actual_dir != expected_dir {
        return None;
    }
    if let Some(parent_ws) = parent.and_then(|p| p.workspace.as_ref()) {
        if parent_ws.root_path == ws.root_path {
            return None;
        }
        if let Some(ph) = parent_ws.layerfs.as_ref().map(|m| m.workspace_handle.as_str())
            && ph == meta.workspace_handle
        {
            return None;
        }
    }
    Some(ws.clone())
}

fn effective_workspace_mode_for_backend(
    mode: Option<WorkspaceMode>,
    explicit_backend: Option<WorkspaceBackendKind>,
) -> Option<WorkspaceMode> {
    match (mode, explicit_backend) {
        (None, Some(WorkspaceBackendKind::Layerfs)) => Some(WorkspaceMode::Worktree),
        (m, _) => m,
    }
}

fn validate_layerfs_workspace_request(
    workspace_backend: Option<WorkspaceBackendKind>,
    workspace_mode: Option<WorkspaceMode>,
    prepared_workspace: Option<&WorkspaceBinding>,
) -> std::result::Result<(), String> {
    if workspace_backend != Some(WorkspaceBackendKind::Layerfs) {
        return Ok(());
    }
    if workspace_mode == Some(WorkspaceMode::Shared) {
        return Err("layerfs workspace backend requires isolated workspace mode".to_owned());
    }
    match prepared_workspace {
        Some(ws)
            if ws.backend == WorkspaceBackendKind::Layerfs
                && ws.mode == WorkspaceMode::Worktree =>
        {
            Ok(())
        }
        _ => Err(
            "workspace_backend_unavailable: LayerFS backend is not registered or available on this host"
                .to_owned(),
        ),
    }
}

fn resolve_thread_topic_id(conn: &Connection, thread: &ThreadShell) -> Result<Option<TopicId>> {
    if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(conn, &thread.id)? {
        return Ok(Some(topic.id));
    }
    if let Some(ref topic_id) = thread.attached_topic_id {
        return Ok(Some(topic_id.clone()));
    }
    if thread.lineage.root_thread_id != thread.id
        && let Some(topic) =
            ProjectionStore::get_topic_by_lead_thread_id(conn, &thread.lineage.root_thread_id)?
    {
        return Ok(Some(topic.id));
    }
    if let Some(ref parent_id) = thread.lineage.parent_thread_id {
        if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(conn, parent_id)? {
            return Ok(Some(topic.id));
        }
        if let Some(parent) = ProjectionStore::get_thread_shell(conn, parent_id)?
            && let Some(ref topic_id) = parent.attached_topic_id
        {
            return Ok(Some(topic_id.clone()));
        }
    }
    Ok(None)
}

fn resolve_from_snapshot_fork(
    conn: &Connection,
    parent_thread: &ThreadShell,
    topic_for_lead: Option<&TopicShell>,
    child_thread_id: &ThreadId,
    from_snapshot: &WorkspaceSnapshotRef,
    effective_project_id: &ProjectId,
) -> std::result::Result<(WorkspaceBinding, Option<String>, String), String> {
    let settings = SettingsStore::get_server_settings(conn).map_err(|e| e.to_string())?;
    if settings.orchestrator_mode != OrchestratorMode::V2 {
        return Err(
            "fromSnapshot requires Orchestrator v2 (enable orchestratorMode: 'v2' in Settings)"
                .to_owned(),
        );
    }
    let source_thread_id_str = from_snapshot.thread_id.as_str().trim();
    if source_thread_id_str.is_empty() {
        return Err("fromSnapshot.threadId must be a non-empty string".to_owned());
    }
    let source_thread_id = ThreadId::new(source_thread_id_str);
    let source = ProjectionStore::get_thread_shell(conn, &source_thread_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("fromSnapshot thread {source_thread_id} not found"))?;
    let source_project_id = ProjectionStore::resolve_effective_project(conn, &source)
        .map_err(|e| e.to_string())?
        .map(|p| p.id)
        .or_else(|| source.project_id.clone());
    if source_project_id.as_ref() != Some(effective_project_id) {
        return Err(format!(
            "fromSnapshot thread {source_thread_id} belongs to a different project"
        ));
    }
    let parent_topic_id = topic_for_lead
        .map(|t| t.id.clone())
        .or(resolve_thread_topic_id(conn, parent_thread).map_err(|e| e.to_string())?);
    let source_topic_id = resolve_thread_topic_id(conn, &source).map_err(|e| e.to_string())?;
    let same_scope = match (&parent_topic_id, &source_topic_id) {
        (Some(p_tid), Some(s_tid)) => p_tid == s_tid,
        (None, None) => source.lineage.root_thread_id == parent_thread.lineage.root_thread_id,
        _ => false,
    };
    if !same_scope {
        return Err(format!(
            "fromSnapshot thread {source_thread_id} is outside the caller's Topic or lineage scope"
        ));
    }
    let source_binding = source
        .workspace
        .as_ref()
        .filter(|w| w.backend == WorkspaceBackendKind::Layerfs)
        .ok_or_else(|| {
            format!("fromSnapshot thread {source_thread_id} is not bound to a LayerFS workspace")
        })?;
    let source_meta = source_binding.layerfs.as_ref().ok_or_else(|| {
        format!("fromSnapshot thread {source_thread_id} is missing LayerFS metadata")
    })?;
    if source_meta.workspace_handle.trim().is_empty() || source_meta.branch.trim().is_empty() {
        return Err(format!(
            "fromSnapshot thread {source_thread_id} is missing a valid LayerFS workspace handle or branch"
        ));
    }
    let req_cp_id = from_snapshot
        .checkpoint_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_commit_id = from_snapshot
        .layerfs_commit_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let at_commit = if let Some(cp_id) = req_cp_id {
        let cp_commit = ProjectionStore::get_thread_checkpoint_layerfs_commit(
            conn,
            cp_id,
            &source_thread_id,
        )
        .map_err(|e| e.to_string())?
        .ok_or_else(|| {
            format!(
                "fromSnapshot checkpointId `{cp_id}` has no LayerFS commit for thread {source_thread_id}"
            )
        })?;
        if let Some(explicit_commit) = req_commit_id
            && explicit_commit != cp_commit
        {
            return Err(format!(
                "fromSnapshot checkpointId `{cp_id}` commit `{cp_commit}` does not match requested layerfsCommitId `{explicit_commit}`"
            ));
        }
        cp_commit
    } else if let Some(explicit_commit) = req_commit_id {
        let in_checkpoints = ProjectionStore::thread_has_checkpoint_layerfs_commit(
            conn,
            &source_thread_id,
            explicit_commit,
        )
        .map_err(|e| e.to_string())?;
        let matches_last = source_meta
            .last_commit_id
            .as_deref()
            .map(str::trim)
            == Some(explicit_commit);
        let matches_base = source_meta
            .base_layerfs_commit
            .as_deref()
            .map(str::trim)
            == Some(explicit_commit);
        if !in_checkpoints && !matches_last && !matches_base {
            return Err(format!(
                "fromSnapshot layerfsCommitId `{explicit_commit}` is not recorded for thread {source_thread_id}"
            ));
        }
        explicit_commit.to_owned()
    } else {
        if let Some(latest_run_id) =
            ProjectionStore::get_latest_completed_run_id(conn, &source_thread_id)
                .map_err(|e| e.to_string())?
        {
            if ProjectionStore::is_run_layerfs_capture_pending(
                conn,
                &source_thread_id,
                &latest_run_id,
            )
            .map_err(|e| e.to_string())?
            {
                return Err(
                    "source thread's latest LayerFS snapshot is still being captured; retry shortly or specify an explicit checkpointId/layerfsCommitId"
                        .to_owned(),
                );
            }
            ProjectionStore::get_captured_run_layerfs_commit(
                conn,
                &source_thread_id,
                &latest_run_id,
            )
            .map_err(|e| e.to_string())?
            .ok_or_else(|| {
                "source thread's latest completed run has no captured LayerFS snapshot; specify an explicit checkpointId or layerfsCommitId to fork an earlier state"
                    .to_owned()
            })?
        } else {
            source_meta
                .last_commit_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| {
                    source_meta
                        .base_layerfs_commit
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                })
                .ok_or_else(|| {
                    format!("fromSnapshot thread {source_thread_id} has no recorded LayerFS commit")
                })?
        }
    };
    let child_seg = crate::projection::sanitize_layerfs_caller_segment(child_thread_id.as_str());
    let caller = if let Some(ref topic_id) = parent_topic_id {
        let topic_seg = crate::projection::sanitize_layerfs_caller_segment(topic_id.as_str());
        format!("topic:{topic_seg}:worker:{child_seg}")
    } else {
        format!("thread:{child_seg}")
    };
    Ok((source_binding.clone(), Some(at_commit), caller))
}

fn timestamp_at_or_after(candidate: &IsoDateTime, baseline: &IsoDateTime) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(candidate.as_str()),
        chrono::DateTime::parse_from_rfc3339(baseline.as_str()),
    ) {
        (Ok(c), Ok(b)) => c >= b,
        _ => candidate.as_str() >= baseline.as_str(),
    }
}

fn archive_single_thread(
    tx: &Transaction<'_>,
    mut thread: ThreadShell,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
    lifecycle_cleanup: &mut Vec<ThreadLifecycleCleanup>,
) -> Result<()> {
    let thread_id = thread.id.clone();
    // Mirror upstream ThreadArchive: cancel queued follow-up runs and pending
    // runtime requests while preserving an already-dispatched active_run_id
    // (so shutdown recovery still accounts for it).
    let runs = ProjectionStore::list_runs(tx, &thread_id)?;
    let interrupt_run_id = runs
        .iter()
        .find(|r| r.status == RunStatus::Running)
        .map(|r| r.id.clone());
    for mut run in runs {
        if run.status == RunStatus::Queued && thread.active_run_id.as_ref() != Some(&run.id) {
            run.status = RunStatus::Cancelled;
            run.queue_order = None;
            run.completed_at = Some(now.clone());
            let _ = take_topic_broadcast_lead_run(tx, &run.id)?;
            ProjectionStore::upsert_run(tx, &run)?;
            topic_asks::settle_target_run_failed_tx(
                tx,
                &run.id,
                topic_asks::TopicAskFailureKind::Cancelled,
                now,
                events,
            )?;
            topic_handoffs::settle_target_run_failed_tx(
                tx,
                &run.id,
                topic_handoffs::TopicHandoffFailureKind::Cancelled,
                now,
                events,
            )?;
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::RunUpdated { run },
            ));
        }
    }
    cancel_pending_requests_for_thread(tx, &thread_id, now, events)?;
    let session_ids = list_non_stopped_provider_session_ids(tx, &thread_id)?;
    if !session_ids.is_empty() {
        tx.execute(
            "UPDATE provider_sessions
             SET status = 'stopped', closed_at = ?1, updated_at = ?1
             WHERE thread_id = ?2 AND status != 'stopped'",
            rusqlite::params![now.as_str(), thread_id.as_str()],
        )?;
    }

    thread.pending_request_count = 0;
    thread.queue_held = false;
    thread.limit_recovery = None;
    if thread.status == ThreadStatus::WaitingApproval {
        thread.status = if thread.active_run_id.is_some() {
            ThreadStatus::Running
        } else {
            ThreadStatus::Idle
        };
    }
    thread.archived_at = Some(now.clone());
    thread.updated_at = now.clone();
    ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;
    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::ThreadUpdated { thread },
    ));
    lifecycle_cleanup.push(ThreadLifecycleCleanup {
        thread_id,
        interrupt_run_id,
        session_ids,
        force_close_any: false,
        remove_workspace: None,
    });
    Ok(())
}

fn unarchive_single_thread(
    tx: &Transaction<'_>,
    mut thread: ThreadShell,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<()> {
    let thread_id = thread.id.clone();
    // ThreadArchive stopped all provider sessions and caused pending StartTurn
    // effects to skip; release any orphaned active_run_id so the restored thread
    // is immediately usable instead of wedged in Running.
    if let Some(active_run_id) = thread.active_run_id.take()
        && let Some(mut run) = ProjectionStore::get_run(tx, &active_run_id)?
        && run.status.is_active()
    {
        run.status = RunStatus::Interrupted;
        run.completed_at = Some(now.clone());
        run.error = Some("Thread was archived.".to_owned());
        ProjectionStore::upsert_run(tx, &run)?;
        topic_asks::settle_target_run_failed_tx(
            tx,
            &run.id,
            topic_asks::TopicAskFailureKind::Archived,
            now,
            events,
        )?;
        topic_handoffs::settle_target_run_failed_tx(
            tx,
            &run.id,
            topic_handoffs::TopicHandoffFailureKind::Archived,
            now,
            events,
        )?;
        events.push(thread_event(
            &thread_id,
            OrchestrationEvent::RunUpdated { run },
        ));
    }
    if matches!(
        thread.status,
        ThreadStatus::Running | ThreadStatus::WaitingApproval
    ) {
        thread.status = ThreadStatus::Idle;
    }
    thread.archived_at = None;
    thread.snoozed_until = None;
    thread.updated_at = now.clone();
    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::ThreadUpdated { thread },
    ));
    Ok(())
}

fn delete_single_thread(
    tx: &Transaction<'_>,
    thread: ThreadShell,
    parent_for_side_chat_check: Option<&ThreadShell>,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
    lifecycle_cleanup: &mut Vec<ThreadLifecycleCleanup>,
) -> Result<()> {
    let remove_workspace =
        isolated_layerfs_side_chat_workspace(&thread, parent_for_side_chat_check);
    let thread_id = thread.id;
    // ProjectionStore::delete_thread performs a hard DELETE with ON DELETE CASCADE,
    // so emit cancellation updates BEFORE ThreadDeleted and close live provider
    // sessions in-process after commit instead of inserting FK-invalid outbox rows.
    let runs = ProjectionStore::list_runs(tx, &thread_id)?;
    let interrupt_run_id = runs
        .iter()
        .find(|r| r.status == RunStatus::Running)
        .map(|r| r.id.clone())
        .or_else(|| thread.active_run_id.clone());
    for mut run in runs {
        if run.status.is_active() {
            run.status = RunStatus::Cancelled;
            run.queue_order = None;
            run.completed_at = Some(now.clone());
            let _ = take_topic_broadcast_lead_run(tx, &run.id)?;
            ProjectionStore::upsert_run(tx, &run)?;
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::RunUpdated { run },
            ));
        }
    }
    cancel_pending_requests_for_thread(tx, &thread_id, now, events)?;
    if let Some(mut task) =
        ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
        && !task.status.is_terminal()
    {
        task.status = RunStatus::Cancelled;
        task.work_state = DelegatedTaskWorkState::Cancelled;
        release_coalesced_delegated_deliveries_if_cohort_settled(
            tx,
            &task.parent_thread_id,
            &task.parent_run_id,
            &task.task_id,
            now,
        )?;
        task.summary = Some("Child thread deleted.".to_owned());
        task.has_pending_approval = false;
        task.has_pending_question = false;
        task.updated_at = now.clone();
        task.completed_at = Some(now.clone());
        let parent_thread_id = task.parent_thread_id.clone();
        events.push(thread_event(
            &parent_thread_id,
            OrchestrationEvent::DelegatedTaskUpdated { task },
        ));
    }
    let session_ids = list_non_stopped_provider_session_ids(tx, &thread_id)?;
    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::ThreadDeleted {
            thread_id: thread_id.clone(),
        },
    ));
    lifecycle_cleanup.push(ThreadLifecycleCleanup {
        thread_id,
        interrupt_run_id,
        session_ids,
        force_close_any: true,
        remove_workspace,
    });
    Ok(())
}

fn list_non_stopped_provider_session_ids(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
) -> Result<Vec<cgear_contracts::SessionId>> {
    let mut stmt = tx.prepare(
        "SELECT session_id
         FROM provider_sessions
         WHERE thread_id = ?1 AND status != 'stopped'
         ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([thread_id.as_str()], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(cgear_contracts::SessionId::new(row?));
    }
    Ok(ids)
}

#[derive(Debug, Clone)]
enum ExpectedAggregate {
    Exact {
        kind: AggregateKind,
        id: String,
    },
    ThreadFork {
        source_thread_id: String,
        new_thread_id: String,
    },
    ThreadMergeFork {
        fork_thread_id: String,
        target_thread_id: Option<String>,
    },
    DelegatedTask {
        task_id: String,
    },
}

#[derive(Debug, Clone)]
struct CommandReceiptExpectation {
    command_type: &'static str,
    aggregate: ExpectedAggregate,
    runtime_request_id: Option<String>,
}

impl CommandReceiptExpectation {
    fn from_command(command: &OrchestrationCommand) -> Self {
        let command_type = command.command_type();
        let (aggregate, runtime_request_id) = match command {
            OrchestrationCommand::ProjectCreate { project_id, .. }
            | OrchestrationCommand::ProjectUpdate { project_id, .. }
            | OrchestrationCommand::ProjectDelete { project_id, .. } => (
                ExpectedAggregate::Exact {
                    kind: AggregateKind::Project,
                    id: project_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::TopicCreate { topic_id, .. }
            | OrchestrationCommand::TopicUpdate { topic_id, .. }
            | OrchestrationCommand::TopicArchive { topic_id, .. }
            | OrchestrationCommand::TopicBriefUpdate { topic_id, .. }
            | OrchestrationCommand::TopicLinkProject { topic_id, .. }
            | OrchestrationCommand::TopicUnlinkProject { topic_id, .. }
            | OrchestrationCommand::TopicMemoryUpsert { topic_id, .. }
            | OrchestrationCommand::TopicMemorySupersede { topic_id, .. }
            | OrchestrationCommand::TopicMemoryRestore { topic_id, .. }
            | OrchestrationCommand::TopicMemoryCandidatePropose { topic_id, .. }
            | OrchestrationCommand::TopicMemoryCandidateConfirm { topic_id, .. }
            | OrchestrationCommand::TopicMemoryCandidateDiscard { topic_id, .. }
            | OrchestrationCommand::TopicAttachThread { topic_id, .. }
            | OrchestrationCommand::TopicDetachThread { topic_id, .. }
            | OrchestrationCommand::TopicLeadRolloverSession { topic_id, .. }
            | OrchestrationCommand::TopicBroadcastMessage { topic_id, .. } => (
                ExpectedAggregate::Exact {
                    kind: AggregateKind::Topic,
                    id: topic_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::ThreadCreate { thread_id, .. }
            | OrchestrationCommand::ThreadUpdate { thread_id, .. }
            | OrchestrationCommand::ThreadSettle { thread_id, .. }
            | OrchestrationCommand::ThreadUnsettle { thread_id, .. }
            | OrchestrationCommand::ThreadSnooze { thread_id, .. }
            | OrchestrationCommand::ThreadUnsnooze { thread_id, .. }
            | OrchestrationCommand::ThreadVisit { thread_id, .. }
            | OrchestrationCommand::ThreadMarkUnread { thread_id, .. }
            | OrchestrationCommand::ThreadTagSet { thread_id, .. }
            | OrchestrationCommand::ThreadGroupSet { thread_id, .. }
            | OrchestrationCommand::ThreadArchive { thread_id, .. }
            | OrchestrationCommand::ThreadUnarchive { thread_id, .. }
            | OrchestrationCommand::ThreadDelete { thread_id, .. }
            | OrchestrationCommand::RunSendMessage { thread_id, .. }
            | OrchestrationCommand::RunSubmitOutput { thread_id, .. }
            | OrchestrationCommand::RunSteer { thread_id, .. }
            | OrchestrationCommand::RunInterrupt { thread_id, .. }
            | OrchestrationCommand::ThreadForceStop { thread_id, .. }
            | OrchestrationCommand::QueueResume { thread_id, .. }
            | OrchestrationCommand::RunStartQueued { thread_id, .. }
            | OrchestrationCommand::RunCancelQueued { thread_id, .. }
            | OrchestrationCommand::RunPromoteQueuedToSteer { thread_id, .. }
            | OrchestrationCommand::RunEditQueued { thread_id, .. }
            | OrchestrationCommand::RunReorderQueued { thread_id, .. }
            | OrchestrationCommand::CheckpointRollback { thread_id, .. }
            | OrchestrationCommand::ThreadGoalUpdate { thread_id, .. }
            | OrchestrationCommand::ThreadCompact { thread_id, .. }
            | OrchestrationCommand::LeadResummarize { thread_id, .. }
            | OrchestrationCommand::SecretRequestRecord { thread_id, .. } => (
                ExpectedAggregate::Exact {
                    kind: AggregateKind::Thread,
                    id: thread_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::RuntimeRequestRespond {
                thread_id,
                request_id,
                ..
            }
            | OrchestrationCommand::ThreadUserInputDismiss {
                thread_id,
                request_id,
                ..
            } => (
                ExpectedAggregate::Exact {
                    kind: AggregateKind::Thread,
                    id: thread_id.to_string(),
                },
                Some(request_id.to_string()),
            ),
            OrchestrationCommand::DelegatedTaskCreate {
                parent_thread_id, ..
            }
            | OrchestrationCommand::DelegatedTaskCancel {
                parent_thread_id, ..
            }
            | OrchestrationCommand::DelegatedTaskUpdateWakePolicy {
                parent_thread_id, ..
            }
            | OrchestrationCommand::DelegatedTaskDisposeNotification {
                parent_thread_id, ..
            } => (
                ExpectedAggregate::Exact {
                    kind: AggregateKind::Thread,
                    id: parent_thread_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::DelegatedTaskAcknowledgeCompletion { task_id, .. }
            | OrchestrationCommand::DelegatedTaskRecordAcceptance { task_id, .. } => (
                ExpectedAggregate::DelegatedTask {
                    task_id: task_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::ThreadFork {
                source_thread_id,
                new_thread_id,
                ..
            } => (
                ExpectedAggregate::ThreadFork {
                    source_thread_id: source_thread_id.to_string(),
                    new_thread_id: new_thread_id.to_string(),
                },
                None,
            ),
            OrchestrationCommand::ThreadMergeFork {
                fork_thread_id,
                target_thread_id,
                ..
            } => (
                ExpectedAggregate::ThreadMergeFork {
                    fork_thread_id: fork_thread_id.to_string(),
                    target_thread_id: target_thread_id.as_ref().map(ToString::to_string),
                },
                None,
            ),
        };
        Self {
            command_type,
            aggregate,
            runtime_request_id,
        }
    }
}

fn aggregate_kind_label(kind: AggregateKind) -> &'static str {
    match kind {
        AggregateKind::Project => "project",
        AggregateKind::Thread => "thread",
        AggregateKind::Topic => "topic",
    }
}

fn runtime_mode_label(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "approval-required",
        RuntimeMode::AutoAcceptEdits => "auto-accept-edits",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "full-access",
    }
}

fn approval_decision_label(decision: ApprovalDecision) -> &'static str {
    match decision {
        ApprovalDecision::Accept => "accept",
        ApprovalDecision::AcceptForSession => "acceptForSession",
        ApprovalDecision::AcceptAlways => "acceptAlways",
        ApprovalDecision::Decline => "decline",
        ApprovalDecision::Cancel => "cancel",
    }
}

#[derive(Debug)]
pub struct CommandIdConflict(String);

impl std::fmt::Display for CommandIdConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CommandIdConflict {}

fn verify_existing_command_receipt(
    conn: &Connection,
    expected: &CommandReceiptExpectation,
    existing: &CommandReceipt,
) -> Result<()> {
    if existing.command_type != expected.command_type {
        return Err(CommandIdConflict(format!(
            "Command {} was already handled as {} for {} {} and cannot be replayed as {}.",
            existing.command_id,
            existing.command_type,
            aggregate_kind_label(existing.aggregate_kind),
            existing.aggregate_id,
            expected.command_type,
        )).into());
    }

    let aggregate_ok = match &expected.aggregate {
        ExpectedAggregate::Exact { kind, id } => {
            existing.aggregate_kind == *kind && existing.aggregate_id == *id
        }
        ExpectedAggregate::ThreadFork {
            source_thread_id,
            new_thread_id,
        } => {
            existing.aggregate_kind == AggregateKind::Thread
                && (existing.aggregate_id == *new_thread_id
                    || (existing.status == CommandReceiptStatus::Rejected
                        && existing.aggregate_id == *source_thread_id))
        }
        ExpectedAggregate::ThreadMergeFork {
            fork_thread_id,
            target_thread_id,
        } => {
            if existing.aggregate_kind != AggregateKind::Thread {
                false
            } else if let Some(target) = target_thread_id {
                existing.aggregate_id == *target
                    || (existing.status == CommandReceiptStatus::Rejected
                        && existing.aggregate_id == *fork_thread_id)
            } else {
                let parent_id = ProjectionStore::get_thread_shell(
                    conn,
                    &ThreadId::new(fork_thread_id.clone()),
                )?
                .and_then(|t| t.lineage.parent_thread_id);
                parent_id
                    .as_ref()
                    .is_some_and(|parent| existing.aggregate_id == parent.as_str())
                    || (existing.status == CommandReceiptStatus::Rejected
                        && existing.aggregate_id == *fork_thread_id)
            }
        }
        ExpectedAggregate::DelegatedTask { task_id } => {
            if existing.aggregate_kind != AggregateKind::Thread {
                false
            } else {
                let parent_id = ProjectionStore::get_delegated_task(
                    conn,
                    &DelegatedTaskId::new(task_id.clone()),
                )?
                .map(|t| t.parent_thread_id);
                parent_id
                    .as_ref()
                    .is_some_and(|parent| existing.aggregate_id == parent.as_str())
                    || (existing.status == CommandReceiptStatus::Rejected
                        && existing.aggregate_id == *task_id)
            }
        }
    };

    if !aggregate_ok {
        let target_label = match &expected.aggregate {
            ExpectedAggregate::Exact { kind, id } => {
                format!("{} {}", aggregate_kind_label(*kind), id)
            }
            ExpectedAggregate::ThreadFork { new_thread_id, .. } => {
                format!("thread {}", new_thread_id)
            }
            ExpectedAggregate::ThreadMergeFork {
                fork_thread_id,
                target_thread_id,
            } => match target_thread_id {
                Some(target) => format!("thread {}", target),
                None => format!("thread (fork {})", fork_thread_id),
            },
            ExpectedAggregate::DelegatedTask { task_id } => {
                format!("delegated task {}", task_id)
            }
        };
        return Err(CommandIdConflict(format!(
            "Command {} was already handled for {} {} and cannot be replayed for {}.",
            existing.command_id,
            aggregate_kind_label(existing.aggregate_kind),
            existing.aggregate_id,
            target_label,
        )).into());
    }

    if let Some(ref request_id) = expected.runtime_request_id
        && existing.status == CommandReceiptStatus::Accepted
    {
        let recorded_request_id = find_recorded_runtime_request_id(conn, &existing.command_id)?;
        if let Some(recorded) = recorded_request_id
            && recorded != *request_id
        {
            return Err(CommandIdConflict(format!(
                "Command {} was already handled for runtime request {} on thread {} and cannot be replayed for {}.",
                existing.command_id,
                recorded,
                existing.aggregate_id,
                request_id,
            )).into());
        }
    }

    Ok(())
}

fn find_recorded_runtime_request_id(
    conn: &Connection,
    command_id: &CommandId,
) -> Result<Option<String>> {
    let event_payload: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM events
             WHERE command_id = ?1 AND event_type = 'runtimeRequestUpdated'
             ORDER BY sequence DESC LIMIT 1",
            [command_id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .context("failed to query recorded runtimeRequestUpdated event")?;
    if let Some(payload) = event_payload {
        let event: OrchestrationEvent = serde_json::from_str(&payload)
            .context("failed to parse recorded runtimeRequestUpdated event")?;
        if let OrchestrationEvent::RuntimeRequestUpdated { request } = event {
            return Ok(Some(request.id.to_string()));
        }
    }
    let effect_payload: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM effect_outbox
             WHERE command_id = ?1 AND effect_type = 'respondRuntimeRequest'
             LIMIT 1",
            [command_id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .context("failed to query recorded respondRuntimeRequest outbox payload")?;
    if let Some(payload) = effect_payload {
        let effect: OutboxEffect = serde_json::from_str(&payload)
            .context("failed to parse recorded respondRuntimeRequest outbox payload")?;
        if let OutboxEffect::RespondRuntimeRequest { request_id, .. } = effect {
            return Ok(Some(request_id.to_string()));
        }
    }
    Ok(None)
}

/// Only for a new thread or a history-only import with no previous runs.
fn append_initial_turn(
    mut thread: ThreadShell,
    text: String,
    message_id: TurnItemId,
    output_schema: Option<serde_json::Value>,
    now: IsoDateTime,
    events: &mut Vec<PendingEvent>,
    effects: &mut Vec<PendingEffect>,
) -> RunId {
    let thread_id = thread.id.clone();
    let model_selection = thread.model_selection.clone();
    let effective_mode = thread.runtime_mode;
    let interaction_mode = thread.interaction_mode;
    let created_by = thread.created_by;
    let creation_source = thread.creation_source;
    let run_id = RunId::generate();
    let run = RunRecord {
        id: run_id.clone(),
        thread_id: thread_id.clone(),
        ordinal: 1,
        status: RunStatus::Queued,
        provider_instance_id: model_selection.instance_id.clone(),
        model_selection,
        runtime_mode: effective_mode,
        interaction_mode,
        created_by,
        creation_source,
        parent_run_id: None,
        delegated_task_id: None,
        requested_at: now.clone(),
        started_at: None,
        completed_at: None,
        error: None,
        attachments: Vec::new(),
        usage: None,
        queue_order: None,
        follows_thread_selection: false,
        fresh_context: false,
        output_schema,
        structured_output: None,
                delegation_grant: None,
    };
    let user_item = TurnItem::UserMessage {
        id: message_id,
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        created_by,
        creation_source,
        notification: None,
        sender_thread_id: None,
        text: text.clone(),
        attachments: Vec::new(),
        created_at: now.clone(),
    };
    thread.updated_at = now;
    thread.status = ThreadStatus::Running;
    thread.active_run_id = Some(run_id.clone());
    thread.latest_run_id = Some(run_id.clone());
    thread.item_count += 1;
    thread.latest_message_preview = Some(preview_text(&text));

    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::RunUpdated { run },
    ));
    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::TurnItemUpserted { item: user_item },
    ));
    events.push(thread_event(
        &thread_id,
        OrchestrationEvent::ThreadUpdated { thread },
    ));
    effects.push(PendingEffect::new(
        thread_id.clone(),
        OutboxEffect::StartTurn {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            prompt: text,
        },
    ));
    run_id
}

fn reopen_settled_thread(thread: &mut ThreadShell, now: &IsoDateTime) {
    if thread.settled_override == Some(cgear_contracts::SettlementOverride::Settled) {
        thread.settled_override = Some(cgear_contracts::SettlementOverride::Active);
        thread.settled_at = None;
        thread.unsettled_at = Some(now.clone());
    }
    thread.snoozed_until = None;
}

/// Results one re-summarize turn can carry without dropping to an index-only list.
const MAX_RESUMMARIZE_RESULTS: usize = 40;

const RESUMMARIZE_PREAMBLE: &str = "Re-summarize request from the user: the Worker results below \
already finished, but the earlier summary run ended before reporting them. Report them now from \
these persisted results. Do not re-run, re-delegate or message any Worker. If a result is \
truncated, read it with task_status or cgear_thread_read.\n\n";

fn normalize_thread_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn normalize_thread_group(
    group: cgear_contracts::ThreadGroup,
) -> std::result::Result<cgear_contracts::ThreadGroup, String> {
    let id = group.id.trim().to_owned();
    let name = group.name.trim().to_owned();
    if id.is_empty() {
        return Err("group id must be non-empty".to_owned());
    }
    if name.is_empty() {
        return Err("group name must be non-empty".to_owned());
    }
    let icon = group
        .icon
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let color = group
        .color
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    Ok(cgear_contracts::ThreadGroup {
        id,
        name,
        icon,
        color,
    })
}

/// `build_command` for client commands. `LeadResummarize` is validated here and then
/// takes the ordinary human-message path, so ceilings, grants and queueing are unchanged.
/// State a server-originated message depends on, re-checked where it is enqueued.
#[derive(Clone, Copy)]
enum Precondition<'a> {
    UsageLimit(&'a RunId),
    SteerFallback(&'a RunId),
}

/// Narrows a failed completion steer to the results its target run still owes,
/// rebuilding the input when some moved on. Returns false when none remain.
fn retain_owed_fallback(
    tx: &Transaction<'_>,
    command: &mut OrchestrationCommand,
    notification: &mut Option<DelegatedNotification>,
    target: &RunId,
) -> Result<bool> {
    let Some(DelegatedNotification::DelegatedTask {
        title,
        task_ids,
        status,
        ..
    }) = notification
    else {
        return Ok(true);
    };
    let mut owed = Vec::new();
    for id in task_ids.iter() {
        if let Some(task) = ProjectionStore::get_delegated_task(tx, id)?
            && result_reports::still_owed_by(tx, &task, target)?
        {
            owed.push(task);
        }
    }
    if owed.len() == task_ids.len() {
        return Ok(true);
    }
    let Some(first) = owed.first() else {
        return Ok(false);
    };
    let OrchestrationCommand::RunSendMessage {
        text,
        sender_thread_id,
        ..
    } = command
    else {
        anyhow::bail!("steer fallback requires a message");
    };
    *task_ids = owed.iter().map(|task| task.task_id.clone()).collect();
    *status = owed.iter().fold(first.status, |acc, task| {
        combined_completion_status(acc, task.status)
    });
    if owed.len() == 1 {
        let snap = ProjectionStore::resolve_task_workspace_snapshot(tx, first)?;
        *title = first.title.clone();
        *sender_thread_id = Some(first.child_thread_id.clone());
        *text = format_delegated_completion_wake_with_snapshot(first, snap.as_ref());
    } else {
        let snapshots = resolve_batch_snapshots(tx, &owed)?;
        *title = format!("{} delegated tasks", owed.len());
        *sender_thread_id = None;
        *text = crate::wake_budget::format_delegated_completion_batch_with_snapshots(
            &owed,
            &snapshots,
            crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES,
        );
    }
    Ok(true)
}

/// A wrapper rather than recursion: `build_command`'s frame is too large to stack twice.
#[allow(clippy::too_many_arguments)]
fn plan_command(
    tx: &Transaction<'_>,
    command: OrchestrationCommand,
    max_mode: RuntimeMode,
    caller_link_origin: Option<&LinkOrigin>,
    prepared_workspace: Option<WorkspaceBinding>,
    lifecycle_cleanup: &mut Vec<ThreadLifecycleCleanup>,
    mut notification: Option<DelegatedNotification>,
    topic_cwd_root: Option<&std::path::Path>,
    caller_session_id: Option<&str>,
    session_active_check: Option<&SessionActiveCheck>,
    explicit_grant: Option<cgear_contracts::DelegationGrant>,
    secret_answers_out: &mut Option<(RequestId, zeroize::Zeroizing<String>)>,
) -> Result<CommandDecision> {
    let mut recovery = None;
    let command = match command {
        OrchestrationCommand::LeadResummarize {
            command_id,
            thread_id,
            run_id,
            results,
        } => {
            let reject = |error: String| CommandDecision::Reject {
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type: "leadResummarize".to_owned(),
                error,
            };
            let distinct = results
                .iter()
                .map(|r| (&r.task_id, &r.child_run_id))
                .collect::<std::collections::HashSet<_>>()
                .len();
            if distinct == 0 || distinct > MAX_RESUMMARIZE_RESULTS {
                return Ok(reject(format!(
                    "re-summarize takes between 1 and {MAX_RESUMMARIZE_RESULTS} results"
                )));
            }
            let unreported = result_reports::list_unreported(tx)?;
            let mut seen = std::collections::HashSet::new();
            let mut pending = Vec::new();
            for result in results {
                let Some(found) = unreported.iter().find(|u| {
                    u.task_id == result.task_id
                        && u.child_run_id == result.child_run_id
                        && u.parent_thread_id == thread_id
                }) else {
                    return Ok(reject(format!(
                        "stale result: {} is already reported or has changed; refresh and retry",
                        result.task_id
                    )));
                };
                // Another click or client already scheduled this one.
                if found.recovery_run_id.is_none() && seen.insert(result.task_id.clone()) {
                    pending.push(result);
                }
            }
            if pending.is_empty() {
                return Ok(CommandDecision::Commit(CommandCommit {
                    command_id,
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type: "leadResummarize".to_owned(),
                    events: Vec::new(),
                    effects: Vec::new(),
                    notifications: Vec::new(),
                }));
            }
            if ProjectionStore::get_run(tx, &run_id)?.is_some() {
                return Ok(reject(format!("run {run_id} already exists")));
            }
            let tasks = pending
                .iter()
                .map(|r| {
                    ProjectionStore::get_delegated_task(tx, &r.task_id)?
                        .context("unreported result lost its task")
                })
                .collect::<Result<Vec<_>>>()?;
            // The per-turn cap above keeps every result in the detailed format.
            let text = format!(
                "{RESUMMARIZE_PREAMBLE}{}",
                crate::wake_budget::format_delegated_completion_batch(
                    &tasks,
                    crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES
                        - RESUMMARIZE_PREAMBLE.len(),
                )
            );
            notification = Some(DelegatedNotification::ResultRecovery {
                results: pending.clone(),
            });
            recovery = Some((thread_id.clone(), run_id.clone(), pending));
            OrchestrationCommand::RunSendMessage {
                command_id,
                thread_id,
                run_id,
                text,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            }
        }
        other => other,
    };
    let decision = build_command(
        tx,
        command,
        max_mode,
        caller_link_origin,
        prepared_workspace,
        lifecycle_cleanup,
        notification,
        topic_cwd_root,
        caller_session_id,
        session_active_check,
        explicit_grant,
        secret_answers_out,
    )?;
    let Some((thread_id, run_id, results)) = recovery else {
        return Ok(decision);
    };
    Ok(match decision {
        CommandDecision::Commit(mut commit) => {
            for result in &results {
                result_reports::assign_recovery(tx, result, &run_id)?;
            }
            commit.command_type = "leadResummarize".to_owned();
            CommandDecision::Commit(commit)
        }
        CommandDecision::Reject { error, .. } => CommandDecision::Reject {
            aggregate_kind: AggregateKind::Thread,
            aggregate_id: thread_id.to_string(),
            command_type: "leadResummarize".to_owned(),
            error,
        },
        existing => existing,
    })
}

fn build_command(
    tx: &Transaction<'_>,
    command: OrchestrationCommand,
    max_mode: RuntimeMode,
    caller_link_origin: Option<&LinkOrigin>,
    prepared_workspace: Option<WorkspaceBinding>,
    lifecycle_cleanup: &mut Vec<ThreadLifecycleCleanup>,
    notification: Option<DelegatedNotification>,
    topic_cwd_root: Option<&std::path::Path>,
    caller_session_id: Option<&str>,
    session_active_check: Option<&SessionActiveCheck>,
    explicit_grant: Option<cgear_contracts::DelegationGrant>,
    secret_answers_out: &mut Option<(RequestId, zeroize::Zeroizing<String>)>,
) -> Result<CommandDecision> {
    let now = IsoDateTime::now();
    let command_type = command.command_type().to_owned();
    let fencing_origin = caller_link_origin.filter(|o| o.fenced);

    if let ExpectedAggregate::Exact { kind: AggregateKind::Thread, id } =
        CommandReceiptExpectation::from_command(&command).aggregate
        && !matches!(&command, OrchestrationCommand::ThreadDelete { .. })
        && let Some(error) = checkpoint_recovery_error(tx, &ThreadId::new(id.clone()))?
    {
        return Ok(CommandDecision::Reject {
            aggregate_kind: AggregateKind::Thread,
            aggregate_id: id,
            command_type,
            error,
        });
    }

    // A delegated input is owned by the delivery worker. The queue may be
    // paused/resumed as a whole, but manual actions must not consume its wake.
    if let OrchestrationCommand::RunStartQueued { thread_id, run_id, .. }
        | OrchestrationCommand::RunCancelQueued { thread_id, run_id, .. }
        | OrchestrationCommand::RunEditQueued { thread_id, run_id, .. }
        | OrchestrationCommand::RunPromoteQueuedToSteer { thread_id, run_id, .. } = &command
        && let Some(origin) = ProjectionStore::run_input_origin(tx, thread_id, run_id)?.1
        // A human-requested re-summarize may still be started or cancelled by hand.
        && !(matches!(origin, DelegatedNotification::ResultRecovery { .. })
            && matches!(
                command,
                OrchestrationCommand::RunStartQueued { .. }
                    | OrchestrationCommand::RunCancelQueued { .. }
            ))
    {
        return Ok(CommandDecision::Reject {
            aggregate_kind: AggregateKind::Thread,
            aggregate_id: thread_id.to_string(),
            command_type,
            error: format!("automatic delivery {run_id} cannot be changed manually"),
        });
    }

    let settling = matches!(&command, OrchestrationCommand::ThreadSettle { .. });
    match command {
        OrchestrationCommand::ProjectCreate {
            command_id,
            project_id,
            title,
            workspace_root,
            default_model_selection,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!(
                        "fenced link origin ({}/{}) cannot create projects",
                        origin.source_environment_id, origin.link_id
                    ),
                });
            }
            if ProjectionStore::get_project_shell(tx, &project_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} already exists"),
                });
            }
            let workspace_root = workspace_root.trim().to_owned();
            if topic_cwd_root.is_some_and(|cwd_root| {
                let normalize = |p: &std::path::Path| -> std::path::PathBuf {
                    let mut cur = p.to_path_buf();
                    let mut suffix = Vec::new();
                    while !cur.exists() {
                        let Some(name) = cur.file_name() else {
                            break;
                        };
                        suffix.push(name.to_os_string());
                        if !cur.pop() {
                            break;
                        }
                    }
                    let mut base = std::fs::canonicalize(&cur).unwrap_or(cur);
                    for part in suffix.into_iter().rev() {
                        base.push(part);
                    }
                    let mut out = std::path::PathBuf::new();
                    for comp in base.components() {
                        match comp {
                            std::path::Component::CurDir => {}
                            std::path::Component::ParentDir => {
                                out.pop();
                            }
                            other => out.push(other.as_os_str()),
                        }
                    }
                    out
                };
                let norm_root = normalize(cwd_root);
                let norm_cand = normalize(std::path::Path::new(&workspace_root));
                norm_cand == norm_root
                    || norm_cand.starts_with(&norm_root)
                    || norm_root.starts_with(&norm_cand)
            }) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!(
                        "workspace root `{workspace_root}` overlaps the server-internal Topic runtime cwd directory"
                    ),
                });
            }
            // Stable ProjectId allows duplicate directory names without sharing history.
            let project = ProjectShell {
                id: project_id.clone(),
                title,
                workspace_root,
                default_model_selection,
                created_at: now.clone(),
                updated_at: now,
                archived_at: None,
            };
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id,
                    OrchestrationEvent::ProjectUpserted { project },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ProjectUpdate {
            command_id,
            project_id,
            title,
            default_model_selection,
            clear_default_model,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!(
                        "fenced link origin ({}/{}) cannot update projects",
                        origin.source_environment_id, origin.link_id
                    ),
                });
            }
            let Some(mut project) = ProjectionStore::get_project_shell(tx, &project_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} not found"),
                });
            };
            if let Some(new_title) = title {
                project.title = new_title;
            }
            if clear_default_model {
                project.default_model_selection = None;
            } else if default_model_selection.is_some() {
                project.default_model_selection = default_model_selection;
            }
            project.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id,
                    OrchestrationEvent::ProjectUpserted { project },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ProjectDelete {
            command_id,
            project_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!(
                        "fenced link origin ({}/{}) cannot delete projects",
                        origin.source_environment_id, origin.link_id
                    ),
                });
            }
            let Some(_project) = ProjectionStore::get_project_shell(tx, &project_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!("project {project_id} not found"),
                });
            };
            let bound_topics = ProjectionStore::list_topics_for_project(tx, &project_id)?;
            if !bound_topics.is_empty() {
                let summary = bound_topics
                    .iter()
                    .map(|(id, title)| format!("{title} ({id})"))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: project_id.to_string(),
                    command_type,
                    error: format!(
                        "cannot delete project {project_id} while bound to topics: {summary}; unlink it first"
                    ),
                });
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Project,
                aggregate_id: project_id.to_string(),
                command_type,
                events: vec![project_event(
                    &project_id.clone(),
                    OrchestrationEvent::ProjectDeleted { project_id },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadCreate {
            command_id,
            thread_id,
            project_id,
            title,
            model_selection,
            runtime_mode,
            interaction_mode,
            created_by,
            creation_source,
            initial_text,
            worktree_base_ref,
            worktree_branch,
            worktree_pull_request,
            worktree_repositories,
            workspace_mode,
            workspace_backend,
            link_origin,
            output_schema,
        } => {
            if let Some(ref schema) = output_schema
                && let Err(error) = crate::run_output::validate_output_schema(schema)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            let project = match project_id {
                Some(ref pid) => match ProjectionStore::get_project_shell(tx, pid)? {
                    Some(project) => Some(project),
                    None => {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!("project {pid} not found"),
                        });
                    }
                },
                None => None,
            };
            if ProjectionStore::get_thread_shell(tx, &thread_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} already exists"),
                });
            }

            let effective_mode = narrow_runtime_mode(max_mode, runtime_mode);
            let has_worktree_options = worktree_pull_request.is_some()
                || worktree_base_ref.is_some()
                || worktree_branch.is_some()
                || !worktree_repositories.is_empty();
            if project.is_none()
                && (workspace_mode == Some(WorkspaceMode::Worktree)
                    || workspace_backend == Some(WorkspaceBackendKind::Layerfs)
                    || has_worktree_options)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: "worktree / isolated workspace requires a project".to_owned(),
                });
            }
            if let Err(error) = validate_layerfs_workspace_request(
                workspace_backend,
                workspace_mode,
                prepared_workspace.as_ref(),
            ) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            if has_worktree_options && prepared_workspace.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: if worktree_pull_request.is_some() {
                        "worktreePullRequest requires an isolated worktree".to_owned()
                    } else if worktree_branch.is_some() {
                        "worktreeBranch requires an isolated worktree".to_owned()
                    } else if worktree_repositories.is_empty() {
                        "worktreeBaseRef requires an isolated worktree".to_owned()
                    } else {
                        "worktreeRepositories requires an isolated worktree".to_owned()
                    },
                });
            }
            let workspace = if let Some(ref project) = project {
                prepared_workspace.or_else(|| {
                    workspace_mode.map(|mode| WorkspaceBinding {
                        mode,
                        backend: WorkspaceBackendKind::GitWorktree,
                        root_path: project.workspace_root.clone(),
                        branch: None,
                        base_commit: None,
                        repositories: Vec::new(),
                        layerfs: None,
                    })
                })
            } else {
                None
            };
            let effective_link_origin = fencing_origin
                .cloned()
                .or(link_origin)
                .or_else(|| caller_link_origin.cloned());
            let initial_text = initial_text.filter(|s| !s.trim().is_empty());
            let mut effective_title = title;
            if let Some(text) = initial_text.as_deref()
                && thread_title::should_auto_title_on_create(
                    &effective_title,
                    SettingsStore::get_server_settings(tx)?.auto_title_enabled,
                    created_by,
                    creation_source,
                )
                && let Some(derived) = thread_title::derive_auto_title(text, &[])
            {
                effective_title = derived;
                thread_title::set_title_origin(tx, &thread_id, thread_title::TitleOrigin::Auto, &now)?;
            } else if !thread_title::is_placeholder_thread_title(&effective_title) {
                thread_title::set_title_origin(
                    tx,
                    &thread_id,
                    thread_title::TitleOrigin::Manual,
                    &now,
                )?;
            }
            let thread = ThreadShell {
                id: thread_id.clone(),
                project_id,
                title: effective_title,
                created_by,
                creation_source,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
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
                created_at: now.clone(),
                updated_at: now.clone(),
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
                workspace,
                link_origin: effective_link_origin,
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
            };

            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::ThreadCreated {
                    thread: thread.clone(),
                },
            )];
            let mut effects = Vec::new();

            if let Some(text) = initial_text {
                append_initial_turn(
                    thread,
                    text,
                    TurnItemId::generate(),
                    output_schema,
                    now,
                    &mut events,
                    &mut effects,
                );
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUpdate {
            command_id,
            thread_id,
            title,
            pinned,
            model_selection,
            runtime_mode,
            interaction_mode,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(pinned) = pinned {
                if pinned {
                    if let Some(err) = check_thread_not_archived(&thread) {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: err,
                        });
                    }
                    reopen_settled_thread(&mut thread, &now);
                    if thread.pinned_at.is_none() {
                        thread.pinned_at = Some(now.clone());
                    }
                } else {
                    thread.pinned_at = None;
                }
            }
            if let Some(new_title) = title {
                thread.title = new_title;
                thread_title::set_title_origin(
                    tx,
                    &thread_id,
                    thread_title::TitleOrigin::Manual,
                    &now,
                )?;
            }
            if let Some(selection) = model_selection {
                thread.provider_instance_id = selection.instance_id.clone();
                thread.model_selection = selection;
            }
            if let Some(requested_mode) = runtime_mode {
                let mut ceiling = max_mode;
                if let Some(ref parent_id) = thread.lineage.parent_thread_id
                    && let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)?
                {
                    ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
                }
                thread.runtime_mode = narrow_runtime_mode(ceiling, requested_mode);
            }
            if let Some(mode) = interaction_mode {
                thread.interaction_mode = mode;
            }
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadFork {
            command_id,
            source_thread_id,
            new_thread_id,
            up_to_run_id,
            title,
            workspace_mode,
            workspace_backend,
            side_chat,
        } => {
            let Some(source) = ProjectionStore::get_thread_shell(tx, &source_thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: source_thread_id.to_string(),
                    command_type,
                    error: format!("source thread {source_thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &source) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: source_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let is_delegated_child =
                source.lineage.relationship_to_parent == Some(ThreadRelationship::Subagent)
                    || (source.lineage.parent_thread_id.is_some()
                        && ProjectionStore::find_delegated_task_by_child_thread(
                            tx,
                            &source_thread_id,
                        )?
                        .is_some());
            if !side_chat
                && ProjectionStore::get_topic_by_lead_thread_id(tx, &source_thread_id)?.is_some()
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: source_thread_id.to_string(),
                    command_type,
                    error: format!("cannot fork topic lead thread {source_thread_id}"),
                });
            }
            if ProjectionStore::get_thread_shell(tx, &new_thread_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: new_thread_id.to_string(),
                    command_type,
                    error: format!("thread {new_thread_id} already exists"),
                });
            }
            if side_chat
                && workspace_backend == Some(WorkspaceBackendKind::Layerfs)
                && workspace_mode != Some(WorkspaceMode::Worktree)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: source_thread_id.to_string(),
                    command_type,
                    error: "layerfs workspace backend requires isolated workspace mode".to_owned(),
                });
            }
            if let Err(error) = validate_layerfs_workspace_request(
                workspace_backend,
                workspace_mode,
                prepared_workspace.as_ref(),
            ) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: source_thread_id.to_string(),
                    command_type,
                    error,
                });
            }

            let source_runs = ProjectionStore::list_runs(tx, &source_thread_id)?;
            let source_items = if side_chat {
                Vec::new()
            } else {
                ProjectionStore::list_context_items(tx, &source_thread_id)?
            };
            let project_workspace_root = if !side_chat
                && prepared_workspace.is_none()
                && workspace_mode.is_some()
                && let Some(ref source_pid) = source.project_id
            {
                ProjectionStore::get_project_shell(tx, source_pid)?
                    .map(|project| project.workspace_root)
            } else {
                None
            };
            let fork_link_origin = fencing_origin
                .cloned()
                .or_else(|| source.link_origin.clone())
                .or_else(|| caller_link_origin.cloned());
            let explicit_non_placeholder_title = title
                .as_deref()
                .is_some_and(|candidate| !thread_title::is_placeholder_thread_title(candidate));
            let plan = match crate::thread_fork::plan_thread_fork(
                crate::thread_fork::ThreadForkPlanInput {
                    source: &source,
                    source_runs: &source_runs,
                    source_items: &source_items,
                    project_workspace_root: project_workspace_root.as_deref(),
                    new_thread_id: new_thread_id.clone(),
                    up_to_run_id: up_to_run_id.as_ref(),
                    title,
                    workspace_mode,
                    prepared_workspace,
                    side_chat,
                    is_delegated_child,
                    max_runtime_mode: max_mode,
                    link_origin: fork_link_origin,
                    now: now.clone(),
                },
            ) {
                Ok(plan) => plan,
                Err(error) => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: source_thread_id.to_string(),
                        command_type,
                        error,
                    });
                }
            };
            if explicit_non_placeholder_title {
                thread_title::set_title_origin(
                    tx,
                    &new_thread_id,
                    thread_title::TitleOrigin::Manual,
                    &now,
                )?;
            }

            let mut events = vec![thread_event(
                &new_thread_id,
                OrchestrationEvent::ThreadCreated {
                    thread: plan.target_thread,
                },
            )];
            for run in plan.cloned_runs {
                events.push(thread_event(
                    &new_thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
            }
            for item in plan.cloned_items {
                events.push(thread_event(
                    &new_thread_id,
                    OrchestrationEvent::TurnItemUpserted { item },
                ));
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: new_thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadMergeFork {
            command_id,
            fork_thread_id,
            target_thread_id,
            summary,
            source_run_id,
            source_item_id,
        } => {
            let Some(fork) = ProjectionStore::get_thread_shell(tx, &fork_thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: format!("fork thread {fork_thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &fork) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(parent_id) = fork.lineage.parent_thread_id.clone() else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "thread {fork_thread_id} is not a fork of another thread"
                    ),
                });
            };
            if fork.lineage.relationship_to_parent != Some(ThreadRelationship::Fork) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "thread {fork_thread_id} is not a fork thread"
                    ),
                });
            }
            if let Some(ref explicit_target_id) = target_thread_id {
                if explicit_target_id == &fork_thread_id {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: "cannot merge a thread into itself".to_owned(),
                    });
                }
                if explicit_target_id != &parent_id {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "thread {fork_thread_id} is not a fork of {explicit_target_id}"
                        ),
                    });
                }
            }
            let target_id = parent_id;
            if target_id == fork_thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: "cannot merge a thread into itself".to_owned(),
                });
            }
            let Some(mut target) = ProjectionStore::get_thread_shell(tx, &target_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!("target thread {target_id} not found"),
                });
            };
            if fork.project_id != target.project_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!(
                        "fork thread {fork_thread_id} and target thread {target_id} belong to different projects"
                    ),
                });
            }
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &target) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&target) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&target) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if matches!(
                target.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            ) || target.active_run_id.is_some()
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!(
                        "target thread {target_id} has an active turn; finish or stop it before merging back"
                    ),
                });
            }
            if target.pending_request_count > 0
                || !ProjectionStore::list_pending_requests(tx, &target_id)?.is_empty()
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!(
                        "target thread {target_id} has pending requests; resolve them before merging back"
                    ),
                });
            }
            let target_runs = ProjectionStore::list_runs(tx, &target_id)?;
            if target_runs.iter().any(|r| r.status.is_active()) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!(
                        "target thread {target_id} has active or queued runs; finish or clear its queue before merging back"
                    ),
                });
            }
            let target_items = ProjectionStore::list_context_items(tx, &target_id)?;
            if let Some(pending_note) =
                find_pending_merge_fork_note_in_db(tx, &target_id, &target_items, &target_runs, None)?
                && parse_merge_fork_source_thread_id(&pending_note).as_ref() != Some(&fork_thread_id)
            {
                let other = parse_merge_fork_source_thread_id(&pending_note)
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "another fork".to_owned());
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: target_id.to_string(),
                    command_type,
                    error: format!(
                        "target thread {target_id} already has pending merge-back context from {other}; send a message there first"
                    ),
                });
            }

            let fork_runs = ProjectionStore::list_runs(tx, &fork_thread_id)?;
            let fork_run_map: HashMap<&RunId, &RunRecord> =
                fork_runs.iter().map(|r| (&r.id, r)).collect();
            let run_ordinals: HashMap<RunId, u64> = fork_runs
                .iter()
                .map(|r| (r.id.clone(), r.ordinal))
                .collect();
            let fork_items = ProjectionStore::list_context_items(tx, &fork_thread_id)?;
            let parent_sigs: std::collections::HashSet<(&'static str, String, String)> =
                target_items
                    .iter()
                    .filter_map(inherited_item_signature)
                    .collect();

            let mut target_ordinal_cutoff: Option<u64> = None;
            let mut cutoff_idx: Option<usize> = None;
            if let Some(ref run_id) = source_run_id {
                let Some(target_run) = fork_run_map.get(run_id).copied() else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "source run {run_id} not found on fork thread {fork_thread_id}"
                        ),
                    });
                };
                if target_run.status != RunStatus::Completed {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "source run {run_id} is {:?}; only completed runs can be merged back",
                            target_run.status
                        ),
                    });
                }
                let target_ordinal = target_run.ordinal;
                cutoff_idx = fork_items.iter().rposition(|item| {
                    turn_item_run_id(item)
                        .and_then(|rid| run_ordinals.get(rid).copied())
                        .is_some_and(|ord| ord <= target_ordinal)
                });
                target_ordinal_cutoff = Some(target_ordinal);
            }
            if let Some(ref item_id) = source_item_id {
                let Some(item_idx) = fork_items
                    .iter()
                    .position(|item| turn_item_id(item) == item_id)
                else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "source item {item_id} not found on fork thread {fork_thread_id}"
                        ),
                    });
                };
                let item_run_id = turn_item_run_id(&fork_items[item_idx]);
                if let Some(ref run_id) = source_run_id
                    && item_run_id != Some(run_id)
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: fork_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "source item {item_id} does not belong to run {run_id}"
                        ),
                    });
                }
                if let Some(irid) = item_run_id {
                    let Some(item_run) = fork_run_map.get(irid).copied() else {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: fork_thread_id.to_string(),
                            command_type,
                            error: format!(
                                "source item {item_id} references missing run {irid}"
                            ),
                        });
                    };
                    if item_run.status != RunStatus::Completed {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: fork_thread_id.to_string(),
                            command_type,
                            error: format!(
                                "source item {item_id} belongs to run {irid} ({:?}); only completed runs can be merged back",
                                item_run.status
                            ),
                        });
                    }
                    if target_ordinal_cutoff.is_none() {
                        target_ordinal_cutoff = Some(item_run.ordinal);
                    }
                }
                cutoff_idx = Some(item_idx);
            }
            if source_run_id.is_none()
                && source_item_id.is_none()
                && fork_runs.iter().any(|r| r.status.is_active())
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "fork thread {fork_thread_id} has active or queued runs; wait for them to finish or specify a completed sourceRunId"
                    ),
                });
            }

            let is_explicit_summary = summary.as_deref().is_some_and(|s| !s.trim().is_empty());
            let sliced_items: Vec<TurnItem> = {
                let candidates: Vec<TurnItem> = if source_item_id.is_some() || source_run_id.is_some()
                {
                    match cutoff_idx {
                        Some(idx) => fork_items.into_iter().take(idx + 1).collect(),
                        None => Vec::new(),
                    }
                } else {
                    fork_items
                };
                candidates
                    .into_iter()
                    .filter(|item| match turn_item_run_id(item) {
                        Some(rid) => fork_run_map.get(rid).is_some_and(|run| {
                            run.status == RunStatus::Completed
                                && target_ordinal_cutoff.is_none_or(|ord| run.ordinal <= ord)
                        }),
                        None => {
                            if source_run_id.is_some() {
                                false
                            } else {
                                inherited_item_signature(item)
                                    .is_none_or(|sig| !parent_sigs.contains(&sig))
                            }
                        }
                    })
                    .collect()
            };

            if source_run_id.is_none()
                && source_item_id.is_none()
                && !is_explicit_summary
                && !fork_runs.is_empty()
                && !fork_runs.iter().any(|r| r.status == RunStatus::Completed)
                && !sliced_items
                    .iter()
                    .any(|item| summarize_merge_fork_item(item).is_some())
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: fork_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "no completed run found on fork thread {fork_thread_id}"
                    ),
                });
            }

            let body = build_merge_fork_delta_body(&sliced_items, &run_ordinals, summary.as_deref());
            let note_message = format_merge_fork_note(
                &fork.title,
                &fork.id,
                source_run_id.as_ref(),
                source_item_id.as_ref(),
                &body,
            );
            let note = make_system_note(&target_id, None, note_message, &now);
            ProjectionStore::upsert_turn_item(tx, &note)?;
            target.item_count = ProjectionStore::count_turn_items(tx, &target_id)?;
            target.updated_at = now;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: target_id.to_string(),
                command_type,
                events: vec![
                    thread_event(
                        &target_id,
                        OrchestrationEvent::TurnItemUpserted { item: note },
                    ),
                    thread_event(
                        &target_id,
                        OrchestrationEvent::ThreadUpdated { thread: target },
                    ),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadSettle { command_id, thread_id }
        | OrchestrationCommand::ThreadUnsettle { command_id, thread_id } => {
            use cgear_contracts::SettlementOverride::{Active, Settled};
            let reject = |error: String| CommandDecision::Reject {
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type: command_type.clone(),
                error,
            };
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(reject(format!("thread {thread_id} not found")));
            };
            if let Some(reason) = check_link_origin_for_thread(fencing_origin, &thread)
                .or_else(|| check_handoff_mutation_lock(&thread))
                .or_else(|| check_thread_not_archived(&thread))
            {
                return Ok(reject(reason));
            }
            let target = if settling { Settled } else { Active };
            if settling && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM worktree_setup WHERE thread_id=?1 AND status IN ('pending','starting','waiting'))",
                [thread_id.as_str()], |row| row.get::<_,bool>(0),
            )? {
                return Ok(reject("Wait for worktree setup before settling.".into()));
            }
            if target == Settled {
                let (busy, delegated): (bool, bool) = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM runs WHERE thread_id = ?1
                                   AND status IN ('queued','running')),
                            EXISTS(SELECT 1 FROM delegated_tasks WHERE parent_thread_id = ?1
                                   AND status IN ('queued','running'))
                         OR EXISTS(SELECT 1 FROM remote_delegations WHERE parent_thread_id = ?1
                                   AND status IN ('queued','running'))",
                    [thread_id.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                if busy || thread.active_run_id.is_some()
                    || matches!(thread.status, ThreadStatus::Running | ThreadStatus::WaitingApproval)
                {
                    return Ok(reject("Finish or cancel active and queued runs before settling.".into()));
                }
                if thread.pending_request_count > 0
                    || ProjectionStore::count_pending_requests(tx, &thread_id)? > 0
                {
                    return Ok(reject("Resolve pending requests before settling.".into()));
                }
                if delegated {
                    return Ok(reject("Wait for delegated tasks or cancel them before settling.".into()));
                }
            }
            let mut events = Vec::new();
            if thread.settled_override != Some(target) {
                thread.settled_override = Some(target);
                thread.updated_at = now.clone();
                match target {
                    Settled => {
                        thread.pinned_at = None;
                        thread.snoozed_until = None;
                        thread.settled_at = Some(now);
                        thread.limit_recovery = None;
                        // Only project settings written with access:write can authorize execution.
                        // Never schedule a command discovered in an untrusted checkout.
                        if fencing_origin.is_none()
                            && let Some(ws) = thread.workspace.as_ref()
                            && ws.mode == WorkspaceMode::Worktree
                            && !thread.link_origin.as_ref().is_some_and(|origin| origin.fenced)
                            && let Some(ref project_id) = thread.project_id
                        {
                            let settings = SettingsStore::get_project_scripts(tx, project_id)?;
                            if settings.scripts.iter().any(|s| s.source == "settings" && s.options.run_on_settle == Some(true)) {
                                tx.execute(
                                    "INSERT OR REPLACE INTO pending_settle_scripts
                                     (thread_id, command_id, worktree_path, settings_revision)
                                     VALUES (?1, ?2, ?3, ?4)",
                                    [thread_id.as_str(), command_id.as_str(), &ws.root_path, &settings.revision],
                                )?;
                            }
                        }
                    }
                    Active => {
                        thread.settled_at = None;
                        thread.snoozed_until = None;
                        thread.unsettled_at = Some(now);
                    }
                }
                events.push(thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }));
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadSnooze {
            command_id,
            thread_id,
            until,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread)
                .or_else(|| check_thread_not_archived(&thread))
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let trimmed_until = until.as_str().trim();
            if trimmed_until.is_empty()
                || chrono::DateTime::parse_from_rfc3339(trimmed_until).is_err()
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("invalid snooze timestamp: {trimmed_until}"),
                });
            }
            thread.snoozed_until = Some(IsoDateTime::new(trimmed_until));
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUnsnooze {
            command_id,
            thread_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            thread.snoozed_until = None;
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadVisit {
            command_id,
            thread_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            // Visiting leaves `updated_at` alone so opening a thread never reorders the sidebar.
            thread.last_visited_at = Some(now);
            thread.unread_override = false;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadMarkUnread {
            command_id,
            thread_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            thread.unread_override = true;
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadTagSet {
            command_id,
            thread_id,
            tags,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            thread.tags = normalize_thread_tags(tags);
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadGroupSet {
            command_id,
            thread_id,
            group,
            expected_group_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(expected_id) = expected_group_id {
                let current_id = thread.group.as_ref().map(|g| g.id.as_str());
                if current_id != Some(expected_id.as_str()) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!(
                            "group conflict: expected group id '{expected_id}', but current group id is {}",
                            current_id.map_or("none".to_owned(), |id| format!("'{id}'"))
                        ),
                    });
                }
            }
            thread.group = match group {
                Some(raw) => match normalize_thread_group(raw) {
                    Ok(normalized) => Some(normalized),
                    Err(err) => {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: err,
                        });
                    }
                },
                None => None,
            };
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadArchive {
            command_id,
            thread_id,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if thread.archived_at.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} is already archived"),
                });
            }
            if ProjectionStore::list_delegated_tasks(tx, &thread_id)?
                .iter()
                .any(|task| task.status.is_active())
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "thread {thread_id} has running delegated tasks. Wait for them or cancel them before archiving."
                    ),
                });
            }

            let mut events = Vec::new();
            archive_single_thread(tx, thread, &now, &mut events, lifecycle_cleanup)?;
            for side_chat_id in ProjectionStore::list_live_side_chat_ids(tx, &thread_id)? {
                let Some(side_chat) = ProjectionStore::get_thread_shell(tx, &side_chat_id)? else {
                    continue;
                };
                if side_chat.archived_at.is_some() {
                    continue;
                }
                archive_single_thread(tx, side_chat, &now, &mut events, lifecycle_cleanup)?;
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUnarchive {
            command_id,
            thread_id,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(parent_archived_at) = thread.archived_at.clone() else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} is not archived"),
                });
            };
            let mut events = Vec::new();
            unarchive_single_thread(tx, thread, &now, &mut events)?;
            // Restore only side chats archived with (or after) this parent, not ones archived earlier independently.
            for side_chat_id in ProjectionStore::list_live_side_chat_ids(tx, &thread_id)? {
                let Some(side_chat) = ProjectionStore::get_thread_shell(tx, &side_chat_id)? else {
                    continue;
                };
                let Some(side_chat_archived_at) = side_chat.archived_at.as_ref() else {
                    continue;
                };
                if !timestamp_at_or_after(side_chat_archived_at, &parent_archived_at) {
                    continue;
                }
                unarchive_single_thread(tx, side_chat, &now, &mut events)?;
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadDelete {
            command_id,
            thread_id,
            only_if_unused,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if ProjectionStore::get_topic_by_lead_thread_id(tx, &thread_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "cannot delete topic lead thread {thread_id}; archive the owning topic instead"
                    ),
                });
            }
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if only_if_unused {
                let runs = ProjectionStore::count_runs(tx, &thread_id)?;
                let items = ProjectionStore::count_turn_items(tx, &thread_id)?;
                let child_threads = ProjectionStore::count_child_threads(tx, &thread_id)?;
                if runs > 0 || items > 0 || child_threads > 0 {
                    return Ok(CommandDecision::Commit(CommandCommit {
                        command_id,
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        events: Vec::new(),
                        effects: Vec::new(),
                        notifications: Vec::new(),
                    }));
                }
            }
            let mut events = Vec::new();
            for side_chat_id in ProjectionStore::list_live_side_chat_ids(tx, &thread_id)? {
                if let Some(side_chat) = ProjectionStore::get_thread_shell(tx, &side_chat_id)? {
                    delete_single_thread(
                        tx,
                        side_chat,
                        Some(&thread),
                        &now,
                        &mut events,
                        lifecycle_cleanup,
                    )?;
                }
            }
            let parent_for_side_chat_check = if thread.side_chat {
                match thread.lineage.parent_thread_id.as_ref() {
                    Some(pid) => ProjectionStore::get_thread_shell(tx, pid)?,
                    None => None,
                }
            } else {
                None
            };
            delete_single_thread(
                tx,
                thread,
                parent_for_side_chat_check.as_ref(),
                &now,
                &mut events,
                lifecycle_cleanup,
            )?;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunSendMessage {
            command_id,
            thread_id,
            run_id,
            text,
            created_by,
            creation_source,
            sender_thread_id,
            model_selection,
            queue_if_running,
            fresh_context,
            restart_active,
            attachments,
            output_schema,
        } => {
            if let Some(ref schema) = output_schema
                && let Err(error) = crate::run_output::validate_output_schema(schema)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if thread.context_policy == ThreadContextPolicy::Blind
                && (created_by == Actor::Agent
                    || creation_source == CreationSource::Mcp
                    || sender_thread_id.is_some())
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "blind contextPolicy thread {thread_id} does not accept cross-thread agent messages"
                    ),
                });
            }

            let mut goal_set_objective: Option<String> = None;
            let delegated_return = created_by == Actor::Agent
                && creation_source == CreationSource::Server && sender_thread_id.is_some();
            if attachments.is_empty() && !delegated_return {
                if let Some(goal_cmd) = parse_goal_command(&text) {
                    match goal_cmd {
                        ParsedGoalCommand::Show => {
                            let message = match &thread.goal {
                                Some(goal) => format!(
                                    "Goal: {} ({}, {} iterations)",
                                    goal.objective,
                                    goal_status_label(goal.status),
                                    goal.iterations
                                ),
                                None => "No goal is set.".to_owned(),
                            };
                            let note = make_system_note(&thread_id, None, message, &now);
                            thread.item_count = thread.item_count.saturating_add(1);
                            thread.updated_at = now.clone();
                            return Ok(CommandDecision::Commit(CommandCommit {
                                command_id,
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type,
                                events: vec![
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::TurnItemUpserted { item: note },
                                    ),
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::ThreadUpdated { thread },
                                    ),
                                ],
                                effects: Vec::new(),
                                notifications: Vec::new(),
                            }));
                        }
                        ParsedGoalCommand::Pause => {
                            let message = if let Some(goal) = thread.goal.as_mut() {
                                goal.status = ThreadGoalStatus::Paused;
                                goal.updated_at = now.clone();
                                format!("Goal paused: {}", goal.objective)
                            } else {
                                "No goal is set.".to_owned()
                            };
                            let note = make_system_note(&thread_id, None, message, &now);
                            thread.item_count = thread.item_count.saturating_add(1);
                            thread.updated_at = now.clone();
                            return Ok(CommandDecision::Commit(CommandCommit {
                                command_id,
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type,
                                events: vec![
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::TurnItemUpserted { item: note },
                                    ),
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::ThreadUpdated { thread },
                                    ),
                                ],
                                effects: Vec::new(),
                                notifications: Vec::new(),
                            }));
                        }
                        ParsedGoalCommand::Resume => {
                            let message = if let Some(goal) = thread.goal.as_mut() {
                                goal.status = ThreadGoalStatus::Active;
                                goal.updated_at = now.clone();
                                format!("Goal resumed: {}", goal.objective)
                            } else {
                                "No goal is set.".to_owned()
                            };
                            let note = make_system_note(&thread_id, None, message, &now);
                            thread.item_count = thread.item_count.saturating_add(1);
                            thread.updated_at = now.clone();
                            return Ok(CommandDecision::Commit(CommandCommit {
                                command_id,
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type,
                                events: vec![
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::TurnItemUpserted { item: note },
                                    ),
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::ThreadUpdated { thread },
                                    ),
                                ],
                                effects: Vec::new(),
                                notifications: Vec::new(),
                            }));
                        }
                        ParsedGoalCommand::Clear => {
                            let had_goal = thread.goal.take().is_some();
                            let message = if had_goal {
                                "Goal cleared."
                            } else {
                                "No goal is set."
                            };
                            let note = make_system_note(&thread_id, None, message, &now);
                            thread.item_count = thread.item_count.saturating_add(1);
                            thread.updated_at = now.clone();
                            return Ok(CommandDecision::Commit(CommandCommit {
                                command_id,
                                aggregate_kind: AggregateKind::Thread,
                                aggregate_id: thread_id.to_string(),
                                command_type,
                                events: vec![
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::TurnItemUpserted { item: note },
                                    ),
                                    thread_event(
                                        &thread_id,
                                        OrchestrationEvent::ThreadUpdated { thread },
                                    ),
                                ],
                                effects: Vec::new(),
                                notifications: Vec::new(),
                            }));
                        }
                        ParsedGoalCommand::Set(objective) => {
                            goal_set_objective = Some(objective);
                        }
                    }
                } else if let Some(summary) = parse_compact_command(&text) {
                    if let Some(err) =
                        compaction_blocker_reason(tx, &thread, CompactionTrigger::Manual)?
                    {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: err,
                        });
                    }
                    let (events, effects) =
                        apply_compaction(tx, &mut thread, summary.as_deref(), &now)?;
                    return Ok(CommandDecision::Commit(CommandCommit {
                        command_id,
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        events,
                        effects,
                        notifications: Vec::new(),
                    }));
                }
            }

            // A reused id would overwrite that run and inherit the results it owes.
            if ProjectionStore::get_run(tx, &run_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} already exists"),
                });
            }

            let mut has_active = thread.active_run_id.is_some()
                && matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                );
            let mut pre_events = Vec::new();
            let mut pre_effects = Vec::new();
            if has_active && restart_active {
                if let Some(active_rid) = thread.active_run_id.clone()
                    && let Some(mut active_run) = ProjectionStore::get_run(tx, &active_rid)?
                    && active_run.status.is_active()
                {
                    if let Some(DelegatedNotification::DelegatedTask { task_ids, .. }) =
                        ProjectionStore::run_input_origin(tx, &thread_id, &active_rid)?.1
                    {
                        for id in task_ids {
                            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &id)?
                            else {
                                continue;
                            };
                            if task.parent_thread_id == thread_id
                                && matches!(
                                    &task.completion_delivery,
                                    Some(CompletionDelivery::Claimed { run_id }) if run_id == &active_rid
                                )
                            {
                                task.completion_delivery = Some(CompletionDelivery::Disposed);
                                task.notification_disposed_at = Some(now.clone());
                                task.observed_by_parent_run_id = None;
                                task.updated_at = now.clone();
                                pre_events.push(thread_event(
                                    &thread_id,
                                    OrchestrationEvent::DelegatedTaskUpdated { task },
                                ));
                            }
                        }
                    }
                    active_run.status = RunStatus::Interrupted;
                    active_run.completed_at = Some(now.clone());
                    active_run.error = Some("Superseded by new message".to_owned());
                    ProjectionStore::upsert_run(tx, &active_run)?;
                    topic_asks::settle_target_run_failed_tx(
                        tx,
                        &active_run.id,
                        topic_asks::TopicAskFailureKind::Interrupted,
                        &now,
                        &mut pre_events,
                    )?;
                    topic_handoffs::settle_target_run_failed_tx(
                        tx,
                        &active_run.id,
                        topic_handoffs::TopicHandoffFailureKind::Interrupted,
                        &now,
                        &mut pre_events,
                    )?;
                    pre_events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::RunUpdated { run: active_run },
                    ));
                    if let Some(session) =
                        ProjectionStore::get_active_provider_session(tx, &thread_id)?
                    {
                        pre_effects.push(PendingEffect::new(
                            thread_id.clone(),
                            OutboxEffect::InterruptTurn {
                                session_id: session.session_id,
                                thread_id: thread_id.clone(),
                                run_id: active_rid,
                            },
                        ));
                    }
                }
                cancel_pending_requests_for_thread(tx, &thread_id, &now, &mut pre_events)?;
                thread.pending_request_count = 0;
                thread.active_run_id = None;
                thread.queue_held = false;
                has_active = false;
            }
            if has_active && !queue_if_running {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} already has an active run"),
                });
            }

            // A failed inline steer transfers its claim to the fallback run.
            // An intervening read or dismissal must not recreate the wake.
            if let Some(DelegatedNotification::DelegatedTask { task_ids, .. }) = &notification {
                for id in task_ids {
                    let mut task = ProjectionStore::get_delegated_task(tx, id)?
                        .context("missing delegated task for fallback")?;
                    if task.parent_thread_id != thread_id ||
                        !matches!(task.completion_delivery, Some(CompletionDelivery::Claimed { .. })) {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: "delegated completion no longer claimed".to_owned(),
                        });
                    }
                    task.completion_delivery = Some(CompletionDelivery::Claimed { run_id: run_id.clone() });
                    task.observed_by_parent_run_id = Some(run_id.clone());
                    task.updated_at = now.clone();
                    pre_events.push(thread_event(&thread_id, OrchestrationEvent::DelegatedTaskUpdated { task }));
                }
            }
            if let Some(objective) = goal_set_objective {
                let note = make_system_note(
                    &thread_id,
                    None,
                    format!("Goal set: {objective}"),
                    &now,
                );
                pre_events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: note },
                ));
                thread.goal = Some(ThreadGoal {
                    objective,
                    status: ThreadGoalStatus::Active,
                    iterations: 0,
                    updated_at: now.clone(),
                });
                thread.item_count = thread.item_count.saturating_add(1);
            }
            if thread_title::should_auto_title_on_message(tx, &thread, created_by, creation_source)?
                && let Some(title) = thread_title::derive_auto_title(&text, &attachments)
            {
                thread.title = title;
                thread_title::set_title_origin(tx, &thread_id, thread_title::TitleOrigin::Auto, &now)?;
            }
            if created_by == Actor::User {
                ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;
            }

            let follows_thread_selection = model_selection.is_none();
            let effective_selection = model_selection.unwrap_or_else(|| thread.model_selection.clone());
            let topic_for_run = topic_for_thread(tx, &thread)?;
            let mut ceiling = max_mode;
            if let Some(ref parent_id) = thread.lineage.parent_thread_id {
                if !thread.side_chat
                    && let Some(parent_topic) =
                        ProjectionStore::get_topic_by_lead_thread_id(tx, parent_id)?
                {
                    // Topic Workers inherit the Topic's worker_runtime_ceiling, not the Lead's read-only thread mode.
                    ceiling = narrow_runtime_mode(ceiling, parent_topic.worker_runtime_ceiling);
                } else if let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)? {
                    ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
                }
            }
            let effective_mode = narrow_runtime_mode(ceiling, thread.runtime_mode);
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
            let delegation_grant = if let Some(ref topic) = topic_for_run {
                if let Some(mut grant) = explicit_grant {
                    grant.runtime_ceiling = narrow_runtime_mode(
                        narrow_runtime_mode(max_mode, grant.runtime_ceiling),
                        topic.worker_runtime_ceiling,
                    );
                    grant.topic_revision = Some(topic.revision);
                    Some(grant)
                } else if created_by == Actor::User {
                    Some(cgear_contracts::DelegationGrant {
                        runtime_ceiling: narrow_runtime_mode(
                            max_mode,
                            topic.worker_runtime_ceiling,
                        ),
                        granted_by_session_id: caller_session_id.map(ToOwned::to_owned),
                        peer_ceiling: None,
                        topic_revision: Some(topic.revision),
                    })
                } else {
                    None
                }
            } else {
                None
            };

            let run = RunRecord {
                id: run_id.clone(),
                thread_id: thread_id.clone(),
                ordinal,
                status: RunStatus::Queued,
                provider_instance_id: effective_selection.instance_id.clone(),
                model_selection: effective_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode: thread.interaction_mode,
                created_by,
                creation_source,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: now.clone(),
                started_at: None,
                completed_at: None,
                error: None,
                attachments: attachments.clone(),
                usage: None,
                queue_order: None,
                follows_thread_selection,
                fresh_context,
                output_schema,
                structured_output: None,
                delegation_grant,
            };
            let user_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: Some(run_id.clone()),
                created_by,
                creation_source,
                notification,
                sender_thread_id,
                text: text.clone(),
                attachments,
                created_at: now.clone(),
            };

            let mut effects = pre_effects;
            let mut events = pre_events;
            let topic_for_send = topic_for_thread(tx, &thread)?;
            let paused_auto_send = created_by == Actor::Agent
                && topic_for_send.as_ref().is_some_and(|t| t.automation_paused);
            let mut should_start_now =
                !has_active && !(delegated_return && thread.queue_held) && !paused_auto_send;
            // Background input never overtakes a human message left on an idle thread.
            let mut promoted_human = false;
            if should_start_now
                && created_by != Actor::User
                && queue_if_running
                && !restart_active
                && !thread.queue_held
                && promote_pending_human_run(
                    tx,
                    &mut thread,
                    max_mode,
                    session_active_check,
                    &now,
                    &mut events,
                    &mut effects,
                )?
            {
                should_start_now = false;
                promoted_human = true;
            }
            if should_start_now
                && created_by == Actor::Agent
                && let Some(ref topic) = topic_for_send
                && thread.id == topic.lead_thread_id
                && !topic_asks::is_budget_exempt_topic_ask_run(tx, &thread_id, &run_id)?
                && !topic_handoffs::is_budget_exempt_topic_handoff_run(tx, &thread_id, &run_id)?
                && !try_consume_topic_auto_turn_budget(tx, topic, &now, &mut events)?
            {
                should_start_now = false;
            }
            if should_start_now {
                // Only reset the Topic auto-turn budget when a human Lead turn actually starts
                // (never when merely queued, since a queued human message might be cancelled).
                if created_by == Actor::User
                    && let Some(ref topic) = topic_for_send
                    && thread.id == topic.lead_thread_id
                {
                    set_topic_auto_turns_used(tx, &topic.id, 0, &now)?;
                }
                thread.status = ThreadStatus::Running;
                thread.active_run_id = Some(run_id.clone());
                thread.model_selection = effective_selection.clone();
                thread.provider_instance_id = effective_selection.instance_id;
                thread.runtime_mode = effective_mode;
                thread.last_error = None;
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        prompt: text.clone(),
                    },
                ));
            }
            if created_by == Actor::User {
                reopen_settled_thread(&mut thread, &now);
            }
            // Queued messages keep their own selection snapshot and must not overwrite the
            // thread's active selection before the queued run actually starts.
            if !promoted_human {
                thread.latest_run_id = Some(run_id);
            }
            thread.latest_message_preview = Some(preview_text(&text));
            thread.item_count = thread.item_count.saturating_add(1);
            thread.limit_recovery = None;
            thread.updated_at = now;

            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::RunUpdated { run },
            ));
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::TurnItemUpserted { item: user_item },
            ));
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunSubmitOutput {
            command_id,
            thread_id,
            run_id,
            output,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if run.thread_id != thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} does not belong to thread {thread_id}"),
                });
            }
            let Some(ref schema) = run.output_schema else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} does not declare an outputSchema"),
                });
            };
            if let Err(error) = crate::run_output::validate_output_against_schema(schema, &output) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            run.structured_output = Some(output);
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunSteer {
            command_id,
            thread_id,
            target_run_id,
            text,
            created_by,
            creation_source,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if thread.context_policy == ThreadContextPolicy::Blind
                && (created_by == Actor::Agent || creation_source == CreationSource::Mcp)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "blind contextPolicy thread {thread_id} does not accept cross-thread agent steer"
                    ),
                });
            }
            let Some(run) = ProjectionStore::get_run(tx, &target_run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {target_run_id} not found"),
                });
            };
            if run.thread_id != thread_id
                || thread.active_run_id.as_ref() != Some(&target_run_id)
                || run.status != RunStatus::Running
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {target_run_id} is not the currently running active run"),
                });
            }
            // Prevent cross-privilege, cross-session, or revoked Steer into a running Topic Lead
            // or Topic Worker regardless of client-declared `created_by`.
            let steer_topic = topic_for_thread(tx, &thread)?;
            if let Some(topic) = steer_topic {
                let caller_ceiling = narrow_runtime_mode(max_mode, topic.worker_runtime_ceiling);
                let grant_matches = run.delegation_grant.as_ref().is_some_and(|grant| {
                    grant.runtime_ceiling == caller_ceiling
                        && grant.granted_by_session_id.as_deref() == caller_session_id
                });
                let revoked = caller_session_id
                    .map(|sid| is_session_revoked_in_tx(tx, session_active_check, sid))
                    .transpose()?
                    .unwrap_or(false);
                if !grant_matches || revoked {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: "cannot steer running Topic session from a different permission ceiling or session; queue the message instead".to_owned(),
                    });
                }
            }
            let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)?
            else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} has no active provider session to steer"),
                });
            };

            let item_id = TurnItemId::generate();
            let steer_item = TurnItem::UserMessage {
                id: item_id.clone(),
                thread_id: thread_id.clone(),
                run_id: Some(target_run_id.clone()),
                created_by,
                creation_source,
                notification: None,
                sender_thread_id: None,
                text: text.clone(),
                attachments: Vec::new(),
                created_at: now.clone(),
            };
            thread.item_count = thread.item_count.saturating_add(1);
            thread.latest_message_preview = Some(preview_text(&text));
            thread.updated_at = now;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![
                    thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: steer_item },
                    ),
                    thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }),
                ],
                effects: vec![PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::SteerTurn {
                        session_id: session.session_id,
                        thread_id,
                        run_id: target_run_id,
                        item_id,
                    },
                )],
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunInterrupt {
            command_id,
            thread_id,
            run_id,
            reason,
            hold_queue,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let target_run_id = run_id.or_else(|| thread.active_run_id.clone());
            let mut events = Vec::new();
            let mut effects = Vec::new();
            let mut interrupted_active = thread.active_run_id.is_some();

            if let Some(rid) = target_run_id
                && let Some(mut run) = ProjectionStore::get_run(tx, &rid)?
                && run.status.is_active()
            {
                if run.thread_id != thread_id || thread.active_run_id.as_ref() != Some(&rid) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: "interrupt target is not the active run".to_owned(),
                    });
                }
                // Explicit stop wins over an outstanding automatic wake. A
                // late provider receipt cannot resurrect the disposed claim.
                if let Some(DelegatedNotification::DelegatedTask { task_ids, .. }) =
                    ProjectionStore::run_input_origin(tx, &thread_id, &rid)?.1
                {
                    for id in task_ids {
                        let Some(mut task) = ProjectionStore::get_delegated_task(tx, &id)? else { continue };
                        if task.parent_thread_id == thread_id &&
                            matches!(&task.completion_delivery, Some(CompletionDelivery::Claimed { run_id }) if run_id == &rid)
                        {
                            task.completion_delivery = Some(CompletionDelivery::Disposed);
                            task.notification_disposed_at = Some(now.clone());
                            task.observed_by_parent_run_id = None;
                            task.updated_at = now.clone();
                            events.push(thread_event(&thread_id, OrchestrationEvent::DelegatedTaskUpdated { task }));
                        }
                    }
                }
                interrupted_active = true;
                run.status = RunStatus::Interrupted;
                run.completed_at = Some(now.clone());
                run.error = reason.clone();
                ProjectionStore::upsert_run(tx, &run)?;
                topic_asks::settle_target_run_failed_tx(
                    tx,
                    &run.id,
                    topic_asks::TopicAskFailureKind::Interrupted,
                    &now,
                    &mut events,
                )?;
                topic_handoffs::settle_target_run_failed_tx(
                    tx,
                    &run.id,
                    topic_handoffs::TopicHandoffFailureKind::Interrupted,
                    &now,
                    &mut events,
                )?;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
                if let Some(session) =
                    ProjectionStore::get_active_provider_session(tx, &thread_id)?
                {
                    effects.push(PendingEffect::new(
                        thread_id.clone(),
                        OutboxEffect::InterruptTurn {
                            session_id: session.session_id,
                            thread_id: thread_id.clone(),
                            run_id: rid,
                        },
                    ));
                }
            }

            let has_queued = find_next_queued_run(tx, &thread_id)?.is_some();
            if hold_queue == Some(true)
                || (hold_queue != Some(false) && interrupted_active && has_queued)
            {
                thread.queue_held = true;
            } else if hold_queue == Some(false) {
                thread.queue_held = false;
            }

            if let Some(ref msg) = reason {
                let note = TurnItem::SystemNote {
                    id: TurnItemId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: thread.active_run_id.clone(),
                    message: msg.clone(),
                    level: SystemNoteLevel::Info,
                    created_at: now.clone(),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: note },
                ));
                thread.item_count = thread.item_count.saturating_add(1);
            }

            thread.active_run_id = None;
            thread.status = ThreadStatus::Interrupted;
            thread.limit_recovery = None;
            thread.updated_at = now.clone();
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));
            ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadForceStop {
            command_id,
            thread_id,
            run_id,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }

            let active_run_id = thread.active_run_id.clone();
            if let Some(ref req_rid) = run_id {
                if let Some(ref active_rid) = active_run_id {
                    if active_rid != req_rid {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!(
                                "force stop target {req_rid} superseded by active run {active_rid}"
                            ),
                        });
                    }
                } else {
                    let Some(target_run) = ProjectionStore::get_run(tx, req_rid)? else {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!("run {req_rid} not found"),
                        });
                    };
                    if target_run.thread_id != thread_id {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!("run {req_rid} does not belong to thread {thread_id}"),
                        });
                    }
                    let all_runs = ProjectionStore::list_runs(tx, &thread_id)?;
                    if all_runs
                        .iter()
                        .any(|r| r.status != RunStatus::Queued && r.ordinal > target_run.ordinal)
                    {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!("force stop target {req_rid} superseded by a newer run"),
                        });
                    }
                    // Already terminal with no newer active/started run: no-op cleanly.
                    return Ok(CommandDecision::Commit(CommandCommit {
                        command_id,
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        events: Vec::new(),
                        effects: Vec::new(),
                        notifications: Vec::new(),
                    }));
                }
            }

            let mut events = Vec::new();
            let mut effects = Vec::new();

            if let Some(ref rid) = active_run_id
                && let Some(mut run) = ProjectionStore::get_run(tx, rid)?
                && run.status.is_active()
            {
                if let Some(DelegatedNotification::DelegatedTask { task_ids, .. }) =
                    ProjectionStore::run_input_origin(tx, &thread_id, rid)?.1
                {
                    for id in task_ids {
                        let Some(mut task) = ProjectionStore::get_delegated_task(tx, &id)? else {
                            continue;
                        };
                        if task.parent_thread_id == thread_id
                            && matches!(&task.completion_delivery, Some(CompletionDelivery::Claimed { run_id: claimed_rid }) if claimed_rid == rid)
                        {
                            task.completion_delivery = Some(CompletionDelivery::Disposed);
                            task.notification_disposed_at = Some(now.clone());
                            task.observed_by_parent_run_id = None;
                            task.updated_at = now.clone();
                            events.push(thread_event(
                                &thread_id,
                                OrchestrationEvent::DelegatedTaskUpdated { task },
                            ));
                        }
                    }
                }
                run.status = RunStatus::Interrupted;
                run.completed_at = Some(now.clone());
                run.error = Some("Force stopped by user".to_owned());
                ProjectionStore::upsert_run(tx, &run)?;
                topic_asks::settle_target_run_failed_tx(
                    tx,
                    &run.id,
                    topic_asks::TopicAskFailureKind::Interrupted,
                    &now,
                    &mut events,
                )?;
                topic_handoffs::settle_target_run_failed_tx(
                    tx,
                    &run.id,
                    topic_handoffs::TopicHandoffFailureKind::Interrupted,
                    &now,
                    &mut events,
                )?;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
            }

            // Cancel pending runtime requests for the stopped run (or thread if no active run).
            let pending_reqs = ProjectionStore::list_pending_requests(tx, &thread_id)?;
            for mut req in pending_reqs {
                if active_run_id.is_some() && req.run_id != active_run_id {
                    continue;
                }
                req.status = RequestStatus::Cancelled;
                req.decision = Some(ApprovalDecision::Cancel);
                req.resolved_at = Some(now.clone());
                ProjectionStore::upsert_runtime_request(tx, &req)?;
                if let Some(ref item_id) = req.turn_item_id
                    && let Some(TurnItem::RuntimeRequest {
                        id,
                        thread_id: tid,
                        run_id: item_run_id,
                        request_id: rid,
                        kind,
                        prompt,
                        reason,
                        questions,
                        answers,
                        created_at,
                        ..
                    }) = ProjectionStore::get_turn_item(tx, item_id)?
                {
                    let updated_item = TurnItem::RuntimeRequest {
                        id,
                        thread_id: tid,
                        run_id: item_run_id,
                        request_id: rid,
                        kind,
                        status: RequestStatus::Cancelled,
                        prompt,
                        reason,
                        questions,
                        decision: Some(ApprovalDecision::Cancel),
                        answers,
                        created_at,
                        resolved_at: Some(now.clone()),
                    };
                    ProjectionStore::upsert_turn_item(tx, &updated_item)?;
                    events.push(thread_event(
                        &thread_id,
                        OrchestrationEvent::TurnItemUpserted { item: updated_item },
                    ));
                }
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RuntimeRequestUpdated { request: req },
                ));
            }

            // Refresh delegated task pending flags if this thread is a delegated child.
            if let Some(mut task) =
                ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
            {
                let remaining = ProjectionStore::list_pending_requests(tx, &thread_id)?;
                task.has_pending_question = remaining
                    .iter()
                    .any(|r| r.kind == RuntimeRequestKind::UserInput);
                task.has_pending_approval = remaining
                    .iter()
                    .any(|r| r.kind != RuntimeRequestKind::UserInput);
                task.updated_at = now.clone();
                let parent_id = task.parent_thread_id.clone();
                events.push(thread_event(
                    &parent_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                ));
            }

            // Hard-stop every non-stopped provider session for this thread immediately.
            for session_id in list_non_stopped_provider_session_ids(tx, &thread_id)? {
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::ForceStopSession {
                        session_id,
                        thread_id: thread_id.clone(),
                    },
                ));
            }

            let note = TurnItem::SystemNote {
                id: TurnItemId::generate(),
                thread_id: thread_id.clone(),
                run_id: active_run_id.clone(),
                message: "Force stopped by user".to_owned(),
                level: SystemNoteLevel::Warning,
                created_at: now.clone(),
            };
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::TurnItemUpserted { item: note },
            ));

            thread.pending_request_count = ProjectionStore::count_pending_requests(tx, &thread_id)?;
            thread.item_count = thread.item_count.saturating_add(1);
            thread.active_run_id = None;
            thread.status = ThreadStatus::Interrupted;
            thread.queue_held = true;
            thread.limit_recovery = None;
            thread.updated_at = now.clone();
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));
            ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::QueueResume {
            command_id,
            thread_id,
        } => {
            let aggregate_id = thread_id.to_string();
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }

            thread.queue_held = false;
            thread.updated_at = now.clone();
            let mut events = Vec::new();
            let mut effects = Vec::new();
            let has_running_run = thread.active_run_id.is_some()
                || matches!(thread.status, ThreadStatus::WaitingApproval)
                || ProjectionStore::list_runs(tx, &thread_id)?
                    .iter()
                    .any(|r| r.status == RunStatus::Running);
            if !has_running_run
                && let Some(mut next_run) = find_next_queued_run_filtered(
                    tx,
                    &thread_id,
                    is_thread_topic_automation_paused(tx, &thread)?,
                )?
            {
                let Some(prompt) = latest_user_prompt_for_run(tx, &thread_id, &next_run.id)?
                else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: format!("no user message item found for queued run {}", next_run.id),
                    });
                };
                let effective_selection = queued_run_model_selection(&thread, &next_run);
                if !next_run.follows_thread_selection
                    && next_run.provider_instance_id != next_run.model_selection.instance_id
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: format!(
                            "queued run {} has inconsistent provider instance and model selection",
                            next_run.id
                        ),
                    });
                }
                if let Some(err) = validate_topic_queued_run_start(
                    tx,
                    &thread,
                    &next_run,
                    max_mode,
                    caller_session_id,
                    session_active_check,
                )? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: err,
                    });
                }
                let effective_mode = effective_queued_runtime_mode(
                    tx,
                    &thread,
                    &mut next_run,
                    max_mode,
                    session_active_check,
                    None,
                )?;
                promote_queued_run_topic_budget(tx, &thread_id, &next_run, &now)?;
                next_run.provider_instance_id = effective_selection.instance_id.clone();
                next_run.model_selection = effective_selection.clone();
                next_run.queue_order = None;
                next_run.runtime_mode = effective_mode;
                topic_asks::mark_target_run_started_tx(tx, &next_run.id, &now)?;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated {
                        run: next_run.clone(),
                    },
                ));
                thread.active_run_id = Some(next_run.id.clone());
                thread.latest_run_id = Some(next_run.id.clone());
                thread.provider_instance_id = effective_selection.instance_id.clone();
                thread.model_selection = effective_selection;
                if effective_mode == thread.runtime_mode
                    || !topic_handoffs::is_topic_handoff_or_reply_run(
                        tx,
                        &thread_id,
                        &next_run.id,
                    )?
                {
                    thread.runtime_mode = effective_mode;
                }
                thread.status = ThreadStatus::Running;
                thread.last_error = None;
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: thread_id.clone(),
                        run_id: next_run.id,
                        prompt,
                    },
                ));
            }
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id,
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunStartQueued {
            command_id,
            thread_id,
            run_id,
        } => {
            let aggregate_id = thread_id.to_string();
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            let has_running_run = thread.active_run_id.is_some()
                || matches!(thread.status, ThreadStatus::WaitingApproval)
                || ProjectionStore::list_runs(tx, &thread_id)?
                    .iter()
                    .any(|r| r.status == RunStatus::Running);
            if has_running_run {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("thread {thread_id} already has an active run"),
                });
            }
            if thread.active_run_id.as_ref() == Some(&run_id) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} is already the active run"),
                });
            }
            let Some(mut queued_run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if queued_run.thread_id != thread_id || queued_run.status != RunStatus::Queued {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} is not a queued run"),
                });
            }
            let effective_selection = queued_run_model_selection(&thread, &queued_run);
            if !queued_run.follows_thread_selection
                && queued_run.provider_instance_id != queued_run.model_selection.instance_id
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!(
                        "queued run {run_id} has inconsistent provider instance and model selection"
                    ),
                });
            }
            let Some(prompt) = latest_user_prompt_for_run(tx, &thread_id, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("no user message item found for queued run {run_id}"),
                });
            };
            if let Some(err) = validate_topic_queued_run_start(
                tx,
                &thread,
                &queued_run,
                max_mode,
                caller_session_id,
                session_active_check,
            )? {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            let effective_mode = effective_queued_runtime_mode(
                tx,
                &thread,
                &mut queued_run,
                max_mode,
                session_active_check,
                None,
            )?;
            promote_queued_run_topic_budget(tx, &thread_id, &queued_run, &now)?;
            queued_run.provider_instance_id = effective_selection.instance_id.clone();
            queued_run.model_selection = effective_selection.clone();
            queued_run.queue_order = None;
            queued_run.runtime_mode = effective_mode;
            thread.queue_held = false;
            thread.active_run_id = Some(run_id.clone());
            thread.latest_run_id = Some(run_id.clone());
            thread.provider_instance_id = effective_selection.instance_id.clone();
            thread.model_selection = effective_selection;
            if effective_mode == thread.runtime_mode
                || !topic_handoffs::is_topic_handoff_or_reply_run(tx, &thread_id, &run_id)?
            {
                thread.runtime_mode = effective_mode;
            }
            thread.status = ThreadStatus::Running;
            thread.last_error = None;
            thread.updated_at = now.clone();
            let events = vec![
                thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run: queued_run },
                ),
                thread_event(&thread_id, OrchestrationEvent::ThreadUpdated { thread }),
            ];
            let effects = vec![PendingEffect::new(
                thread_id.clone(),
                OutboxEffect::StartTurn {
                    thread_id,
                    run_id,
                    prompt,
                },
            )];

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id,
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunCancelQueued {
            command_id,
            thread_id,
            run_id,
        } => {
            if let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                && let Some(err) = check_link_origin_for_thread(fencing_origin, &thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if run.thread_id != thread_id || run.status != RunStatus::Queued {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} is not queued"),
                });
            }
            run.status = RunStatus::Cancelled;
            run.queue_order = None;
            run.completed_at = Some(now.clone());
            let _ = take_topic_broadcast_lead_run(tx, &run_id)?;
            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::RunUpdated { run },
            )];
            topic_asks::settle_target_run_failed_tx(
                tx,
                &run_id,
                topic_asks::TopicAskFailureKind::Cancelled,
                &now,
                &mut events,
            )?;
            topic_handoffs::settle_target_run_failed_tx(
                tx,
                &run_id,
                topic_handoffs::TopicHandoffFailureKind::Cancelled,
                &now,
                &mut events,
            )?;
            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)?
                && thread.active_run_id.as_ref() == Some(&run_id)
            {
                thread.active_run_id = None;
                thread.status = ThreadStatus::Idle;
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
                ProjectionStore::delete_restart_recovery_state(tx, &thread_id)?;
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id,
            thread_id,
            run_id,
        } => {
            let aggregate_id = thread_id.to_string();
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: err,
                });
            }
            if thread.active_run_id.as_ref() == Some(&run_id) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} is already the active run"),
                });
            }
            let Some(mut queued_run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if queued_run.thread_id != thread_id || queued_run.status != RunStatus::Queued {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("run {run_id} is not a queued follow-up run"),
                });
            }

            let Some(prompt_text) = latest_user_prompt_for_run(tx, &thread_id, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!("no user message item found for queued run {run_id}"),
                });
            };
            let (sender_thread_id, notification) = ProjectionStore::run_input_origin(tx, &thread_id, &run_id)?;
            let effective_selection = queued_run_model_selection(&thread, &queued_run);
            if !queued_run.follows_thread_selection
                && queued_run.provider_instance_id != queued_run.model_selection.instance_id
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id,
                    command_type,
                    error: format!(
                        "queued run {run_id} has inconsistent provider instance and model selection; message remains queued"
                    ),
                });
            }
            queued_run.provider_instance_id = effective_selection.instance_id.clone();
            queued_run.model_selection = effective_selection.clone();

            // Resolve the target run and validate steering compatibility BEFORE cancelling
            // the queued run so refusals always leave the queue intact.
            let active_target = if let Some(ref active_id) = thread.active_run_id {
                ProjectionStore::get_run(tx, active_id)?
                    .filter(|r| r.thread_id == thread_id && r.status.is_active())
            } else {
                None
            };
            let other_running_run = if active_target.is_none() {
                ProjectionStore::list_runs(tx, &thread_id)?
                    .into_iter()
                    .find(|r| r.id != run_id && r.status == RunStatus::Running)
            } else {
                None
            };
            let effective_target = active_target.or(other_running_run);

            let mut events = Vec::new();
            let mut effects = Vec::new();

            if let Some(target_run) = effective_target {
                if target_run.status != RunStatus::Running {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: format!(
                            "active run {} is not running yet; message remains queued",
                            target_run.id
                        ),
                    });
                }
                if queued_run.attachments.is_empty()
                    && (parse_goal_command(&prompt_text).is_some()
                        || parse_compact_command(&prompt_text).is_some())
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: "commands cannot steer an active turn; message remains queued"
                            .to_owned(),
                    });
                }
                let Some(session) =
                    ProjectionStore::get_active_provider_session(tx, &thread_id)?
                else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: format!("thread {thread_id} has no active provider session to steer"),
                    });
                };
                if let Some(err) =
                    validate_queued_steer_selection(&queued_run, &target_run, &session)
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: err,
                    });
                }
                // Prevent promoting a narrower/different-session queued run (or from a different caller)
                // as a Steer into a Topic Lead or Topic Worker run.
                if let Some(err) = validate_topic_queued_run_start(
                    tx,
                    &thread,
                    &queued_run,
                    max_mode,
                    caller_session_id,
                    session_active_check,
                )? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: err,
                    });
                }
                if topic_for_thread(tx, &thread)?.is_some() {
                    let compatible = match (&queued_run.delegation_grant, &target_run.delegation_grant) {
                        (Some(q), Some(t)) => {
                            q.runtime_ceiling == t.runtime_ceiling
                                && q.granted_by_session_id == t.granted_by_session_id
                        }
                        (None, None) => true,
                        _ => false,
                    };
                    if !compatible {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id,
                            command_type,
                            error: "cannot promote queued message with a different permission ceiling or session into a running Topic turn".to_owned(),
                        });
                    }
                }

                // SteerTurn carries only text. Keep the original queued run intact.
                if !queued_run.attachments.is_empty() {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: "Steering cannot deliver attachments. Keep the message queued or remove its attachments.".to_owned(),
                    });
                }
                let target_run_id = target_run.id;
                let attachments = queued_run.attachments.clone();
                let created_by = queued_run.created_by;
                let creation_source = queued_run.creation_source;

                queued_run.status = RunStatus::Cancelled;
                queued_run.completed_at = Some(now.clone());
                queued_run.queue_order = None;
                let _ = take_topic_broadcast_lead_run(tx, &queued_run.id)?;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run: queued_run },
                ));
                let item_id = TurnItemId::generate();
                let steer_item = TurnItem::UserMessage {
                    id: item_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: Some(target_run_id.clone()),
                    created_by,
                    creation_source,
                    notification,
                    sender_thread_id,
                    text: prompt_text.clone(),
                    attachments,
                    created_at: now.clone(),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: steer_item },
                ));
                thread.item_count = thread.item_count.saturating_add(1);
                thread.latest_message_preview = Some(preview_text(&prompt_text));
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::SteerTurn {
                        session_id: session.session_id,
                        thread_id,
                        run_id: target_run_id,
                        item_id,
                    },
                ));
            } else {
                // Thread became idle before promotion arrived: start the queued run directly
                // so its run ID, single user message, attachments, and model selection are kept.
                if let Some(err) = validate_topic_queued_run_start(
                    tx,
                    &thread,
                    &queued_run,
                    max_mode,
                    caller_session_id,
                    session_active_check,
                )? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id,
                        command_type,
                        error: err,
                    });
                }
                let effective_mode = effective_queued_runtime_mode(
                    tx,
                    &thread,
                    &mut queued_run,
                    max_mode,
                    session_active_check,
                    None,
                )?;
                promote_queued_run_topic_budget(tx, &thread_id, &queued_run, &now)?;
                queued_run.queue_order = None;
                queued_run.runtime_mode = effective_mode;
                thread.status = ThreadStatus::Running;
                thread.active_run_id = Some(run_id.clone());
                thread.latest_run_id = Some(run_id.clone());
                thread.provider_instance_id = effective_selection.instance_id.clone();
                thread.model_selection = effective_selection;
                if effective_mode == thread.runtime_mode
                    || !topic_handoffs::is_topic_handoff_or_reply_run(tx, &thread_id, &run_id)?
                {
                    thread.runtime_mode = effective_mode;
                }
                thread.latest_message_preview = Some(preview_text(&prompt_text));
                thread.last_error = None;
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run: queued_run },
                ));
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id,
                        run_id,
                        prompt: prompt_text,
                    },
                ));
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id,
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunEditQueued {
            command_id,
            thread_id,
            run_id,
            text,
            attachments,
            model_selection,
        } => {
            if text.trim().is_empty() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: "edited queued message text must not be empty".to_owned(),
                });
            }
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if thread.active_run_id.as_ref() == Some(&run_id) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} is already active and cannot be edited"),
                });
            }
            let Some(mut run) = ProjectionStore::get_run(tx, &run_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            };
            if run.thread_id != thread_id || run.status != RunStatus::Queued {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} is not queued"),
                });
            }

            if let Some(new_attachments) = attachments {
                run.attachments = new_attachments;
            }
            if let Some(new_model_selection) = model_selection {
                run.provider_instance_id = new_model_selection.instance_id.clone();
                run.model_selection = new_model_selection;
                run.follows_thread_selection = false;
            }
            let items = ProjectionStore::list_context_items(tx, &thread_id)?;
            let Some(mut user_item) = items.into_iter().find(|item| {
                matches!(
                    item,
                    TurnItem::UserMessage { run_id: Some(rid), .. } if rid == &run_id
                )
            }) else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("no user message item found for queued run {run_id}"),
                });
            };
            let edit_topic = topic_for_thread(tx, &thread)?;
            if let Some(topic) = edit_topic {
                let caller_ceiling = narrow_runtime_mode(max_mode, topic.worker_runtime_ceiling);
                if let Some(ref grant) = run.delegation_grant {
                    if grant.runtime_ceiling.is_above(caller_ceiling)
                        || grant.granted_by_session_id.as_deref() != caller_session_id
                    {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: "cannot edit a queued Topic message owned by a higher-privilege or different session".to_owned(),
                        });
                    }
                } else if run.runtime_mode.is_above(caller_ceiling) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: "cannot edit a queued Topic Worker message whose runtime mode exceeds caller ceiling".to_owned(),
                    });
                }
            }
            if let TurnItem::UserMessage {
                text: item_text,
                attachments: item_attachments,
                ..
            } = &mut user_item
            {
                *item_text = text.clone();
                *item_attachments = run.attachments.clone();
            }

            let mut events = vec![
                thread_event(&thread_id, OrchestrationEvent::RunUpdated { run }),
                thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: user_item },
                ),
            ];
            if thread.latest_run_id.as_ref() == Some(&run_id) {
                thread.latest_message_preview = Some(preview_text(&text));
            }
            thread.updated_at = now;
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RunReorderQueued {
            command_id,
            thread_id,
            run_ids,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_handoff_mutation_lock(&thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }

            let mut queued_runs: Vec<RunRecord> = ProjectionStore::list_runs(tx, &thread_id)?
                .into_iter()
                .filter(|r| {
                    r.status == RunStatus::Queued
                        && thread.active_run_id.as_ref() != Some(&r.id)
                })
                .collect();
            queued_runs.sort_by_key(|r| (r.queue_order.unwrap_or(i64::MAX), r.ordinal));

            let mut by_id: HashMap<RunId, RunRecord> = queued_runs
                .iter()
                .cloned()
                .map(|r| (r.id.clone(), r))
                .collect();
            let mut seen = std::collections::HashSet::new();
            let mut ordered: Vec<RunRecord> = Vec::with_capacity(queued_runs.len());
            for rid in &run_ids {
                if !seen.insert(rid.clone()) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!("duplicate run id {rid} in reorder list"),
                    });
                }
                let Some(run) = by_id.remove(rid) else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!("run {rid} is not a queued follow-up run on thread {thread_id}"),
                    });
                };
                ordered.push(run);
            }
            for run in &queued_runs {
                if !seen.contains(&run.id) {
                    ordered.push(run.clone());
                }
            }
            // The client sends a full permutation, including fixed automatic slots.
            // Compare against the snapshot inside this transaction, including any
            // trailing entries omitted by a partial reorder.
            for (before, after) in queued_runs.iter().zip(&ordered) {
                if before.id != after.id
                    && before.created_by == Actor::Agent
                    && before.creation_source == CreationSource::Server
                    && ProjectionStore::run_input_origin(tx, &thread_id, &before.id)?.1.is_some()
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!("automatic delivery {} cannot be reordered", before.id),
                    });
                }
            }

            let mut events = Vec::new();
            for (idx, mut run) in ordered.into_iter().enumerate() {
                run.queue_order = Some((idx as i64) + 1);
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::RunUpdated { run },
                ));
            }
            thread.updated_at = now;
            events.push(thread_event(
                &thread_id,
                OrchestrationEvent::ThreadUpdated { thread },
            ));

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::RuntimeRequestRespond {
            command_id,
            thread_id,
            request_id,
            decision,
            feedback,
            answers,
            answered_by,
        } => {
            let thread_shell = ProjectionStore::get_thread_shell(tx, &thread_id)?;
            if let Some(ref thread) = thread_shell
                && let Some(err) = check_link_origin_for_thread(fencing_origin, thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut req) = ProjectionStore::get_runtime_request(tx, &request_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} not found"),
                });
            };
            if req.thread_id != thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} does not belong to thread {thread_id}"),
                });
            }
            // Atomic single-consumption guard: concurrent responders fail here.
            if req.status != RequestStatus::Pending {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} is already resolved"),
                });
            }
            // Human approval guard: agents may ONLY answer clarifying UserInput questions,
            // never approve, deny, cancel, or answer high-risk command/file/permission/elicitation requests.
            if answered_by == Actor::Agent && req.kind != RuntimeRequestKind::UserInput {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "agents cannot respond to high-risk runtime request {request_id} ({:?}); human action is required",
                        req.kind
                    ),
                });
            }
            // Enforce caller runtime-mode ceiling against the asking turn's mode (upstream refuseAboveDispatchModeLimit).
            let target_mode = if let Some(ref run_id) = req.run_id
                && let Some(run) = ProjectionStore::get_run(tx, run_id)?
            {
                run.runtime_mode
            } else if let Some(ref thread) = thread_shell {
                thread.runtime_mode
            } else {
                RuntimeMode::ApprovalRequired
            };
            if target_mode.is_above(max_mode) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "cannot respond to runtime request {request_id}: turn runtime mode {} exceeds caller ceiling {}",
                        runtime_mode_label(target_mode),
                        runtime_mode_label(max_mode),
                    ),
                });
            }
            // Persistent/session-wide approvals auto-approve future matching actions across all providers.
            // Until AuthScope::AccessWrite (upstream CanRememberProjectApproval) is threaded into Orchestrator,
            // require full-access matching settings_api::require_path_admin and handoff.rs.
            if let Some(d @ (ApprovalDecision::AcceptForSession | ApprovalDecision::AcceptAlways)) =
                decision
                && max_mode != RuntimeMode::FullAccess
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "cannot grant {} with caller runtime mode ceiling {}; full-access is required",
                        approval_decision_label(d),
                        runtime_mode_label(max_mode),
                    ),
                });
            }
            let new_status = match (decision, answers.is_some()) {
                (
                    Some(
                        ApprovalDecision::Accept
                        | ApprovalDecision::AcceptForSession
                        | ApprovalDecision::AcceptAlways,
                    ),
                    _,
                ) => RequestStatus::Approved,
                (Some(ApprovalDecision::Decline), _) => RequestStatus::Denied,
                (Some(ApprovalDecision::Cancel), _) => RequestStatus::Cancelled,
                (None, true) => RequestStatus::Answered,
                (None, false) => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: "runtime request response requires a decision or answers".to_owned(),
                    });
                }
            };

            let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: "no active provider session for runtime request".to_owned(),
                });
            };
            let persisted_answers = match answers.as_ref() {
                Some(raw) => {
                    let (redacted, had_secret) = redact_secret_answers(&req.questions, raw);
                    if had_secret {
                        let serialized = serde_json::to_string(raw)
                            .context("failed to serialize secret user input answers")?;
                        *secret_answers_out = Some((
                            request_id.clone(),
                            zeroize::Zeroizing::new(serialized),
                        ));
                    }
                    Some(redacted)
                }
                None => None,
            };
            req.status = new_status;
            req.decision = decision;
            req.feedback = feedback.clone();
            req.answers = persisted_answers.clone();
            req.answered_by = Some(answered_by);
            req.resolved_at = Some(now.clone());

            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::RuntimeRequestUpdated {
                    request: req.clone(),
                },
            )];
            // Apply request update now so pending counts below see the resolved status.
            ProjectionStore::upsert_runtime_request(tx, &req)?;

            if let Some(ref item_id) = req.turn_item_id
                && let Some(TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    prompt,
                    reason,
                    questions,
                    created_at,
                    ..
                }) = ProjectionStore::get_turn_item(tx, item_id)?
            {
                let updated_item = TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    status: new_status,
                    prompt,
                    reason,
                    questions,
                    decision,
                    answers: persisted_answers.clone(),
                    created_at,
                    resolved_at: Some(now.clone()),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: updated_item },
                ));
            }

            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? {
                let remaining = ProjectionStore::count_pending_requests(tx, &thread_id)?;
                thread.pending_request_count = remaining;
                if remaining == 0 && thread.status == ThreadStatus::WaitingApproval {
                    thread.status = if thread.active_run_id.is_some() {
                        ThreadStatus::Running
                    } else {
                        ThreadStatus::Idle
                    };
                }
                thread.updated_at = now.clone();
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }

            // Recompute pending approval/question flags on any owning delegated task,
            // attributing by run_id -> delegated_task_id first so reused Worker threads stay exact.
            let owning_task = match req.run_id.as_ref() {
                Some(rid) => ProjectionStore::find_delegated_task_by_child_run_id(tx, rid)?,
                None => None,
            }
            .or(ProjectionStore::find_delegated_task_by_child_thread(
                tx, &thread_id,
            )?);
            if let Some(mut task) = owning_task {
                let pending = ProjectionStore::list_pending_requests(tx, &thread_id)?;
                task.has_pending_question = pending
                    .iter()
                    .any(|r| r.kind == RuntimeRequestKind::UserInput);
                task.has_pending_approval = pending
                    .iter()
                    .any(|r| r.kind != RuntimeRequestKind::UserInput);
                task.updated_at = now.clone();
                let parent_id = task.parent_thread_id.clone();
                cancel_queued_question_wakes(
                    tx,
                    &parent_id,
                    Some(&request_id),
                    None,
                    "delegated question already resolved",
                    &now,
                    &mut events,
                )?;
                events.push(thread_event(
                    &parent_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                ));
            }

            let effects = vec![PendingEffect::new(
                thread_id.clone(),
                OutboxEffect::RespondRuntimeRequest {
                    session_id: session.session_id,
                    thread_id,
                    request_id,
                    decision,
                    feedback,
                    answers: persisted_answers,
                },
            )];

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: req.thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadUserInputDismiss {
            command_id,
            thread_id,
            request_id,
        } => {
            let thread_shell = ProjectionStore::get_thread_shell(tx, &thread_id)?;
            if let Some(ref thread) = thread_shell
                && let Some(err) = check_link_origin_for_thread(fencing_origin, thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut req) = ProjectionStore::get_runtime_request(tx, &request_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} not found"),
                });
            };
            if req.thread_id != thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "runtime request {request_id} does not belong to thread {thread_id}"
                    ),
                });
            }
            if req.status != RequestStatus::Pending {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("runtime request {request_id} is already resolved"),
                });
            }
            if !matches!(
                req.kind,
                RuntimeRequestKind::UserInput | RuntimeRequestKind::McpElicitation
            ) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!(
                        "only user_input and elicitation requests can be dismissed (got {:?})",
                        req.kind
                    ),
                });
            }

            req.status = RequestStatus::Cancelled;
            req.decision = Some(ApprovalDecision::Cancel);
            req.resolved_at = Some(now.clone());

            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::RuntimeRequestUpdated {
                    request: req.clone(),
                },
            )];
            ProjectionStore::upsert_runtime_request(tx, &req)?;

            if let Some(ref item_id) = req.turn_item_id
                && let Some(TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    prompt,
                    reason,
                    questions,
                    answers,
                    created_at,
                    ..
                }) = ProjectionStore::get_turn_item(tx, item_id)?
            {
                let updated_item = TurnItem::RuntimeRequest {
                    id,
                    thread_id: tid,
                    run_id,
                    request_id: rid,
                    kind,
                    status: RequestStatus::Cancelled,
                    prompt,
                    reason,
                    questions,
                    decision: Some(ApprovalDecision::Cancel),
                    answers,
                    created_at,
                    resolved_at: Some(now.clone()),
                };
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::TurnItemUpserted { item: updated_item },
                ));
            }

            if let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? {
                let remaining = ProjectionStore::count_pending_requests(tx, &thread_id)?;
                thread.pending_request_count = remaining;
                if remaining == 0 && thread.status == ThreadStatus::WaitingApproval {
                    thread.status = if thread.active_run_id.is_some() {
                        ThreadStatus::Running
                    } else {
                        ThreadStatus::Idle
                    };
                }
                thread.updated_at = now.clone();
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }

            if let Some(mut task) =
                ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
            {
                let pending = ProjectionStore::list_pending_requests(tx, &thread_id)?;
                task.has_pending_question = pending
                    .iter()
                    .any(|r| r.kind == RuntimeRequestKind::UserInput);
                task.has_pending_approval = pending
                    .iter()
                    .any(|r| r.kind != RuntimeRequestKind::UserInput);
                task.updated_at = now.clone();
                let parent_id = task.parent_thread_id.clone();
                cancel_queued_question_wakes(
                    tx,
                    &parent_id,
                    Some(&request_id),
                    None,
                    "delegated question dismissed",
                    &now,
                    &mut events,
                )?;
                events.push(thread_event(
                    &parent_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                ));
            }

            let mut effects = Vec::new();
            if let Some(session) = ProjectionStore::get_active_provider_session(tx, &thread_id)? {
                effects.push(PendingEffect::new(
                    thread_id.clone(),
                    OutboxEffect::RespondRuntimeRequest {
                        session_id: session.session_id,
                        thread_id,
                        request_id,
                        decision: Some(ApprovalDecision::Cancel),
                        feedback: None,
                        answers: None,
                    },
                ));
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: req.thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::SecretRequestRecord {
            command_id,
            thread_id,
            run_id,
            turn_item_id,
            request_id,
            label,
            reason,
            kind,
            delivery,
            placeholder,
            url,
            fields,
            ttl_seconds,
            status,
            resolved_at,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }

            let existing = ProjectionStore::get_turn_item(tx, &turn_item_id)?;
            let (created_at, is_new) = match existing {
                Some(TurnItem::SecretRequest {
                    thread_id: ref existing_tid,
                    request_id: ref existing_req_id,
                    status: existing_status,
                    created_at: existing_created_at,
                    ..
                }) => {
                    if existing_tid != &thread_id || existing_req_id != &request_id {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!(
                                "secret request item {turn_item_id} does not match thread {thread_id} / request {request_id}"
                            ),
                        });
                    }
                    if existing_status.is_terminal() {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!(
                                "secret request {request_id} is already resolved ({})",
                                existing_status.as_str()
                            ),
                        });
                    }
                    (existing_created_at, false)
                }
                Some(_) => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!("turn item {turn_item_id} is not a secret_request"),
                    });
                }
                None => {
                    if status != SecretRequestStatus::Pending {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: format!("secret request {request_id} not found"),
                        });
                    }
                    if let Some(err) = check_thread_not_archived(&thread)
                        .or_else(|| check_handoff_mutation_lock(&thread))
                    {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: err,
                        });
                    }
                    (now.clone(), true)
                }
            };

            let effective_resolved_at = if status.is_terminal() {
                Some(resolved_at.unwrap_or_else(|| now.clone()))
            } else {
                None
            };

            let item = TurnItem::SecretRequest {
                id: turn_item_id,
                thread_id: thread_id.clone(),
                run_id,
                request_id,
                label,
                reason,
                kind,
                delivery,
                placeholder,
                url,
                fields,
                ttl_seconds,
                status,
                created_at,
                resolved_at: effective_resolved_at,
            };
            ProjectionStore::upsert_turn_item(tx, &item)?;
            let mut events = vec![thread_event(
                &thread_id,
                OrchestrationEvent::TurnItemUpserted { item },
            )];
            if is_new {
                thread.item_count = ProjectionStore::count_turn_items(tx, &thread_id)?;
                thread.updated_at = now;
                events.push(thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                ));
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskCreate {
            command_id,
            task_id,
            parent_thread_id,
            parent_run_id,
            child_thread_id,
            child_run_id,
            title,
            task,
            role,
            model_selection,
            runtime_mode,
            interaction_mode,
            client_request_id,
            isolation,
            workspace_backend,
            wake_policy,
            target_project_id,
            target_thread_id,
            context_policy,
            preset,
            acceptance,
            reviews_task_id,
            from_snapshot,
        } => {
            if let Some(ref req_id) = client_request_id
                && let Some(existing_task) = ProjectionStore::find_delegated_task_by_client_request(
                    tx,
                    &parent_run_id,
                    req_id,
                )?
            {
                let requested_policy = context_policy.unwrap_or(ThreadContextPolicy::Normal);
                let existing_child =
                    ProjectionStore::get_thread_shell(tx, &existing_task.child_thread_id)?;
                let existing_policy = existing_child
                    .as_ref()
                    .map(|t| t.context_policy)
                    .unwrap_or(ThreadContextPolicy::Normal);
                if existing_policy != requested_policy {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "clientRequestId `{req_id}` already exists with contextPolicy `{existing_policy:?}`, conflicting with requested `{requested_policy:?}`"
                        ),
                    });
                }
                if let Some(requested_backend) = workspace_backend {
                    let existing_ws = existing_child
                        .as_ref()
                        .and_then(|t| t.workspace.as_ref());
                    let conflict = match (requested_backend, existing_ws) {
                        (WorkspaceBackendKind::Layerfs, Some(ws)) => {
                            ws.backend != WorkspaceBackendKind::Layerfs
                        }
                        (WorkspaceBackendKind::Layerfs, None) => true,
                        (WorkspaceBackendKind::GitWorktree, Some(ws)) => {
                            ws.backend != WorkspaceBackendKind::GitWorktree
                        }
                        (WorkspaceBackendKind::GitWorktree, None) => false,
                    };
                    if conflict {
                        let existing_backend = existing_ws.map(|w| w.backend);
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: parent_thread_id.to_string(),
                            command_type,
                            error: format!(
                                "clientRequestId `{req_id}` already exists with workspaceBackend `{existing_backend:?}`, conflicting with requested `{requested_backend:?}`"
                            ),
                        });
                    }
                }
                if let Some(ref snap) = from_snapshot {
                    let existing_meta = existing_child
                        .as_ref()
                        .and_then(|t| t.workspace.as_ref())
                        .filter(|w| w.backend == WorkspaceBackendKind::Layerfs)
                        .and_then(|w| w.layerfs.as_ref());
                    let Some(existing_meta) = existing_meta else {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: parent_thread_id.to_string(),
                            command_type,
                            error: format!(
                                "clientRequestId `{req_id}` already exists without a LayerFS snapshot workspace, conflicting with requested fromSnapshot"
                            ),
                        });
                    };
                    let parent_shell = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?;
                    let topic_for_parent =
                        ProjectionStore::get_topic_by_lead_thread_id(tx, &parent_thread_id)?;
                    let effective_pid = existing_child
                        .as_ref()
                        .and_then(|t| t.project_id.clone())
                        .or_else(|| target_project_id.clone());
                    if let (Some(parent_shell), Some(effective_pid)) = (parent_shell, effective_pid) {
                        let explicit_cp_id = snap
                            .checkpoint_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let explicit_commit_id = snap
                            .layerfs_commit_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let has_explicit_ref =
                            explicit_cp_id.is_some() || explicit_commit_id.is_some();
                        if has_explicit_ref {
                            match resolve_from_snapshot_fork(
                                tx,
                                &parent_shell,
                                topic_for_parent.as_ref(),
                                &existing_task.child_thread_id,
                                snap,
                                &effective_pid,
                            ) {
                                Ok((src_binding, at_commit, _)) => {
                                    let src_branch = src_binding
                                        .layerfs
                                        .as_ref()
                                        .map(|m| m.branch.as_str());
                                    if existing_meta.parent_branch.as_deref() != src_branch
                                        || existing_meta.base_layerfs_commit != at_commit
                                    {
                                        return Ok(CommandDecision::Reject {
                                            aggregate_kind: AggregateKind::Thread,
                                            aggregate_id: parent_thread_id.to_string(),
                                            command_type,
                                            error: format!(
                                                "clientRequestId `{req_id}` already exists with a different fromSnapshot source"
                                            ),
                                        });
                                    }
                                }
                                Err(error) => {
                                    return Ok(CommandDecision::Reject {
                                        aggregate_kind: AggregateKind::Thread,
                                        aggregate_id: parent_thread_id.to_string(),
                                        command_type,
                                        error,
                                    });
                                }
                            }
                        } else {
                            // Implicit latest-snapshot retry: validate v2/scope/source branch without
                            // rejecting just because the source thread advanced to a newer commit.
                            let settings = SettingsStore::get_server_settings(tx)?;
                            if settings.orchestrator_mode != OrchestratorMode::V2 {
                                return Ok(CommandDecision::Reject {
                                    aggregate_kind: AggregateKind::Thread,
                                    aggregate_id: parent_thread_id.to_string(),
                                    command_type,
                                    error: "fromSnapshot requires Orchestrator v2 (enable orchestratorMode: 'v2' in Settings)"
                                        .to_owned(),
                                });
                            }
                            let source_thread_id = ThreadId::new(snap.thread_id.as_str().trim());
                            let Some(source) =
                                ProjectionStore::get_thread_shell(tx, &source_thread_id)?
                            else {
                                return Ok(CommandDecision::Reject {
                                    aggregate_kind: AggregateKind::Thread,
                                    aggregate_id: parent_thread_id.to_string(),
                                    command_type,
                                    error: format!("fromSnapshot thread {source_thread_id} not found"),
                                });
                            };
                            let source_project_id =
                                ProjectionStore::resolve_effective_project(tx, &source)?
                                    .map(|p| p.id)
                                    .or_else(|| source.project_id.clone());
                            if source_project_id.as_ref() != Some(&effective_pid) {
                                return Ok(CommandDecision::Reject {
                                    aggregate_kind: AggregateKind::Thread,
                                    aggregate_id: parent_thread_id.to_string(),
                                    command_type,
                                    error: format!(
                                        "fromSnapshot thread {source_thread_id} belongs to a different project"
                                    ),
                                });
                            }
                            let parent_topic_id = topic_for_parent
                                .as_ref()
                                .map(|t| t.id.clone())
                                .or(resolve_thread_topic_id(tx, &parent_shell)?);
                            let source_topic_id = resolve_thread_topic_id(tx, &source)?;
                            let same_scope = match (&parent_topic_id, &source_topic_id) {
                                (Some(p_tid), Some(s_tid)) => p_tid == s_tid,
                                (None, None) => {
                                    source.lineage.root_thread_id
                                        == parent_shell.lineage.root_thread_id
                                }
                                _ => false,
                            };
                            if !same_scope {
                                return Ok(CommandDecision::Reject {
                                    aggregate_kind: AggregateKind::Thread,
                                    aggregate_id: parent_thread_id.to_string(),
                                    command_type,
                                    error: format!(
                                        "fromSnapshot thread {source_thread_id} is outside the caller's Topic or lineage scope"
                                    ),
                                });
                            }
                            let src_branch = source
                                .workspace
                                .as_ref()
                                .filter(|w| w.backend == WorkspaceBackendKind::Layerfs)
                                .and_then(|w| w.layerfs.as_ref())
                                .map(|m| m.branch.as_str())
                                .filter(|s| !s.trim().is_empty());
                            if src_branch.is_none()
                                || existing_meta.parent_branch.as_deref() != src_branch
                            {
                                return Ok(CommandDecision::Reject {
                                    aggregate_kind: AggregateKind::Thread,
                                    aggregate_id: parent_thread_id.to_string(),
                                    command_type,
                                    error: format!(
                                        "clientRequestId `{req_id}` already exists with a different fromSnapshot source"
                                    ),
                                });
                            }
                        }
                    }
                }
                // Already created for this parent_run_id + client_request_id.
                let seq = ProjectionStore::latest_seq(tx)?;
                return Ok(CommandDecision::ReturnExisting {
                    receipt: CommandReceipt {
                        command_id,
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        accepted_at: now,
                        result_sequence: seq,
                        status: CommandReceiptStatus::Accepted,
                        error: None,
                    },
                });
            }

            let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
            else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("parent thread {parent_thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) = check_thread_not_archived(&parent_thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(parent_run) = ProjectionStore::get_run(tx, &parent_run_id)?
                .filter(|run| run.thread_id == parent_thread_id)
            else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("parent run {parent_run_id} not found"),
                });
            };
            if result_reports::is_result_recovery_run(tx, &parent_thread_id, &parent_run_id)? {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: "a re-summarize run only reports existing results and cannot delegate"
                        .to_owned(),
                });
            }
            if topic_asks::is_topic_ask_run(tx, &parent_thread_id, &parent_run_id)? {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: "a read-only cross-Topic ask run cannot delegate Workers".to_owned(),
                });
            }
            if ProjectionStore::get_run(tx, &child_run_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("child run {child_run_id} already exists"),
                });
            }
            if ProjectionStore::get_delegated_task(tx, &task_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} already exists"),
                });
            }
            let setup = match prepare_delegated_acceptance(
                tx,
                &parent_thread_id,
                &parent_run_id,
                &task_id,
                target_thread_id.as_ref(),
                acceptance,
                reviews_task_id,
                context_policy,
                &now,
            )? {
                Ok(setup) => setup,
                Err(error) => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error,
                    });
                }
            };

            let topic_for_lead =
                ProjectionStore::get_topic_by_lead_thread_id(tx, &parent_thread_id)?;

            // Enforce Topic Lead delegation_grant (with live revocation check) vs normal parent narrowing.
            let (effective_mode, child_delegation_grant) = if let Some(ref topic) = topic_for_lead {
                if topic.automation_paused {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "cannot delegate task while Topic {} automation is paused",
                            topic.id
                        ),
                    });
                }
                let Some(grant) = parent_run.delegation_grant.as_ref() else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "Topic Lead run has no active delegation grant".to_owned(),
                    });
                };
                if let Some(caller_sid) = caller_session_id
                    && (grant.granted_by_session_id.as_deref() != Some(caller_sid)
                        || grant.runtime_ceiling.is_above(max_mode))
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "caller session does not match parent run delegation grant".to_owned(),
                    });
                }
                if let Some(ref sid) = grant.granted_by_session_id
                    && is_session_revoked_in_tx(tx, session_active_check, sid)?
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!("delegation grant session `{sid}` has been revoked"),
                    });
                }
                let mut grant_ceiling = narrow_runtime_mode(
                    narrow_runtime_mode(max_mode, grant.runtime_ceiling),
                    topic.worker_runtime_ceiling,
                );
                if let Some(peer_ceiling) = grant.peer_ceiling {
                    grant_ceiling = narrow_runtime_mode(grant_ceiling, peer_ceiling);
                }
                let mode = narrow_runtime_mode(grant_ceiling, runtime_mode);
                let child_grant = cgear_contracts::DelegationGrant {
                    runtime_ceiling: mode,
                    granted_by_session_id: grant.granted_by_session_id.clone(),
                    peer_ceiling: grant.peer_ceiling,
                    topic_revision: Some(topic.revision),
                };
                (mode, Some(child_grant))
            } else {
                // Non-Topic parent: strictly narrow host/caller ceiling -> parent mode -> requested mode.
                let mode = narrow_runtime_mode(
                    narrow_runtime_mode(max_mode, parent_thread.runtime_mode),
                    runtime_mode,
                );
                (mode, None)
            };

            // Filled by `push_delegation_context_event`; kept out of this large frame.
            let mut context_events: Vec<PendingEvent> = Vec::new();
            // Idle Worker follow-up: reuse an existing idle child thread while creating a brand-new
            // DelegatedTask + child_run so completion wakeups, approvals, and grants stay isolated.
            if let Some(existing_child_id) = target_thread_id {
                if from_snapshot.is_some() {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "fromSnapshot requires a fresh Worker thread and cannot reuse targetThreadId"
                            .to_owned(),
                    });
                }
                let Some(mut existing_child) =
                    ProjectionStore::get_thread_shell(tx, &existing_child_id)?
                else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!("target worker thread {existing_child_id} not found"),
                    });
                };
                if existing_child.lineage.parent_thread_id.as_ref() != Some(&parent_thread_id) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "target worker thread {existing_child_id} does not belong to parent {parent_thread_id}"
                        ),
                    });
                }
                if let Some(err) = check_thread_not_archived(&existing_child) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: err,
                    });
                }
                if let Err(error) = validate_layerfs_workspace_request(
                    workspace_backend,
                    isolation,
                    existing_child.workspace.as_ref(),
                ) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error,
                    });
                }
                if context_policy == Some(ThreadContextPolicy::Blind)
                    || existing_child.context_policy == ThreadContextPolicy::Blind
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "blind contextPolicy requires a fresh Worker thread and cannot reuse targetThreadId {existing_child_id}"
                        ),
                    });
                }
                let Some(existing_child_pid) = existing_child.project_id.clone() else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "target thread {existing_child_id} has no projectId and cannot receive delegated work"
                        ),
                    });
                };
                if let Some(ref req_pid) = target_project_id
                    && req_pid != &existing_child_pid
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "targetProjectId {req_pid} conflicts with target worker thread {existing_child_id} project {}",
                            existing_child_pid
                        ),
                    });
                }
                if let Some(ref topic) = topic_for_lead
                    && !topic
                        .projects
                        .iter()
                        .any(|binding| binding.project_id == existing_child_pid)
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "target worker project {} is no longer bound to Topic {}",
                            existing_child_pid, topic.id
                        ),
                    });
                }
                if existing_child.active_run_id.is_some()
                    || matches!(
                        existing_child.status,
                        ThreadStatus::Running | ThreadStatus::WaitingApproval
                    )
                    || ProjectionStore::has_active_delegated_task_for_child_thread(
                        tx,
                        &existing_child_id,
                    )?
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "target worker thread {existing_child_id} is not idle (at most one active delegated task per Worker)"
                        ),
                    });
                }
                let ordinal = ProjectionStore::next_run_ordinal(tx, &existing_child_id)?;
                let child_run = RunRecord {
                    id: child_run_id.clone(),
                    thread_id: existing_child_id.clone(),
                    ordinal,
                    status: RunStatus::Queued,
                    provider_instance_id: model_selection.instance_id.clone(),
                    model_selection: model_selection.clone(),
                    runtime_mode: effective_mode,
                    interaction_mode,
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Mcp,
                    parent_run_id: Some(parent_run_id.clone()),
                    delegated_task_id: Some(task_id.clone()),
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: false,
                    fresh_context: false,
                    output_schema: setup.output_schema.clone(),
                    structured_output: None,
                    delegation_grant: child_delegation_grant,
                };
                let child_prompt_item = TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: existing_child_id.clone(),
                    run_id: Some(child_run_id.clone()),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Mcp,
                    notification: None,
                    sender_thread_id: Some(parent_thread_id.clone()),
                    text: task.clone(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                };
                existing_child.status = ThreadStatus::Running;
                existing_child.active_run_id = Some(child_run_id.clone());
                existing_child.latest_run_id = Some(child_run_id.clone());
                existing_child.provider_instance_id = model_selection.instance_id.clone();
                existing_child.model_selection = model_selection.clone();
                existing_child.runtime_mode = effective_mode;
                existing_child.interaction_mode = interaction_mode;
                existing_child.last_error = None;
                existing_child.latest_message_preview = Some(preview_text(&task));
                existing_child.item_count = existing_child.item_count.saturating_add(1);
                existing_child.updated_at = now.clone();
                if let Some(error) = push_delegation_context_event(
                    tx,
                    &crate::delegation_context::ContextTarget {
                        task_id: &task_id,
                        parent_thread_id: &parent_thread_id,
                        parent_run_id: &parent_run_id,
                        child_thread_id: &existing_child_id,
                        project_id: &existing_child_pid,
                        context_policy: existing_child.context_policy,
                        run_id: Some(&child_run_id),
                    },
                    true,
                    &now,
                    &mut context_events,
                )? {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error,
                    });
                }
                let delegated_task = DelegatedTaskRecord {
                    task_id,
                    parent_thread_id: parent_thread_id.clone(),
                    parent_run_id,
                    child_thread_id: existing_child_id.clone(),
                    child_run_id: Some(child_run_id.clone()),
                    title,
                    role,
                    model_selection,
                    runtime_mode: effective_mode,
                    interaction_mode,
                    work_state: DelegatedTaskWorkState::Working,
                    status: RunStatus::Queued,
                    summary: None,
                    has_pending_question: false,
                    has_pending_approval: false,
                    client_request_id,
                    wake_policy,
                    completion_delivery: None,
                    observed_by_parent_run_id: None,
                    notification_disposed_at: None,
                    acceptance: setup.acceptance.clone(),
                    review_target: setup.review_target.clone(),
                    created_at: now.clone(),
                    updated_at: now,
                    completed_at: None,
                    preset,
                };
                let mut events = vec![
                    thread_event(
                        &existing_child_id,
                        OrchestrationEvent::ThreadUpdated {
                            thread: existing_child,
                        },
                    ),
                    thread_event(
                        &existing_child_id,
                        OrchestrationEvent::RunUpdated { run: child_run },
                    ),
                    thread_event(
                        &existing_child_id,
                        OrchestrationEvent::TurnItemUpserted {
                            item: child_prompt_item,
                        },
                    ),
                    thread_event(
                        &parent_thread_id,
                        OrchestrationEvent::DelegatedTaskUpdated {
                            task: delegated_task,
                        },
                    ),
                ];
                events.append(&mut context_events);
                return Ok(CommandDecision::Commit(CommandCommit {
                    command_id,
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    events,
                    effects: vec![PendingEffect::new(
                        existing_child_id.clone(),
                        OutboxEffect::StartTurn {
                            thread_id: existing_child_id,
                            run_id: child_run_id,
                            prompt: task,
                        },
                    )],
                    notifications: Vec::new(),
                }));
            }

            if ProjectionStore::get_thread_shell(tx, &child_thread_id)?.is_some() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("child thread {child_thread_id} already exists"),
                });
            }

            let resolved_project_id = if let Some(ref topic) = topic_for_lead {
                match resolve_topic_delegation_project(topic, target_project_id.as_ref()) {
                    Ok(pid) => pid,
                    Err(err) => {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: parent_thread_id.to_string(),
                            command_type,
                            error: err,
                        });
                    }
                }
            } else {
                let Some(parent_pid) = parent_thread.project_id.clone() else {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "parent thread has no projectId; bind a project before delegating"
                            .to_owned(),
                    });
                };
                if let Some(ref requested_pid) = target_project_id
                    && requested_pid != &parent_pid
                {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "cross-project delegation is only allowed for Topic Lead threads"
                            .to_owned(),
                    });
                }
                parent_pid
            };

            let target_project = ProjectionStore::get_project_shell(tx, &resolved_project_id)?;
            if topic_for_lead.is_some() && target_project.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("target project {resolved_project_id} not found"),
                });
            }
            if let Some(ref snap) = from_snapshot {
                if isolation == Some(WorkspaceMode::Shared) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "fromSnapshot requires isolated LayerFS workspace mode (cannot use isolation: 'shared')"
                            .to_owned(),
                    });
                }
                if workspace_backend == Some(WorkspaceBackendKind::GitWorktree) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: "fromSnapshot requires LayerFS workspace backend (cannot use workspaceBackend: 'git-worktree')"
                            .to_owned(),
                    });
                }
                if let Err(error) = resolve_from_snapshot_fork(
                    tx,
                    &parent_thread,
                    topic_for_lead.as_ref(),
                    &child_thread_id,
                    snap,
                    &resolved_project_id,
                ) {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error,
                    });
                }
                match prepared_workspace.as_ref() {
                    Some(ws)
                        if ws.backend == WorkspaceBackendKind::Layerfs
                            && ws.mode == WorkspaceMode::Worktree => {}
                    _ => {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: parent_thread_id.to_string(),
                            command_type,
                            error: "workspace_backend_unavailable: fromSnapshot requires LayerFS backend to be available on this host"
                                .to_owned(),
                        });
                    }
                }
            }
            if let Err(error) = validate_layerfs_workspace_request(
                workspace_backend,
                isolation,
                prepared_workspace.as_ref(),
            ) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            let workspace = prepared_workspace.or_else(|| match isolation {
                Some(mode) => Some(WorkspaceBinding {
                    mode,
                    backend: WorkspaceBackendKind::GitWorktree,
                    root_path: target_project
                        .as_ref()
                        .map(|p| p.workspace_root.clone())
                        .unwrap_or_default(),
                    branch: None,
                    base_commit: None,
                    repositories: Vec::new(),
                    layerfs: None,
                }),
                None => {
                    if topic_for_lead.is_some() {
                        target_project.as_ref().map(|p| WorkspaceBinding {
                            mode: WorkspaceMode::Shared,
                            backend: WorkspaceBackendKind::GitWorktree,
                            root_path: p.workspace_root.clone(),
                            branch: None,
                            base_commit: None,
                            repositories: Vec::new(),
                            layerfs: None,
                        })
                    } else {
                        parent_thread.workspace.clone()
                    }
                }
            });
            let child_link_origin = fencing_origin
                .cloned()
                .or_else(|| parent_thread.link_origin.clone())
                .or_else(|| caller_link_origin.cloned());

            if let Some(error) = push_delegation_context_event(
                tx,
                &crate::delegation_context::ContextTarget {
                    task_id: &task_id,
                    parent_thread_id: &parent_thread_id,
                    parent_run_id: &parent_run_id,
                    child_thread_id: &child_thread_id,
                    project_id: &resolved_project_id,
                    context_policy: context_policy.unwrap_or(ThreadContextPolicy::Normal),
                    run_id: Some(&child_run_id),
                },
                false,
                &now,
                &mut context_events,
            )? {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error,
                });
            }
            let child_thread = ThreadShell {
                id: child_thread_id.clone(),
                project_id: Some(resolved_project_id),
                title: title.clone(),
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
                lineage: ThreadLineage {
                    parent_thread_id: Some(parent_thread_id.clone()),
                    relationship_to_parent: Some(ThreadRelationship::Subagent),
                    root_thread_id: parent_thread.lineage.root_thread_id,
                    side_chat_context_thread_id: None,
                },
                forked_from_thread_id: None,
                forked_from_run_id: None,
                status: ThreadStatus::Running,
                active_activity: None,
                active_run_id: Some(child_run_id.clone()),
                latest_run_id: Some(child_run_id.clone()),
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 1,
                last_error: None,
                latest_message_preview: Some(preview_text(&task)),
                created_at: now.clone(),
                updated_at: now.clone(),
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
                workspace,
                link_origin: child_link_origin,
                handoff: None,
                goal: None,
                side_chat: false,
                queue_held: false,
                limit_recovery: None,
                issues: Vec::new(),
                pull_requests: Vec::new(),
                session_epoch: 1,
                attached_topic_id: None,
                context_policy: context_policy.unwrap_or(ThreadContextPolicy::Normal),
            };
            let child_run = RunRecord {
                id: child_run_id.clone(),
                thread_id: child_thread_id.clone(),
                ordinal: 1,
                status: RunStatus::Queued,
                provider_instance_id: model_selection.instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: effective_mode,
                interaction_mode,
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                parent_run_id: Some(parent_run_id.clone()),
                delegated_task_id: Some(task_id.clone()),
                requested_at: now.clone(),
                started_at: None,
                completed_at: None,
                error: None,
                attachments: Vec::new(),
                usage: None,
                queue_order: None,
                follows_thread_selection: false,
                fresh_context: context_policy == Some(ThreadContextPolicy::Blind),
                output_schema: setup.output_schema.clone(),
                structured_output: None,
                delegation_grant: child_delegation_grant,
            };
            let child_prompt_item = TurnItem::UserMessage {
                id: TurnItemId::generate(),
                thread_id: child_thread_id.clone(),
                run_id: Some(child_run_id.clone()),
                created_by: Actor::Agent,
                creation_source: CreationSource::Mcp,
                notification: None,
                sender_thread_id: Some(parent_thread_id.clone()),
                text: task.clone(),
                attachments: Vec::new(),
                created_at: now.clone(),
            };
            let delegated_task = DelegatedTaskRecord {
                task_id,
                parent_thread_id: parent_thread_id.clone(),
                parent_run_id,
                child_thread_id: child_thread_id.clone(),
                child_run_id: Some(child_run_id.clone()),
                title,
                role,
                model_selection,
                runtime_mode: effective_mode,
                interaction_mode,
                work_state: DelegatedTaskWorkState::Working,
                status: RunStatus::Queued,
                summary: None,
                has_pending_question: false,
                has_pending_approval: false,
                client_request_id,
                wake_policy,
                completion_delivery: None,
                observed_by_parent_run_id: None,
                notification_disposed_at: None,
                acceptance: setup.acceptance.clone(),
                review_target: setup.review_target.clone(),
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
                preset,
            };

            // Ordering matters for FK constraints:
            // child_thread -> child_run -> turn_item -> delegated_task -> delegation context.
            let mut events = vec![
                thread_event(
                    &child_thread_id,
                    OrchestrationEvent::ThreadCreated {
                        thread: child_thread,
                    },
                ),
                thread_event(
                    &child_thread_id,
                    OrchestrationEvent::RunUpdated { run: child_run },
                ),
                thread_event(
                    &child_thread_id,
                    OrchestrationEvent::TurnItemUpserted {
                        item: child_prompt_item,
                    },
                ),
                thread_event(
                    &parent_thread_id,
                    OrchestrationEvent::DelegatedTaskUpdated {
                        task: delegated_task,
                    },
                ),
            ];
            if let Some(task) = setup.reviewed_task {
                events.push(thread_event(&parent_thread_id, OrchestrationEvent::DelegatedTaskUpdated { task: *task }));
            }
            events.append(&mut context_events);
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events,
                effects: vec![PendingEffect::new(
                    child_thread_id.clone(),
                    OutboxEffect::StartTurn {
                        thread_id: child_thread_id,
                        run_id: child_run_id,
                        prompt: task,
                    },
                )],
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskCancel {
            command_id,
            parent_thread_id,
            task_id,
            reason,
        } => {
            if let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
                && let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} not found"),
                });
            };
            if task.parent_thread_id != parent_thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} does not belong to thread {parent_thread_id}"),
                });
            }
            if task.status.is_terminal() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} is already terminal"),
                });
            }
            let mut events = Vec::new();
            let mut effects = Vec::new();
            stop_delegated_task(
                tx,
                &mut task,
                reason.as_deref(),
                &now,
                &mut events,
                &mut effects,
            )?;

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskUpdateWakePolicy {
            command_id,
            parent_thread_id,
            task_id,
            wake_policy,
        } => {
            if let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
                && let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} not found"),
                });
            };
            if task.parent_thread_id != parent_thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "delegated task {task_id} does not belong to thread {parent_thread_id}"
                    ),
                });
            }
            let mut notifications = Vec::new();
            let mut effects = Vec::new();
            if task.wake_policy != wake_policy {
                task.wake_policy = wake_policy;
                task.updated_at = now.clone();
            }

            if !ProjectionStore::should_wake_for_result(tx, &task)? {
                ProjectionStore::dismiss_notifications_for_source(
                    tx,
                    &parent_thread_id,
                    "delegated_task",
                    task.task_id.as_str(),
                )?;
            } else if wake_policy == DelegatedWakePolicy::OnComplete
                && task.status != RunStatus::Cancelled
                && task.observed_by_parent_run_id.is_none()
                && matches!(
                    task.work_state,
                    DelegatedTaskWorkState::ResultAvailable | DelegatedTaskWorkState::Failed
                )
                && ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
                    .is_some_and(|parent| parent.archived_at.is_none())
                // Match upstream Orchestrator.ts: only re-plan terminal wake when the spawning
                // parent run is still live; ended parent runs already ran finalization.
                && ProjectionStore::get_run(tx, &task.parent_run_id)?
                    .is_some_and(|parent_run| !parent_run.status.is_terminal())
                && !has_any_delegated_result_notification(
                    tx,
                    &parent_thread_id,
                    &task.task_id,
                )?
            {
                let is_failed = task.work_state == DelegatedTaskWorkState::Failed;
                let mut payload = json!({
                    "taskId": task.task_id,
                    "childThreadId": task.child_thread_id,
                    "status": if is_failed { "failed" } else { "completed" },
                });
                if let Some(ref child_run_id) = task.child_run_id {
                    payload["childRunId"] = json!(child_run_id);
                }
                if is_failed {
                    payload["error"] = json!(task.summary);
                } else {
                    payload["summary"] = json!(task.summary);
                }
                notifications.push(NotificationMailboxEntry {
                    id: format!("ntf_{}", Uuid::new_v4()),
                    thread_id: parent_thread_id.clone(),
                    source_kind: "delegated_task".to_owned(),
                    source_id: task.task_id.to_string(),
                    payload_json: payload.to_string(),
                    status: "pending".to_owned(),
                    created_at: now.clone(),
                    delivered_at: None,
                });
                effects.push(build_delegated_delivery_effect(tx, &task, &now)?);
            }

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &parent_thread_id,
                    OrchestrationEvent::DelegatedTaskUpdated { task },
                )],
                effects,
                notifications,
            }))
        }
        OrchestrationCommand::DelegatedTaskDisposeNotification {
            command_id,
            parent_thread_id,
            task_id,
        } => {
            if let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
                && let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} not found"),
                });
            };
            if task.parent_thread_id != parent_thread_id {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: format!(
                        "delegated task {task_id} does not belong to thread {parent_thread_id}"
                    ),
                });
            }
            let mut events = Vec::new();
            if withdraw_waiting_completion(tx, &task, &now, &mut events)? {
                task.observed_by_parent_run_id = None;
            }
            let mut changed = false;
            if task.notification_disposed_at.is_none() {
                task.completion_delivery = Some(CompletionDelivery::Disposed);
                task.notification_disposed_at = Some(now.clone());
                changed = true;
            }
            if task.work_state == DelegatedTaskWorkState::ResultAvailable {
                task.work_state = DelegatedTaskWorkState::Completed;
                changed = true;
            }
            if changed {
                task.updated_at = now;
            }
            ProjectionStore::dismiss_notifications_for_source(
                tx,
                &parent_thread_id,
                "delegated_task",
                task.task_id.as_str(),
            )?;
            result_reports::dismiss_pending(tx, &task.task_id)?;
            events.push(thread_event(&parent_thread_id,
                OrchestrationEvent::DelegatedTaskUpdated { task }));
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::LeadResummarize { .. } => {
            anyhow::bail!("leadResummarize must be planned by plan_command")
        }
        OrchestrationCommand::DelegatedTaskAcknowledgeCompletion {
            command_id,
            task_id,
        } => {
            let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: task_id.to_string(),
                    command_type,
                    error: format!("delegated task {task_id} not found"),
                });
            };
            let parent_thread_id = task.parent_thread_id.clone();
            if let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
                && let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread)
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: parent_thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let mut events = Vec::new();
            match task.completion_delivery.clone() {
                Some(CompletionDelivery::Delivered { run_id }) => {
                    task.completion_delivery = Some(CompletionDelivery::Acknowledged {
                        observed_by_run_id: Some(run_id.clone()),
                    });
                    if task.work_state == DelegatedTaskWorkState::ResultAvailable {
                        task.work_state = DelegatedTaskWorkState::Completed;
                    }
                    if task.observed_by_parent_run_id.is_none() {
                        task.observed_by_parent_run_id = Some(run_id);
                    }
                    task.updated_at = now;
                    ProjectionStore::dismiss_notifications_for_source(
                        tx,
                        &parent_thread_id,
                        "delegated_task",
                        task.task_id.as_str(),
                    )?;
                    events.push(thread_event(
                        &parent_thread_id,
                        OrchestrationEvent::DelegatedTaskUpdated { task },
                    ));
                }
                Some(CompletionDelivery::Acknowledged { .. }) => {}
                other => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: parent_thread_id.to_string(),
                        command_type,
                        error: format!(
                            "delegated task {task_id} completion is not delivered (state: {other:?})"
                        ),
                    });
                }
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: parent_thread_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::DelegatedTaskRecordAcceptance {
            command_id,
            task_id,
            child_run_id,
            revision,
            state,
            actor,
            actor_thread_id,
            note,
        } => decide_record_acceptance(
            tx,
            fencing_origin,
            command_id,
            command_type,
            task_id,
            child_run_id,
            revision,
            state,
            actor,
            actor_thread_id,
            note,
            now,
        ),
        OrchestrationCommand::ThreadGoalUpdate {
            command_id,
            thread_id,
            action,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            match action {
                ThreadGoalAction::Set { objective } => {
                    let objective = objective.trim().to_owned();
                    if objective.is_empty() {
                        return Ok(CommandDecision::Reject {
                            aggregate_kind: AggregateKind::Thread,
                            aggregate_id: thread_id.to_string(),
                            command_type,
                            error: "goal objective must not be empty".to_owned(),
                        });
                    }
                    thread.goal = Some(ThreadGoal {
                        objective,
                        status: ThreadGoalStatus::Active,
                        iterations: 0,
                        updated_at: now.clone(),
                    });
                }
                ThreadGoalAction::Pause => {
                    if let Some(goal) = thread.goal.as_mut() {
                        goal.status = ThreadGoalStatus::Paused;
                        goal.updated_at = now.clone();
                    }
                }
                ThreadGoalAction::Resume => {
                    if let Some(goal) = thread.goal.as_mut() {
                        goal.status = ThreadGoalStatus::Active;
                        goal.updated_at = now.clone();
                    }
                }
                ThreadGoalAction::Clear => {
                    thread.goal = None;
                }
            }
            thread.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events: vec![thread_event(
                    &thread_id,
                    OrchestrationEvent::ThreadUpdated { thread },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::ThreadCompact {
            command_id,
            thread_id,
            summary,
        } => {
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if let Some(err) =
                compaction_blocker_reason(tx, &thread, CompactionTrigger::Manual)?
            {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            let (events, effects) =
                apply_compaction(tx, &mut thread, summary.as_deref(), &now)?;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::CheckpointRollback {
            command_id,
            thread_id,
            run_id,
        } => {
            let Some(thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} not found"),
                });
            };
            if let Some(err) = check_link_origin_for_thread(fencing_origin, &thread) {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: err,
                });
            }
            if thread.link_origin.as_ref().is_some_and(|o| o.fenced) {
                anyhow::bail!("{HANDOFF_STILL_FENCED}");
            }
            let has_active_run = thread.active_run_id.is_some()
                || ProjectionStore::list_runs(tx, &thread_id)?
                    .iter()
                    .any(|r| r.status.is_active());
            if has_active_run {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("thread {thread_id} has an active run; cannot roll back checkpoint"),
                });
            }
            if ProjectionStore::get_run(tx, &run_id)?.is_none() {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("run {run_id} not found"),
                });
            }
            let checkpoints = ProjectionStore::list_checkpoints(tx, &thread_id)?;
            let Some(cp) = checkpoints.iter().rev().find(|cp| cp.run_id == run_id) else {
                return Ok(CommandDecision::Reject {
                    aggregate_kind: AggregateKind::Thread,
                    aggregate_id: thread_id.to_string(),
                    command_type,
                    error: format!("no checkpoint found for run {run_id}"),
                });
            };
            match cp.status {
                CheckpointStatus::Captured => {}
                CheckpointStatus::Pending => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!("checkpoint for run {run_id} is still pending"),
                    });
                }
                CheckpointStatus::Failed => {
                    return Ok(CommandDecision::Reject {
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: thread_id.to_string(),
                        command_type,
                        error: format!(
                            "checkpoint for run {run_id} failed: {}",
                            cp.error.as_deref().unwrap_or("unknown error")
                        ),
                    });
                }
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Thread,
                aggregate_id: thread.id.to_string(),
                command_type,
                events: Vec::new(),
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicBroadcastMessage {
            command_id,
            topic_id,
            run_id,
            text,
            queue_if_running,
            attachments,
        } => plan_topic_broadcast_message(
            tx,
            command_id,
            topic_id,
            run_id,
            text,
            queue_if_running,
            attachments,
            max_mode,
            fencing_origin,
            caller_session_id,
            now,
        ),
        cmd @ (OrchestrationCommand::TopicCreate { .. }
        | OrchestrationCommand::TopicUpdate { .. }
        | OrchestrationCommand::TopicArchive { .. }
        | OrchestrationCommand::TopicBriefUpdate { .. }
        | OrchestrationCommand::TopicLinkProject { .. }
        | OrchestrationCommand::TopicUnlinkProject { .. }
        | OrchestrationCommand::TopicMemoryUpsert { .. }
        | OrchestrationCommand::TopicMemorySupersede { .. }
        | OrchestrationCommand::TopicMemoryRestore { .. }
        | OrchestrationCommand::TopicMemoryCandidatePropose { .. }
        | OrchestrationCommand::TopicMemoryCandidateConfirm { .. }
        | OrchestrationCommand::TopicMemoryCandidateDiscard { .. }
        | OrchestrationCommand::TopicAttachThread { .. }
        | OrchestrationCommand::TopicDetachThread { .. }
        | OrchestrationCommand::TopicLeadRolloverSession { .. }) => {
            let resume_topic_id = match &cmd {
                OrchestrationCommand::TopicUpdate {
                    topic_id,
                    automation_paused: Some(false),
                    ..
                } => ProjectionStore::get_topic_shell(tx, topic_id)?
                    .filter(|t| t.automation_paused)
                    .map(|t| (t.id, t.lead_thread_id)),
                _ => None,
            };
            let mut decision = crate::topic_commands::build_topic_command(
                tx,
                cmd,
                fencing_origin,
                max_mode,
                session_active_check,
                now.clone(),
            )?;
            if let (Some((_tid, lead_thread_id)), CommandDecision::Commit(commit)) =
                (resume_topic_id, &mut decision)
            {
                let resumed_topic = commit.events.iter().find_map(|ev| match &ev.event {
                    OrchestrationEvent::TopicUpdated { topic }
                        if !topic.automation_paused
                            && topic.status == cgear_contracts::TopicStatus::Active =>
                    {
                        Some(topic.clone())
                    }
                    _ => None,
                });
                if let Some(ref topic) = resumed_topic {
                    // Promote eligible queued runs on BOTH the Lead thread and any Topic Worker
                    // threads (including threads that were requeued during pause or settled in Error).
                    let mut candidate_thread_ids = vec![lead_thread_id.clone()];
                    {
                        let mut stmt = tx.prepare(
                            "SELECT id FROM threads
                             WHERE archived_at IS NULL
                               AND side_chat = 0
                               AND id != ?1
                               AND (parent_thread_id = ?1 OR attached_topic_id = ?2)",
                        )?;
                        let worker_ids = stmt
                            .query_map(
                                params![lead_thread_id.as_str(), topic.id.as_str()],
                                |row| row.get::<_, String>(0),
                            )?
                            .collect::<rusqlite::Result<Vec<_>>>()?;
                        for wid in worker_ids {
                            candidate_thread_ids.push(ThreadId::new(wid));
                        }
                    }
                    for cand_tid in candidate_thread_ids {
                        let Some(mut cand_thread) =
                            ProjectionStore::get_thread_shell(tx, &cand_tid)?
                        else {
                            continue;
                        };
                        if cand_thread.archived_at.is_some()
                            || cand_thread.queue_held
                            || cand_thread.active_run_id.is_some()
                            || !matches!(
                                cand_thread.status,
                                ThreadStatus::Idle
                                    | ThreadStatus::Error
                                    | ThreadStatus::Interrupted
                            )
                        {
                            continue;
                        }
                        let Some(mut next_run) = find_next_queued_run(tx, &cand_tid)? else {
                            continue;
                        };
                        if validate_topic_queued_run_start_inner(
                            tx,
                            &cand_thread,
                            &next_run,
                            max_mode,
                            None,
                            session_active_check,
                            true,
                        )?
                        .is_some()
                        {
                            continue;
                        }
                        let Some(prompt) =
                            latest_user_prompt_for_run(tx, &cand_tid, &next_run.id)?
                        else {
                            continue;
                        };
                        if cand_tid == lead_thread_id {
                            if next_run.created_by == Actor::Agent
                                && !topic_asks::is_budget_exempt_topic_ask_run(
                                    tx,
                                    &cand_tid,
                                    &next_run.id,
                                )?
                                && !topic_handoffs::is_budget_exempt_topic_handoff_run(
                                    tx,
                                    &cand_tid,
                                    &next_run.id,
                                )?
                            {
                                let _ = try_consume_topic_auto_turn_budget(
                                    tx,
                                    topic,
                                    &now,
                                    &mut commit.events,
                                )?;
                            } else if next_run.created_by == Actor::User {
                                consume_topic_broadcast_lead_run_on_promote(
                                    tx,
                                    &cand_tid,
                                    &next_run,
                                    Some(topic),
                                    &now,
                                )?;
                            }
                        }
                        topic_asks::mark_target_run_started_tx(tx, &next_run.id, &now)?;
                        let effective_selection =
                            queued_run_model_selection(&cand_thread, &next_run);
                        let effective_mode = effective_queued_runtime_mode(
                            tx,
                            &cand_thread,
                            &mut next_run,
                            max_mode,
                            session_active_check,
                            Some(topic),
                        )?;
                        next_run.provider_instance_id = effective_selection.instance_id.clone();
                        next_run.model_selection = effective_selection.clone();
                        next_run.queue_order = None;
                        next_run.runtime_mode = effective_mode;
                        cand_thread.active_run_id = Some(next_run.id.clone());
                        cand_thread.latest_run_id = Some(next_run.id.clone());
                        cand_thread.provider_instance_id =
                            effective_selection.instance_id.clone();
                        cand_thread.model_selection = effective_selection;
                        if effective_mode == cand_thread.runtime_mode
                            || !topic_handoffs::is_topic_handoff_or_reply_run(
                                tx,
                                &cand_tid,
                                &next_run.id,
                            )?
                        {
                            cand_thread.runtime_mode = effective_mode;
                        }
                        cand_thread.status = ThreadStatus::Running;
                        cand_thread.last_error = None;
                        cand_thread.updated_at = now.clone();
                        commit.events.push(thread_event(
                            &cand_tid,
                            OrchestrationEvent::RunUpdated {
                                run: next_run.clone(),
                            },
                        ));
                        commit.events.push(thread_event(
                            &cand_tid,
                            OrchestrationEvent::ThreadUpdated {
                                thread: cand_thread,
                            },
                        ));
                        commit.effects.push(PendingEffect::new(
                            cand_tid.clone(),
                            OutboxEffect::StartTurn {
                                thread_id: cand_tid,
                                run_id: next_run.id,
                                prompt,
                            },
                        ));
                    }
                }
            }
            Ok(decision)
        }
    }
}

fn find_active_delegated_notification(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    task_id: &DelegatedTaskId,
) -> Result<Option<NotificationMailboxEntry>> {
    tx.query_row(
        "SELECT id, thread_id, source_kind, source_id, payload_json, status, created_at, delivered_at
         FROM notification_mailbox
         WHERE thread_id = ?1 AND source_kind = 'delegated_task' AND source_id = ?2
           AND status IN ('pending', 'claimed')
         ORDER BY created_at ASC, rowid ASC LIMIT 1",
        params![parent_thread_id.as_str(), task_id.as_str()],
        |row| {
            let id: String = row.get(0)?;
            let thread_id: String = row.get(1)?;
            let source_kind: String = row.get(2)?;
            let source_id: String = row.get(3)?;
            let payload_json: String = row.get(4)?;
            let status: String = row.get(5)?;
            let created_at: String = row.get(6)?;
            let delivered_at: Option<String> = row.get(7)?;
            Ok(NotificationMailboxEntry {
                id,
                thread_id: ThreadId::new(thread_id),
                source_kind,
                source_id,
                payload_json,
                status,
                created_at: IsoDateTime::new(created_at),
                delivered_at: delivered_at.map(IsoDateTime::new),
            })
        },
    )
    .optional()
    .context("failed to query active delegated notification")
}

fn dismiss_notification_by_id(tx: &Transaction<'_>, id: &str) -> Result<()> {
    tx.execute(
        "UPDATE notification_mailbox SET status = 'dismissed'
         WHERE id = ?1 AND status IN ('pending', 'claimed')",
        [id],
    )?;
    Ok(())
}

fn release_claimed_notification(tx: &Transaction<'_>, id: &str) -> Result<()> {
    tx.execute(
        "UPDATE notification_mailbox SET status = 'pending'
         WHERE id = ?1 AND status = 'claimed'",
        [id],
    )?;
    Ok(())
}

fn has_delegated_result_notification(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    task_id: &DelegatedTaskId,
    child_run_id: &RunId,
) -> Result<bool> {
    tx.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM notification_mailbox
            WHERE thread_id = ?1 AND source_kind = 'delegated_task' AND source_id = ?2
              AND (
                  status IN ('pending', 'claimed')
                  OR (
                      status = 'delivered'
                      AND json_extract(payload_json, '$.childRunId') = ?3
                  )
              )
         )",
        params![
            parent_thread_id.as_str(),
            task_id.as_str(),
            child_run_id.as_str(),
        ],
        |row| row.get(0),
    )
    .context("failed to check delegated result notification")
}

fn has_any_delegated_result_notification(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    task_id: &DelegatedTaskId,
) -> Result<bool> {
    tx.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM notification_mailbox
            WHERE thread_id = ?1 AND source_kind = 'delegated_task' AND source_id = ?2
              AND status IN ('pending', 'claimed', 'delivered')
         )",
        params![parent_thread_id.as_str(), task_id.as_str()],
        |row| row.get(0),
    )
    .context("failed to check existing delegated result notification")
}

fn stop_delegated_task(
    tx: &Transaction<'_>,
    task: &mut DelegatedTaskRecord,
    reason: Option<&str>,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
    effects: &mut Vec<PendingEffect>,
) -> Result<()> {
    if let Some(ref child_run_id) = task.child_run_id
        && let Some(mut child_run) = ProjectionStore::get_run(tx, child_run_id)?
        && child_run.status.is_active()
    {
        let was_running = child_run.status == RunStatus::Running;
        child_run.status = if was_running {
            RunStatus::Interrupted
        } else {
            RunStatus::Cancelled
        };
        child_run.completed_at = Some(now.clone());
        child_run.error = reason.map(ToOwned::to_owned);
        events.push(thread_event(
            &task.child_thread_id,
            OrchestrationEvent::RunUpdated { run: child_run },
        ));
        if was_running
            && let Some(session) =
                ProjectionStore::get_active_provider_session(tx, &task.child_thread_id)?
        {
            effects.push(PendingEffect::new(
                task.child_thread_id.clone(),
                OutboxEffect::InterruptTurn {
                    session_id: session.session_id,
                    thread_id: task.child_thread_id.clone(),
                    run_id: child_run_id.clone(),
                },
            ));
        }
    }
    if let Some(mut child_thread) = ProjectionStore::get_thread_shell(tx, &task.child_thread_id)? {
        child_thread.active_run_id = None;
        child_thread.status = ThreadStatus::Interrupted;
        child_thread.updated_at = now.clone();
        events.push(thread_event(
            &task.child_thread_id,
            OrchestrationEvent::ThreadUpdated {
                thread: child_thread,
            },
        ));
        ProjectionStore::delete_restart_recovery_state(tx, &task.child_thread_id)?;
    }
    task.status = RunStatus::Cancelled;
    task.work_state = DelegatedTaskWorkState::Cancelled;
    task.summary = reason.map(ToOwned::to_owned);
    task.has_pending_approval = false;
    task.has_pending_question = false;
    task.updated_at = now.clone();
    task.completed_at = Some(now.clone());
    release_coalesced_delegated_deliveries_if_cohort_settled(
        tx,
        &task.parent_thread_id,
        &task.parent_run_id,
        &task.task_id,
        now,
    )?;
    cancel_queued_question_wakes(
        tx,
        &task.parent_thread_id,
        None,
        Some(&task.task_id),
        "delegated task cancelled",
        now,
        events,
    )?;
    events.push(thread_event(
        &task.parent_thread_id,
        OrchestrationEvent::DelegatedTaskUpdated { task: task.clone() },
    ));
    Ok(())
}

/// Cancels queued, unstarted parent question-wake runs for a resolved child request
/// or terminated delegated task, and dismisses any undelivered mailbox entries for them.
fn cancel_queued_question_wakes(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    request_id: Option<&cgear_contracts::RequestId>,
    task_id: Option<&DelegatedTaskId>,
    reason: &str,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<usize> {
    if request_id.is_none() && task_id.is_none() {
        return Ok(0);
    }
    if let Some(req_id) = request_id {
        ProjectionStore::dismiss_notifications_for_source(
            tx,
            parent_thread_id,
            "delegated_question",
            req_id.as_str(),
        )?;
    }
    if let Some(tid) = task_id {
        tx.execute(
            "UPDATE notification_mailbox SET status = 'dismissed'
             WHERE thread_id = ?1 AND source_kind = 'delegated_question'
               AND status IN ('pending', 'claimed')
               AND json_extract(payload_json, '$.taskId') = ?2",
            params![parent_thread_id.as_str(), tid.as_str()],
        )?;
    }
    let active_run_id = ProjectionStore::get_thread_shell(tx, parent_thread_id)?
        .and_then(|t| t.active_run_id);
    let run_ids: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT r.id FROM runs r
             JOIN turn_items i ON i.run_id = r.id AND i.thread_id = r.thread_id
             WHERE r.thread_id = ?1
               AND r.status = 'queued'
               AND r.started_at IS NULL
               AND r.id IS NOT ?2
               AND r.created_by = 'agent'
               AND r.creation_source = 'server'
               AND i.item_type = 'user_message'
               AND json_extract(i.payload_json, '$.notification.kind') = 'delegated_question'
               AND (?3 IS NULL OR json_extract(i.payload_json, '$.notification.requestId') = ?3)
               AND (?4 IS NULL OR json_extract(i.payload_json, '$.notification.taskId') = ?4)
               AND NOT EXISTS (
                 SELECT 1 FROM effect_outbox e
                 WHERE e.thread_id = r.thread_id
                   AND e.effect_type = 'startTurn'
                   AND e.status != 'failed'
                   AND json_extract(e.payload_json, '$.runId') = r.id
               )",
        )?;
        stmt.query_map(
            params![
                parent_thread_id.as_str(),
                active_run_id.as_ref().map(RunId::as_str),
                request_id.map(cgear_contracts::RequestId::as_str),
                task_id.map(DelegatedTaskId::as_str),
            ],
            |row| row.get(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut cancelled = 0usize;
    for raw_id in run_ids {
        let rid = RunId::new(raw_id);
        let Some(mut run) = ProjectionStore::get_run(tx, &rid)? else {
            continue;
        };
        if run.status != RunStatus::Queued || run.started_at.is_some() {
            continue;
        }
        run.status = RunStatus::Cancelled;
        run.completed_at = Some(now.clone());
        run.queue_order = None;
        run.error = Some(reason.to_owned());
        events.push(thread_event(
            parent_thread_id,
            OrchestrationEvent::RunUpdated { run },
        ));
        cancelled += 1;
    }
    Ok(cancelled)
}

fn queued_run_model_selection(thread: &ThreadShell, run: &RunRecord) -> ModelSelection {
    if run.follows_thread_selection {
        thread.model_selection.clone()
    } else {
        run.model_selection.clone()
    }
}

fn effective_queued_runtime_mode(
    tx: &Transaction<'_>,
    thread: &ThreadShell,
    queued_run: &mut RunRecord,
    max_mode: RuntimeMode,
    session_active_check: Option<&SessionActiveCheck>,
    topic_override: Option<&cgear_contracts::TopicShell>,
) -> Result<RuntimeMode> {
    let mut ceiling = narrow_runtime_mode(max_mode, thread.runtime_mode);
    let is_handoff = topic_handoffs::is_topic_handoff_run(tx, &thread.id, &queued_run.id)?;
    let is_reply = !is_handoff
        && topic_handoffs::is_topic_handoff_reply_run(tx, &thread.id, &queued_run.id)?;
    if let Some(ref parent_id) = thread.lineage.parent_thread_id {
        if !thread.side_chat {
            let parent_topic = match topic_override {
                Some(t) if &t.lead_thread_id == parent_id => Some(t.clone()),
                _ => ProjectionStore::get_topic_by_lead_thread_id(tx, parent_id)?,
            };
            if let Some(topic) = parent_topic {
                ceiling = narrow_runtime_mode(ceiling, topic.worker_runtime_ceiling);
            } else if let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)? {
                ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
            }
        } else if let Some(parent) = ProjectionStore::get_thread_shell(tx, parent_id)? {
            ceiling = narrow_runtime_mode(ceiling, parent.runtime_mode);
        }
    }
    if is_handoff || is_reply {
        let resolved_topic = match topic_override {
            Some(t)
                if t.lead_thread_id == thread.id
                    || (!thread.side_chat
                        && thread.lineage.parent_thread_id.as_ref()
                            == Some(&t.lead_thread_id)) =>
            {
                Some(t.clone())
            }
            _ => topic_for_thread(tx, thread)?,
        };
        if let Some(topic) = resolved_topic {
            ceiling = narrow_runtime_mode(ceiling, topic.worker_runtime_ceiling);
            if is_reply {
                let (reply_mode, reply_grant) = resolve_handoff_reply_authority_tx(
                    tx,
                    queued_run.parent_run_id.as_ref(),
                    &topic,
                    thread.runtime_mode,
                    max_mode,
                    session_active_check,
                )?;
                ceiling = narrow_runtime_mode(ceiling, reply_mode);
                queued_run.delegation_grant =
                    match (queued_run.delegation_grant.take(), reply_grant) {
                        (Some(mut existing), Some(origin)) => {
                            existing.runtime_ceiling = narrow_runtime_mode(
                                existing.runtime_ceiling,
                                origin.runtime_ceiling,
                            );
                            existing.runtime_ceiling = narrow_runtime_mode(
                                existing.runtime_ceiling,
                                topic.worker_runtime_ceiling,
                            );
                            existing.topic_revision = Some(topic.revision);
                            if let Some(p) = origin.peer_ceiling {
                                existing.peer_ceiling = Some(match existing.peer_ceiling {
                                    Some(ep) => narrow_runtime_mode(ep, p),
                                    None => p,
                                });
                            }
                            Some(existing)
                        }
                        _ => None,
                    };
            } else if let Some(ref mut grant) = queued_run.delegation_grant {
                if let Some(ref sid) = grant.granted_by_session_id
                    && is_session_revoked_in_tx(tx, session_active_check, sid)?
                {
                    queued_run.delegation_grant = None;
                    ceiling = narrow_runtime_mode(ceiling, RuntimeMode::ApprovalRequired);
                } else {
                    grant.runtime_ceiling = renarrow_grant_ceiling_in_tx(
                        tx,
                        grant,
                        max_mode,
                        topic.worker_runtime_ceiling,
                        None,
                    )?;
                    grant.topic_revision = Some(topic.revision);
                }
            }
        }
        if queued_run.delegation_grant.is_none() {
            ceiling = narrow_runtime_mode(ceiling, RuntimeMode::ApprovalRequired);
        }
    }
    if let Some(ref grant) = queued_run.delegation_grant {
        ceiling = narrow_runtime_mode(ceiling, grant.runtime_ceiling);
    }
    Ok(narrow_runtime_mode(ceiling, queued_run.runtime_mode))
}

fn resolve_topic_delegation_project(
    topic: &cgear_contracts::TopicShell,
    requested: Option<&ProjectId>,
) -> std::result::Result<ProjectId, String> {
    if let Some(pid) = requested {
        if topic.projects.iter().any(|b| &b.project_id == pid) {
            return Ok(pid.clone());
        }
        return Err(format!(
            "project {pid} is not bound to Topic {}",
            topic.id
        ));
    }
    if topic.projects.len() == 1 {
        return Ok(topic.projects[0].project_id.clone());
    }
    if let Some(primary) = topic.projects.iter().find(|b| b.is_primary) {
        return Ok(primary.project_id.clone());
    }
    if topic.projects.is_empty() {
        Err(format!(
            "Topic {} has no bound user project; link a project before delegating",
            topic.id
        ))
    } else {
        Err(format!(
            "Topic {} has multiple bound projects without a primary project; pass explicit `projectId`",
            topic.id
        ))
    }
}

fn is_session_revoked_in_conn(
    conn: &Connection,
    check: Option<&SessionActiveCheck>,
    session_id: &str,
) -> Result<bool> {
    if let Some(is_active) = check {
        return Ok(!is_active(session_id));
    }
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT expires_at, revoked_at FROM auth_sessions WHERE session_id = ?1",
            [session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()
        .context("failed to check delegation grant session status")?;
    // Fail closed when a delegation grant names a session ID that does not exist in auth_sessions.
    let Some((expires_at, revoked_at)) = row else {
        return Ok(true);
    };
    if revoked_at.is_some() {
        return Ok(true);
    }
    let now = IsoDateTime::now();
    // Fail closed if either timestamp fails RFC3339 parsing.
    let (Ok(exp), Ok(cur)) = (
        chrono::DateTime::parse_from_rfc3339(&expires_at),
        chrono::DateTime::parse_from_rfc3339(now.as_str()),
    ) else {
        return Ok(true);
    };
    Ok(exp <= cur)
}

fn topic_for_thread(
    tx: &Transaction<'_>,
    thread: &ThreadShell,
) -> Result<Option<cgear_contracts::TopicShell>> {
    if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(tx, &thread.id)? {
        return Ok(Some(topic));
    }
    if !thread.side_chat
        && let Some(ref pid) = thread.lineage.parent_thread_id
    {
        return ProjectionStore::get_topic_by_lead_thread_id(tx, pid);
    }
    Ok(None)
}

fn validate_topic_queued_run_start(
    tx: &Transaction<'_>,
    thread: &ThreadShell,
    queued_run: &RunRecord,
    max_mode: RuntimeMode,
    caller_session_id: Option<&str>,
    session_active_check: Option<&SessionActiveCheck>,
) -> Result<Option<String>> {
    validate_topic_queued_run_start_inner(
        tx,
        thread,
        queued_run,
        max_mode,
        caller_session_id,
        session_active_check,
        false,
    )
}

fn validate_topic_queued_run_start_inner(
    tx: &Transaction<'_>,
    thread: &ThreadShell,
    queued_run: &RunRecord,
    max_mode: RuntimeMode,
    caller_session_id: Option<&str>,
    session_active_check: Option<&SessionActiveCheck>,
    ignore_paused: bool,
) -> Result<Option<String>> {
    let Some(topic) = topic_for_thread(tx, thread)? else {
        return Ok(None);
    };
    if !ignore_paused && topic.automation_paused && queued_run.created_by == Actor::Agent {
        return Ok(Some(format!(
            "cannot start queued automatic run while Topic {} automation is paused",
            topic.id
        )));
    }
    if thread.id != topic.lead_thread_id
        && match thread.project_id.as_ref() {
            Some(pid) => !topic.projects.iter().any(|b| &b.project_id == pid),
            None => true,
        }
    {
        return Ok(Some(format!(
            "cannot start queued run: worker project {:?} is no longer bound to Topic {}",
            thread.project_id, topic.id
        )));
    }
    if let Some(ref grant) = queued_run.delegation_grant {
        let caller_ceiling = narrow_runtime_mode(max_mode, topic.worker_runtime_ceiling);
        if let Some(caller_sid) = caller_session_id
            && (grant.granted_by_session_id.as_deref() != Some(caller_sid)
                || grant.runtime_ceiling.is_above(caller_ceiling))
        {
            return Ok(Some(
                "cannot start queued Topic run from a lower-privilege or different session"
                    .to_owned(),
            ));
        }
        if let Some(ref sid) = grant.granted_by_session_id
            && is_session_revoked_in_tx(tx, session_active_check, sid)?
        {
            return Ok(Some(format!(
                "delegation grant session `{sid}` has been revoked"
            )));
        }
    }
    Ok(None)
}

fn renarrow_grant_ceiling_in_tx(
    tx: &Transaction<'_>,
    grant: &cgear_contracts::DelegationGrant,
    max_mode: RuntimeMode,
    topic_worker_ceiling: RuntimeMode,
    thread_mode_cap: Option<RuntimeMode>,
) -> Result<RuntimeMode> {
    let mut ceiling = narrow_runtime_mode(
        narrow_runtime_mode(max_mode, grant.runtime_ceiling),
        topic_worker_ceiling,
    );
    if let Some(ref sid) = grant.granted_by_session_id
        && let Some(session_max) = session_max_runtime_mode_in_tx(tx, sid)?
    {
        ceiling = narrow_runtime_mode(ceiling, session_max);
    }
    if let Some(peer_ceiling) = grant.peer_ceiling {
        ceiling = narrow_runtime_mode(ceiling, peer_ceiling);
    }
    if let Some(thread_mode) = thread_mode_cap {
        ceiling = narrow_runtime_mode(ceiling, thread_mode);
    }
    Ok(ceiling)
}

/// Mints a bounded `DelegationGrant` for a target Topic Lead executing an incoming
/// cross-Topic handoff run. Never escalates past host, session, peer, source Topic,
/// or target Topic ceilings; fails closed (`Ok(None)`) if the source grant's session
/// is revoked or if an ungranted agent run attempts to hand off.
pub(crate) fn mint_handoff_delegation_grant_tx(
    tx: &Transaction<'_>,
    handoff: &cgear_contracts::TopicHandoffRecord,
    target_topic: &cgear_contracts::TopicShell,
    max_mode: RuntimeMode,
    session_active_check: Option<&SessionActiveCheck>,
) -> Result<Option<cgear_contracts::DelegationGrant>> {
    let Some(source_run) = ProjectionStore::get_run(tx, &handoff.source_run_id)? else {
        return Ok(None);
    };
    let source_topic_ceiling = ProjectionStore::get_topic_shell(tx, &handoff.source_topic_id)?
        .map(|t| t.worker_runtime_ceiling);
    if let Some(ref source_grant) = source_run.delegation_grant {
        if let Some(ref sid) = source_grant.granted_by_session_id
            && is_session_revoked_in_tx(tx, session_active_check, sid)?
        {
            return Ok(None);
        }
        let ceiling = renarrow_grant_ceiling_in_tx(
            tx,
            source_grant,
            max_mode,
            target_topic.worker_runtime_ceiling,
            source_topic_ceiling,
        )?;
        return Ok(Some(cgear_contracts::DelegationGrant {
            runtime_ceiling: ceiling,
            granted_by_session_id: source_grant.granted_by_session_id.clone(),
            peer_ceiling: source_grant.peer_ceiling,
            topic_revision: Some(target_topic.revision),
        }));
    }
    // Only mint a baseline grant when the source run is a direct human run.
    if source_run.created_by != Actor::User {
        return Ok(None);
    }
    let mut ceiling = narrow_runtime_mode(max_mode, target_topic.worker_runtime_ceiling);
    if let Some(src_ceiling) = source_topic_ceiling {
        ceiling = narrow_runtime_mode(ceiling, src_ceiling);
    }
    ceiling = narrow_runtime_mode(ceiling, source_run.runtime_mode);
    Ok(Some(cgear_contracts::DelegationGrant {
        runtime_ceiling: ceiling,
        granted_by_session_id: None,
        peer_ceiling: None,
        topic_revision: Some(target_topic.revision),
    }))
}

/// Resolves the effective `(runtime_mode, delegation_grant)` for an automatic
/// `TopicHandoffReply` wake run on `source_topic`. Preserves the originating run's
/// authorization ceiling across chained handoffs (`A -> B -> C`) and fails closed to
/// `(ApprovalRequired, None)` when the originating run is missing, an ungranted agent
/// run, or backed by a revoked/expired session.
pub(crate) fn resolve_handoff_reply_authority_tx(
    tx: &Transaction<'_>,
    source_run_id: Option<&RunId>,
    source_topic: &cgear_contracts::TopicShell,
    source_lead_mode: RuntimeMode,
    max_mode: RuntimeMode,
    session_active_check: Option<&SessionActiveCheck>,
) -> Result<(RuntimeMode, Option<cgear_contracts::DelegationGrant>)> {
    let Some(source_run_id) = source_run_id else {
        return Ok((RuntimeMode::ApprovalRequired, None));
    };
    let Some(source_run) = ProjectionStore::get_run(tx, source_run_id)? else {
        return Ok((RuntimeMode::ApprovalRequired, None));
    };
    let mode_cap = narrow_runtime_mode(source_lead_mode, source_run.runtime_mode);
    if let Some(ref source_grant) = source_run.delegation_grant {
        if let Some(ref sid) = source_grant.granted_by_session_id
            && is_session_revoked_in_tx(tx, session_active_check, sid)?
        {
            return Ok((RuntimeMode::ApprovalRequired, None));
        }
        let ceiling = renarrow_grant_ceiling_in_tx(
            tx,
            source_grant,
            max_mode,
            source_topic.worker_runtime_ceiling,
            Some(mode_cap),
        )?;
        let grant = cgear_contracts::DelegationGrant {
            runtime_ceiling: ceiling,
            granted_by_session_id: source_grant.granted_by_session_id.clone(),
            peer_ceiling: source_grant.peer_ceiling,
            topic_revision: Some(source_topic.revision),
        };
        return Ok((ceiling, Some(grant)));
    }
    if source_run.created_by != Actor::User {
        return Ok((RuntimeMode::ApprovalRequired, None));
    }
    let ceiling = narrow_runtime_mode(
        narrow_runtime_mode(max_mode, source_topic.worker_runtime_ceiling),
        mode_cap,
    );
    Ok((
        ceiling,
        Some(cgear_contracts::DelegationGrant {
            runtime_ceiling: ceiling,
            granted_by_session_id: None,
            peer_ceiling: None,
            topic_revision: Some(source_topic.revision),
        }),
    ))
}

fn session_max_runtime_mode_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
) -> Result<Option<RuntimeMode>> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT max_runtime_mode FROM auth_sessions WHERE session_id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .context("failed to query delegation grant session max_runtime_mode")?;
    raw.map(|value| {
        crate::projection::enum_from_str::<RuntimeMode>(&value)
            .with_context(|| format!("invalid auth_sessions.max_runtime_mode `{value}`"))
    })
    .transpose()
}

fn is_session_revoked_in_tx(
    tx: &Transaction<'_>,
    check: Option<&SessionActiveCheck>,
    session_id: &str,
) -> Result<bool> {
    is_session_revoked_in_conn(tx, check, session_id)
}

fn intersect_delegation_grants_in_tx(
    tx: &Transaction<'_>,
    left: Option<&cgear_contracts::DelegationGrant>,
    right: Option<&cgear_contracts::DelegationGrant>,
    session_active: Option<&SessionActiveCheck>,
) -> Result<Option<cgear_contracts::DelegationGrant>> {
    let (Some(a), Some(b)) = (left, right) else {
        return Ok(None);
    };
    let runtime_ceiling = narrow_runtime_mode(a.runtime_ceiling, b.runtime_ceiling);
    let peer_ceiling = match (a.peer_ceiling, b.peer_ceiling) {
        (Some(x), Some(y)) => Some(narrow_runtime_mode(x, y)),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    };
    let a_revoked = a
        .granted_by_session_id
        .as_deref()
        .map(|sid| is_session_revoked_in_tx(tx, session_active, sid))
        .transpose()?
        .unwrap_or(false);
    let b_revoked = b
        .granted_by_session_id
        .as_deref()
        .map(|sid| is_session_revoked_in_tx(tx, session_active, sid))
        .transpose()?
        .unwrap_or(false);
    let granted_by_session_id = if a_revoked {
        a.granted_by_session_id.clone()
    } else if b_revoked {
        b.granted_by_session_id.clone()
    } else if b.runtime_ceiling.is_above(a.runtime_ceiling) {
        a.granted_by_session_id.clone()
    } else if a.runtime_ceiling.is_above(b.runtime_ceiling) {
        b.granted_by_session_id.clone()
    } else {
        a.granted_by_session_id
            .clone()
            .or_else(|| b.granted_by_session_id.clone())
    };
    Ok(Some(cgear_contracts::DelegationGrant {
        runtime_ceiling,
        granted_by_session_id,
        peer_ceiling,
        topic_revision: a.topic_revision.or(b.topic_revision),
    }))
}

fn grant_allows_steering_into_in_tx(
    tx: &Transaction<'_>,
    incoming: Option<&cgear_contracts::DelegationGrant>,
    active: Option<&cgear_contracts::DelegationGrant>,
    session_active: Option<&SessionActiveCheck>,
) -> Result<bool> {
    let Some(active_grant) = active else {
        // Active run already has no delegation grant, so steering cannot escalate it.
        return Ok(true);
    };
    let Some(incoming_grant) = incoming else {
        return Ok(false);
    };
    if let Some(ref sid) = incoming_grant.granted_by_session_id
        && is_session_revoked_in_tx(tx, session_active, sid)?
    {
        return Ok(false);
    }
    // Never steer a narrower-privilege completion into a broader-privilege active Lead run.
    Ok(!active_grant
        .runtime_ceiling
        .is_above(incoming_grant.runtime_ceiling))
}

fn is_secret_tool_call(tool_name: &str, input: &serde_json::Value) -> bool {
    if tool_name.to_ascii_lowercase().contains("request_secret") {
        return true;
    }
    if tool_name.to_ascii_lowercase().contains("tool_call") {
        if let Some(inner_name) = input.get("name").and_then(serde_json::Value::as_str)
            && inner_name.to_ascii_lowercase().contains("request_secret")
        {
            return true;
        }
    }
    false
}

fn redact_json_secret_values(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(val) = map.get_mut("value") {
                *val = serde_json::Value::String("[REDACTED]".to_owned());
            }
            for v in map.values_mut() {
                redact_json_secret_values(v);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                redact_json_secret_values(item);
            }
        }
        serde_json::Value::String(s) => {
            if s.contains("\"value\"")
                && let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(s)
            {
                redact_json_secret_values(&mut parsed);
                if let Ok(serialized) = serde_json::to_string(&parsed) {
                    *s = serialized;
                }
            }
        }
        _ => {}
    }
}

fn redact_secret_tool_output(
    tool_name: &str,
    input: &serde_json::Value,
    output: Option<serde_json::Value>,
) -> Option<serde_json::Value> {
    let mut out = output?;
    if is_secret_tool_call(tool_name, input) {
        redact_json_secret_values(&mut out);
    }
    Some(out)
}

/// Redacts answers for any `UserInputQuestion` with `is_secret == Some(true)` before persisting
/// to SQLite (`runtime_requests.answers_json`, `payload_json`, `turn_items`, `events`, `effect_outbox`).
/// Returns `(redacted_value, had_secret)`.
pub fn redact_secret_answers(
    questions: &[cgear_contracts::UserInputQuestion],
    answers: &serde_json::Value,
) -> (serde_json::Value, bool) {
    let secret_ids: std::collections::HashSet<&str> = questions
        .iter()
        .filter(|q| q.is_secret == Some(true))
        .map(|q| q.id.as_str())
        .collect();
    if secret_ids.is_empty() {
        return (answers.clone(), false);
    }
    let Some(map) = answers.as_object() else {
        return (serde_json::Value::String("[REDACTED]".to_owned()), true);
    };
    let mut redacted = map.clone();
    let mut had_secret = false;
    for id in secret_ids {
        if let Some(entry) = redacted.get_mut(id) {
            *entry = serde_json::Value::String("[REDACTED]".to_owned());
            had_secret = true;
        }
    }
    (serde_json::Value::Object(redacted), had_secret)
}

fn validate_queued_steer_selection(
    queued_run: &RunRecord,
    target_run: &RunRecord,
    session: &crate::projection::ProviderSessionRecord,
) -> Option<String> {
    if target_run.provider_instance_id != session.provider_instance_id {
        return Some(format!(
            "active provider session ({}) does not match active run provider ({}); message remains queued",
            session.provider_instance_id, target_run.provider_instance_id
        ));
    }
    if queued_run.provider_instance_id != target_run.provider_instance_id
        || queued_run.model_selection.instance_id != target_run.model_selection.instance_id
    {
        return Some(format!(
            "cannot steer queued message across provider instances ({} -> {}); message remains queued",
            target_run.provider_instance_id, queued_run.provider_instance_id
        ));
    }
    if queued_run.model_selection.model != target_run.model_selection.model {
        return Some(format!(
            "cannot steer queued message with different model ({} -> {}); message remains queued",
            target_run.model_selection.model, queued_run.model_selection.model
        ));
    }
    if !crate::effect_worker::model_selections_equal(
        &queued_run.model_selection,
        &target_run.model_selection,
    ) {
        return Some(
            "cannot steer queued message with different model options; message remains queued"
                .to_owned(),
        );
    }
    if let Some(ref session_selection) = session.model_selection {
        if session_selection.instance_id != queued_run.model_selection.instance_id {
            return Some(format!(
                "active provider session instance ({}) does not match queued message provider ({}); message remains queued",
                session_selection.instance_id, queued_run.model_selection.instance_id
            ));
        }
        if session_selection.model != queued_run.model_selection.model {
            return Some(format!(
                "active provider session model ({}) does not match queued message model ({}); message remains queued",
                session_selection.model, queued_run.model_selection.model
            ));
        }
        if !crate::effect_worker::model_selections_equal(
            session_selection,
            &queued_run.model_selection,
        ) {
            return Some(
                "active provider session model options do not match queued message options; message remains queued"
                    .to_owned(),
            );
        }
    }
    None
}

/// Merge only while the queue owns the message. Once StartTurn is issued it
/// contains a snapshot of the prompt, even before the provider reports Running.
fn waiting_completion(
    tx: &Transaction<'_>,
    parent: &ThreadShell,
    task: &DelegatedTaskRecord,
    member: Option<&str>,
) -> Result<Option<TurnItem>> {
    let payload: Option<String> = tx.query_row(
        "SELECT i.payload_json FROM runs r
         JOIN turn_items i ON i.run_id = r.id AND i.thread_id = r.thread_id
         WHERE r.thread_id = ?1 AND r.status = 'queued' AND r.started_at IS NULL
           AND r.id IS NOT ?2 AND r.created_by = 'agent' AND r.creation_source = 'server'
           AND i.item_type = 'user_message'
           AND json_extract(i.payload_json, '$.notification.kind') = 'delegated_task'
           AND json_extract(i.payload_json, '$.notification.parentRunId') = ?3
           AND (?4 IS NULL OR EXISTS (
             SELECT 1 FROM json_each(i.payload_json, '$.notification.taskIds') WHERE value = ?4
           ))
           AND NOT EXISTS (
             SELECT 1 FROM effect_outbox e WHERE e.thread_id = r.thread_id
               AND e.effect_type = 'startTurn' AND e.status != 'failed'
               AND json_extract(e.payload_json, '$.runId') = r.id
           )
         ORDER BY r.ordinal DESC LIMIT 1",
        params![parent.id.as_str(), parent.active_run_id.as_ref().map(RunId::as_str),
                task.parent_run_id.as_str(), member],
        |row| row.get(0),
    ).optional()?;
    Ok(payload.map(|json| serde_json::from_str(&json)).transpose()?)
}

/// What a new delegated task records for acceptance: its Worker's output schema, its own
/// pending acceptance, and, for a blind review task, the result it judges together with
/// the reviewed task updated to name it as the only acceptor.
struct DelegatedAcceptanceSetup {
    output_schema: Option<serde_json::Value>,
    acceptance: Option<Box<cgear_contracts::DelegatedAcceptance>>,
    review_target: Option<Box<DelegatedReviewTarget>>,
    reviewed_task: Option<Box<DelegatedTaskRecord>>,
}

/// Validates a delegation's acceptance arguments. `Err` holds a rejection message. Kept
/// out of `build_command` so its locals do not grow that function's stack frame.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn prepare_delegated_acceptance(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    parent_run_id: &RunId,
    task_id: &DelegatedTaskId,
    target_thread_id: Option<&ThreadId>,
    acceptance: Option<Box<cgear_contracts::DelegatedAcceptancePolicy>>,
    reviews_task_id: Option<DelegatedTaskId>,
    context_policy: Option<ThreadContextPolicy>,
    now: &IsoDateTime,
) -> Result<std::result::Result<DelegatedAcceptanceSetup, String>> {
    if let Some(policy) = &acceptance
        && let Err(error) = crate::acceptance::validate_policy(policy)
    {
        return Ok(Err(error));
    }
    let Some(reviewed_id) = reviews_task_id else {
        let topic = ProjectionStore::get_topic_by_lead_thread_id(tx, parent_thread_id)?;
        let topic_max_auto_turns = topic.as_ref().map(|t| t.max_auto_turns_per_human_turn);
        let logical_id_of = |t: &DelegatedTaskRecord| -> DelegatedTaskId {
            t.acceptance
                .as_ref()
                .and_then(|a| a.rework.as_ref())
                .map(|r| r.logical_task_id.clone())
                .unwrap_or_else(|| t.task_id.clone())
        };
        let explicit_prior_id = acceptance
            .as_ref()
            .and_then(|p| p.rework_of_task_id.clone());
        let explicit_prior = if let Some(ref prior_id) = explicit_prior_id {
            let Some(prior) = ProjectionStore::get_delegated_task(tx, prior_id)?
                .filter(|t| &t.parent_thread_id == parent_thread_id)
            else {
                return Ok(Err(format!(
                    "reworkOfTaskId {prior_id} not found for this parent"
                )));
            };
            let Some(prior_acc) = prior.acceptance.as_ref() else {
                return Ok(Err(format!(
                    "reworkOfTaskId {prior_id} has no acceptance policy"
                )));
            };
            if prior_acc.state == cgear_contracts::DelegatedAcceptanceState::Accepted {
                return Ok(Err(format!(
                    "delegated task {prior_id} is already accepted and cannot be reworked"
                )));
            }
            let logical_id = logical_id_of(&prior);
            Some((prior, logical_id))
        } else {
            None
        };
        let thread_prior = if let Some(child_id) = target_thread_id {
            ProjectionStore::find_latest_acceptance_task_for_child_thread(
                tx,
                parent_thread_id,
                child_id,
            )?
            .filter(|t| {
                t.acceptance
                    .as_ref()
                    .is_some_and(|a| a.state != cgear_contracts::DelegatedAcceptanceState::Accepted)
            })
            .map(|t| {
                let logical_id = logical_id_of(&t);
                (t, logical_id)
            })
        } else {
            None
        };
        if let (Some((ep, ep_logical)), Some((_, tp_logical))) = (&explicit_prior, &thread_prior)
            && ep_logical != tp_logical
        {
            return Ok(Err(format!(
                "reworkOfTaskId {} belongs to logical task {ep_logical}, conflicting with targetThreadId's active acceptance chain {tp_logical}",
                ep.task_id
            )));
        }
        let prior_task = explicit_prior
            .map(|(t, _)| t)
            .or_else(|| thread_prior.map(|(t, _)| t));
        let Some(policy) = acceptance.map(|p| *p).or_else(|| {
            prior_task.as_ref().and_then(|prior| {
                let mut inherited = prior.acceptance.as_ref()?.policy.clone();
                inherited.rework_of_task_id = Some(prior.task_id.clone());
                // Leave cap unset so the existing chain cap is inherited unchanged, and clear
                // request quotes so `inherit_request_criteria` preserves the chain's bound set.
                inherited.max_rework_attempts = None;
                inherited.from_request = Vec::new();
                inherited.waive = None;
                Some(inherited)
            })
        }) else {
            if topic.is_some() {
                let sources = match crate::delegation_context::origin_human_run(
                    tx,
                    parent_thread_id,
                    parent_run_id,
                )? {
                    Some(origin) => {
                        crate::delegation_context::human_sources(tx, parent_thread_id, &origin)?
                            .messages
                    }
                    None => Vec::new(),
                };
                if let Err(error) = crate::request_criteria::bind(None, &sources) {
                    return Ok(Err(error));
                }
            }
            return Ok(Ok(DelegatedAcceptanceSetup {
                output_schema: None,
                acceptance: None,
                review_target: None,
                reviewed_task: None,
            }));
        };
        let (rework_state, prior_policy) = if let Some(prior) = prior_task {
            let prior_acc = prior.acceptance.as_ref().expect("prior has acceptance");
            let prior_rework = prior_acc.rework.clone().unwrap_or_else(|| {
                crate::acceptance::initial_rework(
                    &prior.task_id,
                    &prior_acc.policy,
                    topic_max_auto_turns,
                )
            });
            // Always resolve the latest attempt across the entire logical chain so referencing
            // an older attempt cannot fork the chain, reopen an accepted chain, bypass an
            // in-flight/unverified attempt, or reset its rework budget.
            let chain_tasks = ProjectionStore::list_delegated_tasks_in_logical_chain(
                tx,
                &prior_rework.logical_task_id,
            )?;
            let latest_task = chain_tasks
                .iter()
                .max_by_key(|t| {
                    t.acceptance
                        .as_ref()
                        .and_then(|a| a.rework.as_ref())
                        .map_or(0, |r| r.attempt)
                })
                .unwrap_or(&prior);
            let latest_acc = latest_task.acceptance.as_ref().expect("chain task has acceptance");
            if latest_acc.state == cgear_contracts::DelegatedAcceptanceState::Accepted {
                return Ok(Err(format!(
                    "delegated task {} is already accepted and cannot be reworked",
                    latest_task.task_id
                )));
            }
            let latest_rework = latest_acc
                .rework
                .clone()
                .unwrap_or_else(|| prior_rework.clone());
            let latest_evidence_settled = latest_acc.evidence.is_some()
                && latest_task
                    .child_run_id
                    .as_ref()
                    .is_none_or(|rid| latest_rework.history.iter().any(|h| h.child_run_id == *rid));
            let latest_failed_unrecorded = latest_task.status == RunStatus::Failed
                && latest_task
                    .child_run_id
                    .as_ref()
                    .is_some_and(|rid| !latest_rework.history.iter().any(|h| h.child_run_id == *rid));
            if !latest_task.status.is_terminal()
                || (latest_task.status == RunStatus::Completed && !latest_evidence_settled)
                || latest_failed_unrecorded
            {
                return Ok(Err(format!(
                    "cannot start rework while the latest attempt is still running or capturing verification evidence (task {})",
                    latest_task.task_id
                )));
            }
            let next = match crate::acceptance::next_rework(&latest_rework, &policy) {
                Ok(next) => next,
                Err(error) => return Ok(Err(error)),
            };
            (next, Some(prior_acc.policy.clone()))
        } else {
            (
                crate::acceptance::initial_rework(task_id, &policy, topic_max_auto_turns),
                None,
            )
        };
        // On a rework, preserve the chain's already-bound request criteria when the follow-up
        // did not re-specify them, so reworks in later turns stay tied to the original request.
        let mut policy = policy;
        let inherit_request_criteria = prior_policy.as_ref().is_some()
            && policy.from_request.is_empty()
            && policy.waive.is_none();
        let acceptance = if inherit_request_criteria {
            let prior_p = prior_policy.expect("checked Some");
            policy.from_request = prior_p.from_request;
            policy.waive = prior_p.waive;
            Some(policy)
        } else {
            let sources = if topic.is_some() {
                match crate::delegation_context::origin_human_run(
                    tx,
                    parent_thread_id,
                    parent_run_id,
                )? {
                    Some(origin) => {
                        crate::delegation_context::human_sources(tx, parent_thread_id, &origin)?
                            .messages
                    }
                    None => Vec::new(),
                }
            } else {
                Vec::new()
            };
            match crate::request_criteria::bind(Some(policy), &sources) {
                Ok(bound) => bound,
                Err(error) => return Ok(Err(error)),
            }
        };
        return Ok(Ok(DelegatedAcceptanceSetup {
            output_schema: acceptance.as_ref().map(crate::acceptance::evidence_output_schema),
            acceptance: acceptance
                .map(|p| Box::new(crate::acceptance::pending(p, Some(rework_state)))),
            review_target: None,
            reviewed_task: None,
        }));
    };
    if acceptance.is_some() {
        return Ok(Err("a review task cannot declare its own acceptance policy".to_owned()));
    }
    if context_policy != Some(ThreadContextPolicy::Blind) {
        return Ok(Err("reviewsTaskId requires contextPolicy blind".to_owned()));
    }
    let Some(mut reviewed) = ProjectionStore::get_delegated_task(tx, &reviewed_id)?
        .filter(|t| &t.parent_thread_id == parent_thread_id)
    else {
        return Ok(Err(format!("delegated task {reviewed_id} not found for this parent")));
    };
    let reviewed_run = reviewed.child_run_id.clone();
    let Some(acc) = reviewed
        .acceptance
        .as_mut()
        .filter(|a| a.policy.acceptor == DelegatedAcceptor::Reviewer)
    else {
        return Ok(Err(format!(
            "delegated task {reviewed_id} does not name a reviewer as its acceptor"
        )));
    };
    let Some(evidence) = acc
        .evidence
        .as_ref()
        .filter(|e| Some(&e.child_run_id) == reviewed_run.as_ref())
    else {
        return Ok(Err(format!(
            "evidence for delegated task {reviewed_id} is not recorded yet; start the review after its result is checked"
        )));
    };
    let target = DelegatedReviewTarget {
        task_id: reviewed_id,
        child_run_id: evidence.child_run_id.clone(),
        revision: evidence.revision.clone(),
    };
    acc.reviewer_task_id = Some(task_id.clone());
    reviewed.updated_at = now.clone();
    Ok(Ok(DelegatedAcceptanceSetup {
        output_schema: Some(crate::acceptance::review_output_schema(&target)),
        acceptance: None,
        review_target: Some(Box::new(target)),
        reviewed_task: Some(Box::new(reviewed)),
    }))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn decide_record_acceptance(
    tx: &Transaction<'_>,
    fencing_origin: Option<&LinkOrigin>,
    command_id: CommandId,
    command_type: String,
    task_id: DelegatedTaskId,
    child_run_id: RunId,
    revision: Option<String>,
    state: cgear_contracts::DelegatedAcceptanceState,
    actor: DelegatedAcceptor,
    actor_thread_id: Option<ThreadId>,
    note: Option<String>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
        let reject = |aggregate_id: String, error: String| CommandDecision::Reject {
            aggregate_kind: AggregateKind::Thread,
            aggregate_id,
            command_type: command_type.clone(),
            error,
        };
        let Some(mut task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
            return Ok(reject(task_id.to_string(), format!("delegated task {task_id} not found")));
        };
        let parent_thread_id = task.parent_thread_id.clone();
        if let Some(parent_thread) = ProjectionStore::get_thread_shell(tx, &parent_thread_id)?
            && let Some(err) = check_link_origin_for_thread(fencing_origin, &parent_thread)
        {
            return Ok(reject(parent_thread_id.to_string(), err));
        }
        let authorized = match actor {
            DelegatedAcceptor::Lead => actor_thread_id.as_ref() == Some(&parent_thread_id),
            DelegatedAcceptor::User => actor_thread_id.is_none(),
            // A reviewer's verdict arrives only through its own submitted output.
            DelegatedAcceptor::Reviewer => false,
        };
        if !authorized {
            return Ok(reject(
                parent_thread_id.to_string(),
                format!("this caller cannot record acceptance for delegated task {task_id}"),
            ));
        }
        if let Err(error) = crate::acceptance::apply_decision(
            &mut task,
            actor,
            &child_run_id,
            revision.as_deref(),
            state,
            note.filter(|n| !n.trim().is_empty()),
            &now,
        ) {
            return Ok(reject(parent_thread_id.to_string(), error));
        }
        task.updated_at = now;
        Ok(CommandDecision::Commit(CommandCommit {
            command_id,
            aggregate_kind: AggregateKind::Thread,
            aggregate_id: parent_thread_id.to_string(),
            command_type,
            events: vec![thread_event(
                &parent_thread_id,
                OrchestrationEvent::DelegatedTaskUpdated { task },
            )],
            effects: Vec::new(),
            notifications: Vec::new(),
        }))
}

/// The completed delegated Worker run `run_id` and its task, when the task declared an
/// acceptance policy and has no evidence yet.
fn pending_evidence_task(
    conn: &Connection,
    run_id: &RunId,
) -> Result<Option<(RunRecord, DelegatedTaskRecord)>> {
    let Some(run) = ProjectionStore::get_run(conn, run_id)? else {
        return Ok(None);
    };
    let Some(task_id) = run.delegated_task_id.as_ref() else {
        return Ok(None);
    };
    let Some(task) = ProjectionStore::get_delegated_task(conn, task_id)? else {
        return Ok(None);
    };
    let pending = task.child_run_id.as_ref() == Some(run_id)
        && task.status == RunStatus::Completed
        && task.acceptance.as_ref().is_some_and(|a| a.evidence.is_none());
    Ok(pending.then_some((run, task)))
}

// A read can race queue promotion. Rebuild from structured task records under
// command_lock, never by splitting provider-visible text.
fn withdraw_waiting_completion(
    tx: &Transaction<'_>,
    task: &DelegatedTaskRecord,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<bool> {
    let Some(mut parent) = ProjectionStore::get_thread_shell(tx, &task.parent_thread_id)? else {
        return Ok(false);
    };
    let Some(mut item) = waiting_completion(tx, &parent, task, Some(task.task_id.as_str()))? else {
        return Ok(false);
    };
    let TurnItem::UserMessage {
        run_id: Some(id), text, sender_thread_id,
        notification: Some(DelegatedNotification::DelegatedTask {
            title, task_ids, status, ..
        }), ..
    } = &mut item else { return Ok(false) };
    task_ids.retain(|id| id != &task.task_id);
    result_reports::release_withdrawn(tx, &task.task_id, id)?;
    if task_ids.is_empty() {
        let mut run = ProjectionStore::get_run(tx, id)?.context("missing queued wake")?;
        run.status = RunStatus::Cancelled;
        run.completed_at = Some(now.clone());
        run.queue_order = None;
        events.push(thread_event(&parent.id, OrchestrationEvent::RunUpdated { run }));
    } else {
        let mut remaining_tasks = Vec::new();
        for sibling_id in task_ids.iter() {
            let sibling = ProjectionStore::get_delegated_task(tx, sibling_id)?
                .context("missing delegated sibling")?;
            anyhow::ensure!(
                sibling.parent_thread_id == parent.id
                    && sibling.parent_run_id == task.parent_run_id,
                "invalid completion cohort"
            );
            if remaining_tasks.is_empty() {
                *title = sibling.title.clone();
                *sender_thread_id = Some(sibling.child_thread_id.clone());
                *status = sibling.status;
            } else {
                *status = combined_completion_status(*status, sibling.status);
            }
            remaining_tasks.push(sibling);
        }
        if remaining_tasks.len() > 1 {
            *title = format!("{} delegated tasks", remaining_tasks.len());
            *sender_thread_id = None;
        }
        let remaining_snapshots = resolve_batch_snapshots(tx, &remaining_tasks)?;
        *text = if remaining_tasks.len() == 1 {
            format_delegated_completion_wake_with_snapshot(
                &remaining_tasks[0],
                remaining_snapshots.first().and_then(Option::as_ref),
            )
        } else {
            crate::wake_budget::format_delegated_completion_batch_with_snapshots(
                &remaining_tasks,
                &remaining_snapshots,
                crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES,
            )
        };
        if parent.latest_run_id.as_ref() == Some(id) {
            parent.latest_message_preview = Some(preview_text(text));
            parent.updated_at = now.clone();
            events.push(thread_event(
                &task.parent_thread_id,
                OrchestrationEvent::ThreadUpdated { thread: parent },
            ));
        }
        events.push(thread_event(
            &task.parent_thread_id,
            OrchestrationEvent::TurnItemUpserted { item },
        ));
    }
    Ok(true)
}

fn merge_waiting_completion(
    tx: &Transaction<'_>,
    parent: &ThreadShell,
    incoming_tasks: &[DelegatedTaskRecord],
) -> Result<Option<(RunId, TurnItem)>> {
    let Some(first_task) = incoming_tasks.first() else {
        return Ok(None);
    };
    let Some(mut item) = waiting_completion(tx, parent, first_task, None)? else {
        return Ok(None);
    };
    let TurnItem::UserMessage {
        run_id: Some(run_id),
        text,
        sender_thread_id,
        notification:
            Some(DelegatedNotification::DelegatedTask {
                title,
                task_ids,
                status,
                ..
            }),
        ..
    } = &mut item
    else {
        return Ok(None);
    };
    let mut added_any = false;
    for incoming in incoming_tasks {
        if !task_ids.contains(&incoming.task_id) {
            task_ids.push(incoming.task_id.clone());
            *status = combined_completion_status(*status, incoming.status);
            added_any = true;
        }
    }
    if !added_any {
        return Ok(None);
    }
    let mut all_tasks = Vec::with_capacity(task_ids.len());
    for tid in task_ids.iter() {
        if let Some(inc) = incoming_tasks.iter().find(|t| &t.task_id == tid) {
            all_tasks.push(inc.clone());
        } else if let Some(existing) = ProjectionStore::get_delegated_task(tx, tid)? {
            all_tasks.push(existing);
        }
    }
    *title = format!("{} delegated tasks", task_ids.len());
    // No individual child authored the combined prompt.
    *sender_thread_id = None;
    let all_snapshots = resolve_batch_snapshots(tx, &all_tasks)?;
    *text = crate::wake_budget::format_delegated_completion_batch_with_snapshots(
        &all_tasks,
        &all_snapshots,
        crate::wake_budget::MAX_DELEGATED_COMPLETION_BYTES,
    );
    Ok(Some((run_id.clone(), item)))
}

fn is_thread_topic_automation_paused(tx: &Transaction<'_>, thread: &ThreadShell) -> Result<bool> {
    if topic_for_thread(tx, thread)?.is_some_and(|t| t.automation_paused) {
        return Ok(true);
    }
    if let Some(ref topic_id) = thread.attached_topic_id
        && ProjectionStore::get_topic_shell(tx, topic_id)?.is_some_and(|t| t.automation_paused)
    {
        return Ok(true);
    }
    Ok(false)
}

/// Appends the delegation context event for a Topic task (nothing outside Topics), or returns
/// the rejection message when its locked constraints cannot all be delivered. A follow-up
/// diffs against the Worker thread's previous context. Kept out of line so the large
/// `DelegatedTaskCreate` arm does not hold the context and event in its own stack frame.
#[inline(never)]
fn push_delegation_context_event(
    tx: &Transaction<'_>,
    target: &crate::delegation_context::ContextTarget<'_>,
    follow_up: bool,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<Option<String>> {
    let previous = if follow_up {
        ProjectionStore::list_delegation_contexts_for_child(tx, target.child_thread_id, 1)?.pop()
    } else {
        None
    };
    match crate::delegation_context::assemble(tx, target, previous.as_ref(), now)? {
        None => Ok(None),
        Some(crate::delegation_context::Assembly::Overflow(message)) => Ok(Some(message)),
        Some(crate::delegation_context::Assembly::Ready(context)) => {
            events.push(thread_event(
                target.child_thread_id,
                OrchestrationEvent::DelegationContextUpdated { context },
            ));
            Ok(None)
        }
    }
}

fn is_eligible_broadcast_worker(
    worker: &ThreadShell,
    topic: &TopicShell,
    latest_task: Option<&DelegatedTaskRecord>,
) -> bool {
    if worker.side_chat
        || worker.context_policy == ThreadContextPolicy::Blind
        || worker.archived_at.is_some()
        || worker.settled_at.is_some()
        || check_handoff_mutation_lock(worker).is_some()
    {
        return false;
    }
    if worker
        .project_id
        .as_ref()
        .is_some_and(|pid| !topic.projects.iter().any(|b| &b.project_id == pid))
    {
        return false;
    }
    if latest_task.is_some_and(|task| task.review_target.is_some()) {
        return false;
    }
    let is_running = worker.active_run_id.is_some()
        || matches!(
            worker.status,
            ThreadStatus::Running | ThreadStatus::WaitingApproval
        );
    if !is_running && let Some(task) = latest_task {
        if task.status == RunStatus::Cancelled {
            return false;
        }
        if task.acceptance.as_ref().is_some_and(|acc| {
            acc.state == cgear_contracts::DelegatedAcceptanceState::Accepted
        }) {
            return false;
        }
    }
    true
}

fn latest_delegated_tasks_by_child(
    tasks: Vec<DelegatedTaskRecord>,
) -> HashMap<ThreadId, DelegatedTaskRecord> {
    let mut map: HashMap<ThreadId, DelegatedTaskRecord> = HashMap::new();
    for task in tasks {
        let should_replace = match map.get(&task.child_thread_id) {
            None => true,
            Some(existing) => {
                (task.updated_at.as_str(), task.created_at.as_str())
                    > (existing.updated_at.as_str(), existing.created_at.as_str())
            }
        };
        if should_replace {
            map.insert(task.child_thread_id.clone(), task);
        }
    }
    map
}

#[allow(clippy::too_many_arguments)]
fn plan_topic_broadcast_message(
    tx: &Transaction<'_>,
    command_id: CommandId,
    topic_id: TopicId,
    lead_run_id: RunId,
    text: String,
    queue_if_running: bool,
    attachments: Vec<cgear_contracts::ChatAttachment>,
    max_mode: RuntimeMode,
    fencing_origin: Option<&LinkOrigin>,
    caller_session_id: Option<&str>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let command_type = "topicBroadcastMessage".to_owned();
    let reject_topic = |error: String| CommandDecision::Reject {
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type: command_type.clone(),
        error,
    };

    if let Some(origin) = fencing_origin {
        return Ok(reject_topic(format!(
            "fenced link origin ({}/{}) cannot broadcast to topics",
            origin.source_environment_id, origin.link_id
        )));
    }
    if text.trim().is_empty() && attachments.is_empty() {
        return Ok(reject_topic("broadcast message cannot be empty".to_owned()));
    }
    let Some(topic) = ProjectionStore::get_topic_shell(tx, &topic_id)? else {
        return Ok(reject_topic(format!("topic {topic_id} not found")));
    };
    if topic.status == cgear_contracts::TopicStatus::Archived {
        return Ok(reject_topic(format!("topic {topic_id} is archived")));
    }
    let Some(mut lead) = ProjectionStore::get_thread_shell(tx, &topic.lead_thread_id)? else {
        return Ok(reject_topic(format!(
            "topic lead thread {} not found",
            topic.lead_thread_id
        )));
    };
    if let Some(err) = check_link_origin_for_thread(fencing_origin, &lead) {
        return Ok(reject_topic(err));
    }
    if let Some(err) = check_thread_not_archived(&lead) {
        return Ok(reject_topic(err));
    }
    if let Some(err) = check_handoff_mutation_lock(&lead) {
        return Ok(reject_topic(err));
    }
    if let Some(err) = checkpoint_recovery_error(tx, &lead.id)? {
        return Ok(reject_topic(err));
    }
    if ProjectionStore::get_run(tx, &lead_run_id)?.is_some() {
        return Ok(reject_topic(format!("run {lead_run_id} already exists")));
    }

    let worker_ids: Vec<ThreadId> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM threads
             WHERE parent_thread_id = ?1
               AND id != ?1
               AND side_chat = 0
               AND archived_at IS NULL
               AND context_policy != 'blind'
             ORDER BY created_at ASC, id ASC",
        )?;
        stmt.query_map([lead.id.as_str()], |row| {
            Ok(ThreadId::new(row.get::<_, String>(0)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };

    let latest_tasks =
        latest_delegated_tasks_by_child(ProjectionStore::list_delegated_tasks(tx, &lead.id)?);
    let mut workers = Vec::new();
    for wid in worker_ids {
        let Some(worker) = ProjectionStore::get_thread_shell(tx, &wid)? else {
            continue;
        };
        if !is_eligible_broadcast_worker(&worker, &topic, latest_tasks.get(&wid)) {
            continue;
        }
        workers.push(worker);
    }

    let lead_has_active = lead.active_run_id.is_some()
        && matches!(
            lead.status,
            ThreadStatus::Running | ThreadStatus::WaitingApproval
        );
    if lead_has_active && !queue_if_running {
        return Ok(reject_topic(format!(
            "topic lead thread {} already has an active run",
            lead.id
        )));
    }
    for worker in &workers {
        if let Some(err) = checkpoint_recovery_error(tx, &worker.id)? {
            return Ok(reject_topic(err));
        }
        let has_active = worker.active_run_id.is_some()
            && matches!(
                worker.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            );
        if has_active && !queue_if_running {
            return Ok(reject_topic(format!(
                "worker thread {} already has an active run",
                worker.id
            )));
        }
    }

    // Charge each fanned-out Worker delivery against the Topic's auto-turn budget atomically.
    // We intentionally do NOT reset topic_auto_turns_used on the Lead turn of a broadcast.
    let worker_count = workers.len() as u64;
    if topic.max_auto_turns_per_human_turn > 0 && worker_count > 0 {
        let used = read_topic_auto_turns_used(tx, &topic.id)?;
        let limit = u64::from(topic.max_auto_turns_per_human_turn);
        if used.saturating_add(worker_count) > limit {
            let remaining = limit.saturating_sub(used);
            return Ok(reject_topic(format!(
                "broadcast to {worker_count} worker(s) exceeds topic auto-turn budget ({used}/{limit} used, {remaining} remaining)"
            )));
        }
        set_topic_auto_turns_used(tx, &topic.id, used + worker_count, &now)?;
    }

    let grant_ceiling = narrow_runtime_mode(max_mode, topic.worker_runtime_ceiling);
    let mut events = Vec::new();
    let mut effects = Vec::new();

    if thread_title::should_auto_title_on_message(tx, &lead, Actor::User, CreationSource::Client)?
        && let Some(title) = thread_title::derive_auto_title(&text, &attachments)
    {
        lead.title = title;
        thread_title::set_title_origin(tx, &lead.id, thread_title::TitleOrigin::Auto, &now)?;
    }
    ProjectionStore::delete_restart_recovery_state(tx, &lead.id)?;
    reopen_settled_thread(&mut lead, &now);

    let push_target_delivery = |tx: &Transaction<'_>,
                                target: &mut ThreadShell,
                                target_run_id: RunId,
                                has_active: bool,
                                ceiling: RuntimeMode,
                                events: &mut Vec<PendingEvent>,
                                effects: &mut Vec<PendingEffect>|
     -> Result<()> {
        let effective_mode = narrow_runtime_mode(ceiling, target.runtime_mode);
        let ordinal = ProjectionStore::next_run_ordinal(tx, &target.id)?;
        let delegation_grant = Some(cgear_contracts::DelegationGrant {
            runtime_ceiling: grant_ceiling,
            granted_by_session_id: caller_session_id.map(ToOwned::to_owned),
            peer_ceiling: None,
            topic_revision: Some(topic.revision),
        });
        let run = RunRecord {
            id: target_run_id.clone(),
            thread_id: target.id.clone(),
            ordinal,
            status: RunStatus::Queued,
            provider_instance_id: target.model_selection.instance_id.clone(),
            model_selection: target.model_selection.clone(),
            runtime_mode: effective_mode,
            interaction_mode: target.interaction_mode,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: now.clone(),
            started_at: None,
            completed_at: None,
            error: None,
            attachments: attachments.clone(),
            usage: None,
            queue_order: None,
            follows_thread_selection: true,
            fresh_context: false,
            output_schema: None,
            structured_output: None,
            delegation_grant,
        };
        let user_item = TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: target.id.clone(),
            run_id: Some(target_run_id.clone()),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            notification: None,
            sender_thread_id: None,
            text: text.clone(),
            attachments: attachments.clone(),
            created_at: now.clone(),
        };
        if !has_active {
            target.status = ThreadStatus::Running;
            target.active_run_id = Some(target_run_id.clone());
            target.runtime_mode = effective_mode;
            target.last_error = None;
            effects.push(PendingEffect::new(
                target.id.clone(),
                OutboxEffect::StartTurn {
                    thread_id: target.id.clone(),
                    run_id: target_run_id.clone(),
                    prompt: text.clone(),
                },
            ));
        }
        target.latest_run_id = Some(target_run_id);
        target.latest_message_preview = Some(preview_text(&text));
        target.item_count = target.item_count.saturating_add(1);
        target.limit_recovery = None;
        target.updated_at = now.clone();
        events.push(thread_event(&target.id, OrchestrationEvent::RunUpdated { run }));
        events.push(thread_event(
            &target.id,
            OrchestrationEvent::TurnItemUpserted { item: user_item },
        ));
        events.push(thread_event(
            &target.id,
            OrchestrationEvent::ThreadUpdated {
                thread: target.clone(),
            },
        ));
        Ok(())
    };

    push_target_delivery(
        tx,
        &mut lead,
        lead_run_id.clone(),
        lead_has_active,
        max_mode,
        &mut events,
        &mut effects,
    )?;
    if lead_has_active {
        mark_topic_broadcast_lead_run(tx, &lead_run_id, &now)?;
    }
    for mut worker in workers {
        let has_active = worker.active_run_id.is_some()
            && matches!(
                worker.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            );
        push_target_delivery(
            tx,
            &mut worker,
            RunId::generate(),
            has_active,
            grant_ceiling,
            &mut events,
            &mut effects,
        )?;
    }

    Ok(CommandDecision::Commit(CommandCommit {
        command_id,
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type,
        events,
        effects,
        notifications: Vec::new(),
    }))
}

fn topic_broadcast_lead_run_key(run_id: &RunId) -> String {
    format!("topic_broadcast_lead_run:{run_id}")
}

fn mark_topic_broadcast_lead_run(
    tx: &Transaction<'_>,
    run_id: &RunId,
    now: &IsoDateTime,
) -> Result<()> {
    tx.execute(
        "INSERT INTO environment_meta (key, value, updated_at)
         VALUES (?1, '1', ?2)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
        params![topic_broadcast_lead_run_key(run_id), now.as_str()],
    )?;
    Ok(())
}

fn take_topic_broadcast_lead_run(tx: &Transaction<'_>, run_id: &RunId) -> Result<bool> {
    let deleted = tx.execute(
        "DELETE FROM environment_meta WHERE key = ?1",
        [topic_broadcast_lead_run_key(run_id)],
    )?;
    Ok(deleted > 0)
}

fn consume_topic_broadcast_lead_run_on_promote(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    run: &RunRecord,
    topic: Option<&TopicShell>,
    now: &IsoDateTime,
) -> Result<()> {
    let was_broadcast = take_topic_broadcast_lead_run(tx, &run.id)?;
    if run.created_by == Actor::User
        && !was_broadcast
        && let Some(topic) = topic
        && *thread_id == topic.lead_thread_id
    {
        set_topic_auto_turns_used(tx, &topic.id, 0, now)?;
    }
    Ok(())
}

fn promote_queued_run_topic_budget(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    run: &RunRecord,
    now: &IsoDateTime,
) -> Result<()> {
    let topic = if run.created_by == Actor::User {
        ProjectionStore::get_topic_by_lead_thread_id(tx, thread_id)?
    } else {
        None
    };
    consume_topic_broadcast_lead_run_on_promote(tx, thread_id, run, topic.as_ref(), now)
}

fn read_topic_auto_turns_used(tx: &Transaction<'_>, topic_id: &TopicId) -> Result<u64> {
    let key = format!("topic_auto_turns_used:{topic_id}");
    let used = tx
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [key.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    Ok(used)
}

fn set_topic_auto_turns_used(
    tx: &Transaction<'_>,
    topic_id: &TopicId,
    used: u64,
    now: &IsoDateTime,
) -> Result<()> {
    let key = format!("topic_auto_turns_used:{topic_id}");
    tx.execute(
        "INSERT INTO environment_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, used.to_string(), now.as_str()],
    )?;
    Ok(())
}

/// Checks and consumes one automatic turn from the Topic's `max_auto_turns_per_human_turn`
/// budget. If the budget is exhausted, emits `TopicUpdated { automation_paused: true }` and
/// returns `Ok(false)`.
fn try_consume_topic_auto_turn_budget(
    tx: &Transaction<'_>,
    topic: &TopicShell,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
) -> Result<bool> {
    if topic.max_auto_turns_per_human_turn == 0 {
        return Ok(true);
    }
    let used = read_topic_auto_turns_used(tx, &topic.id)?;
    if used >= u64::from(topic.max_auto_turns_per_human_turn) {
        let mut paused_topic = topic.clone();
        paused_topic.automation_paused = true;
                        paused_topic.automation_pause_reason =
                            Some(cgear_contracts::AutomationPauseReason::AutoTurnBudget);
        paused_topic.revision += 1;
        paused_topic.updated_at = now.clone();
        events.push(PendingEvent {
            aggregate_kind: AggregateKind::Topic,
            stream_id: paused_topic.id.to_string(),
            event: OrchestrationEvent::TopicUpdated {
                topic: paused_topic,
            },
        });
        return Ok(false);
    }
    set_topic_auto_turns_used(tx, &topic.id, used + 1, now)?;
    Ok(true)
}

fn find_ready_sibling_delegated_notifications(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    parent_run_id: &RunId,
    exclude_entry_id: &str,
    exclude_task_id: &DelegatedTaskId,
) -> Result<Vec<(NotificationMailboxEntry, DelegatedTaskRecord)>> {
    let mut stmt = tx.prepare(
        "SELECT id, thread_id, source_kind, source_id, payload_json, status, created_at, delivered_at
         FROM notification_mailbox
         WHERE thread_id = ?1
           AND source_kind = 'delegated_task'
           AND status = 'pending'
           AND id != ?2
         ORDER BY created_at ASC",
    )?;
    let rows = stmt
        .query_map(
            params![parent_thread_id.as_str(), exclude_entry_id],
            |row| {
                Ok(NotificationMailboxEntry {
                    id: row.get(0)?,
                    thread_id: ThreadId::new(row.get::<_, String>(1)?),
                    source_kind: row.get(2)?,
                    source_id: row.get(3)?,
                    payload_json: row.get(4)?,
                    status: row.get(5)?,
                    created_at: IsoDateTime::new(row.get::<_, String>(6)?),
                    delivered_at: row.get::<_, Option<String>>(7)?.map(IsoDateTime::new),
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::new();
    let mut seen_tasks = std::collections::HashSet::new();
    seen_tasks.insert(exclude_task_id.as_str().to_owned());
    for entry in rows {
        if !seen_tasks.insert(entry.source_id.clone()) {
            continue;
        }
        let task_id = DelegatedTaskId::new(entry.source_id.clone());
        let Some(task) = ProjectionStore::get_delegated_task(tx, &task_id)? else {
            continue;
        };
        if &task.parent_thread_id != parent_thread_id || &task.parent_run_id != parent_run_id {
            continue;
        }
        if matches!(
            task.work_state,
            DelegatedTaskWorkState::Completed | DelegatedTaskWorkState::Cancelled
        ) || !ProjectionStore::should_wake_for_result(tx, &task)?
        {
            continue;
        }
        if let Some(ref child_run_id) = task.child_run_id {
            let child_is_layerfs = ProjectionStore::get_thread_shell(tx, &task.child_thread_id)?
                .and_then(|t| t.workspace)
                .is_some_and(|w| w.backend == WorkspaceBackendKind::Layerfs);
            if child_is_layerfs
                && ProjectionStore::is_run_layerfs_capture_pending(
                    tx,
                    &task.child_thread_id,
                    child_run_id,
                )?
            {
                continue;
            }
        }
        out.push((entry, task));
    }
    Ok(out)
}

fn release_coalesced_delegated_deliveries_if_cohort_settled(
    tx: &Transaction<'_>,
    parent_thread_id: &ThreadId,
    parent_run_id: &RunId,
    settled_task_id: &DelegatedTaskId,
    now: &IsoDateTime,
) -> Result<i64> {
    let active_siblings: i64 = tx.query_row(
        "SELECT COUNT(*) FROM delegated_tasks
         WHERE parent_thread_id = ?1
           AND parent_run_id = ?2
           AND task_id != ?3
           AND work_state IN ('working', 'waiting_for_children')
           AND status IN ('queued', 'running')",
        params![
            parent_thread_id.as_str(),
            parent_run_id.as_str(),
            settled_task_id.as_str(),
        ],
        |row| row.get(0),
    )?;
    if active_siblings == 0 {
        tx.execute(
            "UPDATE effect_outbox
             SET available_at = ?1, updated_at = ?1
             WHERE thread_id = ?2
               AND effect_type = 'deliverDelegatedResult'
               AND status = 'pending'
               AND available_at > ?1
               AND json_extract(payload_json, '$.parentRunId') = ?3",
            params![now.as_str(), parent_thread_id.as_str(), parent_run_id.as_str()],
        )?;
    }
    Ok(active_siblings)
}

fn build_delegated_delivery_effect(
    tx: &Transaction<'_>,
    task: &DelegatedTaskRecord,
    now: &IsoDateTime,
) -> Result<PendingEffect> {
    let effect = OutboxEffect::DeliverDelegatedResult {
        parent_thread_id: task.parent_thread_id.clone(),
        parent_run_id: task.parent_run_id.clone(),
        task_id: task.task_id.clone(),
    };
    let is_topic_lead =
        ProjectionStore::get_topic_by_lead_thread_id(tx, &task.parent_thread_id)?.is_some();
    if !is_topic_lead {
        return Ok(PendingEffect::new(task.parent_thread_id.clone(), effect));
    }
    let active_siblings = release_coalesced_delegated_deliveries_if_cohort_settled(
        tx,
        &task.parent_thread_id,
        &task.parent_run_id,
        &task.task_id,
        now,
    )?;
    if active_siblings > 0 {
        let base_dt = chrono::DateTime::parse_from_rfc3339(now.as_str())
            .map(|dt| dt.with_timezone(&chrono::Utc))
            .unwrap_or_else(|_| chrono::Utc::now());
        let delayed = (base_dt
            + chrono::Duration::seconds(crate::wake_budget::TOPIC_COMPLETION_COALESCE_SECS))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        Ok(PendingEffect::with_available_at(
            task.parent_thread_id.clone(),
            effect,
            IsoDateTime::new(delayed),
        ))
    } else {
        Ok(PendingEffect::new(task.parent_thread_id.clone(), effect))
    }
}

fn combined_completion_status(left: RunStatus, right: RunStatus) -> RunStatus {
    match (left, right) {
        (RunStatus::Failed, _) | (_, RunStatus::Failed) => RunStatus::Failed,
        (RunStatus::Interrupted | RunStatus::Cancelled, _)
        | (_, RunStatus::Interrupted | RunStatus::Cancelled) => RunStatus::Cancelled,
        _ => RunStatus::Completed,
    }
}

fn find_next_queued_run(tx: &Transaction<'_>, thread_id: &ThreadId) -> Result<Option<RunRecord>> {
    find_next_queued_run_filtered(tx, thread_id, false)
}

fn find_next_queued_run_filtered(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    user_only: bool,
) -> Result<Option<RunRecord>> {
    // Human input (lane 0) beats every automatic lane, keeping its manual order.
    // A message the user explicitly ordered ahead of their own stays with it.
    // The other lanes compete by the request time of their heads.
    let id: Option<String> = tx.query_row(
        "WITH queued AS (
            SELECT r.id, r.requested_at, r.ordinal, COALESCE(r.queue_order, r.ordinal) AS position,
                   CASE WHEN r.created_by = 'user'
                          OR (r.creation_source != 'server' AND r.queue_order < (
                              SELECT h.queue_order FROM runs h
                              WHERE h.thread_id = ?1 AND h.status = 'queued' AND h.created_by = 'user'
                              ORDER BY COALESCE(h.queue_order, h.ordinal), h.ordinal LIMIT 1))
                        THEN 0
                        ELSE CASE (SELECT json_extract(i.payload_json, '$.notification.kind')
                                   FROM turn_items i WHERE i.run_id = r.id AND i.thread_id = r.thread_id
                                   AND i.item_type = 'user_message' ORDER BY i.ordinal LIMIT 1)
                            WHEN 'delegated_task' THEN 1
                            WHEN 'delegated_question' THEN 2
                            ELSE 3 END
                   END AS lane
            FROM runs r
            WHERE r.thread_id = ?1
              AND r.status = 'queued'
              AND (?2 = 0 OR r.created_by = 'user')
         ), ranked AS (
            SELECT id, requested_at, lane,
                   ROW_NUMBER() OVER (PARTITION BY lane ORDER BY position, ordinal) AS pos
            FROM queued
         )
         SELECT id FROM ranked WHERE pos = 1 ORDER BY lane != 0, requested_at, lane LIMIT 1",
        params![thread_id.as_str(), if user_only { 1_i64 } else { 0_i64 }],
        |row| row.get(0),
    ).optional()?;
    match id {
        Some(id) => ProjectionStore::get_run(tx, &RunId::new(id)),
        None => Ok(None),
    }
}

/// Whether a person's input is part of this run, as its prompt or a steer.
fn run_has_human_input(tx: &Transaction<'_>, run: &RunRecord) -> Result<bool> {
    if run.created_by == Actor::User {
        return Ok(true);
    }
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM turn_items WHERE thread_id = ?1 AND run_id = ?2
            AND item_type = 'user_message' AND json_extract(payload_json, '$.createdBy') = 'user')",
        params![run.thread_id.as_str(), run.id.as_str()],
        |row| row.get(0),
    )?)
}

/// Whether a delegated result must wait instead of being steered into `active`.
/// A turn serving a person only takes results it delegated itself; an automatic
/// turn stops absorbing results once a person's message is queued.
fn result_waits_for_human(
    tx: &Transaction<'_>,
    active: &RunRecord,
    task: &DelegatedTaskRecord,
) -> Result<bool> {
    if run_has_human_input(tx, active)? {
        return Ok(task.parent_run_id != active.id);
    }
    Ok(find_next_queued_run_filtered(tx, &active.thread_id, true)?.is_some())
}

/// A failed turn can leave human input queued on an idle, unheld thread. When
/// automatic input would start there, start the human message instead and let the
/// caller queue the automatic run behind it.
fn promote_pending_human_run(
    tx: &Transaction<'_>,
    thread: &mut ThreadShell,
    max_mode: RuntimeMode,
    session_active: Option<&SessionActiveCheck>,
    now: &IsoDateTime,
    events: &mut Vec<PendingEvent>,
    effects: &mut Vec<PendingEffect>,
) -> Result<bool> {
    if find_next_queued_run_filtered(tx, &thread.id, true)?.is_none() {
        return Ok(false);
    }
    let Some(mut run) = find_next_queued_run(tx, &thread.id)? else {
        return Ok(false);
    };
    if validate_topic_queued_run_start(tx, thread, &run, max_mode, None, session_active)?.is_some() {
        return Ok(false);
    }
    let Some(prompt) = latest_user_prompt_for_run(tx, &thread.id, &run.id)? else {
        return Ok(false);
    };
    promote_queued_run_topic_budget(tx, &thread.id, &run, now)?;
    let selection = queued_run_model_selection(thread, &run);
    let mode =
        effective_queued_runtime_mode(tx, thread, &mut run, max_mode, session_active, None)?;
    run.provider_instance_id = selection.instance_id.clone();
    run.model_selection = selection.clone();
    run.runtime_mode = mode;
    run.queue_order = None;
    thread.status = ThreadStatus::Running;
    thread.active_run_id = Some(run.id.clone());
    thread.latest_run_id = Some(run.id.clone());
    thread.provider_instance_id = selection.instance_id.clone();
    thread.model_selection = selection;
    if mode == thread.runtime_mode
        || !topic_handoffs::is_topic_handoff_or_reply_run(tx, &thread.id, &run.id)?
    {
        thread.runtime_mode = mode;
    }
    thread.last_error = None;
    effects.push(PendingEffect::new(
        thread.id.clone(),
        OutboxEffect::StartTurn {
            thread_id: thread.id.clone(),
            run_id: run.id.clone(),
            prompt,
        },
    ));
    events.push(thread_event(&thread.id, OrchestrationEvent::RunUpdated { run }));
    Ok(true)
}

fn truncate_utf8_prefix(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &text[..end])
}

fn latest_user_prompt_for_run(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> Result<Option<String>> {
    let items = ProjectionStore::list_context_items(tx, thread_id)?;
    Ok(items.into_iter().find_map(|item| match item {
        TurnItem::UserMessage {
            run_id: rid, text, ..
        } if rid.as_ref() == Some(run_id) => Some(text),
        _ => None,
    }))
}

fn project_event(project_id: &ProjectId, event: OrchestrationEvent) -> PendingEvent {
    PendingEvent {
        aggregate_kind: AggregateKind::Project,
        stream_id: project_id.to_string(),
        event,
    }
}

fn thread_event(thread_id: &ThreadId, event: OrchestrationEvent) -> PendingEvent {
    PendingEvent {
        aggregate_kind: AggregateKind::Thread,
        stream_id: thread_id.to_string(),
        event,
    }
}

fn preview_text(text: &str) -> String {
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    let preview: String = chars.by_ref().take(120).collect();
    if chars.next().is_some() {
        format!("{preview}...")
    } else {
        preview
    }
}

const HANDOFF_STILL_FENCED: &str =
    "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on.";

fn resolve_handoff_origin(
    payload: &HandoffTransferPayload,
    local_env: &EnvironmentId,
    effective_ceiling: RuntimeMode,
    caller_link_origin: Option<&LinkOrigin>,
) -> (Option<LinkOrigin>, EnvironmentId, Option<LinkOrigin>) {
    let payload_origin_fenced = payload.thread.link_origin.as_ref().is_some_and(|o| o.fenced);
    let source_env = caller_link_origin
        .map(|o| o.source_environment_id.clone())
        .or_else(|| {
            payload
                .thread
                .handoff
                .as_ref()
                .map(|h| h.source_environment_id.clone())
        })
        .unwrap_or_else(|| local_env.clone());
    let caller_is_fenced = effective_ceiling != RuntimeMode::FullAccess
        || caller_link_origin.is_some_and(|o| o.fenced);
    let effective_origin = match caller_link_origin {
        Some(origin) => Some(LinkOrigin {
            source_environment_id: origin.source_environment_id.clone(),
            link_id: origin.link_id.clone(),
            fenced: caller_is_fenced || payload_origin_fenced,
            source_topic_id: origin.source_topic_id.clone(),
        }),
        None => match payload.thread.link_origin.as_ref() {
            Some(origin) => Some(LinkOrigin {
                source_environment_id: origin.source_environment_id.clone(),
                link_id: origin.link_id.clone(),
                fenced: origin.fenced || effective_ceiling != RuntimeMode::FullAccess,
                source_topic_id: origin.source_topic_id.clone(),
            }),
            None if effective_ceiling != RuntimeMode::FullAccess => Some(LinkOrigin {
                source_environment_id: source_env.clone(),
                link_id: PeerLinkId::new(format!("handoff:{}", payload.handoff_id)),
                fenced: true,
                source_topic_id: None,
            }),
            None => None,
        },
    };
    let caller_fencing = caller_is_fenced.then(|| effective_origin.clone()).flatten();
    (effective_origin, source_env, caller_fencing)
}

#[derive(Debug)]
pub struct HandoffImportConflict(&'static str);

impl std::fmt::Display for HandoffImportConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for HandoffImportConflict {}

fn validate_handoff_export<'a>(
    payload: &'a HandoffTransferPayload,
    record: &ThreadHandoffRecord,
) -> Result<&'a ThreadHandoffRecord> {
    let meta = payload.thread.handoff.as_ref().context("missing export metadata")?;
    anyhow::ensure!(
        payload.handoff_id == record.id
            && meta.id == record.id
            && meta.thread_id == record.thread_id
            && payload.thread.id == record.thread_id
            && meta.mode == record.mode
            && meta.source_environment_id == record.source_environment_id
            && meta.target_environment_id == record.target_environment_id
            && meta.target_project_id == record.target_project_id
            && payload.target_project_id == record.target_project_id,
        "handoff export does not match offer"
    );
    Ok(meta)
}

fn check_receive_project(payload: &HandoffTransferPayload, existing: &ThreadShell) -> Result<()> {
    if payload.target_project_id.is_some() && payload.target_project_id != existing.project_id {
        return Err(HandoffImportConflict("Handoff belongs to another project.").into());
    }
    Ok(())
}

// Both HTTP preflight and transactional adoption must agree on which receipt
// can be replayed. A handback without a project keeps its original binding.
fn received_handoff(
    conn: &Connection,
    payload: &HandoffTransferPayload,
    local_env: &EnvironmentId,
    source_env: &EnvironmentId,
    caller_fencing: Option<&LinkOrigin>,
) -> Result<Option<(ThreadHandoffRecord, ThreadShell)>> {
    check_handoff_target_env(payload, local_env)?;
    let Some(receipt) = PeerStore::get_handoff(conn, &payload.handoff_id)? else {
        return Ok(None);
    };
    if receipt.status != ThreadHandoffStatus::Adopted {
        return Err(HandoffImportConflict("Handoff ID already belongs to another transfer.").into());
    }
    let thread = ProjectionStore::get_thread_shell(conn, &receipt.thread_id)?
        .ok_or(HandoffImportConflict("The imported thread no longer exists."))?;
    if let Some(err) = check_link_origin_for_thread(caller_fencing, &thread) {
        anyhow::bail!("{err}");
    }
    if receipt.thread_id != payload.thread.id
        || &receipt.source_environment_id != source_env
        || &receipt.target_environment_id != local_env
        || receipt.target_project_id != thread.project_id
    {
        return Err(HandoffImportConflict("Handoff retry does not match the original transfer.").into());
    }
    check_receive_project(payload, &thread)?;
    Ok(Some((receipt, thread)))
}

fn check_handoff_target_env(payload: &HandoffTransferPayload, local_env: &EnvironmentId) -> Result<()> {
    if let Some(ref handoff) = payload.thread.handoff
        && matches!(
            handoff.status,
            ThreadHandoffStatus::Offered
                | ThreadHandoffStatus::Transferring
                | ThreadHandoffStatus::Released
        )
        && &handoff.target_environment_id != local_env
    {
        anyhow::bail!(
            "handoff {} targets environment {}, not {local_env}",
            payload.handoff_id,
            handoff.target_environment_id
        );
    }
    Ok(())
}

fn check_handoff_existing_thread(
    existing: &ThreadShell,
    incoming_fencing: Option<&LinkOrigin>,
    source_env: &EnvironmentId,
) -> Result<()> {
    if existing.link_origin.as_ref().is_some_and(|o| o.fenced)
        && let Some(err) = check_link_origin_for_thread(incoming_fencing, existing)
    {
        anyhow::bail!("{err}");
    }
    if let Some(origin) = incoming_fencing {
        match existing.handoff.as_ref() {
            Some(handoff) if handoff.status == ThreadHandoffStatus::Released => {
                if &handoff.target_environment_id != source_env {
                    anyhow::bail!(
                        "fenced handback from {source_env} does not match released target {}",
                        handoff.target_environment_id
                    );
                }
            }
            _ => {
                if let Some(err) = check_link_origin_for_thread(Some(origin), existing) {
                    anyhow::bail!("{err}");
                }
            }
        }
    }
    Ok(())
}

fn check_link_origin_for_thread(
    fencing_origin: Option<&LinkOrigin>,
    thread: &ThreadShell,
) -> Option<String> {
    let origin = fencing_origin?;
    let matches = thread.link_origin.as_ref().is_some_and(|existing| {
        existing.source_environment_id == origin.source_environment_id
            && existing.link_id == origin.link_id
    });
    if matches {
        None
    } else {
        Some(format!(
            "fenced link origin ({}/{}) may only mutate threads started by that same link",
            origin.source_environment_id, origin.link_id
        ))
    }
}

fn checkpoint_recovery(conn: &Connection, thread: &ThreadId) -> Result<Option<(String, bool)>> {
    Ok(conn.query_row(
        "SELECT run_id,files_pending FROM checkpoint_recovery WHERE thread_id=?1",
        [thread.as_str()], |row| Ok((row.get(0)?,row.get(1)?)),
    ).optional()?)
}

fn checkpoint_recovery_error(conn: &Connection, thread: &ThreadId) -> Result<Option<String>> {
    Ok(checkpoint_recovery(conn, thread)?.map(|(target, _)| {
        format!("Checkpoint restoration incomplete. Retry checkpoint {target} before continuing.")
    }))
}

fn plan_checkpoint_rewind(
    conn: &Connection,
    thread: &ThreadShell,
    target: &RunRecord,
    runs: &[RunRecord],
    retry_unconfirmed: bool,
    supports_checkpoint_rewind: bool,
) -> Result<Option<cgear_contracts::ProviderCheckpointRewind>> {
    // Queue reordering changes delivery order without changing runs.ordinal.
    // Compare the durable dispatch positions before deciding a restore is file-only.
    let mut query = conn.prepare(
        "SELECT b.run_id,b.native_turn_id,b.rewound_to,s.native_thread_id,s.driver,
                s.provider_instance_id,b.dispatch_order
         FROM provider_turn_bindings b JOIN provider_sessions s ON s.session_id=b.session_id
         JOIN runs r ON r.id=b.run_id WHERE r.thread_id=?1 AND s.thread_id=?1")?;
    let bindings = query.query_map([thread.id.as_str()], |row| {
        Ok((row.get::<_,String>(0)?, (
            row.get::<_,Option<String>>(1)?, row.get::<_,Option<String>>(2)?,
            row.get::<_,Option<String>>(3)?, row.get::<_,String>(4)?, row.get::<_,String>(5)?,
            row.get::<_,i64>(6)?)))
    })?.collect::<rusqlite::Result<HashMap<_,_>>>()?;
    let boundary = bindings.get(target.id.as_str()).map(|b| b.5);
    let mut affected = Vec::new();
    for run in runs {
        let binding = bindings.get(run.id.as_str());
        if binding.is_some_and(|b| b.1.is_some()) {
            anyhow::ensure!(run.id != target.id, "checkpoint rollback refused: target already rewound");
            continue;
        }
        if run.status == RunStatus::Cancelled && run.started_at.is_none() && binding.is_none() {
            continue;
        }
        match (boundary, binding) {
            (Some(order), Some(b)) if b.5 < order => continue,
            (Some(_), Some(_)) => {}
            (None, Some(_)) => anyhow::bail!("checkpoint rollback refused: missing checkpoint binding"),
            (_, None) if run.ordinal < target.ordinal => continue,
            _ => {}
        }
        affected.push(run);
    }
    affected.sort_by_key(|r| bindings.get(r.id.as_str()).map(|b| b.5));
    // Restoring the latest snapshot changes files only; no provider turns are removed.
    if affected.len() <= 1 {
        return Ok(None);
    }
    let latest = ProjectionStore::get_latest_provider_session(conn, &thread.id)?
        .context("checkpoint rollback refused: no provider session")?;
    let native = latest.native_thread_id.context("checkpoint rollback refused: missing native thread")?;
    let latest_driver = crate::projection::enum_to_str(&latest.driver)?;
    anyhow::ensure!(
        supports_checkpoint_rewind && latest.provider_instance_id == thread.provider_instance_id,
        "checkpoint rollback refused: unsupported or changed provider"
    );
    let mut turns = Vec::new();
    for run in affected {
        let (turn_id, _, native_id, driver, instance, _) = bindings.get(run.id.as_str())
            .context("checkpoint rollback refused: missing provider turn binding")?;
        anyhow::ensure!(native_id.as_ref() == Some(&native) && driver == &latest_driver
            && instance == latest.provider_instance_id.as_str()
            && run.provider_instance_id == latest.provider_instance_id,
            "checkpoint rollback refused: provider thread changed");
        turns.push((run.id.clone(), turn_id.clone().context("checkpoint rollback refused: unknown native turn")?));
    }
    Ok(Some(cgear_contracts::ProviderCheckpointRewind {
        retry_unconfirmed, session_id: latest.session_id, thread_id: thread.id.clone(), native_thread_id: native, turns,
    }))
}

pub fn setup_authorized(conn: &Connection, thread: &ThreadShell, ceiling: RuntimeMode) -> Result<bool> {
    if thread.archived_at.is_some() || thread.settled_at.is_some()
        || check_handoff_mutation_lock(thread).is_some()
        || thread.link_origin.as_ref().is_some_and(|link| link.fenced)
    {
        return Ok(false);
    }
    if thread.created_by != Actor::Agent {
        return Ok(thread.created_by == Actor::User);
    }
    let parent = match &thread.lineage.parent_thread_id {
        Some(id) => ProjectionStore::get_thread_shell(conn, id)?,
        None => Some(thread.clone()),
    };
    Ok(ceiling == RuntimeMode::FullAccess && parent.is_some_and(|asker|
        asker.runtime_mode == RuntimeMode::FullAccess && asker.interaction_mode == InteractionMode::Default
            && asker.archived_at.is_none() && !asker.link_origin.is_some_and(|link| link.fenced)))
}

pub fn check_handoff_mutation_lock(thread: &ThreadShell) -> Option<String> {
    let handoff = thread.handoff.as_ref()?;
    match handoff.status {
        ThreadHandoffStatus::Released => Some(format!(
            "thread {} has been handed off to {} and is read-only",
            thread.id, handoff.target_environment_id
        )),
        ThreadHandoffStatus::Offered | ThreadHandoffStatus::Transferring => Some(format!(
            "thread {} is currently locked for handoff to {}",
            thread.id, handoff.target_environment_id
        )),
        ThreadHandoffStatus::Adopted
        | ThreadHandoffStatus::Cancelled
        | ThreadHandoffStatus::Failed => None,
    }
}

fn bound_portable_items(items: &[TurnItem], max_bytes: usize) -> Vec<TurnItem> {
    let mut selected = Vec::new();
    let mut used_bytes = 0usize;

    for item in items.iter().rev() {
        if selected.len() >= MAX_PORTABLE_ITEMS {
            break;
        }
        let portable = match item {
            TurnItem::UserMessage {
                id,
                thread_id,
                created_by,
                creation_source,
                sender_thread_id,
                notification,
                text,
                created_at,
                ..
            } if !text.trim().is_empty() => TurnItem::UserMessage {
                id: id.clone(),
                thread_id: thread_id.clone(),
                run_id: None,
                created_by: *created_by,
                creation_source: *creation_source,
                notification: notification.clone(),
                sender_thread_id: sender_thread_id.clone(),
                text: text.clone(),
                attachments: Vec::new(),
                created_at: created_at.clone(),
            },
            TurnItem::AssistantMessage {
                id,
                thread_id,
                text,
                created_at,
                updated_at,
                ..
            } if !text.trim().is_empty() => TurnItem::AssistantMessage {
                id: id.clone(),
                thread_id: thread_id.clone(),
                run_id: None,
                text: text.clone(),
                streaming: false,
                created_at: created_at.clone(),
                updated_at: updated_at.clone(),
            },
            _ => continue,
        };

        let Some((label, text)) = portable_line(&portable) else { continue };
        let overhead = label.len() + ":\n".len();
        let text_len = text.len() + overhead + "\n\n".len();
        if used_bytes + text_len > max_bytes {
            if selected.is_empty() {
                let budget = max_bytes.saturating_sub(overhead);
                let truncated = truncate_utf8_suffix(
                    match &portable {
                        TurnItem::UserMessage { text, .. }
                        | TurnItem::AssistantMessage { text, .. } => text,
                        _ => "",
                    },
                    budget,
                );
                let mut clipped = portable;
                match &mut clipped {
                    TurnItem::UserMessage { text, .. }
                    | TurnItem::AssistantMessage { text, .. } => {
                        *text = truncated;
                    }
                    _ => {}
                }
                selected.push(clipped);
            }
            break;
        }
        used_bytes += text_len;
        selected.push(portable);
    }

    selected.reverse();
    selected
}

fn truncate_utf8_suffix(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_owned()
}

fn format_portable_context(items: &[TurnItem], max_bytes: usize) -> String {
    let header =
        "Imported conversation context from a previous environment. Use it as context; do not repeat it unless asked.";
    let body = format_portable_context_body(items, max_bytes.saturating_sub(header.len() + 2));
    if body.is_empty() {
        header.to_owned()
    } else {
        format!("{header}\n\n{body}")
    }
}

fn portable_line(item: &TurnItem) -> Option<(&'static str, &str)> {
    match item {
        TurnItem::UserMessage { created_by, text, .. } => {
            let role = match created_by {
                Actor::User => "User",
                Actor::Agent => "Agent",
                Actor::System => "System",
            };
            Some((role, text))
        }
        TurnItem::AssistantMessage { text, .. } => Some(("Assistant", text)),
        _ => None,
    }
}

fn format_portable_context_body(items: &[TurnItem], max_bytes: usize) -> String {
    let mut out = String::new();
    for item in items {
        let Some((label, text)) = portable_line(item) else { continue };
        let sep = if out.is_empty() { "" } else { "\n\n" };
        let chunk = format!("{sep}{label}:\n{text}");
        if out.len() + chunk.len() > max_bytes {
            break;
        }
        out.push_str(&chunk);
    }
    out
}

fn turn_item_id(item: &TurnItem) -> &TurnItemId {
    match item {
        TurnItem::UserMessage { id, .. }
        | TurnItem::AssistantMessage { id, .. }
        | TurnItem::Reasoning { id, .. }
        | TurnItem::ToolCall { id, .. }
        | TurnItem::RuntimeRequest { id, .. }
        | TurnItem::Error { id, .. }
        | TurnItem::SystemNote { id, .. }
        | TurnItem::SecretRequest { id, .. } => id,
    }
}

fn turn_item_run_id(item: &TurnItem) -> Option<&RunId> {
    match item {
        TurnItem::UserMessage { run_id, .. }
        | TurnItem::AssistantMessage { run_id, .. }
        | TurnItem::Reasoning { run_id, .. }
        | TurnItem::ToolCall { run_id, .. }
        | TurnItem::RuntimeRequest { run_id, .. }
        | TurnItem::Error { run_id, .. }
        | TurnItem::SystemNote { run_id, .. }
        | TurnItem::SecretRequest { run_id, .. } => run_id.as_ref(),
    }
}

fn set_turn_item_thread(item: &mut TurnItem, new_thread_id: ThreadId) {
    match item {
        TurnItem::UserMessage {
            thread_id, run_id, ..
        }
        | TurnItem::AssistantMessage {
            thread_id, run_id, ..
        }
        | TurnItem::Reasoning {
            thread_id, run_id, ..
        }
        | TurnItem::ToolCall {
            thread_id, run_id, ..
        }
        | TurnItem::RuntimeRequest {
            thread_id, run_id, ..
        }
        | TurnItem::Error {
            thread_id, run_id, ..
        }
        | TurnItem::SystemNote {
            thread_id, run_id, ..
        }
        | TurnItem::SecretRequest {
            thread_id, run_id, ..
        } => {
            *thread_id = new_thread_id;
            *run_id = None;
        }
    }
}

fn turn_item_preview(item: &TurnItem) -> Option<String> {
    match item {
        TurnItem::UserMessage { text, .. } | TurnItem::AssistantMessage { text, .. } => {
            Some(preview_text(text))
        }
        _ => None,
    }
}

#[path = "thread_import.rs"]
pub mod thread_import;
