use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode, RuntimePolicyEnforcement, SessionId,
    ThreadId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct FakeState {
    rewinds: Vec<cgear_contracts::ProviderCheckpointRewind>,
    refuse_rewind: bool,
    opened: Vec<(ProviderOpenSessionInput, String)>,
    started: Vec<ProviderStartTurnInput>,
    closed: Vec<SessionId>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct FakeResumeAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    native_prefix: String,
    rotate_native_id_on_reopen: bool,
    open_responses: Mutex<Vec<String>>,
    fail_next_turn_with: Mutex<Option<(String, String)>>,
    state: Mutex<FakeState>,
}

impl FakeResumeAdapter {
    fn new(instance_id: &str, driver: ProviderDriverKind, native_prefix: &str) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            native_prefix: native_prefix.to_owned(),
            rotate_native_id_on_reopen: false,
            open_responses: Mutex::new(Vec::new()),
            fail_next_turn_with: Mutex::new(None),
            state: Mutex::new(FakeState::default()),
        }
    }

    fn with_rotating_native_ids(mut self) -> Self {
        self.rotate_native_id_on_reopen = true;
        self
    }

    fn with_open_responses(self, responses: Vec<&str>) -> Self {
        *self.open_responses.lock().expect("lock") =
            responses.into_iter().rev().map(ToOwned::to_owned).collect();
        self
    }

    fn fail_next_turn(&self, message: &str, native_turn_id: &str) {
        *self.fail_next_turn_with.lock().expect("lock") =
            Some((message.to_owned(), native_turn_id.to_owned()));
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
impl ProviderAdapter for FakeResumeAdapter {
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
                supports_model_switch_in_session: false,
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
        let scripted = self.open_responses.lock().expect("lock").pop();
        let mut st = self.state.lock().expect("lock");
        let next_idx = st.opened.len() + 1;
        let native_id = if let Some(resp) = scripted {
            resp
        } else if !self.rotate_native_id_on_reopen
            && let Some(existing) = input.native_thread_id.clone()
        {
            existing
        } else {
            format!("{}-{next_idx}", self.native_prefix)
        };
        st.senders.insert(input.session_id.clone(), events);
        st.opened.push((input, native_id.clone()));
        Ok(native_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let turn_idx = {
            let mut st = self.state.lock().expect("lock");
            st.started.push(input.clone());
            st.started.len()
        };
        let tx = self
            .state
            .lock()
            .expect("lock")
            .senders
            .get(&input.session_id)
            .cloned()
            .expect("sender registered");
        let failure = self.fail_next_turn_with.lock().expect("lock").take();
        let now = IsoDateTime::now();
        if let Some((message, fail_turn_id)) = failure {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("{fail_turn_id}-start")),
                started_at: now.clone(),
            });
            let _ = tx.send(ProviderEvent::TurnFailed {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: Some(fail_turn_id),
                message,
                code: Some("fake_fail".to_owned()),
                retryable: false,
                failed_at: now,
            });
        } else {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn-start-{}-{turn_idx}", self.instance_id)),
                started_at: now.clone(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: Some(format!("turn-settle-{}-{turn_idx}", self.instance_id)),
                summary: Some(format!("ok-{turn_idx}")),
                usage: None,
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

    fn supports_checkpoint_rewind(&self) -> bool {
        self.driver == ProviderDriverKind::Codex
    }

    async fn rewind_checkpoint(
        &self, input: cgear_contracts::ProviderCheckpointRewind,
    ) -> Result<(), cgear_contracts::ProviderRewindFailure> {
        let mut state = self.state.lock().unwrap();
        state.rewinds.push(input);
        if state.refuse_rewind {
            return Err(cgear_contracts::ProviderRewindFailure::Refused("diverged".into()));
        }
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

fn model_selection(instance_id: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: "fake-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_project(orch: &Orchestrator, instance_id: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A50 Test".to_owned(),
            workspace_root: "/tmp/a50-ws".to_owned(),
            default_model_selection: Some(model_selection(instance_id)),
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
    runtime_mode: RuntimeMode,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "A50 Thread".to_owned(),
            model_selection: model_selection(instance_id),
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

async fn wait_for_run_status(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId, expected: RunStatus) {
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

async fn wait_until(label: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if cond() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {label}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[tokio::test]
async fn start_turn_resumes_native_thread_id_not_turn_id_across_recycle_and_restart() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(FakeResumeAdapter::new(
        "inst-a",
        ProviderDriverKind::Codex,
        "native-thread-a",
    ));
    registry.register(adapter.clone(), "Codex A", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", RuntimeMode::Auto).await;

    // Turn 1: fresh session returns native-thread-a-1 while emitting distinct turn IDs.
    let run1 = send_message(&orch, &thread_id, "first", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

    let detail1 = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        detail1.thread.active_provider_thread_id.is_none(),
        "native_turn_id must never populate thread.active_provider_thread_id"
    );
    let s1 = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session 1 persisted")
    };
    assert_eq!(s1.native_thread_id.as_deref(), Some("native-thread-a-1"));
    assert_eq!(s1.status, "ready");

    // Turn 2: runtime_mode change triggers RestartAndResume while live.
    let run2 = send_message(
        &orch,
        &thread_id,
        "second",
        None,
        Some(RuntimeMode::FullAccess),
    )
    .await;
    wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

    let opened_after_run2 = adapter.opened_inputs();
    assert_eq!(opened_after_run2.len(), 2);
    assert_eq!(opened_after_run2[0].0.native_thread_id, None);
    assert_eq!(
        opened_after_run2[1].0.native_thread_id.as_deref(),
        Some("native-thread-a-1"),
        "RestartAndResume must pass provider_sessions.native_thread_id, not native_turn_id"
    );

    // Simulate process restart: shutdown marks session stopped and clears in-memory state.
    worker.shutdown().await;
    let s2_stopped = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session 2 persisted")
    };
    assert_eq!(s2_stopped.status, "stopped");
    assert_eq!(s2_stopped.native_thread_id.as_deref(), Some("native-thread-a-1"));

    // Turn 3 on a brand new EffectWorker must resume from the stopped session record.
    let worker2 = EffectWorker::start(orch.clone(), registry);
    let run3 = send_message(&orch, &thread_id, "third", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;

    let opened_after_run3 = adapter.opened_inputs();
    assert_eq!(opened_after_run3.len(), 3);
    assert_eq!(
        opened_after_run3[2].0.native_thread_id.as_deref(),
        Some("native-thread-a-1"),
        "rebuild after shutdown must resume from stopped provider_sessions.native_thread_id"
    );
    let detail3 = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail3.thread.active_provider_thread_id.is_none());

    worker2.shutdown().await;
}

#[tokio::test]
async fn start_turn_resumes_error_session_and_ignores_turn_failed_native_turn_id() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(FakeResumeAdapter::new(
        "inst-err",
        ProviderDriverKind::Codex,
        "native-thread-err",
    ));
    registry.register(adapter.clone(), "Codex Err", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let project_id = create_project(&orch, "inst-err").await;
    let thread_id = create_thread(&orch, &project_id, "inst-err", RuntimeMode::Auto).await;

    adapter.fail_next_turn("boom", "turn-fail-99");
    let run1 = send_message(&orch, &thread_id, "first", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Failed).await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        detail.thread.active_provider_thread_id.is_none(),
        "TurnFailed native_turn_id must not pollute thread.active_provider_thread_id"
    );

    worker.shutdown().await;
    {
        let mut db = orch.db().lock().unwrap();
        let s1 = ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session created by open_session");
        assert_eq!(s1.native_thread_id.as_deref(), Some("native-thread-err-1"));
        db.connection_mut()
            .execute(
                "UPDATE provider_sessions SET status = 'error' WHERE session_id = ?1",
                [s1.session_id.as_str()],
            )
            .expect("mark session error");
    }

    let worker2 = EffectWorker::start(orch.clone(), registry);
    let run2 = send_message(&orch, &thread_id, "retry", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

    let opened = adapter.opened_inputs();
    assert_eq!(opened.len(), 2);
    assert_eq!(
        opened[1].0.native_thread_id.as_deref(),
        Some("native-thread-err-1"),
        "error-status session with matching driver+instance must still resume its native_thread_id"
    );

    worker2.shutdown().await;
}

#[tokio::test]
async fn start_turn_isolates_same_driver_instances_and_never_falls_back_to_older_session() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter_a = Arc::new(FakeResumeAdapter::new(
        "inst-a",
        ProviderDriverKind::Codex,
        "native-a",
    ));
    let adapter_b = Arc::new(FakeResumeAdapter::new(
        "inst-b",
        ProviderDriverKind::Codex,
        "native-b",
    ));
    registry.register(adapter_a.clone(), "Codex A", true);
    registry.register(adapter_b.clone(), "Codex B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", RuntimeMode::Auto).await;

    // Turn 1 on inst-a.
    let run1 = send_message(&orch, &thread_id, "remember ALPHA", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

    // Turn 2 switches to inst-b (same driver Codex, different instance).
    let run2 = send_message(
        &orch,
        &thread_id,
        "switch to b",
        Some(model_selection("inst-b")),
        None,
    )
    .await;
    wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

    let opened_b = adapter_b.opened_inputs();
    assert_eq!(opened_b.len(), 1);
    assert_eq!(
        opened_b[0].0.native_thread_id, None,
        "switching between two instances of the same driver must never reuse native_thread_id"
    );
    assert!(
        adapter_b.started_inputs()[0]
            .message
            .text
            .contains("[Context handoff from previous provider session]")
    );

    // Turn 3 switches back to inst-a: latest session is inst-b, so must NOT reuse inst-b's
    // native id AND must NOT fall back to older inst-a session native-a-1.
    let run3 = send_message(
        &orch,
        &thread_id,
        "back to a",
        Some(model_selection("inst-a")),
        None,
    )
    .await;
    wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;

    let opened_a = adapter_a.opened_inputs();
    assert_eq!(opened_a.len(), 2);
    assert_eq!(
        opened_a[1].0.native_thread_id, None,
        "switching back must not fall back to an older compatible session record"
    );
    assert!(
        adapter_a.started_inputs()[1]
            .message
            .text
            .contains("[Context handoff from previous provider session]")
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn start_turn_after_compaction_opens_fresh_session_with_summary() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(
        FakeResumeAdapter::new("inst-c", ProviderDriverKind::Codex, "native-compact")
            .with_rotating_native_ids(),
    );
    registry.register(adapter.clone(), "Codex C", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let project_id = create_project(&orch, "inst-c").await;
    let thread_id = create_thread(&orch, &project_id, "inst-c", RuntimeMode::Auto).await;

    let run1 = send_message(&orch, &thread_id, "initial context", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("keep core decision".to_owned()),
        })
        .await
        .expect("compact");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    wait_until("pre-compaction session closed", || {
        !adapter.closed_sessions().is_empty()
    })
    .await;

    let run2 = send_message(&orch, &thread_id, "after compact", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

    let opened = adapter.opened_inputs();
    assert_eq!(opened.len(), 2);
    assert_eq!(
        opened[1].0.native_thread_id, None,
        "first turn after compaction must start a fresh native session instead of resuming pre-compaction id"
    );
    let prompt2 = &adapter.started_inputs()[1].message.text;
    assert!(prompt2.contains("[Context summary from previous compaction]"));
    assert!(prompt2.contains("keep core decision"));

    // After restart, Turn 3 resumes the post-compaction session (native-compact-2), not native-compact-1.
    worker.shutdown().await;
    let worker2 = EffectWorker::start(orch.clone(), registry);
    let run3 = send_message(&orch, &thread_id, "follow up", None, None).await;
    wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;

    let opened3 = adapter.opened_inputs();
    assert_eq!(opened3.len(), 3);
    assert_eq!(
        opened3[2].0.native_thread_id.as_deref(),
        Some("native-compact-2")
    );

    worker2.shutdown().await;
}

#[tokio::test]
async fn start_turn_does_not_fall_back_on_late_close_or_blank_latest_native_id() {
    // Subcase A: delayed SessionClosed for older session s1 must not make s1 beat s2.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(
            FakeResumeAdapter::new("inst-rot", ProviderDriverKind::Codex, "native-rot")
                .with_rotating_native_ids(),
        );
        registry.register(adapter.clone(), "Codex Rot", true);
        let worker = EffectWorker::start(orch.clone(), registry.clone());

        let project_id = create_project(&orch, "inst-rot").await;
        let thread_id = create_thread(&orch, &project_id, "inst-rot", RuntimeMode::Auto).await;

        let run1 = send_message(&orch, &thread_id, "one", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;
        let s1_id = adapter.opened_inputs()[0].0.session_id.clone();

        let run2 = send_message(
            &orch,
            &thread_id,
            "two",
            None,
            Some(RuntimeMode::FullAccess),
        )
        .await;
        wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

        // Simulate late SessionClosed for s1 arriving with a newer timestamp than s2.
        orch.ingest_provider_event(ProviderEvent::SessionClosed {
            session_id: s1_id,
            thread_id: thread_id.clone(),
            reason: Some("late close".to_owned()),
            closed_at: IsoDateTime::new("2999-01-01T00:00:00.000Z"),
        })
        .await
        .expect("ingest late close");

        worker.shutdown().await;
        let worker2 = EffectWorker::start(orch.clone(), registry);
        let run3 = send_message(&orch, &thread_id, "three", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;

        assert_eq!(
            adapter.opened_inputs()[2].0.native_thread_id.as_deref(),
            Some("native-rot-2"),
            "late SessionClosed on s1 must not resurrect s1 ahead of newer s2"
        );
        worker2.shutdown().await;
    }

    // Subcase B: newest compatible session returning empty native_thread_id must not fall back to s1.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(
            FakeResumeAdapter::new("inst-blank", ProviderDriverKind::Codex, "native-blank")
                .with_open_responses(vec!["native-ok-1", "   ", "native-ok-3"]),
        );
        registry.register(adapter.clone(), "Codex Blank", true);
        let worker = EffectWorker::start(orch.clone(), registry.clone());

        let project_id = create_project(&orch, "inst-blank").await;
        let thread_id = create_thread(&orch, &project_id, "inst-blank", RuntimeMode::Auto).await;

        let run1 = send_message(&orch, &thread_id, "one", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run1, RunStatus::Completed).await;

        let run2 = send_message(
            &orch,
            &thread_id,
            "two",
            None,
            Some(RuntimeMode::FullAccess),
        )
        .await;
        wait_for_run_status(&orch, &thread_id, &run2, RunStatus::Completed).await;

        let latest = {
            let db = orch.db().lock().unwrap();
            ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
                .unwrap()
                .expect("s2 stored")
        };
        assert_eq!(latest.native_thread_id, None);

        worker.shutdown().await;
        let worker2 = EffectWorker::start(orch.clone(), registry);
        let run3 = send_message(&orch, &thread_id, "three", None, None).await;
        wait_for_run_status(&orch, &thread_id, &run3, RunStatus::Completed).await;

        assert_eq!(
            adapter.opened_inputs()[2].0.native_thread_id, None,
            "missing/blank native_thread_id on latest session must not fall back to older s1"
        );
        worker2.shutdown().await;
    }
}

#[derive(Default)]
struct RewindEngine {
    restores: Mutex<usize>,
    fail_restore: Mutex<bool>,
}

#[async_trait]
impl cgear_core::CheckpointEngine for RewindEngine {
    async fn capture(&self, _: &str, _: &ThreadId, run: &RunId) -> anyhow::Result<(String, String)> {
        Ok((format!("refs/test/{run}"), "tree".into()))
    }

    async fn check_rollback_safety(
        &self, _: &str, _: &str,
    ) -> anyhow::Result<cgear_contracts::CheckpointRollbackSafety> {
        Ok(cgear_contracts::CheckpointRollbackSafety {
            safe: true, reason: None, dirty_files: vec![],
        })
    }

    async fn rollback(&self, _: &str, _: &str) -> anyhow::Result<()> {
        *self.restores.lock().unwrap() += 1;
        anyhow::ensure!(!*self.fail_restore.lock().unwrap(), "locked");
        Ok(())
    }
}

#[tokio::test]
async fn checkpoint_rewind_uses_real_turn_bindings_and_retries_only_the_failed_stage() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(FakeResumeAdapter::new("codex", ProviderDriverKind::Codex, "native"));
    let engine = Arc::new(RewindEngine::default());
    registry.register(adapter.clone(), "Codex", true);
    registry.set_checkpoint_engine(engine.clone());
    orch.set_checkpoint_engine(engine.clone());
    let worker = EffectWorker::start(orch.clone(), registry);
    let project = create_project(&orch, "codex").await;
    let thread = create_thread(&orch, &project, "codex", RuntimeMode::Auto).await;
    let mut runs = Vec::new();
    for text in ["keep", "discard"] {
        let id = send_message(&orch, &thread, text, None, None).await;
        wait_for_run_status(&orch, &thread, &id, RunStatus::Completed).await;
        wait_until("checkpoint", || orch.get_thread_detail(&thread).unwrap().unwrap()
            .checkpoints.iter().any(|cp| cp.run_id == id && cp.status == cgear_contracts::CheckpointStatus::Captured)).await;
        runs.push(id);
    }
    // Simulate a queue reorder. The first delivered run was enqueued last.
    orch.db().lock().unwrap().connection().execute(
        "UPDATE runs SET ordinal = 3 WHERE id = ?1", [runs[0].as_str()]
    ).unwrap();
    let rollback = || OrchestrationCommand::CheckpointRollback {
        command_id: CommandId::generate(),
        thread_id: thread.clone(), run_id: runs[0].clone(),
    };
    adapter.state.lock().unwrap().refuse_rewind = true;
    let receipt = orch.dispatch(rollback()).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(receipt.error.as_deref().unwrap().contains("diverged"), "{receipt:?}");
    assert_eq!(*engine.restores.lock().unwrap(), 0);
    adapter.state.lock().unwrap().refuse_rewind = false;
    *engine.fail_restore.lock().unwrap() = true;
    let failed = orch.dispatch(rollback()).await.unwrap();
    assert!(failed.error.unwrap().contains("after native rewind"));
    assert_eq!(*engine.restores.lock().unwrap(), 1);
    let blocked = orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(), thread_id: thread.clone(), run_id: RunId::generate(),
        text: "blocked".into(), created_by: Actor::User, creation_source: CreationSource::Client,
        sender_thread_id: None, model_selection: None, queue_if_running: false, attachments: vec![],
    }).await.unwrap();
    assert_eq!(blocked.status, CommandReceiptStatus::Rejected);
    *engine.fail_restore.lock().unwrap() = false;
    let cmd = rollback();
    let (a, b) = tokio::join!(orch.dispatch(cmd.clone()), orch.dispatch(cmd));
    let accepted = a.unwrap();
    assert_eq!(accepted.status, CommandReceiptStatus::Accepted, "{accepted:?}");
    assert_eq!(accepted, b.unwrap());
    assert_eq!(*engine.restores.lock().unwrap(), 2);
    {
        let state = adapter.state.lock().unwrap();
        assert_eq!(state.rewinds.len(), 2);
        assert_eq!(state.rewinds[1].native_thread_id, "native-1");
        assert_eq!(state.rewinds[1].turns, vec![
            (runs[0].clone(), "turn-settle-codex-1".into()),
            (runs[1].clone(), "turn-settle-codex-2".into()),
        ]);
    }
    assert!(orch.execute_checkpoint_rollback(&thread, &runs[1]).await.is_err());
    let detail = orch.get_thread_detail(&thread).unwrap().unwrap();
    assert_eq!(detail.thread.latest_run_id.as_ref(), Some(&runs[0]));
    assert_eq!(detail.runs.len(), 2);
    let context = ProjectionStore::list_context_items(orch.db().lock().unwrap().connection(), &thread).unwrap();
    assert!(!context.iter().any(|item| matches!(item, cgear_contracts::TurnItem::UserMessage { text, .. } if text == "discard")));
    worker.shutdown().await;
}
