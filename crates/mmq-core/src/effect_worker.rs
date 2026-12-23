use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use mmq_contracts::{
    Actor, AggregateKind, CheckpointRecord, CheckpointStatus, CommandReceiptStatus, CreationSource,
    DelegatedTaskId, DelegatedTaskRecord, DelegatedTaskWorkState, EffectLane, IsoDateTime,
    OrchestrationCommand, OrchestrationEvent, OutboxEffect, ProviderAdapter, ProviderEvent,
    ProviderInstanceDescriptor, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderStatus, ProviderSteerTurnInput, ProviderTurnMessage,
    RequestStatus, RunId, RunStatus, RuntimeRequest, SessionId, ThreadGoalStatus,
    ThreadHandoffStatus, ThreadId, ThreadStatus, WorkspaceBackend,
};
use rusqlite::params;
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio::task::JoinHandle;
use tracing::{debug, error, warn};
use uuid::Uuid;

use crate::event_sink::{InternalWrite, PendingEvent};
use crate::orchestrator::{
    Orchestrator, delegated_completion_text, format_delegated_completion_wake,
};
use crate::projection::{ProjectionStore, ProviderSessionRecord, StoredOutboxEffect};
use crate::settings_store::SettingsStore;
use crate::workspace_hooks::CheckpointEngine;

const WORKER_IDLE_FALLBACK_POLL: Duration = Duration::from_millis(250);

/// Environment variables injected into a provider session/turn for MCP access
/// (e.g., per-run loopback URL + bearer token provided by M3).
#[derive(Debug, Clone, Default)]
pub struct McpEnvInjection {
    pub env: BTreeMap<String, String>,
}

/// Optional factory hook registered by M3 so `mmq-core` can inject per-run MCP
/// credentials into provider sessions without depending on `mmq-server`.
#[async_trait]
pub trait McpSessionFactory: Send + Sync {
    async fn prepare_run(&self, thread_id: &ThreadId, run_id: &RunId) -> Result<McpEnvInjection>;

    async fn revoke_run(&self, run_id: &RunId) {
        let _ = run_id;
    }
}

#[derive(Clone)]
pub struct RegisteredProvider {
    pub adapter: Arc<dyn ProviderAdapter>,
    pub display_name: String,
    pub enabled: bool,
}

/// Registry of active `ProviderAdapter` instances and optional runtime hooks.
#[derive(Clone, Default)]
pub struct ProviderRegistry {
    providers: Arc<RwLock<HashMap<ProviderInstanceId, RegisteredProvider>>>,
    mcp_factory: Arc<RwLock<Option<Arc<dyn McpSessionFactory>>>>,
    workspace_backend: Arc<RwLock<Option<Arc<dyn WorkspaceBackend>>>>,
    checkpoint_engine: Arc<RwLock<Option<Arc<dyn CheckpointEngine>>>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(
        &self,
        adapter: Arc<dyn ProviderAdapter>,
        display_name: impl Into<String>,
        enabled: bool,
    ) {
        let id = adapter.instance_id().clone();
        let mut map = self.providers.write().expect("providers lock poisoned");
        map.insert(
            id,
            RegisteredProvider {
                adapter,
                display_name: display_name.into(),
                enabled,
            },
        );
    }

    pub fn get(&self, instance_id: &ProviderInstanceId) -> Option<RegisteredProvider> {
        let map = self.providers.read().expect("providers lock poisoned");
        map.get(instance_id).cloned()
    }

    pub async fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        let entries: Vec<RegisteredProvider> = {
            let map = self.providers.read().expect("providers lock poisoned");
            map.values().cloned().collect()
        };
        let mut out = Vec::with_capacity(entries.len());
        for entry in entries {
            out.push(descriptor_for_registered(entry).await);
        }
        out
    }

    /// Re-probes one registered provider's live status and model catalog.
    pub async fn refresh_descriptor(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<ProviderInstanceDescriptor> {
        let entry = self.get(instance_id)?;
        Some(descriptor_for_registered(entry).await)
    }

    pub fn set_mcp_session_factory(&self, factory: Arc<dyn McpSessionFactory>) {
        let mut slot = self.mcp_factory.write().expect("mcp_factory lock poisoned");
        *slot = Some(factory);
    }

    pub fn mcp_session_factory(&self) -> Option<Arc<dyn McpSessionFactory>> {
        let slot = self.mcp_factory.read().expect("mcp_factory lock poisoned");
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
}

async fn descriptor_for_registered(entry: RegisteredProvider) -> ProviderInstanceDescriptor {
    let (status, models) = if !entry.enabled {
        (
            ProviderStatus::Unavailable {
                reason: "disabled".to_owned(),
            },
            Vec::new(),
        )
    } else {
        match entry.adapter.list_models().await {
            Ok(models) => (ProviderStatus::Ready, models),
            Err(err) => (
                ProviderStatus::Error {
                    message: err.to_string(),
                },
                Vec::new(),
            ),
        }
    };
    ProviderInstanceDescriptor {
        instance_id: entry.adapter.instance_id().clone(),
        driver: entry.adapter.driver(),
        display_name: entry.display_name,
        enabled: entry.enabled,
        status,
        capabilities: entry.adapter.capabilities(),
        models,
    }
}

struct ActiveSession {
    session_id: SessionId,
    provider_instance_id: ProviderInstanceId,
    adapter: Arc<dyn ProviderAdapter>,
    ingestor: JoinHandle<()>,
}

/// Manages active provider sessions per thread and spawns `ProviderEventIngestor`
/// tasks that stream normalized `ProviderEvent`s back into `Orchestrator`.
#[derive(Clone)]
pub struct ProviderSessionManager {
    registry: ProviderRegistry,
    orchestrator: Orchestrator,
    sessions: Arc<AsyncMutex<HashMap<ThreadId, ActiveSession>>>,
}

impl ProviderSessionManager {
    pub fn new(registry: ProviderRegistry, orchestrator: Orchestrator) -> Self {
        Self {
            registry,
            orchestrator,
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    pub async fn get_active(
        &self,
        thread_id: &ThreadId,
    ) -> Option<(SessionId, Arc<dyn ProviderAdapter>)> {
        let map = self.sessions.lock().await;
        map.get(thread_id)
            .map(|s| (s.session_id.clone(), Arc::clone(&s.adapter)))
    }

    pub async fn ensure_session(
        &self,
        thread_id: &ThreadId,
        provider_instance_id: &ProviderInstanceId,
        input: ProviderOpenSessionInput,
    ) -> Result<(SessionId, Arc<dyn ProviderAdapter>)> {
        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(thread_id)
            && &existing.provider_instance_id == provider_instance_id
        {
            return Ok((existing.session_id.clone(), Arc::clone(&existing.adapter)));
        }

        if let Some(stale) = map.remove(thread_id) {
            let _ = stale.adapter.close_session(&stale.session_id).await;
            stale.ingestor.abort();
            mark_session_stopped(&self.orchestrator, &stale.session_id);
        }

        let registered = self
            .registry
            .get(provider_instance_id)
            .ok_or_else(|| anyhow::anyhow!("provider instance {provider_instance_id} not registered"))?;
        if !registered.enabled {
            anyhow::bail!("provider instance {provider_instance_id} is disabled");
        }

        let adapter = registered.adapter;
        let session_id = input.session_id.clone();
        let runtime_mode = input.runtime_policy.runtime_mode;
        let interaction_mode = input.runtime_policy.interaction_mode;

        let (tx, rx) = mpsc::unbounded_channel();
        let native_thread_id = adapter.open_session(input, tx).await?;

        let now = IsoDateTime::now();
        {
            let mut db = self
                .orchestrator
                .db()
                .lock()
                .expect("database mutex poisoned");
            db.transaction(|tx| -> Result<()> {
                ProjectionStore::upsert_provider_session(
                    tx,
                    &ProviderSessionRecord {
                        session_id: session_id.clone(),
                        thread_id: thread_id.clone(),
                        provider_instance_id: provider_instance_id.clone(),
                        driver: adapter.driver(),
                        native_thread_id: Some(native_thread_id),
                        status: "ready".to_owned(),
                        runtime_mode,
                        interaction_mode,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        closed_at: None,
                    },
                )
            })?;
        }

        let ingestor = ProviderEventIngestor::spawn(
            self.orchestrator.clone(),
            self.registry.clone(),
            Arc::clone(&self.sessions),
            thread_id.clone(),
            session_id.clone(),
            rx,
        );

        map.insert(
            thread_id.clone(),
            ActiveSession {
                session_id: session_id.clone(),
                provider_instance_id: provider_instance_id.clone(),
                adapter: Arc::clone(&adapter),
                ingestor,
            },
        );

        Ok((session_id, adapter))
    }

    pub async fn close_session(&self, thread_id: &ThreadId, session_id: &SessionId) -> Result<()> {
        let removed = {
            let mut map = self.sessions.lock().await;
            match map.get(thread_id) {
                Some(s) if &s.session_id == session_id => map.remove(thread_id),
                _ => None,
            }
        };
        if let Some(active) = removed {
            let _ = active.adapter.close_session(&active.session_id).await;
            active.ingestor.abort();
        }
        mark_session_stopped(&self.orchestrator, session_id);
        Ok(())
    }

    pub async fn shutdown_all(&self) {
        let entries: Vec<ActiveSession> = {
            let mut map = self.sessions.lock().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for active in entries {
            let _ = active.adapter.close_session(&active.session_id).await;
            active.ingestor.abort();
            mark_session_stopped(&self.orchestrator, &active.session_id);
        }
    }
}

fn mark_session_stopped(orchestrator: &Orchestrator, session_id: &SessionId) {
    let now = IsoDateTime::now();
    let mut db = orchestrator.db().lock().expect("database mutex poisoned");
    let _ = db.connection_mut().execute(
        "UPDATE provider_sessions SET status = 'stopped', closed_at = ?1, updated_at = ?1 WHERE session_id = ?2",
        params![now.as_str(), session_id.as_str()],
    );
}

/// Background task forwarding normalized `ProviderEvent`s from one provider session
/// into `Orchestrator`.
pub struct ProviderEventIngestor;

impl ProviderEventIngestor {
    fn spawn(
        orchestrator: Orchestrator,
        registry: ProviderRegistry,
        sessions: Arc<AsyncMutex<HashMap<ThreadId, ActiveSession>>>,
        thread_id: ThreadId,
        session_id: SessionId,
        mut rx: mpsc::UnboundedReceiver<ProviderEvent>,
    ) -> JoinHandle<()> {
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                let run_to_revoke = match &event {
                    ProviderEvent::TurnSettled { run_id, .. }
                    | ProviderEvent::TurnFailed { run_id, .. } => Some(run_id.clone()),
                    _ => None,
                };
                let is_closed = matches!(&event, ProviderEvent::SessionClosed { .. });

                if let Err(err) = orchestrator.ingest_provider_event(event).await {
                    error!(
                        thread_id = %thread_id,
                        session_id = %session_id,
                        error = %err,
                        "failed to ingest provider event"
                    );
                }

                if let Some(run_id) = run_to_revoke
                    && let Some(factory) = registry.mcp_session_factory()
                {
                    factory.revoke_run(&run_id).await;
                }

                if is_closed {
                    let mut map = sessions.lock().await;
                    if let Some(active) = map.get(&thread_id)
                        && active.session_id == session_id
                    {
                        map.remove(&thread_id);
                    }
                    break;
                }
            }
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecoverySummary {
    pub interrupted_runs: usize,
    pub interrupted_threads: usize,
    pub cancelled_requests: usize,
    pub interrupted_tasks: usize,
    pub settled_effects: usize,
    pub stopped_sessions: usize,
    pub continued_threads: usize,
}

pub const MAX_RESTART_RESENDS: u32 = 3;
pub const MAX_RESTART_RESUME_AGE_SECS: i64 = 300;
const MAX_AUTO_RESUME_GOAL_ITERATIONS: u32 = 20;
const RESTART_INTERRUPTED_REASON: &str = "interrupted by server restart";
const RESTART_CONTINUATION_TEXT: &str = "Note: mmq-server restarted. Review current workspace/git state and continue the interrupted work.";

#[derive(Debug, Clone, Copy)]
enum RecoveryTrigger {
    Shutdown,
    Startup,
}

struct RestartContinuationCandidate {
    thread_id: ThreadId,
    goal_objective: Option<String>,
    delegated_task_id: Option<DelegatedTaskId>,
}

fn build_restart_continuation_text(goal_objective: Option<&str>) -> String {
    match goal_objective {
        Some(objective) => format!(
            "{RESTART_CONTINUATION_TEXT}\n\nActive goal: {objective}\n\nContinue working toward the active goal and emit <!-- GOAL_COMPLETE --> once every deliverable is verified."
        ),
        None => RESTART_CONTINUATION_TEXT.to_owned(),
    }
}

/// Startup/shutdown recovery service: marks runs, tasks, requests, sessions, and unsettled
/// outbox rows left over from a prior process as interrupted. Only startup recovery
/// enqueues automatic continuation turns for recently interrupted active threads.
pub struct ProviderRuntimeRecoveryService;

impl ProviderRuntimeRecoveryService {
    /// Startup recovery: reconciles interrupted runtime state and enqueues automatic
    /// restart continuations for eligible active threads (parent, `/goal`, and delegated children).
    pub async fn recover_on_startup(orchestrator: &Orchestrator) -> Result<RecoverySummary> {
        let mut summary = reconcile_interrupted_state(orchestrator, RecoveryTrigger::Startup)?;
        summary.continued_threads = continue_interrupted_threads_on_startup(orchestrator).await?;
        Ok(summary)
    }

    /// Graceful shutdown reconciliation. Records interruption context for the next boot,
    /// but NEVER enqueues continuation messages.
    pub fn recover_on_shutdown(orchestrator: &Orchestrator) -> Result<RecoverySummary> {
        reconcile_interrupted_state(orchestrator, RecoveryTrigger::Shutdown)
    }
}

fn reconcile_interrupted_state(
    orchestrator: &Orchestrator,
    trigger: RecoveryTrigger,
) -> Result<RecoverySummary> {
    tracing::debug!(?trigger, "reconciling interrupted provider runtime state");
    let now = IsoDateTime::now();
    let reason = RESTART_INTERRUPTED_REASON.to_owned();
    let mut summary = RecoverySummary::default();
    let mut interrupted_run_by_thread: HashMap<ThreadId, RunId> = HashMap::new();

    orchestrator.event_sink().write_internal_with(|tx| {
        let mut events = Vec::new();

        // 1. Mark running runs and unstarted thread-active runs as interrupted, while preserving
        //    queued follow-up user runs so waiting messages survive server restarts.
        let thread_active_runs: HashMap<ThreadId, Option<RunId>> =
            ProjectionStore::list_threads(tx, true)?
                .into_iter()
                .map(|t| (t.id, t.active_run_id))
                .collect();
        let active_runs = ProjectionStore::list_active_runs(tx)?;
        for mut run in active_runs {
            let is_thread_active_run = thread_active_runs
                .get(&run.thread_id)
                .and_then(Option::as_ref)
                .is_some_and(|active_id| active_id == &run.id);
            if run.status == RunStatus::Queued && !is_thread_active_run {
                continue;
            }
            run.status = RunStatus::Interrupted;
            run.completed_at = Some(now.clone());
            run.error = Some(reason.clone());
            ProjectionStore::record_restart_interruption(
                tx,
                &run.thread_id,
                Some(&run.id),
                &now,
            )?;
            interrupted_run_by_thread.insert(run.thread_id.clone(), run.id.clone());
            events.push(PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: run.thread_id.to_string(),
                event: OrchestrationEvent::RunUpdated { run },
            });
            summary.interrupted_runs += 1;
        }

        // 2. Mark threads that were running/waiting_approval or holding active_run_id.
        let threads = ProjectionStore::list_threads(tx, true)?;
        for mut thread in threads {
            let pending_reqs = ProjectionStore::list_pending_requests(tx, &thread.id)?;
            for mut req in pending_reqs {
                req.status = RequestStatus::Cancelled;
                req.resolved_at = Some(now.clone());
                events.push(PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread.id.to_string(),
                    event: OrchestrationEvent::RuntimeRequestUpdated { request: req },
                });
                summary.cancelled_requests += 1;
            }

            let tasks = ProjectionStore::list_delegated_tasks(tx, &thread.id)?;
            for mut task in tasks {
                if task.status.is_active() {
                    task.status = RunStatus::Interrupted;
                    task.work_state = DelegatedTaskWorkState::Failed;
                    task.summary = Some(reason.clone());
                    task.has_pending_approval = false;
                    task.has_pending_question = false;
                    task.updated_at = now.clone();
                    task.completed_at = Some(now.clone());
                    events.push(PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: task.parent_thread_id.to_string(),
                        event: OrchestrationEvent::DelegatedTaskUpdated { task },
                    });
                    summary.interrupted_tasks += 1;
                }
            }

            if thread.active_run_id.is_some()
                || matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                )
                || thread.pending_request_count > 0
            {
                if !interrupted_run_by_thread.contains_key(&thread.id) {
                    let interrupted_run_id = thread
                        .active_run_id
                        .clone()
                        .or_else(|| thread.latest_run_id.clone());
                    ProjectionStore::record_restart_interruption(
                        tx,
                        &thread.id,
                        interrupted_run_id.as_ref(),
                        &now,
                    )?;
                }
                thread.active_run_id = None;
                thread.pending_request_count = 0;
                thread.status = ThreadStatus::Interrupted;
                thread.last_error = Some(reason.clone());
                thread.updated_at = now.clone();
                events.push(PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread.id.to_string(),
                    event: OrchestrationEvent::ThreadUpdated { thread },
                });
                summary.interrupted_threads += 1;
            }
        }

        // 3. Settle unsettled process-bound outbox rows as failed; preserve durable effects
        //    (resetting any in-flight 'running' durable effect back to 'pending' so it retries).
        let affected_effects = tx.execute(
            "UPDATE effect_outbox
             SET status = 'failed', completed_at = ?1, updated_at = ?1, last_error = ?2
             WHERE status IN ('pending', 'running')
               AND effect_type IN ('startTurn', 'steerTurn', 'interruptTurn', 'respondRuntimeRequest', 'closeSession')",
            params![now.as_str(), reason],
        )?;
        tx.execute(
            "UPDATE effect_outbox
             SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1
             WHERE status = 'running'
               AND effect_type IN ('deliverDelegatedResult', 'notifyDelegatedQuestion', 'captureCheckpoint')",
            params![now.as_str()],
        )?;
        summary.settled_effects = affected_effects;

        // 4. Mark any non-closed provider sessions as stopped.
        let affected_sessions = tx.execute(
            "UPDATE provider_sessions
             SET status = 'stopped', closed_at = ?1, updated_at = ?1
             WHERE status IN ('starting', 'ready', 'running', 'waiting')",
            params![now.as_str()],
        )?;
        summary.stopped_sessions = affected_sessions;

        Ok(InternalWrite {
            events,
            ..Default::default()
        })
    })?;

    Ok(summary)
}

async fn continue_interrupted_threads_on_startup(orchestrator: &Orchestrator) -> Result<usize> {
    let candidates: Vec<RestartContinuationCandidate> = {
        let db = orchestrator.db().lock().expect("database mutex poisoned");
        let conn = db.connection();
        let states = ProjectionStore::list_restart_recovery_states(conn)?;
        let mut candidates = Vec::new();
        for state in states {
            if state.continuation_count >= MAX_RESTART_RESENDS {
                continue;
            }
            if !state
                .interrupted_at
                .is_within_age_secs(MAX_RESTART_RESUME_AGE_SECS)
            {
                continue;
            }
            let Some(thread) = ProjectionStore::get_thread_shell(conn, &state.thread_id)? else {
                continue;
            };
            if thread.archived_at.is_some() {
                continue;
            }
            if let Some(handoff) = thread.handoff.as_ref()
                && matches!(
                    handoff.status,
                    ThreadHandoffStatus::Offered
                        | ThreadHandoffStatus::Transferring
                        | ThreadHandoffStatus::Released
                )
            {
                continue;
            }
            if thread.status != ThreadStatus::Interrupted
                || thread.last_error.as_deref() != Some(RESTART_INTERRUPTED_REASON)
                || thread.active_run_id.is_some()
            {
                continue;
            }
            if let Some(goal) = thread.goal.as_ref()
                && (goal.status != ThreadGoalStatus::Active
                    || goal.iterations >= MAX_AUTO_RESUME_GOAL_ITERATIONS)
            {
                continue;
            }
            let delegated_task_id = match ProjectionStore::find_delegated_task_by_child_thread(
                conn,
                &thread.id,
            )? {
                Some(task) => {
                    if matches!(task.status, RunStatus::Cancelled | RunStatus::Completed)
                        || matches!(
                            task.work_state,
                            DelegatedTaskWorkState::Cancelled
                                | DelegatedTaskWorkState::Completed
                                | DelegatedTaskWorkState::ResultAvailable
                        )
                    {
                        continue;
                    }
                    Some(task.task_id)
                }
                None => None,
            };
            candidates.push(RestartContinuationCandidate {
                thread_id: thread.id,
                goal_objective: thread
                    .goal
                    .as_ref()
                    .filter(|goal| goal.status == ThreadGoalStatus::Active)
                    .map(|goal| goal.objective.clone()),
                delegated_task_id,
            });
        }
        candidates
    };

    let mut continued = 0usize;
    for candidate in candidates {
        let text = build_restart_continuation_text(candidate.goal_objective.as_deref());
        let run_id = RunId::generate();
        match orchestrator
            .enqueue_restart_continuation(
                candidate.thread_id.clone(),
                run_id,
                text,
                candidate.delegated_task_id.clone(),
            )
            .await
        {
            Ok(receipt) if receipt.status == CommandReceiptStatus::Accepted => {
                continued += 1;
            }
            Ok(receipt) => {
                warn!(
                    thread_id = %candidate.thread_id,
                    error = receipt.error.as_deref().unwrap_or("rejected"),
                    "skipped automatic restart continuation"
                );
            }
            Err(err) => {
                warn!(
                    thread_id = %candidate.thread_id,
                    error = %err,
                    "failed to enqueue automatic restart continuation"
                );
            }
        }
    }
    Ok(continued)
}

/// Lane-separated outbox executor.
///
/// Runs independent worker loops for `TurnStart`, `Control`, and `Notification` so a
/// hung turn start never blocks `InterruptTurn`, `RespondRuntimeRequest`, or `CloseSession`.
/// Within each lane, at most one effect per thread runs at a time to preserve ordering.
pub struct EffectWorker {
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    lane_handles: Vec<JoinHandle<()>>,
    session_manager: ProviderSessionManager,
}

impl EffectWorker {
    pub fn start(orchestrator: Orchestrator, registry: ProviderRegistry) -> Self {
        let session_manager = ProviderSessionManager::new(registry.clone(), orchestrator.clone());
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let busy_threads = Arc::new(StdMutex::new(HashMap::<EffectLane, Vec<ThreadId>>::new()));

        let lanes = [
            EffectLane::TurnStart,
            EffectLane::Control,
            EffectLane::Notification,
        ];
        let mut lane_handles = Vec::with_capacity(lanes.len());
        for lane in lanes {
            let worker_id = format!("worker_{lane:?}_{}", Uuid::new_v4());
            let orch = orchestrator.clone();
            let reg = registry.clone();
            let sm = session_manager.clone();
            let busy = Arc::clone(&busy_threads);
            let rx = shutdown_rx.clone();

            lane_handles.push(tokio::spawn(async move {
                run_lane_loop(lane, worker_id, orch, reg, sm, busy, rx).await;
            }));
        }

        Self {
            shutdown_tx,
            lane_handles,
            session_manager,
        }
    }

    pub fn session_manager(&self) -> &ProviderSessionManager {
        &self.session_manager
    }

    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        for handle in self.lane_handles {
            let _ = handle.await;
        }
        self.session_manager.shutdown_all().await;
    }
}

async fn run_lane_loop(
    lane: EffectLane,
    worker_id: String,
    orchestrator: Orchestrator,
    registry: ProviderRegistry,
    session_manager: ProviderSessionManager,
    busy_threads: Arc<StdMutex<HashMap<EffectLane, Vec<ThreadId>>>>,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    let notifier = orchestrator.hub().lane_notifier(lane);

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        // Register notification future before claiming so wakeups between DB read and await aren't lost.
        let notified = notifier.notified();
        tokio::pin!(notified);

        let claimed = {
            let busy_list = {
                let map = busy_threads.lock().expect("busy_threads mutex poisoned");
                map.get(&lane).cloned().unwrap_or_default()
            };
            let now = IsoDateTime::now();
            let mut db = orchestrator.db().lock().expect("database mutex poisoned");
            db.transaction(|tx| -> Result<Option<StoredOutboxEffect>> {
                ProjectionStore::claim_next_outbox_effect(tx, lane, &worker_id, &busy_list, &now)
            })
        };

        let effect = match claimed {
            Ok(Some(eff)) => eff,
            Ok(None) => {
                tokio::select! {
                    _ = &mut notified => {}
                    _ = tokio::time::sleep(WORKER_IDLE_FALLBACK_POLL) => {}
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
                continue;
            }
            Err(err) => {
                error!(lane = ?lane, error = %err, "failed to claim outbox effect");
                tokio::time::sleep(WORKER_IDLE_FALLBACK_POLL).await;
                continue;
            }
        };

        let thread_id = effect.thread_id.clone();
        {
            let mut map = busy_threads.lock().expect("busy_threads mutex poisoned");
            map.entry(lane).or_default().push(thread_id.clone());
        }

        let orch_exec = orchestrator.clone();
        let reg_exec = registry.clone();
        let sm_exec = session_manager.clone();
        let busy_exec = Arc::clone(&busy_threads);

        // Spawn execution per claimed effect so multiple threads in the same lane run concurrently
        // while same-thread effects stay serialized within the lane.
        let notify_done = Arc::clone(&notifier);
        tokio::spawn(async move {
            let res = execute_effect(&orch_exec, &reg_exec, &sm_exec, &effect).await;
            let now = IsoDateTime::now();
            let err_msg = res.as_ref().err().map(ToString::to_string);
            if let Some(ref e) = err_msg {
                warn!(
                    lane = ?lane,
                    effect_id = %effect.effect_id,
                    thread_id = %effect.thread_id,
                    error = %e,
                    "outbox effect execution failed"
                );
            } else {
                debug!(
                    lane = ?lane,
                    effect_id = %effect.effect_id,
                    thread_id = %effect.thread_id,
                    "outbox effect succeeded"
                );
            }

            {
                let mut db = orch_exec.db().lock().expect("database mutex poisoned");
                let _ = db.transaction(|tx| -> Result<()> {
                    ProjectionStore::settle_outbox_effect(
                        tx,
                        &effect.effect_id,
                        res.is_ok(),
                        err_msg.as_deref(),
                        &now,
                    )
                });
            }

            {
                let mut map = busy_exec.lock().expect("busy_threads mutex poisoned");
                if let Some(list) = map.get_mut(&lane)
                    && let Some(pos) = list.iter().position(|t| t == &thread_id)
                {
                    list.swap_remove(pos);
                }
            }
            notify_done.notify_waiters();
        });
    }
}

async fn execute_effect(
    orchestrator: &Orchestrator,
    registry: &ProviderRegistry,
    session_manager: &ProviderSessionManager,
    stored: &StoredOutboxEffect,
) -> Result<()> {
    match &stored.effect {
        OutboxEffect::StartTurn {
            thread_id,
            run_id,
            prompt,
        } => {
            let (thread, run, project) = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                let conn = db.connection();
                let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
                    return Ok(());
                };
                let Some(run) = ProjectionStore::get_run(conn, run_id)? else {
                    return Ok(());
                };
                let project = ProjectionStore::get_project_shell(conn, &thread.project_id)?;
                (thread, run, project)
            };

            if run.status.is_terminal() {
                return Ok(());
            }

            let mut env = BTreeMap::new();
            if let Some(factory) = registry.mcp_session_factory() {
                match factory.prepare_run(thread_id, run_id).await {
                    Ok(injection) => {
                        env.extend(injection.env);
                    }
                    Err(err) => {
                        warn!(run_id = %run_id, error = %err, "mcp prepare_run failed");
                    }
                }
            }

            let cwd = thread
                .workspace
                .as_ref()
                .map(|ws| ws.root_path.clone())
                .filter(|p| !p.trim().is_empty())
                .or_else(|| project.map(|p| p.workspace_root));

            let policy = ProviderRuntimePolicy {
                runtime_mode: run.runtime_mode,
                interaction_mode: run.interaction_mode,
                cwd,
                max_runtime_mode: Some(orchestrator.config().host_max_runtime_mode),
                env,
            };

            let extra_mcp_servers = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                SettingsStore::list_mcp_servers(db.connection())
                    .map(|servers| {
                        servers
                            .into_iter()
                            .filter(|server| server.enabled)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            };

            let open_input = ProviderOpenSessionInput {
                session_id: SessionId::generate(),
                thread_id: thread_id.clone(),
                model_selection: run.model_selection.clone(),
                runtime_policy: policy.clone(),
                native_thread_id: thread.active_provider_thread_id.clone(),
                extra_mcp_servers,
            };

            let start_result = async {
                let (session_id, adapter) = session_manager
                    .ensure_session(thread_id, &run.provider_instance_id, open_input)
                    .await?;

                // Re-check run status after async session startup so an interrupt
                // arriving during open_session cannot be bypassed by start_turn.
                let still_active = {
                    let db = orchestrator.db().lock().expect("database mutex poisoned");
                    ProjectionStore::get_run(db.connection(), run_id)?
                        .is_some_and(|current| !current.status.is_terminal())
                };
                if !still_active {
                    return Ok::<(), anyhow::Error>(());
                }

                let attachments = match orchestrator.attachment_store() {
                    Some(store) => store.hydrate_attachments(&run.attachments),
                    None => run.attachments.clone(),
                };
                let start_input = ProviderStartTurnInput {
                    session_id,
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    model_selection: run.model_selection.clone(),
                    runtime_policy: policy,
                    message: ProviderTurnMessage {
                        text: prompt.clone(),
                        sender_thread_id: thread.lineage.parent_thread_id.clone(),
                        created_by: run.created_by,
                        creation_source: run.creation_source,
                    },
                    attachments,
                };
                adapter.start_turn(start_input).await?;
                Ok::<(), anyhow::Error>(())
            }
            .await;

            if let Err(err) = start_result {
                let _ = orchestrator
                    .ingest_provider_event(ProviderEvent::TurnFailed {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        native_turn_id: None,
                        message: err.to_string(),
                        code: Some("turn_start_failed".to_owned()),
                        retryable: false,
                        failed_at: IsoDateTime::now(),
                    })
                    .await;
                return Err(err);
            }
            Ok(())
        }
        OutboxEffect::SteerTurn {
            thread_id,
            run_id,
            text,
            ..
        } => {
            let steer_result = match session_manager.get_active(thread_id).await {
                None => Err(anyhow::anyhow!("no active session for thread {thread_id}")),
                Some((session_id, adapter)) => {
                    if !adapter.capabilities().turns.supports_active_steering {
                        Err(anyhow::anyhow!(
                            "provider adapter for thread {thread_id} does not support active steering"
                        ))
                    } else {
                        adapter
                            .steer_turn(ProviderSteerTurnInput {
                                session_id,
                                thread_id: thread_id.clone(),
                                run_id: run_id.clone(),
                                message: ProviderTurnMessage {
                                    text: text.clone(),
                                    sender_thread_id: None,
                                    created_by: Actor::User,
                                    creation_source: CreationSource::Client,
                                },
                            })
                            .await
                            .map_err(Into::into)
                    }
                }
            };
            if let Err(err) = steer_result {
                warn!(
                    thread_id = %thread_id,
                    run_id = %run_id,
                    error = %err,
                    "steer failed or unsupported; falling back to queued follow-up turn"
                );
                let receipt = orchestrator
                    .dispatch(OrchestrationCommand::RunSendMessage {
                        command_id: mmq_contracts::CommandId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: RunId::generate(),
                        text: text.clone(),
                        created_by: Actor::User,
                        creation_source: CreationSource::Server,
                        sender_thread_id: None,
                        model_selection: None,
                        queue_if_running: true,
                        attachments: Vec::new(),
                    })
                    .await?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    anyhow::bail!(
                        "steer fallback enqueue failed: {}",
                        receipt.error.unwrap_or_else(|| "rejected".to_owned())
                    );
                }
            }
            Ok(())
        }
        OutboxEffect::InterruptTurn {
            thread_id, run_id, ..
        } => {
            let Some((session_id, adapter)) = session_manager.get_active(thread_id).await else {
                // Session already closed; treat as interrupted.
                return Ok(());
            };
            let _ = adapter
                .interrupt_turn(ProviderInterruptTurnInput {
                    session_id,
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                })
                .await;
            Ok(())
        }
        OutboxEffect::RespondRuntimeRequest {
            thread_id,
            request_id,
            decision,
            feedback,
            answers,
            ..
        } => {
            let Some((session_id, adapter)) = session_manager.get_active(thread_id).await else {
                return Ok(());
            };
            let native_request_id = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                ProjectionStore::get_runtime_request(db.connection(), request_id)?
                    .and_then(|r| r.native_request_id)
            };
            adapter
                .respond_to_request(ProviderRespondRequestInput {
                    session_id,
                    request_id: request_id.clone(),
                    native_request_id,
                    decision: *decision,
                    feedback: feedback.clone(),
                    answers: answers.clone(),
                })
                .await?;
            Ok(())
        }
        OutboxEffect::CloseSession {
            session_id,
            thread_id,
        } => session_manager.close_session(thread_id, session_id).await,
        OutboxEffect::DeliverDelegatedResult {
            parent_thread_id,
            task_id,
            ..
        } => {
            let claimed = {
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<_> {
                    ProjectionStore::claim_notification_for_source(
                        tx,
                        parent_thread_id,
                        "delegated_task",
                        task_id.as_str(),
                    )
                })?
            };
            let Some(entry) = claimed else {
                return Ok(());
            };

            let (parent_thread, task, already_delivered) = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                let conn = db.connection();
                let parent = ProjectionStore::get_thread_shell(conn, parent_thread_id)?;
                let task = ProjectionStore::get_delegated_task(conn, task_id)?;
                // Only skip wakeup if the parent already consumed a completed result via
                // `task_status` (`Completed`) or explicitly cancelled the task (`Cancelled`).
                // Never skip `Failed`: `TurnFailed` sets `work_state = Failed` immediately
                // before the parent has been woken to handle the failure!
                let delivered = task.as_ref().is_some_and(|t| {
                    matches!(
                        t.work_state,
                        mmq_contracts::DelegatedTaskWorkState::Completed
                            | mmq_contracts::DelegatedTaskWorkState::Cancelled
                    )
                });
                (parent, task, delivered)
            };

            if already_delivered {
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    ProjectionStore::mark_notification_delivered(tx, &entry.id, &IsoDateTime::now())
                })?;
                return Ok(());
            }

            let is_result_available = task
                .as_ref()
                .is_some_and(|t| t.work_state == DelegatedTaskWorkState::ResultAvailable);
            let child_thread_id = task.as_ref().map(|t| t.child_thread_id.clone());
            let text = task
                .as_ref()
                .map(format_delegated_completion_wake)
                .unwrap_or_else(|| delegated_completion_text(task_id));
            let mut steered = false;

            if let Some(parent) = parent_thread
                && let Some(active_run_id) = parent.active_run_id
                && parent.status == ThreadStatus::Running
                && let Some((_, adapter)) = session_manager.get_active(parent_thread_id).await
                && adapter.capabilities().turns.supports_active_steering
            {
                let receipt = orchestrator
                    .dispatch(OrchestrationCommand::RunSteer {
                        command_id: mmq_contracts::CommandId::generate(),
                        thread_id: parent_thread_id.clone(),
                        target_run_id: active_run_id,
                        text: text.clone(),
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Server,
                    })
                    .await?;
                if receipt.status == mmq_contracts::CommandReceiptStatus::Accepted {
                    steered = true;
                }
            }

            if !steered {
                orchestrator
                    .dispatch(OrchestrationCommand::RunSendMessage {
                        command_id: mmq_contracts::CommandId::generate(),
                        thread_id: parent_thread_id.clone(),
                        run_id: RunId::generate(),
                        text,
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Server,
                        sender_thread_id: child_thread_id,
                        model_selection: None,
                        queue_if_running: true,
                        attachments: Vec::new(),
                    })
                    .await?;
            }

            let now = IsoDateTime::now();
            {
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    ProjectionStore::mark_notification_delivered(tx, &entry.id, &now)
                })?;
            }

            if is_result_available {
                orchestrator.mark_delegated_task_delivered(task_id).await?;
            }
            Ok(())
        }
        OutboxEffect::NotifyDelegatedQuestion {
            parent_thread_id,
            task_id,
            request_id,
        } => {
            let claimed = {
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<_> {
                    ProjectionStore::claim_notification_for_source(
                        tx,
                        parent_thread_id,
                        "delegated_question",
                        request_id.as_str(),
                    )
                })?
            };
            let Some(entry) = claimed else {
                return Ok(());
            };

            let (request, task) = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                let conn = db.connection();
                (
                    ProjectionStore::get_runtime_request(conn, request_id)?,
                    ProjectionStore::get_delegated_task(conn, task_id)?,
                )
            };

            if let Some(req) = request.filter(|r| r.status == RequestStatus::Pending) {
                let wake_text = format_delegated_question_wake(&req, task.as_ref(), task_id);
                let sender_thread_id = task
                    .as_ref()
                    .map(|t| t.child_thread_id.clone())
                    .or_else(|| Some(req.thread_id.clone()));
                orchestrator
                    .dispatch(OrchestrationCommand::RunSendMessage {
                        command_id: mmq_contracts::CommandId::generate(),
                        thread_id: parent_thread_id.clone(),
                        run_id: RunId::generate(),
                        text: wake_text,
                        created_by: Actor::Agent,
                        creation_source: CreationSource::Server,
                        sender_thread_id,
                        model_selection: None,
                        queue_if_running: true,
                        attachments: Vec::new(),
                    })
                    .await?;
            }

            let now = IsoDateTime::now();
            let mut db = orchestrator.db().lock().expect("database mutex poisoned");
            db.transaction(|tx| -> Result<()> {
                ProjectionStore::mark_notification_delivered(tx, &entry.id, &now)
            })?;
            Ok(())
        }
        OutboxEffect::CaptureCheckpoint { thread_id, run_id } => {
            let Some(engine) = registry
                .checkpoint_engine()
                .or_else(|| orchestrator.checkpoint_engine())
            else {
                debug!(
                    thread_id = %thread_id,
                    run_id = %run_id,
                    "captureCheckpoint skipped; no CheckpointEngine registered"
                );
                return Ok(());
            };

            let (existing_cp, root_path) = {
                let db = orchestrator.db().lock().expect("database mutex poisoned");
                let conn = db.connection();
                let Some(thread) = ProjectionStore::get_thread_shell(conn, thread_id)? else {
                    return Ok(());
                };
                let project = ProjectionStore::get_project_shell(conn, &thread.project_id)?;
                let existing = ProjectionStore::list_checkpoints(conn, thread_id)?
                    .into_iter()
                    .rev()
                    .find(|cp| cp.run_id == *run_id);
                let root_path = thread
                    .workspace
                    .as_ref()
                    .map(|ws| ws.root_path.clone())
                    .filter(|p| !p.trim().is_empty())
                    .or_else(|| project.map(|p| p.workspace_root));
                (existing, root_path)
            };

            if existing_cp
                .as_ref()
                .is_some_and(|cp| cp.status == CheckpointStatus::Captured)
            {
                return Ok(());
            }

            let mut checkpoint = existing_cp.unwrap_or_else(|| CheckpointRecord {
                id: format!("cp_{run_id}"),
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                git_ref: String::new(),
                tree_sha: None,
                status: CheckpointStatus::Pending,
                error: None,
                created_at: IsoDateTime::now(),
            });

            let Some(root_path) = root_path else {
                checkpoint.status = CheckpointStatus::Failed;
                checkpoint.error = Some("no workspace root path available for checkpoint".to_owned());
                let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                db.transaction(|tx| -> Result<()> {
                    ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                })?;
                anyhow::bail!("no workspace root path available for checkpoint");
            };

            match engine.capture(&root_path, thread_id, run_id).await {
                Ok((git_ref, tree_sha)) => {
                    checkpoint.git_ref = git_ref;
                    checkpoint.tree_sha = Some(tree_sha);
                    checkpoint.status = CheckpointStatus::Captured;
                    checkpoint.error = None;
                    let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                    db.transaction(|tx| -> Result<()> {
                        ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                    })?;
                    Ok(())
                }
                Err(err) => {
                    checkpoint.status = CheckpointStatus::Failed;
                    checkpoint.error = Some(err.to_string());
                    let mut db = orchestrator.db().lock().expect("database mutex poisoned");
                    db.transaction(|tx| -> Result<()> {
                        ProjectionStore::upsert_checkpoint(tx, &checkpoint)
                    })?;
                    Err(err)
                }
            }
        }
    }
}

fn format_delegated_question_wake(
    req: &RuntimeRequest,
    task: Option<&DelegatedTaskRecord>,
    task_id: &DelegatedTaskId,
) -> String {
    let title = task
        .map(|t| t.title.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty());
    let child_thread_id = task
        .map(|t| t.child_thread_id.as_str())
        .unwrap_or_else(|| req.thread_id.as_str());
    let kind_label = match req.kind {
        mmq_contracts::RuntimeRequestKind::UserInput => "question",
        mmq_contracts::RuntimeRequestKind::Command => "command approval",
        mmq_contracts::RuntimeRequestKind::FileRead => "file read approval",
        mmq_contracts::RuntimeRequestKind::FileChange => "file change approval",
        mmq_contracts::RuntimeRequestKind::McpElicitation => "MCP elicitation",
        mmq_contracts::RuntimeRequestKind::Permission => "permission approval",
    };
    let header = match title {
        Some(t) => format!(
            "Delegated task \"{t}\" (taskId: {task_id}, childThreadId: {child_thread_id}) has a pending {kind_label} (requestId: {}).",
            req.id
        ),
        None => format!(
            "Delegated task {task_id} (childThreadId: {child_thread_id}) has a pending {kind_label} (requestId: {}).",
            req.id
        ),
    };
    let mut details = Vec::new();
    if let Some(prompt) = req.prompt.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Prompt: {prompt}"));
    }
    if let Some(reason) = req.reason.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Reason: {reason}"));
    }
    if let Some(tool_name) = req.tool_name.as_deref().filter(|s| !s.trim().is_empty()) {
        details.push(format!("Tool: {tool_name}"));
    }
    if !req.questions.is_empty() {
        let qs = req
            .questions
            .iter()
            .map(|q| format!("- [{}] {}: {}", q.id, q.header, q.question))
            .collect::<Vec<_>>()
            .join("\n");
        details.push(format!("Questions:\n{qs}"));
    }
    let body = if details.is_empty() {
        String::new()
    } else {
        format!("\n{}", details.join("\n"))
    };
    format!(
        "{header}{body}\nInspect with mmq_pending_request_list {{\"threadId\":\"{child_thread_id}\"}} and answer with mmq_pending_request_respond {{\"threadId\":\"{child_thread_id}\",\"requestId\":\"{}\",\"decision\":\"accept\"}} (or provide `answers` / `feedback`). If it is no longer pending, it was already answered or cancelled.",
        req.id
    )
}
