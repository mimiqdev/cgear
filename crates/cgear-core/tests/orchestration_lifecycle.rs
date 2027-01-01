use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, ApprovalDecision, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource,
    DelegatedTaskWorkState, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequestKind, SessionId, ShellStreamMessage, ThreadId,
    ThreadRelationship, ThreadStatus, ThreadStreamMessage, ToolCallStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, McpEnvInjection, McpSessionFactory,
    Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService,
};
use serde_json::json;
use tokio::sync::mpsc::UnboundedSender;

fn test_capabilities(supports_steering: bool) -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: false,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: supports_steering,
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

#[derive(Default)]
struct MockState {
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
    started_turns: Vec<ProviderStartTurnInput>,
    steered_turns: Vec<ProviderSteerTurnInput>,
    interrupted_turns: Vec<ProviderInterruptTurnInput>,
    responses: Vec<ProviderRespondRequestInput>,
    opened_env: Vec<BTreeMap<String, String>>,
    open_approval_for_prompt: Option<String>,
    opened_request_id: Option<RequestId>,
    emit_text_and_settle: bool,
    emit_tool_between_deltas: bool,
}

#[derive(Clone)]
struct MockProviderAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<MockState>>,
    supports_steering: bool,
}

impl MockProviderAdapter {
    fn new(instance_id: &str) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            state: Arc::new(Mutex::new(MockState {
                emit_text_and_settle: true,
                ..Default::default()
            })),
            supports_steering: true,
        }
    }

    fn with_approval_gate(self, prompt_substring: &str, request_id: RequestId) -> Self {
        {
            let mut st = self.state.lock().unwrap();
            st.open_approval_for_prompt = Some(prompt_substring.to_owned());
            st.opened_request_id = Some(request_id);
        }
        self
    }

    fn with_tool_boundary(self) -> Self {
        self.state.lock().unwrap().emit_tool_between_deltas = true;
        self
    }
}

#[async_trait]
impl ProviderAdapter for MockProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        test_capabilities(self.supports_steering)
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut st = self.state.lock().unwrap();
        st.opened_env.push(input.runtime_policy.env.clone());
        st.senders.insert(input.session_id.clone(), events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("native_{}", input.thread_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let (tx, should_gate, req_id, emit_and_settle, emit_tool) = {
            let mut st = self.state.lock().unwrap();
            st.started_turns.push(input.clone());
            let tx = st.senders.get(&input.session_id).cloned();
            let gate = st
                .open_approval_for_prompt
                .as_deref()
                .is_some_and(|needle| input.message.text.contains(needle));
            (
                tx,
                gate,
                st.opened_request_id.clone(),
                st.emit_text_and_settle,
                st.emit_tool_between_deltas,
            )
        };

        let Some(tx) = tx else {
            return Err(ProviderAdapterError::SessionClosed("missing sender".into()));
        };

        let _ = tx.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: Some(format!("nt_{}", input.run_id)),
            started_at: IsoDateTime::now(),
        });

        if should_gate {
            let _ = tx.send(ProviderEvent::RuntimeRequestOpened {
                thread_id: input.thread_id,
                run_id: input.run_id,
                request_id: req_id.unwrap_or_else(RequestId::generate),
                native_request_id: Some("native_req_1".to_owned()),
                kind: RuntimeRequestKind::Command,
                prompt: Some("Run rm -rf?".to_owned()),
                reason: Some("approval-required gate".to_owned()),
                tool_name: Some("bash".to_owned()),
                input: Some(json!({ "command": "echo hi" })),
                questions: Vec::new(),
                created_at: IsoDateTime::now(),
            });
            return Ok(());
        }

        if emit_and_settle {
            let item_id = TurnItemId::generate();
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: item_id.clone(),
                delta: "Hello ".to_owned(),
            });
            let second_item_id = if emit_tool {
                let tool_id = TurnItemId::generate();
                let _ = tx.send(ProviderEvent::ToolCallStarted {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    item_id: tool_id.clone(),
                    native_item_id: None,
                    tool_name: "read_file".to_owned(),
                    input: json!({"path": "README.md"}),
                    started_at: IsoDateTime::now(),
                });
                let _ = tx.send(ProviderEvent::ToolCallCompleted {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    item_id: tool_id,
                    output: Some(json!({"ok": true})),
                    exit_code: Some(0),
                    status: ToolCallStatus::Completed,
                    completed_at: IsoDateTime::now(),
                });
                TurnItemId::generate()
            } else {
                item_id
            };
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: second_item_id,
                delta: "world!".to_owned(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("Hello world!".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            });
        }

        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().steered_turns.push(input);
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().interrupted_turns.push(input);
        Ok(())
    }

    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().responses.push(input);
        Ok(())
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().senders.remove(session_id);
        Ok(())
    }
}

#[derive(Default)]
struct RecordingMcpFactory {
    prepared: Mutex<Vec<RunId>>,
    revoked: Mutex<Vec<RunId>>,
}

#[async_trait]
impl McpSessionFactory for RecordingMcpFactory {
    async fn prepare_run(
        &self,
        _thread_id: &ThreadId,
        run_id: &RunId,
    ) -> anyhow::Result<McpEnvInjection> {
        self.prepared.lock().unwrap().push(run_id.clone());
        let mut env = BTreeMap::new();
        env.insert("CGEAR_MCP_TOKEN".to_owned(), format!("tok_{run_id}"));
        Ok(McpEnvInjection { env })
    }

    async fn revoke_run(&self, run_id: &RunId) {
        self.revoked.lock().unwrap().push(run_id.clone());
    }
}

fn mock_model(instance_id: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) {
    let start = tokio::time::Instant::now();
    while start.elapsed() < timeout {
        if pred() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("condition not met within {timeout:?}");
}

#[tokio::test]
async fn end_to_end_turn_streams_snapshots_deltas_and_mcp_env() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let adapter = Arc::new(MockProviderAdapter::new("prov_mock").with_tool_boundary());
    let mcp_factory = Arc::new(RecordingMcpFactory::default());
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    registry.set_mcp_session_factory(mcp_factory.clone());

    let worker = EffectWorker::start(orch.clone(), registry);

    let mut shell_sub = orch.subscribe_shell(None).unwrap();
    match shell_sub.recv().await.unwrap() {
        ShellStreamMessage::Snapshot {
            projects, threads, ..
        } => {
            assert!(projects.is_empty());
            assert!(threads.is_empty());
        }
        other => panic!("expected Snapshot, got {other:?}"),
    }

    // Two projects may share the same workspace_root with distinct ProjectIds.
    let p1 = ProjectId::generate();
    let p2 = ProjectId::generate();
    for (pid, title) in [(&p1, "Repo A"), (&p2, "Repo B")] {
        let receipt = orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: pid.clone(),
                title: title.to_owned(),
                workspace_root: "/tmp/shared-dir".to_owned(),
                default_model_selection: Some(mock_model("prov_mock")),
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    }

    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(p1.clone()),
            title: "Hello".to_owned(),
            model_selection: mock_model("prov_mock"),
            runtime_mode: RuntimeMode::ApprovalRequired,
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
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let mut thread_sub = orch.subscribe_thread(&thread_id, None).unwrap().unwrap();
    match thread_sub.recv().await.unwrap() {
        ThreadStreamMessage::Snapshot { detail, .. } => {
            assert_eq!(detail.thread.id, thread_id);
        }
        other => panic!("expected thread Snapshot, got {other:?}"),
    }

    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "Say hello".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == run_id && r.status == RunStatus::Completed)
    })
    .await;

    // Drain thread stream and confirm ephemeral TextDelta + Synchronized/updates arrived.
    let mut saw_delta = false;
    let mut saw_completed_run = false;
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(50), thread_sub.recv()).await
    {
        match msg {
            ThreadStreamMessage::TextDelta { delta, .. } => {
                if delta.contains("Hello") || delta.contains("world") {
                    saw_delta = true;
                }
            }
            ThreadStreamMessage::RunUpdated { run, .. } if run.status == RunStatus::Completed => {
                saw_completed_run = true;
            }
            _ => {}
        }
    }
    assert!(saw_delta, "expected live ephemeral TextDelta on ThreadStream");
    assert!(saw_completed_run, "expected RunUpdated(completed) on ThreadStream");

    // Verify shell stream emitted project + thread upserts.
    let mut project_upserts = 0;
    let mut saw_thread_upsert = false;
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(50), shell_sub.recv()).await
    {
        match msg {
            ShellStreamMessage::ProjectUpserted { .. } => project_upserts += 1,
            ShellStreamMessage::ThreadUpserted { thread, .. } if thread.id == thread_id => {
                saw_thread_upsert = true;
            }
            _ => {}
        }
    }
    assert_eq!(project_upserts, 2);
    assert!(saw_thread_upsert);

    // Verify assistant text blocks closed cleanly around the tool boundary and tool item recorded.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.status, ThreadStatus::Idle);
    assert!(detail.items.iter().any(|i| matches!(
        i,
        TurnItem::AssistantMessage { text, streaming: false, .. } if text == "Hello "
    )));
    assert!(detail.items.iter().any(|i| matches!(
        i,
        TurnItem::AssistantMessage { text, streaming: false, .. } if text == "world!"
    )));
    assert!(detail.items.iter().any(|i| matches!(
        i,
        TurnItem::ToolCall { tool_name, status: ToolCallStatus::Completed, .. } if tool_name == "read_file"
    )));

    // Verify MCP session factory injected env and revoked on completion.
    {
        let st = adapter.state.lock().unwrap();
        assert_eq!(
            st.opened_env[0].get("CGEAR_MCP_TOKEN").map(String::as_str),
            Some(format!("tok_{run_id}").as_str())
        );
    }
    assert_eq!(*mcp_factory.prepared.lock().unwrap(), vec![run_id.clone()]);
    wait_until(Duration::from_secs(2), || {
        mcp_factory.revoked.lock().unwrap().contains(&run_id)
    })
    .await;

    worker.shutdown().await;
}

#[tokio::test]
async fn idempotent_command_and_single_approval_consumption() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let req_id = RequestId::generate();
    let adapter = Arc::new(
        MockProviderAdapter::new("prov_mock").with_approval_gate("GATE", req_id.clone()),
    );
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = ProjectId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "P".to_owned(),
        workspace_root: "/tmp/p".to_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();

    let thread_id = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        project_id: Some(project_id),
        title: "T".to_owned(),
        model_selection: mock_model("prov_mock"),
        runtime_mode: RuntimeMode::ApprovalRequired,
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
    .unwrap();

    // Idempotent RunSendMessage with same command_id must not duplicate runs.
    let send_cmd_id = CommandId::generate();
    let run_id = RunId::generate();
    let send_cmd = OrchestrationCommand::RunSendMessage {
        command_id: send_cmd_id.clone(),
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        text: "please GATE this".to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    };
    let r1 = orch.dispatch(send_cmd.clone()).await.unwrap();
    let r2 = orch.dispatch(send_cmd).await.unwrap();
    assert_eq!(r1.status, CommandReceiptStatus::Accepted);
    assert_eq!(r1.result_sequence, r2.result_sequence);
    assert_eq!(
        orch.get_thread_detail(&thread_id).unwrap().unwrap().runs.len(),
        1
    );

    // Wait for mock adapter to open the RuntimeRequest.
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .pending_requests
            .iter()
            .any(|r| r.id == req_id && r.status == RequestStatus::Pending)
    })
    .await;

    // Fire two concurrent approvals from two different clients.
    let orch_a = orch.clone();
    let orch_b = orch.clone();
    let tid_a = thread_id.clone();
    let tid_b = thread_id.clone();
    let rid_a = req_id.clone();
    let rid_b = req_id.clone();
    let (res_a, res_b) = tokio::join!(
        orch_a.dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: tid_a,
            request_id: rid_a,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
            answered_by: Actor::User,
        }),
        orch_b.dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: tid_b,
            request_id: rid_b,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
            answered_by: Actor::User,
        })
    );

    let statuses = [res_a.unwrap().status, res_b.unwrap().status];
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == CommandReceiptStatus::Accepted)
            .count(),
        1,
        "exactly one concurrent approval should be accepted: {statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == CommandReceiptStatus::Rejected)
            .count(),
        1,
        "the second concurrent approval must be rejected: {statuses:?}"
    );

    wait_until(Duration::from_secs(2), || {
        !adapter.state.lock().unwrap().responses.is_empty()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(adapter.state.lock().unwrap().responses.len(), 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn delegation_wakes_parent_and_startup_recovery_marks_interrupted() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::Auto,
            ..Default::default()
        },
    );
    let adapter = Arc::new(MockProviderAdapter::new("prov_mock"));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = ProjectId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "Deleg".to_owned(),
        workspace_root: "/tmp/deleg".to_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();

    // Request FullAccess; host ceiling Auto must narrow it.
    let parent_thread_id = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: parent_thread_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Parent".to_owned(),
        model_selection: mock_model("prov_mock"),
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
    .unwrap();
    assert_eq!(
        orch.get_thread_shell(&parent_thread_id)
            .unwrap()
            .unwrap()
            .runtime_mode,
        RuntimeMode::Auto
    );

    let parent_run_id = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: parent_thread_id.clone(),
        run_id: parent_run_id.clone(),
        text: "Start parent".to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    })
    .await
    .unwrap();

    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&parent_thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == parent_run_id && r.status == RunStatus::Completed)
    })
    .await;

    // Create delegated task twice with the same client_request_id — must deduplicate.
    let (task1, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            title: "Child job".to_owned(),
            task: "Do work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: mock_model("prov_mock"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-once".to_owned()),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();
    let (task2, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            title: "Child job".to_owned(),
            task: "Do work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: mock_model("prov_mock"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-once".to_owned()),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();
    assert_eq!(task1.task_id, task2.task_id);
    assert_eq!(task1.runtime_mode, RuntimeMode::Auto);

    // Wait for child to finish and NotificationMailbox to wake parent with a second run.
    wait_until(Duration::from_secs(3), || {
        let task = orch.get_delegated_task(&task1.task_id).unwrap().unwrap();
        let parent_runs = orch
            .get_thread_detail(&parent_thread_id)
            .unwrap()
            .unwrap()
            .runs;
        task.status == RunStatus::Completed
            && task.work_state == DelegatedTaskWorkState::Completed
            && parent_runs.len() >= 2
            && parent_runs[1].status == RunStatus::Completed
    })
    .await;

    let delivered = orch
        .mark_delegated_task_delivered(&task1.task_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(delivered.work_state, DelegatedTaskWorkState::Completed);

    // Shut down worker, create a queued run left behind on disk/DB, then verify recover_on_startup().
    worker.shutdown().await;

    let stuck_run_id = RunId::generate();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: parent_thread_id.clone(),
        run_id: stuck_run_id.clone(),
        text: "stuck before restart".to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    })
    .await
    .unwrap();

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .unwrap();
    assert_eq!(summary.continued_threads, 0);
    assert!(summary.settled_effects >= 1);
    let detail = orch.get_thread_detail(&parent_thread_id).unwrap().unwrap();
    let stuck_run = detail.runs.iter().find(|r| r.id == stuck_run_id).unwrap();
    assert_eq!(stuck_run.status, RunStatus::Queued);
    assert!(detail.thread.queue_held);
    assert!(detail.thread.active_run_id.is_none());
    assert_eq!(detail.thread.status, ThreadStatus::Interrupted);
    let unsettled: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection().query_row(
            "SELECT COUNT(*) FROM effect_outbox
             WHERE status IN ('pending', 'running')
               AND effect_type IN ('startTurn', 'steerTurn', 'interruptTurn', 'respondRuntimeRequest', 'closeSession')",
            [], |row| row.get(0),
        ).unwrap()
    };
    assert_eq!(unsettled, 0);

    // Verify get_or_init_environment_meta works idempotently.
    let meta1 = orch.get_or_init_environment_meta().unwrap();
    let meta2 = orch.get_or_init_environment_meta().unwrap();
    assert_eq!(meta1.environment_id, meta2.environment_id);

    // Ensure ProjectionStore reads clean state.
    let snap = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_shell_snapshot(db.connection()).unwrap()
    };
    assert_eq!(snap.projects.len(), 1);
    assert_eq!(snap.threads.len(), 2);
}


#[tokio::test]
async fn thread_update_pin_fork_and_run_attachments() {
    let db = Database::open_in_memory().unwrap();
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let adapter = Arc::new(MockProviderAdapter::new("prov_mock"));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = ProjectId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "Fork project".to_owned(),
        workspace_root: "/tmp/fork-project".to_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();

    let thread_id = ThreadId::generate();
    let create = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Original".to_owned(),
            model_selection: mock_model("prov_mock"),
            runtime_mode: RuntimeMode::Auto,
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
        .unwrap();
    assert_eq!(create.status, CommandReceiptStatus::Accepted);

    // Rename + pin, then unpin through ThreadUpdate.
    let rename_pin = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            title: Some("Renamed".to_owned()),
            pinned: Some(true),
            model_selection: None,
            runtime_mode: None,
            interaction_mode: None,
        })
        .await
        .unwrap();
    assert_eq!(rename_pin.status, CommandReceiptStatus::Accepted);
    let pinned_shell = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert_eq!(pinned_shell.title, "Renamed");
    assert!(pinned_shell.pinned_at.is_some());

    // Pinning an already-pinned thread preserves its original timestamp.
    let first_pinned_at = pinned_shell.pinned_at.clone();
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: Some(true),
        model_selection: None,
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();
    assert_eq!(
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .pinned_at,
        first_pinned_at
    );

    let unpin = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            title: None,
            pinned: Some(false),
            model_selection: None,
            runtime_mode: None,
            interaction_mode: None,
        })
        .await
        .unwrap();
    assert_eq!(unpin.status, CommandReceiptStatus::Accepted);
    assert!(orch
        .get_thread_shell(&thread_id)
        .unwrap()
        .unwrap()
        .pinned_at
        .is_none());

    // Run 1 carries an attachment; Run 2 has none.
    let attachment = ChatAttachment {
        id: "att_1".to_owned(),
        name: "photo.png".to_owned(),
        mime_type: "image/png".to_owned(),
        data_base64: Some("aGVsbG8=".to_owned()),
        file_path: None,
        size_bytes: Some(5),
    };
    let run1 = RunId::generate();
    let send1 = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run1.clone(),
            text: "first message".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: vec![attachment.clone()],
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(send1.status, CommandReceiptStatus::Accepted);
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|run| run.id == run1 && run.status == RunStatus::Completed)
    })
    .await;

    let run2 = RunId::generate();
    let send2 = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run2.clone(),
            text: "second message".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(send2.status, CommandReceiptStatus::Accepted);
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|run| run.id == run2 && run.status == RunStatus::Completed)
    })
    .await;

    // Attachments reached the provider adapter for run 1 only.
    {
        let started = adapter.state.lock().unwrap().started_turns.clone();
        let first = started
            .iter()
            .find(|input| input.run_id == run1)
            .expect("run1 started turn");
        assert_eq!(first.attachments, vec![attachment.clone()]);
        let second = started
            .iter()
            .find(|input| input.run_id == run2)
            .expect("run2 started turn");
        assert!(second.attachments.is_empty());
    }

    // Attachments persisted on the run record and user message item.
    let source_detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let run1_record = source_detail
        .runs
        .iter()
        .find(|run| run.id == run1)
        .expect("run1 record");
    assert_eq!(run1_record.attachments, vec![attachment.clone()]);
    let run1_message = source_detail
        .items
        .iter()
        .find_map(|item| match item {
            TurnItem::UserMessage {
                run_id: Some(rid),
                text,
                attachments,
                ..
            } if rid == &run1 => Some((text.clone(), attachments.clone())),
            _ => None,
        })
        .expect("run1 user message");
    assert_eq!(run1_message.0, "first message");
    assert_eq!(run1_message.1, vec![attachment.clone()]);
    assert_eq!(source_detail.items.len(), 4);

    // Fork through run 1: copies only run 1 history with fresh item IDs and lineage.
    let fork_thread_id = ThreadId::generate();
    let fork = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: thread_id.clone(),
            new_thread_id: fork_thread_id.clone(),
            up_to_run_id: Some(run1.clone()),
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .unwrap();
    assert_eq!(fork.status, CommandReceiptStatus::Accepted);

    let fork_detail = orch.get_thread_detail(&fork_thread_id).unwrap().unwrap();
    assert_eq!(fork_detail.thread.title, "Renamed (fork)");
    assert_eq!(
        fork_detail.thread.lineage.parent_thread_id.as_ref(),
        Some(&thread_id)
    );
    assert_eq!(
        fork_detail.thread.lineage.relationship_to_parent,
        Some(ThreadRelationship::Fork)
    );
    assert_eq!(fork_detail.thread.lineage.root_thread_id, thread_id);
    assert_eq!(
        fork_detail.thread.forked_from_thread_id.as_ref(),
        Some(&thread_id)
    );
    assert_eq!(fork_detail.thread.forked_from_run_id.as_ref(), Some(&run1));
    assert_eq!(fork_detail.thread.item_count, 2);
    assert_eq!(fork_detail.items.len(), 2);
    assert_eq!(fork_detail.runs.len(), 1);
    assert_ne!(fork_detail.runs[0].id, run1);
    assert_eq!(fork_detail.runs[0].status, RunStatus::Completed);
    assert_eq!(fork_detail.runs[0].ordinal, 1);
    assert!(fork_detail.thread.active_provider_thread_id.is_none());
    assert!(fork_detail.thread.active_run_id.is_none());
    assert_eq!(
        fork_detail.thread.latest_run_id.as_ref(),
        Some(&fork_detail.runs[0].id)
    );
    assert_eq!(fork_detail.thread.status, ThreadStatus::Idle);

    let source_item_ids: Vec<&TurnItemId> = source_detail
        .items
        .iter()
        .map(|item| match item {
            TurnItem::UserMessage { id, .. }
            | TurnItem::AssistantMessage { id, .. }
            | TurnItem::Reasoning { id, .. }
            | TurnItem::ToolCall { id, .. }
            | TurnItem::RuntimeRequest { id, .. }
            | TurnItem::Error { id, .. }
            | TurnItem::SystemNote { id, .. }
            | TurnItem::SecretRequest { id, .. } => id,
        })
        .collect();
    for item in &fork_detail.items {
        let (item_thread_id, item_id) = match item {
            TurnItem::UserMessage { id, thread_id, .. }
            | TurnItem::AssistantMessage { id, thread_id, .. }
            | TurnItem::Reasoning { id, thread_id, .. }
            | TurnItem::ToolCall { id, thread_id, .. }
            | TurnItem::RuntimeRequest { id, thread_id, .. }
            | TurnItem::Error { id, thread_id, .. }
            | TurnItem::SystemNote { id, thread_id, .. }
            | TurnItem::SecretRequest { id, thread_id, .. } => (thread_id, id),
        };
        assert_eq!(item_thread_id, &fork_thread_id);
        assert!(!source_item_ids.contains(&item_id));
    }
    assert!(fork_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage { text, attachments, .. }
            if text == "first message" && attachments.len() == 1 && attachments[0] == attachment
    )));
    assert!(fork_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::AssistantMessage { text, .. } if text == "Hello world!"
    )));
    assert!(!fork_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage { text, .. } if text == "second message"
    )));

    worker.shutdown().await;
}
