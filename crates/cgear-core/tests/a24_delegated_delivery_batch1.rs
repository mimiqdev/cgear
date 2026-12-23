use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CompletionDelivery, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskRecord,
    DelegatedTaskWorkState, DelegatedWakePolicy, EnvironmentId, HandoffId, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, OutboxEffect, ProjectId, ProviderAdapter,
    ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind,
    ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, SessionId, ThreadHandoffMode, ThreadHandoffRecord,
    ThreadHandoffStatus, ThreadId, ThreadStatus, TurnItem,
};
use cgear_core::orchestrator::DelegatedResultDeliveryOutcome;
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, Orchestrator, OrchestratorConfig,
    ProjectionStore, ProviderRegistry, ProviderRuntimeRecoveryService,
};
use tokio::sync::mpsc::UnboundedSender;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "a24-delegated-delivery-test".to_owned(),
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
            title: "A24 Project".to_owned(),
            workspace_root: "/tmp/a24-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(orch: &Orchestrator, project_id: &ProjectId, title: &str) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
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
            link_origin: None,
        })
        .await
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_user_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: RunId,
    text: &str,
    queue_if_running: bool,
) -> CommandReceiptStatus {
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id,
        text: text.to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        sender_thread_id: None,
        model_selection: None,
        queue_if_running,
        attachments: Vec::new(),
    })
    .await
    .expect("run send message")
    .status
}

async fn delegate_task(
    orch: &Orchestrator,
    parent_thread_id: &ThreadId,
    parent_run_id: &RunId,
    wake_policy: DelegatedWakePolicy,
) -> DelegatedTaskRecord {
    let (task, receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            title: "Child task".to_owned(),
            task: "Do delegated work".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy,
        })
        .await
        .expect("create delegated task");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    task
}

async fn settle_run(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId, summary: &str) {
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: Some(summary.to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("turn settled");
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

fn notification_statuses(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    task_id: &cgear_contracts::DelegatedTaskId,
) -> Vec<String> {
    let db = orch.db().lock().unwrap();
    let mut stmt = db
        .connection()
        .prepare(
            "SELECT status FROM notification_mailbox
             WHERE thread_id = ?1 AND source_kind = 'delegated_task' AND source_id = ?2
             ORDER BY created_at ASC, rowid ASC",
        )
        .unwrap();
    stmt.query_map(
        rusqlite::params![thread_id.as_str(), task_id.as_str()],
        |row| row.get::<_, String>(0),
    )
    .unwrap()
    .map(|r| r.unwrap())
    .collect()
}

fn set_notification_status(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    task_id: &cgear_contracts::DelegatedTaskId,
    status: &str,
) {
    let db = orch.db().lock().unwrap();
    db.connection()
        .execute(
            "UPDATE notification_mailbox SET status = ?1
             WHERE thread_id = ?2 AND source_kind = 'delegated_task' AND source_id = ?3",
            rusqlite::params![status, thread_id.as_str(), task_id.as_str()],
        )
        .unwrap();
}

struct MockAdapter {
    instance_id: ProviderInstanceId,
    supports_active_steering: bool,
    starts: Mutex<Vec<ProviderStartTurnInput>>,
    steers: Mutex<Vec<ProviderSteerTurnInput>>,
    fail_steer: bool,
    refuse_once: std::sync::atomic::AtomicBool,
    sessions: Mutex<HashMap<SessionId, UnboundedSender<ProviderEvent>>>,
}

impl MockAdapter {
    fn new(supports_active_steering: bool) -> Self {
        Self {
            instance_id: ProviderInstanceId::new("mock"),
            supports_active_steering,
            starts: Mutex::default(),
            steers: Mutex::default(),
            fail_steer: false,
            refuse_once: Default::default(),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

#[async_trait]
impl ProviderAdapter for MockAdapter {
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
                supports_active_steering: self.supports_active_steering,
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
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock Model".to_owned()),
            description: None,
            context_window: None,
            options: Vec::new(),
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        event_tx: UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        let session_id = input.session_id.clone();
        self.sessions
            .lock()
            .unwrap()
            .insert(session_id, event_tx);
        Ok(format!("native_{}", input.thread_id))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        if input.message.text.contains("crash-boundary-result")
            && let Some(dir) = std::env::var_os("CGEAR_A24_CRASH_FIXTURE")
        {
            std::fs::write(std::path::PathBuf::from(dir).join("received"), input.run_id.as_str()).unwrap();
            std::future::pending::<()>().await;
        }
        if self.refuse_once.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return Err(ProviderAdapterError::TurnStartFailed("fixture refusal".into()));
        }
        self.starts.lock().unwrap().push(input.clone());
        if let Some(tx) = self.sessions.lock().unwrap().get(&input.session_id) {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                started_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        self.steers.lock().unwrap().push(input);
        if self.fail_steer {
            return Err(ProviderAdapterError::SteerFailed("fixture refusal".into()));
        }
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        if let Some(tx) = self.sessions.lock().unwrap().get(&input.session_id) {
            let _ = tx.send(ProviderEvent::TurnFailed {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                message: "interrupted".to_owned(),
                code: None,
                retryable: false,
                failed_at: IsoDateTime::now(),
            });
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
        self.sessions.lock().unwrap().remove(session_id);
        Ok(())
    }
}

#[tokio::test]
async fn settled_only_suppresses_original_run_and_does_not_replay_on_settle() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let original_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, original_run.clone(), "Initial", false).await,
        CommandReceiptStatus::Accepted
    );

    let task = delegate_task(&orch, &parent, &original_run, DelegatedWakePolicy::SettledOnly).await;
    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Suppressed result",
    )
    .await;

    assert!(notification_statuses(&orch, &parent, &task.task_id).is_empty());
    let after_child = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(after_child.work_state, DelegatedTaskWorkState::ResultAvailable);
    assert_eq!(after_child.summary.as_deref(), Some("Suppressed result"));

    settle_run(&orch, &parent, &original_run, "Parent done").await;
    assert!(notification_statuses(&orch, &parent, &task.task_id).is_empty());
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 1);
    assert_eq!(detail.thread.status, ThreadStatus::Idle);
}

#[tokio::test]
async fn settled_only_late_result_queues_behind_non_steerable_subsequent_parent_run() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(MockAdapter::new(false)), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let original_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, original_run.clone(), "Original", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &original_run, DelegatedWakePolicy::SettledOnly).await;
    let run_is_running = |tid: &ThreadId, rid: &RunId| {
        orch.get_thread_detail(tid)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| &r.id == rid && r.status == RunStatus::Running)
    };
    wait_until(Duration::from_secs(5), || {
        run_is_running(&parent, &original_run)
            && run_is_running(&task.child_thread_id, task.child_run_id.as_ref().unwrap())
    })
    .await;

    settle_run(&orch, &parent, &original_run, "Original settled").await;
    let later_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, later_run.clone(), "Later turn", false).await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(5), || run_is_running(&parent, &later_run)).await;

    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Late non-steerable result",
    )
    .await;

    wait_until(Duration::from_secs(5), || {
        notification_statuses(&orch, &parent, &task.task_id) == vec!["delivered".to_owned()]
    })
    .await;
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.thread.active_run_id, Some(later_run.clone()));
    assert_eq!(detail.runs.len(), 3);
    assert_eq!(detail.runs[2].status, RunStatus::Queued);
    assert_eq!(detail.runs[2].created_by, Actor::Agent);
    let delivered_task = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(delivered_task.work_state, DelegatedTaskWorkState::Completed);
    assert_eq!(
        delivered_task.observed_by_parent_run_id,
        Some(detail.runs[2].id.clone())
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn restart_recovers_orphaned_claimed_notification_and_deduplicates_retries() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let original_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, original_run.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &original_run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &original_run, "Parent idle").await;
    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Child done",
    )
    .await;

    // Simulate a crash after mailbox claim while the durable outbox effect was still running.
    set_notification_status(&orch, &parent, &task.task_id, "claimed");
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE effect_outbox SET status = 'running'
                 WHERE thread_id = ?1 AND effect_type = 'deliverDelegatedResult'",
                [parent.as_str()],
            )
            .unwrap();
    }

    ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("startup recovery");
    assert_eq!(
        notification_statuses(&orch, &parent, &task.task_id),
        vec!["pending".to_owned()]
    );

    let registry = ProviderRegistry::new();
    registry.register(Arc::new(MockAdapter::new(false)), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    wait_until(Duration::from_secs(5), || {
        notification_statuses(&orch, &parent, &task.task_id) == vec!["delivered".to_owned()]
    })
    .await;

    let first_run_count = orch.get_thread_detail(&parent).unwrap().unwrap().runs.len();
    assert_eq!(first_run_count, 2);
    {
        let db = orch.db().lock().unwrap();
        let (receipt_seq, final_event_seq): (i64, i64) = db.connection().query_row(
            "SELECT c.result_sequence, MAX(e.sequence) FROM command_receipts c
             JOIN events e ON e.command_id = c.command_id
             WHERE c.aggregate_id = ?1 AND c.command_type = 'deliverDelegatedResult'
             GROUP BY c.command_id",
            [parent.as_str()], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(receipt_seq, final_event_seq);
    }

    // Calling delivery again or enqueuing a duplicate outbox effect must not wake the parent twice.
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Skipped
    );
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            ProjectionStore::enqueue_outbox_effect(
                tx,
                "eff_dup_delivery",
                &CommandId::generate(),
                &parent,
                &OutboxEffect::DeliverDelegatedResult {
                    parent_thread_id: parent.clone(),
                    parent_run_id: original_run.clone(),
                    task_id: task.task_id.clone(),
                },
                &IsoDateTime::now(),
            )
        })
        .unwrap();
    }
    wait_until(Duration::from_secs(5), || {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT status FROM effect_outbox WHERE effect_id = 'eff_dup_delivery'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
            == "succeeded"
    })
    .await;
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().runs.len(),
        first_run_count
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn handoff_locked_and_archived_parents_never_forge_delivery() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let original_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, original_run.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &original_run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &original_run, "Parent idle").await;
    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Needs delivery",
    )
    .await;

    // Lock parent thread via an Offered handoff and simulate a previously claimed mailbox row.
    set_notification_status(&orch, &parent, &task.task_id, "claimed");
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            let mut shell = ProjectionStore::get_thread_shell(tx, &parent)?.unwrap();
            shell.handoff = Some(ThreadHandoffRecord {
                id: HandoffId::generate(),
                thread_id: parent.clone(),
                status: ThreadHandoffStatus::Offered,
                mode: ThreadHandoffMode::ConversationOnly,
                source_environment_id: EnvironmentId::new("env_src"),
                target_environment_id: EnvironmentId::new("env_dst"),
                target_project_id: None,
                summary: None,
                error: None,
                created_at: IsoDateTime::now(),
                updated_at: IsoDateTime::now(),
            });
            ProjectionStore::upsert_thread(tx, &shell)
        })
        .unwrap();
    }

    let registry = ProviderRegistry::new();
    registry.register(Arc::new(MockAdapter::new(false)), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    wait_until(Duration::from_secs(5), || {
        orch.db().lock().unwrap().transaction(|tx| Ok::<_, rusqlite::Error>(tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM effect_outbox WHERE thread_id = ?1
             AND effect_type = 'deliverDelegatedResult' AND status = 'pending'
             AND attempt_count > 0 AND available_at > updated_at)",
            [parent.as_str()], |row| row.get::<_, bool>(0),
        )?)).unwrap()
    }).await;
    assert_eq!(
        notification_statuses(&orch, &parent, &task.task_id),
        vec!["pending".to_owned()]
    );
    let still_waiting = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(still_waiting.work_state, DelegatedTaskWorkState::ResultAvailable);
    assert!(still_waiting.observed_by_parent_run_id.is_none());

    // Release lock and retry delivery -> succeeds once.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            let mut shell = ProjectionStore::get_thread_shell(tx, &parent)?.unwrap();
            shell.handoff = None;
            ProjectionStore::upsert_thread(tx, &shell)
        })
        .unwrap();
    }
    wait_until(Duration::from_secs(5), || {
        orch.get_delegated_task(&task.task_id).unwrap().unwrap().work_state
            == DelegatedTaskWorkState::Completed
    }).await;
    worker.shutdown().await;
    let delivered = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(delivered.work_state, DelegatedTaskWorkState::Completed);
    let obs_run = delivered.observed_by_parent_run_id.expect("observed run");
    assert!(
        orch.get_thread_detail(&parent)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == obs_run),
        "observed_by_parent_run_id must point to an existing run"
    );

    // Archived parent dismisses pending notification without forging Completed/observation.
    let archived_parent = create_thread(&orch, &project, "Archived Parent").await;
    let archived_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &archived_parent, archived_run.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );
    let archived_task =
        delegate_task(&orch, &archived_parent, &archived_run, DelegatedWakePolicy::OnComplete)
            .await;
    settle_run(&orch, &archived_parent, &archived_run, "Idle").await;
    settle_run(
        &orch,
        &archived_task.child_thread_id,
        archived_task.child_run_id.as_ref().unwrap(),
        "Too late",
    )
    .await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            let mut shell = ProjectionStore::get_thread_shell(tx, &archived_parent)?.unwrap();
            shell.archived_at = Some(IsoDateTime::now());
            ProjectionStore::upsert_thread(tx, &shell)
        })
        .unwrap();
    }
    assert_eq!(
        orch.deliver_delegated_result(&archived_parent, &archived_task.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Skipped
    );
    assert_eq!(
        notification_statuses(&orch, &archived_parent, &archived_task.task_id),
        vec!["dismissed".to_owned()]
    );
    let unconsumed = orch
        .get_delegated_task(&archived_task.task_id)
        .unwrap()
        .unwrap();
    assert_eq!(unconsumed.work_state, DelegatedTaskWorkState::ResultAvailable);
    assert!(unconsumed.observed_by_parent_run_id.is_none());
}

#[tokio::test]
async fn dispose_observation_and_policy_changes_stay_consistent_and_idempotent() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let parent_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, parent_run.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );

    // 1. Dispose cancels even a previously claimed notification and repeated dispose keeps timestamp.
    let t1 = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::OnComplete).await;
    settle_run(
        &orch,
        &t1.child_thread_id,
        t1.child_run_id.as_ref().unwrap(),
        "t1 result",
    )
    .await;
    set_notification_status(&orch, &parent, &t1.task_id, "claimed");
    assert_eq!(
        orch.dispose_delegated_task_notification(parent.clone(), t1.task_id.clone())
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let first_disposed = orch.get_delegated_task(&t1.task_id).unwrap().unwrap();
    assert!(first_disposed.notification_disposed_at.is_some());
    assert_eq!(
        notification_statuses(&orch, &parent, &t1.task_id),
        vec!["dismissed".to_owned()]
    );
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(
        orch.dispose_delegated_task_notification(parent.clone(), t1.task_id.clone())
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let second_disposed = orch.get_delegated_task(&t1.task_id).unwrap().unwrap();
    assert_eq!(
        second_disposed.notification_disposed_at,
        first_disposed.notification_disposed_at
    );
    assert_eq!(second_disposed.updated_at, first_disposed.updated_at);
    assert_eq!(
        orch.deliver_delegated_result(&parent, &t1.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Skipped
    );

    // 2. Reading result via mark_delegated_task_delivered_by dismisses pending wake and locks observer.
    let t2 = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::OnComplete).await;
    settle_run(
        &orch,
        &t2.child_thread_id,
        t2.child_run_id.as_ref().unwrap(),
        "t2 result",
    )
    .await;
    assert_eq!(
        notification_statuses(&orch, &parent, &t2.task_id),
        vec!["pending".to_owned()]
    );
    let observed = orch
        .mark_delegated_task_delivered_by(&t2.task_id, Some(&parent_run))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(observed.work_state, DelegatedTaskWorkState::Completed);
    assert_eq!(observed.observed_by_parent_run_id, Some(parent_run.clone()));
    assert_eq!(
        notification_statuses(&orch, &parent, &t2.task_id),
        vec!["dismissed".to_owned()]
    );
    assert_eq!(
        orch.deliver_delegated_result(&parent, &t2.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Skipped
    );

    // 3. Policy Silent -> OnComplete on a terminal task while parent_run is live re-plans one wake;
    //    OnComplete -> Silent dismisses pending wake; switching after parent_run settles does not replay.
    let t3 = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::Silent).await;
    settle_run(
        &orch,
        &t3.child_thread_id,
        t3.child_run_id.as_ref().unwrap(),
        "t3 result",
    )
    .await;
    assert!(notification_statuses(&orch, &parent, &t3.task_id).is_empty());
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t3.task_id.clone(),
        DelegatedWakePolicy::OnComplete,
    )
    .await
    .unwrap();
    assert_eq!(
        notification_statuses(&orch, &parent, &t3.task_id),
        vec!["pending".to_owned()]
    );
    // Changing back to Silent dismisses the pending notification.
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t3.task_id.clone(),
        DelegatedWakePolicy::Silent,
    )
    .await
    .unwrap();
    assert_eq!(
        notification_statuses(&orch, &parent, &t3.task_id),
        vec!["dismissed".to_owned()]
    );
    // Re-enabling OnComplete while parent_run is still live re-plans cleanly.
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t3.task_id.clone(),
        DelegatedWakePolicy::OnComplete,
    )
    .await
    .unwrap();
    assert_eq!(
        notification_statuses(&orch, &parent, &t3.task_id),
        vec!["dismissed".to_owned(), "pending".to_owned()]
    );
    // After delivery, toggling Silent -> OnComplete must NOT duplicate the wake.
    assert_eq!(
        orch.deliver_delegated_result(&parent, &t3.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Delivered
    );
    assert_eq!(
        notification_statuses(&orch, &parent, &t3.task_id),
        vec!["dismissed".to_owned(), "delivered".to_owned()]
    );
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t3.task_id.clone(),
        DelegatedWakePolicy::Silent,
    )
    .await
    .unwrap();
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t3.task_id.clone(),
        DelegatedWakePolicy::OnComplete,
    )
    .await
    .unwrap();
    assert_eq!(
        notification_statuses(&orch, &parent, &t3.task_id),
        vec!["dismissed".to_owned(), "delivered".to_owned()]
    );

    // 4. Switching Silent -> OnComplete after the spawning parent_run settled must not enqueue a late wake.
    let t4 = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::Silent).await;
    settle_run(
        &orch,
        &t4.child_thread_id,
        t4.child_run_id.as_ref().unwrap(),
        "t4 result",
    )
    .await;
    settle_run(&orch, &parent, &parent_run, "Parent settled").await;
    orch.update_delegated_task_wake_policy(
        parent.clone(),
        t4.task_id.clone(),
        DelegatedWakePolicy::OnComplete,
    )
    .await
    .unwrap();
    assert!(notification_statuses(&orch, &parent, &t4.task_id).is_empty());
}

#[tokio::test]
async fn cancelled_task_and_existing_receipt_prevent_resurrection_or_duplicate_wake() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let parent_run = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, parent_run.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );

    // Cancel task and simulate a stray non-terminal run pointing at the same delegated_task_id.
    let task = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::OnComplete).await;
    assert_eq!(
        orch.cancel_delegated_task(parent.clone(), task.task_id.clone(), Some("stop".to_owned()))
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let stray_run_id = RunId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            let mut stray = ProjectionStore::get_run(tx, task.child_run_id.as_ref().unwrap())?
                .unwrap();
            stray.id = stray_run_id.clone();
            stray.ordinal = 2;
            stray.status = RunStatus::Running;
            stray.completed_at = None;
            stray.error = None;
            ProjectionStore::upsert_run(tx, &stray)
        })
        .unwrap();
    }
    settle_run(&orch, &task.child_thread_id, &stray_run_id, "stray result").await;
    let still_cancelled = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(still_cancelled.status, RunStatus::Cancelled);
    assert_eq!(still_cancelled.work_state, DelegatedTaskWorkState::Cancelled);
    assert!(notification_statuses(&orch, &parent, &task.task_id).is_empty());

    // A pre-existing Accepted receipt for the notification entry prevents duplicate wake even if mailbox is reset to pending.
    let task2 = delegate_task(&orch, &parent, &parent_run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &parent_run, "Parent idle").await;
    settle_run(
        &orch,
        &task2.child_thread_id,
        task2.child_run_id.as_ref().unwrap(),
        "done",
    )
    .await;
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task2.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Delivered
    );
    let run_count = orch.get_thread_detail(&parent).unwrap().unwrap().runs.len();
    set_notification_status(&orch, &parent, &task2.task_id, "pending");
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task2.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Skipped
    );
    assert_eq!(
        notification_statuses(&orch, &parent, &task2.task_id),
        vec!["delivered".to_owned()]
    );
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().runs.len(),
        run_count
    );
}

#[tokio::test]
async fn delegated_delivery_respects_queue_held_and_existing_user_queue_priority() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let r1 = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, r1.clone(), "First", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &r1, DelegatedWakePolicy::OnComplete).await;

    let user_queued = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, user_queued.clone(), "User follow-up", true).await,
        CommandReceiptStatus::Accepted
    );
    // Keep the human lane strictly earlier even on a millisecond clock.
    orch.db().lock().unwrap().connection().execute(
        "UPDATE runs SET requested_at='2026-01-01T00:00:00.000Z' WHERE id=?1",
        [user_queued.as_str()],
    ).unwrap();
    // Interrupting r1 with a queued user follow-up sets queue_held = true and leaves parent idle/interrupted.
    let interrupt_r = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: parent.clone(),
            run_id: Some(r1.clone()),
            reason: None,
            hold_queue: None,
        })
        .await
        .unwrap();
    assert_eq!(interrupt_r.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_detail(&parent).unwrap().unwrap().thread.queue_held);

    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Child done while held",
    )
    .await;
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Delivered
    );

    let after_deliver = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert!(after_deliver.thread.queue_held, "delivery must not clear queue_held");
    assert!(
        after_deliver.thread.active_run_id.is_none(),
        "delivery must not start immediately while queue_held"
    );
    assert_eq!(after_deliver.runs.len(), 3);
    assert_eq!(after_deliver.runs[1].id, user_queued);
    assert_eq!(after_deliver.runs[1].status, RunStatus::Queued);
    assert_eq!(after_deliver.runs[2].created_by, Actor::Agent);
    assert_eq!(after_deliver.runs[2].status, RunStatus::Queued);

    let wake = after_deliver.runs[2].id.clone();
    for command in [
        OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(), thread_id: parent.clone(), run_id: wake.clone(),
            text: "edited".to_owned(), attachments: None,
        },
        OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(), thread_id: parent.clone(), run_id: wake.clone(),
        },
        OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(), thread_id: parent.clone(), run_id: wake.clone(),
        },
        OrchestrationCommand::RunCancelQueued {
            command_id: CommandId::generate(), thread_id: parent.clone(), run_id: wake.clone(),
        },
        OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(), thread_id: parent.clone(),
            run_ids: vec![wake.clone(), user_queued.clone()],
        },
    ] {
        let receipt = orch.dispatch(command).await.unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert!(receipt.error.unwrap().contains("automatic delivery"));
    }
    let unchanged = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(unchanged.runs, after_deliver.runs);
    assert_eq!(unchanged.items, after_deliver.items);
    assert!(unchanged.thread.queue_held);

    // Resuming the queue starts the user's queued message FIRST, and only after it settles starts the wake.
    let resume_r = orch
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: parent.clone(),
        })
        .await
        .unwrap();
    assert_eq!(resume_r.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().thread.active_run_id,
        Some(user_queued.clone())
    );
    let wake_id = after_deliver.runs[2].id.clone();
    settle_run(&orch, &parent, &user_queued, "User turn done").await;
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().thread.active_run_id,
        Some(wake_id)
    );
}

#[tokio::test]
async fn delegated_delivery_queues_behind_user_message_when_parent_is_running() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let r1 = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, r1.clone(), "First", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &r1, DelegatedWakePolicy::OnComplete).await;
    let user_queued = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, user_queued.clone(), "User queued", true).await,
        CommandReceiptStatus::Accepted
    );
    // Keep the human lane strictly earlier even on a millisecond clock.
    orch.db().lock().unwrap().connection().execute(
        "UPDATE runs SET requested_at='2026-01-01T00:00:00.000Z' WHERE id=?1",
        [user_queued.as_str()],
    ).unwrap();

    settle_run(
        &orch,
        &task.child_thread_id,
        task.child_run_id.as_ref().unwrap(),
        "Child done while busy",
    )
    .await;
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Delivered
    );

    let after_deliver = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(after_deliver.thread.active_run_id, Some(r1.clone()));
    assert_eq!(after_deliver.runs.len(), 3);
    assert_eq!(after_deliver.runs[1].id, user_queued);
    assert_eq!(after_deliver.runs[2].created_by, Actor::Agent);
    let wake_id = after_deliver.runs[2].id.clone();

    settle_run(&orch, &parent, &r1, "r1 done").await;
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().thread.active_run_id,
        Some(user_queued.clone())
    );
    settle_run(&orch, &parent, &user_queued, "user queued done").await;
    assert_eq!(
        orch.get_thread_detail(&parent).unwrap().unwrap().thread.active_run_id,
        Some(wake_id)
    );
}

#[tokio::test]
async fn failed_child_delivery_keeps_failed_work_state_and_records_observer_run() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let r1 = RunId::generate();
    assert_eq!(
        send_user_message(&orch, &parent, r1.clone(), "Start", false).await,
        CommandReceiptStatus::Accepted
    );
    let task = delegate_task(&orch, &parent, &r1, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &r1, "Parent idle").await;

    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: task.child_thread_id.clone(),
        run_id: task.child_run_id.clone().unwrap(),
        native_turn_id: None,
        message: "boom".to_owned(),
        code: None,
        retryable: false,
        failed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert_eq!(
        orch.deliver_delegated_result(&parent, &task.task_id, None)
            .await
            .unwrap(),
        DelegatedResultDeliveryOutcome::Delivered
    );
    let failed_task = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(failed_task.work_state, DelegatedTaskWorkState::Failed);
    let obs_run = failed_task.observed_by_parent_run_id.expect("observer run");
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.thread.active_run_id, Some(obs_run));
    assert!(detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage { text, .. } if text.contains("boom") && text.contains("failed")
    )));
}

#[tokio::test]
async fn provider_receives_correct_sender_for_child_steer_and_fallback() {
    for fail_steer in [false, true] {
        let orch = make_orchestrator();
        let project = create_project(&orch).await;
        let parent = create_thread(&orch, &project, "Parent").await;
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(MockAdapter { fail_steer, ..MockAdapter::new(true) });
        registry.register(adapter.clone(), "Mock", true);
        let worker = EffectWorker::start(orch.clone(), registry);
        let run = RunId::generate();
        send_user_message(&orch, &parent, run.clone(), "First", false).await;
        let task = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
        let child = &task.child_thread_id;
        let running = |id: &ThreadId| {
            orch.get_thread_detail(id).unwrap().unwrap().runs[0].status == RunStatus::Running
        };
        wait_until(Duration::from_secs(5), || running(&parent) && running(child)).await;
        {
            let starts = adapter.starts.lock().unwrap();
            let prompt = &starts.iter().find(|s| s.thread_id == parent).unwrap().message;
            assert_eq!(prompt.created_by, Actor::User);
            assert_eq!(prompt.sender_thread_id, None);
            let assignment = &starts.iter().find(|s| &s.thread_id == child).unwrap().message;
            assert_eq!(assignment.sender_thread_id.as_ref(), Some(&parent));
            assert_eq!(assignment.creation_source, CreationSource::Mcp);
        }
        settle_run(&orch, child, task.child_run_id.as_ref().unwrap(), "Result ABC").await;
        wait_until(Duration::from_secs(5), || !adapter.steers.lock().unwrap().is_empty()).await;
        let steer = adapter.steers.lock().unwrap()[0].message.clone();
        assert_eq!(steer.created_by, Actor::Agent);
        assert_eq!(steer.creation_source, CreationSource::Server);
        assert_eq!(steer.sender_thread_id.as_ref(), Some(child));
        assert!(steer.text.contains("Result ABC"));
        if fail_steer {
            wait_until(Duration::from_secs(5), || {
                orch.get_thread_detail(&parent).unwrap().unwrap().runs.len() == 2
            }).await;
            settle_run(&orch, &parent, &run, "Done").await;
            wait_until(Duration::from_secs(5), || adapter.starts.lock().unwrap().len() == 3).await;
            let starts = adapter.starts.lock().unwrap();
            assert_eq!(starts[2].thread_id, parent);
            assert_eq!(starts[2].message, steer);
        }
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        let expected = detail.runs.last().unwrap().id.clone();
        wait_until(Duration::from_secs(5), || {
            orch.get_delegated_task(&task.task_id).unwrap().unwrap().completion_delivery ==
                Some(CompletionDelivery::Delivered { run_id: expected.clone() })
        }).await;
        let notifications: Vec<_> = detail.items.iter().filter_map(|item| match item {
            TurnItem::UserMessage { notification: Some(n), .. } => Some(serde_json::to_value(n).unwrap()),
            _ => None,
        }).collect();
        assert_eq!(notifications.len(), if fail_steer { 2 } else { 1 });
        for n in notifications {
            assert_eq!(n, serde_json::json!({
                "kind": "delegated_task", "title": task.title, "taskIds": [task.task_id],
                "parentRunId": run, "status": "completed"
            }));
        }
        assert_eq!(adapter.steers.lock().unwrap().len(), 1);
        worker.shutdown().await;
    }
}

#[tokio::test]
async fn queued_siblings_share_one_wake_and_one_provider_prompt_even_on_failure() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let first = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    let second = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &first.child_thread_id, first.child_run_id.as_ref().unwrap(), "First finding").await;
    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: second.child_thread_id.clone(),
        run_id: second.child_run_id.clone().unwrap(),
        native_turn_id: None,
        message: "Second failure".to_owned(),
        code: None,
        retryable: false,
        failed_at: IsoDateTime::now(),
    }).await.unwrap();
    let (one, two) = tokio::join!(
        orch.deliver_delegated_result(&parent, &first.task_id, None),
        orch.deliver_delegated_result(&parent, &second.task_id, None),
    );
    assert_eq!(one.unwrap(), DelegatedResultDeliveryOutcome::Delivered);
    assert_eq!(two.unwrap(), DelegatedResultDeliveryOutcome::Delivered);
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 2);
    let wake = &detail.runs[1].id;
    let items: Vec<_> = detail.items.iter().filter_map(|item| match item {
        TurnItem::UserMessage { run_id: Some(id), notification: Some(source),
            text, sender_thread_id: None, .. } if id == wake => Some((source, text)),
        _ => None,
    }).collect();
    assert_eq!(items.len(), 1);
    let (source, text) = items[0];
    let cgear_contracts::DelegatedNotification::DelegatedTask {
        task_ids, parent_run_id, status, ..
    } = source else { panic!("expected completion") };
    assert_eq!(parent_run_id, &run);
    assert_eq!(task_ids.len(), 2);
    assert_eq!(*status, RunStatus::Failed);
    for task in [&first, &second] {
        assert!(task_ids.contains(&task.task_id));
        assert_eq!(text.matches(task.task_id.as_str()).count(), 1);
        assert_eq!(orch.get_delegated_task(&task.task_id).unwrap().unwrap()
            .observed_by_parent_run_id.as_ref(), Some(wake));
        assert_eq!(orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap(),
            DelegatedResultDeliveryOutcome::Skipped);
    }
    assert!(text.contains("First finding") && text.contains("Second failure"));
    settle_run(&orch, &parent, &run, "Done").await;
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(MockAdapter::new(false));
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    wait_until(Duration::from_secs(5), || {
        let snapshot = orch.get_thread_detail(&parent).unwrap().unwrap();
        snapshot.delegated_tasks.len() == 2 && snapshot.delegated_tasks.iter().all(|task| {
            task.completion_delivery == Some(CompletionDelivery::Delivered { run_id: wake.clone() })
        })
    }).await;
    let delivered = orch.get_delegated_task(&second.task_id).unwrap().unwrap();
    assert_eq!(serde_json::to_value(&delivered).unwrap()["completionDelivery"],
        serde_json::json!({"state":"delivered", "runId":wake}));
    assert_eq!(delivered.work_state, DelegatedTaskWorkState::Failed);
    worker.shutdown().await;
    let starts = adapter.starts.lock().unwrap();
    assert_eq!(starts.len(), 1);
    assert_eq!(&starts[0].run_id, wake);
    assert_eq!(starts[0].message.sender_thread_id, None);
    assert_eq!(&starts[0].message.text, text);
}

#[tokio::test]
async fn issued_start_is_never_rewritten_while_waiting_for_turn_started() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let first = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    let second = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &run, "Done").await;
    for task in [&first, &second] {
        settle_run(&orch, &task.child_thread_id, task.child_run_id.as_ref().unwrap(), "result").await;
        orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap();
    }
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 3);
    assert_eq!(detail.thread.active_run_id.as_ref(), Some(&detail.runs[1].id));
    let active = &detail.runs[1].id;
    orch.mark_delegated_task_delivered_by(&first.task_id, Some(active)).await.unwrap();
    orch.mark_delegated_task_delivered_by(&second.task_id, Some(active)).await.unwrap();
    let after = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(after.thread.active_run_id.as_ref(), Some(active));
    assert_eq!(after.runs[1], detail.runs[1]);
    assert_eq!(after.runs[2].status, RunStatus::Cancelled);
    for (index, task) in [first, second].iter().enumerate() {
        assert!(detail.items.iter().any(|item| matches!(item,
            TurnItem::UserMessage { run_id: Some(id), sender_thread_id: Some(sender), .. }
                if id == &detail.runs[index + 1].id && sender == &task.child_thread_id)));
    }
}

#[tokio::test]
async fn queue_interleaves_lane_heads_after_manual_reordering() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let active = RunId::generate();
    send_user_message(&orch, &parent, active.clone(), "Active", false).await;
    let mut ids = Vec::new();
    for text in ["older user", "question", "completion", "newer user"] {
        let id = RunId::generate();
        send_user_message(&orch, &parent, id.clone(), text, true).await;
        ids.push(id);
    }
    // Fix request times independently of machine speed. Both automated heads tie.
    let question = serde_json::json!({
        "kind":"delegated_question", "title":"Question", "taskId":"q",
        "requestId":"req", "requestKind":"user-input"
    });
    let completion = serde_json::json!({
        "kind":"delegated_task", "title":"Finished", "taskIds":["c"],
        "parentRunId":active, "status":"completed"
    });
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for (index, second) in [1, 2, 2, 3].iter().enumerate() {
                tx.execute("UPDATE runs SET requested_at=?1 WHERE id=?2",
                    rusqlite::params![format!("2026-12-24T00:00:0{second}.000Z"), ids[index].as_str()])?;
            }
            for (index, source) in [(1, question), (2, completion)] {
                tx.execute("UPDATE runs SET created_by='agent', creation_source='server' WHERE id=?1",
                    [ids[index].as_str()])?;
                tx.execute("UPDATE turn_items SET payload_json=json_set(payload_json,
                    '$.notification', json(?1), '$.createdBy', 'agent',
                    '$.creationSource', 'server', '$.senderThreadId', 'child') WHERE run_id=?2",
                    rusqlite::params![source.to_string(), ids[index].as_str()])?;
            }
            Ok(())
        }).unwrap();
    }
    let receipt = orch.dispatch(OrchestrationCommand::RunReorderQueued {
        command_id: CommandId::generate(),
        thread_id: parent.clone(),
        run_ids: [3, 1, 2, 0].map(|i| ids[i].clone()).to_vec(),
    }).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let mut current = &active;
    for index in [2, 1, 3, 0] {
        settle_run(&orch, &parent, current, "Done").await;
        let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
        assert_eq!(detail.thread.active_run_id.as_ref(), Some(&ids[index]));
        current = &ids[index];
    }
}

#[tokio::test]
async fn reading_failed_sibling_rebuilds_queued_prompt_and_disposal_cancels_last_wake() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let first = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    let second = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &first.child_thread_id, first.child_run_id.as_ref().unwrap(), "Remaining report").await;
    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: second.child_thread_id.clone(),
        run_id: second.child_run_id.clone().unwrap(),
        native_turn_id: None,
        message: "Already read".to_owned(),
        code: None,
        retryable: false,
        failed_at: IsoDateTime::now(),
    }).await.unwrap();
    for task in [&first, &second] {
        orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap();
    }
    assert!(orch.mark_delegated_task_delivered_by(&second.task_id, first.child_run_id.as_ref()).await.is_err());
    let read = orch.mark_delegated_task_delivered_by(&second.task_id, Some(&run)).await.unwrap().unwrap();
    assert_eq!(read.work_state, DelegatedTaskWorkState::Failed);
    assert_eq!(read.observed_by_parent_run_id.as_ref(), Some(&run));
    assert_eq!(orch.mark_delegated_task_delivered_by(&second.task_id, Some(&run)).await.unwrap().unwrap(), read);
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    let wake = &detail.runs[1];
    assert_eq!(wake.status, RunStatus::Queued);
    assert!(detail.items.iter().any(|item| matches!(item, TurnItem::UserMessage {
        run_id: Some(id), text, sender_thread_id: Some(sender),
        notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask {
            task_ids, status: RunStatus::Completed, ..
        }), ..
    } if id == &wake.id && sender == &first.child_thread_id && task_ids == std::slice::from_ref(&first.task_id)
         && text.contains("Remaining report") && !text.contains("Already read"))));
    orch.dispose_delegated_task_notification(parent.clone(), first.task_id.clone()).await.unwrap();
    settle_run(&orch, &parent, &run, "Parent done").await;
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert_eq!(detail.runs[1].status, RunStatus::Cancelled);
    assert!(detail.thread.active_run_id.is_none());
    assert!(orch.get_delegated_task(&first.task_id).unwrap().unwrap().observed_by_parent_run_id.is_none());
}

#[tokio::test]
async fn failed_result_read_before_delivery_dismisses_mailbox_and_prevents_replan() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let task = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    let progress = orch.mark_delegated_task_delivered_by(&task.task_id, Some(&run)).await.unwrap().unwrap();
    assert!(progress.observed_by_parent_run_id.is_none());
    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: task.child_thread_id.clone(),
        run_id: task.child_run_id.clone().unwrap(),
        native_turn_id: None,
        message: "Observed failure".to_owned(),
        code: None,
        retryable: false,
        failed_at: IsoDateTime::now(),
    }).await.unwrap();
    orch.mark_delegated_task_delivered_by(&task.task_id, Some(&run)).await.unwrap();
    for policy in [DelegatedWakePolicy::Silent, DelegatedWakePolicy::OnComplete] {
        orch.update_delegated_task_wake_policy(parent.clone(), task.task_id.clone(), policy).await.unwrap();
    }
    assert_eq!(notification_statuses(&orch, &parent, &task.task_id), vec!["dismissed"]);
    assert_eq!(orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap(),
        DelegatedResultDeliveryOutcome::Skipped);
}

#[tokio::test]
async fn disk_reopen_preserves_claims_observation_disposal_and_provider_acceptance() {
    let dir = std::env::temp_dir().join(format!("a24-{}", uuid::Uuid::new_v4()));
    let open = || Orchestrator::new(Database::open(dir.join("test.db")).unwrap(),
        OrchestratorConfig::default());
    let orch = open();
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let mut ids = Vec::new();
    for report in ["Read", "Dismiss", "Deliver"] {
        let task = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
        settle_run(&orch, &task.child_thread_id, task.child_run_id.as_ref().unwrap(), report).await;
        ids.push(task.task_id);
    }
    drop(orch);
    let orch = open();
    let state = |o: &Orchestrator, i: usize| o.get_delegated_task(&ids[i]).unwrap().unwrap()
        .completion_delivery.unwrap();
    for (i, id) in ids.iter().enumerate() {
        assert_eq!(state(&orch, i), CompletionDelivery::Pending);
        orch.deliver_delegated_result(&parent, id, None).await.unwrap();
    }
    let wake = orch.get_thread_detail(&parent).unwrap().unwrap().runs[1].id.clone();
    drop(orch);
    let orch = open();
    for i in 0..3 {
        assert_eq!(state(&orch, i), CompletionDelivery::Claimed { run_id: wake.clone() });
    }
    orch.mark_delegated_task_delivered_by(&ids[0], Some(&run)).await.unwrap();
    orch.dispose_delegated_task_notification(parent.clone(), ids[1].clone()).await.unwrap();
    settle_run(&orch, &parent, &run, "Done").await;
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(MockAdapter::new(false));
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);
    wait_until(Duration::from_secs(5), || matches!(state(&orch, 2), CompletionDelivery::Delivered { .. })).await;
    worker.shutdown().await;
    drop(orch);
    let orch = open();
    assert_eq!(state(&orch, 0), CompletionDelivery::Acknowledged { observed_by_run_id: Some(run) });
    assert_eq!(state(&orch, 1), CompletionDelivery::Disposed);
    assert_eq!(state(&orch, 2), CompletionDelivery::Delivered { run_id: wake });
    for id in &ids {
        assert_eq!(orch.deliver_delegated_result(&parent, id, None).await.unwrap(),
            DelegatedResultDeliveryOutcome::Skipped);
    }
    let starts = adapter.starts.lock().unwrap();
    assert_eq!(starts.len(), 1);
    let prompt = &starts[0].message.text;
    assert!(prompt.contains(ids[2].as_str()) && !prompt.contains(ids[0].as_str()) && !prompt.contains(ids[1].as_str()));
    drop(orch);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn unstarted_wake_survives_restart_and_refusal_but_not_explicit_stop() {
    for stop in [true, false] {
        let orch = make_orchestrator();
        let project = create_project(&orch).await;
        let parent = create_thread(&orch, &project, "Parent").await;
        let run = RunId::generate();
        send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
        let task = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
        settle_run(&orch, &parent, &run, "Finished").await;
        settle_run(&orch, &task.child_thread_id, task.child_run_id.as_ref().unwrap(), "Review once").await;
        orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap();
        let detail = || orch.get_thread_detail(&parent).unwrap().unwrap();
        let wake = detail().thread.active_run_id.unwrap();
        let state = || orch.get_delegated_task(&task.task_id).unwrap().unwrap().completion_delivery.unwrap();
        if stop {
            orch.dispatch(OrchestrationCommand::RunInterrupt {
                command_id: CommandId::generate(), thread_id: parent.clone(),
                run_id: Some(wake.clone()), reason: None, hold_queue: None,
            }).await.unwrap();
        }
        ProviderRuntimeRecoveryService::recover_on_startup(&orch).await.unwrap();
        assert!(detail().thread.active_run_id.is_none());
        if stop {
            assert_eq!(state(), CompletionDelivery::Disposed);
            assert_eq!(detail().runs[1].status, RunStatus::Interrupted);
            assert_eq!(orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap(),
                DelegatedResultDeliveryOutcome::Skipped);
            continue;
        }
        assert!(detail().thread.queue_held);
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(MockAdapter::new(false));
        adapter.refuse_once.store(true, std::sync::atomic::Ordering::SeqCst);
        registry.register(adapter.clone(), "Mock", true);
        let worker = EffectWorker::start(orch.clone(), registry);
        let resume = || orch.dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(), thread_id: parent.clone(),
        });
        assert_eq!(resume().await.unwrap().status, CommandReceiptStatus::Accepted);
        wait_until(Duration::from_secs(5), || detail().thread.queue_held).await;
        assert!(adapter.starts.lock().unwrap().is_empty());
        assert_eq!(state(), CompletionDelivery::Claimed { run_id: wake.clone() });
        assert!(detail().thread.last_error.unwrap().contains("fixture refusal"));
        assert_eq!(resume().await.unwrap().status, CommandReceiptStatus::Accepted);
        wait_until(Duration::from_secs(5), || matches!(state(), CompletionDelivery::Delivered { .. })).await;
        worker.shutdown().await;
        let starts = adapter.starts.lock().unwrap();
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0].run_id, wake);
        assert!(starts[0].message.text.contains("Review once"));
    }
}

#[tokio::test]
async fn crash_unconfirmed_wake_never_auto_replays() {
    const FIXTURE: &str = "CGEAR_A24_CRASH_FIXTURE";
    let open = |dir: &std::path::Path| Orchestrator::new(
        Database::open(dir.join("test.db")).unwrap(), OrchestratorConfig::default(),
    );
    if let Some(dir) = std::env::var_os(FIXTURE) {
        let registry = ProviderRegistry::new();
        registry.register(Arc::new(MockAdapter::new(false)), "Mock", true);
        let _worker = EffectWorker::start(open(std::path::Path::new(&dir)), registry);
        tokio::time::sleep(Duration::from_secs(15)).await;
        panic!("test process was not stopped at the delivery boundary");
    }
    let dir = std::env::temp_dir().join(format!("a24-{}", uuid::Uuid::new_v4()));
    let orch = open(&dir);
    let project = create_project(&orch).await;
    let parent = create_thread(&orch, &project, "Parent").await;
    let run = RunId::generate();
    send_user_message(&orch, &parent, run.clone(), "Audit", false).await;
    let task = delegate_task(&orch, &parent, &run, DelegatedWakePolicy::OnComplete).await;
    settle_run(&orch, &parent, &run, "Finished").await;
    settle_run(&orch, &task.child_thread_id, task.child_run_id.as_ref().unwrap(),
        "crash-boundary-result").await;
    orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap();
    let wake = orch.get_thread_detail(&parent).unwrap().unwrap().thread.active_run_id.unwrap();
    drop(orch);

    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "crash_unconfirmed_wake_never_auto_replays", "--test-threads=1"])
        .env(FIXTURE, &dir).spawn().unwrap();
    let marker = dir.join("received");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while tokio::time::Instant::now() < deadline
        && std::fs::read_to_string(&marker).ok().as_deref() != Some(wake.as_str())
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(std::fs::read_to_string(marker).unwrap(), wake.as_str());

    let orch = open(&dir);
    ProviderRuntimeRecoveryService::recover_on_startup(&orch).await.unwrap();
    let detail = orch.get_thread_detail(&parent).unwrap().unwrap();
    assert!(detail.thread.last_error.unwrap().contains("unconfirmed"));
    assert_eq!(detail.runs[1].status, RunStatus::Interrupted);
    assert_eq!(orch.get_delegated_task(&task.task_id).unwrap().unwrap().completion_delivery,
        Some(CompletionDelivery::Claimed { run_id: wake }));
    assert_eq!(orch.deliver_delegated_result(&parent, &task.task_id, None).await.unwrap(),
        DelegatedResultDeliveryOutcome::Skipped);
    assert_eq!(orch.get_thread_detail(&parent).unwrap().unwrap().runs.len(), 2);
    drop(orch);
    std::fs::remove_dir_all(dir).unwrap();
}
