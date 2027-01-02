use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceipt, CommandReceiptStatus, CreationSource, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter,
    ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind,
    ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, SessionId, ThreadGoalAction, ThreadGoalStatus, ThreadId,
    ThreadStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry,
    ProviderRuntimeRecoveryService, USAGE_LIMIT_RETRY_NOTE_PREFIX,
};
use tokio::sync::Notify;
use tokio::sync::mpsc::UnboundedSender;
use uuid::Uuid;

const COMPACTION_HEADER: &str = "[Context summary from previous compaction]";


struct TempDbDir {
    path: PathBuf,
}

impl TempDbDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("cgear-restart-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create isolated temp db dir");
        Self { path: dir }
    }

    fn db_path(&self) -> PathBuf {
        self.path.join("cgear.db")
    }
}

impl Drop for TempDbDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn open_orchestrator(db_path: &PathBuf) -> Orchestrator {
    let db = Database::open(db_path).expect("open disk sqlite db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "restart-receipts-test".to_owned(),
            ..Default::default()
        },
    )
}

fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn make_capabilities(can_resume_after_restart: bool) -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: true,
            steering_applied_ack: false,
            supports_queued_messages: true,
            emits_turn_started: true,
            emits_turn_completed: true,
        },
        streaming: ProviderStreamingCapabilities {
            streams_assistant_text: true,
            streams_reasoning: true,
            streams_tool_output: false,
        },
        tools: ProviderToolCapabilities {
            emits_tool_started: true,
            emits_tool_completed: true,
            supports_mcp_tools: true,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: true,
            supports_file_change_approval: true,
            supports_structured_questions: true,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
            lead_enforcement: Default::default(),
            emits_compaction_signal: false,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: false,
            rate_limits: false,
            subagent_events: false,
            native_fork_at_turn: false,
            source: None,
    }
}

#[derive(Debug, Clone)]
struct RecordedOpen {
    instance_id: ProviderInstanceId,
    thread_id: ThreadId,
    native_thread_id: Option<String>,
    returned_native_id: String,
}

#[derive(Debug, Clone)]
struct RecordedStart {
    thread_id: ThreadId,
    run_id: RunId,
    prompt: String,
}

#[derive(Debug, Clone)]
enum TurnScript {
    Settle { text: String },
    Hold,
    Fail { message: String, retryable: bool },
}

#[derive(Default)]
struct AdapterState {
    opens: Vec<RecordedOpen>,
    starts: Vec<RecordedStart>,
    next_native_seq: u64,
    default_script: HashMap<ThreadId, TurnScript>,
    per_thread_scripts: HashMap<ThreadId, VecDeque<TurnScript>>,
}

#[derive(Clone)]
struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    capabilities: ProviderCapabilities,
    state: Arc<Mutex<AdapterState>>,
    senders: Arc<Mutex<HashMap<SessionId, UnboundedSender<ProviderEvent>>>>,
    notify: Arc<Notify>,
}

impl RecordingAdapter {
    fn new(
        instance_id: &str,
        can_resume_after_restart: bool,
        state: Arc<Mutex<AdapterState>>,
    ) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver: ProviderDriverKind::Pi,
            capabilities: make_capabilities(can_resume_after_restart),
            state,
            senders: Arc::new(Mutex::new(HashMap::new())),
            notify: Arc::new(Notify::new()),
        }
    }

    fn clear_senders(&self) {
        self.senders.lock().unwrap().clear();
    }

    fn with_lead_enforcement(mut self, level: cgear_contracts::LeadEnforcementLevel) -> Self {
        self.capabilities.lead_enforcement = level;
        self
    }
}

fn push_script(state: &Arc<Mutex<AdapterState>>, thread_id: &ThreadId, script: TurnScript) {
    state
        .lock()
        .unwrap()
        .per_thread_scripts
        .entry(thread_id.clone())
        .or_default()
        .push_back(script);
}

fn set_default_script(state: &Arc<Mutex<AdapterState>>, thread_id: &ThreadId, script: TurnScript) {
    state
        .lock()
        .unwrap()
        .default_script
        .insert(thread_id.clone(), script);
}

fn starts_for_thread(state: &Arc<Mutex<AdapterState>>, thread_id: &ThreadId) -> Vec<RecordedStart> {
    state
        .lock()
        .unwrap()
        .starts
        .iter()
        .filter(|s| &s.thread_id == thread_id)
        .cloned()
        .collect()
}

fn opens_for_thread(state: &Arc<Mutex<AdapterState>>, thread_id: &ThreadId) -> Vec<RecordedOpen> {
    state
        .lock()
        .unwrap()
        .opens
        .iter()
        .filter(|o| &o.thread_id == thread_id)
        .cloned()
        .collect()
}

#[async_trait]
impl ProviderAdapter for RecordingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    fn capabilities(&self) -> ProviderCapabilities {
        self.capabilities.clone()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        self.senders
            .lock()
            .unwrap()
            .insert(input.session_id.clone(), events);
        let returned_native_id = {
            let mut st = self.state.lock().unwrap();
            let native_id = match input.native_thread_id.clone() {
                Some(existing) => existing,
                None => {
                    st.next_native_seq += 1;
                    format!("native_{}_{}", self.instance_id, st.next_native_seq)
                }
            };
            st.opens.push(RecordedOpen {
                instance_id: self.instance_id.clone(),
                thread_id: input.thread_id,
                native_thread_id: input.native_thread_id,
                returned_native_id: native_id.clone(),
            });
            native_id
        };
        self.notify.notify_waiters();
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(returned_native_id))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let script = {
            let mut st = self.state.lock().unwrap();
            st.starts.push(RecordedStart {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                prompt: input.message.text,
            });
            st.per_thread_scripts
                .get_mut(&input.thread_id)
                .and_then(VecDeque::pop_front)
                .or_else(|| st.default_script.get(&input.thread_id).cloned())
                .unwrap_or_else(|| TurnScript::Settle {
                    text: "ok".to_owned(),
                })
        };
        let tx = self
            .senders
            .lock()
            .unwrap()
            .get(&input.session_id)
            .cloned();
        if let Some(tx) = tx {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn_{}", input.run_id)),
                started_at: IsoDateTime::now(),
            });
            match script {
                TurnScript::Settle { text } => {
                    let _ = tx.send(ProviderEvent::TextDelta {
                        thread_id: input.thread_id.clone(),
                        run_id: input.run_id.clone(),
                        item_id: TurnItemId::generate(),
                        delta: text.clone(),
                    });
                    let _ = tx.send(ProviderEvent::TurnSettled {
                        thread_id: input.thread_id,
                        run_id: input.run_id,
                        native_turn_id: None,
                        summary: Some(text),
                        usage: None,
                        completed_at: IsoDateTime::now(),
                    });
                }
                TurnScript::Hold => {}
                TurnScript::Fail { message, retryable } => {
                    let _ = tx.send(ProviderEvent::TurnFailed {
                        thread_id: input.thread_id,
                        run_id: input.run_id,
                        native_turn_id: None,
                        message,
                        code: None,
                        retryable,
                        failed_at: IsoDateTime::now(),
                    });
                }
            }
        }
        self.notify.notify_waiters();
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        _input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.senders.lock().unwrap().remove(session_id);
        Ok(())
    }
}

fn start_worker_with_adapters(
    orch: &Orchestrator,
    adapters: Vec<(&str, Arc<RecordingAdapter>)>,
) -> EffectWorker {
    let registry = ProviderRegistry::new();
    for (name, adapter) in adapters {
        registry.register(adapter, name, true);
    }
    EffectWorker::start(orch.clone(), registry)
}

async fn create_project(orch: &Orchestrator, instance_id: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Restart Receipts".to_owned(),
            workspace_root: "/tmp/cgear-restart-workspace".to_owned(),
            default_model_selection: Some(model_selection(instance_id, "mock-model")),
        })
        .await
        .expect("project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(
    orch: &Orchestrator,
    project_id: &ProjectId,
    instance_id: &str,
    title: &str,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
            model_selection: model_selection(instance_id, "mock-model"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message_with_cmd(
    orch: &Orchestrator,
    command_id: CommandId,
    thread_id: &ThreadId,
    run_id: RunId,
    text: &str,
    queue_if_running: bool,
    override_model: Option<ModelSelection>,
) -> CommandReceipt {
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id,
        thread_id: thread_id.clone(),
        run_id,
        text: text.to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: override_model,
        queue_if_running,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    })
    .await
    .expect("run send message")
}

async fn wait_until(label: &str, timeout: Duration, mut pred: impl FnMut() -> bool) {
    let start = tokio::time::Instant::now();
    while start.elapsed() < timeout {
        if pred() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out after {timeout:?} waiting for: {label}");
}

fn db_count(orch: &Orchestrator, sql: &str, param: &str) -> i64 {
    let db = orch.db().lock().unwrap();
    db.connection()
        .query_row(sql, [param], |row| row.get(0))
        .expect("query count")
}

fn db_total_count(orch: &Orchestrator, sql: &str) -> i64 {
    let db = orch.db().lock().unwrap();
    db.connection()
        .query_row(sql, [], |row| row.get(0))
        .expect("query total count")
}

#[tokio::test]
async fn disk_reopen_replays_accepted_and_rejected_command_receipts_without_extra_deliveries() {
    let temp = TempDbDir::new("receipts");
    let db_path = temp.db_path();
    let state = Arc::new(Mutex::new(AdapterState::default()));

    // --- Generation 1: accept send, start active run, queue follow-up, record a rejected command ---
    let orch1 = open_orchestrator(&db_path);
    let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);

    let project_id = create_project(&orch1, "mock").await;
    let thread_id = create_thread(&orch1, &project_id, "mock", "Receipt Replay").await;

    let cmd_settled = CommandId::generate();
    let run_settled = RunId::generate();
    push_script(
        &state,
        &thread_id,
        TurnScript::Settle {
            text: "first done".to_owned(),
        },
    );
    let receipt_settled = send_message_with_cmd(
        &orch1,
        cmd_settled.clone(),
        &thread_id,
        run_settled.clone(),
        "first turn",
        false,
        None,
    )
    .await;
    assert_eq!(receipt_settled.status, CommandReceiptStatus::Accepted);

    wait_until("first run completed", Duration::from_secs(5), || {
        orch1
            .get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == run_settled && r.status == RunStatus::Completed)
    })
    .await;

    let cmd_active = CommandId::generate();
    let run_active = RunId::generate();
    push_script(&state, &thread_id, TurnScript::Hold);
    let receipt_active = send_message_with_cmd(
        &orch1,
        cmd_active.clone(),
        &thread_id,
        run_active.clone(),
        "active turn before shutdown",
        false,
        None,
    )
    .await;
    assert_eq!(receipt_active.status, CommandReceiptStatus::Accepted);

    wait_until("second run running", Duration::from_secs(5), || {
        orch1
            .get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == run_active && r.status == RunStatus::Running)
    })
    .await;

    let cmd_queued = CommandId::generate();
    let run_queued = RunId::generate();
    let receipt_queued = send_message_with_cmd(
        &orch1,
        cmd_queued.clone(),
        &thread_id,
        run_queued.clone(),
        "queued follow-up",
        true,
        None,
    )
    .await;
    assert_eq!(receipt_queued.status, CommandReceiptStatus::Accepted);

    // Rejected command: starting a queued run while another run is active must reject.
    let cmd_rejected = CommandId::generate();
    let receipt_rejected = orch1
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: cmd_rejected.clone(),
            thread_id: thread_id.clone(),
            run_id: run_queued.clone(),
        })
        .await
        .expect("dispatch rejected start queued");
    assert_eq!(receipt_rejected.status, CommandReceiptStatus::Rejected);
    assert!(receipt_rejected.error.is_some());

    // Graceful shutdown and close DB cleanly.
    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch1)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);
    assert_eq!(shutdown.continued_threads, 0);
    worker1.shutdown().await;
    adapter1.clear_senders();
    drop(adapter1);
    drop(orch1);

    // --- Generation 2: reopen disk SQLite and replay BEFORE recovery ---
    let orch2 = open_orchestrator(&db_path);
    let runs_before_replay = orch2
        .get_thread_detail(&thread_id)
        .unwrap()
        .unwrap()
        .runs
        .len();
    let events_before_replay = db_total_count(&orch2, "SELECT COUNT(*) FROM events");
    let outbox_before_replay = db_total_count(&orch2, "SELECT COUNT(*) FROM effect_outbox");
    assert_eq!(runs_before_replay, 3);
    assert_eq!(starts_for_thread(&state, &thread_id).len(), 2);

    let replayed_settled = send_message_with_cmd(
        &orch2,
        cmd_settled.clone(),
        &thread_id,
        RunId::generate(),
        "mutated payload must be ignored",
        false,
        None,
    )
    .await;
    assert_eq!(replayed_settled, receipt_settled);

    let replayed_active = send_message_with_cmd(
        &orch2,
        cmd_active.clone(),
        &thread_id,
        RunId::generate(),
        "different prompt must be ignored",
        false,
        None,
    )
    .await;
    assert_eq!(replayed_active, receipt_active);

    let replayed_queued = send_message_with_cmd(
        &orch2,
        cmd_queued.clone(),
        &thread_id,
        RunId::generate(),
        "different queued prompt must be ignored",
        true,
        None,
    )
    .await;
    assert_eq!(replayed_queued, receipt_queued);

    let replayed_rejected = orch2
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: cmd_rejected.clone(),
            thread_id: thread_id.clone(),
            run_id: run_queued.clone(),
        })
        .await
        .expect("replay rejected command");
    assert_eq!(replayed_rejected, receipt_rejected);

    assert_eq!(
        orch2
            .get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .len(),
        runs_before_replay
    );
    assert_eq!(
        db_total_count(&orch2, "SELECT COUNT(*) FROM events"),
        events_before_replay
    );
    assert_eq!(
        db_total_count(&orch2, "SELECT COUNT(*) FROM effect_outbox"),
        outbox_before_replay
    );

    // No ordinary prompt resumes before the user explicitly releases the queue.
    set_default_script(
        &state,
        &thread_id,
        TurnScript::Settle {
            text: "post-restart done".to_owned(),
        },
    );
    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 0);
    let shell = orch2.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(shell.queue_held && shell.active_run_id.is_none());
    assert_eq!(shell.status, ThreadStatus::Interrupted);
    resume_queue(&orch2, &thread_id).await;

    let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);

    wait_until(
        "explicitly resumed queue settled",
        Duration::from_secs(5),
        || {
            let detail = orch2.get_thread_detail(&thread_id).unwrap().unwrap();
            detail.thread.status == ThreadStatus::Idle
                && detail.runs.len() == 3
                && detail
                    .runs
                    .iter()
                    .filter(|r| r.status == RunStatus::Completed)
                    .count()
                    == 2
        },
    )
    .await;

    // Replay original commands again AFTER recovery and settlement.
    assert_eq!(
        send_message_with_cmd(
            &orch2,
            cmd_settled,
            &thread_id,
            RunId::generate(),
            "post-settle replay",
            false,
            None,
        )
        .await,
        receipt_settled
    );
    assert_eq!(
        send_message_with_cmd(
            &orch2,
            cmd_active,
            &thread_id,
            RunId::generate(),
            "post-settle replay",
            false,
            None,
        )
        .await,
        receipt_active
    );
    assert_eq!(
        send_message_with_cmd(
            &orch2,
            cmd_queued,
            &thread_id,
            RunId::generate(),
            "post-settle replay",
            true,
            None,
        )
        .await,
        receipt_queued
    );
    assert_eq!(
        orch2
            .dispatch(OrchestrationCommand::RunStartQueued {
                command_id: cmd_rejected,
                thread_id: thread_id.clone(),
                run_id: run_queued.clone(),
            })
            .await
            .expect("post-settle replay rejected"),
        receipt_rejected
    );

    let starts = starts_for_thread(&state, &thread_id);
    assert_eq!(starts.len(), 3, "exact start_turn deliveries across restart");
    assert_eq!(starts[0].run_id, run_settled);
    assert_eq!(starts[1].run_id, run_active);
    assert_eq!(starts[2].run_id, run_queued);
    assert_eq!(starts[2].prompt, "queued follow-up");

    worker2.shutdown().await;
    drop(orch2);

    // --- Generation 3: reopen once more after idle settlement; zero extra runs/deliveries ---
    let orch3 = open_orchestrator(&db_path);
    let startup3 = ProviderRuntimeRecoveryService::recover_on_startup(&orch3)
        .await
        .expect("idempotent startup recovery");
    assert_eq!(startup3.interrupted_runs, 0);
    assert_eq!(startup3.continued_threads, 0);
    assert_eq!(
        orch3
            .get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .len(),
        3
    );
    assert_eq!(starts_for_thread(&state, &thread_id).len(), 3);
}

async fn resume_queue(orch: &Orchestrator, thread: &ThreadId) {
    let receipt = orch.dispatch(OrchestrationCommand::QueueResume {
        command_id: CommandId::generate(),
        thread_id: thread.clone(),
    }).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
}

#[tokio::test]
async fn ordinary_unfinished_run_crash_vs_stale_shutdown_and_queue_order() {
    // --- A: Crash without recover_on_shutdown, active ordinary run + 2 queued follow-ups ---
    let temp_crash = TempDbDir::new("ordinary-crash");
    let crash_db = temp_crash.db_path();
    let crash_state = Arc::new(Mutex::new(AdapterState::default()));

    let orch1 = open_orchestrator(&crash_db);
    let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&crash_state)));
    let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);
    let project_id = create_project(&orch1, "mock").await;
    let thread_id = create_thread(&orch1, &project_id, "mock", "Ordinary Crash").await;

    let r1 = RunId::generate();
    let q1 = RunId::generate();
    let q2 = RunId::generate();
    push_script(&crash_state, &thread_id, TurnScript::Hold);
    assert_eq!(
        send_message_with_cmd(&orch1, CommandId::generate(), &thread_id, r1.clone(), "r1", false, None)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    wait_until("r1 running", Duration::from_secs(5), || {
        orch1
            .get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == r1 && r.status == RunStatus::Running)
    })
    .await;
    assert_eq!(
        send_message_with_cmd(&orch1, CommandId::generate(), &thread_id, q1.clone(), "q1 first", true, None)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    assert_eq!(
        send_message_with_cmd(&orch1, CommandId::generate(), &thread_id, q2.clone(), "q2 second", true, None)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    // Explicitly reorder to [q2, q1] to verify persisted queue_order survives crash reopen.
    let cmd_reorder = CommandId::generate();
    let reorder_receipt = orch1
        .dispatch(OrchestrationCommand::RunReorderQueued {
            command_id: cmd_reorder.clone(),
            thread_id: thread_id.clone(),
            run_ids: vec![q2.clone(), q1.clone()],
        })
        .await
        .expect("reorder queued runs");
    assert_eq!(reorder_receipt.status, CommandReceiptStatus::Accepted);

    // Simulate hard crash: do NOT call recover_on_shutdown.
    worker1.shutdown().await;
    adapter1.clear_senders();
    drop(adapter1);
    drop(orch1);

    let orch2 = open_orchestrator(&crash_db);
    set_default_script(
        &crash_state,
        &thread_id,
        TurnScript::Settle {
            text: "recovered".to_owned(),
        },
    );
    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("crash startup recovery");
    assert_eq!(startup.interrupted_runs, 1);
    assert_eq!(startup.continued_threads, 0);

    // Verify q1 and q2 stayed queued with persisted queue_order [q2, q1] before worker starts.
    let detail_pre_worker = orch2.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail_pre_worker.runs.len(), 3);
    let q1_pre = detail_pre_worker.runs.iter().find(|r| r.id == q1).unwrap();
    let q2_pre = detail_pre_worker.runs.iter().find(|r| r.id == q2).unwrap();
    assert_eq!(q1_pre.status, RunStatus::Queued);
    assert_eq!(q2_pre.status, RunStatus::Queued);
    assert!(
        q2_pre.queue_order < q1_pre.queue_order,
        "reordered queue_order must persist across crash reopen (q2={:?}, q1={:?})",
        q2_pre.queue_order,
        q1_pre.queue_order
    );
    assert!(detail_pre_worker.thread.active_run_id.is_none());
    assert!(detail_pre_worker.thread.queue_held);
    assert_eq!(detail_pre_worker.runs[0].status, RunStatus::Interrupted);

    // Replaying RunReorderQueued after reopen returns the original receipt with zero side effects.
    assert_eq!(
        orch2
            .dispatch(OrchestrationCommand::RunReorderQueued {
                command_id: cmd_reorder,
                thread_id: thread_id.clone(),
                run_ids: vec![q1.clone(), q2.clone()],
            })
            .await
            .expect("replay reorder"),
        reorder_receipt
    );

    let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&crash_state)));
    let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);

    resume_queue(&orch2, &thread_id).await;
    wait_until("q2 + q1 completed", Duration::from_secs(5), || {
        let d = orch2.get_thread_detail(&thread_id).unwrap().unwrap();
        d.thread.status == ThreadStatus::Idle
            && d.runs.len() == 3
            && d.runs.iter().filter(|r| r.status == RunStatus::Completed).count() == 2
    })
    .await;

    let starts = starts_for_thread(&crash_state, &thread_id);
    assert_eq!(starts.len(), 3);
    assert_eq!(starts[0].run_id, r1);
    assert_eq!(starts[1].run_id, q2);
    assert_eq!(starts[1].prompt, "q2 second");
    assert_eq!(starts[2].run_id, q1);
    assert_eq!(starts[2].prompt, "q1 first");

    worker2.shutdown().await;
    drop(orch2);

    // --- B: Stale graceful shutdown (>300s) keeps ordinary run interrupted & queue waiting ---
    let temp_stale = TempDbDir::new("ordinary-stale");
    let stale_db = temp_stale.db_path();
    let stale_state = Arc::new(Mutex::new(AdapterState::default()));

    let orch_s1 = open_orchestrator(&stale_db);
    let adapter_s1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&stale_state)));
    let worker_s1 = start_worker_with_adapters(&orch_s1, vec![("Mock", Arc::clone(&adapter_s1))]);
    let proj_s = create_project(&orch_s1, "mock").await;
    let thread_s = create_thread(&orch_s1, &proj_s, "mock", "Ordinary Stale").await;

    let sr1 = RunId::generate();
    let sq1 = RunId::generate();
    push_script(&stale_state, &thread_s, TurnScript::Hold);
    send_message_with_cmd(&orch_s1, CommandId::generate(), &thread_s, sr1.clone(), "old work", false, None)
        .await;
    wait_until("sr1 running", Duration::from_secs(5), || {
        orch_s1
            .get_thread_detail(&thread_s)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == sr1 && r.status == RunStatus::Running)
    })
    .await;
    send_message_with_cmd(&orch_s1, CommandId::generate(), &thread_s, sq1.clone(), "waiting user msg", true, None)
        .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch_s1)
        .expect("stale shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);
    assert_eq!(shutdown.continued_threads, 0);
    {
        let db = orch_s1.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE restart_recovery_state SET interrupted_at = ?1 WHERE thread_id = ?2",
                rusqlite::params!["2000-01-01T00:00:00.000Z", thread_s.as_str()],
            )
            .unwrap();
    }
    worker_s1.shutdown().await;
    adapter_s1.clear_senders();
    drop(adapter_s1);
    drop(orch_s1);

    let orch_s2 = open_orchestrator(&stale_db);
    set_default_script(
        &stale_state,
        &thread_s,
        TurnScript::Settle {
            text: "resumed queued".to_owned(),
        },
    );
    let startup_s = ProviderRuntimeRecoveryService::recover_on_startup(&orch_s2)
        .await
        .expect("stale startup");
    assert_eq!(startup_s.continued_threads, 0);

    let adapter_s2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&stale_state)));
    let worker_s2 = start_worker_with_adapters(&orch_s2, vec![("Mock", Arc::clone(&adapter_s2))]);
    tokio::time::sleep(Duration::from_millis(120)).await;

    // Neither auto-continuation nor queued message starts automatically after stale quit.
    let detail_idle = orch_s2.get_thread_detail(&thread_s).unwrap().unwrap();
    assert_eq!(detail_idle.runs.len(), 2);
    assert_eq!(detail_idle.thread.status, ThreadStatus::Interrupted);
    assert_eq!(detail_idle.runs[0].status, RunStatus::Interrupted);
    assert_eq!(detail_idle.runs[1].status, RunStatus::Queued);
    assert_eq!(starts_for_thread(&stale_state, &thread_s).len(), 1);

    // Explicit QueueResume starts sq1 exactly once; replaying its command_id is idempotent.
    let cmd_resume = CommandId::generate();
    let r_resume = orch_s2
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: cmd_resume.clone(),
            thread_id: thread_s.clone(),
        })
        .await
        .expect("queue resume");
    assert_eq!(r_resume.status, CommandReceiptStatus::Accepted);

    wait_until("sq1 completed", Duration::from_secs(5), || {
        orch_s2
            .get_thread_detail(&thread_s)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == sq1 && r.status == RunStatus::Completed)
    })
    .await;

    let r_resume_replay = orch_s2
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: cmd_resume,
            thread_id: thread_s.clone(),
        })
        .await
        .expect("replay queue resume");
    assert_eq!(r_resume_replay, r_resume);

    let stale_starts = starts_for_thread(&stale_state, &thread_s);
    assert_eq!(stale_starts.len(), 2);
    assert_eq!(stale_starts[0].run_id, sr1);
    assert_eq!(stale_starts[1].run_id, sq1);

    worker_s2.shutdown().await;
}

#[tokio::test]
async fn ordinary_unstarted_active_run_and_manual_interrupt_queue_held_across_reopen() {
    let temp = TempDbDir::new("unstarted-and-held");
    let db_path = temp.db_path();
    let state = Arc::new(Mutex::new(AdapterState::default()));

    let orch1 = open_orchestrator(&db_path);
    let proj = create_project(&orch1, "mock").await;

    // Thread 1: manually interrupted with queued follow-up held (queue_held = true).
    let held_thread = create_thread(&orch1, &proj, "mock", "Manual Interrupt Held").await;
    let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);
    let r_held = RunId::generate();
    let q_held = RunId::generate();
    push_script(&state, &held_thread, TurnScript::Hold);
    send_message_with_cmd(&orch1, CommandId::generate(), &held_thread, r_held.clone(), "active", false, None)
        .await;
    wait_until("r_held running", Duration::from_secs(5), || {
        orch1
            .get_thread_detail(&held_thread)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == r_held && r.status == RunStatus::Running)
    })
    .await;
    send_message_with_cmd(&orch1, CommandId::generate(), &held_thread, q_held.clone(), "held msg", true, None)
        .await;
    let intr = orch1
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: held_thread.clone(),
            run_id: Some(r_held.clone()),
            reason: Some("user stopped".to_owned()),
            hold_queue: Some(true),
        })
        .await
        .expect("manual interrupt");
    assert_eq!(intr.status, CommandReceiptStatus::Accepted);

    worker1.shutdown().await;
    adapter1.clear_senders();
    drop(adapter1);

    // Enqueue a brand-new unstarted run on a fresh thread after worker1 stopped.
    let unstarted_thread_2 = create_thread(&orch1, &proj, "mock", "Unstarted After Worker Stop").await;
    let r_never_started = RunId::generate();
    send_message_with_cmd(
        &orch1,
        CommandId::generate(),
        &unstarted_thread_2,
        r_never_started.clone(),
        "never delivered before crash",
        false,
        None,
    )
    .await;
    drop(orch1);

    // Reopen disk SQLite without graceful shutdown.
    let orch2 = open_orchestrator(&db_path);
    set_default_script(
        &state,
        &unstarted_thread_2,
        TurnScript::Settle {
            text: "continued unstarted".to_owned(),
        },
    );
    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 0);
    let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);
    let pending = orch2.get_thread_detail(&unstarted_thread_2).unwrap().unwrap();
    assert!(pending.thread.queue_held);
    assert!(pending.thread.active_run_id.is_none());
    assert_eq!(pending.runs.len(), 1);
    assert_eq!(pending.runs[0].status, RunStatus::Queued);
    assert!(starts_for_thread(&state, &unstarted_thread_2).is_empty());
    resume_queue(&orch2, &unstarted_thread_2).await;
    wait_until("original prompt delivered", Duration::from_secs(5), || {
        let d = orch2.get_thread_detail(&unstarted_thread_2).unwrap().unwrap();
        d.thread.status == ThreadStatus::Idle && d.runs.len() == 1
    }).await;
    let starts = starts_for_thread(&state, &unstarted_thread_2);
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].run_id, r_never_started);
    assert_eq!(starts[0].prompt, "never delivered before crash");

    // Manual interrupt + queue_held thread stays interrupted with q_held queued and zero extra deliveries.
    let d_held = orch2.get_thread_detail(&held_thread).unwrap().unwrap();
    assert!(d_held.thread.queue_held);
    assert_eq!(d_held.thread.status, ThreadStatus::Interrupted);
    assert_eq!(d_held.runs.len(), 2);
    assert_eq!(d_held.runs[1].id, q_held);
    assert_eq!(d_held.runs[1].status, RunStatus::Queued);
    assert_eq!(starts_for_thread(&state, &held_thread).len(), 1);

    worker2.shutdown().await;
}

#[tokio::test]
async fn explicit_goal_restart_continuation_separate_from_ordinary_threads() {
    let temp = TempDbDir::new("goal-vs-ordinary");
    let db_path = temp.db_path();
    let state = Arc::new(Mutex::new(AdapterState::default()));

    let orch1 = open_orchestrator(&db_path);
    let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);
    let proj = create_project(&orch1, "mock").await;

    let ordinary_t = create_thread(&orch1, &proj, "mock", "Ordinary").await;
    let goal_complete_t = create_thread(&orch1, &proj, "mock", "Goal Complete").await;
    let goal_iter_t = create_thread(&orch1, &proj, "mock", "Goal Iterate").await;
    let goal_capped_t = create_thread(&orch1, &proj, "mock", "Goal Capped").await;
    let goal_paused_t = create_thread(&orch1, &proj, "mock", "Goal Paused").await;
    let goal_queued_t = create_thread(&orch1, &proj, "mock", "Goal With Queue").await;

    for t in [
        &ordinary_t,
        &goal_complete_t,
        &goal_iter_t,
        &goal_capped_t,
        &goal_paused_t,
        &goal_queued_t,
    ] {
        push_script(&state, t, TurnScript::Hold);
    }

    let cmd_goal_complete = CommandId::generate();
    let r_ord = RunId::generate();
    let r_goal_complete = RunId::generate();
    let r_goal_iter = RunId::generate();
    let r_goal_capped = RunId::generate();
    let r_goal_paused = RunId::generate();
    let r_goal_queued = RunId::generate();
    let q_goal_user = RunId::generate();

    send_message_with_cmd(&orch1, CommandId::generate(), &ordinary_t, r_ord.clone(), "ordinary task", false, None).await;
    let receipt_goal_complete = send_message_with_cmd(
        &orch1,
        cmd_goal_complete.clone(),
        &goal_complete_t,
        r_goal_complete.clone(),
        "/goal Finish task 1",
        false,
        None,
    )
    .await;
    assert_eq!(receipt_goal_complete.status, CommandReceiptStatus::Accepted);
    send_message_with_cmd(&orch1, CommandId::generate(), &goal_iter_t, r_goal_iter.clone(), "/goal Verify all", false, None).await;
    send_message_with_cmd(&orch1, CommandId::generate(), &goal_capped_t, r_goal_capped.clone(), "/goal Already capped", false, None).await;
    send_message_with_cmd(&orch1, CommandId::generate(), &goal_paused_t, r_goal_paused.clone(), "/goal Paused work", false, None).await;
    send_message_with_cmd(&orch1, CommandId::generate(), &goal_queued_t, r_goal_queued.clone(), "/goal Queue priority", false, None).await;

    wait_until("all 6 active runs started", Duration::from_secs(5), || {
        [
            (&ordinary_t, &r_ord),
            (&goal_complete_t, &r_goal_complete),
            (&goal_iter_t, &r_goal_iter),
            (&goal_capped_t, &r_goal_capped),
            (&goal_paused_t, &r_goal_paused),
            (&goal_queued_t, &r_goal_queued),
        ]
        .iter()
        .all(|(tid, rid)| {
            orch1
                .get_thread_detail(tid)
                .unwrap()
                .unwrap()
                .runs
                .iter()
                .any(|r| &r.id == *rid && r.status == RunStatus::Running)
        })
    })
    .await;

    // Queue a user follow-up behind active /goal run.
    assert_eq!(
        send_message_with_cmd(
            &orch1,
            CommandId::generate(),
            &goal_queued_t,
            q_goal_user.clone(),
            "user constraint during goal",
            true,
            None,
        )
        .await
        .status,
        CommandReceiptStatus::Accepted
    );

    // Pause goal_paused_t before crash.
    assert_eq!(
        orch1
            .dispatch(OrchestrationCommand::ThreadGoalUpdate {
                command_id: CommandId::generate(),
                thread_id: goal_paused_t.clone(),
                action: ThreadGoalAction::Pause,
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );

    // Set goal_capped_t iterations = 20 (MAX_AUTO_RESUME_GOAL_ITERATIONS).
    {
        let db = orch1.db().lock().unwrap();
        let raw: String = db
            .connection()
            .query_row(
                "SELECT goal_json FROM threads WHERE id = ?1",
                [goal_capped_t.as_str()],
                |row| row.get(0),
            )
            .unwrap();
        let mut goal: serde_json::Value = serde_json::from_str(&raw).unwrap();
        goal["iterations"] = serde_json::json!(20);
        db.connection()
            .execute(
                "UPDATE threads SET goal_json = ?1 WHERE id = ?2",
                rusqlite::params![goal.to_string(), goal_capped_t.as_str()],
            )
            .unwrap();
    }

    // Hard crash: drop worker + orchestrator without recover_on_shutdown.
    worker1.shutdown().await;
    adapter1.clear_senders();
    drop(adapter1);
    drop(orch1);

    // Reopen disk SQLite and script post-restart turns.
    let orch2 = open_orchestrator(&db_path);
    push_script(
        &state,
        &ordinary_t,
        TurnScript::Settle {
            text: "ordinary resumed".to_owned(),
        },
    );
    push_script(
        &state,
        &goal_complete_t,
        TurnScript::Settle {
            text: "done <!-- GOAL_COMPLETE -->".to_owned(),
        },
    );
    // goal_iter_t: restart continuation does NOT emit GOAL_COMPLETE -> normal TurnSettled iteration 1
    // spawns a 3rd run which emits GOAL_COMPLETE.
    push_script(
        &state,
        &goal_iter_t,
        TurnScript::Settle {
            text: "still working".to_owned(),
        },
    );
    push_script(
        &state,
        &goal_iter_t,
        TurnScript::Settle {
            text: "verified <!-- GOAL_COMPLETE -->".to_owned(),
        },
    );
    // goal_queued_t: restart continuation settles without marker -> user queued run runs next -> completes.
    push_script(
        &state,
        &goal_queued_t,
        TurnScript::Settle {
            text: "goal restart turn".to_owned(),
        },
    );
    push_script(
        &state,
        &goal_queued_t,
        TurnScript::Settle {
            text: "user turn done <!-- GOAL_COMPLETE -->".to_owned(),
        },
    );

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("startup recovery");
    assert_eq!(startup.interrupted_runs, 6);
    // Eligible: ordinary_t, goal_complete_t, goal_iter_t, goal_queued_t (NOT paused, NOT capped).
    assert_eq!(startup.continued_threads, 4);

    let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
    let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);

    wait_until("all eligible threads settled", Duration::from_secs(5), || {
        orch2.get_thread_shell(&ordinary_t).unwrap().unwrap().status == ThreadStatus::Idle
            && orch2.get_thread_shell(&goal_complete_t).unwrap().unwrap().status == ThreadStatus::Idle
            && orch2.get_thread_shell(&goal_iter_t).unwrap().unwrap().status == ThreadStatus::Idle
            && orch2.get_thread_shell(&goal_queued_t).unwrap().unwrap().status == ThreadStatus::Idle
    })
    .await;

    // Replay original /goal RunSendMessage command_id after reopen: exact receipt, zero extra runs/deliveries.
    assert_eq!(
        send_message_with_cmd(
            &orch2,
            cmd_goal_complete,
            &goal_complete_t,
            RunId::generate(),
            "/goal duplicate",
            false,
            None,
        )
        .await,
        receipt_goal_complete
    );

    let ord_detail = orch2.get_thread_detail(&ordinary_t).unwrap().unwrap();
    assert_eq!(ord_detail.runs.len(), 2);
    assert_eq!(ord_detail.runs[0].status, RunStatus::Interrupted);
    assert_eq!(ord_detail.runs[1].status, RunStatus::Completed);
    assert!(ord_detail.thread.goal.is_none());
    let ord_starts = starts_for_thread(&state, &ordinary_t);
    assert_eq!(ord_starts.len(), 2);
    assert!(ord_starts[1].prompt.contains("Note: cgear-server restarted"));
    assert!(ord_starts[1].prompt.contains("Before you repeat one that changes state"));

    // 2. Goal complete thread: 2 runs, 2 deliveries, prompt includes Active goal, goal Completed.
    let gc_detail = orch2.get_thread_detail(&goal_complete_t).unwrap().unwrap();
    assert_eq!(gc_detail.runs.len(), 2);
    assert_eq!(gc_detail.thread.goal.unwrap().status, ThreadGoalStatus::Completed);
    let gc_starts = starts_for_thread(&state, &goal_complete_t);
    assert_eq!(gc_starts.len(), 2);
    assert!(gc_starts[1].prompt.contains("Active goal: Finish task 1"));
    assert!(gc_starts[1].prompt.contains("<!-- GOAL_COMPLETE -->"));

    // 3. Goal iterate thread: 3 runs (initial interrupted, restart continuation, TurnSettled goal iter),
    //    3 deliveries, iterations == 1, then Completed.
    let gi_detail = orch2.get_thread_detail(&goal_iter_t).unwrap().unwrap();
    assert_eq!(gi_detail.runs.len(), 3);
    let gi_goal = gi_detail.thread.goal.unwrap();
    assert_eq!(gi_goal.status, ThreadGoalStatus::Completed);
    assert_eq!(gi_goal.iterations, 1);
    let gi_starts = starts_for_thread(&state, &goal_iter_t);
    assert_eq!(gi_starts.len(), 3);
    assert!(gi_starts[1].prompt.contains("Active goal: Verify all"));
    assert!(gi_starts[2].prompt.starts_with("Continue working toward the goal: Verify all."));

    // 4. Goal with queued user message: 3 runs (initial interrupted, restart cont, q_goal_user),
    //    3 deliveries, q_goal_user runs before any TurnSettled goal continuation.
    let gq_detail = orch2.get_thread_detail(&goal_queued_t).unwrap().unwrap();
    assert_eq!(gq_detail.runs.len(), 3);
    let gq_goal = gq_detail.thread.goal.unwrap();
    assert_eq!(gq_goal.status, ThreadGoalStatus::Completed);
    assert_eq!(gq_goal.iterations, 1);
    let gq_starts = starts_for_thread(&state, &goal_queued_t);
    assert_eq!(gq_starts.len(), 3);
    assert!(gq_starts[1].prompt.contains("Active goal: Queue priority"));
    assert_eq!(gq_starts[2].run_id, q_goal_user);
    assert_eq!(gq_starts[2].prompt, "user constraint during goal");

    // 5. Capped goal (iterations=20): NOT auto-continued (1 run, 1 delivery, Interrupted).
    let gcap_detail = orch2.get_thread_detail(&goal_capped_t).unwrap().unwrap();
    assert_eq!(gcap_detail.runs.len(), 1);
    assert_eq!(gcap_detail.thread.status, ThreadStatus::Interrupted);
    assert_eq!(gcap_detail.thread.goal.unwrap().iterations, 20);
    assert_eq!(starts_for_thread(&state, &goal_capped_t).len(), 1);

    // 6. Paused goal: NOT auto-continued (1 run, 1 delivery, Interrupted, Paused).
    let gp_detail = orch2.get_thread_detail(&goal_paused_t).unwrap().unwrap();
    assert_eq!(gp_detail.runs.len(), 1);
    assert_eq!(gp_detail.thread.status, ThreadStatus::Interrupted);
    assert_eq!(gp_detail.thread.goal.unwrap().status, ThreadGoalStatus::Paused);
    assert_eq!(starts_for_thread(&state, &goal_paused_t).len(), 1);

    worker2.shutdown().await;
    drop(orch2);

    // Reopen again: idempotent, 0 interrupted, 0 continued.
    let orch3 = open_orchestrator(&db_path);
    let startup3 = ProviderRuntimeRecoveryService::recover_on_startup(&orch3)
        .await
        .expect("idempotent startup recovery");
    assert_eq!(startup3.interrupted_runs, 0);
    assert_eq!(startup3.continued_threads, 0);
}

#[tokio::test]
async fn disk_reopen_compaction_summary_consumed_once() {
    // --- A: Compact before reopen, replay compact receipt, then send r2 & r3 ---
    let temp_a = TempDbDir::new("compaction-pending");
    let db_a = temp_a.db_path();
    let state_a = Arc::new(Mutex::new(AdapterState::default()));

    let orch1 = open_orchestrator(&db_a);
    let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state_a)));
    let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);
    let proj = create_project(&orch1, "mock").await;
    let thread_a = create_thread(&orch1, &proj, "mock", "Compact Pending").await;

    let r1 = RunId::generate();
    push_script(&state_a, &thread_a, TurnScript::Settle { text: "r1 ok".to_owned() });
    send_message_with_cmd(&orch1, CommandId::generate(), &thread_a, r1.clone(), "initial context", false, None).await;
    wait_until("r1 completed", Duration::from_secs(5), || {
        orch1.get_thread_detail(&thread_a).unwrap().unwrap().thread.status == ThreadStatus::Idle
    })
    .await;

    let cmd_compact = CommandId::generate();
    let receipt_compact = orch1
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: cmd_compact.clone(),
            thread_id: thread_a.clone(),
            summary: Some("persisted summary v1".to_owned()),
        })
        .await
        .expect("compact");
    assert_eq!(receipt_compact.status, CommandReceiptStatus::Accepted);

    worker1.shutdown().await;
    adapter1.clear_senders();
    drop(adapter1);
    drop(orch1);

    let orch2 = open_orchestrator(&db_a);
    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
        .await
        .expect("recover idle compacted");
    assert_eq!(startup.continued_threads, 0);

    // Replay compact command_id after disk reopen: identical receipt, single compaction note.
    assert_eq!(
        orch2
            .dispatch(OrchestrationCommand::ThreadCompact {
                command_id: cmd_compact,
                thread_id: thread_a.clone(),
                summary: Some("should not duplicate".to_owned()),
            })
            .await
            .expect("replay compact"),
        receipt_compact
    );
    let compact_notes = orch2
        .get_thread_detail(&thread_a)
        .unwrap()
        .unwrap()
        .items
        .iter()
        .filter(|item| matches!(item, TurnItem::SystemNote { message, .. } if message.contains("persisted summary v1")))
        .count();
    assert_eq!(compact_notes, 1);

    let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state_a)));
    let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);
    set_default_script(&state_a, &thread_a, TurnScript::Settle { text: "ok".to_owned() });

    let r2 = RunId::generate();
    send_message_with_cmd(&orch2, CommandId::generate(), &thread_a, r2.clone(), "after reopen", false, None).await;
    wait_until("r2 completed", Duration::from_secs(5), || {
        orch2.get_thread_detail(&thread_a).unwrap().unwrap().thread.status == ThreadStatus::Idle
    })
    .await;

    let r3 = RunId::generate();
    send_message_with_cmd(&orch2, CommandId::generate(), &thread_a, r3.clone(), "next turn", false, None).await;
    wait_until("r3 completed", Duration::from_secs(5), || {
        orch2
            .get_thread_detail(&thread_a)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == r3 && r.status == RunStatus::Completed)
    })
    .await;

    let starts_a = starts_for_thread(&state_a, &thread_a);
    assert_eq!(starts_a.len(), 3);
    assert!(!starts_a[0].prompt.contains(COMPACTION_HEADER));
    assert!(starts_a[1].prompt.contains(COMPACTION_HEADER));
    assert!(starts_a[1].prompt.contains("persisted summary v1"));
    assert!(!starts_a[2].prompt.contains(COMPACTION_HEADER));

    worker2.shutdown().await;
    drop(orch2);

    // --- B: r2 startTurn already succeeded in effect_outbox before crash; continuation must NOT re-inject ---
    let temp_b = TempDbDir::new("compaction-delivered");
    let db_b = temp_b.db_path();
    let state_b = Arc::new(Mutex::new(AdapterState::default()));

    let orch_b1 = open_orchestrator(&db_b);
    let adapter_b1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state_b)));
    let worker_b1 = start_worker_with_adapters(&orch_b1, vec![("Mock", Arc::clone(&adapter_b1))]);
    let proj_b = create_project(&orch_b1, "mock").await;
    let thread_b = create_thread(&orch_b1, &proj_b, "mock", "Compact Delivered").await;

    let br1 = RunId::generate();
    push_script(&state_b, &thread_b, TurnScript::Settle { text: "br1 ok".to_owned() });
    send_message_with_cmd(&orch_b1, CommandId::generate(), &thread_b, br1, "history", false, None).await;
    wait_until("br1 completed", Duration::from_secs(5), || {
        orch_b1.get_thread_detail(&thread_b).unwrap().unwrap().thread.status == ThreadStatus::Idle
    })
    .await;
    orch_b1
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_b.clone(),
            summary: Some("delivered once summary".to_owned()),
        })
        .await
        .expect("compact b");

    let br2 = RunId::generate();
    push_script(&state_b, &thread_b, TurnScript::Hold);
    send_message_with_cmd(&orch_b1, CommandId::generate(), &thread_b, br2.clone(), "consume summary", false, None).await;
    wait_until("br2 startTurn succeeded in outbox", Duration::from_secs(5), || {
        db_count(
            &orch_b1,
            "SELECT COUNT(*) FROM effect_outbox WHERE thread_id = ?1 AND effect_type = 'startTurn' AND status = 'succeeded'",
            thread_b.as_str(),
        ) == 2
    })
    .await;

    // Crash after startTurn succeeded.
    worker_b1.shutdown().await;
    adapter_b1.clear_senders();
    drop(adapter_b1);
    drop(orch_b1);

    let orch_b2 = open_orchestrator(&db_b);
    {
        let db = orch_b2.db().lock().unwrap();
        cgear_core::SettingsStore::save_server_settings(
            db.connection(),
            &cgear_contracts::ServerSettings {
                continue_threads_after_server_update: false,
                ..Default::default()
            },
        )
        .unwrap();
    }
    set_default_script(&state_b, &thread_b, TurnScript::Settle { text: "cont done".to_owned() });
    let startup_b = ProviderRuntimeRecoveryService::recover_on_startup(&orch_b2)
        .await
        .expect("recover b");
    assert_eq!(startup_b.continued_threads, 0);
    send_message_with_cmd(&orch_b2, CommandId::generate(), &thread_b, RunId::generate(), "manual followup", false, None).await;

    let adapter_b2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state_b)));
    let worker_b2 = start_worker_with_adapters(&orch_b2, vec![("Mock", Arc::clone(&adapter_b2))]);
    wait_until("b continuation completed", Duration::from_secs(5), || {
        let d = orch_b2.get_thread_detail(&thread_b).unwrap().unwrap();
        d.thread.status == ThreadStatus::Idle && d.runs.len() == 3
    })
    .await;

    let starts_b = starts_for_thread(&state_b, &thread_b);
    assert_eq!(starts_b.len(), 3);
    assert_eq!(
        starts_b
            .iter()
            .filter(|s| s.prompt.contains(COMPACTION_HEADER))
            .count(),
        1,
        "compaction summary must be injected exactly once across crash reopen"
    );
    assert!(starts_b[1].prompt.contains("delivered once summary"));
    assert!(!starts_b[2].prompt.contains(COMPACTION_HEADER));

    worker_b2.shutdown().await;
}

#[test]
fn disk_reopen_stops_sessions_and_records_native_resume_handle_behavior() {
    let temp = TempDbDir::new("resume-sessions");
    let db_path = temp.db_path();
    let state = Arc::new(Mutex::new(AdapterState::default()));

    // Simulate hard process crash (no worker.shutdown(), no session_manager.shutdown_all())
    // by terminating gen1's isolated Tokio runtime in the background.
    let db_path_gen1 = db_path.clone();
    let state_gen1 = Arc::clone(&state);
    let (t_resumable, t_non, first_native_resumable, first_native_non) = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build gen1 runtime");
        let out = rt.block_on(async move {
            let orch1 = open_orchestrator(&db_path_gen1);
            let resumable1 = Arc::new(RecordingAdapter::new("resumable", true, Arc::clone(&state_gen1)));
            let non_resumable1 =
                Arc::new(RecordingAdapter::new("non-resumable", false, Arc::clone(&state_gen1)));
            let _worker1 = start_worker_with_adapters(
                &orch1,
                vec![
                    ("Resumable", Arc::clone(&resumable1)),
                    ("NonResumable", Arc::clone(&non_resumable1)),
                ],
            );

            let proj = create_project(&orch1, "resumable").await;
            let t_resumable = create_thread(&orch1, &proj, "resumable", "Resumable").await;
            let t_non = create_thread(&orch1, &proj, "non-resumable", "NonResumable").await;

            push_script(&state_gen1, &t_resumable, TurnScript::Settle { text: "r1".to_owned() });
            push_script(&state_gen1, &t_non, TurnScript::Settle { text: "r1".to_owned() });
            send_message_with_cmd(&orch1, CommandId::generate(), &t_resumable, RunId::generate(), "hi", false, None).await;
            send_message_with_cmd(&orch1, CommandId::generate(), &t_non, RunId::generate(), "hi", false, None).await;
            wait_until("both initial runs completed", Duration::from_secs(5), || {
                orch1.get_thread_shell(&t_resumable).unwrap().unwrap().status == ThreadStatus::Idle
                    && orch1.get_thread_shell(&t_non).unwrap().unwrap().status == ThreadStatus::Idle
            })
            .await;

            push_script(&state_gen1, &t_resumable, TurnScript::Hold);
            push_script(&state_gen1, &t_non, TurnScript::Hold);
            send_message_with_cmd(&orch1, CommandId::generate(), &t_resumable, RunId::generate(), "in flight", false, None).await;
            send_message_with_cmd(&orch1, CommandId::generate(), &t_non, RunId::generate(), "in flight", false, None).await;
            wait_until("both second runs running", Duration::from_secs(5), || {
                orch1
                    .get_thread_detail(&t_resumable)
                    .unwrap()
                    .unwrap()
                    .runs
                    .iter()
                    .filter(|r| r.status == RunStatus::Running)
                    .count()
                    == 1
                    && orch1
                        .get_thread_detail(&t_non)
                        .unwrap()
                        .unwrap()
                        .runs
                        .iter()
                        .filter(|r| r.status == RunStatus::Running)
                        .count()
                        == 1
            })
            .await;

            let first_native_resumable = opens_for_thread(&state_gen1, &t_resumable)[0]
                .returned_native_id
                .clone();
            let first_native_non = opens_for_thread(&state_gen1, &t_non)[0]
                .returned_native_id
                .clone();
            (t_resumable, t_non, first_native_resumable, first_native_non)
        });
        // Terminate gen1 without running EffectWorker::shutdown / close_session.
        rt.shutdown_background();
        out
    })
    .join()
    .expect("gen1 crash thread finished");

    let rt2 = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build gen2 runtime");
    rt2.block_on(async move {
        let orch2 = open_orchestrator(&db_path);
        {
            let db = orch2.db().lock().unwrap();
            cgear_core::SettingsStore::save_server_settings(
                db.connection(),
                &cgear_contracts::ServerSettings {
                    continue_threads_after_server_update: false,
                    ..Default::default()
                },
            )
            .unwrap();
        }
        // Before recovery, persisted provider_sessions rows are still non-stopped.
        assert!(
            db_total_count(
                &orch2,
                "SELECT COUNT(*) FROM provider_sessions WHERE status IN ('starting', 'ready', 'running', 'waiting')"
            ) >= 2
        );

        let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
            .await
            .expect("recover_on_startup");
        assert_eq!(startup.continued_threads, 0);
        assert!(startup.stopped_sessions >= 2);
        assert_eq!(
            db_total_count(
                &orch2,
                "SELECT COUNT(*) FROM provider_sessions WHERE status IN ('starting', 'ready', 'running', 'waiting')"
            ),
            0
        );

        set_default_script(&state, &t_resumable, TurnScript::Settle { text: "resumed".to_owned() });
        set_default_script(&state, &t_non, TurnScript::Settle { text: "resumed".to_owned() });
        let resumable2 = Arc::new(RecordingAdapter::new("resumable", true, Arc::clone(&state)));
        let non_resumable2 = Arc::new(RecordingAdapter::new("non-resumable", false, Arc::clone(&state)));
        let worker2 = start_worker_with_adapters(
            &orch2,
            vec![
                ("Resumable", Arc::clone(&resumable2)),
                ("NonResumable", Arc::clone(&non_resumable2)),
            ],
        );

        for tid in [&t_resumable, &t_non] {
            send_message_with_cmd(&orch2, CommandId::generate(), tid, RunId::generate(), "manual followup", false, None).await;
        }
        wait_until("both manual followups settled", Duration::from_secs(5), || {
            orch2.get_thread_shell(&t_resumable).unwrap().unwrap().status == ThreadStatus::Idle
                && orch2.get_thread_shell(&t_non).unwrap().unwrap().status == ThreadStatus::Idle
        })
        .await;

        let res_opens = opens_for_thread(&state, &t_resumable);
        assert_eq!(res_opens.len(), 2);
        assert_eq!(res_opens[0].instance_id.as_str(), "resumable");
        assert_eq!(res_opens[1].instance_id.as_str(), "resumable");
        assert_eq!(
            res_opens[1].native_thread_id.as_deref(),
            Some(first_native_resumable.as_str())
        );
        assert_eq!(starts_for_thread(&state, &t_resumable).len(), 3);

        // The adapter explicitly disables native restoration after a process restart.
        let non_opens = opens_for_thread(&state, &t_non);
        assert_eq!(non_opens.len(), 2);
        assert_eq!(non_opens[0].instance_id.as_str(), "non-resumable");
        assert_eq!(non_opens[1].instance_id.as_str(), "non-resumable");
        assert!(!first_native_non.is_empty());
        assert!(non_opens[1].native_thread_id.is_none());
        assert!(starts_for_thread(&state, &t_non)[2].prompt.contains("[Context handoff"));
        assert_eq!(starts_for_thread(&state, &t_non).len(), 3);

        worker2.shutdown().await;
    });
}

#[test]
fn disk_reopen_usage_limit_recovery_persists_and_resumes_when_due() {
    let temp = TempDbDir::new("usage-limit-restart");
    let db_path = temp.db_path();
    let state = Arc::new(Mutex::new(AdapterState::default()));

    // Run generation 1 in an isolated single-threaded Tokio runtime whose shutdown_background()
    // simulates OS process termination. The persisted `limit_recovery_json` on the thread row
    // must survive the restart and resume once `resume_at <= now`.
    let db_path_gen1 = db_path.clone();
    let state_gen1 = Arc::clone(&state);
    let (thread_id, run1_id, resume_at) = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build gen1 runtime");
        let result = rt.block_on(async move {
            let orch1 = open_orchestrator(&db_path_gen1);
            let adapter1 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state_gen1)));
            let worker1 = start_worker_with_adapters(&orch1, vec![("Mock", Arc::clone(&adapter1))]);
            let proj = create_project(&orch1, "mock").await;
            let thread_id = create_thread(&orch1, &proj, "mock", "Quota Restart").await;
            let run1 = RunId::generate();

            push_script(
                &state_gen1,
                &thread_id,
                TurnScript::Fail {
                    message: "Rate limit exceeded; retry after 5s".to_owned(),
                    retryable: true,
                },
            );
            send_message_with_cmd(
                &orch1,
                CommandId::generate(),
                &thread_id,
                run1.clone(),
                "hit quota",
                false,
                None,
            )
            .await;

            wait_until("usage limit recovery persisted", Duration::from_secs(5), || {
                let d = orch1.get_thread_detail(&thread_id).unwrap().unwrap();
                d.thread.status == ThreadStatus::Error
                    && d.thread.limit_recovery.is_some()
                    && d.items.iter().any(|item| {
                        matches!(
                            item,
                            TurnItem::SystemNote { message, .. }
                                if message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX)
                        )
                    })
            })
            .await;

            let recovery = orch1
                .get_thread_shell(&thread_id)
                .unwrap()
                .unwrap()
                .limit_recovery
                .expect("persisted limit_recovery");
            assert_eq!(recovery.failed_run_id, run1);
            assert_eq!(recovery.retry_count, 1);

            worker1.shutdown().await;
            adapter1.clear_senders();
            drop(adapter1);
            drop(orch1);
            (thread_id, run1, recovery.resume_at)
        });
        rt.shutdown_background();
        result
    })
    .join()
    .expect("gen1 thread finished");

    // Generation 2: reopen disk SQLite and verify recovery state survived intact.
    let rt2 = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build gen2 runtime");
    rt2.block_on(async move {
        let orch2 = open_orchestrator(&db_path);
        let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch2)
            .await
            .expect("recover_on_startup");
        assert_eq!(startup.interrupted_runs, 0);
        assert_eq!(startup.continued_threads, 0);

        let shell_before = orch2
            .get_thread_shell(&thread_id)
            .unwrap()
            .unwrap();
        let persisted = shell_before
            .limit_recovery
            .expect("limit_recovery must survive SQLite reopen");
        assert_eq!(persisted.failed_run_id, run1_id);
        assert_eq!(persisted.resume_at, resume_at);

        // Sweeping before `resume_at` must not fire early.
        let before_due = IsoDateTime::new(
            (chrono::DateTime::parse_from_rfc3339(resume_at.as_str()).unwrap()
                - chrono::Duration::seconds(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        );
        assert_eq!(
            orch2
                .process_due_limit_recoveries(&before_due)
                .await
                .expect("early sweep"),
            0
        );
        assert!(
            orch2
                .get_thread_shell(&thread_id)
                .unwrap()
                .unwrap()
                .limit_recovery
                .is_some()
        );

        set_default_script(
            &state,
            &thread_id,
            TurnScript::Settle {
                text: "resumed after restart".to_owned(),
            },
        );
        let adapter2 = Arc::new(RecordingAdapter::new("mock", true, Arc::clone(&state)));
        let worker2 = start_worker_with_adapters(&orch2, vec![("Mock", Arc::clone(&adapter2))]);

        // Sweeping at `resume_at` dispatches the deterministic continuation and clears state.
        assert_eq!(
            orch2
                .process_due_limit_recoveries(&resume_at)
                .await
                .expect("due sweep"),
            1
        );
        wait_until("usage limit continuation completed", Duration::from_secs(5), || {
            let detail = orch2.get_thread_detail(&thread_id).unwrap().unwrap();
            detail.thread.limit_recovery.is_none()
                && detail.thread.status == ThreadStatus::Idle
                && detail.runs.len() == 2
                && detail.runs[0].id == run1_id
                && detail.runs[0].status == RunStatus::Failed
                && detail.runs[1].status == RunStatus::Completed
        })
        .await;
        assert_eq!(starts_for_thread(&state, &thread_id).len(), 2);

        // A repeated sweep is a no-op (at-most-once).
        assert_eq!(
            orch2
                .process_due_limit_recoveries(&resume_at)
                .await
                .expect("repeat sweep"),
            0
        );
        assert_eq!(starts_for_thread(&state, &thread_id).len(), 2);

        // Ineligible threads (e.g., settled before due time) clear limit_recovery without resuming.
        let proj = create_project(&orch2, "mock").await;
        let settled_thread = create_thread(&orch2, &proj, "mock", "Settled Quota").await;
        let failed_run = RunId::generate();
        push_script(
            &state,
            &settled_thread,
            TurnScript::Fail {
                message: "Rate limit exceeded; retry after 60s".to_owned(),
                retryable: true,
            },
        );
        send_message_with_cmd(
            &orch2,
            CommandId::generate(),
            &settled_thread,
            failed_run.clone(),
            "hit quota then settle",
            false,
            None,
        )
        .await;
        wait_until("settled thread limit_recovery persisted", Duration::from_secs(5), || {
            orch2
                .get_thread_shell(&settled_thread)
                .unwrap()
                .unwrap()
                .limit_recovery
                .is_some()
        })
        .await;
        let settled_recovery = orch2
            .get_thread_shell(&settled_thread)
            .unwrap()
            .unwrap()
            .limit_recovery
            .unwrap();
        let settle_receipt = orch2
            .dispatch(OrchestrationCommand::ThreadSettle {
                command_id: CommandId::generate(),
                thread_id: settled_thread.clone(),
            })
            .await
            .expect("settle thread");
        assert_eq!(settle_receipt.status, CommandReceiptStatus::Accepted);
        assert!(
            orch2
                .get_thread_shell(&settled_thread)
                .unwrap()
                .unwrap()
                .limit_recovery
                .is_none(),
            "ThreadSettle must clear limit_recovery"
        );
        assert_eq!(
            orch2
                .process_due_limit_recoveries(&settled_recovery.resume_at)
                .await
                .expect("settled sweep"),
            0
        );
        assert_eq!(starts_for_thread(&state, &settled_thread).len(), 1);

        worker2.shutdown().await;
    });
}

fn seed_auth_session_with_mode(orch: &Orchestrator, session_id: &str, mode: RuntimeMode) {
    let mode_str = cgear_core::projection::enum_to_str(&mode).expect("serialize runtime mode");
    let db = orch.db().lock().unwrap();
    db.connection()
        .execute(
            "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
             VALUES (?1, ?2, 'test', '[\"orchestration:read\",\"orchestration:operate\"]', ?3, '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL)",
            rusqlite::params![session_id, format!("hash_{session_id}"), mode_str],
        )
        .expect("insert auth_session");
}

async fn setup_topic_lead_for_restart(
    orch: &Orchestrator,
    session_id: &str,
    session_mode: RuntimeMode,
    topic_ceiling: RuntimeMode,
) -> (cgear_contracts::TopicId, ThreadId, RunId) {
    let project_id = create_project(orch, "mock").await;
    let topic_id = cgear_contracts::TopicId::new(format!("topic_{}", Uuid::new_v4()));
    let lead_thread_id = ThreadId::new(format!("lead_{}", Uuid::new_v4()));
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: topic_id.to_string(),
            title: "Lead Restart Grant Topic".to_owned(),
            brief_md: "Test brief".to_owned(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("mock"),
            model_selection: model_selection("mock", "mock-model"),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(topic_ceiling),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id,
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("dispatch topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let lead_before = orch.get_thread_detail(&lead_thread_id).unwrap().unwrap();
    assert_eq!(lead_before.thread.runtime_mode, RuntimeMode::ApprovalRequired);

    seed_auth_session_with_mode(orch, session_id, session_mode);
    let state = Arc::new(Mutex::new(AdapterState::default()));
    let adapter = Arc::new(
        RecordingAdapter::new("mock", true, Arc::clone(&state))
            .with_lead_enforcement(cgear_contracts::LeadEnforcementLevel::Enforced),
    );
    let worker = start_worker_with_adapters(orch, vec![("Mock", Arc::clone(&adapter))]);
    push_script(&state, &lead_thread_id, TurnScript::Hold);

    let lead_run_id = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_thread_id.clone(),
                run_id: lead_run_id.clone(),
                text: "Coordinate work".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: false,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            session_mode,
            Some(session_id.to_owned()),
        )
        .await
        .expect("send lead turn");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until("lead run running", Duration::from_secs(5), || {
        orch.get_thread_detail(&lead_thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == lead_run_id && r.status == RunStatus::Running)
    })
    .await;
    worker.shutdown().await;
    adapter.clear_senders();

    (topic_id, lead_thread_id, lead_run_id)
}

async fn delegate_from_lead_run(
    orch: &Orchestrator,
    lead_thread_id: &ThreadId,
    lead_run_id: &RunId,
    worker_thread_id: &ThreadId,
    session_id: &str,
    session_mode: RuntimeMode,
) -> CommandReceipt {
    orch.dispatch_with_session(
        OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::generate(),
            parent_thread_id: lead_thread_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: worker_thread_id.clone(),
            child_run_id: RunId::generate(),
            title: "Post-restart delegated job".to_owned(),
            task: "Continue interrupted work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("mock", "mock-model"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        },
        session_mode,
        Some(session_id.to_owned()),
    )
    .await
    .expect("dispatch delegated task create")
}

#[tokio::test]
async fn topic_lead_restart_continuation_inherits_full_access_grant_and_allows_delegation() {
    let temp = TempDbDir::new("lead-grant-inherit");
    let orch = open_orchestrator(&temp.db_path());
    let session_id = "sess_lead_restart_full";
    let (topic_id, lead_thread_id, interrupted_run_id) =
        setup_topic_lead_for_restart(&orch, session_id, RuntimeMode::FullAccess, RuntimeMode::FullAccess)
            .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let lead_after = orch.get_thread_detail(&lead_thread_id).unwrap().unwrap();
    assert_eq!(lead_after.runs.len(), 2);
    assert_eq!(lead_after.runs[0].id, interrupted_run_id);
    assert_eq!(lead_after.runs[0].status, RunStatus::Interrupted);
    let continued = &lead_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(lead_after.thread.runtime_mode, RuntimeMode::ApprovalRequired);

    let grant = continued
        .delegation_grant
        .as_ref()
        .expect("delegation_grant inherited on Topic Lead restart continuation");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::FullAccess);
    assert_eq!(grant.granted_by_session_id.as_deref(), Some(session_id));
    let topic = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(grant.topic_revision, Some(topic.revision));

    let worker_thread_id = ThreadId::generate();
    let del = delegate_from_lead_run(
        &orch,
        &lead_thread_id,
        &continued.id,
        &worker_thread_id,
        session_id,
        RuntimeMode::FullAccess,
    )
    .await;
    assert_eq!(del.status, CommandReceiptStatus::Accepted, "delegate error: {:?}", del.error);
    let worker = orch.get_thread_shell(&worker_thread_id).unwrap().unwrap();
    assert_eq!(worker.runtime_mode, RuntimeMode::FullAccess);
}

#[tokio::test]
async fn topic_lead_restart_continuation_renarrows_grant_against_topic_and_session_ceilings() {
    // 1. Lowered Topic worker_runtime_ceiling clamps the Lead's inherited grant ceiling and bumps topic_revision.
    let temp_topic = TempDbDir::new("lead-grant-topic-clamp");
    let orch_topic = open_orchestrator(&temp_topic.db_path());
    let sess_topic = "sess_lead_topic_clamp";
    let (topic_id, lead_id, _) =
        setup_topic_lead_for_restart(&orch_topic, sess_topic, RuntimeMode::FullAccess, RuntimeMode::FullAccess)
            .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch_topic)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    let update_receipt = orch_topic
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: Some(RuntimeMode::AutoAcceptEdits),
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("topic update");
    assert_eq!(update_receipt.status, CommandReceiptStatus::Accepted);

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch_topic)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let lead_after = orch_topic.get_thread_detail(&lead_id).unwrap().unwrap();
    let continued = &lead_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::ApprovalRequired);
    let grant = continued.delegation_grant.as_ref().expect("grant inherited");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::AutoAcceptEdits);
    let topic = orch_topic.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(grant.topic_revision, Some(topic.revision));

    // 2. Lowered granting session max_runtime_mode clamps the Lead's inherited grant ceiling.
    let temp_sess = TempDbDir::new("lead-grant-session-clamp");
    let orch_sess = open_orchestrator(&temp_sess.db_path());
    let sess_id = "sess_lead_session_clamp";
    let (_topic_id, lead_id, _) =
        setup_topic_lead_for_restart(&orch_sess, sess_id, RuntimeMode::FullAccess, RuntimeMode::FullAccess)
            .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch_sess)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    {
        let db = orch_sess.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE auth_sessions SET max_runtime_mode = 'auto' WHERE session_id = ?1",
                [sess_id],
            )
            .expect("lower session max_runtime_mode");
    }

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch_sess)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let lead_after = orch_sess.get_thread_detail(&lead_id).unwrap().unwrap();
    let continued = &lead_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(
        continued.delegation_grant.as_ref().map(|g| g.runtime_ceiling),
        Some(RuntimeMode::Auto)
    );
    let worker_id = ThreadId::generate();
    let del = delegate_from_lead_run(
        &orch_sess,
        &lead_id,
        &continued.id,
        &worker_id,
        sess_id,
        RuntimeMode::Auto,
    )
    .await;
    assert_eq!(del.status, CommandReceiptStatus::Accepted, "delegate error: {:?}", del.error);
    assert_eq!(
        orch_sess.get_thread_shell(&worker_id).unwrap().unwrap().runtime_mode,
        RuntimeMode::Auto
    );
}

#[tokio::test]
async fn topic_lead_restart_continuation_drops_revoked_delegation_grant() {
    let temp = TempDbDir::new("lead-grant-revoked");
    let orch = open_orchestrator(&temp.db_path());
    let session_id = "sess_lead_revoked";
    let (_topic_id, lead_thread_id, _) =
        setup_topic_lead_for_restart(&orch, session_id, RuntimeMode::FullAccess, RuntimeMode::FullAccess)
            .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE auth_sessions SET revoked_at = ?2 WHERE session_id = ?1",
                rusqlite::params![session_id, IsoDateTime::now().as_str()],
            )
            .expect("revoke auth_session");
    }

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let lead_after = orch.get_thread_detail(&lead_thread_id).unwrap().unwrap();
    assert_eq!(lead_after.runs.len(), 2);
    let continued = &lead_after.runs[1];
    assert!(
        continued.delegation_grant.is_none(),
        "revoked granting session must not be inherited on Topic Lead continuation"
    );

    let del = delegate_from_lead_run(
        &orch,
        &lead_thread_id,
        &continued.id,
        &ThreadId::generate(),
        session_id,
        RuntimeMode::FullAccess,
    )
    .await;
    assert_eq!(del.status, CommandReceiptStatus::Rejected);
    assert!(
        del.error
            .as_deref()
            .unwrap_or("")
            .contains("no active delegation grant"),
        "expected missing grant error, got {:?}",
        del.error
    );
}
