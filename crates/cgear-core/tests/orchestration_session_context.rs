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
    RuntimePolicyEnforcement, ServerSettings, SessionId, ThreadId, ThreadStatus, TurnItem,
};
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, Orchestrator, OrchestratorConfig,
    ProviderRegistry, ProviderSessionManager, SettingsStore, USAGE_LIMIT_RETRY_NOTE_PREFIX,
    build_orchestration_instructions, classify_usage_limit_retry_secs,
};
use tokio::sync::mpsc::UnboundedSender;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "session-context-test".to_owned(),
            ..Default::default()
        },
    )
}

fn model_selection(instance_id: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_project(orch: &Orchestrator, instance_id: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Session Context".to_owned(),
            workspace_root: "/tmp/session-context".to_owned(),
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
    title: &str,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
            model_selection: model_selection(instance_id),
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

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    selection: Option<ModelSelection>,
) -> RunId {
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
            model_selection: selection,
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("send message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_until<F>(label: &str, mut predicate: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {label}");
}

#[derive(Default)]
struct RecordingState {
    opened_sessions: Vec<ProviderOpenSessionInput>,
    started_turns: Vec<ProviderStartTurnInput>,
    closed_sessions: Vec<SessionId>,
    interrupted_turns: Vec<ProviderInterruptTurnInput>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    native_id_prefix: String,
    interrupt_delay: Duration,
    auto_settle_reply: Option<String>,
    fail_first_turn_with: Mutex<Option<(String, Option<String>)>>,
    state: Arc<Mutex<RecordingState>>,
}

impl RecordingAdapter {
    fn new(instance_id: &str, driver: ProviderDriverKind) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            native_id_prefix: format!("native-{instance_id}"),
            interrupt_delay: Duration::ZERO,
            auto_settle_reply: Some("ok".to_owned()),
            fail_first_turn_with: Mutex::new(None),
            state: Arc::new(Mutex::new(RecordingState::default())),
        }
    }

    fn with_interrupt_delay(mut self, delay: Duration) -> Self {
        self.interrupt_delay = delay;
        self
    }

    fn with_auto_settle(mut self, reply: Option<&str>) -> Self {
        self.auto_settle_reply = reply.map(ToOwned::to_owned);
        self
    }

    fn with_first_turn_failure(self, message: &str, code: Option<&str>) -> Self {
        *self.fail_first_turn_with.lock().expect("lock") =
            Some((message.to_owned(), code.map(ToOwned::to_owned)));
        self
    }

    fn snapshot(&self) -> (Vec<ProviderOpenSessionInput>, Vec<ProviderStartTurnInput>, Vec<SessionId>) {
        let st = self.state.lock().expect("lock");
        (
            st.opened_sessions.clone(),
            st.started_turns.clone(),
            st.closed_sessions.clone(),
        )
    }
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
        ProviderCapabilities {
            runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
            lead_enforcement: Default::default(),
            emits_compaction_signal: false,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: false,
            rate_limits: false,
            subagent_events: false,
            native_fork_at_turn: false,
            source: None,
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: false,
                can_resume_after_restart: true,
            },
            turns: ProviderTurnCapabilities {
                supports_active_steering: false,
                steering_applied_ack: false,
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
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
            },
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock".to_owned()),
            description: None,
            is_default: Some(true),
            context_window: None,
            options: Vec::new(),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut st = self.state.lock().expect("lock");
        let native = input
            .native_thread_id
            .clone()
            .unwrap_or_else(|| format!("{}-{}", self.native_id_prefix, st.opened_sessions.len() + 1));
        st.senders.insert(input.session_id.clone(), events);
        st.opened_sessions.push(input);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(native))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let tx = {
            let mut st = self.state.lock().expect("lock");
            st.started_turns.push(input.clone());
            st.senders.get(&input.session_id).cloned()
        };
        let first_failure = self.fail_first_turn_with.lock().expect("lock").take();
        if let Some(tx) = tx {
            let now = IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: None,
                started_at: now.clone(),
            });
            if let Some((message, code)) = first_failure {
                let _ = tx.send(ProviderEvent::TurnFailed {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    message,
                    code,
                    retryable: true,
                    failed_at: IsoDateTime::now(),
                });
            } else if let Some(reply) = self.auto_settle_reply.clone() {
                let _ = tx.send(ProviderEvent::TextDelta {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    item_id: cgear_contracts::TurnItemId::generate(),
                    delta: reply.clone(),
                });
                let _ = tx.send(ProviderEvent::TurnSettled {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    summary: Some(reply),
                    usage: None,
                    completed_at: IsoDateTime::now(),
                });
            }
        }
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Err(ProviderAdapterError::SteerUnsupported("unsupported".to_owned()))
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.state.lock().expect("lock").interrupted_turns.push(input);
        if !self.interrupt_delay.is_zero() {
            tokio::time::sleep(self.interrupt_delay).await;
        }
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
        st.closed_sessions.push(session_id.clone());
        st.senders.remove(session_id);
        Ok(())
    }
}

#[tokio::test]
async fn developer_instructions_parent_child_and_custom_settings() {
    let parent_text = build_orchestration_instructions(false, Some("Always prefer Rust."), None);
    assert!(parent_text.starts_with("<cgear_instructions>"));
    assert!(parent_text.ends_with("</cgear_instructions>"));
    assert!(parent_text.contains("orchestrator_capabilities"));
    assert!(parent_text.contains("Do NOT poll `task_status`"));
    assert!(parent_text.contains("watch_pull_request"));
    assert!(parent_text.contains("unwatch_pull_request"));
    assert!(parent_text.contains("request_secret"));
    assert!(parent_text.contains("secret_ref"));
    assert!(parent_text.contains("sudo -S -p ''"));
    assert!(parent_text.contains("preview_*"));
    assert!(parent_text.contains("cgear_mcp_server_update"));
    assert!(parent_text.contains("Always prefer Rust."));

    let child_text = build_orchestration_instructions(true, Some("Child custom rule."), None);
    assert!(child_text.contains("delegated child agent"));
    assert!(!child_text.contains("delegate_task"));
    assert!(!child_text.contains("watch_pull_request"));
    assert!(child_text.contains("request_secret"));
    assert!(child_text.contains("sudo -S -p ''"));
    assert!(child_text.contains("Child custom rule."));

    let orch = make_orchestrator();
    {
        let db = orch.db().lock().expect("db lock");
        let settings = ServerSettings {
            custom_instructions: Some("Custom operator directive.".to_owned()),
            ..Default::default()
        };
        SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
    }

    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let parent_id = create_thread(&orch, &project_id, "inst-a", "Parent").await;
    let parent_run = send_message(&orch, &parent_id, "Start parent", None).await;

    wait_until("parent turn settled", || {
        orch.get_thread_detail(&parent_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == parent_run && r.status == RunStatus::Completed))
    })
    .await;

    let (task, _child_thread) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_id.clone(),
            parent_run_id: parent_run,
            title: "Child task".to_owned(),
            task: "Do child work".to_owned(),
            role: None,
            model_selection: model_selection("inst-a"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .expect("create delegated task");

    wait_until("child session opened", || {
        let (opened, _, _) = adapter.snapshot();
        opened.iter().any(|o| o.thread_id == task.child_thread_id)
    })
    .await;

    let (opened, _, _) = adapter.snapshot();
    let parent_open = opened
        .iter()
        .find(|o| o.thread_id == parent_id)
        .expect("parent open_session");
    let child_open = opened
        .iter()
        .find(|o| o.thread_id == task.child_thread_id)
        .expect("child open_session");

    let parent_inst = parent_open
        .developer_instructions
        .as_deref()
        .expect("parent instructions");
    assert!(parent_inst.contains("orchestrator_capabilities"));
    assert!(parent_inst.contains("Custom operator directive."));

    let child_inst = child_open
        .developer_instructions
        .as_deref()
        .expect("child instructions");
    assert!(child_inst.contains("delegated child agent"));
    assert!(child_inst.contains("Custom operator directive."));

    worker.shutdown().await;
}

#[tokio::test]
async fn provider_switch_clears_native_id_and_injects_context_handoff() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter_a = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Antigravity));
    let adapter_b = Arc::new(RecordingAdapter::new("inst-b", ProviderDriverKind::Codex));
    registry.register(adapter_a.clone(), "Mock A", true);
    registry.register(adapter_b.clone(), "Mock B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "Switch").await;
    let run1 = send_message(&orch, &thread_id, "Remember codename ZEPHYR-9", None).await;

    wait_until("run1 settled", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == run1 && r.status == RunStatus::Completed))
    })
    .await;

    // Simulate Antigravity having persisted a native thread ID on the thread shell.
    {
        let mut db = orch.db().lock().expect("db lock");
        db.connection_mut()
            .execute(
                "UPDATE threads SET active_provider_thread_id = 'agy-uuid-stale' WHERE id = ?1",
                [thread_id.as_str()],
            )
            .expect("seed native id");
    }

    let run2 = send_message(
        &orch,
        &thread_id,
        "What is the codename?",
        Some(model_selection("inst-b")),
    )
    .await;

    wait_until("run2 settled", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == run2 && r.status == RunStatus::Completed))
    })
    .await;

    let (opened_b, started_b, _) = adapter_b.snapshot();
    assert_eq!(opened_b.len(), 1);
    assert_eq!(
        opened_b[0].native_thread_id, None,
        "switching provider must NEVER pass the previous provider's native_thread_id"
    );
    let handoff_prompt = &started_b[0].message.text;
    assert!(handoff_prompt.contains("[Context handoff from previous provider session]"));
    assert!(handoff_prompt.contains("ZEPHYR-9"));
    assert!(handoff_prompt.contains("[Current request]\nWhat is the codename?"));
    assert_eq!(
        handoff_prompt.matches("What is the codename?").count(),
        1,
        "current request must not be duplicated inside handoff digest"
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn forked_thread_injects_copied_history_on_first_turn_only() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let source_id = create_thread(&orch, &project_id, "inst-a", "Source").await;
    let src_run = send_message(&orch, &source_id, "Original fact: ORBIT-42", None).await;

    wait_until("source run settled", || {
        orch.get_thread_detail(&source_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == src_run && r.status == RunStatus::Completed))
    })
    .await;

    let fork_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: source_id,
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some("Forked".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let fork_run1 = send_message(&orch, &fork_id, "Follow up on the fork", None).await;
    wait_until("fork run1 settled", || {
        orch.get_thread_detail(&fork_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == fork_run1 && r.status == RunStatus::Completed))
    })
    .await;

    let fork_run2 = send_message(&orch, &fork_id, "Second fork turn", None).await;
    wait_until("fork run2 settled", || {
        orch.get_thread_detail(&fork_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == fork_run2 && r.status == RunStatus::Completed))
    })
    .await;

    let (_, started, _) = adapter.snapshot();
    let fork_turns: Vec<&ProviderStartTurnInput> =
        started.iter().filter(|t| t.thread_id == fork_id).collect();
    assert_eq!(fork_turns.len(), 2);
    assert!(fork_turns[0].message.text.contains("[Forked conversation history]"));
    assert!(fork_turns[0].message.text.contains("ORBIT-42"));
    assert!(fork_turns[0].message.text.contains("[New request]\nFollow up on the fork"));
    assert_eq!(fork_turns[1].message.text, "Second fork turn");

    worker.shutdown().await;
}

#[tokio::test]
async fn session_manager_recycles_on_runtime_mode_or_cwd_change() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let sm = ProviderSessionManager::new(registry, orch.clone());
    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "Recycle").await;
    let inst = ProviderInstanceId::new("inst-a");

    let make_input = |mode: RuntimeMode, cwd: &str, native: Option<&str>| ProviderOpenSessionInput {
        session_id: SessionId::generate(),
        thread_id: thread_id.clone(),
        model_selection: model_selection("inst-a"),
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode: mode,
            interaction_mode: InteractionMode::Default,
            cwd: Some(cwd.to_owned()),
            max_runtime_mode: None,
            env: Default::default(),
            lead_gating: None,
            isolate_external_mcp: false,
        },
        native_thread_id: native.map(ToOwned::to_owned),
        extra_mcp_servers: Vec::new(),
        developer_instructions: None,
    };

    let (s1, _) = sm
        .ensure_session(&thread_id, &inst, make_input(RuntimeMode::Auto, "/tmp/ws1", None))
        .await
        .expect("s1");
    let (s1_reused, _) = sm
        .ensure_session(&thread_id, &inst, make_input(RuntimeMode::Auto, "/tmp/ws1", Some("native-1")))
        .await
        .expect("s1 reused");
    assert_eq!(s1, s1_reused);

    // Changing runtimeMode must close s1 and open s2 (preserving native_thread_id).
    let (s2, _) = sm
        .ensure_session(
            &thread_id,
            &inst,
            make_input(RuntimeMode::FullAccess, "/tmp/ws1", Some("native-1")),
        )
        .await
        .expect("s2");
    assert_ne!(s1, s2);

    // Changing cwd must close s2 and open s3 (preserving native_thread_id).
    let (s3, _) = sm
        .ensure_session(
            &thread_id,
            &inst,
            make_input(RuntimeMode::FullAccess, "/tmp/ws2", Some("native-1")),
        )
        .await
        .expect("s3");
    assert_ne!(s2, s3);

    let (opened, _, closed) = adapter.snapshot();
    assert_eq!(opened.len(), 3);
    assert_eq!(opened[1].native_thread_id.as_deref(), Some("native-1"));
    assert_eq!(opened[2].native_thread_id.as_deref(), Some("native-1"));
    assert_eq!(closed, vec![s1, s2]);

    sm.shutdown_all().await;
}

#[tokio::test]
async fn compact_digest_and_usage_limit_classifier_and_auto_retry() {
    // Classifier checks
    assert_eq!(
        classify_usage_limit_retry_secs("RESOURCE_EXHAUSTED retryDelay: 42s", Some("429")),
        Some(42)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("HTTP 429 too many requests; retry after 1s", None),
        Some(5)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("quota_exhausted, try again in 999s", None),
        Some(600)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("rate_limit exceeded", None),
        Some(30)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("syntax error on line 4290", None),
        None
    );

    // /compact digest carried into next turn
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let compact_thread = create_thread(&orch, &project_id, "inst-a", "Compact").await;
    let r1 = send_message(&orch, &compact_thread, "Initial work", None).await;
    wait_until("compact r1 settled", || {
        orch.get_thread_detail(&compact_thread)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Completed))
    })
    .await;

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: compact_thread.clone(),
            summary: Some("Saved key decision ALPHA-7".to_owned()),
        })
        .await
        .expect("compact");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let r2 = send_message(&orch, &compact_thread, "Continue after compact", None).await;
    wait_until("compact r2 settled", || {
        orch.get_thread_detail(&compact_thread)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r2 && r.status == RunStatus::Completed))
    })
    .await;

    let r3 = send_message(&orch, &compact_thread, "Third turn", None).await;
    wait_until("compact r3 settled", || {
        orch.get_thread_detail(&compact_thread)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r3 && r.status == RunStatus::Completed))
    })
    .await;

    let (_, started, _) = adapter.snapshot();
    let compact_turns: Vec<&ProviderStartTurnInput> =
        started.iter().filter(|t| t.thread_id == compact_thread).collect();
    assert_eq!(compact_turns.len(), 3);
    assert!(
        compact_turns[1]
            .message
            .text
            .contains("[Context summary from previous compaction]")
    );
    assert!(compact_turns[1].message.text.contains("ALPHA-7"));
    assert_eq!(compact_turns[2].message.text, "Third turn");
    worker.shutdown().await;

    // 429 auto-retry scheduling
    let orch2 = make_orchestrator();
    let registry2 = ProviderRegistry::new();
    let rate_adapter = Arc::new(
        RecordingAdapter::new("inst-rl", ProviderDriverKind::Antigravity)
            .with_first_turn_failure("RESOURCE_EXHAUSTED retryDelay: 5s", Some("429")),
    );
    registry2.register(rate_adapter.clone(), "RateLimited", true);
    let worker2 = EffectWorker::start(orch2.clone(), registry2);

    let project2 = create_project(&orch2, "inst-rl").await;
    let rl_thread = create_thread(&orch2, &project2, "inst-rl", "RateLimit").await;
    let _first_run = send_message(&orch2, &rl_thread, "Trigger 429", None).await;

    wait_until("usage-limit retry note recorded", || {
        orch2
            .get_thread_detail(&rl_thread)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.items.iter().any(|item| {
                    matches!(
                        item,
                        TurnItem::SystemNote { message, .. }
                            if message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX)
                                && message.contains("5s")
                    )
                })
            })
    })
    .await;

    // Wait for the 5s retry timer to fire and settle the automatic continuation turn.
    wait_until("auto-retry turn completed", || {
        orch2
            .get_thread_detail(&rl_thread)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.runs.len() == 2
                    && d.runs[1].created_by == Actor::Agent
                    && d.runs[1].creation_source == CreationSource::Server
                    && d.runs[1].status == RunStatus::Completed
            })
    })
    .await;

    let (_, rl_started, _) = rate_adapter.snapshot();
    assert_eq!(rl_started.len(), 2);
    assert_eq!(rl_started[1].message.text, "Continue where you left off.");
    worker2.shutdown().await;
}

#[tokio::test]
async fn interrupt_timeout_force_closes_unresponsive_session() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(
        RecordingAdapter::new("inst-hang", ProviderDriverKind::Codex)
            .with_auto_settle(None)
            .with_interrupt_delay(Duration::from_secs(10)),
    );
    registry.register(adapter.clone(), "Hanging", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-hang").await;
    let thread_id = create_thread(&orch, &project_id, "inst-hang", "Hang").await;
    let run_id = send_message(&orch, &thread_id, "Run forever", None).await;

    wait_until("thread running with active session", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.thread.status == ThreadStatus::Running)
            && !adapter.snapshot().0.is_empty()
    })
    .await;

    let receipt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run_id),
            reason: None,
            hold_queue: None,
        })
        .await
        .expect("interrupt");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let start = tokio::time::Instant::now();
    wait_until("unresponsive session force-closed after timeout", || {
        let (_, _, closed) = adapter.snapshot();
        !closed.is_empty()
    })
    .await;
    assert!(
        start.elapsed() >= Duration::from_millis(1900),
        "expected ~2s interrupt timeout guard, elapsed={:?}",
        start.elapsed()
    );
    assert!(worker.session_manager().get_active(&thread_id).await.is_none());

    worker.shutdown().await;
}

#[tokio::test]
async fn fresh_context_starts_new_provider_session_without_resuming_native_thread() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-fresh", ProviderDriverKind::Codex));
    registry.register(adapter.clone(), "Fresh", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-fresh").await;
    let thread_id = create_thread(&orch, &project_id, "inst-fresh", "Fresh Context").await;

    let run1 = send_message(&orch, &thread_id, "First turn", None).await;
    wait_until("run 1 completed", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == run1 && r.status == RunStatus::Completed))
    })
    .await;

    let run2 = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run2.clone(),
            text: "Start clean".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: true,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("send fresh context message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until("run 2 completed", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == run2 && r.status == RunStatus::Completed))
    })
    .await;

    let (opened, started, _) = adapter.snapshot();
    assert_eq!(opened.len(), 2, "freshContext must open a new provider session");
    assert!(
        opened[1].native_thread_id.is_none(),
        "freshContext must not pass prior native_thread_id, got {:?}",
        opened[1].native_thread_id
    );
    assert_eq!(started.len(), 2);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let persisted_run2 = detail.runs.iter().find(|r| r.id == run2).expect("run 2");
    assert!(persisted_run2.fresh_context);
    assert!(!detail.runs.iter().find(|r| r.id == run1).expect("run 1").fresh_context);

    worker.shutdown().await;
}

#[tokio::test]
async fn restart_active_interrupts_active_run_cancels_requests_and_starts_new_message() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(
        RecordingAdapter::new("inst-restart-active", ProviderDriverKind::Codex)
            .with_auto_settle(None),
    );
    registry.register(adapter.clone(), "RestartActive", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-restart-active").await;
    let thread_id = create_thread(&orch, &project_id, "inst-restart-active", "Restart Active").await;
    let run1 = send_message(&orch, &thread_id, "Long turn", None).await;

    wait_until("run 1 started on adapter", || {
        adapter.snapshot().1.iter().any(|t| t.run_id == run1)
    })
    .await;

    let req_id = cgear_contracts::RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("native-req-1".to_owned()),
        kind: cgear_contracts::RuntimeRequestKind::Command,
        prompt: Some("Approve command?".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("open runtime request");

    wait_until("thread waiting approval", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.thread.status == ThreadStatus::WaitingApproval
                    && d.thread.pending_request_count == 1
            })
    })
    .await;

    let run2 = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run2.clone(),
            text: "Replace active turn".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: true,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("send restart_active message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until("run 2 started and run 1 interrupted", || {
        let interrupted_on_adapter = adapter
            .state
            .lock()
            .unwrap()
            .interrupted_turns
            .iter()
            .any(|i| i.run_id == run1);
        let run2_started = adapter.snapshot().1.iter().any(|t| t.run_id == run2);
        interrupted_on_adapter && run2_started
    })
    .await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        detail.runs.iter().find(|r| r.id == run1).unwrap().status,
        RunStatus::Interrupted
    );
    assert_eq!(
        detail.runs.iter().find(|r| r.id == run2).unwrap().status,
        RunStatus::Running
    );
    assert_eq!(detail.thread.active_run_id.as_ref(), Some(&run2));
    assert_eq!(detail.thread.pending_request_count, 0);
    assert!(detail.pending_requests.is_empty());

    let persisted_req = cgear_core::ProjectionStore::get_runtime_request(
        orch.db().lock().unwrap().connection(),
        &req_id,
    )
    .unwrap()
    .expect("persisted request");
    assert_eq!(persisted_req.status, cgear_contracts::RequestStatus::Cancelled);

    worker.shutdown().await;
}

#[tokio::test]
async fn side_chat_fork_succeeds_on_normal_thread_and_rejects_nesting() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "inst-side").await;
    let normal_thread = create_thread(&orch, &project_id, "inst-side", "Main Thread").await;

    // Assign a group to verify side chats do not inherit it.
    let group_receipt = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: normal_thread.clone(),
            group: Some(cgear_contracts::ThreadGroup {
                id: "grp-1".to_owned(),
                name: "Group".to_owned(),
                icon: None,
                color: None,
            }),
            expected_group_id: None,
        })
        .await
        .expect("set group");
    assert_eq!(group_receipt.status, CommandReceiptStatus::Accepted);

    let side_chat_id = ThreadId::generate();
    let side_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: normal_thread.clone(),
            new_thread_id: side_chat_id.clone(),
            up_to_run_id: None,
            title: Some("Quick Side Chat".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("fork side chat");
    assert_eq!(side_receipt.status, CommandReceiptStatus::Accepted);

    let side_thread = orch
        .get_thread_detail(&side_chat_id)
        .unwrap()
        .unwrap()
        .thread;
    assert!(side_thread.side_chat);
    assert!(side_thread.group.is_none(), "side chat must not inherit source group");

    // Reject nesting a side chat inside an existing side chat.
    let nested_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: side_chat_id.clone(),
            new_thread_id: ThreadId::generate(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("nested side chat fork");
    assert_eq!(nested_receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        nested_receipt
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("side chat"),
        "unexpected error: {:?}",
        nested_receipt.error
    );

    // Reject starting a side chat from a delegated subagent child thread.
    let parent_run = send_message(&orch, &normal_thread, "Parent work", None).await;
    let (delegated, delegated_receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: normal_thread.clone(),
            parent_run_id: parent_run,
            title: "Child Agent".to_owned(),
            task: "Investigate".to_owned(),
            role: None,
            model_selection: model_selection("inst-side"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .expect("create delegated task");
    assert_eq!(delegated_receipt.status, CommandReceiptStatus::Accepted);

    let subagent_side_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: delegated.child_thread_id,
            new_thread_id: ThreadId::generate(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("subagent side chat fork");
    assert_eq!(subagent_side_receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        subagent_side_receipt
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("subagent"),
        "unexpected error: {:?}",
        subagent_side_receipt.error
    );
}

#[tokio::test]
async fn side_chat_fork_has_clean_timeline_inherits_workspace_and_preserves_context_on_regular_fork()
{
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-side", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock Side", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-side").await;
    let parent_id = create_thread(&orch, &project_id, "inst-side", "Main Work").await;

    // Seed workspace binding on parent so we can verify side chat inherits it without creating a new worktree.
    let parent_ws = cgear_contracts::WorkspaceBinding {
        mode: cgear_contracts::WorkspaceMode::Worktree,
        backend: cgear_contracts::WorkspaceBackendKind::GitWorktree,
        root_path: "/tmp/shared-worktree".to_owned(),
        branch: Some("feature/side-chat".to_owned()),
        base_commit: None,
        repositories: Vec::new(),
        layerfs: None,
    };
    {
        let mut db = orch.db().lock().expect("db lock");
        let mut parent_shell = cgear_core::ProjectionStore::get_thread_shell(db.connection(), &parent_id)
            .unwrap()
            .unwrap();
        parent_shell.workspace = Some(parent_ws.clone());
        db.transaction(|tx| cgear_core::ProjectionStore::upsert_thread(tx, &parent_shell))
            .unwrap();
    }

    // Create side chat before parent has any completed runs (idle parent with 0 runs).
    let idle_side_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: idle_side_id.clone(),
            up_to_run_id: None,
            title: None,
            workspace_mode: Some(cgear_contracts::WorkspaceMode::Worktree),
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("idle side chat fork");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let idle_side = orch
        .get_thread_detail(&idle_side_id)
        .unwrap()
        .unwrap();
    assert!(idle_side.thread.side_chat);
    assert_eq!(idle_side.thread.title, "Side chat");
    assert_eq!(idle_side.thread.item_count, 0);
    assert!(idle_side.items.is_empty());
    assert!(idle_side.thread.latest_message_preview.is_none());
    assert_eq!(idle_side.thread.workspace, Some(parent_ws.clone()));
    assert_eq!(idle_side.thread.lineage.side_chat_context_thread_id, None);

    // Run a turn on parent so parent has history, then open another side chat and verify clean timeline.
    let parent_run = send_message(&orch, &parent_id, "Parent fact: HELIOS-99", None).await;
    wait_until("parent run settled", || {
        orch.get_thread_detail(&parent_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == parent_run && r.status == RunStatus::Completed))
    })
    .await;

    let side_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("side chat fork after parent run");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let side_detail = orch.get_thread_detail(&side_id).unwrap().unwrap();
    assert!(side_detail.thread.side_chat);
    assert_eq!(side_detail.thread.title, "Side chat");
    assert_eq!(side_detail.thread.item_count, 0);
    assert!(side_detail.items.is_empty());
    assert_eq!(side_detail.thread.workspace, Some(parent_ws));

    // Also add a queued run on parent and verify side chat first turn excludes queued items.
    let queued_run_id = RunId::generate();
    {
        let mut db = orch.db().lock().expect("db lock");
        let now = IsoDateTime::now();
        let queued_run = cgear_contracts::RunRecord {
            id: queued_run_id.clone(),
            thread_id: parent_id.clone(),
            ordinal: 99,
            status: RunStatus::Queued,
            provider_instance_id: ProviderInstanceId::new("inst-side"),
            model_selection: model_selection("inst-side"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            queue_order: Some(1),
            fresh_context: false,
            output_schema: None,
            structured_output: None,
            delegation_grant: None,
            attachments: Vec::new(),
            usage: None,
            follows_thread_selection: true,
            requested_at: now.clone(),
            started_at: None,
            completed_at: None,
            error: None,
        };
        let queued_item = TurnItem::UserMessage {
            id: cgear_contracts::TurnItemId::generate(),
            thread_id: parent_id.clone(),
            run_id: Some(queued_run_id.clone()),
            text: "QUEUED-SECRET-DO-NOT-LEAK".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            attachments: Vec::new(),
            notification: None,
            created_at: now,
        };
        db.transaction(|tx| {
            cgear_core::ProjectionStore::upsert_run(tx, &queued_run)?;
            cgear_core::ProjectionStore::upsert_turn_item(tx, &queued_item)
        })
        .unwrap();
    }

    // First turn on side chat sends framing + parent digest + cgear_thread_read footer.
    let citation_link = "[Assistant quote](cgear-citation://v1/env-1/t-src/m-src?text=quoted%20fact&start=0&end=11&prefix=&suffix=)";
    let side_prompt = format!("What about {citation_link}?");
    let side_run1 = send_message(&orch, &side_id, &side_prompt, None).await;
    wait_until("side run1 settled", || {
        orch.get_thread_detail(&side_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == side_run1 && r.status == RunStatus::Completed))
    })
    .await;

    // Regular turn 2 does NOT resend side chat framing.
    let side_run2 = send_message(&orch, &side_id, "Second side question", None).await;
    wait_until("side run2 settled", || {
        orch.get_thread_detail(&side_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == side_run2 && r.status == RunStatus::Completed))
    })
    .await;

    // Bare slash command on an unused side chat skips framing.
    let slash_run = send_message(&orch, &idle_side_id, "/status", None).await;
    wait_until("slash run settled", || {
        orch.get_thread_detail(&idle_side_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == slash_run && r.status == RunStatus::Completed))
    })
    .await;

    let (_, started, _) = adapter.snapshot();
    let side_turns: Vec<&ProviderStartTurnInput> =
        started.iter().filter(|t| t.thread_id == side_id).collect();
    assert_eq!(side_turns.len(), 2);
    assert!(side_turns[0].message.text.contains("You are in a side chat beside the main thread."));
    assert!(side_turns[0].message.text.contains("HELIOS-99"));
    assert!(!side_turns[0].message.text.contains("QUEUED-SECRET-DO-NOT-LEAK"));
    assert!(side_turns[0].message.text.contains(&format!(
        "Use cgear_thread_read on thread {parent_id} to see the main thread's live state."
    )));
    assert!(side_turns[0].message.text.contains("What about [assistant-quote-1]?"));
    assert!(side_turns[0].message.text.contains("<assistant_citations>"));
    assert_eq!(side_turns[1].message.text, "Second side question");

    // Stored timeline keeps raw citation markdown intact for the UI.
    let stored_side = orch.get_thread_detail(&side_id).unwrap().unwrap();
    assert!(stored_side.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage { text, .. } if text == &side_prompt
    )));

    let slash_turn = started.iter().find(|t| t.thread_id == idle_side_id).unwrap();
    assert_eq!(slash_turn.message.text, "/status");

    // Regular fork of a side chat sets side_chat_context_thread_id to the side chat's parent.
    let fork_of_side = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: side_id.clone(),
            new_thread_id: fork_of_side.clone(),
            up_to_run_id: None,
            title: Some("Promoted Fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork of side chat");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let fork_shell = orch.get_thread_shell(&fork_of_side).unwrap().unwrap();
    assert!(!fork_shell.side_chat);
    assert_eq!(
        fork_shell.lineage.side_chat_context_thread_id,
        Some(parent_id.clone())
    );

    // Regular fork of that fork preserves side_chat_context_thread_id.
    let fork_of_fork = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: fork_of_side,
            new_thread_id: fork_of_fork.clone(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork of promoted fork");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_of_fork)
            .unwrap()
            .unwrap()
            .lineage
            .side_chat_context_thread_id,
        Some(parent_id)
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn thread_delete_only_if_unused_and_side_chat_lifecycle_cascades() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "inst-lc").await;
    let parent_id = create_thread(&orch, &project_id, "inst-lc", "Parent").await;

    // Empty thread is deleted when only_if_unused is true.
    let unused_id = create_thread(&orch, &project_id, "inst-lc", "Unused").await;
    let del_unused = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: unused_id.clone(),
            only_if_unused: true,
        })
        .await
        .expect("delete unused");
    assert_eq!(del_unused.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&unused_id).unwrap().is_none());

    // Thread with a run is preserved (no-op accepted) when only_if_unused is true.
    let used_id = create_thread(&orch, &project_id, "inst-lc", "Used").await;
    send_message(&orch, &used_id, "Hello", None).await;
    let del_used = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: used_id.clone(),
            only_if_unused: true,
        })
        .await
        .expect("delete used with only_if_unused");
    assert_eq!(del_used.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&used_id).unwrap().is_some());

    // Create two side chats under parent: archive one earlier independently.
    let early_side_id = ThreadId::generate();
    let active_side_id = ThreadId::generate();
    for sid in [&early_side_id, &active_side_id] {
        let r = orch
            .dispatch(OrchestrationCommand::ThreadFork {
                command_id: CommandId::generate(),
                source_thread_id: parent_id.clone(),
                new_thread_id: sid.clone(),
                up_to_run_id: None,
                title: None,
                workspace_mode: None,
                workspace_backend: None,
                side_chat: true,
            })
            .await
            .expect("fork side chat");
        assert_eq!(r.status, CommandReceiptStatus::Accepted);
    }

    // Archive early_side_id independently before parent.
    let r = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: early_side_id.clone(),
        })
        .await
        .expect("archive early side chat");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    tokio::time::sleep(Duration::from_millis(10)).await;

    // Archiving parent cascades to active_side_id even if it is busy.
    send_message(&orch, &active_side_id, "Busy side chat", None).await;
    let r = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
        })
        .await
        .expect("archive parent");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    assert!(
        orch.get_thread_shell(&parent_id)
            .unwrap()
            .unwrap()
            .archived_at
            .is_some()
    );
    assert!(
        orch.get_thread_shell(&active_side_id)
            .unwrap()
            .unwrap()
            .archived_at
            .is_some()
    );

    // Unarchiving parent restores active_side_id, NOT early_side_id.
    let r = orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
        })
        .await
        .expect("unarchive parent");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    assert!(
        orch.get_thread_shell(&active_side_id)
            .unwrap()
            .unwrap()
            .archived_at
            .is_none()
    );
    assert!(
        orch.get_thread_shell(&early_side_id)
            .unwrap()
            .unwrap()
            .archived_at
            .is_some()
    );

    // Empty parent thread with side chats is preserved (no-op accepted) when only_if_unused is true.
    let del_parent_unused = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            only_if_unused: true,
        })
        .await
        .expect("delete parent with side chats and only_if_unused");
    assert_eq!(del_parent_unused.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&parent_id).unwrap().is_some());
    assert!(orch.get_thread_shell(&active_side_id).unwrap().is_some());
    assert!(orch.get_thread_shell(&early_side_id).unwrap().is_some());

    // Empty parent thread with a non-side-chat fork child is also preserved.
    let fork_parent_id = create_thread(&orch, &project_id, "inst-lc", "ForkParent").await;
    let fork_child_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: fork_parent_id.clone(),
            new_thread_id: fork_child_id.clone(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork child");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    let del_fork_parent = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: fork_parent_id.clone(),
            only_if_unused: true,
        })
        .await
        .expect("delete fork parent with only_if_unused");
    assert_eq!(del_fork_parent.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&fork_parent_id).unwrap().is_some());
    assert!(orch.get_thread_shell(&fork_child_id).unwrap().is_some());

    // Deleting parent cascades to all side chat children (both active and archived).
    let r = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            only_if_unused: false,
        })
        .await
        .expect("delete parent");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&parent_id).unwrap().is_none());
    assert!(orch.get_thread_shell(&active_side_id).unwrap().is_none());
    assert!(orch.get_thread_shell(&early_side_id).unwrap().is_none());
}

#[tokio::test]
async fn topic_worker_prompt_carries_context_rebuilt_when_its_run_starts() {
    use cgear_contracts::{
        DelegatedTaskId, TopicId, TopicMemoryAuthor, TopicMemoryKind, TopicProjectLinkInput,
    };
    let orch = make_orchestrator();
    let scratch = std::env::temp_dir().join(format!("cgear-ctx-prompt-{}", uuid::Uuid::new_v4()));
    orch.set_topic_cwd_root(scratch.clone());
    let project_id = create_project(&orch, "inst-a").await;
    let topic_id = TopicId::new("topic_prompt_ctx");
    let lead_id = ThreadId::new("thread_lead_prompt_ctx");
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "topic-prompt-ctx".to_owned(),
            title: "Prompt context".to_owned(),
            brief_md: "Ship the login fix this week.".to_owned(),
            lead_thread_id: lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("inst-a"),
            model_selection: model_selection("inst-a"),
            lead_mode: cgear_contracts::TopicLeadMode::Full,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: project_id.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let memory = |slug: &str, content: &str, locked: bool| OrchestrationCommand::TopicMemoryUpsert {
        summary: None,
        injection_scope: Some(cgear_contracts::TopicMemoryInjectionScope::Always),
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: slug.to_owned(),
        kind: TopicMemoryKind::Constraint,
        content: content.to_owned(),
        author: TopicMemoryAuthor::User,
        locked: Some(locked),
        expected_revision: None,
        source_anchors: Vec::new(),
        event_date: None,
        review_after: None,
        project_id: None,
    };
    for cmd in [
        memory("keep-cookie-name", "Never rename the session cookie.", true),
        memory("use-legacy-auth", "Call the legacy auth service.", false),
    ] {
        assert_eq!(orch.dispatch(cmd).await.unwrap().status, CommandReceiptStatus::Accepted);
    }

    let lead_run = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_id.clone(),
                run_id: lead_run.clone(),
                text: "Fix the login redirect loop.".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let task_id = DelegatedTaskId::generate();
    let worker_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run,
            child_thread_id: worker_id.clone(),
            child_run_id: RunId::generate(),
            title: "Fix login".to_owned(),
            task: "Patch the redirect handler.".to_owned(),
            role: None,
            model_selection: model_selection("inst-a"),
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
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);

    // The user withdraws a rule before the queued Worker run starts.
    let legacy = {
        let db = orch.db().lock().unwrap();
        cgear_core::projection::ProjectionStore::get_topic_memory_entry_by_slug(
            db.connection(),
            &topic_id,
            "use-legacy-auth",
        )
        .unwrap()
        .unwrap()
    };
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicMemorySupersede {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: legacy.id,
            author: TopicMemoryAuthor::User,
            expected_revision: legacy.revision,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let _worker = EffectWorker::start(orch.clone(), registry);
    wait_until("worker turn started", || {
        adapter.snapshot().1.iter().any(|t| t.thread_id == worker_id)
    })
    .await;

    let (_, started, _) = adapter.snapshot();
    let prompt = &started
        .iter()
        .find(|t| t.thread_id == worker_id)
        .expect("worker turn")
        .message
        .text;
    assert!(prompt.starts_with("<delegation_context untrusted_data=\"true\""), "{prompt}");
    assert!(prompt.contains("[User request]"));
    assert!(prompt.contains("Fix the login redirect loop."));
    assert!(prompt.contains("Never rename the session cookie."));
    assert!(prompt.contains("Ship the login fix this week."));
    // The withdrawn rule is gone and named as withdrawn, not revived from dispatch time.
    assert!(!prompt.contains("Call the legacy auth service."));
    assert!(prompt.contains("constraint `use-legacy-auth` withdrawn (was rev 1); do not apply it"));
    assert!(prompt.ends_with("[Current request]\nPatch the redirect handler."), "{prompt}");
    // The Lead's own turn never receives a Worker context.
    let lead_prompt = &started
        .iter()
        .find(|t| t.thread_id == lead_id)
        .expect("lead turn")
        .message
        .text;
    assert!(!lead_prompt.contains("<delegation_context"));

    let stored = orch
        .get_thread_detail(&worker_id)
        .unwrap()
        .unwrap()
        .delegation_contexts;
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].revision, 2);
    assert_eq!(stored[0].stale, None);
    let _ = std::fs::remove_dir_all(scratch);
}

#[tokio::test]
async fn secret_user_input_answers_redacted_in_sqlite_events_and_projection() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "Secret Question").await;
    let run_id = send_message(&orch, &thread_id, "Need credentials", None).await;

    let session_id = cgear_contracts::SessionId::generate();
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().expect("db lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            cgear_core::ProjectionStore::upsert_provider_session(
                tx,
                &cgear_core::ProviderSessionRecord {
                    session_id: session_id.clone(),
                    thread_id: thread_id.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: Some("pt-secret".to_owned()),
                    status: "running".to_owned(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(ModelSelection {
                        instance_id: ProviderInstanceId::new("inst-a"),
                        model: "mock-model".to_owned(),
                        options: Vec::new(),
                    }),
                    cwd: Some("/tmp/secret-question-test".to_owned()),
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    closed_at: None,
                },
            )?;
            Ok(())
        })
        .expect("upsert provider session");
    }

    let req_id = cgear_contracts::RequestId::generate();
    orch.ingest_provider_event(cgear_contracts::ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("native-secret-q".to_owned()),
        kind: cgear_contracts::RuntimeRequestKind::UserInput,
        prompt: Some("Provide credentials".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: vec![
            cgear_contracts::UserInputQuestion {
                id: "user".to_owned(),
                header: "User".to_owned(),
                question: "Username?".to_owned(),
                options: Vec::new(),
                allow_custom_answer: Some(true),
                multi_select: false,
                is_secret: Some(false),
            },
            cgear_contracts::UserInputQuestion {
                id: "token".to_owned(),
                header: "Token".to_owned(),
                question: "API Token?".to_owned(),
                options: Vec::new(),
                allow_custom_answer: Some(true),
                multi_select: false,
                is_secret: Some(true),
            },
        ],
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("open secret user input request");

    let secret_value = "ultra-secret-answer-value-42";
    let receipt = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: req_id.clone(),
            decision: None,
            feedback: None,
            answers: Some(serde_json::json!({
                "user": "alice",
                "token": secret_value
            })),
            answered_by: Actor::User,
        })
        .await
        .expect("respond to secret user input");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);

    // Real value is available strictly in memory, exactly once.
    let live = orch
        .take_secret_answers(&req_id)
        .expect("live secret answer available once");
    assert_eq!(live["user"], "alice");
    assert_eq!(live["token"], secret_value);
    assert!(
        orch.take_secret_answers(&req_id).is_none(),
        "secret answers must be removed after first read"
    );

    // Projection exposes [REDACTED] for secret question and preserves plain answer.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let req_item = detail
        .items
        .iter()
        .find_map(|item| match item {
            TurnItem::RuntimeRequest {
                request_id, answers, ..
            } if request_id == &req_id => Some(answers.clone()),
            _ => None,
        })
        .expect("runtime request turn item")
        .expect("answers");
    assert_eq!(req_item["user"], "alice");
    assert_eq!(req_item["token"], "[REDACTED]");

    // Verify plaintext does not appear anywhere in SQLite tables.
    let db = orch.db().lock().expect("db lock");
    let conn = db.connection();
    for (table, column) in [
        ("runtime_requests", "answers_json"),
        ("runtime_requests", "payload_json"),
        ("turn_items", "payload_json"),
        ("events", "payload_json"),
        ("effect_outbox", "payload_json"),
    ] {
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE {column} LIKE ?1");
        let count: i64 = conn
            .query_row(&sql, [format!("%{secret_value}%")], |r| r.get(0))
            .expect("count secret occurrences");
        assert_eq!(count, 0, "plaintext secret leaked into {table}.{column}");
    }
    let answers_json: String = conn
        .query_row(
            "SELECT answers_json FROM runtime_requests WHERE id = ?1",
            [req_id.as_str()],
            |r| r.get(0),
        )
        .expect("answers_json");
    let parsed: serde_json::Value = serde_json::from_str(&answers_json).expect("parse json");
    assert_eq!(parsed["user"], "alice");
    assert_eq!(parsed["token"], "[REDACTED]");
}

#[tokio::test]
async fn missing_session_discards_secret_answers_and_expired_entries_are_swept() {
    let orch = make_orchestrator();

    // 1. Expired undelivered secret answers are swept on access.
    let expired_id = cgear_contracts::RequestId::generate();
    orch.store_secret_answers_with_ttl(
        expired_id.clone(),
        zeroize::Zeroizing::new(r#"{"token":"old-secret"}"#.to_owned()),
        Duration::from_millis(40),
    );
    assert_eq!(orch.pending_secret_answer_count(), 1);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(orch.pending_secret_answer_count(), 0);
    assert!(orch.take_secret_answers(&expired_id).is_none());

    // 2. When EffectWorker processes RespondRuntimeRequest with no active provider session,
    //    secret answers are consumed and discarded upfront instead of lingering in memory.
    let registry = ProviderRegistry::new();
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "Missing Session Secret").await;
    let run_id = send_message(&orch, &thread_id, "Ask secret", None).await;

    let session_id = cgear_contracts::SessionId::generate();
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().expect("db lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            cgear_core::ProjectionStore::upsert_provider_session(
                tx,
                &cgear_core::ProviderSessionRecord {
                    session_id: session_id.clone(),
                    thread_id: thread_id.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: Some("pt-missing".to_owned()),
                    status: "running".to_owned(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(ModelSelection {
                        instance_id: ProviderInstanceId::new("inst-a"),
                        model: "mock-model".to_owned(),
                        options: Vec::new(),
                    }),
                    cwd: Some("/tmp/missing-session-secret".to_owned()),
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    closed_at: None,
                },
            )?;
            Ok(())
        })
        .expect("upsert provider session");
    }

    let req_id = cgear_contracts::RequestId::generate();
    orch.ingest_provider_event(cgear_contracts::ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id,
        request_id: req_id.clone(),
        native_request_id: Some("native-missing".to_owned()),
        kind: cgear_contracts::RuntimeRequestKind::UserInput,
        prompt: Some("Secret".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: vec![cgear_contracts::UserInputQuestion {
            id: "token".to_owned(),
            header: "Token".to_owned(),
            question: "Token?".to_owned(),
            options: Vec::new(),
            allow_custom_answer: Some(true),
            multi_select: false,
            is_secret: Some(true),
        }],
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("open request");

    let receipt = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: req_id.clone(),
            decision: None,
            feedback: None,
            answers: Some(serde_json::json!({ "token": "must-not-linger" })),
            answered_by: Actor::User,
        })
        .await
        .expect("respond");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        let has_failure = detail.items.iter().any(|item| matches!(item, TurnItem::Error { .. }));
        if has_failure {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for RespondRuntimeRequest delivery failure"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    assert_eq!(
        orch.pending_secret_answer_count(),
        0,
        "missing session path must discard secret answers immediately"
    );
    assert!(orch.take_secret_answers(&req_id).is_none());
    worker.shutdown().await;
}

#[tokio::test]
async fn missing_in_memory_secret_fails_without_sending_redacted_sentinel() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    registry.register(adapter.clone(), "Mock A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a", "Expired Secret").await;
    let run_id = send_message(&orch, &thread_id, "Ask secret", None).await;

    // Wait for EffectWorker to open the live provider session.
    let session_id = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let sid = {
                let db = orch.db().lock().expect("db lock");
                cgear_core::ProjectionStore::get_active_provider_session(db.connection(), &thread_id)
                    .expect("get session")
                    .map(|s| s.session_id)
            };
            if let Some(id) = sid {
                break id;
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting for session");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let _ = session_id;

    let req_id = cgear_contracts::RequestId::generate();
    orch.ingest_provider_event(cgear_contracts::ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id,
        request_id: req_id.clone(),
        native_request_id: Some("native-expired".to_owned()),
        kind: cgear_contracts::RuntimeRequestKind::UserInput,
        prompt: Some("Secret".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: vec![
            cgear_contracts::UserInputQuestion {
                id: "user".to_owned(),
                header: "User".to_owned(),
                question: "Username?".to_owned(),
                options: Vec::new(),
                allow_custom_answer: Some(true),
                multi_select: false,
                is_secret: Some(false),
            },
            cgear_contracts::UserInputQuestion {
                id: "token".to_owned(),
                header: "Token".to_owned(),
                question: "Token?".to_owned(),
                options: Vec::new(),
                allow_custom_answer: Some(true),
                multi_select: false,
                is_secret: Some(true),
            },
        ],
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("open request");

    // Respond, then simulate an expired/evicted in-memory secret before EffectWorker consumes it.
    let receipt = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: req_id.clone(),
            decision: None,
            feedback: None,
            answers: Some(serde_json::json!({ "user": "alice", "token": "real-secret" })),
            answered_by: Actor::User,
        })
        .await
        .expect("respond");
    assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);
    let _ = orch.take_secret_answers(&req_id);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let err_msg = loop {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        if let Some(msg) = detail.items.iter().find_map(|item| match item {
            TurnItem::Error { message, .. } => Some(message.clone()),
            _ => None,
        }) {
            break msg;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for missing-secret delivery failure"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    assert!(
        err_msg.contains("expired or is unavailable") && err_msg.contains("re-enter"),
        "expected re-entry error message, got: {err_msg}"
    );
    let (_, _, responded) = adapter.snapshot();
    assert!(
        responded.is_empty(),
        "provider must never receive [REDACTED] sentinel when secret is unavailable: {responded:?}"
    );
    worker.shutdown().await;
}
