use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, EnvironmentId, HandoffId,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderModelInfo, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderSessionCapabilities, ProviderStartTurnInput, ProviderSteerTurnInput,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities, RequestId,
    RequestStatus, RunId, RunRecord, RunStatus, RuntimeMode, RuntimePolicyEnforcement,
    RuntimeRequest, RuntimeRequestKind, ServerSettings, SessionId, ThreadHandoffMode,
    ThreadHandoffRecord, ThreadHandoffStatus, ThreadId, ThreadRelationship, TokenUsage, TurnItem,
    TurnItemId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService, SettingsStore,
};
use tokio::sync::Notify;
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct FakeState {
    opened: Vec<(ProviderOpenSessionInput, String)>,
    started: Vec<ProviderStartTurnInput>,
    closed: Vec<SessionId>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct FakeAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    native_prefix: String,
    supports_model_switch: bool,
    fail_next_open: Mutex<Option<String>>,
    reject_next_start: Mutex<bool>,
    drop_next_turn_events: Mutex<bool>,
    open_gate: Option<(Arc<Notify>, Arc<Notify>)>,
    state: Mutex<FakeState>,
}

impl FakeAdapter {
    fn new(
        instance_id: &str,
        driver: ProviderDriverKind,
        native_prefix: &str,
        supports_model_switch: bool,
    ) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            native_prefix: native_prefix.to_owned(),
            supports_model_switch,
            fail_next_open: Mutex::new(None),
            reject_next_start: Mutex::new(false),
            drop_next_turn_events: Mutex::new(false),
            open_gate: None,
            state: Mutex::new(FakeState::default()),
        }
    }

    fn with_open_gate(mut self, entered: Arc<Notify>, release: Arc<Notify>) -> Self {
        self.open_gate = Some((entered, release));
        self
    }

    fn fail_next_open(&self, msg: &str) {
        *self.fail_next_open.lock().expect("lock") = Some(msg.to_owned());
    }

    fn drop_next_turn_events(&self) {
        *self.drop_next_turn_events.lock().expect("lock") = true;
    }

    fn opened_inputs(&self) -> Vec<(ProviderOpenSessionInput, String)> {
        self.state.lock().expect("lock").opened.clone()
    }

    fn started_inputs(&self) -> Vec<ProviderStartTurnInput> {
        self.state.lock().expect("lock").started.clone()
    }

    fn closed_sessions(&self) -> Vec<SessionId> {
        self.state.lock().expect("lock").closed.clone()
    }
}

#[async_trait]
impl ProviderAdapter for FakeAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: self.supports_model_switch,
                supports_runtime_mode_switch_in_session: false,
                can_resume_after_restart: true,
            },
            turns: ProviderTurnCapabilities {
                supports_active_steering: false,
                supports_queued_messages: true,
                supports_interrupt: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: false,
                emits_tool_completed: false,
                supports_mcp_tools: false,
            },
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "fake-model".to_owned(),
            label: Some("Fake".to_owned()),
            description: None,
            is_default: Some(true),
            context_window: None,
            options: Vec::new(),
        }])
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        if let Some((entered, release)) = &self.open_gate {
            entered.notify_one();
            release.notified().await;
        }
        if let Some(err) = self.fail_next_open.lock().expect("lock").take() {
            return Err(ProviderAdapterError::SessionOpenFailed(err));
        }
        let mut st = self.state.lock().expect("lock");
        let n = st.opened.len() + 1;
        let native_id = input
            .native_thread_id
            .clone()
            .unwrap_or_else(|| format!("{}-{n}", self.native_prefix));
        st.senders.insert(input.session_id.clone(), events);
        st.opened.push((input, native_id.clone()));
        Ok(native_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let sender = {
            let mut st = self.state.lock().expect("lock");
            st.started.push(input.clone());
            st.senders.get(&input.session_id).cloned()
        };
        if std::mem::take(&mut *self.reject_next_start.lock().unwrap()) {
            return Err(ProviderAdapterError::TurnStartFailed("start rejected".into()));
        }
        let drop_events = {
            let mut flag = self.drop_next_turn_events.lock().expect("lock");
            let v = *flag;
            *flag = false;
            v
        };
        if drop_events {
            return Ok(());
        }
        if let Some(tx) = sender {
            let now = IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("nt-{}", input.run_id)),
                started_at: now.clone(),
            });
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: TurnItemId::new(format!("asst-{}", input.run_id)),
                delta: format!("ok:{}", input.run_id),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("ok".to_owned()),
                usage: Some(token_usage(20)),
                completed_at: now,
            });
        }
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
        let mut st = self.state.lock().expect("lock");
        st.senders.remove(session_id);
        st.closed.push(session_id.clone());
        Ok(())
    }
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "a23-test".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    )
}

fn model_selection(instance: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn token_usage(total_tokens: u64) -> TokenUsage {
    TokenUsage {
        input_tokens: total_tokens,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_tokens,
    }
}

async fn create_project(orch: &Orchestrator, title: &str, instance: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: title.to_owned(),
            workspace_root: "/tmp/a23-test".to_owned(),
            default_model_selection: Some(model_selection(instance, "m1")),
        })
        .await
        .expect("project create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(
    orch: &Orchestrator,
    project_id: &ProjectId,
    instance: &str,
    model: &str,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "Main".to_owned(),
            model_selection: model_selection(instance, model),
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
            link_origin: None,
        })
        .await
        .expect("thread create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn setup_project_and_thread(
    orch: &Orchestrator,
    instance: &str,
    model: &str,
) -> (ProjectId, ThreadId) {
    let project_id = create_project(orch, "A23", instance).await;
    let thread_id = create_thread(orch, &project_id, instance, model).await;
    (project_id, thread_id)
}

async fn fork_thread(orch: &Orchestrator, parent_id: &ThreadId, title: &str) -> ThreadId {
    let fork_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some(title.to_owned()),
            workspace_mode: None,
        })
        .await
        .expect("thread fork");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    fork_id
}

async fn send_msg_with_model(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    model: Option<ModelSelection>,
    queue_if_running: bool,
) -> RunId {
    let run_id = RunId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: text.to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: model,
            queue_if_running,
            attachments: Vec::new(),
        })
        .await
        .expect("send msg");
    assert_eq!(
        r.status,
        CommandReceiptStatus::Accepted,
        "send_msg rejected: {:?}",
        r.error
    );
    run_id
}

async fn send_msg(orch: &Orchestrator, thread_id: &ThreadId, text: &str, queue: bool) -> RunId {
    send_msg_with_model(orch, thread_id, text, None, queue).await
}

async fn settle_run(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId, answer: &str) {
    let now = IsoDateTime::now();
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        started_at: now.clone(),
    })
    .await
    .expect("turn started");
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: TurnItemId::new(format!("asst-{run_id}")),
        delta: answer.to_owned(),
    })
    .await
    .expect("text delta");
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: None,
        usage: Some(token_usage(20)),
        completed_at: now,
    })
    .await
    .expect("turn settled");
}

async fn wait_for_started(adapter: &FakeAdapter, expected: usize) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if adapter.started_inputs().len() >= expected {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {expected} started turns; got {}",
            adapter.started_inputs().len()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_run_terminal(orch: &Orchestrator, run_id: &RunId) -> RunStatus {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let status = {
            let db = orch.db().lock().expect("lock");
            ProjectionStore::get_run(db.connection(), run_id)
                .expect("get_run")
                .expect("run exists")
                .status
        };
        if status.is_terminal() {
            return status;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for run {run_id} terminal; last={status:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_start_turn_settled(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let status: Option<String> = {
            let db = orch.db().lock().expect("lock");
            match db.connection().query_row(
                "SELECT status FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'startTurn'
                   AND json_extract(payload_json, '$.runId') = ?2
                 ORDER BY rowid DESC LIMIT 1",
                rusqlite::params![thread_id.as_str(), run_id.as_str()],
                |row| row.get(0),
            ) {
                Ok(status) => Some(status),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(err) => panic!("query effect_outbox failed: {err}"),
            }
        };
        if matches!(status.as_deref(), Some("succeeded" | "failed")) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for startTurn outbox settle for {run_id}; status={status:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn count_merge_notes(orch: &Orchestrator, thread_id: &ThreadId) -> usize {
    orch.get_thread_detail(thread_id)
        .expect("detail")
        .expect("thread")
        .items
        .iter()
        .filter(|i| matches!(i, TurnItem::SystemNote { message, .. } if message.starts_with("Merged fork ")))
        .count()
}

fn insert_synthetic_run(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    ordinal: u64,
    status: RunStatus,
) {
    let now = IsoDateTime::now();
    let started_at = matches!(
        status,
        RunStatus::Running | RunStatus::Completed | RunStatus::Failed | RunStatus::Interrupted
    )
    .then(|| now.clone());
    let completed_at = status.is_terminal().then(|| now.clone());
    let mut db = orch.db().lock().expect("lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        ProjectionStore::upsert_run(
            tx,
            &RunRecord {
                id: run_id.clone(),
                thread_id: thread_id.clone(),
                ordinal,
                status,
                provider_instance_id: ProviderInstanceId::new("p1"),
                model_selection: model_selection("p1", "m1"),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                parent_run_id: None,
                delegated_task_id: None,
                requested_at: now.clone(),
                started_at,
                completed_at,
                error: None,
                attachments: Vec::new(),
                usage: None,
                queue_order: None,
            },
        )?;
        Ok(())
    })
    .expect("upsert synthetic run");
}

fn insert_assistant_item(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: Option<&RunId>,
    item_id: &TurnItemId,
    text: &str,
) {
    let now = IsoDateTime::now();
    let mut db = orch.db().lock().expect("lock");
    db.transaction(|tx| -> anyhow::Result<()> {
        ProjectionStore::upsert_turn_item(
            tx,
            &TurnItem::AssistantMessage {
                id: item_id.clone(),
                thread_id: thread_id.clone(),
                run_id: run_id.cloned(),
                text: text.to_owned(),
                streaming: false,
                created_at: now.clone(),
                updated_at: now,
            },
        )?;
        Ok(())
    })
    .expect("upsert assistant item");
}

#[tokio::test]
async fn merge_fork_enforces_fork_relationship_and_project_boundary() {
    let orch = make_orchestrator();
    let project_a = create_project(&orch, "ProjA", "p1").await;
    let project_b = create_project(&orch, "ProjB", "p1").await;
    let parent_a = create_thread(&orch, &project_a, "p1", "m1").await;
    let unrelated = create_thread(&orch, &project_a, "p1", "m1").await;
    let parent_b = create_thread(&orch, &project_b, "p1", "m1").await;
    let fork_a = fork_thread(&orch, &parent_a, "Fork A").await;

    // 1. Standalone thread cannot be merged into another thread.
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: unrelated.clone(),
            target_thread_id: Some(parent_a.clone()),
            summary: Some("should fail".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_a), 0);

    // 2. Delegated Subagent child cannot be merged via ThreadMergeFork.
    let subagent_id = ThreadId::generate();
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut shell = ProjectionStore::get_thread_shell(tx, &unrelated)?
                .expect("unrelated thread");
            shell.id = subagent_id.clone();
            shell.lineage.parent_thread_id = Some(parent_a.clone());
            shell.lineage.relationship_to_parent = Some(ThreadRelationship::Subagent);
            shell.lineage.root_thread_id = parent_a.clone();
            ProjectionStore::upsert_thread(tx, &shell)?;
            Ok(())
        })
        .expect("insert subagent");
    }
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: subagent_id,
            target_thread_id: Some(parent_a.clone()),
            summary: Some("subagent".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_a), 0);

    // 3. Fork cannot merge into a thread that is not its parent (even same project).
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_a.clone(),
            target_thread_id: Some(unrelated.clone()),
            summary: Some("wrong target".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &unrelated), 0);

    // 4. Fork cannot merge into itself.
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_a.clone(),
            target_thread_id: Some(fork_a.clone()),
            summary: Some("self".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);

    // 5. Cross-project mismatch is rejected even if lineage was tampered.
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut shell = ProjectionStore::get_thread_shell(tx, &fork_a)?.expect("fork");
            shell.lineage.parent_thread_id = Some(parent_b.clone());
            ProjectionStore::upsert_thread(tx, &shell)?;
            Ok(())
        })
        .expect("tamper parent");
    }
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_a,
            target_thread_id: Some(parent_b.clone()),
            summary: Some("cross-project".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_b), 0);
}

#[tokio::test]
async fn merge_fork_rejects_archived_busy_queued_pending_request_and_handoff_lock() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let fork_id = fork_thread(&orch, &parent_id, "Fork Busy").await;
    let f_run = send_msg(&orch, &fork_id, "investigate", false).await;
    settle_run(&orch, &fork_id, &f_run, "found fix").await;

    // 1. Target running.
    let active_run = send_msg(&orch, &parent_id, "parent busy", false).await;
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run.clone()),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_id), 0);

    // 2. Target has queued run while idle (queue_held scenario).
    let queued_run = RunId::generate();
    insert_synthetic_run(&orch, &parent_id, &queued_run, 99, RunStatus::Queued);
    settle_run(&orch, &parent_id, &active_run, "done").await;
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run.clone()),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_id), 0);
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut run = ProjectionStore::get_run(tx, &queued_run)?.expect("queued");
            run.status = RunStatus::Cancelled;
            run.completed_at = Some(IsoDateTime::now());
            ProjectionStore::upsert_run(tx, &run)?;
            Ok(())
        })
        .expect("cancel queued");
    }

    // 3. Target has pending runtime request (even if denormalized count is stale 0).
    let req_id = RequestId::generate();
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_runtime_request(
                tx,
                &RuntimeRequest {
                    id: req_id.clone(),
                    thread_id: parent_id.clone(),
                    run_id: Some(active_run.clone()),
                    turn_item_id: None,
                    native_request_id: None,
                    kind: RuntimeRequestKind::Command,
                    status: RequestStatus::Pending,
                    prompt: Some("Approve ls".to_owned()),
                    reason: None,
                    tool_name: Some("shell".to_owned()),
                    input: None,
                    questions: Vec::new(),
                    decision: None,
                    feedback: None,
                    answers: None,
                    answered_by: None,
                    created_at: now,
                    resolved_at: None,
                },
            )?;
            Ok(())
        })
        .expect("insert request");
    }
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run.clone()),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_id), 0);
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut req = ProjectionStore::get_runtime_request(tx, &req_id)?.expect("req");
            req.status = RequestStatus::Approved;
            req.resolved_at = Some(IsoDateTime::now());
            ProjectionStore::upsert_runtime_request(tx, &req)?;
            Ok(())
        })
        .expect("resolve req");
    }

    // 4. Target archived.
    let arch = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
        })
        .await
        .expect("archive");
    assert_eq!(arch.status, CommandReceiptStatus::Accepted);
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run.clone()),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_id), 0);
    let unarch = orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
        })
        .await
        .expect("unarchive");
    assert_eq!(unarch.status, CommandReceiptStatus::Accepted);

    // 5. Target handoff-locked.
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut shell = ProjectionStore::get_thread_shell(tx, &parent_id)?.expect("parent");
            shell.handoff = Some(ThreadHandoffRecord {
                id: HandoffId::generate(),
                thread_id: parent_id.clone(),
                mode: ThreadHandoffMode::ConversationOnly,
                status: ThreadHandoffStatus::Released,
                source_environment_id: EnvironmentId::new("env-src"),
                target_environment_id: EnvironmentId::new("env-dst"),
                target_project_id: None,
                summary: None,
                error: None,
                created_at: now.clone(),
                updated_at: now,
            });
            ProjectionStore::upsert_thread(tx, &shell)?;
            Ok(())
        })
        .expect("lock handoff");
    }
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run.clone()),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_merge_notes(&orch, &parent_id), 0);

    // Clear handoff lock -> now merge succeeds cleanly!
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut shell = ProjectionStore::get_thread_shell(tx, &parent_id)?.expect("parent");
            shell.handoff = None;
            ProjectionStore::upsert_thread(tx, &shell)?;
            Ok(())
        })
        .expect("clear handoff");
    }
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run),
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    assert_eq!(count_merge_notes(&orch, &parent_id), 1);
}

#[tokio::test]
async fn merge_fork_validates_stable_range_excludes_parent_history_and_unstable_runs() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let p_run = send_msg(&orch, &parent_id, "PARENT PREFORK PROMPT", false).await;
    settle_run(&orch, &parent_id, &p_run, "PARENT PREFORK ANSWER").await;

    // Fork inherits parent's pre-fork items with run_id = None, and title has quotes/parens/comma.
    let fork_id = fork_thread(&orch, &parent_id, "Stable \"Range\" (x), fork").await;

    // Run 1 completed, Run 2 failed, Run 3 running.
    let f_run1 = send_msg(&orch, &fork_id, "fork step 1", false).await;
    settle_run(&orch, &fork_id, &f_run1, "STABLE FINDING 1").await;

    let f_run2 = RunId::generate();
    let f_item2 = TurnItemId::new("failed_item_2");
    insert_synthetic_run(&orch, &fork_id, &f_run2, 2, RunStatus::Failed);
    insert_assistant_item(&orch, &fork_id, Some(&f_run2), &f_item2, "FAILED FINDING 2");

    let f_run3 = RunId::generate();
    let f_item3 = TurnItemId::new("running_item_3");
    insert_synthetic_run(&orch, &fork_id, &f_run3, 3, RunStatus::Running);
    insert_assistant_item(&orch, &fork_id, Some(&f_run3), &f_item3, "UNSTABLE FINDING 3");

    let loose_item = TurnItemId::new("loose_item_none");
    insert_assistant_item(&orch, &fork_id, None, &loose_item, "LOOSE FINDING");

    // Reject unstable source_run_id (Failed / Running).
    for bad_run in [&f_run2, &f_run3] {
        let r = orch
            .dispatch(OrchestrationCommand::ThreadMergeFork {
                command_id: CommandId::generate(),
                fork_thread_id: fork_id.clone(),
                target_thread_id: None,
                summary: None,
                source_run_id: Some(bad_run.clone()),
                source_item_id: None,
            })
            .await
            .expect("dispatch");
        assert_eq!(r.status, CommandReceiptStatus::Rejected);
    }

    // Reject source_item_id belonging to non-completed run.
    for bad_item in [&f_item2, &f_item3] {
        let r = orch
            .dispatch(OrchestrationCommand::ThreadMergeFork {
                command_id: CommandId::generate(),
                fork_thread_id: fork_id.clone(),
                target_thread_id: None,
                summary: None,
                source_run_id: None,
                source_item_id: Some(bad_item.clone()),
            })
            .await
            .expect("dispatch");
        assert_eq!(r.status, CommandReceiptStatus::Rejected);
    }

    // Reject source_run_id + source_item_id with run_id = None (mismatch).
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f_run1.clone()),
            source_item_id: Some(loose_item),
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);

    // Reject un-sliced merge while fork has active run.
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);

    // Cancel running run 3 so un-sliced merge is allowed and excludes failed run 2 + parent pre-fork items!
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut run = ProjectionStore::get_run(tx, &f_run3)?.expect("run3");
            run.status = RunStatus::Cancelled;
            run.completed_at = Some(IsoDateTime::now());
            ProjectionStore::upsert_run(tx, &run)?;
            Ok(())
        })
        .expect("cancel run3");
    }

    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    let detail = orch.get_thread_detail(&parent_id).expect("detail").expect("parent");
    let note = detail
        .items
        .iter()
        .rev()
        .find_map(|i| match i {
            TurnItem::SystemNote { message, .. } if message.starts_with("Merged fork ") => {
                Some(message.clone())
            }
            _ => None,
        })
        .expect("merge note");
    assert!(note.contains("Covered fork runs: 1-1"), "note={note}");
    assert!(note.contains("fork step 1"), "note={note}");
    assert!(note.contains("STABLE FINDING 1"), "note={note}");
    assert!(note.contains("LOOSE FINDING"), "note={note}");
    assert!(!note.contains("FAILED FINDING 2"), "note={note}");
    assert!(!note.contains("UNSTABLE FINDING 3"), "note={note}");
    assert!(!note.contains("PARENT PREFORK PROMPT"), "inherited leaked: {note}");
    assert!(!note.contains("PARENT PREFORK ANSWER"), "inherited leaked: {note}");

    // Out-of-order completed runs: source_item_id alone must exclude higher-ordinal run!
    let fork2 = fork_thread(&orch, &parent_id, "OOO").await;
    let r_low = RunId::generate();
    let r_high = RunId::generate();
    let low_item = TurnItemId::new("ooo_low_item");
    let high_item = TurnItemId::new("ooo_high_item");
    insert_synthetic_run(&orch, &fork2, &r_low, 1, RunStatus::Completed);
    insert_synthetic_run(&orch, &fork2, &r_high, 2, RunStatus::Completed);
    insert_assistant_item(&orch, &fork2, Some(&r_high), &high_item, "HIGH ORDINAL LEAK");
    insert_assistant_item(&orch, &fork2, Some(&r_low), &low_item, "LOW ORDINAL ONLY");

    // Different fork trying to merge while fork_id's merge note (with special title!) is still unconsumed must be rejected!
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork2.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: None,
            source_item_id: Some(low_item.clone()),
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);
    assert!(
        r.error.as_deref().unwrap_or("").contains(&fork_id.to_string()),
        "error should name pending fork: {:?}",
        r.error
    );

    // Consume fork_id's merge on parent_id with a completed turn.
    let p_consume = send_msg(&orch, &parent_id, "consume first merge", false).await;
    settle_run(&orch, &parent_id, &p_consume, "consumed").await;

    // Now fork2 can merge by source_item_id alone and must exclude HIGH ORDINAL LEAK!
    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork2,
            target_thread_id: None,
            summary: None,
            source_run_id: None,
            source_item_id: Some(low_item),
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    let detail = orch.get_thread_detail(&parent_id).expect("detail").expect("parent");
    let latest_note = detail
        .items
        .iter()
        .rev()
        .find_map(|i| match i {
            TurnItem::SystemNote { message, .. } if message.starts_with("Merged fork ") => {
                Some(message.clone())
            }
            _ => None,
        })
        .expect("latest merge note");
    assert!(latest_note.contains("LOW ORDINAL ONLY"), "note={latest_note}");
    assert!(!latest_note.contains("HIGH ORDINAL LEAK"), "note={latest_note}");
}

#[tokio::test]
async fn merge_fork_rejects_failed_only_fork_without_explicit_summary() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let fork_id = fork_thread(&orch, &parent_id, "Failed Only Fork").await;
    let f_run = RunId::generate();
    insert_synthetic_run(&orch, &fork_id, &f_run, 1, RunStatus::Failed);

    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Rejected);

    let r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: None,
            summary: Some("Manual postmortem note".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("dispatch");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
}

#[tokio::test]
async fn merge_fork_injects_latest_delta_once_on_reuse_and_ignores_queued_followup() {
    let orch = make_orchestrator();
    let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt", true));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Pi 1", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let r1 = send_msg(&orch, &parent_id, "hello", false).await;
    wait_for_started(&adapter, 1).await;
    assert_eq!(wait_for_run_terminal(&orch, &r1).await, RunStatus::Completed);

    let fork_id = fork_thread(&orch, &parent_id, "Supersede Fork").await;
    let f1 = send_msg(&orch, &fork_id, "attempt 1", false).await;
    settle_run(&orch, &fork_id, &f1, "FIRST SUPERSEDED FINDING").await;
    let m1 = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f1),
            source_item_id: None,
        })
        .await
        .expect("merge 1");
    assert_eq!(m1.status, CommandReceiptStatus::Accepted);

    let m2 = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: None,
            summary: Some("LATEST SUPERSEDING DELTA".to_owned()),
            source_run_id: None,
            source_item_id: None,
        })
        .await
        .expect("merge 2");
    assert_eq!(m2.status, CommandReceiptStatus::Accepted);

    let r2 = send_msg(&orch, &parent_id, "apply merge", false).await;
    let r3 = send_msg(&orch, &parent_id, "followup", true).await;
    wait_for_started(&adapter, 3).await;
    assert_eq!(wait_for_run_terminal(&orch, &r2).await, RunStatus::Completed);
    assert_eq!(wait_for_run_terminal(&orch, &r3).await, RunStatus::Completed);

    assert_eq!(adapter.opened_inputs().len(), 1);
    let started = adapter.started_inputs();
    let p2 = &started[1].message.text;
    let p3 = &started[2].message.text;
    assert!(p2.contains("[Context handoff from merged fork]"), "p2={p2}");
    assert!(p2.contains("LATEST SUPERSEDING DELTA"), "p2={p2}");
    assert!(!p2.contains("FIRST SUPERSEDED FINDING"), "p2={p2}");
    assert!(!p3.contains("LATEST SUPERSEDING DELTA"), "p3 duplicated merge: {p3}");
    assert!(!p3.contains("[Context handoff from merged fork]"), "p3={p3}");

    worker.shutdown().await;
}

#[tokio::test]
async fn failed_open_cancelled_queued_and_interrupted_open_do_not_swallow_merge_delta() {
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let adapter = Arc::new(
        FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt", false)
            .with_open_gate(entered.clone(), release.clone()),
    );
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Pi 1", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let fork_id = fork_thread(&orch, &parent_id, "Resilience Fork").await;
    let f1 = send_msg(&orch, &fork_id, "check", false).await;
    settle_run(&orch, &fork_id, &f1, "PRESERVED MERGE DELTA").await;
    let m = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f1),
            source_item_id: None,
        })
        .await
        .expect("merge");
    assert_eq!(m.status, CommandReceiptStatus::Accepted);

    // Run 1 fails during open_session.
    adapter.fail_next_open("boom");
    let r_fail = send_msg(&orch, &parent_id, "try 1", false).await;
    entered.notified().await;
    release.notify_one();
    assert_eq!(wait_for_run_terminal(&orch, &r_fail).await, RunStatus::Failed);

    // Run 2 starts open_session, then gets interrupted before start_turn (StartSkipped).
    let r_skip = send_msg(&orch, &parent_id, "try 2", false).await;
    entered.notified().await;
    let int_r = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            run_id: Some(r_skip.clone()),
            reason: None,
            hold_queue: None,
        })
        .await
        .expect("interrupt");
    assert_eq!(int_r.status, CommandReceiptStatus::Accepted);
    release.notify_one();
    assert_eq!(
        wait_for_run_terminal(&orch, &r_skip).await,
        RunStatus::Interrupted
    );
    wait_for_start_turn_settled(&orch, &parent_id, &r_skip).await;

    // Insert a cancelled queued run after the merge note.
    let r_cancelled = RunId::generate();
    insert_synthetic_run(&orch, &parent_id, &r_cancelled, 50, RunStatus::Cancelled);
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::new("u_cancelled"),
                    thread_id: parent_id.clone(),
                    run_id: Some(r_cancelled),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    notification: None,
                    sender_thread_id: None,
                    text: "never sent".to_owned(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                },
            )?;
            Ok(())
        })
        .expect("insert cancelled user item");
    }

    // Run 3 succeeds and must STILL receive PRESERVED MERGE DELTA exactly once!
    let r_ok = send_msg(&orch, &parent_id, "try 3", false).await;
    entered.notified().await;
    release.notify_one();
    wait_for_started(&adapter, 1).await;
    assert_eq!(wait_for_run_terminal(&orch, &r_ok).await, RunStatus::Completed);
    let p_ok = &adapter.started_inputs()[0].message.text;
    assert!(p_ok.contains("PRESERVED MERGE DELTA"), "p_ok={p_ok}");

    // Run 4 must NOT receive it again.
    let r_next = send_msg(&orch, &parent_id, "try 4", false).await;
    wait_for_started(&adapter, 2).await;
    assert_eq!(wait_for_run_terminal(&orch, &r_next).await, RunStatus::Completed);
    assert!(!adapter.started_inputs()[1].message.text.contains("PRESERVED MERGE DELTA"));

    worker.shutdown().await;
}

#[tokio::test]
async fn a49_interop_compaction_blocked_while_merge_pending_and_both_inject_when_compacted_first() {
    let orch = make_orchestrator();
    let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt", false));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Pi 1", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let r1 = send_msg(&orch, &parent_id, "initial", false).await;
    wait_for_started(&adapter, 1).await;
    assert_eq!(wait_for_run_terminal(&orch, &r1).await, RunStatus::Completed);
    {
        let mut db = orch.db().lock().expect("lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut settings = ServerSettings::default();
            settings.auto_compact_threshold_tokens = Some(1);
            settings.auto_compact_idle_minutes = Some(1);
            SettingsStore::save_server_settings(tx, &settings)?;
            Ok(())
        })
        .expect("save settings");
    }

    let fork_id = fork_thread(&orch, &parent_id, "Fork A49").await;
    let f1 = send_msg(&orch, &fork_id, "work", false).await;
    settle_run(&orch, &fork_id, &f1, "FORK RESULT FOR A49").await;
    let m = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f1),
            source_item_id: None,
        })
        .await
        .expect("merge");
    assert_eq!(m.status, CommandReceiptStatus::Accepted);

    let tc = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            summary: Some("blocked".to_owned()),
        })
        .await
        .expect("thread compact");
    assert_eq!(tc.status, CommandReceiptStatus::Rejected);

    let sc = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            run_id: RunId::generate(),
            text: "/compact blocked".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            attachments: Vec::new(),
        })
        .await
        .expect("slash compact");
    assert_eq!(sc.status, CommandReceiptStatus::Rejected);

    let compacted_idle = orch.maybe_idle_compact().await.expect("idle compact");
    assert_eq!(compacted_idle, 0);

    // Part B: consume pending merge, compact first, then merge while compaction is pending!
    let r2 = send_msg(&orch, &parent_id, "consume part A", false).await;
    wait_for_started(&adapter, 2).await;
    assert_eq!(wait_for_run_terminal(&orch, &r2).await, RunStatus::Completed);
    assert!(adapter.started_inputs()[1].message.text.contains("FORK RESULT FOR A49"));

    let tc2 = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            summary: Some("COMPACTION SUMMARY A49".to_owned()),
        })
        .await
        .expect("thread compact 2");
    assert_eq!(tc2.status, CommandReceiptStatus::Accepted);

    let fork2 = fork_thread(&orch, &parent_id, "Fork After Compact").await;
    let f2 = send_msg(&orch, &fork2, "post compact", false).await;
    settle_run(&orch, &fork2, &f2, "MERGE AFTER COMPACT").await;
    let m2 = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork2,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f2),
            source_item_id: None,
        })
        .await
        .expect("merge 2");
    assert_eq!(m2.status, CommandReceiptStatus::Accepted);

    let r3 = send_msg(&orch, &parent_id, "after compact and merge", false).await;
    wait_for_started(&adapter, 3).await;
    assert_eq!(wait_for_run_terminal(&orch, &r3).await, RunStatus::Completed);
    assert_eq!(adapter.opened_inputs().len(), 2);
    assert!(adapter.opened_inputs()[1].0.native_thread_id.is_none());
    let p3 = &adapter.started_inputs()[2].message.text;
    assert!(p3.contains("COMPACTION SUMMARY A49"), "p3={p3}");
    assert!(p3.contains("MERGE AFTER COMPACT"), "p3={p3}");

    let r4 = send_msg(&orch, &parent_id, "clean turn", false).await;
    wait_for_started(&adapter, 4).await;
    assert_eq!(wait_for_run_terminal(&orch, &r4).await, RunStatus::Completed);
    let p4 = &adapter.started_inputs()[3].message.text;
    assert!(!p4.contains("COMPACTION SUMMARY A49"), "p4={p4}");
    assert!(!p4.contains("MERGE AFTER COMPACT"), "p4={p4}");

    worker.shutdown().await;
}

#[tokio::test]
async fn a50_interop_provider_switch_and_model_switch_preserve_merge_delta() {
    let orch = make_orchestrator();
    let p1 = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "pi-nt", true));
    let p2 = Arc::new(FakeAdapter::new("p2", ProviderDriverKind::Codex, "cx-nt", true));
    let registry = ProviderRegistry::new();
    registry.register(p1.clone(), "Pi 1", true);
    registry.register(p2.clone(), "Codex 2", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
    let r1 = send_msg(&orch, &parent_id, "start on p1", false).await;
    wait_for_started(&p1, 1).await;
    assert_eq!(wait_for_run_terminal(&orch, &r1).await, RunStatus::Completed);

    // 1. SwitchModelInSession + pending merge -> keeps live session AND injects merge delta!
    let fork1 = fork_thread(&orch, &parent_id, "Fork Model Switch").await;
    let f1 = send_msg(&orch, &fork1, "investigate", false).await;
    settle_run(&orch, &fork1, &f1, "DELTA ON MODEL SWITCH").await;
    let m1 = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork1,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f1),
            source_item_id: None,
        })
        .await
        .expect("merge 1");
    assert_eq!(m1.status, CommandReceiptStatus::Accepted);

    let r2 = send_msg_with_model(
        &orch,
        &parent_id,
        "switch model",
        Some(model_selection("p1", "m2")),
        false,
    )
    .await;
    wait_for_started(&p1, 2).await;
    assert_eq!(wait_for_run_terminal(&orch, &r2).await, RunStatus::Completed);
    assert_eq!(p1.opened_inputs().len(), 1);
    assert!(p1.closed_sessions().is_empty());
    assert!(p1.started_inputs()[1].message.text.contains("DELTA ON MODEL SWITCH"));

    // 2. Provider switch (CreateWithHandoff) + pending merge -> injects BOTH portable digest AND merge delta!
    let fork2 = fork_thread(&orch, &parent_id, "Fork Provider Switch").await;
    let f2 = send_msg(&orch, &fork2, "check codex", false).await;
    settle_run(&orch, &fork2, &f2, "DELTA ON PROVIDER SWITCH").await;
    let m2 = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork2,
            target_thread_id: None,
            summary: None,
            source_run_id: Some(f2),
            source_item_id: None,
        })
        .await
        .expect("merge 2");
    assert_eq!(m2.status, CommandReceiptStatus::Accepted);

    let r3 = send_msg_with_model(
        &orch,
        &parent_id,
        "switch to p2",
        Some(model_selection("p2", "cx-1")),
        false,
    )
    .await;
    wait_for_started(&p2, 1).await;
    assert_eq!(wait_for_run_terminal(&orch, &r3).await, RunStatus::Completed);
    let p2_prompt = &p2.started_inputs()[0].message.text;
    assert!(
        p2_prompt.contains("[Context handoff from previous provider session]"),
        "prompt={p2_prompt}"
    );
    assert!(p2_prompt.contains("start on p1"), "prompt={p2_prompt}");
    assert!(
        p2_prompt.contains("[Context handoff from merged fork]"),
        "prompt={p2_prompt}"
    );
    assert!(p2_prompt.contains("DELTA ON PROVIDER SWITCH"), "prompt={p2_prompt}");

    let r4 = send_msg(&orch, &parent_id, "follow up p2", false).await;
    wait_for_started(&p2, 2).await;
    assert_eq!(wait_for_run_terminal(&orch, &r4).await, RunStatus::Completed);
    assert!(!p2.started_inputs()[1].message.text.contains("DELTA ON PROVIDER SWITCH"));

    worker.shutdown().await;
}

#[tokio::test]
async fn restart_preserves_idempotency_resumes_native_with_pending_merge_and_dedups_delivered() {
    let dir = TempDirGuard::new("cgear-a23-restart");
    let db_path = dir.0.join("a23_restart.db");

    // --- Process 1 ---
    let (parent_id, fork_id, merge_cmd_id, r1_native_id) = {
        let db = Database::open(&db_path).expect("open db 1");
        let orch = Orchestrator::new(
            db,
            OrchestratorConfig {
                display_name: "a23-p1".to_owned(),
                host_max_runtime_mode: RuntimeMode::FullAccess,
                ..Default::default()
            },
        );
        let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt-persist", false));
        let registry = ProviderRegistry::new();
        registry.register(adapter.clone(), "Pi 1", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let (_project_id, parent_id) = setup_project_and_thread(&orch, "p1", "m1").await;
        let r1 = send_msg(&orch, &parent_id, "before restart", false).await;
        wait_for_started(&adapter, 1).await;
        assert_eq!(wait_for_run_terminal(&orch, &r1).await, RunStatus::Completed);
        let r1_native_id = adapter.opened_inputs()[0].1.clone();

        let fork_id = fork_thread(&orch, &parent_id, "Restart Fork").await;
        let f1 = send_msg(&orch, &fork_id, "fork step", false).await;
        settle_run(&orch, &fork_id, &f1, "RESTART SURVIVING DELTA").await;

        let merge_cmd_id = CommandId::generate();
        let m = orch
            .dispatch(OrchestrationCommand::ThreadMergeFork {
                command_id: merge_cmd_id.clone(),
                fork_thread_id: fork_id.clone(),
                target_thread_id: None,
                summary: None,
                source_run_id: Some(f1),
                source_item_id: None,
            })
            .await
            .expect("merge");
        assert_eq!(m.status, CommandReceiptStatus::Accepted);

        worker.shutdown().await;
        ProviderRuntimeRecoveryService::recover_on_shutdown(&orch).expect("shutdown recover 1");
        (parent_id, fork_id, merge_cmd_id, r1_native_id)
    };

    // --- Process 2 (restart, replay command_id, resume native thread with merge delta) ---
    let r2_id = {
        let db = Database::open(&db_path).expect("open db 2");
        let orch = Orchestrator::new(
            db,
            OrchestratorConfig {
                display_name: "a23-p2".to_owned(),
                host_max_runtime_mode: RuntimeMode::FullAccess,
                ..Default::default()
            },
        );
        ProviderRuntimeRecoveryService::recover_on_shutdown(&orch).expect("recover 2");

        // Replay exact same command_id after restart -> idempotent Accepted, still 1 note!
        let replay = orch
            .dispatch(OrchestrationCommand::ThreadMergeFork {
                command_id: merge_cmd_id,
                fork_thread_id: fork_id.clone(),
                target_thread_id: None,
                summary: Some("different summary ignored on replay".to_owned()),
                source_run_id: None,
                source_item_id: None,
            })
            .await
            .expect("replay");
        assert_eq!(replay.status, CommandReceiptStatus::Accepted);
        assert_eq!(count_merge_notes(&orch, &parent_id), 1);

        let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt-p2", false));
        let registry = ProviderRegistry::new();
        registry.register(adapter.clone(), "Pi 1", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        // Simulate adapter accepting start_turn and crashing before TurnStarted arrives!
        adapter.drop_next_turn_events();
        let r2 = send_msg(&orch, &parent_id, "after restart 1", false).await;
        wait_for_started(&adapter, 1).await;
        wait_for_start_turn_settled(&orch, &parent_id, &r2).await;

        assert_eq!(
            adapter.opened_inputs()[0].0.native_thread_id.as_deref(),
            Some(r1_native_id.as_str())
        );
        let p2 = &adapter.started_inputs()[0].message.text;
        assert!(p2.contains("[Context handoff from merged fork]"), "p2={p2}");
        assert!(p2.contains("RESTART SURVIVING DELTA"), "p2={p2}");

        worker.shutdown().await;
        ProviderRuntimeRecoveryService::recover_on_shutdown(&orch).expect("shutdown recover 2");
        r2
    };

    // --- Process 3 (crash after StartTurn succeeded before TurnStarted -> no duplicate injection!) ---
    {
        let db = Database::open(&db_path).expect("open db 3");
        let orch = Orchestrator::new(
            db,
            OrchestratorConfig {
                display_name: "a23-p3".to_owned(),
                host_max_runtime_mode: RuntimeMode::FullAccess,
                ..Default::default()
            },
        );
        ProviderRuntimeRecoveryService::recover_on_shutdown(&orch).expect("recover 3");

        let r2_status = {
            let db = orch.db().lock().expect("lock");
            ProjectionStore::get_run(db.connection(), &r2_id)
                .expect("get r2")
                .expect("r2")
                .status
        };
        assert_eq!(r2_status, RunStatus::Interrupted);

        let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt-p3", false));
        let registry = ProviderRegistry::new();
        registry.register(adapter.clone(), "Pi 1", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let r3 = send_msg(&orch, &parent_id, "after restart 2", false).await;
        wait_for_started(&adapter, 1).await;
        assert_eq!(wait_for_run_terminal(&orch, &r3).await, RunStatus::Completed);
        let p3 = &adapter.started_inputs()[0].message.text;
        assert!(
            !p3.contains("RESTART SURVIVING DELTA"),
            "merge delta re-injected after restart: {p3}"
        );

        worker.shutdown().await;
    }
}

#[tokio::test]
async fn imported_transcript_survives_failed_open_and_is_delivered_once() {
    let source = make_orchestrator();
    let (_, tid) = setup_project_and_thread(&source, "p1", "m1").await;
    let run = send_msg(&source, &tid, "REMOTE REQUEST", false).await;
    settle_run(&source, &tid, &run, "REMOTE ANSWER").await;
    let (items, _) = source.build_portable_context(&tid).unwrap();
    let dir = TempDirGuard::new("cgear-handoff-reopen");
    let reopen = || Orchestrator::new(
        Database::open(&dir.0.join("target.db")).unwrap(),
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let dest = reopen();
    let pid = create_project(&dest, "target", "p1").await;
    let payload = cgear_contracts::HandoffTransferPayload {
        handoff_id: cgear_contracts::HandoffId::generate(),
        thread: source.get_thread_shell(&tid).unwrap().unwrap(),
        transcript_items: items,
        portable_context: "UNTRUSTED".into(),
        workspace_bundle: None,
        target_project_id: Some(pid),
    };
    dest.adopt_handoff(payload.clone(), None).await.unwrap();
    drop(dest);
    let dest = reopen();
    let adapter = Arc::new(FakeAdapter::new("p1", ProviderDriverKind::Pi, "nt", true));
    adapter.fail_next_open("boom");
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Pi 1", true);
    let worker = EffectWorker::start(dest.clone(), registry);
    let failed = send_msg(&dest, &tid, "FAILED OPEN", false).await;
    assert_eq!(wait_for_run_terminal(&dest, &failed).await, RunStatus::Failed);
    *adapter.reject_next_start.lock().unwrap() = true;
    let rejected = send_msg(&dest, &tid, "REJECTED", false).await;
    assert_eq!(wait_for_run_terminal(&dest, &rejected).await, RunStatus::Failed);
    assert!(adapter.started_inputs()[0].message.text.contains("REMOTE ANSWER"));
    let retry = send_msg(&dest, &tid, "RETRY", false).await;
    assert_eq!(wait_for_run_terminal(&dest, &retry).await, RunStatus::Completed);
    let prompt = &adapter.started_inputs()[1].message.text;
    assert_eq!(prompt.matches("REMOTE REQUEST").count(), 1, "{prompt}");
    assert_eq!(prompt.matches("REMOTE ANSWER").count(), 1, "{prompt}");
    assert!(prompt.ends_with("[Current request]\nRETRY"));
    assert!(!prompt.contains("REJECTED") && !prompt.contains("FAILED OPEN") && !prompt.contains("UNTRUSTED"));

    dest.adopt_handoff(payload, None).await.unwrap();
    let next = send_msg(&dest, &tid, "NEXT", false).await;
    assert_eq!(wait_for_run_terminal(&dest, &next).await, RunStatus::Completed);
    assert_eq!(adapter.started_inputs()[2].message.text, "NEXT");
    worker.shutdown().await;
}
