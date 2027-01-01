use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderOpenSessionOutput, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, SessionId, ThreadId, TurnItemId, WorkspaceMode, WorktreeBranch,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
};
use tokio::sync::mpsc::UnboundedSender;

fn mock_model(instance: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

#[derive(Default)]
struct RecordingState {
    opened_cwds: Vec<Option<String>>,
    senders: std::collections::HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

#[derive(Clone)]
struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<RecordingState>>,
}

#[async_trait]
impl ProviderAdapter for RecordingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: false,
            },
            turns: ProviderTurnCapabilities {
                supports_interrupt: true,
                supports_active_steering: false,
                steering_applied_ack: false,
                supports_queued_messages: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: false,
                emits_tool_completed: false,
                supports_mcp_tools: true,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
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

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock Model".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut guard = self.state.lock().unwrap();
        guard.opened_cwds.push(input.runtime_policy.cwd);
        guard.senders.insert(input.session_id.clone(), events);
        Ok(ProviderOpenSessionOutput::created(format!(
            "native_{}",
            input.thread_id
        )))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let tx = self
            .state
            .lock()
            .unwrap()
            .senders
            .get(&input.session_id)
            .cloned()
            .expect("missing session sender");
        let _ = tx.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: Some(format!("nt_{}", input.run_id)),
            started_at: IsoDateTime::now(),
        });
        let _ = tx.send(ProviderEvent::TextDelta {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            item_id: TurnItemId::generate(),
            delta: "Hello from standalone thread".to_owned(),
        });
        let _ = tx.send(ProviderEvent::TurnSettled {
            thread_id: input.thread_id,
            run_id: input.run_id,
            native_turn_id: None,
            summary: Some("Hello from standalone thread".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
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

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

fn create_standalone_cmd(
    thread_id: ThreadId,
    workspace_mode: Option<WorkspaceMode>,
    worktree_base_ref: Option<String>,
    worktree_branch: Option<WorktreeBranch>,
    worktree_repositories: Vec<String>,
) -> OrchestrationCommand {
    OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id,
        project_id: None,
        title: "Standalone chat".to_owned(),
        model_selection: mock_model("prov_mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref,
        worktree_branch,
        worktree_pull_request: None,
        worktree_repositories,
        workspace_mode,
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    }
}

#[test]
fn thread_create_serde_omits_and_accepts_null_project_id() {
    let cmd = create_standalone_cmd(ThreadId::new("th_serde"), None, None, None, Vec::new());
    let value = serde_json::to_value(&cmd).expect("serialize");
    assert!(
        value.get("projectId").is_none(),
        "None projectId should be omitted: {value}"
    );

    let mut with_null = value.clone();
    with_null["projectId"] = serde_json::Value::Null;
    let decoded_null: OrchestrationCommand =
        serde_json::from_value(with_null).expect("deserialize null");
    match decoded_null {
        OrchestrationCommand::ThreadCreate { project_id, .. } => assert_eq!(project_id, None),
        other => panic!("unexpected command: {other:?}"),
    }

    let decoded_missing: OrchestrationCommand =
        serde_json::from_value(value).expect("deserialize missing");
    match decoded_missing {
        OrchestrationCommand::ThreadCreate { project_id, .. } => assert_eq!(project_id, None),
        other => panic!("unexpected command: {other:?}"),
    }

    let mut with_project = serde_json::to_value(&cmd).expect("serialize");
    with_project["projectId"] = serde_json::Value::String("proj_1".to_owned());
    let decoded_some: OrchestrationCommand =
        serde_json::from_value(with_project).expect("deserialize some");
    match decoded_some {
        OrchestrationCommand::ThreadCreate { project_id, .. } => {
            assert_eq!(project_id, Some(ProjectId::new("proj_1")));
        }
        other => panic!("unexpected command: {other:?}"),
    }
}

#[tokio::test]
async fn standalone_thread_create_rejects_worktree_and_runs_with_isolated_cwd_and_forks() {
    let tmp = std::env::temp_dir().join(format!("cgear-standalone-test-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::create_dir_all(&tmp);
    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.join("topic-cwd"));

    let state = Arc::new(Mutex::new(RecordingState::default()));
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(RecordingAdapter {
            instance_id: ProviderInstanceId::new("prov_mock"),
            state: state.clone(),
        }),
        "Mock",
        true,
    );
    let worker = EffectWorker::start(orch.clone(), registry);

    // 1. Reject worktree / isolated workspace options without a project.
    for (label, cmd) in [
        (
            "worktree mode",
            create_standalone_cmd(
                ThreadId::generate(),
                Some(WorkspaceMode::Worktree),
                None,
                None,
                Vec::new(),
            ),
        ),
        (
            "base ref",
            create_standalone_cmd(
                ThreadId::generate(),
                None,
                Some("refs/heads/main".to_owned()),
                None,
                Vec::new(),
            ),
        ),
        (
            "branch",
            create_standalone_cmd(
                ThreadId::generate(),
                None,
                None,
                Some(WorktreeBranch::New {
                    name: "feat/no-proj".to_owned(),
                }),
                Vec::new(),
            ),
        ),
        (
            "repositories",
            create_standalone_cmd(
                ThreadId::generate(),
                None,
                None,
                None,
                vec!["subrepo".to_owned()],
            ),
        ),
    ] {
        let receipt = orch.dispatch(cmd).await.expect("dispatch");
        assert_eq!(
            receipt.status,
            CommandReceiptStatus::Rejected,
            "{label} should be rejected"
        );
        assert!(
            receipt
                .error
                .as_deref()
                .is_some_and(|err| err.contains("requires a project")),
            "{label} unexpected error: {:?}",
            receipt.error
        );
    }

    // 2. Create standalone thread with 0 projects in the DB (even if client passes WorkspaceMode::Shared).
    let standalone_id = ThreadId::generate();
    let create_receipt = orch
        .dispatch(create_standalone_cmd(
            standalone_id.clone(),
            Some(WorkspaceMode::Shared),
            None,
            None,
            Vec::new(),
        ))
        .await
        .expect("create standalone");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted);
    let shell = orch
        .get_thread_shell(&standalone_id)
        .expect("get shell")
        .expect("shell exists");
    assert_eq!(shell.project_id, None);
    assert_eq!(shell.workspace, None);

    // 3. Send a message and verify provider opens in standalone_runtime_cwd with no checkpoints.
    let run_id = RunId::generate();
    let send_receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: standalone_id.clone(),
            run_id: run_id.clone(),
            text: "Hello without project".to_owned(),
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
        .expect("send message");
    assert_eq!(send_receipt.status, CommandReceiptStatus::Accepted);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let detail = orch
            .get_thread_detail(&standalone_id)
            .expect("detail")
            .expect("exists");
        if detail
            .runs
            .iter()
            .any(|r| r.id == run_id && r.status == RunStatus::Completed)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "standalone run timed out"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let expected_cwd = orch
        .standalone_runtime_cwd(&standalone_id)
        .to_string_lossy()
        .into_owned();
    let opened = state.lock().unwrap().opened_cwds.clone();
    assert_eq!(opened, vec![Some(expected_cwd.clone())]);
    assert!(std::path::Path::new(&expected_cwd).is_dir());
    assert!(orch.overlaps_topic_cwd_root(&expected_cwd));
    {
        let db = orch.db().lock().unwrap();
        assert!(ProjectionStore::list_projects(db.connection(), true)
            .unwrap()
            .is_empty());
        assert!(!ProjectionStore::has_any_checkpoint(db.connection(), &standalone_id).unwrap());
    }

    // 4. Full fork and side chat both work cleanly on a standalone project-free thread.
    let fork_id = ThreadId::generate();
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: standalone_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: Some(run_id.clone()),
            title: Some("Standalone fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted);
    let fork_shell = orch.get_thread_shell(&fork_id).unwrap().unwrap();
    assert_eq!(fork_shell.project_id, None);
    assert_eq!(fork_shell.workspace, None);
    assert_eq!(fork_shell.forked_from_thread_id, Some(standalone_id.clone()));

    let side_id = ThreadId::generate();
    let side_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: standalone_id.clone(),
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: None,
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("side chat");
    assert_eq!(side_receipt.status, CommandReceiptStatus::Accepted);
    let side_shell = orch.get_thread_shell(&side_id).unwrap().unwrap();
    assert_eq!(side_shell.project_id, None);
    assert_eq!(side_shell.workspace, None);
    assert!(side_shell.side_chat);

    worker.shutdown().await;
    let _ = std::fs::remove_dir_all(&tmp);
}
