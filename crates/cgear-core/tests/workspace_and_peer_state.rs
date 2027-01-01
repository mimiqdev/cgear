use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CheckpointRollbackSafety, CheckpointStatus, CommandId, CommandReceiptStatus,
    CreationSource, DelegatedTaskId, EnvironmentId, HandoffId, HandoffTransferPayload,
    InteractionMode, IsoDateTime, LinkOrigin, ModelSelection, OrchestrationCommand, PeerLinkId,
    PeerLinkRecord, ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RemoteDelegationRecord, RequestId, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequestKind, SessionId, ThreadHandoffMode,
    ThreadHandoffStatus, ThreadId, ThreadStatus, TurnItem, TurnItemId, WorkspaceBackend,
    WorkspaceBackendError, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};
use cgear_core::{
    CheckpointEngine, Database, EffectWorker, Orchestrator, OrchestratorConfig, PeerStore,
    ProjectionStore, ProviderRegistry,
};
use tokio::sync::mpsc::UnboundedSender;

fn test_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: false,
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
            streams_reasoning: false,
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
struct RecordingProviderState {
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
    opened_cwds: Vec<Option<String>>,
    opened_cargo_targets: Vec<Option<String>>,
    started_cwds: Vec<Option<String>>,
    started_runs: Vec<(ThreadId, RunId)>,
    auto_settle: bool,
    rewinds: Vec<cgear_contracts::ProviderCheckpointRewind>,
}

#[derive(Clone)]
struct RecordingProvider {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<RecordingProviderState>>,
}

impl RecordingProvider {
    fn new(id: &str, auto_settle: bool) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(id),
            state: Arc::new(Mutex::new(RecordingProviderState {
                auto_settle,
                ..Default::default()
            })),
        }
    }
}

#[async_trait]
impl ProviderAdapter for RecordingProvider {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities { supports_checkpoint_rewind: true, ..test_capabilities() }
    }

    fn supports_checkpoint_rewind(&self) -> bool {
        true
    }

    async fn rewind_checkpoint(
        &self,
        input: cgear_contracts::ProviderCheckpointRewind,
    ) -> Result<(), cgear_contracts::ProviderRewindFailure> {
        self.state.lock().unwrap().rewinds.push(input);
        Ok(())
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
        st.opened_cwds.push(input.runtime_policy.cwd.clone());
        st.opened_cargo_targets
            .push(input.runtime_policy.env.get("CARGO_BUILD_TARGET_DIR").cloned());
        st.senders.insert(input.session_id.clone(), events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("native_{}", input.thread_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let (tx, auto_settle) = {
            let mut st = self.state.lock().unwrap();
            st.started_cwds.push(input.runtime_policy.cwd.clone());
            st.started_runs
                .push((input.thread_id.clone(), input.run_id.clone()));
            (st.senders.get(&input.session_id).cloned(), st.auto_settle)
        };
        if let Some(tx) = tx {
            let now = IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn_{}", input.run_id)),
                started_at: now.clone(),
            });
            if auto_settle {
                let _ = tx.send(ProviderEvent::TextDelta {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    item_id: TurnItemId::generate(),
                    delta: "done".to_owned(),
                });
                let _ = tx.send(ProviderEvent::TurnSettled {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    summary: Some("done".to_owned()),
                    usage: None,
                    completed_at: IsoDateTime::now(),
                });
            }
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
        self.state.lock().unwrap().senders.remove(session_id);
        Ok(())
    }
}

#[derive(Default)]
struct MockWorkspaceState {
    prepared: Vec<(String, ThreadId)>,
}

#[derive(Clone, Default)]
struct MockWorkspaceBackend {
    fetching: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
    state: Arc<Mutex<MockWorkspaceState>>,
}

#[async_trait]
impl WorkspaceBackend for MockWorkspaceBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::GitWorktree
    }

    async fn fetch_pull_request_base(
        &self,
        _repo_root: &str,
        selection: &cgear_contracts::WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        self.fetching.notify_one();
        self.resume.notified().await;
        Ok(selection.head_sha.clone())
    }

    async fn prepare_worktree(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.state
            .lock()
            .unwrap()
            .prepared
            .push((repo_root.to_owned(), thread_id.clone()));
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: format!("/tmp/worktrees/{thread_id}"),
            branch: Some(format!("mmq/{thread_id}")),
            base_commit: Some("abc1234".to_owned()),
            repositories: Vec::new(),
            layerfs: None,
        })
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Shared,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: path.to_owned(),
            branch: Some("main".to_owned()),
            base_commit: Some("abc1234".to_owned()),
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[derive(Default)]
struct MockCheckpointState {
    captures: Vec<(String, ThreadId, RunId)>,
    rollbacks: Vec<(String, String)>,
    fail_capture: bool,
    safety: Option<CheckpointRollbackSafety>,
}

#[derive(Clone, Default)]
struct MockCheckpointEngine {
    state: Arc<Mutex<MockCheckpointState>>,
    resume_rollback: Option<Arc<tokio::sync::Notify>>,
}

#[async_trait]
impl CheckpointEngine for MockCheckpointEngine {
    async fn capture(
        &self,
        root_path: &str,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> anyhow::Result<(String, String)> {
        let mut st = self.state.lock().unwrap();
        st.captures
            .push((root_path.to_owned(), thread_id.clone(), run_id.clone()));
        if st.fail_capture {
            anyhow::bail!("simulated git failure");
        }
        Ok((format!("refs/mmq/checkpoints/{run_id}"), format!("tree_{run_id}")))
    }

    async fn check_rollback_safety(
        &self,
        _root_path: &str,
        _git_ref: &str,
    ) -> anyhow::Result<CheckpointRollbackSafety> {
        let st = self.state.lock().unwrap();
        Ok(st.safety.clone().unwrap_or(CheckpointRollbackSafety {
            safe: true,
            reason: None,
            dirty_files: Vec::new(),
        }))
    }

    async fn rollback(&self, root_path: &str, git_ref: &str) -> anyhow::Result<()> {
        self.state
            .lock()
            .unwrap()
            .rollbacks
            .push((root_path.to_owned(), git_ref.to_owned()));
        if let Some(resume) = &self.resume_rollback {
            resume.notified().await;
        }
        Ok(())
    }
}

fn model_selection(instance_id: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn wait_until<F>(timeout: Duration, mut pred: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if pred() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("condition not met within {timeout:?}");
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().unwrap();
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "host-a".to_owned(),
            event_retention: 2_000,
        },
    )
}

async fn create_project(orch: &Orchestrator, id: &str, root: &str) -> ProjectId {
    let project_id = ProjectId::new(id);
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: id.to_owned(),
            workspace_root: root.to_owned(),
            default_model_selection: Some(model_selection("pi-mock")),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

#[tokio::test]
async fn worktree_thread_binds_workspace_and_passes_root_path_to_provider() {
    let orch = make_orchestrator();
    let ws = MockWorkspaceBackend::default();
    orch.set_workspace_backend(Arc::new(ws.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider.clone()), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_wt", "/repo/main").await;
    let thread_id = ThreadId::new("thr_wt");

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Worktree thread".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hello worktree".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let thread = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    let expected_root = format!("/tmp/worktrees/{thread_id}");
    assert_eq!(
        thread.workspace.as_ref().map(|w| w.root_path.as_str()),
        Some(expected_root.as_str())
    );
    assert_eq!(
        thread.workspace.as_ref().map(|w| w.mode),
        Some(WorkspaceMode::Worktree)
    );
    assert_eq!(ws.state.lock().unwrap().prepared.len(), 1);

    wait_until(Duration::from_secs(3), || {
        !provider.state.lock().unwrap().started_cwds.is_empty()
    })
    .await;

    let st = provider.state.lock().unwrap();
    assert_eq!(st.opened_cwds.first(), Some(&Some(expected_root.clone())));
    assert_eq!(st.started_cwds.first(), Some(&Some(expected_root)));

    // Also confirm DelegatedTaskCreate with isolation: Worktree gets its own checkout.
    drop(st);
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .is_some_and(|t| t.status == ThreadStatus::Idle)
    })
    .await;
    let parent_run_id = orch
        .get_thread_shell(&thread_id)
        .unwrap()
        .unwrap()
        .latest_run_id
        .unwrap();
    let child_thread_id = ThreadId::new("thr_child_wt");
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: thread_id,
            parent_run_id,
            child_thread_id: child_thread_id.clone(),
            child_run_id: RunId::generate(),
            title: "Child worktree".to_owned(),
            task: "work isolated".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req_wt_1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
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
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let child_thread = orch.get_thread_shell(&child_thread_id).unwrap().unwrap();
    let expected_child_root = format!("/tmp/worktrees/{child_thread_id}");
    assert_eq!(
        child_thread.workspace.as_ref().map(|w| w.root_path.as_str()),
        Some(expected_child_root.as_str())
    );
    wait_until(Duration::from_secs(3), || {
        provider
            .state
            .lock()
            .unwrap()
            .started_cwds
            .contains(&Some(expected_child_root.clone()))
    })
    .await;

    worker.shutdown().await;
}

fn shared_thread(project_id: ProjectId, thread_id: ThreadId) -> OrchestrationCommand {
    OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id,
        project_id: Some(project_id),
        title: "CP Thread".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    }
}

fn edit_file(thread_id: ThreadId, run_id: RunId) -> OrchestrationCommand {
    OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id,
        run_id,
        text: "edit file".to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running: false,
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    }
}

#[tokio::test]
async fn checkpoint_rollback_blocks_sibling_turn_in_shared_workspace() {
    let orch = make_orchestrator();
    let resume = Arc::new(tokio::sync::Notify::new());
    let engine = Arc::new(MockCheckpointEngine {
        resume_rollback: Some(resume.clone()),
        ..Default::default()
    });
    orch.set_checkpoint_engine(engine.clone());
    let registry = ProviderRegistry::new();
    registry.set_checkpoint_engine(engine.clone());
    registry.register(Arc::new(RecordingProvider::new("pi-mock", true)), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    let project = create_project(&orch, "shared", "/repo/shared").await;
    let thread = ThreadId::generate();
    let sibling = ThreadId::generate();
    for id in [&thread, &sibling] {
        orch.dispatch(shared_thread(project.clone(), id.clone())).await.unwrap();
    }
    let run = RunId::generate();
    orch.dispatch(edit_file(thread.clone(), run.clone())).await.unwrap();
    wait_until(Duration::from_secs(3), || {
        let detail = orch.get_thread_detail(&thread).unwrap().unwrap();
        detail.thread.active_run_id.is_none()
            && detail.checkpoints.iter().any(|cp| cp.status == CheckpointStatus::Captured)
    })
    .await;

    let rollback = orch.dispatch(OrchestrationCommand::CheckpointRollback {
        command_id: CommandId::generate(),
        thread_id: thread,
        run_id: run,
    });
    tokio::pin!(rollback);
    assert!(tokio::time::timeout(Duration::ZERO, &mut rollback).await.is_err());
    assert_eq!(engine.state.lock().unwrap().rollbacks.len(), 1);
    let start = orch.dispatch(edit_file(sibling, RunId::generate()));
    tokio::pin!(start);
    assert!(tokio::time::timeout(Duration::ZERO, &mut start).await.is_err());
    resume.notify_one();
    assert_eq!(rollback.await.unwrap().status, CommandReceiptStatus::Accepted);
    assert_eq!(start.await.unwrap().status, CommandReceiptStatus::Accepted);
    worker.shutdown().await;
}

#[tokio::test]
async fn checkpoint_capture_and_safe_rollback() {
    let orch = make_orchestrator();
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let project_id = create_project(&orch, "proj_cp", "/repo/cp").await;
    let thread_id = ThreadId::new("thr_cp");
    let run_id = RunId::new("run_cp_1");

    orch.dispatch(shared_thread(project_id, thread_id.clone())).await.unwrap();
    orch.dispatch(edit_file(thread_id.clone(), run_id.clone())).await.unwrap();

    // Complete turn WITHOUT starting EffectWorker first so checkpoint stays Pending.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs[0].status, RunStatus::Completed);
    assert_eq!(detail.checkpoints.len(), 1);
    assert_eq!(detail.checkpoints[0].status, CheckpointStatus::Pending);

    // Rejects rollback while checkpoint is still pending.
    let pending_reject = orch
        .dispatch(OrchestrationCommand::CheckpointRollback {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(pending_reject.status, CommandReceiptStatus::Rejected);
    assert!(
        pending_reject
            .error
            .unwrap()
            .contains("pending")
    );

    // Start EffectWorker with CheckpointEngine registered -> captures checkpoint.
    let registry = ProviderRegistry::new();
    registry.set_checkpoint_engine(Arc::new(cp_engine.clone()));
    let worker = EffectWorker::start(orch.clone(), registry);

    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .is_some_and(|d| {
                d.checkpoints
                    .iter()
                    .any(|cp| cp.run_id == run_id && cp.status == CheckpointStatus::Captured)
            })
    })
    .await;

    let cp = orch
        .get_thread_detail(&thread_id)
        .unwrap()
        .unwrap()
        .checkpoints
        .into_iter()
        .find(|c| c.run_id == run_id)
        .unwrap();
    assert_eq!(cp.git_ref, format!("refs/mmq/checkpoints/{run_id}"));
    assert_eq!(cp.tree_sha.as_deref(), Some("tree_run_cp_1"));

    // Safety check refusal stops rollback.
    cp_engine.state.lock().unwrap().safety = Some(CheckpointRollbackSafety {
        safe: false,
        reason: Some("uncommitted edits".to_owned()),
        dirty_files: vec!["src/main.rs".to_owned()],
    });
    let err = orch
        .execute_checkpoint_rollback(&thread_id, &run_id)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("uncommitted edits"));
    assert!(cp_engine.state.lock().unwrap().rollbacks.is_empty());

    // Clear refusal -> command accepts and execute_checkpoint_rollback succeeds + logs SystemNote.
    cp_engine.state.lock().unwrap().safety = Some(CheckpointRollbackSafety {
        safe: true,
        reason: None,
        dirty_files: Vec::new(),
    });
    let ok_receipt = orch
        .dispatch(OrchestrationCommand::CheckpointRollback {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(ok_receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(cp_engine.state.lock().unwrap().rollbacks.len(), 1);
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail.items.iter().any(|item| matches!(
        item,
        TurnItem::SystemNote { message, .. } if message.contains("Rolled back")
    )));

    // Failure during capture records Failed status while run stays Completed.
    cp_engine.state.lock().unwrap().fail_capture = true;
    let run_id_2 = RunId::new("run_cp_2");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: run_id_2.clone(),
        text: "second turn".to_owned(),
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
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id_2.clone(),
        native_turn_id: None,
        summary: Some("done 2".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .is_some_and(|d| {
                d.checkpoints
                    .iter()
                    .any(|cp| cp.run_id == run_id_2 && cp.status == CheckpointStatus::Failed)
            })
    })
    .await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        detail
            .runs
            .iter()
            .find(|r| r.id == run_id_2)
            .unwrap()
            .status,
        RunStatus::Completed
    );
    let failed_reject = orch
        .dispatch(OrchestrationCommand::CheckpointRollback {
            command_id: CommandId::generate(),
            thread_id,
            run_id: run_id_2,
        })
        .await
        .unwrap();
    assert_eq!(failed_reject.status, CommandReceiptStatus::Rejected);
    assert!(failed_reject.error.unwrap().contains("failed"));

    worker.shutdown().await;
}

#[tokio::test]
async fn fenced_link_origin_blocks_projects_and_cross_origin_and_stamps_children() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "proj_lo", "/repo/lo").await;
    let host_thread = ThreadId::new("thr_host");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: host_thread.clone(),
        project_id: Some(project_id.clone()),
        title: "Host thread".to_owned(),
        model_selection: model_selection("pi-mock"),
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

    let fenced_a = LinkOrigin {
        source_environment_id: EnvironmentId::new("env_peer_a"),
        link_id: PeerLinkId::new("peer_a"),
        fenced: true,
        source_topic_id: None,
    };
    let fenced_b = LinkOrigin {
        source_environment_id: EnvironmentId::new("env_peer_b"),
        link_id: PeerLinkId::new("peer_b"),
        fenced: true,
        source_topic_id: None,
    };

    // Fenced caller cannot create/update/delete projects.
    let create_proj = orch
        .dispatch_with_origin(
            OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: ProjectId::new("proj_denied"),
                title: "Denied".to_owned(),
                workspace_root: "/nope".to_owned(),
                default_model_selection: None,
            },
            RuntimeMode::FullAccess,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(create_proj.status, CommandReceiptStatus::Rejected);

    let update_proj = orch
        .dispatch_with_origin(
            OrchestrationCommand::ProjectUpdate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: Some("Hijack".to_owned()),
                default_model_selection: None,
                clear_default_model: false,
            },
            RuntimeMode::FullAccess,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(update_proj.status, CommandReceiptStatus::Rejected);

    let delete_proj = orch
        .dispatch_with_origin(
            OrchestrationCommand::ProjectDelete {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
            },
            RuntimeMode::FullAccess,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(delete_proj.status, CommandReceiptStatus::Rejected);

    // Fenced caller cannot mutate host thread.
    let mutate_host = orch
        .dispatch_with_origin(
            OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: host_thread.clone(),
                title: Some("Hijack".to_owned()),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
                pinned: None,
            },
            RuntimeMode::FullAccess,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(mutate_host.status, CommandReceiptStatus::Rejected);

    // Fenced caller creates a thread -> stamped with fenced_a.
    let peer_thread = ThreadId::new("thr_peer_a");
    let create_peer = orch
        .dispatch_with_origin(
            OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: peer_thread.clone(),
                project_id: Some(project_id),
                title: "Peer A thread".to_owned(),
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Mcp,
                initial_text: Some("start".to_owned()),
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: None,
                workspace_backend: None,
                // Attempt to spoof None origin; fencing must overwrite it.
                link_origin: None,
                output_schema: None,
            },
            RuntimeMode::Auto,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(create_peer.status, CommandReceiptStatus::Accepted);
    let stored = orch.get_thread_shell(&peer_thread).unwrap().unwrap();
    assert_eq!(stored.link_origin.as_ref(), Some(&fenced_a));

    // Another fenced link cannot mutate peer_a's thread.
    let cross_origin = orch
        .dispatch_with_origin(
            OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: peer_thread.clone(),
                title: Some("Cross".to_owned()),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
                pinned: None,
            },
            RuntimeMode::FullAccess,
            Some(fenced_b),
        )
        .await
        .unwrap();
    assert_eq!(cross_origin.status, CommandReceiptStatus::Rejected);

    // Same fenced link CAN mutate its own thread and spawn a stamped child thread.
    let same_origin = orch
        .dispatch_with_origin(
            OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: peer_thread.clone(),
                title: Some("Updated by Peer A".to_owned()),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
                pinned: None,
            },
            RuntimeMode::Auto,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(same_origin.status, CommandReceiptStatus::Accepted);

    let parent_run_id = stored.latest_run_id.unwrap();
    let child_id = ThreadId::new("thr_peer_a_child");
    let spawn = orch
        .dispatch_with_origin(
            OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: peer_thread,
                parent_run_id,
                child_thread_id: child_id.clone(),
                child_run_id: RunId::generate(),
                title: "Child".to_owned(),
                task: "help".to_owned(),
                role: None,
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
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
            RuntimeMode::Auto,
            Some(fenced_a.clone()),
        )
        .await
        .unwrap();
    assert_eq!(spawn.status, CommandReceiptStatus::Accepted);
    let child = orch.get_thread_shell(&child_id).unwrap().unwrap();
    assert_eq!(child.link_origin.as_ref(), Some(&fenced_a));
}

#[tokio::test]
async fn thread_handoff_state_machine_and_handback() {
    let source = make_orchestrator();
    let target = {
        let db = Database::open_in_memory().unwrap();
        Orchestrator::new(
            db,
            OrchestratorConfig {
                host_max_runtime_mode: RuntimeMode::FullAccess,
                display_name: "host-b".to_owned(),
                event_retention: 2_000,
            },
        )
    };
    let source_ws = MockWorkspaceBackend::default();
    source.set_workspace_backend(Arc::new(source_ws));

    let src_project = create_project(&source, "proj_src", "/repo/src").await;
    let dst_project = create_project(&target, "proj_dst", "/repo/dst").await;
    let thread_id = ThreadId::new("thr_ho");
    let run_id = RunId::new("run_ho_1");

    source
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(src_project),
            title: "Portable thread".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();

    let original_ws = source
        .get_thread_shell(&thread_id)
        .unwrap()
        .unwrap()
        .workspace
        .unwrap();

    // Start a run -> offer_handoff must fail while active.
    source
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "working".to_owned(),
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
    let target_env = target.get_or_init_environment_meta().unwrap().environment_id;
    assert!(
        source
            .offer_handoff(
                &thread_id,
                ThreadHandoffMode::WithWorkspace,
                target_env.clone(),
                Some(dst_project.clone()),
                None,
            )
            .await
            .is_err()
    );

    // Open a pending request -> offer_handoff is blocked while pending.
    let req_id = RequestId::generate();
    source
        .ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            request_id: req_id.clone(),
            native_request_id: None,
            kind: RuntimeRequestKind::Command,
            prompt: Some("approve?".to_owned()),
            reason: None,
            tool_name: None,
            input: None,
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    let pending_err = source
        .offer_handoff(
            &thread_id,
            ThreadHandoffMode::WithWorkspace,
            target_env.clone(),
            Some(dst_project.clone()),
            None,
        )
        .await
        .expect_err("offer_handoff must fail while a runtime request is pending");
    assert!(
        pending_err.to_string().contains("pending") || pending_err.to_string().contains("request")
            || pending_err.to_string().contains("active"),
        "unexpected error: {pending_err}"
    );

    // Resolve pending request, then settle the run -> offer_handoff succeeds and locks thread.
    source
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: req_id,
            decision: Some(cgear_contracts::ApprovalDecision::Accept),
            feedback: None,
            answers: None,
            answered_by: Actor::User,
        })
        .await
        .unwrap();
    source
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            native_turn_id: None,
            summary: Some("answer".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let offered = source
        .offer_handoff(
            &thread_id,
            ThreadHandoffMode::WithWorkspace,
            target_env.clone(),
            Some(dst_project.clone()),
            None,
        )
        .await
        .unwrap();
    assert_eq!(offered.status, ThreadHandoffStatus::Offered);

    // Cancel before release unlocks the thread.
    let cancelled = source.cancel_handoff(&offered.id).await.unwrap();
    assert_eq!(cancelled.status, ThreadHandoffStatus::Cancelled);
    assert!(
        source
            .get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .handoff
            .is_none()
    );

    // Re-offer and release -> source is read-only and cancel is refused.
    let offered2 = source
        .offer_handoff(
            &thread_id,
            ThreadHandoffMode::WithWorkspace,
            target_env.clone(),
            Some(dst_project.clone()),
            None,
        )
        .await
        .unwrap();
    // Build portable context (strips run_ids and keeps only user/assistant items).
    let (items, portable_context) = source.build_portable_context(&thread_id).unwrap();
    assert!(!items.is_empty());
    assert!(portable_context.len() <= 32_000);
    assert!(items.iter().all(|it| matches!(
        it,
        TurnItem::UserMessage { run_id: None, .. }
            | TurnItem::AssistantMessage { run_id: None, .. }
    )));

    let src_shell = source.get_thread_shell(&thread_id).unwrap().unwrap();
    let payload = HandoffTransferPayload {
        handoff_id: offered2.id.clone(),
        thread: src_shell,
        transcript_items: items,
        portable_context,
        workspace_bundle: None,
        target_project_id: Some(dst_project),
    };
    let released = source.mark_handoff_released(&payload, None).await.unwrap();
    assert_eq!(released.status, ThreadHandoffStatus::Released);
    assert!(source.cancel_handoff(&offered2.id).await.is_err());

    let blocked_send = source
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            text: "should fail".to_owned(),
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
    assert_eq!(blocked_send.status, CommandReceiptStatus::Rejected);
    assert!(blocked_send.error.unwrap().contains("read-only"));

    let adopted_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::GitWorktree,
        root_path: "/repo/dst-wt".to_owned(),
        branch: Some("handoff/thr_ho".to_owned()),
        base_commit: None,
        repositories: Vec::new(),
        layerfs: None,
    };
    let adopted = target
        .adopt_handoff(payload.clone(), Some(adopted_ws.clone()))
        .await
        .unwrap();
    assert_eq!(adopted.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(adopted.status, ThreadStatus::Idle);
    assert!(adopted.active_run_id.is_none());
    assert_eq!(adopted.workspace, Some(adopted_ws.clone()));
    assert_eq!(
        adopted.handoff.as_ref().map(|h| h.status),
        Some(ThreadHandoffStatus::Adopted)
    );

    // Repeating adopt_handoff with the same handoff_id is idempotent.
    let adopted_again = target
        .adopt_handoff(payload, Some(adopted_ws))
        .await
        .unwrap();
    assert_eq!(adopted_again.item_count, adopted.item_count);

    // Add a new message on target and hand back to source -> unlocks source, preserves original workspace, appends only new items!
    let new_item = TurnItem::UserMessage {
        id: TurnItemId::new("item_from_target"),
        thread_id: thread_id.clone(),
        run_id: None,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        notification: None,
        sender_thread_id: None,
        text: "follow-up on target".to_owned(),
        created_at: IsoDateTime::now(),
        attachments: Vec::new(),
    };
    let (target_items, target_context) = {
        let (mut existing_items, ctx) = target.build_portable_context(&thread_id).unwrap();
        existing_items.push(new_item.clone());
        (existing_items, ctx)
    };
    let handback_payload = HandoffTransferPayload {
        handoff_id: HandoffId::new("handoff_back_1"),
        thread: target.get_thread_shell(&thread_id).unwrap().unwrap(),
        transcript_items: target_items,
        portable_context: target_context,
        workspace_bundle: None,
        target_project_id: None,
    };
    let handed_back = source.adopt_handoff(handback_payload, None).await.unwrap();
    assert_eq!(
        handed_back.handoff.as_ref().map(|h| h.status),
        Some(ThreadHandoffStatus::Adopted)
    );
    assert_eq!(handed_back.workspace, Some(original_ws));
    let src_detail = source.get_thread_detail(&thread_id).unwrap().unwrap();
    let count_new = src_detail
        .items
        .iter()
        .filter(|it| matches!(it, TurnItem::UserMessage { id, .. } if id.as_str() == "item_from_target"))
        .count();
    assert_eq!(count_new, 1);

    // Source is now unlocked and accepts new messages again.
    let resumed_send = source
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id,
            run_id: RunId::generate(),
            text: "back home".to_owned(),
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
    assert_eq!(resumed_send.status, CommandReceiptStatus::Accepted);
}

#[test]
fn peer_store_crud_and_idempotency() {
    let db = Database::open_in_memory().unwrap();
    let conn = db.connection();

    // Seed project, thread, run for FK constraints on remote_delegations.
    let now = IsoDateTime::now();
    let project_id = ProjectId::new("proj_ps");
    let thread_id = ThreadId::new("thr_ps");
    let run_id = RunId::new("run_ps");
    conn.execute(
        "INSERT INTO projects (id, title, workspace_root, created_at, updated_at)
         VALUES (?1, 'P', '/r', ?2, ?2)",
        [project_id.as_str(), now.as_str()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO threads (id, project_id, title, created_by, creation_source, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, root_thread_id, status, created_at, updated_at)
         VALUES (?1, ?2, 'T', 'user', 'client', 'pi', '{\"instanceId\":\"pi\",\"model\":\"m\"}', 'auto', 'default', ?1, 'idle', ?3, ?3)",
        [thread_id.as_str(), project_id.as_str(), now.as_str()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO runs (id, thread_id, ordinal, status, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, requested_at)
         VALUES (?1, ?2, 1, 'running', 'pi', '{\"instanceId\":\"pi\",\"model\":\"m\"}', 'auto', 'default', 'user', 'client', ?3)",
        [run_id.as_str(), thread_id.as_str(), now.as_str()],
    )
    .unwrap();

    // peer_links CRUD
    let link = PeerLinkRecord {
        id: PeerLinkId::new("peer_1"),
        peer_environment_id: EnvironmentId::new("env_2"),
        peer_name: "Laptop".to_owned(),
        peer_base_url: "http://127.0.0.1:4000".to_owned(),
        max_runtime_mode: RuntimeMode::AutoAcceptEdits,
        access_token_hint: "abcd".to_owned(),
        created_at: now.clone(),
        revoked_at: None,
        last_checked_at: None,
        last_reachable_at: None,
        last_error: None,
    };
    PeerStore::insert_peer_link(conn, &link, "secret-token").unwrap();
    assert_eq!(PeerStore::list_peer_links(conn, false).unwrap().len(), 1);
    let (fetched, token) = PeerStore::get_peer_link_with_token(conn, &link.id)
        .unwrap()
        .unwrap();
    assert_eq!(fetched.id, link.id);
    assert_eq!(token, "secret-token");
    assert!(PeerStore::revoke_peer_link(conn, &link.id, &now).unwrap());
    assert!(PeerStore::list_peer_links(conn, false).unwrap().is_empty());
    assert_eq!(PeerStore::list_peer_links(conn, true).unwrap().len(), 1);

    // remote_delegations idempotent upsert by (parent_run_id, client_request_id)
    let del1 = RemoteDelegationRecord {
        task_id: DelegatedTaskId::new("task_r1"),
        parent_thread_id: thread_id.clone(),
        parent_run_id: run_id.clone(),
        target_environment_id: EnvironmentId::new("env_2"),
        remote_thread_id: None,
        remote_run_id: None,
        client_request_id: Some("idem_1".to_owned()),
        status: RunStatus::Queued,
        summary: None,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    let mut del2 = del1.clone();
    del2.task_id = DelegatedTaskId::new("task_r2");
    let first = PeerStore::upsert_remote_delegation(conn, &del1).unwrap();
    let second = PeerStore::upsert_remote_delegation(conn, &del2).unwrap();
    assert_eq!(first.task_id, DelegatedTaskId::new("task_r1"));
    assert_eq!(second.task_id, DelegatedTaskId::new("task_r1"));
    assert_eq!(
        PeerStore::list_remote_delegations(conn, &thread_id)
            .unwrap()
            .len(),
        1
    );
    let updated = PeerStore::update_remote_delegation_status(
        conn,
        &del1.task_id,
        RunStatus::Completed,
        Some("finished"),
        &now,
    )
    .unwrap()
    .unwrap();
    assert_eq!(updated.status, RunStatus::Completed);
    assert_eq!(updated.summary.as_deref(), Some("finished"));

    // Verify ProjectionStore::list_checkpoints returns empty cleanly.
    assert!(
        ProjectionStore::list_checkpoints(conn, &thread_id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn explicit_repositories_never_fall_back_to_a_shared_or_single_checkout() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "folder_project", "/repo/main").await;
    let backend = Arc::new(MockWorkspaceBackend::default());
    for (registered, mode, count) in [
        (false, WorkspaceMode::Worktree, 1),
        (true, WorkspaceMode::Shared, 1),
        (true, WorkspaceMode::Worktree, 1),
        (true, WorkspaceMode::Worktree, 129),
    ] {
        if registered {
            orch.set_workspace_backend(backend.clone());
        }
        let thread_id = ThreadId::generate();
        let command = OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Nested repository".into(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: (0..count).map(|i| format!("packages/{i}")).collect(),
            workspace_mode: Some(mode),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        };
        let receipt = orch.dispatch(command.clone()).await.unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert_eq!(orch.dispatch(command).await.unwrap().error, receipt.error);
        assert!(orch.get_thread_shell(&thread_id).unwrap().is_none());
    }
    assert!(backend.state.lock().unwrap().prepared.is_empty());
}

#[tokio::test]
async fn slow_pr_lookup_does_not_block_dispatch_or_bind_an_unrelated_checkout() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "pr_project", "/repo/main").await;
    let backend = Arc::new(MockWorkspaceBackend::default());
    orch.set_workspace_backend(backend.clone());
    let thread_id = ThreadId::generate();
    let command = OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        project_id: Some(project_id),
        title: "PR".into(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: Some(cgear_contracts::WorktreePullRequest {
            url: "https://github.example.invalid/org/repo/pull/2".into(),
            head_sha: "a".repeat(40),
        }),
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(orch.dispatch(command.clone()), async {
            backend.fetching.notified().await;
            create_project(&orch, "other", "/repo/other").await;
            backend.resume.notify_one();
        })
    }).await.expect("unrelated commands must not wait for a remote fetch");
    let receipt = result.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(receipt.error.as_deref().unwrap().contains("Existing worktree"));
    assert!(orch.get_thread_shell(&thread_id).unwrap().is_none());
    assert_eq!(backend.state.lock().unwrap().prepared.len(), 1);
    let replay = tokio::time::timeout(Duration::from_secs(1), orch.dispatch(command))
        .await.expect("receipt replay must skip fetch").unwrap();
    assert_eq!(replay.error, receipt.error);
}

#[tokio::test]
async fn explicit_layerfs_backend_fails_closed_without_falling_back_to_host_checkout() {
    let backend = Arc::new(MockWorkspaceBackend::default());

    for with_backend in [false, true] {
        let orch = make_orchestrator();
        if with_backend {
            orch.set_workspace_backend(backend.clone());
        }
        let project_id = create_project(&orch, "layerfs_proj", "/repo/main").await;

        // 1. ThreadCreate with explicit LayerFS never creates a host-checkout thread.
        for (mode, expected_substr) in [
            (None, "workspace_backend_unavailable"),
            (Some(WorkspaceMode::Shared), "requires isolated workspace mode"),
            (Some(WorkspaceMode::Worktree), "workspace_backend_unavailable"),
        ] {
            let thread_id = ThreadId::generate();
            let receipt = orch
                .dispatch(OrchestrationCommand::ThreadCreate {
                    command_id: CommandId::generate(),
                    thread_id: thread_id.clone(),
                    project_id: Some(project_id.clone()),
                    title: "LayerFS thread".into(),
                    model_selection: model_selection("pi-mock"),
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    initial_text: None,
                    worktree_base_ref: None,
                    worktree_branch: None,
                    worktree_pull_request: None,
                    worktree_repositories: Vec::new(),
                    workspace_mode: mode,
                    workspace_backend: Some(WorkspaceBackendKind::Layerfs),
                    link_origin: None,
                    output_schema: None,
                })
                .await
                .unwrap();
            assert_eq!(
                receipt.status,
                CommandReceiptStatus::Rejected,
                "ThreadCreate with_backend={with_backend} mode={mode:?} must reject"
            );
            assert!(
                receipt
                    .error
                    .as_deref()
                    .unwrap_or("")
                    .contains(expected_substr),
                "unexpected error for ThreadCreate mode={mode:?}: {:?}",
                receipt.error
            );
            assert!(orch.get_thread_shell(&thread_id).unwrap().is_none());
        }

        // Seed a normal host-checkout parent thread and a run for fork + delegation checks.
        let parent_thread_id = ThreadId::generate();
        let create_parent = orch
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: parent_thread_id.clone(),
                project_id: Some(project_id.clone()),
                title: "Parent thread".into(),
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                initial_text: None,
                worktree_base_ref: None,
                worktree_branch: None,
                worktree_pull_request: None,
                worktree_repositories: Vec::new(),
                workspace_mode: Some(WorkspaceMode::Shared),
                workspace_backend: None,
                link_origin: None,
                output_schema: None,
            })
            .await
            .unwrap();
        assert_eq!(create_parent.status, CommandReceiptStatus::Accepted);

        let parent_run_id = RunId::generate();
        let send_parent = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: parent_thread_id.clone(),
                run_id: parent_run_id.clone(),
                text: "seed".into(),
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
        assert_eq!(send_parent.status, CommandReceiptStatus::Accepted);

        // 2. ThreadFork with explicit LayerFS fails closed for None, Shared, Worktree, and side_chat.
        for (mode, side_chat, expected_substr) in [
            (None, false, "workspace_backend_unavailable"),
            (Some(WorkspaceMode::Shared), false, "requires isolated workspace mode"),
            (Some(WorkspaceMode::Worktree), false, "workspace_backend_unavailable"),
            (None, true, "requires isolated workspace mode"),
        ] {
            let fork_id = ThreadId::generate();
            let receipt = orch
                .dispatch(OrchestrationCommand::ThreadFork {
                    command_id: CommandId::generate(),
                    source_thread_id: parent_thread_id.clone(),
                    new_thread_id: fork_id.clone(),
                    up_to_run_id: None,
                    title: Some("LayerFS fork".into()),
                    workspace_mode: mode,
                    workspace_backend: Some(WorkspaceBackendKind::Layerfs),
                    side_chat,
                })
                .await
                .unwrap();
            assert_eq!(
                receipt.status,
                CommandReceiptStatus::Rejected,
                "ThreadFork with_backend={with_backend} mode={mode:?} side_chat={side_chat} must reject"
            );
            assert!(
                receipt
                    .error
                    .as_deref()
                    .unwrap_or("")
                    .contains(expected_substr),
                "unexpected error for ThreadFork mode={mode:?} side_chat={side_chat}: {:?}",
                receipt.error
            );
            assert!(orch.get_thread_shell(&fork_id).unwrap().is_none());
        }

        // 3. DelegatedTaskCreate with explicit LayerFS fails closed for None, Shared, and Worktree,
        // and records the parent thread ID on rejection receipts so command-ID replay succeeds.
        for (isolation, expected_substr) in [
            (None, "workspace_backend_unavailable"),
            (Some(WorkspaceMode::Shared), "requires isolated workspace mode"),
            (Some(WorkspaceMode::Worktree), "workspace_backend_unavailable"),
        ] {
            let child_id = ThreadId::generate();
            let child_run_id = RunId::generate();
            let cmd = OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: parent_thread_id.clone(),
                parent_run_id: parent_run_id.clone(),
                child_thread_id: child_id.clone(),
                child_run_id,
                title: "LayerFS child".into(),
                task: "do work".into(),
                role: None,
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation,
                workspace_backend: Some(WorkspaceBackendKind::Layerfs),
                wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
                target_project_id: None,
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            };
            let receipt = orch.dispatch(cmd.clone()).await.unwrap();
            assert_eq!(
                receipt.status,
                CommandReceiptStatus::Rejected,
                "DelegatedTaskCreate with_backend={with_backend} isolation={isolation:?} must reject"
            );
            assert_eq!(
                receipt.aggregate_id,
                parent_thread_id.to_string(),
                "DelegatedTaskCreate rejection receipt must record parent_thread_id for replay"
            );
            assert!(
                receipt
                    .error
                    .as_deref()
                    .unwrap_or("")
                    .contains(expected_substr),
                "unexpected error for DelegatedTaskCreate isolation={isolation:?}: {:?}",
                receipt.error
            );
            let replayed = orch
                .dispatch(cmd)
                .await
                .expect("replaying rejected DelegatedTaskCreate must not raise CommandIdConflict");
            assert_eq!(replayed.status, CommandReceiptStatus::Rejected);
            assert_eq!(replayed.command_id, receipt.command_id);
            assert_eq!(replayed.error, receipt.error);
            assert!(orch.get_thread_shell(&child_id).unwrap().is_none());
        }

        // 4. DelegatedTaskCreate reusing a non-LayerFS child thread rejects explicit LayerFS.
        let existing_child_id = ThreadId::generate();
        let existing_child_run_id = RunId::generate();
        let created_child = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: parent_thread_id.clone(),
                parent_run_id: parent_run_id.clone(),
                child_thread_id: existing_child_id.clone(),
                child_run_id: existing_child_run_id.clone(),
                title: "Git child".into(),
                task: "seed".into(),
                role: None,
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: Some(WorkspaceMode::Shared),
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
        assert_eq!(created_child.status, CommandReceiptStatus::Accepted);

        let reuse_run_id = RunId::generate();
        let reuse_receipt = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: parent_thread_id.clone(),
                parent_run_id: parent_run_id.clone(),
                child_thread_id: ThreadId::generate(),
                child_run_id: reuse_run_id.clone(),
                title: "LayerFS reuse".into(),
                task: "follow up".into(),
                role: None,
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: Some(WorkspaceBackendKind::Layerfs),
                wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
                target_project_id: None,
                target_thread_id: Some(existing_child_id.clone()),
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            })
            .await
            .unwrap();
        assert_eq!(reuse_receipt.status, CommandReceiptStatus::Rejected);
        assert!(
            reuse_receipt
                .error
                .as_deref()
                .unwrap_or("")
                .contains("unavailable"),
            "unexpected error for reuse: {:?}",
            reuse_receipt.error
        );
    }

    assert!(
        backend.state.lock().unwrap().prepared.is_empty(),
        "GitWorktree backend must never be called for explicit LayerFS requests"
    );
}

#[tokio::test]
async fn delegated_task_client_request_id_rejects_workspace_backend_mismatch() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "dedup_ws_proj", "/repo/dedup").await;

    let parent_thread_id = ThreadId::generate();
    let create_parent = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_thread_id.clone(),
            project_id: Some(project_id),
            title: "Parent thread".into(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(create_parent.status, CommandReceiptStatus::Accepted);

    let parent_run_id = RunId::generate();
    let send_parent = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: parent_thread_id.clone(),
            run_id: parent_run_id.clone(),
            text: "seed".into(),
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
    assert_eq!(send_parent.status, CommandReceiptStatus::Accepted);

    let first_child_id = ThreadId::generate();
    let first_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            child_thread_id: first_child_id.clone(),
            child_run_id: RunId::generate(),
            title: "Initial child".into(),
            task: "seed".into(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("idem-backend-check".to_owned()),
            isolation: Some(WorkspaceMode::Shared),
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
    assert_eq!(first_receipt.status, CommandReceiptStatus::Accepted);

    // Retry with the same clientRequestId and matching backend (GitWorktree) succeeds idempotently.
    let same_backend = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Retry same backend".into(),
            task: "seed".into(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("idem-backend-check".to_owned()),
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: Some(WorkspaceBackendKind::GitWorktree),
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
    assert_eq!(same_backend.status, CommandReceiptStatus::Accepted);

    // Retry with the same clientRequestId but conflicting explicit backend (Layerfs) rejects.
    let mismatch = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Retry mismatched backend".into(),
            task: "seed".into(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("idem-backend-check".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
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
    assert_eq!(mismatch.status, CommandReceiptStatus::Rejected);
    let err = mismatch.error.as_deref().unwrap_or("");
    assert!(
        err.contains("workspaceBackend") && err.contains("Layerfs"),
        "expected workspaceBackend mismatch error, got: {err}"
    );
}

#[derive(Default)]
struct UnmountedLayerfsBackend {
    ensure_ready_calls: std::sync::atomic::AtomicUsize,
}

#[async_trait]
impl WorkspaceBackend for UnmountedLayerfsBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        self.ensure_ready_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if binding.backend == WorkspaceBackendKind::Layerfs {
            return Err(cgear_contracts::WorkspaceBackendError::MountUnavailable {
                path: binding.root_path.clone(),
                reason: "daemon exited or mount unmounted".to_owned(),
                remediation: Some("remount workspace".to_owned()),
            });
        }
        Ok(())
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/layerfs-mnt/{thread_id}"),
            branch: Some("feat".to_owned()),
            base_commit: Some("deadbeef".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj".to_owned(),
                branch: format!("thread-{thread_id}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:cgear-{thread_id}"),
                workspace_id: None,
                caller: Some(format!("thread:{thread_id}")),
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        })
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: path.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[tokio::test]
async fn effect_worker_fails_closed_when_layerfs_workspace_is_unmounted() {
    let orch = make_orchestrator();
    let lfs = Arc::new(UnmountedLayerfsBackend::default());
    orch.set_workspace_backend(lfs.clone());

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider.clone()), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_lfs_unmounted", "/repo/main").await;
    let thread_id = ThreadId::new("thr_lfs_unmounted");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Unmounted LayerFS thread".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("do not run in empty dir".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(3), || {
        lfs.ensure_ready_calls.load(std::sync::atomic::Ordering::SeqCst) > 0
            && orch
                .get_thread_shell(&thread_id)
                .unwrap()
                .is_some_and(|t| t.status != ThreadStatus::Running)
    })
    .await;

    assert!(
        provider.state.lock().unwrap().started_cwds.is_empty(),
        "provider must NOT start when LayerFS mount is unavailable"
    );
    let detail = orch
        .with_read_connection(|conn| {
            let run_id = cgear_core::ProjectionStore::get_thread_shell(conn, &thread_id)?
                .and_then(|t| t.latest_run_id)
                .unwrap();
            cgear_core::ProjectionStore::get_run(conn, &run_id)
        })
        .unwrap()
        .unwrap();
    assert_eq!(detail.status, RunStatus::Failed);
    let err = detail.error.as_deref().unwrap_or("");
    assert!(
        err.contains("workspace_mount_unavailable"),
        "expected workspace_mount_unavailable on failed run, got: {err}"
    );
    worker.shutdown().await;
}

struct BlockingPrewarmLayerfsBackend {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[async_trait]
impl WorkspaceBackend for BlockingPrewarmLayerfsBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    async fn prewarm_project(&self, _repo_root: &str) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        self.entered.notify_one();
        self.release.notified().await;
        Ok(())
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/layerfs-prewarm/{thread_id}"),
            branch: Some("feat".to_owned()),
            base_commit: Some("deadbeef".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj".to_owned(),
                branch: format!("thread-{thread_id}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:cgear-{thread_id}"),
                workspace_id: None,
                caller: Some(format!("thread:{thread_id}")),
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        })
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: path.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[tokio::test]
async fn layerfs_prewarm_runs_outside_command_lock() {
    let orch = make_orchestrator();
    let backend = Arc::new(BlockingPrewarmLayerfsBackend {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    orch.set_workspace_backend(backend.clone());
    let project_id = create_project(&orch, "proj_prewarm", "/repo/prewarm").await;

    let cmd = OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: ThreadId::new("thr_prewarm_lfs"),
        project_id: Some(project_id.clone()),
        title: "Slow LayerFS init".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: Some(WorkspaceBackendKind::Layerfs),
        link_origin: None,
        output_schema: None,
    };

    let (result, ()) = tokio::join!(orch.dispatch(cmd), async {
        tokio::time::timeout(Duration::from_secs(2), backend.entered.notified())
            .await
            .expect("prewarm should start");
        // An unrelated command must complete immediately without waiting for prewarm.
        tokio::time::timeout(
            Duration::from_secs(1),
            create_project(&orch, "proj_concurrent", "/repo/concurrent"),
        )
        .await
        .expect("unrelated command must not wait for LayerFS prewarm");
        backend.release.notify_one();
    });
    let receipt = result.expect("dispatch should succeed");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Fenced remote peer ThreadCreate must also prewarm outside command_lock.
    let fenced_origin = LinkOrigin {
        source_environment_id: EnvironmentId::new("env_peer_prewarm"),
        link_id: PeerLinkId::new("peer_prewarm"),
        fenced: true,
        source_topic_id: None,
    };
    let fenced_cmd = OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: ThreadId::new("thr_prewarm_lfs_fenced"),
        project_id: Some(project_id),
        title: "Fenced slow LayerFS init".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: Some(WorkspaceBackendKind::Layerfs),
        link_origin: None,
        output_schema: None,
    };
    let (fenced_result, ()) = tokio::join!(
        orch.dispatch_with_origin(fenced_cmd, RuntimeMode::FullAccess, Some(fenced_origin)),
        async {
            tokio::time::timeout(Duration::from_secs(2), backend.entered.notified())
                .await
                .expect("fenced ThreadCreate should prewarm outside command_lock");
            tokio::time::timeout(
                Duration::from_secs(1),
                create_project(&orch, "proj_concurrent_fenced", "/repo/concurrent-fenced"),
            )
            .await
            .expect("unrelated command must not wait for fenced LayerFS prewarm");
            backend.release.notify_one();
        }
    );
    let fenced_receipt = fenced_result.expect("fenced dispatch should succeed");
    assert_eq!(fenced_receipt.status, CommandReceiptStatus::Accepted);
}

#[derive(Clone, Default)]
struct RecordingCommitBackend {
    commits: Arc<Mutex<Vec<(String, String, String)>>>,
}

#[async_trait]
impl WorkspaceBackend for RecordingCommitBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/lfs-commit/{thread_id}"),
            branch: Some(format!("branch/{thread_id}")),
            base_commit: Some("abc123".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: format!("thread-{thread_id}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:cgear-{thread_id}"),
                workspace_id: Some("ws-1".to_owned()),
                caller: Some(format!("thread:{thread_id}")),
                base_layerfs_commit: Some("c0".to_owned()),
                last_commit_id: Some("c0".to_owned()),
            }),
        })
    }

    async fn prepare_worktree_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if backend == WorkspaceBackendKind::Layerfs {
            return self
                .prepare_worktree(repo_root, thread_id, base_ref, new_branch)
                .await;
        }
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::GitWorktree,
            root_path: format!("/tmp/git-commit/{thread_id}"),
            branch: Some(format!("mmq/{thread_id}")),
            base_commit: Some("abc123".to_owned()),
            repositories: Vec::new(),
            layerfs: None,
        })
    }

    async fn commit_workspace_state(
        &self,
        binding: &WorkspaceBinding,
        message: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.commits.lock().unwrap().push((
            binding.root_path.clone(),
            message.to_owned(),
            caller.to_owned(),
        ));
        Ok(Some("lfs-turn-commit-1".to_owned()))
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: path.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[tokio::test]
async fn turn_boundary_commits_layerfs_workspace_with_caller_and_skips_git_worktree() {
    let orch = make_orchestrator();
    let backend = RecordingCommitBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider.clone()), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_turn_lfs", "/repo/turn-lfs").await;

    // 1. LayerFS thread: turn completion commits workspace state and persists last_commit_id.
    let lfs_tid = ThreadId::new("thr_turn_lfs");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: lfs_tid.clone(),
            project_id: Some(project_id.clone()),
            title: "LayerFS turn commit".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("make a change".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create layerfs thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        !backend.commits.lock().unwrap().is_empty()
    })
    .await;

    wait_until(Duration::from_secs(5), || {
        orch.get_thread_shell(&lfs_tid)
            .ok()
            .flatten()
            .and_then(|t| t.workspace)
            .and_then(|w| w.layerfs)
            .and_then(|m| m.last_commit_id)
            .as_deref()
            == Some("lfs-turn-commit-1")
    })
    .await;

    let commits = backend.commits.lock().unwrap().clone();
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0].0, "/tmp/lfs-commit/thr_turn_lfs");
    assert!(commits[0].1.contains("checkpoint"), "msg={}", commits[0].1);
    assert_eq!(commits[0].2, "thread:thr_turn_lfs");

    // 2. GitWorktree thread: turn completion captures Git checkpoint only, never calls LayerFS commit.
    let git_tid = ThreadId::new("thr_turn_git");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: git_tid.clone(),
            project_id: Some(project_id),
            title: "GitWorktree turn".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("git change".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::GitWorktree),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create git thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        cp_engine
            .state
            .lock()
            .unwrap()
            .captures
            .iter()
            .any(|(_, tid, _)| tid == &git_tid)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        backend.commits.lock().unwrap().len(),
        1,
        "GitWorktree thread must not trigger commit_workspace_state"
    );

    let git_run = orch.get_thread_detail(&git_tid).unwrap().unwrap().runs[0].id.clone();
    orch.execute_checkpoint_rollback(&git_tid, &git_run).await.unwrap();
    assert_eq!(
        cp_engine.state.lock().unwrap().rollbacks,
        vec![(format!("/tmp/git-commit/{git_tid}"), format!("refs/mmq/checkpoints/{git_run}"))]
    );

    let targets = provider.state.lock().unwrap().opened_cargo_targets.clone();
    assert_eq!(targets.len(), 2);
    if std::env::var_os("CARGO_BUILD_TARGET_DIR").is_none() {
        let cache = std::path::Path::new(targets[0].as_ref().unwrap());
        assert!(cache.is_absolute() && !cache.starts_with(&commits[0].0));
    } else {
        assert_eq!(targets[0], None, "inherit the host build target");
    }
    assert_eq!(targets[1], None, "leave Git worktree builds alone");

    worker.shutdown().await;
}

#[derive(Clone, Default)]
struct FailOnceCommitBackend {
    commits: Arc<Mutex<Vec<String>>>,
    fail_next: Arc<std::sync::atomic::AtomicBool>,
}

#[async_trait]
impl WorkspaceBackend for FailOnceCommitBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/lfs-retry/{thread_id}"),
            branch: Some(format!("branch/{thread_id}")),
            base_commit: Some("abc123".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: format!("thread-{thread_id}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:cgear-{thread_id}"),
                workspace_id: Some("ws-1".to_owned()),
                caller: Some(format!("thread:{thread_id}")),
                base_layerfs_commit: Some("c0".to_owned()),
                last_commit_id: Some("c0".to_owned()),
            }),
        })
    }

    async fn commit_workspace_state(
        &self,
        _binding: &WorkspaceBinding,
        message: &str,
        _caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.commits.lock().unwrap().push(message.to_owned());
        if self
            .fail_next
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(WorkspaceBackendError::Unavailable {
                backend: WorkspaceBackendKind::Layerfs,
                reason: "simulated transient commit failure".to_owned(),
            });
        }
        Ok(Some("lfs-retry-commit-2".to_owned()))
    }

    async fn remove_worktree(
        &self,
        _binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: path.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[tokio::test]
async fn turn_boundary_retries_layerfs_commit_without_redoing_git_capture() {
    let orch = make_orchestrator();
    let backend = FailOnceCommitBackend {
        commits: Arc::new(Mutex::new(Vec::new())),
        fail_next: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_retry_lfs", "/repo/retry-lfs").await;
    let tid = ThreadId::new("thr_retry_lfs");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(project_id),
            title: "Retry LayerFS commit".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("first turn".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Wait for first attempt: Git capture succeeds, LayerFS commit fails once.
    wait_until(Duration::from_secs(5), || {
        backend.commits.lock().unwrap().len() == 1
    })
    .await;
    assert_eq!(cp_engine.state.lock().unwrap().captures.len(), 1);
    let cp = {
        let db = orch.db().lock().unwrap();
        let list = ProjectionStore::list_checkpoints(db.connection(), &tid).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, CheckpointStatus::Captured);
        assert_eq!(
            ProjectionStore::get_checkpoint_layerfs_commit(db.connection(), &list[0].id).unwrap(),
            None,
            "failed paired LayerFS commit must leave layerfs_commit_id NULL"
        );
        list[0].clone()
    };

    // Do NOT manually re-enqueue: let the real outbox retry loop retry with backoff automatically.
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_checkpoint_layerfs_commit(db.connection(), &cp.id)
            .ok()
            .flatten()
            .as_deref()
            == Some("lfs-retry-commit-2")
    })
    .await;

    assert_eq!(
        cp_engine.state.lock().unwrap().captures.len(),
        1,
        "retry must skip redoing Git checkpoint capture"
    );
    assert_eq!(backend.commits.lock().unwrap().len(), 2);
    assert_eq!(
        orch.get_thread_shell(&tid)
            .unwrap()
            .unwrap()
            .workspace
            .unwrap()
            .layerfs
            .unwrap()
            .last_commit_id
            .as_deref(),
        Some("lfs-retry-commit-2")
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn turn_start_waits_for_previous_layerfs_commit_retry() {
    let orch = make_orchestrator();
    let backend = FailOnceCommitBackend {
        commits: Arc::new(Mutex::new(Vec::new())),
        fail_next: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_superseded_lfs", "/repo/superseded-lfs").await;
    let tid = ThreadId::new("thr_superseded_lfs");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(project_id),
            title: "Superseded LayerFS commit".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("turn 1".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Wait for run 1's first LayerFS commit attempt (fails transiently, schedules 250ms retry).
    wait_until(Duration::from_secs(5), || {
        backend.commits.lock().unwrap().len() == 1
    })
    .await;
    let run1_cp = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_checkpoints(db.connection(), &tid).unwrap()[0].clone()
    };

    // Start run 2 immediately while run 1's retry is in backoff.
    let run2_id = RunId::generate();
    let receipt2 = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            run_id: run2_id.clone(),
            text: "turn 2".to_owned(),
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
        .expect("send turn 2");
    assert_eq!(receipt2.status, CommandReceiptStatus::Accepted);

    // Run 2 cannot write to the mount until run 1's paired commit has settled.
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_checkpoint_layerfs_commit(db.connection(), &format!("cp_{run2_id}"))
            .ok()
            .flatten()
            .as_deref()
            == Some("lfs-retry-commit-2")
    })
    .await;
    let run1_msg = format!("cgear: turn {} checkpoint", run1_cp.run_id);
    assert_eq!(
        *backend.commits.lock().unwrap(),
        vec![run1_msg.clone(), run1_msg, format!("cgear: turn {run2_id} checkpoint")]
    );
    assert_eq!(
        ProjectionStore::get_checkpoint_layerfs_commit(orch.db().lock().unwrap().connection(), &run1_cp.id)
            .unwrap().as_deref(),
        Some("lfs-retry-commit-2")
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn turn_boundary_ignores_queued_or_never_started_cancelled_run_when_retrying_commit() {
    let orch = make_orchestrator();
    let backend = FailOnceCommitBackend {
        commits: Arc::new(Mutex::new(Vec::new())),
        fail_next: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_queued_lfs", "/repo/queued-lfs").await;
    let tid = ThreadId::new("thr_queued_lfs");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(project_id),
            title: "Queued run does not supersede".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("turn 1".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Wait for run 1's first LayerFS commit attempt (fails transiently, schedules 250ms retry).
    wait_until(Duration::from_secs(5), || {
        backend.commits.lock().unwrap().len() == 1
    })
    .await;
    let run1_cp = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_checkpoints(db.connection(), &tid).unwrap()[0].clone()
    };

    // Insert a higher-ordinal queued-then-cancelled run with started_at = NULL.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO runs (
                    id, thread_id, ordinal, status, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    created_by, creation_source, requested_at, started_at
                 ) VALUES (
                    'run_never_started', ?1, 99, 'cancelled', 'pi-mock',
                    ?2, 'auto', 'default', 'user', 'client', ?3, NULL
                 )",
                rusqlite::params![
                    tid.as_str(),
                    serde_json::to_string(&model_selection("pi-mock")).unwrap(),
                    IsoDateTime::now().as_str(),
                ],
            )
            .unwrap();
    }

    // Run 1's retry must NOT be suppressed by the never-started cancelled run.
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_checkpoint_layerfs_commit(db.connection(), &run1_cp.id)
            .ok()
            .flatten()
            .as_deref()
            == Some("lfs-retry-commit-2")
    })
    .await;
    assert_eq!(backend.commits.lock().unwrap().len(), 2);
    assert_eq!(cp_engine.state.lock().unwrap().captures.len(), 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn turn_boundary_preserves_snapshot_after_queue_reordering() {
    let orch = make_orchestrator();
    let backend = FailOnceCommitBackend {
        commits: Arc::new(Mutex::new(Vec::new())),
        fail_next: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let cp_engine = MockCheckpointEngine::default();
    orch.set_checkpoint_engine(Arc::new(cp_engine.clone()));

    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "proj_reorder_lfs", "/repo/reorder-lfs").await;
    let tid = ThreadId::new("thr_reorder_lfs");
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(project_id),
            title: "Reordered queued runs".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("run 2".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        backend.commits.lock().unwrap().len() == 1
    })
    .await;
    let run2_cp = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_checkpoints(db.connection(), &tid).unwrap()[0].clone()
    };

    // Simulate a reordered queued run (Run 3): higher ordinal, but earlier started_at than Run 2.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO runs (
                    id, thread_id, ordinal, status, provider_instance_id,
                    model_selection_json, runtime_mode, interaction_mode,
                    created_by, creation_source, requested_at, started_at, completed_at
                 ) VALUES (
                    'run_3_earlier', ?1, 99, 'completed', 'pi-mock',
                    ?2, 'auto', 'default', 'user', 'client',
                    '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:01.000Z', '2020-01-01T00:00:02.000Z'
                 )",
                rusqlite::params![
                    tid.as_str(),
                    serde_json::to_string(&model_selection("pi-mock")).unwrap(),
                ],
            )
            .unwrap();
    }

    // Run 2 executed later than Run 3, so Run 2's retry must NOT be treated as superseded.
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_checkpoint_layerfs_commit(db.connection(), &run2_cp.id)
            .ok()
            .flatten()
            .as_deref()
            == Some("lfs-retry-commit-2")
    })
    .await;
    assert_eq!(backend.commits.lock().unwrap().len(), 2);
    assert_eq!(cp_engine.state.lock().unwrap().captures.len(), 1);

    worker.shutdown().await;
}

#[derive(Default)]
struct SwitchPause {
    entered: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}

#[derive(Clone, Default)]
struct RecordingChildForkBackend {
    arena_root: Option<std::path::PathBuf>,
    diff_pause: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Semaphore>)>,
    pause: Option<Arc<SwitchPause>>,
    fail_switch: Arc<std::sync::atomic::AtomicBool>,
    prewarm_calls: Arc<Mutex<Vec<String>>>,
    prepare_calls: Arc<Mutex<Vec<String>>>,
    child_fork_calls: Arc<Mutex<Vec<(WorkspaceBinding, String, Option<String>, String, Option<String>)>>>,
    removed_handles: Arc<Mutex<Vec<String>>>,
}

#[path = "workspace_and_peer_state/arena.rs"]
mod arena;

impl RecordingChildForkBackend {
    fn mount_path(&self, id: &ThreadId) -> String {
        if let Some(root) = &self.arena_root {
            let dir = root.join(id.as_str());
            std::fs::create_dir(&dir).unwrap();
            return dir.to_string_lossy().into_owned();
        }
        format!("/tmp/lfs-rec/{id}")
    }
}

#[async_trait]
impl WorkspaceBackend for RecordingChildForkBackend {
    async fn candidate_diff_stats(
        &self, ws: &WorkspaceBinding, base: &str, commit: &str, _: &str,
    ) -> Result<cgear_contracts::CandidateDiffStats, WorkspaceBackendError> {
        assert_eq!(ws.layerfs.as_ref().unwrap().base_layerfs_commit.as_deref(), Some(base));
        assert!(commit.starts_with("snapshot-"));
        if let Some((entered, resume)) = &self.diff_pause {
            entered.notify_one();
            drop(resume.acquire().await.unwrap());
        }
        Ok(cgear_contracts::CandidateDiffStats { files_changed: 2, insertions: 4, deletions: 1 })
    }

    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    async fn prewarm_project(&self, repo_root: &str) -> Result<(), WorkspaceBackendError> {
        self.prewarm_calls.lock().unwrap().push(repo_root.to_owned());
        Ok(())
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        thread_id: &ThreadId,
        _base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.prepare_calls.lock().unwrap().push(thread_id.to_string());
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: self.mount_path(thread_id),
            branch: Some(new_branch.unwrap_or("main").to_owned()),
            base_commit: Some("git-base-0".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj-1".to_owned(),
                branch: format!("branch-{thread_id}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:{thread_id}"),
                workspace_id: None,
                caller: Some(format!("thread:{thread_id}")),
                base_layerfs_commit: Some("lfs-base-0".to_owned()),
                last_commit_id: Some("lfs-lead-c42".to_owned()),
            }),
        })
    }

    async fn prepare_child_from_parent(
        &self,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.child_fork_calls.lock().unwrap().push((
            parent_binding.clone(),
            child_thread_id.to_string(),
            at_commit.map(str::to_owned),
            caller.to_owned(),
            new_branch.map(str::to_owned),
        ));
        let parent_meta = parent_binding.layerfs.as_ref().unwrap();
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: self.mount_path(child_thread_id),
            branch: parent_binding.branch.clone(),
            base_commit: parent_binding.base_commit.clone(),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: parent_meta.store.clone(),
                store_kind: parent_meta.store_kind,
                project: parent_meta.project.clone(),
                branch: format!("worker-{child_thread_id}"),
                parent_branch: Some(parent_meta.branch.clone()),
                workspace_handle: format!("host:{child_thread_id}"),
                workspace_id: None,
                caller: Some(caller.to_owned()),
                base_layerfs_commit: at_commit.map(str::to_owned),
                last_commit_id: at_commit.map(str::to_owned),
            }),
        })
    }

    async fn remount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let mut ws = binding.clone();
        let meta = ws.layerfs.as_mut().unwrap();
        meta.workspace_id = Some("new-live-id".into());
        meta.caller = Some(caller.to_owned());
        Ok(ws)
    }

    async fn restore_workspace_snapshot(
        &self,
        binding: &WorkspaceBinding,
        thread_id: &ThreadId,
        commit: &str,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if self.fail_switch.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return Err(WorkspaceBackendError::CommandFailed("mount failed".into()));
        }
        assert_eq!(caller, format!("thread:{thread_id}"));
        let mut ws = binding.clone();
        let meta = ws.layerfs.as_mut().unwrap();
        meta.parent_branch = Some(meta.branch.clone());
        meta.branch.push_str("-restored");
        meta.workspace_handle.push_str("-restored");
        meta.base_layerfs_commit = Some(commit.to_owned());
        meta.last_commit_id = Some(format!("{commit}-restored"));
        if let Some(pause) = &self.pause {
            pause.entered.notify_one();
            pause.resume.notified().await;
        }
        Ok(ws)
    }

    async fn commit_workspace_state(
        &self,
        _binding: &WorkspaceBinding,
        message: &str,
        _caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        Ok(Some(format!("snapshot-{message}")))
    }

    async fn retire_workspace_branch(
        &self,
        binding: &WorkspaceBinding,
        _caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.removed_handles.lock().unwrap().push(binding.layerfs.as_ref().unwrap().workspace_handle.clone());
        Ok(())
    }

    async fn remove_worktree(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        let key = binding
            .layerfs
            .as_ref()
            .map(|m| m.workspace_handle.clone())
            .unwrap_or_else(|| binding.root_path.clone());
        self.removed_handles.lock().unwrap().push(key);
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: path.to_owned(),
            branch: None,
            base_commit: None,
            repositories: Vec::new(),
            layerfs: None,
        })
    }
}

#[tokio::test]
async fn delegated_worker_from_layerfs_lead_forks_from_parent_commit_with_caller() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_lfs_tree", "/repo/lfs-tree").await;
    let topic_id = cgear_contracts::TopicId::new("top_lfs");
    let lead_id = ThreadId::new("thr_lead_lfs");
    let lead_run_id = RunId::new("run_lead_lfs");
    let child_id = ThreadId::new("thr_worker_lfs");

    let topic_receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: topic_id.to_string(),
            title: "LayerFS Topic".to_owned(),
            brief_md: "coordinate".to_owned(),
            lead_thread_id: lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi-mock"),
            model_selection: model_selection("pi-mock"),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id: project_id.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("create topic");
    assert_eq!(topic_receipt.status, CommandReceiptStatus::Accepted);

    let send_receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            run_id: lead_run_id.clone(),
            text: "coordinate".to_owned(),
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
        .expect("send lead turn");
    assert_eq!(send_receipt.status, CommandReceiptStatus::Accepted, "{:?}", send_receipt.error);

    let lead_binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-rec/thr_lead_lfs".to_owned(),
        branch: Some("lead-git".to_owned()),
        base_commit: Some("git-base-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj-1".to_owned(),
            branch: "lead-lfs-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:lead".to_owned(),
            workspace_id: None,
            caller: Some("topic:top_lfs:lead:thr_lead_lfs".to_owned()),
            base_layerfs_commit: Some("lfs-base-0".to_owned()),
            last_commit_id: Some("lfs-lead-c42".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_binding).unwrap();
    }

    let delegate_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_lfs_child"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: child_id.clone(),
            child_run_id: RunId::new("run_worker_lfs"),
            title: "Worker".to_owned(),
            task: "Do work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-lfs-child-1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate worker");
    assert_eq!(delegate_receipt.status, CommandReceiptStatus::Accepted, "{:?}", delegate_receipt.error);

    let child_forks = backend.child_fork_calls.lock().unwrap().clone();
    assert_eq!(child_forks.len(), 1, "expected prepare_child_from_parent_for to be called once");
    assert!(backend.prepare_calls.lock().unwrap().is_empty(), "must not fall back to prepare_worktree_for");
    assert!(backend.prewarm_calls.lock().unwrap().is_empty(), "must skip prewarm when parent is already LayerFS-bound");

    let (got_parent, got_child_id, got_at_commit, got_caller, got_new_branch) = &child_forks[0];
    assert_eq!(got_parent, &lead_binding);
    assert_eq!(got_child_id, "thr_worker_lfs");
    assert_eq!(got_at_commit.as_deref(), Some("lfs-lead-c42"));
    assert_eq!(got_caller, "topic:top_lfs:worker:thr_worker_lfs");
    assert_eq!(got_new_branch, &None);

    let child_ws = orch
        .get_thread_shell(&child_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("child workspace");
    let child_meta = child_ws.layerfs.expect("child layerfs meta");
    assert_eq!(child_meta.parent_branch.as_deref(), Some("lead-lfs-branch"));
    assert_eq!(child_meta.caller.as_deref(), Some("topic:top_lfs:worker:thr_worker_lfs"));
    assert_eq!(child_meta.base_layerfs_commit.as_deref(), Some("lfs-lead-c42"));
}

#[tokio::test]
async fn delegated_worker_from_non_layerfs_lead_uses_prepare_worktree_for() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_lfs_plain_lead", "/repo/lfs-plain-lead").await;
    let topic_id = cgear_contracts::TopicId::new("top_plain");
    let lead_id = ThreadId::new("thr_lead_plain");
    let lead_run_id = RunId::new("run_lead_plain");
    let child_id = ThreadId::new("thr_worker_plain");

    let topic_receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: topic_id.to_string(),
            title: "Plain Lead Topic".to_owned(),
            brief_md: "coordinate".to_owned(),
            lead_thread_id: lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi-mock"),
            model_selection: model_selection("pi-mock"),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id: project_id.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("create topic");
    assert_eq!(topic_receipt.status, CommandReceiptStatus::Accepted);

    let send_receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            run_id: lead_run_id.clone(),
            text: "coordinate".to_owned(),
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
        .expect("send lead turn");
    assert_eq!(send_receipt.status, CommandReceiptStatus::Accepted, "{:?}", send_receipt.error);

    let delegate_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_plain_child"),
            parent_thread_id: lead_id,
            parent_run_id: lead_run_id,
            child_thread_id: child_id.clone(),
            child_run_id: RunId::new("run_worker_plain"),
            title: "Worker".to_owned(),
            task: "Do work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-plain-child-1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate worker");
    assert_eq!(delegate_receipt.status, CommandReceiptStatus::Accepted, "{:?}", delegate_receipt.error);
    assert!(backend.child_fork_calls.lock().unwrap().is_empty());
    assert_eq!(backend.prepare_calls.lock().unwrap().as_slice(), &["thr_worker_plain"]);
    assert_eq!(backend.prewarm_calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn thread_fork_from_layerfs_thread_uses_prepare_child_from_parent() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_lfs_fork", "/repo/lfs-fork").await;
    let source_id = ThreadId::new("thr_src_lfs");
    let forked_id = ThreadId::new("thr_forked_lfs");

    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: source_id.clone(),
            project_id: Some(project_id),
            title: "Source".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hi".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create source");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted, "{:?}", create_receipt.error);
    backend.prepare_calls.lock().unwrap().clear();
    backend.prewarm_calls.lock().unwrap().clear();

    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: source_id,
            new_thread_id: forked_id.clone(),
            up_to_run_id: None,
            title: Some("Forked".to_owned()),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            side_chat: false,
        })
        .await
        .expect("fork thread");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted, "{:?}", fork_receipt.error);
    assert!(backend.prepare_calls.lock().unwrap().is_empty());
    assert!(backend.prewarm_calls.lock().unwrap().is_empty());
    let calls = backend.child_fork_calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "thr_forked_lfs");
    assert_eq!(calls[0].2.as_deref(), Some("lfs-lead-c42"));
    assert_eq!(calls[0].3, "thread:thr_forked_lfs");
}

#[tokio::test]
async fn thread_fork_at_turn_uses_historical_layerfs_commit_and_truncates_history() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_lfs_turn_fork", "/repo/lfs-turn-fork").await;
    let source_id = ThreadId::new("thr_src_lfs_turn");

    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: source_id.clone(),
            project_id: Some(project_id),
            title: "Turn Fork Source".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("turn 1 prompt".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create source");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted, "{:?}", create_receipt.error);

    let (run1_id, handle) = {
        let db = orch.db().lock().unwrap();
        let runs = ProjectionStore::list_runs(db.connection(), &source_id).unwrap();
        assert_eq!(runs.len(), 1);
        let thread = ProjectionStore::get_thread_shell(db.connection(), &source_id)
            .unwrap()
            .unwrap();
        let handle = thread
            .workspace
            .unwrap()
            .layerfs
            .unwrap()
            .workspace_handle;
        (runs[0].id.clone(), handle)
    };

    // Complete Turn 1 with assistant reply and checkpoint lfs-commit-1.
    let now1 = IsoDateTime::new("2027-01-01T10:00:00.000Z");
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut run1 = ProjectionStore::get_run(tx, &run1_id)?.expect("run 1");
            run1.status = RunStatus::Completed;
            run1.completed_at = Some(now1.clone());
            ProjectionStore::upsert_run(tx, &run1)?;
            tx.execute(
                "UPDATE threads SET active_run_id = NULL, status = 'idle' WHERE id = ?1",
                [source_id.as_str()],
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &cgear_contracts::TurnItem::AssistantMessage {
                    id: cgear_contracts::TurnItemId::new("item_t1_asst"),
                    thread_id: source_id.clone(),
                    run_id: Some(run1_id.clone()),
                    text: "turn 1 reply".to_owned(),
                    streaming: false,
                    created_at: now1.clone(),
                    updated_at: now1.clone(),
                },
            )?;
            let cp1_id = format!("cp_{run1_id}");
            ProjectionStore::upsert_checkpoint(
                tx,
                &cgear_contracts::CheckpointRecord {
                    id: cp1_id.clone(),
                    thread_id: source_id.clone(),
                    run_id: run1_id.clone(),
                    git_ref: "refs/cgear/cp/1".to_owned(),
                    tree_sha: Some("tree-1".to_owned()),
                    layerfs_commit_id: None,
                    status: CheckpointStatus::Captured,
                    error: None,
                    created_at: now1.clone(),
                },
            )?;
            ProjectionStore::record_checkpoint_layerfs_commit(
                tx,
                &cp1_id,
                &source_id,
                Some(&handle),
                "lfs-commit-1",
            )?;
            Ok(())
        })
        .unwrap();
    }

    // Add and complete Turn 2 with checkpoint lfs-commit-2 (advances last_commit_id).
    let run2_id = RunId::new("run_lfs_turn_2");
    let send2 = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: source_id.clone(),
            run_id: run2_id.clone(),
            text: "turn 2 prompt".to_owned(),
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
        .expect("send turn 2");
    assert_eq!(send2.status, CommandReceiptStatus::Accepted, "{:?}", send2.error);

    let now2 = IsoDateTime::new("2027-01-01T10:01:00.000Z");
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut run2 = ProjectionStore::get_run(tx, &run2_id)?.expect("run 2");
            run2.status = RunStatus::Completed;
            run2.completed_at = Some(now2.clone());
            ProjectionStore::upsert_run(tx, &run2)?;
            tx.execute(
                "UPDATE threads SET active_run_id = NULL, status = 'idle' WHERE id = ?1",
                [source_id.as_str()],
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &cgear_contracts::TurnItem::AssistantMessage {
                    id: cgear_contracts::TurnItemId::new("item_t2_asst"),
                    thread_id: source_id.clone(),
                    run_id: Some(run2_id.clone()),
                    text: "turn 2 reply".to_owned(),
                    streaming: false,
                    created_at: now2.clone(),
                    updated_at: now2.clone(),
                },
            )?;
            let cp2_id = format!("cp_{run2_id}");
            ProjectionStore::upsert_checkpoint(
                tx,
                &cgear_contracts::CheckpointRecord {
                    id: cp2_id.clone(),
                    thread_id: source_id.clone(),
                    run_id: run2_id.clone(),
                    git_ref: "refs/cgear/cp/2".to_owned(),
                    tree_sha: Some("tree-2".to_owned()),
                    layerfs_commit_id: None,
                    status: CheckpointStatus::Captured,
                    error: None,
                    created_at: now2.clone(),
                },
            )?;
            ProjectionStore::record_checkpoint_layerfs_commit(
                tx,
                &cp2_id,
                &source_id,
                Some(&handle),
                "lfs-commit-2",
            )?;
            Ok(())
        })
        .unwrap();
    }

    // Confirm checkpoints expose layerfs_commit_id / camelCase layerfsCommitId.
    {
        let db = orch.db().lock().unwrap();
        let cps = ProjectionStore::list_checkpoints(db.connection(), &source_id).unwrap();
        assert_eq!(cps.len(), 2);
        assert_eq!(cps[0].layerfs_commit_id.as_deref(), Some("lfs-commit-1"));
        assert_eq!(cps[1].layerfs_commit_id.as_deref(), Some("lfs-commit-2"));
        let json = serde_json::to_value(&cps[0]).unwrap();
        assert_eq!(json.get("layerfsCommitId").and_then(|v| v.as_str()), Some("lfs-commit-1"));
    }

    backend.prepare_calls.lock().unwrap().clear();
    backend.prewarm_calls.lock().unwrap().clear();
    backend.child_fork_calls.lock().unwrap().clear();

    // Fork at Turn 1 without passing explicit workspace_mode/workspace_backend:
    // server must still inherit LayerFS from source and pass lfs-commit-1 (not lfs-commit-2).
    let forked_id = ThreadId::new("thr_forked_lfs_turn_1");
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: source_id.clone(),
            new_thread_id: forked_id.clone(),
            up_to_run_id: Some(run1_id.clone()),
            title: Some("Fork at Turn 1".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork at turn 1");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted, "{:?}", fork_receipt.error);

    assert!(backend.prepare_calls.lock().unwrap().is_empty());
    assert!(backend.prewarm_calls.lock().unwrap().is_empty());
    let calls = backend.child_fork_calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "thr_forked_lfs_turn_1");
    assert_eq!(calls[0].2.as_deref(), Some("lfs-commit-1"));
    assert_eq!(calls[0].3, "thread:thr_forked_lfs_turn_1");

    // Verify forked thread has only Turn 1 runs/items and exact base_layerfs_commit.
    let db = orch.db().lock().unwrap();
    let forked_shell = ProjectionStore::get_thread_shell(db.connection(), &forked_id)
        .unwrap()
        .expect("forked thread");
    assert_eq!(forked_shell.forked_from_run_id.as_ref(), Some(&run1_id));
    assert_eq!(
        forked_shell
            .workspace
            .as_ref()
            .and_then(|w| w.layerfs.as_ref())
            .and_then(|m| m.base_layerfs_commit.as_deref()),
        Some("lfs-commit-1")
    );
    let forked_runs = ProjectionStore::list_runs(db.connection(), &forked_id).unwrap();
    assert_eq!(forked_runs.len(), 1);
    let forked_items = ProjectionStore::list_turn_items(db.connection(), &forked_id).unwrap();
    let forked_texts: Vec<&str> = forked_items
        .iter()
        .filter_map(|item| match item {
            cgear_contracts::TurnItem::UserMessage { text, .. }
            | cgear_contracts::TurnItem::AssistantMessage { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(forked_texts, vec!["turn 1 prompt", "turn 1 reply"]);

    // Source thread stays completely untouched.
    let src_shell = ProjectionStore::get_thread_shell(db.connection(), &source_id)
        .unwrap()
        .expect("source thread");
    assert_eq!(
        src_shell
            .workspace
            .as_ref()
            .and_then(|w| w.layerfs.as_ref())
            .and_then(|m| m.last_commit_id.as_deref()),
        Some("lfs-commit-2")
    );
    assert_eq!(ProjectionStore::list_runs(db.connection(), &source_id).unwrap().len(), 2);
    assert_eq!(ProjectionStore::list_checkpoints(db.connection(), &source_id).unwrap().len(), 2);
    assert_eq!(ProjectionStore::list_turn_items(db.connection(), &source_id).unwrap().len(), 4);
}

async fn create_layerfs_thread(orch: &Orchestrator) -> ThreadId {
    let project = create_project(orch, "rollback", "/repo/rollback").await;
    let thread = ThreadId::new("rollback-thread");
    let mut create = shared_thread(project, thread.clone());
    if let OrchestrationCommand::ThreadCreate { workspace_mode, workspace_backend, .. } = &mut create {
        *workspace_mode = Some(WorkspaceMode::Worktree);
        *workspace_backend = Some(WorkspaceBackendKind::Layerfs);
    }
    assert_eq!(orch.dispatch(create).await.unwrap().status, CommandReceiptStatus::Accepted);
    thread
}

async fn wait_for_layerfs_capture(orch: &Orchestrator, thread: &ThreadId, run: &RunId) {
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_captured_run_layerfs_commit(db.connection(), thread, run).unwrap().is_some()
            && !ProjectionStore::is_run_layerfs_capture_pending(db.connection(), thread, run).unwrap()
    }).await;
}

#[tokio::test]
async fn follow_up_remounts_preserved_branch_and_refreshes_shared_binding() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    orch.set_checkpoint_engine(Arc::new(MockCheckpointEngine::default()));
    let provider = RecordingProvider::new("pi-mock", true);
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(provider.clone()), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    let thread = create_layerfs_thread(&orch).await;
    let first = RunId::generate();
    orch.dispatch(edit_file(thread.clone(), first.clone())).await.unwrap();
    wait_for_layerfs_capture(&orch, &thread, &first).await;

    let side = ThreadId::generate();
    let fork = orch.dispatch(OrchestrationCommand::ThreadFork {
        command_id: CommandId::generate(), source_thread_id: thread.clone(),
        new_thread_id: side.clone(), up_to_run_id: None, title: None,
        workspace_mode: None, workspace_backend: None, side_chat: true,
    }).await.unwrap();
    assert_eq!(fork.error, None);
    let before = orch.get_thread_shell(&thread).unwrap().unwrap().workspace.unwrap();
    let meta = before.layerfs.unwrap();
    ProjectionStore::record_layerfs_unmount(
        orch.db().lock().unwrap().connection(), &meta.workspace_handle,
    ).unwrap();
    let follow_up = RunId::generate();
    orch.dispatch(edit_file(thread.clone(), follow_up.clone())).await.unwrap();
    wait_for_layerfs_capture(&orch, &thread, &follow_up).await;
    for id in [&thread, &side] {
        let ws = orch.get_thread_shell(id).unwrap().unwrap().workspace.unwrap();
        let refreshed = ws.layerfs.unwrap();
        assert_eq!(refreshed.workspace_id.as_deref(), Some("new-live-id"));
        assert_eq!(refreshed.branch, meta.branch);
    }
    assert_eq!(provider.state.lock().unwrap().started_cwds.len(), 2);
    assert!(backend.removed_handles.lock().unwrap().is_empty());
    worker.shutdown().await;
}

#[tokio::test]
async fn delete_reaps_only_the_owners_external_cargo_caches() {
    use sha2::{Digest, Sha256};

    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    let thread = create_layerfs_thread(&orch).await;
    let mut ws = orch.get_thread_shell(&thread).unwrap().unwrap().workspace.unwrap();
    let base = std::env::temp_dir().join(format!("cgear-reap-{}", uuid::Uuid::new_v4()));
    ws.root_path = base.join(thread.as_str()).to_string_lossy().into_owned();
    ProjectionStore::update_thread_workspace(orch.db().lock().unwrap().connection(), &thread, &ws).unwrap();
    let key = hex::encode(&Sha256::digest(&ws.root_path)[..16]);
    let full = base.join(".cargo-targets").join(&key);
    let sandboxed = std::env::temp_dir().join(format!("cgear-cargo-{key}"));
    let sibling = base.join(".cargo-targets/another-mount");
    for path in [&full, &sandboxed, &sibling] {
        std::fs::create_dir_all(path).unwrap();
        std::fs::write(path.join("artifact"), "build").unwrap();
    }
    assert!(!orch.reap_owned_layerfs_workspace(&thread, &ws).await.unwrap());
    assert!(full.exists() && sandboxed.exists());
    let receipt = orch.dispatch(OrchestrationCommand::ThreadDelete {
        command_id: CommandId::generate(), thread_id: thread, only_if_unused: false,
    }).await.unwrap();
    assert_eq!(receipt.error, None);
    assert_eq!(backend.removed_handles.lock().unwrap().as_slice(), &[ws.layerfs.unwrap().workspace_handle]);
    assert!(!full.exists() && !sandboxed.exists());
    assert!(sibling.join("artifact").exists());
    std::fs::remove_dir_all(base).unwrap();
}

#[tokio::test]
async fn dropping_rollback_caller_keeps_mount_reserved_until_publication_and_cleanup() {
    let orch = make_orchestrator();
    let pause = Arc::new(SwitchPause::default());
    let backend = RecordingChildForkBackend { pause: Some(pause.clone()), ..Default::default() };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    orch.set_checkpoint_engine(Arc::new(MockCheckpointEngine::default()));
    let gate = Arc::new(tokio::sync::RwLock::new(()));
    let reservation = gate.clone();
    orch.set_rollback_reservation(move |_| Ok(reservation.clone().try_write_owned()?));
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(RecordingProvider::new("pi-mock", true)), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    let thread = create_layerfs_thread(&orch).await;
    let run = RunId::generate();
    orch.dispatch(edit_file(thread.clone(), run.clone())).await.unwrap();
    wait_for_layerfs_capture(&orch, &thread, &run).await;

    // The HTTP handler goes away while the backend is switching the mount.
    let mut request = Box::pin(orch.execute_checkpoint_rollback(&thread, &run));
    tokio::select! {
        result = &mut request => panic!("rollback returned before mount switch: {result:?}"),
        _ = pause.entered.notified() => {}
    }
    drop(request);
    assert!(gate.try_read().is_err(), "workspace writers must still be excluded");
    let mut visit = Box::pin(orch.dispatch(OrchestrationCommand::ThreadVisit {
        command_id: CommandId::generate(),
        thread_id: thread.clone(),
    }));
    assert!(tokio::time::timeout(Duration::ZERO, &mut visit).await.is_err());
    pause.resume.notify_one();
    tokio::time::timeout(Duration::from_secs(5), visit).await.unwrap().unwrap();
    assert!(gate.try_read().is_ok());
    let detail = orch.get_thread_detail(&thread).unwrap().unwrap();
    let meta = detail.thread.workspace.unwrap().layerfs.unwrap();
    assert_eq!(meta.workspace_handle, format!("host:{thread}-restored"));
    assert_eq!(meta.last_commit_id, Some(format!("snapshot-cgear: turn {run} checkpoint-restored")));
    assert_eq!(detail.checkpoints[0].layerfs_commit_id, meta.last_commit_id);
    assert_eq!(*backend.removed_handles.lock().unwrap(), vec![format!("host:{thread}")]);
    worker.shutdown().await;
}

#[tokio::test]
async fn failed_layerfs_capture_settlement_retries_without_repeating_capture_or_blocking_next_turn() {
    let orch = make_orchestrator();
    let backend = RecordingCommitBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    orch.set_checkpoint_engine(Arc::new(MockCheckpointEngine::default()));
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(RecordingProvider::new("pi-mock", true)), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    let thread = create_layerfs_thread(&orch).await;
    let first = RunId::generate();
    let second = RunId::generate();
    let sql = |stmt| orch.db().lock().unwrap().connection().execute_batch(stmt).unwrap();
    sql("CREATE TEMP TRIGGER fail_capture_settlement BEFORE UPDATE OF status ON effect_outbox
         WHEN OLD.effect_type = 'captureCheckpoint' AND OLD.status = 'running' AND NEW.status = 'succeeded'
         BEGIN SELECT RAISE(ABORT, 'transient settlement failure'); END;");
    orch.dispatch(edit_file(thread.clone(), first.clone())).await.unwrap();
    // On this single-thread runtime the effect attempts settlement immediately
    // after publishing its commit, before yielding to the retry timer.
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_captured_run_layerfs_commit(db.connection(), &thread, &first).unwrap().is_some()
    }).await;
    sql("DROP TRIGGER fail_capture_settlement");
    let status = || orch.db().lock().unwrap().connection().query_row(
        "SELECT status FROM effect_outbox WHERE effect_type = 'captureCheckpoint'
         AND json_extract(payload_json, '$.runId') = ?1",
        [first.as_str()], |row| row.get::<_, String>(0),
    ).unwrap();
    assert_eq!(status(), "running");
    orch.dispatch(edit_file(thread.clone(), second.clone())).await.unwrap();
    wait_for_layerfs_capture(&orch, &thread, &second).await;
    assert_eq!(status(), "succeeded");
    assert_eq!(backend.commits.lock().unwrap().len(), 2);
    worker.shutdown().await;
}

#[tokio::test]
async fn layerfs_rollback_publishes_new_commit_for_repeated_restore_and_fork() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    let engine = MockCheckpointEngine::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    orch.set_checkpoint_engine(Arc::new(engine.clone()));
    let registry = ProviderRegistry::new();
    let provider = RecordingProvider::new("pi-mock", true);
    registry.register(Arc::new(provider.clone()), "Mock Pi", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    let thread = create_layerfs_thread(&orch).await;
    let run = RunId::generate();
    let later = RunId::generate();
    for id in [&run, &later] {
        orch.dispatch(edit_file(thread.clone(), id.clone())).await.unwrap();
        wait_for_layerfs_capture(&orch, &thread, id).await;
    }

    // Native history rewinds once. A failed mount keeps the original binding and
    // the retry resumes at file restore without rewinding a second time.
    let original = orch.get_thread_shell(&thread).unwrap().unwrap().workspace;
    backend.fail_switch.store(true, std::sync::atomic::Ordering::SeqCst);
    let error = orch.execute_checkpoint_rollback(&thread, &run).await.unwrap_err();
    assert!(error.to_string().contains("mount failed"), "{error}");
    assert_eq!(orch.get_thread_shell(&thread).unwrap().unwrap().workspace, original);
    assert!(backend.removed_handles.lock().unwrap().is_empty());

    let mut commit = format!("snapshot-cgear: turn {run} checkpoint");
    for attempt in 0..2 {
        let before = orch.get_thread_shell(&thread).unwrap().unwrap().workspace.unwrap();
        orch.execute_checkpoint_rollback(&thread, &run).await.unwrap();
        let detail = orch.get_thread_detail(&thread).unwrap().unwrap();
        let after = detail.thread.workspace.unwrap();
        assert_eq!(after.root_path, before.root_path);
        let meta = after.layerfs.unwrap();
        assert_eq!(meta.base_layerfs_commit.as_ref(), Some(&commit));
        commit.push_str("-restored");
        assert_eq!(meta.last_commit_id.as_ref(), Some(&commit));
        let target = detail.checkpoints.iter().find(|cp| cp.run_id == run).unwrap();
        assert_eq!(target.layerfs_commit_id.as_ref(), Some(&commit));
        let db = orch.db().lock().unwrap();
        assert_eq!(ProjectionStore::get_latest_completed_run_id(db.connection(), &thread).unwrap().as_ref(), Some(&run));
        let retired = backend.removed_handles.lock().unwrap();
        if attempt == 0 {
            assert!(retired.is_empty(), "preserve the later turn for historical forks");
        } else {
            assert_eq!(*retired, vec![before.layerfs.unwrap().workspace_handle]);
        }
    }
    assert_eq!(provider.state.lock().unwrap().rewinds.len(), 1);
    assert!(engine.state.lock().unwrap().rollbacks.is_empty());
    let receipt = orch.dispatch(OrchestrationCommand::ThreadFork {
        command_id: CommandId::generate(), source_thread_id: thread, new_thread_id: ThreadId::generate(),
        up_to_run_id: Some(run), title: None, workspace_mode: None, workspace_backend: None, side_chat: false,
    }).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    assert_eq!(backend.child_fork_calls.lock().unwrap()[0].2.as_ref(), Some(&commit));
    worker.shutdown().await;
}

#[tokio::test]
async fn historical_fork_and_rollback_reject_missing_layerfs_snapshot() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_lfs_turn_fallback", "/repo/lfs-turn-fallback").await;
    let source_id = ThreadId::new("thr_src_lfs_fallback");

    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: source_id.clone(),
            project_id: Some(project_id),
            title: "Fallback Source".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("turn 1 prompt".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create source");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted);

    let (run1_id, handle) = {
        let db = orch.db().lock().unwrap();
        let runs = ProjectionStore::list_runs(db.connection(), &source_id).unwrap();
        let thread = ProjectionStore::get_thread_shell(db.connection(), &source_id)
            .unwrap()
            .unwrap();
        (runs[0].id.clone(), thread.workspace.unwrap().layerfs.unwrap().workspace_handle)
    };

    let now = IsoDateTime::new("2027-01-01T10:00:00.000Z");
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut thread = ProjectionStore::get_thread_shell(tx, &source_id)?.unwrap();
            thread.active_run_id = None;
            thread.status = ThreadStatus::Idle;
            ProjectionStore::upsert_thread(tx, &thread)?;
            let mut run1 = ProjectionStore::get_run(tx, &run1_id)?.expect("run 1");
            run1.status = RunStatus::Completed;
            run1.completed_at = Some(now.clone());
            ProjectionStore::upsert_run(tx, &run1)?;
            ProjectionStore::upsert_checkpoint(
                tx,
                &cgear_contracts::CheckpointRecord {
                    id: format!("cp_{run1_id}"),
                    thread_id: source_id.clone(),
                    run_id: run1_id.clone(),
                    git_ref: "refs/cgear/cp/1".to_owned(),
                    tree_sha: Some("tree-1".to_owned()),
                    layerfs_commit_id: None,
                    status: CheckpointStatus::Captured,
                    error: None,
                    created_at: now.clone(),
                },
            )?;
            // Advance parent HEAD via a separate run 2 checkpoint.
            let mut run2 = run1.clone();
            run2.id = RunId::new("run_lfs_fallback_2");
            run2.ordinal = 2;
            ProjectionStore::upsert_run(tx, &run2)?;
            let cp2_id = format!("cp_{}", run2.id);
            ProjectionStore::upsert_checkpoint(
                tx,
                &cgear_contracts::CheckpointRecord {
                    id: cp2_id.clone(),
                    thread_id: source_id.clone(),
                    run_id: run2.id.clone(),
                    git_ref: "refs/cgear/cp/2".to_owned(),
                    tree_sha: Some("tree-2".to_owned()),
                    layerfs_commit_id: None,
                    status: CheckpointStatus::Captured,
                    error: None,
                    created_at: IsoDateTime::new("2027-01-01T10:01:00.000Z"),
                },
            )?;
            ProjectionStore::record_checkpoint_layerfs_commit(
                tx,
                &cp2_id,
                &source_id,
                Some(&handle),
                "lfs-commit-latest",
            )?;
            Ok(())
        })
        .unwrap();
    }

    let err = orch.execute_checkpoint_rollback(&source_id, &run1_id).await.unwrap_err();
    assert!(err.to_string().contains("Missing LayerFS snapshot"), "{err}");
    assert!(err.to_string().contains("latest commit"));
    let fork = |target| OrchestrationCommand::ThreadFork {
        command_id: CommandId::generate(),
        source_thread_id: source_id.clone(),
        new_thread_id: ThreadId::generate(),
        up_to_run_id: target,
        title: None,
        workspace_mode: None,
        workspace_backend: None,
        side_chat: false,
    };
    let rejected = orch.dispatch(fork(Some(run1_id))).await.unwrap();
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert!(rejected.error.unwrap().contains("Missing LayerFS snapshot"));
    assert!(backend.child_fork_calls.lock().unwrap().is_empty());

    let latest = orch.dispatch(fork(None)).await.unwrap();
    assert_eq!(latest.status, CommandReceiptStatus::Accepted, "{:?}", latest.error);
    let calls = backend.child_fork_calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].2.as_deref(), Some("lfs-commit-latest"));
}

#[tokio::test]
async fn side_chat_default_inherits_parent_workspace_and_never_removes_parent_mount() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_sc_shared", "/repo/sc-shared").await;
    let parent_id = ThreadId::new("thr_sc_parent_shared");
    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            project_id: Some(project_id),
            title: "Parent".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hi".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create parent");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted);
    let parent_ws = orch
        .get_thread_shell(&parent_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("parent workspace");
    backend.prewarm_calls.lock().unwrap().clear();
    backend.prepare_calls.lock().unwrap().clear();

    // Default side_chat (workspace_mode: None) shares parent workspace verbatim.
    let side_id = ThreadId::new("thr_sc_shared_child");
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("fork shared side chat");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted, "{:?}", fork_receipt.error);
    assert!(backend.prewarm_calls.lock().unwrap().is_empty());
    assert!(backend.prepare_calls.lock().unwrap().is_empty());
    assert!(backend.child_fork_calls.lock().unwrap().is_empty());

    let side_ws = orch
        .get_thread_shell(&side_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("side chat workspace");
    assert_eq!(side_ws, parent_ws);

    // Deleting the shared side-chat must NOT remove the parent's workspace.
    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: side_id,
            only_if_unused: false,
        })
        .await
        .expect("delete shared side chat");
    assert_eq!(del_receipt.status, CommandReceiptStatus::Accepted);
    assert!(backend.removed_handles.lock().unwrap().is_empty());

    // A cascading delete releases the owner and its last alias. Reap the parent exactly once.
    let side_id_2 = ThreadId::new("thr_sc_shared_child_2");
    let fork_receipt_2 = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: side_id_2,
            up_to_run_id: None,
            title: Some("Side chat 2".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("fork shared side chat 2");
    assert_eq!(fork_receipt_2.status, CommandReceiptStatus::Accepted);
    let del_parent = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: parent_id,
            only_if_unused: false,
        })
        .await
        .expect("delete parent");
    assert_eq!(del_parent.status, CommandReceiptStatus::Accepted);
    assert_eq!(backend.removed_handles.lock().unwrap().as_slice(),
        &[parent_ws.layerfs.unwrap().workspace_handle]);
}

#[tokio::test]
async fn side_chat_cow_sandbox_from_layerfs_parent_isolates_and_cleans_up_on_delete() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_sc_sandbox", "/repo/sc-sandbox").await;
    let parent_id = ThreadId::new("thr_sc_parent_lfs");
    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            project_id: Some(project_id),
            title: "Parent".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hi".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create parent");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted);
    let parent_ws_before = orch
        .get_thread_shell(&parent_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("parent workspace");
    let parent_meta_before = parent_ws_before.layerfs.clone().expect("parent layerfs meta");
    backend.prewarm_calls.lock().unwrap().clear();
    backend.prepare_calls.lock().unwrap().clear();

    let side_id = ThreadId::new("thr_sc_sandbox_child");
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat (sandbox)".to_owned()),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            side_chat: true,
        })
        .await
        .expect("fork sandbox side chat");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted, "{:?}", fork_receipt.error);
    assert!(backend.prewarm_calls.lock().unwrap().is_empty());
    assert!(backend.prepare_calls.lock().unwrap().is_empty());

    let calls = backend.child_fork_calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "thr_sc_sandbox_child");
    assert_eq!(calls[0].2.as_deref(), Some("lfs-lead-c42"));
    assert_eq!(calls[0].3, "thread:thr_sc_sandbox_child");

    let side_shell = orch.get_thread_shell(&side_id).unwrap().unwrap();
    assert!(side_shell.side_chat);
    let side_ws = side_shell.workspace.expect("sandbox workspace");
    let side_meta = side_ws.layerfs.expect("sandbox layerfs meta");
    assert_ne!(side_meta.workspace_handle, parent_meta_before.workspace_handle);
    assert_eq!(side_meta.parent_branch.as_deref(), Some(parent_meta_before.branch.as_str()));
    assert_eq!(
        orch.get_thread_shell(&parent_id).unwrap().unwrap().workspace,
        Some(parent_ws_before.clone()),
        "parent workspace binding must remain untouched"
    );

    // Archiving a sandbox side-chat keeps its isolated workspace intact for unarchive.
    let archive_receipt = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: side_id.clone(),
        })
        .await
        .expect("archive sandbox side chat");
    assert_eq!(archive_receipt.status, CommandReceiptStatus::Accepted);
    assert!(backend.removed_handles.lock().unwrap().is_empty());

    // Deleting the sandbox side-chat removes ONLY its isolated handle, never the parent's.
    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: side_id,
            only_if_unused: false,
        })
        .await
        .expect("delete sandbox side chat");
    assert_eq!(del_receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        backend.removed_handles.lock().unwrap().as_slice(),
        &[side_meta.workspace_handle]
    );
    assert_eq!(
        orch.get_thread_shell(&parent_id).unwrap().unwrap().workspace,
        Some(parent_ws_before)
    );
}

#[tokio::test]
async fn side_chat_cow_sandbox_from_shared_parent_prepares_from_project_base() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_sc_from_shared", "/repo/sc-from-shared").await;
    let parent_id = ThreadId::new("thr_sc_parent_plain");
    let create_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            project_id: Some(project_id),
            title: "Shared Parent".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hi".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create shared parent");
    assert_eq!(create_receipt.status, CommandReceiptStatus::Accepted);

    let side_id = ThreadId::new("thr_sc_sandbox_from_shared");
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat (sandbox)".to_owned()),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            side_chat: true,
        })
        .await
        .expect("fork sandbox from shared parent");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted, "{:?}", fork_receipt.error);
    assert_eq!(backend.prewarm_calls.lock().unwrap().as_slice(), &["/repo/sc-from-shared"]);
    assert_eq!(backend.prepare_calls.lock().unwrap().as_slice(), &["thr_sc_sandbox_from_shared"]);
    assert!(backend.child_fork_calls.lock().unwrap().is_empty());

    let side_ws = orch
        .get_thread_shell(&side_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("sandbox workspace");
    assert_eq!(side_ws.backend, WorkspaceBackendKind::Layerfs);
    assert_eq!(side_ws.mode, WorkspaceMode::Worktree);
    assert_eq!(side_ws.layerfs.unwrap().workspace_handle, "host:thr_sc_sandbox_from_shared");
    assert_eq!(
        orch.get_thread_shell(&parent_id).unwrap().unwrap().workspace.map(|w| w.mode),
        Some(WorkspaceMode::Shared)
    );
}

#[tokio::test]
async fn side_chat_deleting_handed_off_layerfs_workspace_never_removes_it() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));

    let project_id = create_project(&orch, "proj_sc_handoff", "/repo/sc-handoff").await;
    let parent_id = ThreadId::new("thr_sc_handoff_parent");
    let worker_id = ThreadId::new("thr_sc_handoff_worker");

    // Parent thread uses shared workspace.
    let create_parent = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Parent".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hi".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create parent");
    assert_eq!(create_parent.status, CommandReceiptStatus::Accepted);

    // Worker thread owns an isolated LayerFS workspace.
    let create_worker = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: worker_id.clone(),
            project_id: Some(project_id),
            title: "Worker".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create worker");
    assert_eq!(create_worker.status, CommandReceiptStatus::Accepted);
    let worker_ws = orch
        .get_thread_shell(&worker_id)
        .unwrap()
        .unwrap()
        .workspace
        .expect("worker workspace");

    // Ordinary shared Side-Chat starts with no worktree.
    let side_id = ThreadId::new("thr_sc_handoff_target");
    let fork_side = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id,
            new_thread_id: side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .expect("fork shared side chat");
    assert_eq!(fork_side.status, CommandReceiptStatus::Accepted);

    // Hand off the worker's LayerFS workspace into the shared Side-Chat.
    let handed_off = orch
        .handoff_worktree(&worker_id, &side_id, None)
        .expect("handoff worktree to side chat");
    assert_eq!(handed_off, worker_ws);

    // Closing/deleting the unused Side-Chat must NOT delete the handed-off workspace.
    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: side_id,
            only_if_unused: true,
        })
        .await
        .expect("delete side chat");
    assert_eq!(del_receipt.status, CommandReceiptStatus::Accepted);
    assert!(
        backend.removed_handles.lock().unwrap().is_empty(),
        "deleting a side-chat with a handed-off LayerFS workspace must not call remove_worktree"
    );
}

#[tokio::test]
async fn from_snapshot_rejected_in_orchestrator_v1() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend));

    let project_id = create_project(&orch, "proj_v1_snap", "/repo/v1-snap").await;
    let lead_id = ThreadId::new("thr_v1_lead");
    let lead_run_id = RunId::new("run_v1_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: Some(WorkspaceBackendKind::Layerfs),
        link_origin: None,
        output_schema: None,
    })
    .await
    .expect("create lead");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "start".to_owned(),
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
    .expect("start lead run");

    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_v1_snap"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id,
            child_thread_id: ThreadId::new("thr_v1_child"),
            child_run_id: RunId::new("run_v1_child"),
            title: "Snap child".to_owned(),
            task: "Do work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch v1 fromSnapshot");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        receipt.error.as_deref().unwrap_or("").contains("Orchestrator v2"),
        "expected v2 gate error, got: {:?}",
        receipt.error
    );
}

#[tokio::test]
async fn from_snapshot_rejected_when_layerfs_backend_unavailable() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_v2_nolfs", "/repo/v2-nolfs").await;
    let lead_id = ThreadId::new("thr_v2_nolfs_lead");
    let lead_run_id = RunId::new("run_v2_nolfs_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .expect("create lead");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "start".to_owned(),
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
    .expect("start lead run");

    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_v2_nolfs"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id,
            child_thread_id: ThreadId::new("thr_v2_nolfs_child"),
            child_run_id: RunId::new("run_v2_nolfs_child"),
            title: "Snap child".to_owned(),
            task: "Do work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch v2 without backend");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        receipt
            .error
            .as_deref()
            .unwrap_or("")
            .contains("workspace_backend_unavailable"),
        "expected fail-closed unavailable error, got: {:?}",
        receipt.error
    );
}

#[tokio::test]
async fn from_snapshot_chains_worker_a_snapshot_into_worker_b_and_rejects_cross_scope() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_a = create_project(&orch, "proj_v2_a", "/repo/v2-a").await;
    let project_b = create_project(&orch, "proj_v2_b", "/repo/v2-b").await;
    let topic_a = cgear_contracts::TopicId::new("top_v2_a");
    let lead_a = ThreadId::new("thr_lead_v2_a");
    let lead_a_run = RunId::new("run_lead_v2_a");

    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_a.clone(),
        slug: topic_a.to_string(),
        title: "Topic A".to_owned(),
        brief_md: "chain".to_owned(),
        lead_thread_id: lead_a.clone(),
        provider_instance_id: ProviderInstanceId::new("pi-mock"),
        model_selection: model_selection("pi-mock"),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![cgear_contracts::TopicProjectLinkInput {
            project_id: project_a.clone(),
            is_primary: true,
            note: String::new(),
        }],
    })
    .await
    .expect("create topic A");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_a.clone(),
        run_id: lead_a_run.clone(),
        text: "chain".to_owned(),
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
    .expect("start lead A run");

    let lead_a_binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-rec/thr_lead_v2_a".to_owned(),
        branch: Some("lead-a-git".to_owned()),
        base_commit: Some("git-a-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_v2_a".to_owned(),
            branch: "lead-a-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:lead-a".to_owned(),
            workspace_id: None,
            caller: Some("topic:top_v2_a:lead:thr_lead_v2_a".to_owned()),
            base_layerfs_commit: Some("lfs-base-a".to_owned()),
            last_commit_id: Some("lfs-lead-a-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_a, &lead_a_binding).unwrap();
    }

    // Delegate Worker A on LayerFS.
    let worker_a_id = ThreadId::new("thr_worker_v2_a");
    let worker_a_run = RunId::new("run_worker_v2_a");
    let task_a_id = cgear_contracts::DelegatedTaskId::new("task_worker_v2_a");
    let rec_a = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_a_id.clone(),
            parent_thread_id: lead_a.clone(),
            parent_run_id: lead_a_run.clone(),
            child_thread_id: worker_a_id.clone(),
            child_run_id: worker_a_run.clone(),
            title: "Worker A".to_owned(),
            task: "Build stage A".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-a".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate worker A");
    assert_eq!(rec_a.status, CommandReceiptStatus::Accepted, "{:?}", rec_a.error);

    // Record a checkpoint with Worker A's LayerFS snapshot commit.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cp_worker_a_1",
                    worker_a_id.as_str(),
                    worker_a_run.as_str(),
                    "refs/cgear/cp/worker-a-1",
                    "captured",
                    "lfs-worker-a-c7",
                    "2027-01-01T12:00:00.000Z"
                ],
            )
            .unwrap();
    }

    // Verify snapshot receipt resolution and completion wake text.
    let task_a = orch.get_delegated_task(&task_a_id).unwrap().expect("task A");
    let snap_a = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::resolve_task_workspace_snapshot(db.connection(), &task_a)
            .unwrap()
            .expect("worker A workspace snapshot")
    };
    assert_eq!(snap_a.layerfs_commit_id, "lfs-worker-a-c7");
    let wake_text =
        cgear_core::orchestrator::format_delegated_completion_wake_with_snapshot(&task_a, Some(&snap_a));
    assert!(
        wake_text.contains("lfs-worker-a-c7"),
        "expected completion wake to include layerfsCommitId, got: {wake_text}"
    );

    // Delegate Worker B directly from Worker A's snapshot commit.
    backend.child_fork_calls.lock().unwrap().clear();
    backend.prepare_calls.lock().unwrap().clear();
    let worker_b_id = ThreadId::new("thr_worker_v2_b");
    let rec_b = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_worker_v2_b"),
            parent_thread_id: lead_a.clone(),
            parent_run_id: lead_a_run.clone(),
            child_thread_id: worker_b_id.clone(),
            child_run_id: RunId::new("run_worker_v2_b"),
            title: "Worker B".to_owned(),
            task: "Continue from A".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-b".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: worker_a_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-worker-a-c7".to_owned()),
            }),
        })
        .await
        .expect("delegate worker B fromSnapshot");
    assert_eq!(rec_b.status, CommandReceiptStatus::Accepted, "{:?}", rec_b.error);

    let child_forks = backend.child_fork_calls.lock().unwrap().clone();
    assert_eq!(child_forks.len(), 1);
    assert!(backend.prepare_calls.lock().unwrap().is_empty());
    assert_eq!(child_forks[0].2.as_deref(), Some("lfs-worker-a-c7"));
    assert_eq!(
        child_forks[0].0.layerfs.as_ref().unwrap().branch,
        snap_a.branch.as_deref().unwrap()
    );

    // Reject unrecorded layerfsCommitId.
    let rec_bad_commit = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_bad_commit"),
            parent_thread_id: lead_a.clone(),
            parent_run_id: lead_a_run.clone(),
            child_thread_id: ThreadId::new("thr_worker_bad_commit"),
            child_run_id: RunId::new("run_worker_bad_commit"),
            title: "Bad commit".to_owned(),
            task: "Should fail".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: worker_a_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-forged-commit".to_owned()),
            }),
        })
        .await
        .expect("dispatch forged commit");
    assert_eq!(rec_bad_commit.status, CommandReceiptStatus::Rejected);

    // Reject isolation: shared with fromSnapshot.
    let rec_shared = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_shared_snap"),
            parent_thread_id: lead_a.clone(),
            parent_run_id: lead_a_run.clone(),
            child_thread_id: ThreadId::new("thr_worker_shared_snap"),
            child_run_id: RunId::new("run_worker_shared_snap"),
            title: "Shared snap".to_owned(),
            task: "Should fail".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: worker_a_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch shared snap");
    assert_eq!(rec_shared.status, CommandReceiptStatus::Rejected);

    // Reject cross-Topic snapshot (same project, different Topic).
    let topic_b = cgear_contracts::TopicId::new("top_v2_b");
    let lead_b = ThreadId::new("thr_lead_v2_b");
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_b.clone(),
        slug: topic_b.to_string(),
        title: "Topic B".to_owned(),
        brief_md: "other".to_owned(),
        lead_thread_id: lead_b.clone(),
        provider_instance_id: ProviderInstanceId::new("pi-mock"),
        model_selection: model_selection("pi-mock"),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![cgear_contracts::TopicProjectLinkInput {
            project_id: project_a.clone(),
            is_primary: true,
            note: String::new(),
        }],
    })
    .await
    .expect("create topic B");
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_b, &lead_a_binding).unwrap();
    }
    let rec_cross_topic = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_cross_topic"),
            parent_thread_id: lead_a.clone(),
            parent_run_id: lead_a_run.clone(),
            child_thread_id: ThreadId::new("thr_worker_cross_topic"),
            child_run_id: RunId::new("run_worker_cross_topic"),
            title: "Cross topic".to_owned(),
            task: "Should fail".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_b,
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch cross topic");
    assert_eq!(rec_cross_topic.status, CommandReceiptStatus::Rejected);
    assert!(
        rec_cross_topic
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Topic or lineage scope"),
        "expected cross-topic rejection, got: {:?}",
        rec_cross_topic.error
    );

    // Reject cross-project snapshot.
    let other_proj_thread = ThreadId::new("thr_other_proj");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: other_proj_thread.clone(),
        project_id: Some(project_b),
        title: "Other project".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Worktree),
        workspace_backend: Some(WorkspaceBackendKind::Layerfs),
        link_origin: None,
        output_schema: None,
    })
    .await
    .expect("create other project thread");
    let rec_cross_project = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_cross_proj"),
            parent_thread_id: lead_a,
            parent_run_id: lead_a_run,
            child_thread_id: ThreadId::new("thr_worker_cross_proj"),
            child_run_id: RunId::new("run_worker_cross_proj"),
            title: "Cross project".to_owned(),
            task: "Should fail".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_a),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: other_proj_thread,
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch cross project");
    assert_eq!(rec_cross_project.status, CommandReceiptStatus::Rejected);
    assert!(
        rec_cross_project
            .error
            .as_deref()
            .unwrap_or("")
            .contains("different project"),
        "expected cross-project rejection, got: {:?}",
        rec_cross_project.error
    );
}

#[derive(Clone)]
struct SlowSnapshotForkBackend {
    entered: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    removed_handles: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl WorkspaceBackend for SlowSnapshotForkBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    fn worktree_path_exists_for(
        &self,
        backend: WorkspaceBackendKind,
        _thread_id: &ThreadId,
    ) -> Option<bool> {
        (backend == WorkspaceBackendKind::Layerfs).then_some(false)
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        unreachable!("fromSnapshot must call prepare_child_from_parent_for")
    }

    async fn prepare_child_from_parent_for(
        &self,
        backend: WorkspaceBackendKind,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        assert_eq!(backend, WorkspaceBackendKind::Layerfs);
        self.entered.notify_waiters();
        self.release.notified().await;
        let parent_meta = parent_binding.layerfs.as_ref().expect("parent layerfs meta");
        Ok(WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/lfs-slow/{child_thread_id}"),
            branch: Some(format!("cgear/{child_thread_id}")),
            base_commit: parent_binding.base_commit.clone(),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: parent_meta.store.clone(),
                store_kind: parent_meta.store_kind,
                project: parent_meta.project.clone(),
                branch: format!("branch-{child_thread_id}"),
                parent_branch: Some(parent_meta.branch.clone()),
                workspace_handle: format!("host:{child_thread_id}"),
                workspace_id: None,
                caller: Some(caller.to_owned()),
                base_layerfs_commit: at_commit.map(ToOwned::to_owned),
                last_commit_id: at_commit.map(ToOwned::to_owned),
            }),
        })
    }

    async fn remove_worktree(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
        if let Some(meta) = &binding.layerfs {
            self.removed_handles
                .lock()
                .unwrap()
                .push(meta.workspace_handle.clone());
        }
        Ok(())
    }

    async fn inspect_workspace(&self, _root_path: &str) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "inspect_workspace".to_owned(),
        })
    }
}

#[tokio::test]
async fn from_snapshot_prepares_outside_command_lock_and_cleans_up_unused_on_reject() {
    let orch = make_orchestrator();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let backend = SlowSnapshotForkBackend {
        entered: entered.clone(),
        release: release.clone(),
        removed_handles: Arc::new(Mutex::new(Vec::new())),
    };
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_snap_lock", "/repo/snap-lock").await;
    let lead_id = ThreadId::new("thr_snap_lock_lead");
    let lead_run_id = RunId::new("run_snap_lock_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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
    let lead_binding = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-slow/thr_snap_lock_lead".to_owned(),
        branch: Some("lead-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_lock".to_owned(),
            branch: "lead-lfs-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:snap-lock-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_lock_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base".to_owned()),
            last_commit_id: Some("lfs-lead-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_binding).unwrap();
    }

    let orch_bg = orch.clone();
    let lead_id_bg = lead_id.clone();
    let lead_run_bg = lead_run_id.clone();
    let project_bg = project_id.clone();
    let task_handle = tokio::spawn(async move {
        orch_bg
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: cgear_contracts::DelegatedTaskId::new("task_snap_lock_child"),
                parent_thread_id: lead_id_bg.clone(),
                parent_run_id: lead_run_bg,
                child_thread_id: ThreadId::new("thr_snap_lock_child"),
                child_run_id: RunId::new("run_snap_lock_child"),
                title: "Slow snap".to_owned(),
                task: "work".to_owned(),
                role: None,
                model_selection: model_selection("pi-mock"),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: Some(WorkspaceMode::Worktree),
                workspace_backend: None,
                wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
                target_project_id: Some(project_bg),
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                    thread_id: lead_id_bg,
                    checkpoint_id: None,
                    layerfs_commit_id: Some("lfs-lead-c1".to_owned()),
                }),
            })
            .await
            .expect("dispatch slow snapshot")
    });

    tokio::time::timeout(std::time::Duration::from_secs(5), entered.notified())
        .await
        .expect("prepare_child_from_parent_for should start");

    // Unrelated command MUST complete immediately while snapshot fork is blocked.
    let unrelated = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new("thr_snap_lock_unrelated"),
            project_id: Some(project_id),
            title: "Unrelated".to_owned(),
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        }),
    )
    .await
    .expect("unrelated ThreadCreate must not block on fromSnapshot prepare")
    .expect("dispatch unrelated");
    assert_eq!(unrelated.status, CommandReceiptStatus::Accepted);

    // Downgrade orchestrator_mode to v1 while prepare is in flight so commit-time revalidation rejects it.
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V1;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    release.notify_waiters();

    let receipt = task_handle.await.expect("join slow task");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        receipt.error.as_deref().unwrap_or("").contains("Orchestrator v2"),
        "expected commit-time v2 gate rejection, got: {:?}",
        receipt.error
    );
    assert_eq!(
        backend.removed_handles.lock().unwrap().as_slice(),
        &["host:thr_snap_lock_child".to_owned()],
        "unused pre-prepared LayerFS workspace must be cleaned up on rejection"
    );
}

#[tokio::test]
async fn task_workspace_snapshot_requires_captured_run_checkpoint() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "proj_snap_strict", "/repo/snap-strict").await;
    let lead_id = ThreadId::new("thr_snap_strict_lead");
    let lead_run_id = RunId::new("run_snap_strict_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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

    let worker_id = ThreadId::new("thr_snap_strict_worker");
    let worker_run_id = RunId::new("run_snap_strict_worker");
    let task_id = cgear_contracts::DelegatedTaskId::new("task_snap_strict_worker");
    orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
        command_id: CommandId::generate(),
        task_id: task_id.clone(),
        parent_thread_id: lead_id,
        parent_run_id: lead_run_id,
        child_thread_id: worker_id.clone(),
        child_run_id: worker_run_id.clone(),
        title: "Worker".to_owned(),
        task: "work".to_owned(),
        role: None,
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        client_request_id: None,
        isolation: None,
        workspace_backend: None,
        wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        target_project_id: Some(project_id),
        target_thread_id: None,
        context_policy: None,
        preset: None,
        acceptance: None,
        reviews_task_id: None,
        from_snapshot: None,
    })
    .await
    .unwrap();

    let worker_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-strict/worker".to_owned(),
        branch: Some("worker-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_strict".to_owned(),
            branch: "worker-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:strict-worker".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_strict_worker".to_owned()),
            base_layerfs_commit: Some("lfs-base-stale".to_owned()),
            last_commit_id: Some("lfs-last-stale".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &worker_id, &worker_ws).unwrap();
    }
    let task = orch.get_delegated_task(&task_id).unwrap().unwrap();

    // No checkpoint yet: MUST NOT fall back to base_layerfs_commit or last_commit_id.
    {
        let db = orch.db().lock().unwrap();
        assert!(
            ProjectionStore::resolve_task_workspace_snapshot(db.connection(), &task)
                .unwrap()
                .is_none(),
            "must not emit stale base/last commit when child run has no captured checkpoint"
        );
    }

    // Pending checkpoint with commit id: still MUST NOT emit snapshot.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cp_strict_pending",
                    worker_id.as_str(),
                    worker_run_id.as_str(),
                    "refs/cgear/cp/strict-pending",
                    "pending",
                    "lfs-pending-uncommitted",
                    "2027-01-01T12:00:00.000Z"
                ],
            )
            .unwrap();
        assert!(
            ProjectionStore::resolve_task_workspace_snapshot(db.connection(), &task)
                .unwrap()
                .is_none(),
            "must not emit snapshot for pending checkpoint"
        );
    }

    // Captured checkpoint for child_run_id: now returns that exact commit.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE checkpoints SET status = 'captured', layerfs_commit_id = ?1 WHERE id = ?2",
                rusqlite::params!["lfs-captured-own", "cp_strict_pending"],
            )
            .unwrap();
        let snap = ProjectionStore::resolve_task_workspace_snapshot(db.connection(), &task)
            .unwrap()
            .expect("captured run checkpoint should emit workspace snapshot");
        assert_eq!(snap.layerfs_commit_id, "lfs-captured-own");
        assert_eq!(snap.workspace_handle, "host:strict-worker");
        assert_eq!(snap.branch.as_deref(), Some("worker-branch"));
    }
}

#[tokio::test]
async fn from_snapshot_implicit_latest_rejected_while_capture_pending_explicit_succeeds() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_snap_pend", "/repo/snap-pend").await;
    let lead_id = ThreadId::new("thr_snap_pend_lead");
    let lead_run_id = RunId::new("run_snap_pend_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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
    let lead_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-pend/lead".to_owned(),
        branch: Some("lead-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_pend".to_owned(),
            branch: "lead-pend-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:pend-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_pend_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base".to_owned()),
            last_commit_id: Some("lfs-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_ws).unwrap();
        // Complete the run and insert a captured older checkpoint + a pending latest checkpoint.
        db.connection()
            .execute(
                "UPDATE runs SET status = 'completed' WHERE id = ?1",
                [lead_run_id.as_str()],
            )
            .unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'captured', 'lfs-c1', '2027-01-01T12:00:00.000Z')",
                rusqlite::params!["cp_pend_old", lead_id.as_str(), lead_run_id.as_str(), "refs/cgear/cp/old"],
            )
            .unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'pending', NULL, '2027-01-01T12:01:00.000Z')",
                rusqlite::params!["cp_pend_latest", lead_id.as_str(), lead_run_id.as_str(), "refs/cgear/cp/latest"],
            )
            .unwrap();
    }

    // Implicit latest-snapshot fork MUST fail closed while latest run checkpoint is pending.
    let implicit_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_pend_implicit"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: ThreadId::new("thr_snap_pend_implicit"),
            child_run_id: RunId::new("run_snap_pend_implicit"),
            title: "Implicit".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch implicit pending snapshot");
    assert_eq!(implicit_receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        implicit_receipt
            .error
            .as_deref()
            .unwrap_or("")
            .contains("still being captured"),
        "expected pending capture error, got: {:?}",
        implicit_receipt.error
    );

    // Explicit historical layerfsCommitId MUST still succeed immediately.
    let explicit_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_pend_explicit"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id,
            child_thread_id: ThreadId::new("thr_snap_pend_explicit"),
            child_run_id: RunId::new("run_snap_pend_explicit"),
            title: "Explicit".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-c1".to_owned()),
            }),
        })
        .await
        .expect("dispatch explicit historical snapshot");
    assert_eq!(
        explicit_receipt.status,
        CommandReceiptStatus::Accepted,
        "{:?}",
        explicit_receipt.error
    );
    let forks = backend.child_fork_calls.lock().unwrap();
    assert_eq!(forks.len(), 1);
    assert_eq!(forks[0].2.as_deref(), Some("lfs-c1"));
}

#[tokio::test]
async fn from_snapshot_implicit_client_request_id_retry_succeeds_after_source_advances() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_snap_adv", "/repo/snap-adv").await;
    let lead_id = ThreadId::new("thr_snap_adv_lead");
    let lead_run_id = RunId::new("run_snap_adv_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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
    let lead_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-adv/lead".to_owned(),
        branch: Some("lead-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_adv".to_owned(),
            branch: "lead-adv-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:adv-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_adv_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base".to_owned()),
            last_commit_id: Some("lfs-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_ws).unwrap();
    }

    let first_task_id = cgear_contracts::DelegatedTaskId::new("task_snap_adv_1");
    let first = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: first_task_id.clone(),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: ThreadId::new("thr_snap_adv_child_1"),
            child_run_id: RunId::new("run_snap_adv_child_1"),
            title: "Child".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-implicit-1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("first implicit snapshot delegate");
    assert_eq!(first.status, CommandReceiptStatus::Accepted, "{:?}", first.error);

    // Advance source thread from lfs-c1 to lfs-c2.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'captured', 'lfs-c2', '2027-01-01T12:05:00.000Z')",
                rusqlite::params!["cp_adv_c2", lead_id.as_str(), lead_run_id.as_str(), "refs/cgear/cp/c2"],
            )
            .unwrap();
        let mut updated_ws = lead_ws.clone();
        updated_ws.layerfs.as_mut().unwrap().last_commit_id = Some("lfs-c2".to_owned());
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &updated_ws).unwrap();
    }

    // Retry identical clientRequestId + implicit fromSnapshot MUST succeed idempotently.
    let retry = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_adv_2"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: ThreadId::new("thr_snap_adv_child_2"),
            child_run_id: RunId::new("run_snap_adv_child_2"),
            title: "Child".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-implicit-1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("retry implicit snapshot delegate after advance");
    assert_eq!(retry.status, CommandReceiptStatus::Accepted, "{:?}", retry.error);
    assert!(orch.get_delegated_task(&first_task_id).unwrap().is_some());
    assert!(
        orch.get_delegated_task(&cgear_contracts::DelegatedTaskId::new("task_snap_adv_2"))
            .unwrap()
            .is_none()
    );

    // Retry with explicit conflicting commit MUST still be rejected.
    let conflict = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_adv_conflict"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id,
            child_thread_id: ThreadId::new("thr_snap_adv_child_conflict"),
            child_run_id: RunId::new("run_snap_adv_child_conflict"),
            title: "Child".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some("req-implicit-1".to_owned()),
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-c2".to_owned()),
            }),
        })
        .await
        .expect("retry with conflicting explicit commit");
    assert_eq!(conflict.status, CommandReceiptStatus::Rejected);
}

#[tokio::test]
async fn deliver_delegated_result_defers_while_layerfs_checkpoint_pending() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let project_id = create_project(&orch, "proj_defer_snap", "/repo/defer-snap").await;
    let lead_id = ThreadId::new("thr_defer_lead");
    let lead_run_id = RunId::new("run_defer_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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

    let worker_id = ThreadId::new("thr_defer_worker");
    let worker_run_id = RunId::new("run_defer_worker");
    let task_id = cgear_contracts::DelegatedTaskId::new("task_defer_worker");
    orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
        command_id: CommandId::generate(),
        task_id: task_id.clone(),
        parent_thread_id: lead_id.clone(),
        parent_run_id: lead_run_id,
        child_thread_id: worker_id.clone(),
        child_run_id: worker_run_id.clone(),
        title: "Worker".to_owned(),
        task: "work".to_owned(),
        role: None,
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        client_request_id: None,
        isolation: None,
        workspace_backend: None,
        wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        target_project_id: Some(project_id),
        target_thread_id: None,
        context_policy: None,
        preset: None,
        acceptance: None,
        reviews_task_id: None,
        from_snapshot: None,
    })
    .await
    .unwrap();

    let worker_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-defer/worker".to_owned(),
        branch: Some("worker-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_defer_snap".to_owned(),
            branch: "worker-defer-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:defer-worker".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_defer_worker".to_owned()),
            base_layerfs_commit: Some("lfs-base-old".to_owned()),
            last_commit_id: Some("lfs-last-old".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &worker_id, &worker_ws).unwrap();
        // Insert a pending checkpoint BEFORE worker turn settles.
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'pending', NULL, '2027-01-01T12:00:00.000Z')",
                rusqlite::params!["cp_defer_1", worker_id.as_str(), worker_run_id.as_str(), "refs/cgear/cp/defer-1"],
            )
            .unwrap();
    }

    // Complete worker turn (enqueues DeliverDelegatedResult) while checkpoint is still pending.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_id.clone(),
        run_id: worker_run_id.clone(),
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Start EffectWorker; it MUST defer DeliverDelegatedResult while cp_defer_1 is pending.
    let worker = EffectWorker::start(orch.clone(), registry);
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    let deferred_count: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT attempt_count FROM effect_outbox
                 WHERE effect_type = 'deliverDelegatedResult'
                   AND status = 'pending'
                   AND json_extract(payload_json, '$.taskId') = ?1
                 LIMIT 1",
                [task_id.as_str()],
                |r| r.get(0),
            )
            .unwrap_or(0)
    };
    assert!(
        deferred_count >= 1,
        "expected DeliverDelegatedResult to stay pending/deferred while checkpoint is pending, got attempt_count={deferred_count}"
    );
    let lead_items_before = orch.get_thread_detail(&lead_id).unwrap().unwrap().items;
    assert!(
        !lead_items_before.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage { notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }), .. }
        )),
        "Lead wake must not be delivered while LayerFS checkpoint is still pending"
    );

    // Finish checkpoint capture for this run with lfs-worker-final.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE checkpoints SET status = 'captured', layerfs_commit_id = 'lfs-worker-final'
                 WHERE thread_id = ?1 AND run_id = ?2",
                rusqlite::params![worker_id.as_str(), worker_run_id.as_str()],
            )
            .unwrap();
    }

    // Wait for deferred DeliverDelegatedResult to fire with workspaceSnapshot commit in wake text.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    let mut found_commit = false;
    while tokio::time::Instant::now() < deadline {
        if let Some(detail) = orch.get_thread_detail(&lead_id).unwrap()
            && detail.items.iter().any(|item| matches!(
                item,
                TurnItem::UserMessage {
                    text,
                    notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }),
                    ..
                } if text.contains("lfs-worker-final")
            ))
        {
            found_commit = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    worker.shutdown().await;
    assert!(
        found_commit,
        "expected delivered Lead wake to include captured layerfsCommitId `lfs-worker-final`"
    );
}

#[tokio::test]
async fn from_snapshot_implicit_latest_fails_closed_when_latest_completed_run_capture_failed() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_snap_fail", "/repo/snap-fail").await;
    let lead_id = ThreadId::new("thr_snap_fail_lead");
    let lead_run_1 = RunId::new("run_snap_fail_1");
    let lead_run_2 = RunId::new("run_snap_fail_2");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_1.clone(),
        text: "run 1".to_owned(),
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
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_id.clone(),
        run_id: lead_run_1.clone(),
        native_turn_id: None,
        summary: Some("run 1 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_2.clone(),
        text: "run 2".to_owned(),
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
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_id.clone(),
        run_id: lead_run_2.clone(),
        native_turn_id: None,
        summary: Some("run 2 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let lead_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-fail/lead".to_owned(),
        branch: Some("lead-fail-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_fail".to_owned(),
            branch: "lead-fail-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:fail-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_fail_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base".to_owned()),
            last_commit_id: Some("lfs-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_ws).unwrap();
        // Run 1 captured lfs-c1; Run 2's checkpoint failed with no layerfs_commit_id.
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'captured', 'lfs-c1', '2027-01-01T12:00:00.000Z')",
                rusqlite::params!["cp_fail_r1", lead_id.as_str(), lead_run_1.as_str(), "refs/cgear/cp/fail-r1"],
            )
            .unwrap();
        db.connection()
            .execute(
                "UPDATE checkpoints SET status = 'failed', layerfs_commit_id = NULL WHERE thread_id = ?1 AND run_id = ?2",
                rusqlite::params![lead_id.as_str(), lead_run_2.as_str()],
            )
            .unwrap();
        db.connection()
            .execute(
                "UPDATE effect_outbox SET status = 'failed' WHERE thread_id = ?1 AND effect_type = 'captureCheckpoint' AND json_extract(payload_json, '$.runId') = ?2",
                rusqlite::params![lead_id.as_str(), lead_run_2.as_str()],
            )
            .unwrap();
    }

    // Start a third run to be parent_run_id for delegation.
    let parent_run = RunId::new("run_snap_fail_3");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: parent_run.clone(),
        text: "delegate".to_owned(),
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

    // Implicit latest-snapshot MUST fail closed instead of falling back to Run 1's lfs-c1.
    let implicit = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_fail_implicit"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: parent_run.clone(),
            child_thread_id: ThreadId::new("thr_snap_fail_implicit"),
            child_run_id: RunId::new("run_snap_fail_implicit"),
            title: "Implicit".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id.clone(),
                checkpoint_id: None,
                layerfs_commit_id: None,
            }),
        })
        .await
        .expect("dispatch implicit after failed capture");
    assert_eq!(implicit.status, CommandReceiptStatus::Rejected);
    assert!(
        implicit
            .error
            .as_deref()
            .unwrap_or("")
            .contains("no captured LayerFS snapshot"),
        "expected missing snapshot rejection, got: {:?}",
        implicit.error
    );

    // Explicit historical layerfsCommitId MUST still succeed.
    let explicit = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_fail_explicit"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: parent_run,
            child_thread_id: ThreadId::new("thr_snap_fail_explicit"),
            child_run_id: RunId::new("run_snap_fail_explicit"),
            title: "Explicit".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-c1".to_owned()),
            }),
        })
        .await
        .expect("dispatch explicit historical snapshot");
    assert_eq!(explicit.status, CommandReceiptStatus::Accepted, "{:?}", explicit.error);
    let forks = backend.child_fork_calls.lock().unwrap();
    assert_eq!(forks.len(), 1);
    assert_eq!(forks[0].2.as_deref(), Some("lfs-c1"));
}

#[tokio::test]
async fn coalesced_topic_delivery_skips_sibling_with_pending_layerfs_capture() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "proj_coalesce_snap", "/repo/coalesce-snap").await;
    let topic_id = cgear_contracts::TopicId::new("top_coalesce_snap");
    let lead_id = ThreadId::new("thr_coalesce_lead");
    let lead_run_id = RunId::new("run_coalesce_lead");

    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: topic_id.to_string(),
        title: "Coalesce Snapshot Topic".to_owned(),
        brief_md: "test".to_owned(),
        lead_thread_id: lead_id.clone(),
        provider_instance_id: ProviderInstanceId::new("pi-mock"),
        model_selection: model_selection("pi-mock"),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![cgear_contracts::TopicProjectLinkInput {
            project_id: project_id.clone(),
            is_primary: true,
            note: String::new(),
        }],
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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

    let worker_a = ThreadId::new("thr_coal_a");
    let run_a = RunId::new("run_coal_a");
    let task_a = cgear_contracts::DelegatedTaskId::new("task_coal_a");
    let worker_b = ThreadId::new("thr_coal_b");
    let run_b = RunId::new("run_coal_b");
    let task_b = cgear_contracts::DelegatedTaskId::new("task_coal_b");

    for (tid, wid, rid, title) in [
        (&task_a, &worker_a, &run_a, "Worker A"),
        (&task_b, &worker_b, &run_b, "Worker B"),
    ] {
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: tid.clone(),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: wid.clone(),
            child_run_id: rid.clone(),
            title: title.to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
        let ws = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/lfs-coal/{wid}"),
            branch: Some(format!("git-{wid}")),
            base_commit: Some("git-0".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj_coalesce_snap".to_owned(),
                branch: format!("branch-{wid}"),
                parent_branch: Some("main".to_owned()),
                workspace_handle: format!("host:{wid}"),
                workspace_id: None,
                caller: Some(format!("topic:top_coalesce_snap:worker:{wid}")),
                base_layerfs_commit: Some("lfs-base".to_owned()),
                last_commit_id: None,
            }),
        };
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), wid, &ws).unwrap();
    }

    // Settle both workers (both create pending mailbox entries).
    for (wid, rid) in [(&worker_a, &run_a), (&worker_b, &run_b)] {
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: wid.clone(),
            run_id: rid.clone(),
            native_turn_id: None,
            summary: Some("Done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    }

    // Mark A's checkpoint captured with lfs-sib-a; leave B's checkpoint pending.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE checkpoints SET status = 'captured', layerfs_commit_id = 'lfs-sib-a'
                 WHERE thread_id = ?1 AND run_id = ?2",
                rusqlite::params![worker_a.as_str(), run_a.as_str()],
            )
            .unwrap();
        // Ensure B definitely has a pending checkpoint row even if none was auto-inserted.
        db.connection()
            .execute(
                "INSERT OR REPLACE INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'pending', NULL, '2027-01-01T12:00:00.000Z')",
                rusqlite::params!["cp_coal_b", worker_b.as_str(), run_b.as_str(), "refs/cgear/cp/coal-b"],
            )
            .unwrap();
    }

    // Delivering A MUST include A's commit and MUST NOT swallow B while B's capture is pending.
    orch.deliver_delegated_result(&lead_id, &task_a, None)
        .await
        .expect("deliver A");
    let items_after_a = orch.get_thread_detail(&lead_id).unwrap().unwrap().items;
    let wake_texts_a: Vec<&str> = items_after_a
        .iter()
        .filter_map(|item| match item {
            TurnItem::UserMessage {
                text,
                notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }),
                ..
            } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(wake_texts_a.len(), 1);
    assert!(wake_texts_a[0].contains("lfs-sib-a"), "A wake missing commit: {}", wake_texts_a[0]);
    assert!(
        !wake_texts_a[0].contains(task_b.as_str()),
        "A wake must not swallow pending sibling B: {}",
        wake_texts_a[0]
    );

    // Once B's capture finishes, delivering B emits B's commit.
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE checkpoints SET status = 'captured', layerfs_commit_id = 'lfs-sib-b'
                 WHERE thread_id = ?1 AND run_id = ?2",
                rusqlite::params![worker_b.as_str(), run_b.as_str()],
            )
            .unwrap();
    }
    orch.deliver_delegated_result(&lead_id, &task_b, None)
        .await
        .expect("deliver B");
    let items_after_b = orch.get_thread_detail(&lead_id).unwrap().unwrap().items;
    assert!(
        items_after_b.iter().any(|item| match item {
            TurnItem::UserMessage {
                text,
                notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask { .. }),
                ..
            } => text.contains("lfs-sib-b"),
            _ => false,
        }),
        "expected B wake to include captured layerfsCommitId `lfs-sib-b`"
    );
}

#[tokio::test]
async fn from_snapshot_serializes_same_child_retries_and_never_prepares_under_lock() {
    let orch = make_orchestrator();
    let backend = RecordingChildForkBackend::default();
    orch.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orch.db().lock().unwrap();
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }

    let project_id = create_project(&orch, "proj_snap_ser", "/repo/snap-ser").await;
    let lead_id = ThreadId::new("thr_snap_ser_lead");
    let lead_run_id = RunId::new("run_snap_ser_lead");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Lead".to_owned(),
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        initial_text: None,
        worktree_base_ref: None,
        worktree_branch: None,
        worktree_pull_request: None,
        worktree_repositories: Vec::new(),
        workspace_mode: Some(WorkspaceMode::Shared),
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: lead_id.clone(),
        run_id: lead_run_id.clone(),
        text: "go".to_owned(),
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
    let lead_ws = WorkspaceBinding {
        mode: WorkspaceMode::Worktree,
        backend: WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-ser/lead".to_owned(),
        branch: Some("lead-ser-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_snap_ser".to_owned(),
            branch: "lead-ser-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:ser-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_snap_ser_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base".to_owned()),
            last_commit_id: Some("lfs-ser-c1".to_owned()),
        }),
    };
    {
        let db = orch.db().lock().unwrap();
        ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_ws).unwrap();
    }

    // Two concurrent identical retries targeting the same command_id and child_thread_id
    // must serialize on the per-child lock and invoke prepare_child_from_parent_for only once.
    let shared_cmd = CommandId::new("cmd_snap_ser_retry");
    let shared_task = cgear_contracts::DelegatedTaskId::new("task_snap_ser_retry");
    let shared_child = ThreadId::new("thr_snap_ser_child");
    let shared_run = RunId::new("run_snap_ser_child");
    let make_cmd = || OrchestrationCommand::DelegatedTaskCreate {
        command_id: shared_cmd.clone(),
        task_id: shared_task.clone(),
        parent_thread_id: lead_id.clone(),
        parent_run_id: lead_run_id.clone(),
        child_thread_id: shared_child.clone(),
        child_run_id: shared_run.clone(),
        title: "Serialized".to_owned(),
        task: "work".to_owned(),
        role: None,
        model_selection: model_selection("pi-mock"),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        client_request_id: Some("req-ser-1".to_owned()),
        isolation: Some(WorkspaceMode::Worktree),
        workspace_backend: None,
        wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        target_project_id: Some(project_id.clone()),
        target_thread_id: None,
        context_policy: None,
        preset: None,
        acceptance: None,
        reviews_task_id: None,
        from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
            thread_id: lead_id.clone(),
            checkpoint_id: None,
            layerfs_commit_id: Some("lfs-ser-c1".to_owned()),
        }),
    };
    let (r1, r2) = tokio::join!(orch.dispatch(make_cmd()), orch.dispatch(make_cmd()));
    let r1 = r1.expect("first concurrent dispatch");
    let r2 = r2.expect("second concurrent dispatch");
    assert_eq!(r1.status, CommandReceiptStatus::Accepted, "{:?}", r1.error);
    assert_eq!(r2.status, CommandReceiptStatus::Accepted, "{:?}", r2.error);
    assert_eq!(
        backend.child_fork_calls.lock().unwrap().len(),
        1,
        "concurrent same-child fromSnapshot retries must prepare workspace exactly once"
    );

    // Pre-lock failure must reject directly without ever invoking prepare_child_from_parent_for under lock.
    let bad = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::new("task_snap_ser_bad"),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id,
            child_thread_id: ThreadId::new("thr_snap_ser_bad"),
            child_run_id: RunId::new("run_snap_ser_bad"),
            title: "Bad".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model_selection("pi-mock"),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: Some(cgear_contracts::WorkspaceSnapshotRef {
                thread_id: lead_id,
                checkpoint_id: None,
                layerfs_commit_id: Some("lfs-not-recorded".to_owned()),
            }),
        })
        .await
        .expect("dispatch bad snapshot");
    assert_eq!(bad.status, CommandReceiptStatus::Rejected);
    assert!(
        bad.error
            .as_deref()
            .unwrap_or("")
            .contains("is not recorded"),
        "expected preserved pre-lock error, got: {:?}",
        bad.error
    );
    assert_eq!(
        backend.child_fork_calls.lock().unwrap().len(),
        1,
        "rejected fromSnapshot must never invoke prepare_child_from_parent_for"
    );
}
