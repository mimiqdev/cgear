use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskWorkState, DelegatedWakePolicy,
    EnvironmentId, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode, RuntimePolicyEnforcement,
    SessionId, ThreadGoalAction, ThreadGoalStatus, ThreadHandoffMode, ThreadHandoffStatus,
    ThreadId, ThreadStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, MAX_RESTART_RESENDS, Orchestrator,
    OrchestratorConfig, ProviderRegistry, ProviderRuntimeRecoveryService,
};
use tokio::sync::mpsc::UnboundedSender;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "restart-continuation-test".to_owned(),
            ..Default::default()
        },
    )
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_project(orch: &Orchestrator) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Restart Project".to_owned(),
            workspace_root: "/tmp/restart-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("dispatch project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(orch: &Orchestrator, project_id: &ProjectId, title: &str) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
            model_selection: model_selection(),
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
        .expect("dispatch thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: RunId,
    text: &str,
) -> CommandReceiptStatus {
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id,
            text: text.to_owned(),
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
        .expect("dispatch run send message");
    receipt.status
}

async fn settle_run(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    text: Option<&str>,
) {
    if let Some(text) = text {
        orch.ingest_provider_event(ProviderEvent::TextDelta {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: TurnItemId::generate(),
            delta: text.to_owned(),
        })
        .await
        .expect("ingest text delta");
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("ingest turn settled");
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

#[derive(Clone)]
struct TestProviderAdapter {
    instance_id: ProviderInstanceId,
    auto_settle: bool,
    senders: Arc<Mutex<HashMap<SessionId, UnboundedSender<ProviderEvent>>>>,
}

impl TestProviderAdapter {
    fn new(instance_id: &str, auto_settle: bool) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            auto_settle,
            senders: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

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

#[async_trait]
impl ProviderAdapter for TestProviderAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        test_capabilities()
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
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("native_{}", input.thread_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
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
            if self.auto_settle {
                let _ = tx.send(ProviderEvent::TextDelta {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    item_id: TurnItemId::generate(),
                    delta: "continued".to_owned(),
                });
                let _ = tx.send(ProviderEvent::TurnSettled {
                    thread_id: input.thread_id,
                    run_id: input.run_id,
                    native_turn_id: None,
                    summary: Some("continued".to_owned()),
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
        self.senders.lock().unwrap().remove(session_id);
        Ok(())
    }
}

#[tokio::test]
async fn explicit_goal_restart_continuation_respects_resume_age_window() {
    // 1. Interrupted within the 5-minute window: auto-continues on startup.
    let recent = make_orchestrator();
    let project_id = create_project(&recent).await;
    let recent_thread = create_thread(&recent, &project_id, "Recent").await;
    let recent_run = RunId::generate();
    assert_eq!(
        send_message(&recent, &recent_thread, recent_run.clone(), "/goal work in progress").await,
        CommandReceiptStatus::Accepted
    );

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&recent)
        .await
        .expect("recover_on_startup");
    assert_eq!(summary.interrupted_runs, 1);
    assert_eq!(summary.continued_threads, 1);

    let detail = recent.get_thread_detail(&recent_thread).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 2);
    assert_eq!(detail.runs[0].id, recent_run);
    assert_eq!(detail.runs[0].status, RunStatus::Interrupted);
    assert_eq!(
        detail.runs[0].error.as_deref(),
        Some("interrupted by server restart")
    );
    assert_eq!(detail.runs[1].created_by, Actor::Agent);
    assert_eq!(detail.runs[1].creation_source, CreationSource::Server);
    assert_eq!(
        detail.thread.active_run_id.as_ref(),
        Some(&detail.runs[1].id)
    );
    assert_eq!(detail.thread.status, ThreadStatus::Running);
    assert!(detail.thread.goal.is_some());
    assert!(detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage {
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            text,
            ..
        } if text.contains("Active goal: work in progress")
    )));

    // 2. Interrupted longer than 5 minutes ago: treated as a normal shutdown, not continued.
    let stale = make_orchestrator();
    let stale_project = create_project(&stale).await;
    let stale_thread = create_thread(&stale, &stale_project, "Stale").await;
    let stale_run = RunId::generate();
    assert_eq!(
        send_message(&stale, &stale_thread, stale_run.clone(), "/goal old work").await,
        CommandReceiptStatus::Accepted
    );

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&stale)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);
    assert_eq!(shutdown.continued_threads, 0);
    let after_shutdown = stale.get_thread_detail(&stale_thread).unwrap().unwrap();
    assert_eq!(after_shutdown.runs.len(), 1);
    assert_eq!(after_shutdown.thread.status, ThreadStatus::Interrupted);
    assert!(after_shutdown.thread.active_run_id.is_none());

    {
        let db = stale.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE restart_recovery_state SET interrupted_at = ?1 WHERE thread_id = ?2",
                rusqlite::params!["2000-01-01T00:00:00.000Z", stale_thread.as_str()],
            )
            .unwrap();
    }

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&stale)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 0);
    let after_startup = stale.get_thread_detail(&stale_thread).unwrap().unwrap();
    assert_eq!(after_startup.runs.len(), 1);
    assert_eq!(after_startup.thread.status, ThreadStatus::Interrupted);
    assert!(after_startup.thread.active_run_id.is_none());
}

#[tokio::test]
async fn restart_continuation_stops_after_max_consecutive_resends() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Loop guard").await;
    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "/goal keep restarting").await,
        CommandReceiptStatus::Accepted
    );

    for attempt in 1..=MAX_RESTART_RESENDS {
        let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
            .await
            .expect("recover_on_startup");
        assert_eq!(
            summary.continued_threads, 1,
            "continuation {attempt} should be enqueued"
        );
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        assert_eq!(detail.runs.len(), 1 + attempt as usize);
        assert_eq!(detail.thread.status, ThreadStatus::Running);
        assert_eq!(
            detail.thread.active_run_id.as_ref(),
            Some(&detail.runs.last().unwrap().id)
        );
    }

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(
        summary.continued_threads, 0,
        "continuation cap should stop further automatic resends"
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 1 + MAX_RESTART_RESENDS as usize);
    assert_eq!(detail.thread.status, ThreadStatus::Interrupted);
    assert!(detail.thread.active_run_id.is_none());
    let continuation_count: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT continuation_count FROM restart_recovery_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(continuation_count, MAX_RESTART_RESENDS as i64);
}

#[tokio::test]
async fn delegated_child_restart_continuation_restores_task_and_wakes_parent() {
    for policy in [DelegatedWakePolicy::OnComplete, DelegatedWakePolicy::SettledOnly] {
        check_child_restart_wake(policy).await;
    }
}

async fn check_child_restart_wake(policy: DelegatedWakePolicy) {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let parent_thread_id = create_thread(&orch, &project_id, "Parent").await;
    let parent_run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_thread_id, parent_run_id.clone(), "Plan work").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(&orch, &parent_thread_id, &parent_run_id, Some("Plan ready")).await;

    let (task, receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id,
            title: "Child job".to_owned(),
            task: "Do the work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: policy,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let child_thread_id = task.child_thread_id.clone();
    let child_before = orch
        .get_thread_detail(&child_thread_id)
        .unwrap()
        .unwrap();
    assert_eq!(child_before.thread.status, ThreadStatus::Running);
    assert_eq!(child_before.runs.len(), 1);
    assert_eq!(task.status, RunStatus::Queued);
    assert_eq!(task.work_state, DelegatedTaskWorkState::Working);

    // Graceful shutdown interrupts the running child but never enqueues a continuation.
    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);
    assert_eq!(shutdown.continued_threads, 0);
    let child_after_shutdown = orch
        .get_thread_detail(&child_thread_id)
        .unwrap()
        .unwrap();
    assert_eq!(child_after_shutdown.runs.len(), 1);
    assert_eq!(child_after_shutdown.runs[0].status, RunStatus::Interrupted);
    assert_eq!(child_after_shutdown.thread.status, ThreadStatus::Interrupted);
    let task_after_shutdown = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(task_after_shutdown.status, RunStatus::Interrupted);
    assert_eq!(task_after_shutdown.work_state, DelegatedTaskWorkState::Failed);

    // Startup auto-continues the child, preserves delegated_task_id, and restores task state.
    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);
    let child_after_startup = orch
        .get_thread_detail(&child_thread_id)
        .unwrap()
        .unwrap();
    assert_eq!(child_after_startup.runs.len(), 2);
    let continued_run = &child_after_startup.runs[1];
    assert_eq!(continued_run.status, RunStatus::Queued);
    assert_eq!(continued_run.created_by, Actor::Agent);
    assert_eq!(continued_run.creation_source, CreationSource::Server);
    assert_eq!(
        continued_run.delegated_task_id.as_ref(),
        Some(&task.task_id)
    );
    assert_eq!(
        child_after_startup.thread.active_run_id.as_ref(),
        Some(&continued_run.id)
    );
    assert_eq!(child_after_startup.thread.status, ThreadStatus::Running);
    let task_after_startup = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(task_after_startup.status, RunStatus::Running);
    assert_eq!(task_after_startup.work_state, DelegatedTaskWorkState::Working);
    assert_eq!(
        task_after_startup.child_run_id.as_ref(),
        Some(&continued_run.id)
    );
    assert!(task_after_startup.completed_at.is_none());

    // Start the worker: child continuation finishes, notifies, and wakes the parent via mailbox.
    let adapter = Arc::new(TestProviderAdapter::new("mock", true));
    let registry = ProviderRegistry::new();
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    wait_until(Duration::from_secs(5), || {
        let task = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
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

    let delivered_notifications: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT COUNT(*) FROM notification_mailbox
                 WHERE thread_id = ?1 AND source_kind = 'delegated_task'
                   AND source_id = ?2 AND status = 'delivered'",
                rusqlite::params![parent_thread_id.as_str(), task.task_id.as_str()],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(delivered_notifications, 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn ineligible_threads_are_not_continued_and_shutdown_never_enqueues() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. Paused /goal thread with an active run.
    let paused_goal_thread = create_thread(&orch, &project_id, "Paused Goal").await;
    assert_eq!(
        send_message(
            &orch,
            &paused_goal_thread,
            RunId::generate(),
            "/goal Paused objective",
        )
        .await,
        CommandReceiptStatus::Accepted
    );
    let pause = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: paused_goal_thread.clone(),
            action: ThreadGoalAction::Pause,
        })
        .await
        .unwrap();
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);

    // 2. Completed regular thread (idle, last run completed).
    let completed_thread = create_thread(&orch, &project_id, "Completed").await;
    let completed_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &completed_thread, completed_run.clone(), "finish").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(&orch, &completed_thread, &completed_run, Some("done")).await;

    // 3. Thread with a completed /goal that still has an interrupted follow-up run.
    let completed_goal_thread = create_thread(&orch, &project_id, "Completed Goal").await;
    let goal_run = RunId::generate();
    assert_eq!(
        send_message(
            &orch,
            &completed_goal_thread,
            goal_run.clone(),
            "/goal Ship it",
        )
        .await,
        CommandReceiptStatus::Accepted
    );
    settle_run(
        &orch,
        &completed_goal_thread,
        &goal_run,
        Some("All done <!-- GOAL_COMPLETE -->"),
    )
    .await;
    assert_eq!(
        send_message(
            &orch,
            &completed_goal_thread,
            RunId::generate(),
            "follow-up after completion",
        )
        .await,
        CommandReceiptStatus::Accepted
    );

    // 4. Archived thread with an active run.
    let archived_thread = create_thread(&orch, &project_id, "Archived").await;
    assert_eq!(
        send_message(
            &orch,
            &archived_thread,
            RunId::generate(),
            "archived work",
        )
        .await,
        CommandReceiptStatus::Accepted
    );
    let archive = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: archived_thread.clone(),
        })
        .await
        .unwrap();
    assert_eq!(archive.status, CommandReceiptStatus::Accepted);

    // 5. Thread that becomes handoff-locked after shutdown reconciliation.
    let handoff_thread = create_thread(&orch, &project_id, "Handoff Locked").await;
    assert_eq!(
        send_message(
            &orch,
            &handoff_thread,
            RunId::generate(),
            "/goal handoff work",
        )
        .await,
        CommandReceiptStatus::Accepted
    );

    // Shutdown reconciliation records interruption context for all active runs but enqueues nothing.
    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 4);
    assert_eq!(shutdown.continued_threads, 0);

    let offered = orch
        .offer_handoff(
            &handoff_thread,
            ThreadHandoffMode::ConversationOnly,
            EnvironmentId::generate(),
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(offered.status, ThreadHandoffStatus::Offered);

    let run_counts_before_startup: Vec<usize> = [
        &paused_goal_thread,
        &completed_thread,
        &completed_goal_thread,
        &archived_thread,
        &handoff_thread,
    ]
    .iter()
    .map(|thread_id| {
        orch.get_thread_detail(thread_id)
            .unwrap()
            .unwrap()
            .runs
            .len()
    })
    .collect();
    assert_eq!(run_counts_before_startup, vec![1, 1, 2, 1, 1]);

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 0);

    for (thread_id, expected_runs) in [
        (&paused_goal_thread, 1),
        (&completed_thread, 1),
        (&completed_goal_thread, 2),
        (&archived_thread, 1),
        (&handoff_thread, 1),
    ] {
        let detail = orch.get_thread_detail(thread_id).unwrap().unwrap();
        assert_eq!(detail.runs.len(), expected_runs);
        assert!(!detail.items.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage { text, .. }
                if text.contains("Note: cgear-server restarted")
        )));
    }
    assert_eq!(
        orch.get_thread_shell(&paused_goal_thread)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Interrupted
    );
    assert_eq!(
        orch.get_thread_shell(&completed_thread)
            .unwrap()
            .unwrap()
            .status,
        ThreadStatus::Idle
    );
    assert_eq!(
        orch.get_thread_shell(&completed_goal_thread)
            .unwrap()
            .unwrap()
            .goal
            .unwrap()
            .status,
        ThreadGoalStatus::Completed
    );
    assert_eq!(
        orch.get_thread_shell(&archived_thread)
            .unwrap()
            .unwrap()
            .archived_at
            .is_some(),
        true
    );
    assert_eq!(
        orch.get_thread_shell(&handoff_thread)
            .unwrap()
            .unwrap()
            .handoff
            .unwrap()
            .status,
        ThreadHandoffStatus::Offered
    );
}

async fn delegate_for_goal(
    orch: &Orchestrator,
    parent: &ThreadId,
    run: &RunId,
    policy: DelegatedWakePolicy,
) -> cgear_contracts::DelegatedTaskRecord {
    let (task, receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent.clone(),
            parent_run_id: run.clone(),
            title: "Review".to_owned(),
            task: "Inspect the changes".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: policy,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    task
}

#[tokio::test]
async fn goal_waits_across_parent_turns_until_last_child_wakes_it() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(TestProviderAdapter::new("mock", false)),
        "Mock",
        true,
    );
    let worker = EffectWorker::start(orch.clone(), registry);
    let run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent, run.clone(), "/goal Review both").await,
        CommandReceiptStatus::Accepted
    );
    let first = delegate_for_goal(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    let second = delegate_for_goal(&orch, &parent, &run, DelegatedWakePolicy::SettledOnly).await;
    let running = |id: &ThreadId| {
        let detail = orch.get_thread_detail(id).unwrap().unwrap();
        detail.runs.last().unwrap().status == RunStatus::Running
    };
    wait_until(Duration::from_secs(5), || {
        running(&parent) && running(&first.child_thread_id) && running(&second.child_thread_id)
    })
    .await;
    settle_run(&orch, &parent, &run, Some("Waiting")).await;
    for (index, task) in [first, second].iter().enumerate() {
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        assert_eq!(detail.runs.len(), index + 1);
        assert_eq!(detail.thread.status, ThreadStatus::Idle);
        let goal = detail.thread.goal.unwrap();
        assert_eq!(goal.status, ThreadGoalStatus::Active);
        assert_eq!(goal.iterations, 0);
        settle_run(
            &orch,
            &task.child_thread_id,
            task.child_run_id.as_ref().unwrap(),
            Some("Reviewed"),
        )
        .await;
        wait_until(Duration::from_secs(5), || running(&parent)).await;
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        let wake = detail.thread.active_run_id.unwrap();
        assert!(detail.items.iter().any(|item| matches!(item,
            TurnItem::UserMessage { run_id: Some(id), sender_thread_id: Some(sender), .. }
            if id == &wake && sender == &task.child_thread_id
        )));
        settle_run(&orch, &parent, &wake, Some("Checking")).await;
    }
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 4);
    assert_eq!(detail.thread.goal.unwrap().iterations, 1);
    assert_eq!(detail.items.iter().filter(|item| matches!(item,
        TurnItem::UserMessage { text, .. } if text.starts_with("Continue working toward the goal:")
    )).count(), 1);
    worker.shutdown().await;
}

#[tokio::test]
async fn goal_only_defers_for_an_expected_delegated_wake() {
    use DelegatedWakePolicy::*;
    for (policy, child_first, marker, expected_runs) in [
        (Silent, false, None, 2),
        (OnComplete, true, None, 1),
        (SettledOnly, true, None, 2),
        (OnComplete, false, Some("<!-- GOAL_COMPLETE -->"), 1),
    ] {
        let orch = make_orchestrator();
        let project = create_project(&orch).await;
        let parent = create_thread(&orch, &project, "Parent").await;
        let run = RunId::generate();
        send_message(&orch, &parent, run.clone(), "/goal Review").await;
        let task = delegate_for_goal(&orch, &parent, &run, policy).await;
        if child_first {
            settle_run(
                &orch,
                &task.child_thread_id,
                task.child_run_id.as_ref().unwrap(),
                Some("Done"),
            )
            .await;
        }
        settle_run(&orch, &parent, &run, marker).await;
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        assert_eq!(
            detail.runs.len(),
            expected_runs,
            "{policy:?}, child_first={child_first}"
        );
        if marker.is_some() {
            assert_eq!(
                detail.thread.goal.unwrap().status,
                ThreadGoalStatus::Completed
            );
        }
    }
}

#[tokio::test]
async fn goal_wait_preserves_user_queue_and_respects_failure_disposal() {
    use DelegatedWakePolicy::{OnComplete, SettledOnly};
    for (policy, dispose) in [
        (OnComplete, false),
        (OnComplete, true),
        (SettledOnly, false),
        (SettledOnly, true),
    ] {
        let orch = make_orchestrator();
        let project = create_project(&orch).await;
        let parent = create_thread(&orch, &project, "Parent").await;
        let run = RunId::generate();
        send_message(&orch, &parent, run.clone(), "/goal Review").await;
        let child = delegate_for_goal(&orch, &parent, &run, policy).await;
        let queued = RunId::generate();
        let receipt = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: parent.clone(),
                run_id: queued.clone(),
                text: "One more constraint".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        settle_run(&orch, &parent, &run, None).await;
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        assert_eq!(detail.thread.active_run_id, Some(queued.clone()));
        assert_eq!(detail.thread.goal.unwrap().iterations, 0);
        orch.ingest_provider_event(ProviderEvent::TurnFailed {
            thread_id: child.child_thread_id,
            run_id: child.child_run_id.unwrap(),
            native_turn_id: None,
            message: "review failed".to_owned(),
            code: None,
            retryable: false,
            failed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
        if dispose {
            let receipt = orch
                .dispose_delegated_task_notification(parent.clone(), child.task_id)
                .await
                .unwrap();
            assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        }
        settle_run(&orch, &parent, &queued, None).await;
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        assert_eq!(detail.runs.len(), if dispose { 3 } else { 2 });
        assert_eq!(detail.thread.active_run_id.is_some(), dispose);
    }
}

#[tokio::test]
async fn settled_only_delivers_late_result_during_a_different_parent_run() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(TestProviderAdapter::new("mock", false)),
        "Mock",
        true,
    );
    let worker = EffectWorker::start(orch.clone(), registry);
    let original = RunId::generate();
    send_message(&orch, &parent, original.clone(), "Review").await;
    let child = delegate_for_goal(&orch, &parent, &original, DelegatedWakePolicy::SettledOnly).await;
    let running = |id: &ThreadId| {
        orch.get_thread_detail(id).unwrap().unwrap().runs.last().unwrap().status == RunStatus::Running
    };
    wait_until(Duration::from_secs(5), || {
        running(&parent) && running(&child.child_thread_id)
    })
    .await;
    settle_run(&orch, &parent, &original, None).await;
    let later = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent, later.clone(), "Follow up").await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(5), || running(&parent)).await;
    settle_run(
        &orch,
        &child.child_thread_id,
        child.child_run_id.as_ref().unwrap(),
        Some("Late result"),
    )
    .await;
    wait_until(Duration::from_secs(5), || {
        orch.get_delegated_task(&child.task_id).unwrap().unwrap()
            .observed_by_parent_run_id.is_some()
    })
    .await;
    let task = orch.get_delegated_task(&child.task_id).unwrap().unwrap();
    assert_eq!(task.work_state, DelegatedTaskWorkState::Completed);
    // The follow-up is a human request that did not delegate this task, so the
    // result waits in a queued wake and starts once that turn settles.
    let wake = task.observed_by_parent_run_id.expect("wake run");
    assert_ne!(wake, later);
    let active = |id: &ThreadId| orch.get_thread_detail(id).unwrap().unwrap().thread.active_run_id;
    assert_eq!(active(&parent), Some(later.clone()));
    settle_run(&orch, &parent, &later, None).await;
    assert_eq!(active(&parent), Some(wake));
    worker.shutdown().await;
}

#[tokio::test]
async fn restart_continuation_skips_delegated_child_when_parent_was_stopped() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(TestProviderAdapter::new("mock", false)),
        "Mock",
        true,
    );
    let worker = EffectWorker::start(orch.clone(), registry);

    let parent_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent, parent_run.clone(), "Coordinate").await,
        CommandReceiptStatus::Accepted
    );
    let child = delegate_for_goal(&orch, &parent, &parent_run, DelegatedWakePolicy::OnComplete).await;
    wait_until(Duration::from_secs(5), || {
        orch.get_thread_detail(&child.child_thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.status == RunStatus::Running))
    })
    .await;

    // Simulate the user manually stopping the parent thread before restart.
    let stop_receipt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: parent.clone(),
            run_id: Some(parent_run),
            reason: Some("Stopped by user".to_owned()),
            hold_queue: Some(true),
        })
        .await
        .expect("interrupt parent");
    assert_eq!(stop_receipt.status, CommandReceiptStatus::Accepted);

    worker.shutdown().await;

    let recovery = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover on startup");
    assert_eq!(
        recovery.continued_threads, 0,
        "delegated child must not auto-continue when parent was manually stopped"
    );

    let child_detail = orch.get_thread_detail(&child.child_thread_id).unwrap().unwrap();
    assert_eq!(child_detail.runs.len(), 1);
    assert_eq!(child_detail.thread.status, ThreadStatus::Interrupted);
}

#[tokio::test]
async fn restart_continuation_includes_interrupted_child_task_note_for_parent_goal() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Goal Parent").await;
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(TestProviderAdapter::new("mock", false)),
        "Mock",
        true,
    );
    let worker = EffectWorker::start(orch.clone(), registry);

    let goal_receipt = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: parent.clone(),
            action: ThreadGoalAction::Set {
                objective: "Complete audit and ship".to_owned(),
            },
        })
        .await
        .expect("set goal");
    assert_eq!(goal_receipt.status, CommandReceiptStatus::Accepted);

    let parent_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent, parent_run.clone(), "Start goal").await,
        CommandReceiptStatus::Accepted
    );
    let child_task_id = cgear_contracts::DelegatedTaskId::generate();
    let (child, child_receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: Some(child_task_id.clone()),
            parent_thread_id: parent.clone(),
            parent_run_id: parent_run.clone(),
            title: "Audit auth boundary".to_owned(),
            task: "Check auth invariants".to_owned(),
            role: Some("reviewer".to_owned()),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
        })
        .await
        .expect("create delegated child");
    assert_eq!(child_receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        orch.get_thread_detail(&parent)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == parent_run && r.status == RunStatus::Running))
            && orch
                .get_thread_detail(&child.child_thread_id)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.iter().any(|r| r.status == RunStatus::Running))
    })
    .await;

    worker.shutdown().await;

    let recovery = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover on startup");
    assert!(
        recovery.continued_threads >= 1,
        "parent goal thread should be auto-continued"
    );

    let parent_detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    let cont_prompt = parent_detail
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::UserMessage {
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                text,
                ..
            } => Some(text.as_str()),
            _ => None,
        })
        .last()
        .expect("restart continuation prompt on parent");
    assert!(
        cont_prompt.contains("Audit auth boundary"),
        "expected interrupted child title in continuation prompt: {cont_prompt}"
    );
    assert!(
        cont_prompt.contains(child_task_id.as_str()),
        "expected interrupted child task ID in continuation prompt: {cont_prompt}"
    );
}

#[tokio::test]
async fn ordinary_main_thread_continues_on_startup_when_setting_enabled() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Ordinary main thread").await;
    let run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run_id.clone(), "Refactor the parser").await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: Some("turn_ordinary".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("ingest turn started");

    // Default ServerSettings has continue_threads_after_server_update = true.
    let settings = {
        let db = orch.db().lock().unwrap();
        cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap()
    };
    assert!(settings.continue_threads_after_server_update);

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(summary.interrupted_runs, 1);
    assert_eq!(summary.continued_threads, 1);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 2);
    assert_eq!(detail.runs[0].id, run_id);
    assert_eq!(detail.runs[0].status, RunStatus::Interrupted);
    assert_eq!(
        detail.runs[0].error.as_deref(),
        Some("interrupted by server restart")
    );
    assert_eq!(detail.runs[1].created_by, Actor::Agent);
    assert_eq!(detail.runs[1].creation_source, CreationSource::Server);
    assert_eq!(
        detail.thread.active_run_id.as_ref(),
        Some(&detail.runs[1].id)
    );
    assert_eq!(detail.thread.status, ThreadStatus::Running);
    assert!(detail.thread.goal.is_none());
    assert!(detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage {
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            text,
            ..
        } if text.contains("Note: cgear-server restarted")
            && text.contains("Before you repeat one that changes state, confirm it did not take effect and is not still running")
    )));
}

#[tokio::test]
async fn restart_continuation_skips_all_threads_when_setting_disabled() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        cgear_core::SettingsStore::save_server_settings(
            db.connection(),
            &cgear_contracts::ServerSettings {
                continue_threads_after_server_update: false,
                ..Default::default()
            },
        )
        .unwrap();
    }

    let project_id = create_project(&orch).await;
    let ordinary_thread = create_thread(&orch, &project_id, "Ordinary").await;
    let goal_thread = create_thread(&orch, &project_id, "Goal").await;
    let ordinary_run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &ordinary_thread, ordinary_run_id.clone(), "ordinary work").await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: ordinary_thread.clone(),
        run_id: ordinary_run_id,
        native_turn_id: Some("turn_ordinary_disabled".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("ingest ordinary turn started");
    let goal_run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &goal_thread, goal_run_id.clone(), "/goal goal work").await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: goal_thread.clone(),
        run_id: goal_run_id,
        native_turn_id: Some("turn_goal_disabled".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("ingest goal turn started");

    let summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(summary.interrupted_runs, 2);
    assert_eq!(summary.continued_threads, 0);

    for tid in [&ordinary_thread, &goal_thread] {
        let detail = orch.get_thread_detail(tid).unwrap().unwrap();
        assert_eq!(detail.runs.len(), 1);
        assert_eq!(detail.runs[0].status, RunStatus::Interrupted);
        assert_eq!(detail.thread.status, ThreadStatus::Interrupted);
        assert!(detail.thread.active_run_id.is_none());
    }
}

#[tokio::test]
async fn shutdown_recovery_ignores_late_turn_settled_from_provider() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Shutdown race").await;
    let adapter = Arc::new(TestProviderAdapter::new("mock", false));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run_id.clone(), "Long-running work").await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(5), || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == run_id && r.status == RunStatus::Running))
    })
    .await;

    // Grab the live provider event sender so we can simulate an exiting child reporting
    // TurnSettled right after shutdown begins.
    let provider_tx = adapter
        .senders
        .lock()
        .unwrap()
        .values()
        .next()
        .cloned()
        .expect("active provider sender");

    let shutdown_handle = worker.shutdown_handle();
    shutdown_handle.prepare_for_shutdown().await;

    // Late TurnSettled emitted via both the provider stream and direct ingestion must be ignored.
    let late_event = ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: Some("late shutdown completion".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    };
    let _ = provider_tx.send(late_event.clone());
    orch.ingest_provider_event(late_event)
        .await
        .expect("ingest late event ignored");

    let shutdown_summary = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown_summary.interrupted_runs, 1);
    assert_eq!(shutdown_summary.continued_threads, 0);

    worker.shutdown().await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 1);
    assert_eq!(detail.runs[0].status, RunStatus::Interrupted);
    assert_eq!(
        detail.runs[0].error.as_deref(),
        Some("interrupted by server restart")
    );
    assert_eq!(detail.thread.status, ThreadStatus::Interrupted);
    assert!(detail.thread.active_run_id.is_none());

    let recorded_run_id: Option<String> = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT interrupted_run_id FROM restart_recovery_state WHERE thread_id = ?1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .expect("restart_recovery_state row")
    };
    assert_eq!(recorded_run_id.as_deref(), Some(run_id.as_str()));

    // Verify next startup sees the persisted interruption and continues the ordinary thread.
    let startup_summary = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup_summary.interrupted_runs, 0);
    assert_eq!(startup_summary.continued_threads, 1);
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

async fn setup_topic_worker_for_restart(
    session_id: &str,
    session_mode: RuntimeMode,
    topic_ceiling: RuntimeMode,
) -> (
    Orchestrator,
    cgear_contracts::TopicId,
    ThreadId,
    ThreadId,
    cgear_contracts::DelegatedTaskId,
) {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let topic_id = cgear_contracts::TopicId::new(format!("topic_{}", uuid::Uuid::new_v4()));
    let lead_thread_id = ThreadId::new(format!("lead_{}", uuid::Uuid::new_v4()));

    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: topic_id.to_string(),
            title: "Restart Grant Topic".to_owned(),
            brief_md: "Test brief".to_owned(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("mock"),
            model_selection: model_selection(),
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

    seed_auth_session_with_mode(&orch, session_id, session_mode);
    let lead_run_id = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_thread_id.clone(),
                run_id: lead_run_id.clone(),
                text: "Delegate work".to_owned(),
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

    let task_id = cgear_contracts::DelegatedTaskId::generate();
    let worker_thread_id = ThreadId::generate();
    let worker_run_id = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: task_id.clone(),
                parent_thread_id: lead_thread_id.clone(),
                parent_run_id: lead_run_id.clone(),
                child_thread_id: worker_thread_id.clone(),
                child_run_id: worker_run_id,
                title: "Topic Worker job".to_owned(),
                task: "Perform implementation".to_owned(),
                role: Some("worker".to_owned()),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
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
        .expect("delegate topic worker");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    settle_run(&orch, &lead_thread_id, &lead_run_id, Some("Delegated")).await;
    let worker_before = orch.get_thread_detail(&worker_thread_id).unwrap().unwrap();
    assert_eq!(worker_before.thread.runtime_mode, RuntimeMode::FullAccess);
    assert_eq!(worker_before.runs[0].runtime_mode, RuntimeMode::FullAccess);
    assert_eq!(
        worker_before.runs[0]
            .delegation_grant
            .as_ref()
            .map(|g| g.runtime_ceiling),
        Some(RuntimeMode::FullAccess)
    );

    (orch, topic_id, lead_thread_id, worker_thread_id, task_id)
}

#[tokio::test]
async fn topic_worker_restart_continuation_preserves_full_access_grant_under_readonly_lead() {
    let session_id = "sess_restart_full";
    let (orch, topic_id, lead_thread_id, worker_thread_id, task_id) =
        setup_topic_worker_for_restart(
            session_id,
            RuntimeMode::FullAccess,
            RuntimeMode::FullAccess,
        )
        .await;

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let lead_after = orch.get_thread_detail(&lead_thread_id).unwrap().unwrap();
    assert_eq!(lead_after.thread.runtime_mode, RuntimeMode::ApprovalRequired);

    let worker_after = orch.get_thread_detail(&worker_thread_id).unwrap().unwrap();
    assert_eq!(worker_after.runs.len(), 2);
    let continued = &worker_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::FullAccess);
    assert_eq!(continued.delegated_task_id.as_ref(), Some(&task_id));
    let grant = continued
        .delegation_grant
        .as_ref()
        .expect("delegation_grant preserved on Topic Worker continuation");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::FullAccess);
    assert_eq!(grant.granted_by_session_id.as_deref(), Some(session_id));
    let topic = orch
        .get_topic_shell(&topic_id)
        .unwrap()
        .expect("topic exists");
    assert_eq!(grant.topic_revision, Some(topic.revision));
    assert_eq!(worker_after.thread.runtime_mode, RuntimeMode::FullAccess);
}

#[tokio::test]
async fn topic_worker_restart_continuation_clamps_to_lowered_topic_and_session_ceilings() {
    // 1. Lowered Topic worker_runtime_ceiling clamps both run mode and grant ceiling.
    let (orch_topic, topic_id, _lead_id, worker_id, _task_id) =
        setup_topic_worker_for_restart(
            "sess_topic_clamp",
            RuntimeMode::FullAccess,
            RuntimeMode::FullAccess,
        )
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

    let worker_after = orch_topic.get_thread_detail(&worker_id).unwrap().unwrap();
    let continued = &worker_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::AutoAcceptEdits);
    assert_eq!(worker_after.thread.runtime_mode, RuntimeMode::AutoAcceptEdits);
    let grant = continued.delegation_grant.as_ref().expect("grant preserved");
    assert_eq!(grant.runtime_ceiling, RuntimeMode::AutoAcceptEdits);
    let topic = orch_topic.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(grant.topic_revision, Some(topic.revision));

    // 2. Lowered granting session max_runtime_mode clamps both run mode and grant ceiling.
    let session_id = "sess_session_clamp";
    let (orch_sess, _topic_id, _lead_id, worker_id, _task_id) =
        setup_topic_worker_for_restart(
            session_id,
            RuntimeMode::FullAccess,
            RuntimeMode::FullAccess,
        )
        .await;
    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch_sess)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    {
        let db = orch_sess.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE auth_sessions SET max_runtime_mode = 'auto' WHERE session_id = ?1",
                [session_id],
            )
            .expect("lower session max_runtime_mode");
    }

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch_sess)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let worker_after = orch_sess.get_thread_detail(&worker_id).unwrap().unwrap();
    let continued = &worker_after.runs[1];
    assert_eq!(continued.runtime_mode, RuntimeMode::Auto);
    assert_eq!(worker_after.thread.runtime_mode, RuntimeMode::Auto);
    assert_eq!(
        continued
            .delegation_grant
            .as_ref()
            .map(|g| g.runtime_ceiling),
        Some(RuntimeMode::Auto)
    );
}

#[tokio::test]
async fn topic_worker_restart_continuation_rejects_revoked_grant_session() {
    let session_id = "sess_revoked_restart";
    let (orch, _topic_id, _lead_id, worker_id, task_id) = setup_topic_worker_for_restart(
        session_id,
        RuntimeMode::FullAccess,
        RuntimeMode::FullAccess,
    )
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
    assert_eq!(startup.continued_threads, 0);

    let worker_after = orch.get_thread_detail(&worker_id).unwrap().unwrap();
    assert_eq!(worker_after.runs.len(), 1);
    assert_eq!(worker_after.thread.status, ThreadStatus::Interrupted);

    let direct = orch
        .enqueue_restart_continuation(
            worker_id,
            RunId::generate(),
            "continue".to_owned(),
            Some(task_id),
        )
        .await
        .expect("enqueue_restart_continuation");
    assert_eq!(direct.status, CommandReceiptStatus::Rejected);
    assert!(
        direct.error.as_deref().unwrap_or("").contains("revoked"),
        "expected revoked error, got {:?}",
        direct.error
    );
}

#[tokio::test]
async fn non_topic_subagent_restart_continuation_clamps_to_parent_runtime_mode() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let parent_thread_id = create_thread(&orch, &project_id, "Non-topic Parent").await;
    let parent_run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_thread_id, parent_run_id.clone(), "Plan").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(&orch, &parent_thread_id, &parent_run_id, Some("Done")).await;

    let (task, receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id,
            title: "Subagent".to_owned(),
            task: "Work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Lower non-Topic parent thread mode to ApprovalRequired before restarting.
    let mode_receipt = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: parent_thread_id,
            title: None,
            pinned: None,
            model_selection: None,
            runtime_mode: Some(RuntimeMode::ApprovalRequired),
            interaction_mode: None,
        })
        .await
        .expect("lower parent runtime_mode");
    assert_eq!(mode_receipt.status, CommandReceiptStatus::Accepted);

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("recover_on_shutdown");
    assert_eq!(shutdown.interrupted_runs, 1);

    let startup = ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert_eq!(startup.continued_threads, 1);

    let child_after = orch
        .get_thread_detail(&task.child_thread_id)
        .unwrap()
        .unwrap();
    assert_eq!(child_after.runs.len(), 2);
    assert_eq!(child_after.runs[1].runtime_mode, RuntimeMode::ApprovalRequired);
    assert!(child_after.runs[1].delegation_grant.is_none());
    assert_eq!(child_after.thread.runtime_mode, RuntimeMode::ApprovalRequired);
}
