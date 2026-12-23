use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderRuntimePolicy, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, SessionId, ThreadId, ThreadStatus,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderSessionManager, ProviderSessionTransition,
};
use tokio::sync::{Notify, mpsc::UnboundedSender};

#[derive(Default)]
struct MockState {
    opened: Vec<(ProviderOpenSessionInput, String)>,
    started: Vec<ProviderStartTurnInput>,
    closed: Vec<SessionId>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct TransitionMockAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    label: String,
    supports_model_switch: bool,
    native_prefix: String,
    open_gate: Option<(Arc<Notify>, Arc<Notify>)>,
    state: Arc<Mutex<MockState>>,
}

impl TransitionMockAdapter {
    fn new(
        instance_id: &str,
        driver: ProviderDriverKind,
        label: &str,
        supports_model_switch: bool,
        native_prefix: &str,
    ) -> (Arc<Self>, Arc<Mutex<MockState>>) {
        let state = Arc::new(Mutex::new(MockState::default()));
        let adapter = Arc::new(Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            label: label.to_owned(),
            supports_model_switch,
            native_prefix: native_prefix.to_owned(),
            open_gate: None,
            state: Arc::clone(&state),
        });
        (adapter, state)
    }

    fn with_open_gate(
        instance_id: &str,
        driver: ProviderDriverKind,
        label: &str,
        supports_model_switch: bool,
        native_prefix: &str,
        entered: Arc<Notify>,
        release: Arc<Notify>,
    ) -> (Arc<Self>, Arc<Mutex<MockState>>) {
        let state = Arc::new(Mutex::new(MockState::default()));
        let adapter = Arc::new(Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            label: label.to_owned(),
            supports_model_switch,
            native_prefix: native_prefix.to_owned(),
            open_gate: Some((entered, release)),
            state: Arc::clone(&state),
        });
        (adapter, state)
    }
}

#[async_trait]
impl ProviderAdapter for TransitionMockAdapter {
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
            id: "m1".to_owned(),
            label: Some(self.label.clone()),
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
            let released = release.notified();
            tokio::pin!(released);
            entered.notify_waiters();
            tokio::time::timeout(Duration::from_secs(5), &mut released)
                .await
                .map_err(|_| ProviderAdapterError::SessionOpenFailed("open gate timeout".to_owned()))?;
        }
        let mut st = self.state.lock().expect("lock");
        let idx = st.opened.len() + 1;
        let native_id = input
            .native_thread_id
            .clone()
            .unwrap_or_else(|| format!("{}-{idx}", self.native_prefix));
        st.senders.insert(input.session_id.clone(), events);
        st.opened.push((input, native_id.clone()));
        Ok(native_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let tx = {
            let mut st = self.state.lock().expect("lock");
            st.started.push(input.clone());
            st.senders.get(&input.session_id).cloned().expect("sender")
        };
        let now = IsoDateTime::now();
        let _ = tx.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: Some(format!("turn-{}", self.label)),
            started_at: now.clone(),
        });
        let _ = tx.send(ProviderEvent::TurnSettled {
            thread_id: input.thread_id,
            run_id: input.run_id,
            native_turn_id: Some(format!("turn-{}", self.label)),
            summary: Some(format!("done-{}", self.label)),
            usage: None,
            completed_at: now,
        });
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
        st.closed.push(session_id.clone());
        st.senders.remove(session_id);
        Ok(())
    }
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("in-memory db");
    Orchestrator::new(db, OrchestratorConfig::default())
}

fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn make_open_input(
    thread_id: &ThreadId,
    instance_id: &str,
    model: &str,
    runtime_mode: RuntimeMode,
    cwd: &str,
    native_thread_id: Option<&str>,
) -> ProviderOpenSessionInput {
    ProviderOpenSessionInput {
        session_id: SessionId::generate(),
        thread_id: thread_id.clone(),
        model_selection: model_selection(instance_id, model),
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            cwd: Some(cwd.to_owned()),
            max_runtime_mode: None,
            env: Default::default(),
        },
        native_thread_id: native_thread_id.map(ToOwned::to_owned),
        extra_mcp_servers: Vec::new(),
        developer_instructions: None,
    }
}

async fn create_project(orch: &Orchestrator, instance_id: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A50 Transition Test".to_owned(),
            workspace_root: "/tmp/a50-transition-ws".to_owned(),
            default_model_selection: Some(model_selection(instance_id, "m1")),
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
    model: &str,
    runtime_mode: RuntimeMode,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "Transition Thread".to_owned(),
            model_selection: model_selection(instance_id, model),
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            link_origin: None,
        })
        .await
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    model_override: Option<ModelSelection>,
    runtime_mode: Option<RuntimeMode>,
) -> RunId {
    if let Some(mode) = runtime_mode {
        let receipt = orch
            .dispatch(OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                title: None,
                pinned: None,
                model_selection: None,
                runtime_mode: Some(mode),
                interaction_mode: None,
            })
            .await
            .expect("thread update runtime_mode");
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    }
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: text.to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: model_override,
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .expect("message send");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_for_run_status(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    expected: RunStatus,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let done = orch
            .get_thread_detail(thread_id)
            .expect("detail")
            .is_some_and(|d| d.runs.iter().any(|r| r.id == *run_id && r.status == expected));
        if done {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for run {run_id} to reach {expected:?}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[tokio::test]
async fn single_decision_uses_live_session_capabilities_across_a52_refresh() {
    // Subcase A: live session holds v1 (supports_model_switch=true); registry refreshed to v2 (false).
    // Model change must decide SwitchModelInSession using v1, keeping s1 and v1.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let (v1, v1_state) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v1", true, "nat-v1");
        let (v2, v2_state) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v2", false, "nat-v2");
        registry.register(v1, "Codex v1", true);
        let worker = EffectWorker::start(orch.clone(), registry.clone());

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

        let run1 = send_message(&orch, &thread_id, "turn 1", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

        registry.replace(v2, "Codex v2", true);

        let run2 = send_message(
            &orch,
            &thread_id,
            "turn 2",
            Some(model_selection("inst-a", "m2")),
            None,
        )
        .await;
        wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

        assert_eq!(v1_state.lock().unwrap().opened.len(), 1);
        assert_eq!(v1_state.lock().unwrap().closed.len(), 0);
        assert_eq!(v1_state.lock().unwrap().started.len(), 2);
        assert_eq!(v2_state.lock().unwrap().opened.len(), 0);
        assert_eq!(v2_state.lock().unwrap().started.len(), 0);

        let persisted = {
            let db = orch.db().lock().unwrap();
            ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
                .unwrap()
                .expect("session persisted")
        };
        assert_eq!(persisted.model_selection.unwrap().model, "m2");

        worker.shutdown().await;
    }

    // Subcase B: live session holds v1 (supports_model_switch=false); registry refreshed to v2 (true).
    // Model change must decide RestartAndResume using v1, close v1, and open v2 with v1's native id.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let (v1, v1_state) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v1", false, "nat-v1");
        let (v2, v2_state) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v2", true, "nat-v2");
        registry.register(v1, "Codex v1", true);
        let worker = EffectWorker::start(orch.clone(), registry.clone());

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

        let run1 = send_message(&orch, &thread_id, "turn 1", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

        registry.replace(v2, "Codex v2", true);

        let run2 = send_message(
            &orch,
            &thread_id,
            "turn 2",
            Some(model_selection("inst-a", "m2")),
            None,
        )
        .await;
        wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

        assert_eq!(v1_state.lock().unwrap().opened.len(), 1);
        assert_eq!(v1_state.lock().unwrap().closed.len(), 1);
        assert_eq!(v1_state.lock().unwrap().started.len(), 1);
        let v2_opened = v2_state.lock().unwrap().opened.clone();
        assert_eq!(v2_opened.len(), 1);
        assert_eq!(v2_opened[0].0.native_thread_id.as_deref(), Some("nat-v1-1"));
        assert_eq!(v2_state.lock().unwrap().started.len(), 1);
        assert!(
            !v2_state.lock().unwrap().started[0]
                .message
                .text
                .contains("[Context handoff from previous provider session]")
        );

        worker.shutdown().await;
    }
}

#[tokio::test]
async fn start_turn_keeps_held_adapter_on_reuse_after_a52_refresh() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (v1, v1_state) =
        TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v1", false, "nat-v1");
    let (v2, v2_state) =
        TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v2", false, "nat-v2");
    registry.register(v1, "Codex v1", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

    let run1 = send_message(&orch, &thread_id, "turn 1", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

    // Replace instance in registry while s1 is live.
    registry.replace(v2, "Codex v2", true);

    // Turn 2 matches s1 exactly -> must reuse s1 holding v1.
    let run2 = send_message(&orch, &thread_id, "turn 2", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;
    assert_eq!(v1_state.lock().unwrap().started.len(), 2);
    assert_eq!(v2_state.lock().unwrap().opened.len(), 0);

    // Turn 3 changes runtime_mode -> closes v1 session and opens v2 with v1's native handle.
    let run3 = send_message(
        &orch,
        &thread_id,
        "turn 3",
        None,
        Some(RuntimeMode::FullAccess),
    )
    .await;
    wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;
    assert_eq!(v1_state.lock().unwrap().closed.len(), 1);
    let v2_opened = v2_state.lock().unwrap().opened.clone();
    assert_eq!(v2_opened.len(), 1);
    assert_eq!(v2_opened[0].0.native_thread_id.as_deref(), Some("nat-v1-1"));
    assert_eq!(v2_state.lock().unwrap().started.len(), 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn pending_compaction_forces_fresh_session_even_when_pre_compaction_session_is_live() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) =
        TransitionMockAdapter::new("inst-c", ProviderDriverKind::Codex, "c", false, "nat-c");
    registry.register(adapter, "Codex C", true);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

    let project_id = create_project(&orch, "inst-c").await;
    let thread_id = create_thread(&orch, &project_id, "inst-c", "m1", RuntimeMode::Auto).await;

    // Open live pre-compaction session s1.
    let (s1, _) = sm
        .ensure_session(
            &thread_id,
            &ProviderInstanceId::new("inst-c"),
            make_open_input(&thread_id, "inst-c", "m1", RuntimeMode::Auto, "/tmp/a50-transition-ws", None),
        )
        .await
        .expect("open s1");

    // Compact without running EffectWorker Control lane so s1 is STILL live in ProviderSessionManager.
    let compact_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("keep core invariant".to_owned()),
        })
        .await
        .expect("compact");
    assert_eq!(compact_receipt.status, CommandReceiptStatus::Accepted);

    let run_id = send_message(&orch, &thread_id, "after compact", None, None).await;
    let target_reg = registry.get(&ProviderInstanceId::new("inst-c"));
    let acq = sm
        .ensure_session_for_turn(
            &thread_id,
            &ProviderInstanceId::new("inst-c"),
            &run_id,
            &model_selection("inst-c", "m1"),
            target_reg,
            make_open_input(&thread_id, "inst-c", "m1", RuntimeMode::Auto, "/tmp/a50-transition-ws", None),
        )
        .await
        .expect("ensure_session_for_turn")
        .expect("session acquired");

    assert_ne!(acq.session_id, s1);
    assert!(!acq.reused_existing);
    assert!(!acq.is_provider_switch);
    assert_eq!(acq.resume_native_thread_id, None);
    assert!(
        acq.pending_compaction_note
            .as_deref()
            .is_some_and(|n| n.contains("keep core invariant"))
    );
    let st = state.lock().unwrap();
    assert_eq!(st.closed, vec![s1]);
    assert_eq!(st.opened.len(), 2);
    assert_eq!(
        st.opened[1].0.native_thread_id, None,
        "post-compaction turn must open a fresh native session even while s1 was still live"
    );
    drop(st);

    sm.shutdown_all().await;
}

#[tokio::test]
async fn concurrent_ensure_session_never_adopts_different_instance_or_stale_selection() {
    // Subcase A: Task A opens inst-a; Task B wins with inst-b. Task A must close its session and error.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let entered_a = Arc::new(Notify::new());
        let release_a = Arc::new(Notify::new());
        let (adapter_a, state_a) = TransitionMockAdapter::with_open_gate(
            "inst-a",
            ProviderDriverKind::Codex,
            "a",
            false,
            "nat-a",
            Arc::clone(&entered_a),
            Arc::clone(&release_a),
        );
        let (adapter_b, state_b) =
            TransitionMockAdapter::new("inst-b", ProviderDriverKind::Pi, "b", false, "nat-b");
        registry.register(adapter_a, "A", true);
        registry.register(adapter_b, "B", true);
        let sm = ProviderSessionManager::new(registry, orch.clone());

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

        let sm_a = sm.clone();
        let tid_a = thread_id.clone();
        let entered = entered_a.notified();
        tokio::pin!(entered);
        let task_a = tokio::spawn(async move {
            sm_a.ensure_session(
                &tid_a,
                &ProviderInstanceId::new("inst-a"),
                make_open_input(&tid_a, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), &mut entered)
            .await
            .expect("task A entered open_session");

        let (sb, _) = sm
            .ensure_session(
                &thread_id,
                &ProviderInstanceId::new("inst-b"),
                make_open_input(&thread_id, "inst-b", "m1", RuntimeMode::FullAccess, "/ws2", None),
            )
            .await
            .expect("task B wins");

        release_a.notify_one();
        let err = match task_a.await.expect("join A") {
            Ok(_) => panic!("task A must not adopt inst-b session"),
            Err(err) => err,
        };
        assert!(
            err.to_string().contains("concurrent session transition"),
            "unexpected error: {err}"
        );
        assert_eq!(state_a.lock().unwrap().opened.len(), 1);
        assert_eq!(
            state_a.lock().unwrap().closed.len(),
            1,
            "losing session must be closed without leak"
        );
        assert_eq!(state_b.lock().unwrap().closed.len(), 0);
        assert_eq!(sm.get_active(&thread_id).await.unwrap().0, sb);

        sm.shutdown_all().await;
    }

    // Subcase B: Task A opens inst-a (m2, FullAccess); Task B wins with inst-a (m1, Auto).
    // Task A must NOT silently reuse stale m1/Auto.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let entered_a = Arc::new(Notify::new());
        let release_a = Arc::new(Notify::new());
        let (adapter_a, state_a) = TransitionMockAdapter::with_open_gate(
            "inst-a",
            ProviderDriverKind::Codex,
            "a",
            false,
            "nat-a",
            Arc::clone(&entered_a),
            Arc::clone(&release_a),
        );
        let (adapter_b, state_b) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "b", false, "nat-b");
        registry.register(adapter_a, "A", true);
        let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

        let sm_a = sm.clone();
        let tid_a = thread_id.clone();
        let entered = entered_a.notified();
        tokio::pin!(entered);
        let task_a = tokio::spawn(async move {
            sm_a.ensure_session(
                &tid_a,
                &ProviderInstanceId::new("inst-a"),
                make_open_input(&tid_a, "inst-a", "m2", RuntimeMode::FullAccess, "/ws1", None),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), &mut entered)
            .await
            .expect("task A entered open_session");

        // Swap registry to non-gated adapter_b for the same instance_id and open stale m1/Auto.
        registry.replace(adapter_b, "A-fast", true);
        let (sb, _) = sm
            .ensure_session(
                &thread_id,
                &ProviderInstanceId::new("inst-a"),
                make_open_input(&thread_id, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
            )
            .await
            .expect("task B wins");

        release_a.notify_one();
        let err = match task_a.await.expect("join A") {
            Ok(_) => panic!("task A must not adopt stale m1/Auto session"),
            Err(err) => err,
        };
        assert!(err.to_string().contains("concurrent session transition"));
        assert_eq!(state_a.lock().unwrap().closed.len(), 1);
        assert_eq!(state_b.lock().unwrap().closed.len(), 0);
        assert_eq!(sm.get_active(&thread_id).await.unwrap().0, sb);

        sm.shutdown_all().await;
    }

    // Subcase C: identical target without compaction -> adopts winning session cleanly and closes duplicate.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let entered_a = Arc::new(Notify::new());
        let release_a = Arc::new(Notify::new());
        let (adapter_a, state_a) = TransitionMockAdapter::with_open_gate(
            "inst-a",
            ProviderDriverKind::Codex,
            "a",
            false,
            "nat-a",
            Arc::clone(&entered_a),
            Arc::clone(&release_a),
        );
        let (adapter_b, state_b) =
            TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "b", false, "nat-b");
        registry.register(adapter_a, "A", true);
        let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

        let sm_a = sm.clone();
        let tid_a = thread_id.clone();
        let entered = entered_a.notified();
        tokio::pin!(entered);
        let task_a = tokio::spawn(async move {
            sm_a.ensure_session(
                &tid_a,
                &ProviderInstanceId::new("inst-a"),
                make_open_input(&tid_a, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), &mut entered)
            .await
            .expect("task A entered open_session");

        registry.replace(adapter_b, "A-fast", true);
        let (sb, _) = sm
            .ensure_session(
                &thread_id,
                &ProviderInstanceId::new("inst-a"),
                make_open_input(&thread_id, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
            )
            .await
            .expect("task B wins");

        release_a.notify_one();
        let (sa_res, _) = task_a
            .await
            .expect("join A")
            .expect("identical target should adopt winner");
        assert_eq!(sa_res, sb);
        assert_eq!(state_a.lock().unwrap().closed.len(), 1);
        assert_eq!(state_b.lock().unwrap().closed.len(), 0);

        sm.shutdown_all().await;
    }
}

#[tokio::test]
async fn concurrent_compaction_turn_does_not_adopt_racing_session() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let entered_a = Arc::new(Notify::new());
    let release_a = Arc::new(Notify::new());
    let (adapter_a, state_a) = TransitionMockAdapter::with_open_gate(
        "inst-a",
        ProviderDriverKind::Codex,
        "a",
        false,
        "nat-a",
        Arc::clone(&entered_a),
        Arc::clone(&release_a),
    );
    let (adapter_b, state_b) =
        TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "b", false, "nat-b");
    registry.register(adapter_a, "A", true);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;

    orch.dispatch(OrchestrationCommand::ThreadCompact {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        summary: Some("compact marker".to_owned()),
    })
    .await
    .expect("compact");
    let run_id = send_message(&orch, &thread_id, "post compact", None, None).await;
    let target_reg = registry.get(&ProviderInstanceId::new("inst-a"));

    let sm_a = sm.clone();
    let tid_a = thread_id.clone();
    let run_a = run_id.clone();
    let entered = entered_a.notified();
    tokio::pin!(entered);
    let task_a = tokio::spawn(async move {
        sm_a.ensure_session_for_turn(
            &tid_a,
            &ProviderInstanceId::new("inst-a"),
            &run_a,
            &model_selection("inst-a", "m1"),
            target_reg,
            make_open_input(&tid_a, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(5), &mut entered)
        .await
        .expect("task A entered open_session");

    registry.replace(adapter_b, "A-fast", true);
    let (sb, _) = sm
        .ensure_session(
            &thread_id,
            &ProviderInstanceId::new("inst-a"),
            make_open_input(&thread_id, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
        )
        .await
        .expect("task B wins");

    release_a.notify_one();
    let err = match task_a.await.expect("join A") {
        Ok(_) => panic!("compaction turn must not adopt racing session"),
        Err(err) => err,
    };
    assert!(err.to_string().contains("concurrent session transition"));
    assert_eq!(state_a.lock().unwrap().closed.len(), 1);
    assert_eq!(state_b.lock().unwrap().closed.len(), 0);
    assert_eq!(sm.get_active(&thread_id).await.unwrap().0, sb);

    sm.shutdown_all().await;
}

#[tokio::test]
async fn unavailable_target_rejects_without_closing_live_session() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter_a, state_a) =
        TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "a", false, "nat-a");
    let (adapter_b, _state_b) =
        TransitionMockAdapter::new("inst-b", ProviderDriverKind::Pi, "b", false, "nat-b");
    registry.register(adapter_a, "A", true);
    registry.register(adapter_b, "B-disabled", false);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;
    let (s1, _) = sm
        .ensure_session(
            &thread_id,
            &ProviderInstanceId::new("inst-a"),
            make_open_input(&thread_id, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
        )
        .await
        .expect("open s1");

    let run_id = send_message(&orch, &thread_id, "try disabled", None, None).await;
    let disabled_reg = registry.get(&ProviderInstanceId::new("inst-b"));
    let err = match sm
        .ensure_session_for_turn(
            &thread_id,
            &ProviderInstanceId::new("inst-b"),
            &run_id,
            &model_selection("inst-a", "m1"),
            disabled_reg,
            make_open_input(&thread_id, "inst-b", "m1", RuntimeMode::Auto, "/ws1", None),
        )
        .await
    {
        Ok(_) => panic!("disabled target must reject"),
        Err(err) => err,
    };
    assert!(err.to_string().contains("unavailable"));
    assert_eq!(state_a.lock().unwrap().closed.len(), 0);
    assert_eq!(sm.get_active(&thread_id).await.unwrap().0, s1);

    // Missing target must also reject cleanly without closing s1.
    let err2 = match sm
        .ensure_session_for_turn(
            &thread_id,
            &ProviderInstanceId::new("inst-missing"),
            &run_id,
            &model_selection("inst-a", "m1"),
            None,
            make_open_input(
                &thread_id,
                "inst-missing",
                "m1",
                RuntimeMode::Auto,
                "/ws1",
                None,
            ),
        )
        .await
    {
        Ok(_) => panic!("missing target must reject"),
        Err(err) => err,
    };
    assert!(err2.to_string().contains("unavailable"));
    assert_eq!(state_a.lock().unwrap().closed.len(), 0);
    assert_eq!(sm.get_active(&thread_id).await.unwrap().0, s1);

    sm.shutdown_all().await;
}

#[tokio::test]
async fn ensure_session_for_turn_uses_single_registry_snapshot_and_skips_terminal_run() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let entered_open = Arc::new(Notify::new());
    let release_open = Arc::new(Notify::new());
    let (v1, v1_state) = TransitionMockAdapter::with_open_gate(
        "inst-a",
        ProviderDriverKind::Codex,
        "v1",
        false,
        "nat-v1",
        Arc::clone(&entered_open),
        Arc::clone(&release_open),
    );
    let (v2, v2_state) =
        TransitionMockAdapter::new("inst-a", ProviderDriverKind::Codex, "v2", true, "nat-v2");
    registry.register(v1, "v1", true);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "m1", RuntimeMode::Auto).await;
    let run_id = send_message(&orch, &thread_id, "slow turn", None, None).await;

    // Capture v1 once, then refresh registry to v2 BEFORE calling ensure_session_for_turn.
    let snapshot_v1 = registry.get(&ProviderInstanceId::new("inst-a"));
    registry.replace(v2, "v2", true);

    let sm_task = sm.clone();
    let tid = thread_id.clone();
    let rid = run_id.clone();
    let entered = entered_open.notified();
    tokio::pin!(entered);
    let task = tokio::spawn(async move {
        sm_task
            .ensure_session_for_turn(
                &tid,
                &ProviderInstanceId::new("inst-a"),
                &rid,
                &model_selection("inst-a", "m1"),
                snapshot_v1,
                make_open_input(&tid, "inst-a", "m1", RuntimeMode::Auto, "/ws1", None),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(5), &mut entered)
        .await
        .expect("v1 entered open_session");

    // Cancel the run while open_session is in flight.
    orch.dispatch(OrchestrationCommand::RunInterrupt {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: Some(run_id.clone()),
        reason: Some("cancelled during open".to_owned()),
        hold_queue: None,
    })
    .await
    .expect("interrupt run");

    release_open.notify_one();
    let outcome = task.await.expect("join").expect("skip cleanly");
    assert!(outcome.is_none(), "terminal run must skip cleanly without TurnFailed");
    assert_eq!(v1_state.lock().unwrap().opened.len(), 1);
    assert_eq!(v1_state.lock().unwrap().closed.len(), 1);
    assert_eq!(v2_state.lock().unwrap().opened.len(), 0);
    assert!(sm.get_active(&thread_id).await.is_none());
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_ne!(detail.thread.status, ThreadStatus::Error);

    sm.shutdown_all().await;
}

#[tokio::test]
async fn switch_model_in_session_persists_db_and_keeps_native_handle() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) =
        TransitionMockAdapter::new("inst-s", ProviderDriverKind::Codex, "s", true, "nat-s");
    registry.register(adapter, "S", true);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());

    let project_id = create_project(&orch, "inst-s").await;
    let thread_id = create_thread(&orch, &project_id, "inst-s", "m1", RuntimeMode::Auto).await;

    let (s1, _) = sm
        .ensure_session(
            &thread_id,
            &ProviderInstanceId::new("inst-s"),
            make_open_input(&thread_id, "inst-s", "m1", RuntimeMode::Auto, "/ws1", None),
        )
        .await
        .expect("s1");

    let run_id = send_message(
        &orch,
        &thread_id,
        "switch model",
        Some(model_selection("inst-s", "m2")),
        None,
    )
    .await;
    let acq = sm
        .ensure_session_for_turn(
            &thread_id,
            &ProviderInstanceId::new("inst-s"),
            &run_id,
            &model_selection("inst-s", "m1"),
            registry.get(&ProviderInstanceId::new("inst-s")),
            make_open_input(&thread_id, "inst-s", "m2", RuntimeMode::Auto, "/ws1", None),
        )
        .await
        .expect("switch")
        .expect("acquired");

    assert_eq!(acq.session_id, s1);
    assert_eq!(acq.transition, ProviderSessionTransition::SwitchModelInSession);
    assert!(acq.reused_existing);
    assert!(!acq.is_provider_switch);
    assert_eq!(acq.resume_native_thread_id.as_deref(), Some("nat-s-1"));
    assert_eq!(state.lock().unwrap().opened.len(), 1);
    assert_eq!(state.lock().unwrap().closed.len(), 0);

    let persisted = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session row")
    };
    assert_eq!(persisted.model_selection.unwrap().model, "m2");

    sm.shutdown_all().await;
}

#[tokio::test]
async fn queued_and_unrelated_runs_cannot_acquire_the_active_session() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) =
        TransitionMockAdapter::new("inst", ProviderDriverKind::Codex, "a", true, "nat");
    registry.register(adapter, "A", true);
    let sm = ProviderSessionManager::new(registry.clone(), orch.clone());
    let project = create_project(&orch, "inst").await;
    let thread = create_thread(&orch, &project, "inst", "m1", RuntimeMode::Auto).await;
    let other = create_thread(&orch, &project, "inst", "m1", RuntimeMode::Auto).await;
    let live = send_message(&orch, &thread, "current", None, None).await;
    let queued = send_message(&orch, &thread, "later", None, None).await;
    let foreign = send_message(&orch, &other, "other", None, None).await;
    let instance = ProviderInstanceId::new("inst");
    for run in [queued, foreign] {
        let result = sm.ensure_session_for_turn(
            &thread, &instance, &run, &model_selection("inst", "m1"), registry.get(&instance),
            make_open_input(&thread, "inst", "m1", RuntimeMode::Auto, "/ws", None),
        ).await.unwrap();
        assert!(result.is_none());
    }
    let mismatch = sm.ensure_session_for_turn(
        &thread, &instance, &live, &model_selection("inst", "m1"), registry.get(&instance),
        make_open_input(&other, "inst", "m1", RuntimeMode::Auto, "/ws", None),
    ).await;
    assert!(mismatch.is_err());
    assert!(state.lock().unwrap().opened.is_empty());
}
