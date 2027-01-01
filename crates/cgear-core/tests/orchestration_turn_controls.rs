use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId,
    DelegatedTaskWorkState, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    OutboxEffect, ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequestKind, SessionId, ThreadId, ThreadStatus,
    ToolCallStatus, TurnItem, TurnItemId, UserInputQuestion,
};
use cgear_core::{
    CreateDelegatedTaskInput, DELEGATED_RESULT_INLINE_BYTES, Database, EffectWorker, Orchestrator,
    OrchestratorConfig, ProjectionStore, ProviderRegistry, ProviderRuntimeRecoveryService,
    format_delegated_completion_wake,
};
use tokio::sync::mpsc::UnboundedSender;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "turn-controls-test".to_owned(),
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
            title: "Turn Controls".to_owned(),
            workspace_root: "/tmp/turn-controls".to_owned(),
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
        fresh_context: false,
        restart_active: false,
        attachments: Vec::new(),
        output_schema: None,
    })
    .await
    .expect("run send message")
    .status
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

#[derive(Default)]
struct MockState {
    started_prompts: Vec<(ThreadId, RunId, String)>,
    steer_calls: Vec<String>,
    interrupt_calls: Vec<RunId>,
    close_calls: Vec<SessionId>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

#[derive(Clone)]
struct MockAdapter {
    instance_id: ProviderInstanceId,
    supports_steering: bool,
    steer_error: Option<String>,
    auto_settle_summary: Option<String>,
    auto_fail_message: Option<String>,
    hold_turn: bool,
    state: Arc<Mutex<MockState>>,
}

impl MockAdapter {
    fn new(instance_id: &str) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            supports_steering: true,
            steer_error: None,
            auto_settle_summary: Some("ok".to_owned()),
            auto_fail_message: None,
            hold_turn: false,
            state: Arc::new(Mutex::new(MockState::default())),
        }
    }

    fn emit(&self, event: ProviderEvent) {
        let senders: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .senders
            .values()
            .cloned()
            .collect();
        for tx in senders {
            let _ = tx.send(event.clone());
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
                supports_active_steering: self.supports_steering,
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
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: true,
                supports_file_change_approval: true,
                supports_structured_questions: true,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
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
            label: Some("Mock".to_owned()),
            description: None,
            context_window: None,
            is_default: Some(true),
            options: Vec::new(),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        event_tx: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        self.state
            .lock()
            .unwrap()
            .senders
            .insert(input.session_id.clone(), event_tx);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("native-{}", input.session_id)))
    }

    async fn start_turn(
        &self,
        input: ProviderStartTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let tx = {
            let mut guard = self.state.lock().unwrap();
            guard.started_prompts.push((
                input.thread_id.clone(),
                input.run_id.clone(),
                input.message.text.clone(),
            ));
            guard.senders.get(&input.session_id).cloned()
        };
        if let Some(tx) = tx {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn-{}", input.run_id)),
                started_at: IsoDateTime::now(),
            });
            if !self.hold_turn {
                if let Some(ref msg) = self.auto_fail_message {
                    let _ = tx.send(ProviderEvent::TurnFailed {
                        thread_id: input.thread_id,
                        run_id: input.run_id,
                        native_turn_id: None,
                        message: msg.clone(),
                        code: Some("mock_fail".to_owned()),
                        retryable: false,
                        failed_at: IsoDateTime::now(),
                    });
                } else {
                    let _ = tx.send(ProviderEvent::TurnSettled {
                        thread_id: input.thread_id,
                        run_id: input.run_id,
                        native_turn_id: None,
                        summary: self.auto_settle_summary.clone(),
                        usage: None,
                        completed_at: IsoDateTime::now(),
                    });
                }
            }
        }
        Ok(())
    }

    async fn steer_turn(
        &self,
        input: ProviderSteerTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.state
            .lock()
            .unwrap()
            .steer_calls
            .push(input.message.text);
        if let Some(ref msg) = self.steer_error {
            return Err(ProviderAdapterError::SteerUnsupported(msg.clone()));
        }
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.state
            .lock()
            .unwrap()
            .interrupt_calls
            .push(input.run_id);
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let mut guard = self.state.lock().unwrap();
        guard.close_calls.push(session_id.clone());
        guard.senders.remove(session_id);
        Ok(())
    }
}

#[tokio::test]
async fn parent_run_interrupt_keeps_delegated_children_alive() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "mock").await;
    let parent_thread = create_thread(&orch, &project_id, "mock", "Parent").await;
    let parent_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_thread, parent_run.clone(), "parent work", false).await,
        CommandReceiptStatus::Accepted
    );

    let (task, receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread.clone(),
            parent_run_id: parent_run.clone(),
            title: "Independent Child".to_owned(),
            task: "keep running".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("mock"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // Stopping the parent turn must NOT stop its delegated child.
    let stop_receipt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: parent_thread.clone(),
            run_id: Some(parent_run.clone()),
            reason: Some("user stopped parent".to_owned()),
            hold_queue: None,
        })
        .await
        .unwrap();
    assert_eq!(stop_receipt.status, CommandReceiptStatus::Accepted);

    let parent_detail = orch.get_thread_detail(&parent_thread).unwrap().unwrap();
    assert_eq!(parent_detail.thread.status, ThreadStatus::Interrupted);
    assert_eq!(parent_detail.runs[0].status, RunStatus::Interrupted);

    let child_after_parent_stop = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert!(
        child_after_parent_stop.status.is_active(),
        "delegated child must stay active when parent turn is interrupted"
    );
    let child_detail = orch
        .get_thread_detail(&task.child_thread_id)
        .unwrap()
        .unwrap();
    assert_eq!(child_detail.thread.status, ThreadStatus::Running);

    // Explicit DelegatedTaskCancel still stops the child.
    let cancel_receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCancel {
            command_id: CommandId::generate(),
            parent_thread_id: parent_thread,
            task_id: task.task_id.clone(),
            reason: Some("explicit cancel".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(cancel_receipt.status, CommandReceiptStatus::Accepted);
    let child_after_cancel = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
    assert_eq!(child_after_cancel.status, RunStatus::Cancelled);
    assert_eq!(
        child_after_cancel.work_state,
        DelegatedTaskWorkState::Cancelled
    );
}

#[tokio::test]
async fn steer_failure_and_unsupported_fall_back_to_queued_follow_up() {
    for (label, supports_steering, steer_error) in [
        ("unsupported_capability", false, None),
        (
            "adapter_error",
            true,
            Some("turn already finished".to_owned()),
        ),
    ] {
        let orch = make_orchestrator();
        let mut adapter = MockAdapter::new("mock");
        adapter.supports_steering = supports_steering;
        adapter.steer_error = steer_error;
        adapter.hold_turn = true;
        let adapter = Arc::new(adapter);

        let registry = ProviderRegistry::new();
        registry.register(adapter.clone(), "Mock", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let project_id = create_project(&orch, "mock").await;
        let thread_id = create_thread(&orch, &project_id, "mock", label).await;
        let run1 = RunId::generate();
        assert_eq!(
            send_message(&orch, &thread_id, run1.clone(), "first turn", false).await,
            CommandReceiptStatus::Accepted
        );

        wait_until(Duration::from_secs(3), || {
            orch.get_thread_detail(&thread_id)
                .unwrap()
                .unwrap()
                .runs
                .iter()
                .any(|r| r.id == run1 && r.status == RunStatus::Running)
        })
        .await;

        let steer_text = format!("steer fallback payload for {label}");
        let steer_receipt = orch
            .dispatch(OrchestrationCommand::RunSteer {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                target_run_id: run1.clone(),
                text: steer_text.clone(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            })
            .await
            .unwrap();
        assert_eq!(steer_receipt.status, CommandReceiptStatus::Accepted);

        wait_until(Duration::from_secs(3), || {
            let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
            detail.runs.len() == 2
                && detail.runs[1].status == RunStatus::Queued
                && detail.runs[1].created_by == Actor::User
                && detail.runs[1].creation_source == CreationSource::Server
        })
        .await;

        // Settling run1 promotes the fallback queued run and executes it.
        adapter.emit(ProviderEvent::TurnSettled {
            thread_id: thread_id.clone(),
            run_id: run1,
            native_turn_id: None,
            summary: Some("done 1".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        });

        wait_until(Duration::from_secs(3), || {
            adapter
                .state
                .lock()
                .unwrap()
                .started_prompts
                .iter()
                .any(|(_, _, p)| p == &steer_text)
        })
        .await;

        worker.shutdown().await;
    }
}

#[tokio::test]
async fn inline_delegated_completion_and_failure_summary_with_truncation() {
    // Unit-check truncation at 16,000 bytes with UTF-8 safety.
    let big_summary = "é".repeat(10_000); // 20,000 UTF-8 bytes
    let dummy_task = cgear_contracts::DelegatedTaskRecord {
        task_id: DelegatedTaskId::new("task_trunc"),
        parent_thread_id: ThreadId::new("thr_parent"),
        parent_run_id: RunId::new("run_parent"),
        child_thread_id: ThreadId::new("thr_child"),
        child_run_id: Some(RunId::new("run_child")),
        title: "Large Report".to_owned(),
        role: Some("worker".to_owned()),
        model_selection: model_selection("mock"),
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        work_state: DelegatedTaskWorkState::ResultAvailable,
        status: RunStatus::Completed,
        summary: Some(big_summary),
        has_pending_question: false,
        has_pending_approval: false,
        client_request_id: None,
        wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        completion_delivery: None,
        observed_by_parent_run_id: None,
        notification_disposed_at: None,
        acceptance: None,
        review_target: None,
        created_at: IsoDateTime::now(),
        updated_at: IsoDateTime::now(),
        completed_at: Some(IsoDateTime::now()),
        preset: None,
    };
    let formatted = format_delegated_completion_wake(&dummy_task);
    assert!(formatted.contains("Large Report"));
    assert!(formatted.contains("task_trunc"));
    assert!(formatted.contains("thr_child"));
    assert!(formatted.contains("[completed]"));
    assert!(formatted.contains("task_status"));
    assert!(formatted.contains("cgear_thread_read"));
    assert!(formatted.len() < DELEGATED_RESULT_INLINE_BYTES + 400);

    // End-to-end completed inline delivery marks task Completed.
    let orch = make_orchestrator();
    let mut parent_adapter = MockAdapter::new("parent");
    parent_adapter.auto_settle_summary = Some("parent ack".to_owned());
    let parent_adapter = Arc::new(parent_adapter);

    let mut child_adapter = MockAdapter::new("child");
    child_adapter.auto_settle_summary = Some("child exact findings: 42".to_owned());
    let child_adapter = Arc::new(child_adapter);

    let registry = ProviderRegistry::new();
    registry.register(parent_adapter.clone(), "Parent", true);
    registry.register(child_adapter.clone(), "Child", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "parent").await;
    let parent_thread = create_thread(&orch, &project_id, "parent", "Parent").await;
    let parent_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_thread, parent_run.clone(), "spawn", false).await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&parent_thread)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == parent_run && r.status == RunStatus::Completed)
    })
    .await;

    let (task, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread.clone(),
            parent_run_id: parent_run.clone(),
            title: "Audit Auth".to_owned(),
            task: "check auth".to_owned(),
            role: Some("reviewer".to_owned()),
            model_selection: model_selection("child"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();

    wait_until(Duration::from_secs(3), || {
        let t = orch.get_delegated_task(&task.task_id).unwrap().unwrap();
        let parent_detail = orch.get_thread_detail(&parent_thread).unwrap().unwrap();
        t.work_state == DelegatedTaskWorkState::Completed
            && parent_detail.items.iter().any(|item| matches!(
                item,
                TurnItem::UserMessage { text, .. }
                    if text.contains("Audit Auth")
                        && text.contains(task.task_id.as_str())
                        && text.contains(task.child_thread_id.as_str())
                        && text.contains("[completed]")
                        && text.contains("child exact findings: 42")
            ))
    })
    .await;

    // End-to-end failed inline delivery includes failure summary.
    let orch2 = make_orchestrator();
    let reg2 = ProviderRegistry::new();
    let p2 = Arc::new(MockAdapter::new("p2"));
    let mut f2 = MockAdapter::new("f2");
    f2.auto_fail_message = Some("boom: compile error in lib.rs".to_owned());
    reg2.register(p2, "P2", true);
    reg2.register(Arc::new(f2), "F2", true);
    let worker2 = EffectWorker::start(orch2.clone(), reg2);

    let proj2 = create_project(&orch2, "p2").await;
    let parent2 = create_thread(&orch2, &proj2, "p2", "Parent2").await;
    let prun2 = RunId::generate();
    assert_eq!(
        send_message(&orch2, &parent2, prun2.clone(), "spawn failing", false).await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(3), || {
        orch2
            .get_thread_detail(&parent2)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == prun2 && r.status == RunStatus::Completed)
    })
    .await;
    let (fail_task, _) = orch2
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent2.clone(),
            parent_run_id: prun2,
            title: "Broken Job".to_owned(),
            task: "fail".to_owned(),
            role: None,
            model_selection: model_selection("f2"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();

    wait_until(Duration::from_secs(3), || {
        let parent_detail = orch2.get_thread_detail(&parent2).unwrap().unwrap();
        parent_detail.items.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage {
                notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask {
                    status: RunStatus::Failed, task_ids, ..
                }), text, ..
            } if task_ids == std::slice::from_ref(&fail_task.task_id) && text.contains("Broken Job")
                    && text.contains(fail_task.task_id.as_str())
                    && text.contains("[failed]")
                    && text.contains("boom: compile error in lib.rs")
        ))
    })
    .await;

    worker.shutdown().await;
    worker2.shutdown().await;
}

#[tokio::test]
async fn notify_delegated_question_wakes_parent_with_request_details() {
    let orch = make_orchestrator();
    let mut parent_adapter = MockAdapter::new("mock");
    parent_adapter.auto_settle_summary = Some("ack".to_owned());
    let mut child_adapter = MockAdapter::new("child");
    child_adapter.hold_turn = true;
    let child_adapter = Arc::new(child_adapter);

    let registry = ProviderRegistry::new();
    registry.register(Arc::new(parent_adapter), "Parent", true);
    registry.register(child_adapter.clone(), "Child", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "mock").await;
    let parent_thread = create_thread(&orch, &project_id, "mock", "Parent").await;
    let parent_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_thread, parent_run.clone(), "start", false).await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&parent_thread)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == parent_run && r.status == RunStatus::Completed)
    })
    .await;

    let (task, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread.clone(),
            parent_run_id: parent_run,
            title: "Schema Helper".to_owned(),
            task: "ask parent".to_owned(),
            role: None,
            model_selection: model_selection("child"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .unwrap();

    let child_run = task.child_run_id.clone().unwrap();
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&task.child_thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == child_run && r.status == RunStatus::Running)
    })
    .await;

    let req_id = RequestId::generate();
    child_adapter.emit(ProviderEvent::RuntimeRequestOpened {
        thread_id: task.child_thread_id.clone(),
        run_id: child_run,
        request_id: req_id.clone(),
        native_request_id: Some("native-q1".to_owned()),
        kind: RuntimeRequestKind::UserInput,
        prompt: Some("Should I delete the old file?".to_owned()),
        reason: Some("Cleanup step".to_owned()),
        tool_name: None,
        input: None,
        questions: vec![UserInputQuestion {
            id: "del".to_owned(),
            header: "Delete".to_owned(),
            question: "Remove legacy.rs?".to_owned(),
            options: Vec::new(),
            allow_custom_answer: Some(true),
            multi_select: false,
            is_secret: None,
        }],
        created_at: IsoDateTime::now(),
    });

    wait_until(Duration::from_secs(3), || {
        let parent_detail = orch.get_thread_detail(&parent_thread).unwrap().unwrap();
        parent_detail.items.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage {
                created_by: Actor::Agent,
                creation_source: CreationSource::Server,
                notification: Some(cgear_contracts::DelegatedNotification::DelegatedQuestion {
                    task_id, request_id, request_kind: RuntimeRequestKind::UserInput, ..
                }),
                text,
                ..
            } if task_id == &task.task_id && request_id == &req_id && text.contains("Schema Helper")
                && text.contains(req_id.as_str())
                && text.contains("Should I delete the old file?")
                && text.contains("Remove legacy.rs?")
                && text.contains("cgear_pending_request_list")
                && text.contains("cgear_pending_request_respond")
        ))
    })
    .await;

    worker.shutdown().await;
}

#[tokio::test]
async fn restart_preserves_queued_user_runs_and_durable_outbox_effects() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project_id, "mock", "Restart Durable").await;
    let run1 = RunId::generate();
    let run2 = RunId::generate();

    // run1 starts (active/running); run2 is queued behind run1.
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "active work", false).await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        native_turn_id: Some("t1".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert_eq!(
        send_message(&orch, &thread_id, run2.clone(), "queued follow-up", true).await,
        CommandReceiptStatus::Accepted
    );

    // Seed durable outbox effects (one pending, one running) and a process-bound effect.
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::enqueue_outbox_effect(
                tx,
                "eff_durable_pending",
                &CommandId::generate(),
                &thread_id,
                &OutboxEffect::CaptureCheckpoint {
                    thread_id: thread_id.clone(),
                    run_id: run1.clone(),
                },
                &now,
            )?;
            ProjectionStore::enqueue_outbox_effect(
                tx,
                "eff_durable_running",
                &CommandId::generate(),
                &thread_id,
                &OutboxEffect::DeliverDelegatedResult {
                    parent_thread_id: thread_id.clone(),
                    parent_run_id: run1.clone(),
                    task_id: DelegatedTaskId::new("task_durable"),
                },
                &now,
            )?;
            tx.execute(
                "UPDATE effect_outbox SET status = 'running', lease_owner = 'old-worker' WHERE effect_id = 'eff_durable_running'",
                [],
            )?;
            ProjectionStore::enqueue_outbox_effect(
                tx,
                "eff_durable_question",
                &CommandId::generate(),
                &thread_id,
                &OutboxEffect::NotifyDelegatedQuestion {
                    parent_thread_id: thread_id.clone(),
                    task_id: DelegatedTaskId::new("task_durable"),
                    request_id: RequestId::new("req_durable"),
                },
                &now,
            )?;
            tx.execute(
                "INSERT INTO notification_mailbox
                 (id, thread_id, source_kind, source_id, payload_json, status, created_at)
                 VALUES ('question', ?1, 'delegated_question', 'req_durable', '{}', 'claimed', ?2)",
                rusqlite::params![thread_id.as_str(), now.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }

    let shutdown = ProviderRuntimeRecoveryService::recover_on_shutdown(&orch).unwrap();
    assert_eq!(shutdown.interrupted_runs, 1);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let r1 = detail.runs.iter().find(|r| r.id == run1).unwrap();
    let r2 = detail.runs.iter().find(|r| r.id == run2).unwrap();
    assert_eq!(r1.status, RunStatus::Interrupted);
    assert_eq!(
        r2.status,
        RunStatus::Queued,
        "queued user follow-up run must survive restart untouched"
    );

    let effect_status = |id: &str| -> String {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT status FROM effect_outbox WHERE effect_id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
    };
    let start_turn_failed: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT COUNT(*) FROM effect_outbox WHERE effect_type = 'startTurn' AND status = 'failed'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(start_turn_failed, 1);
    assert_eq!(effect_status("eff_durable_pending"), "pending");
    assert_eq!(effect_status("eff_durable_running"), "pending");
    assert_eq!(effect_status("eff_durable_question"), "pending");
    let db = orch.db().lock().unwrap();
    let status: String = db.connection().query_row(
        "SELECT status FROM notification_mailbox WHERE id = 'question'", [], |row| row.get(0)
    ).unwrap();
    assert_eq!(status, "pending");
}

#[tokio::test]
async fn streaming_closes_on_tool_request_and_kind_boundaries() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project_id, "mock", "Streaming").await;
    let run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run_id.clone(), "stream", false).await,
        CommandReceiptStatus::Accepted
    );

    // A second projection of a newly inserted item would write identical JSON.
    orch.db().lock().unwrap().connection().execute_batch(
        "CREATE TEMP TRIGGER prevent_repeated_projection BEFORE UPDATE ON turn_items
         WHEN OLD.payload_json = NEW.payload_json
         BEGIN SELECT RAISE(ABORT, 'item projected twice'); END;"
    ).unwrap();

    let r1 = TurnItemId::generate();
    let t1 = TurnItemId::generate();
    let tool_id = TurnItemId::generate();
    let r2 = TurnItemId::generate();
    let t2 = TurnItemId::generate();

    // Reasoning -> Text (opposite-kind boundary closes reasoning streaming=false).
    orch.ingest_provider_event(ProviderEvent::ReasoningDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: r1.clone(),
        delta: "thinking 1".to_owned(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: t1.clone(),
        delta: "before tool".to_owned(),
    })
    .await
    .unwrap();

    let after_switch = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        after_switch.items.iter().any(|item| matches!(
            item,
            TurnItem::Reasoning { id, text, streaming: false, .. }
                if id == &r1 && text == "thinking 1"
        )),
        "reasoning must close streaming=false on text boundary: {:?}",
        after_switch.items
    );

    // ToolCallStarted closes t1 with streaming=false and removes it from streaming_buffers.
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: tool_id.clone(),
        native_item_id: Some("call-1".to_owned()),
        tool_name: "read".to_owned(),
        input: serde_json::json!({ "path": "README.md" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: tool_id,
        output: Some(serde_json::json!("ok")),
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let after_tool = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        after_tool.items.iter().any(|item| matches!(
            item,
            TurnItem::AssistantMessage { id, text, streaming: false, .. }
                if id == &t1 && text == "before tool"
        )),
        "assistant text must close streaming=false on ToolCallStarted: {:?}",
        after_tool.items
    );

    // Reasoning -> RuntimeRequestOpened closes r2 with streaming=false.
    orch.ingest_provider_event(ProviderEvent::ReasoningDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: r2.clone(),
        delta: "thinking 2".to_owned(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        request_id: RequestId::generate(),
        native_request_id: Some("req-b".to_owned()),
        kind: RuntimeRequestKind::Command,
        prompt: Some("Allow?".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let after_req = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        after_req.items.iter().any(|item| matches!(
            item,
            TurnItem::Reasoning { id, text, streaming: false, .. }
                if id == &r2 && text == "thinking 2"
        )),
        "reasoning must close streaming=false on RuntimeRequestOpened: {:?}",
        after_req.items
    );

    // Post-boundary text starts fresh.
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: t2.clone(),
        delta: "after boundary".to_owned(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id,
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let final_detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(final_detail.thread.item_count as usize, final_detail.items.len());
    orch.with_read_connection(|conn| {
        let mut rows = conn.prepare("SELECT payload_json FROM events WHERE event_type = 'turnItemUpserted'")?;
        for row in rows.query_map([], |r| r.get::<_, String>(0))? {
            let raw = row?;
            let event: cgear_contracts::OrchestrationEvent = serde_json::from_str(&raw)?;
            assert_eq!(raw, serde_json::to_string(&event)?);
        }
        Ok(())
    }).unwrap();
    assert!(final_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::AssistantMessage { id, text, streaming: false, .. }
            if id == &t2 && text == "after boundary"
    )));
}

#[tokio::test]
async fn turn_settled_and_turn_failed_cancel_stale_pending_requests() {
    for settle_with_failure in [false, true] {
        let orch = make_orchestrator();
        let project_id = create_project(&orch, "mock").await;
        let thread_id = create_thread(&orch, &project_id, "mock", "Stale Requests").await;
        let run_id = RunId::generate();
        assert_eq!(
            send_message(&orch, &thread_id, run_id.clone(), "ask then end", false).await,
            CommandReceiptStatus::Accepted
        );
        let req_id = RequestId::generate();
        orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            request_id: req_id.clone(),
            native_request_id: Some("stale-1".to_owned()),
            kind: RuntimeRequestKind::Command,
            prompt: Some("Run command?".to_owned()),
            reason: None,
            tool_name: Some("bash".to_owned()),
            input: None,
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

        let before = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        assert_eq!(before.thread.pending_request_count, 1);
        assert_eq!(before.pending_requests.len(), 1);

        if settle_with_failure {
            orch.ingest_provider_event(ProviderEvent::TurnFailed {
                thread_id: thread_id.clone(),
                run_id,
                native_turn_id: None,
                message: "crashed".to_owned(),
                code: Some("err".to_owned()),
                retryable: false,
                failed_at: IsoDateTime::now(),
            })
            .await
            .unwrap();
        } else {
            orch.ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: thread_id.clone(),
                run_id,
                native_turn_id: None,
                summary: Some("done".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await
            .unwrap();
        }

        let after = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        assert_eq!(after.thread.pending_request_count, 0);
        assert!(after.pending_requests.is_empty());

        let db = orch.db().lock().unwrap();
        let req = ProjectionStore::get_runtime_request(db.connection(), &req_id)
            .unwrap()
            .unwrap();
        assert_eq!(req.status, RequestStatus::Cancelled);
        assert!(req.resolved_at.is_some());

        assert!(after.items.iter().any(|item| matches!(
            item,
            TurnItem::RuntimeRequest { request_id, status: RequestStatus::Cancelled, resolved_at: Some(_), .. }
                if request_id == &req_id
        )));
    }
}

#[tokio::test]
async fn thread_force_stop_kills_session_cancels_requests_holds_queue_and_rejects_stale_run_id() {
    let orch = make_orchestrator();
    let mut adapter = MockAdapter::new("mock");
    adapter.hold_turn = true;
    let adapter = Arc::new(adapter);

    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project_id, "mock", "Force Stop").await;
    let run1 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "stuck turn", false).await,
        CommandReceiptStatus::Accepted
    );
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == run1 && r.status == RunStatus::Running)
    })
    .await;

    // Queue a follow-up run and open a pending runtime request on run1.
    let queued_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, queued_run.clone(), "queued next", true).await,
        CommandReceiptStatus::Accepted
    );
    let req_id = RequestId::generate();
    adapter.emit(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("nat-1".to_owned()),
        kind: RuntimeRequestKind::UserInput,
        prompt: Some("Need input?".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    });
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .pending_requests
            .len()
            == 1
    })
    .await;

    // A stale/mismatched run_id must be rejected without touching run1 or closing the session.
    let stale_receipt = orch
        .dispatch(OrchestrationCommand::ThreadForceStop {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(RunId::generate()),
        })
        .await
        .unwrap();
    assert_eq!(stale_receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .active_run_id
            == Some(run1.clone())
    );
    assert!(adapter.state.lock().unwrap().close_calls.is_empty());

    // Valid force stop interrupts run1, cancels pending requests, holds queue, and hard-closes session.
    let stop_receipt = orch
        .dispatch(OrchestrationCommand::ThreadForceStop {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run1.clone()),
        })
        .await
        .unwrap();
    assert_eq!(stop_receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(3), || {
        !adapter.state.lock().unwrap().close_calls.is_empty()
    })
    .await;
    assert!(
        adapter.state.lock().unwrap().interrupt_calls.is_empty(),
        "force stop must hard-close the session without waiting for soft interrupt"
    );

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.status, ThreadStatus::Interrupted);
    assert!(detail.thread.active_run_id.is_none());
    assert!(detail.thread.queue_held);
    assert_eq!(detail.thread.pending_request_count, 0);
    assert!(detail.pending_requests.is_empty());
    assert_eq!(detail.runs[0].id, run1);
    assert_eq!(detail.runs[0].status, RunStatus::Interrupted);
    assert_eq!(detail.runs[1].id, queued_run);
    assert_eq!(detail.runs[1].status, RunStatus::Queued);

    // Repeating force stop on the already-interrupted run1 is a clean no-op.
    let repeat_receipt = orch
        .dispatch(OrchestrationCommand::ThreadForceStop {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run1),
        })
        .await
        .unwrap();
    assert_eq!(repeat_receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(adapter.state.lock().unwrap().close_calls.len(), 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn thread_user_input_dismiss_cancels_question_and_rejects_approval_or_resolved() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project_id, "mock", "Dismiss Input").await;
    let run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run_id.clone(), "ask user", false).await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: Some("t1".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let input_req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        request_id: input_req_id.clone(),
        native_request_id: Some("q-1".to_owned()),
        kind: RuntimeRequestKind::UserInput,
        prompt: Some("Pick an option".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let approval_req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        request_id: approval_req_id.clone(),
        native_request_id: Some("cmd-1".to_owned()),
        kind: RuntimeRequestKind::Command,
        prompt: Some("Run rm?".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let elicitation_req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id,
        request_id: elicitation_req_id.clone(),
        native_request_id: Some("el-1".to_owned()),
        kind: RuntimeRequestKind::McpElicitation,
        prompt: Some("Provide token?".to_owned()),
        reason: None,
        tool_name: None,
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Command approval cannot be dismissed via ThreadUserInputDismiss.
    let approval_dismiss = orch
        .dispatch(OrchestrationCommand::ThreadUserInputDismiss {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: approval_req_id,
        })
        .await
        .unwrap();
    assert_eq!(approval_dismiss.status, CommandReceiptStatus::Rejected);

    // UserInput dismissal succeeds even without an active provider session.
    let dismiss_ok = orch
        .dispatch(OrchestrationCommand::ThreadUserInputDismiss {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: input_req_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(dismiss_ok.status, CommandReceiptStatus::Accepted);

    // McpElicitation dismissal succeeds too.
    let elicitation_ok = orch
        .dispatch(OrchestrationCommand::ThreadUserInputDismiss {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: elicitation_req_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(elicitation_ok.status, CommandReceiptStatus::Accepted);

    // Re-dismissing an already-cancelled request rejects cleanly.
    let repeat_dismiss = orch
        .dispatch(OrchestrationCommand::ThreadUserInputDismiss {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            request_id: input_req_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(repeat_dismiss.status, CommandReceiptStatus::Rejected);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.pending_request_count, 1);
    let db = orch.db().lock().unwrap();
    for rid in [&input_req_id, &elicitation_req_id] {
        let req = ProjectionStore::get_runtime_request(db.connection(), rid)
            .unwrap()
            .unwrap();
        assert_eq!(req.status, RequestStatus::Cancelled);
        assert!(req.resolved_at.is_some());
    }
}

#[tokio::test]
async fn tool_output_is_coalesced_and_completion_preserves_the_last_snapshot() {
    let orch = make_orchestrator();
    let project = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project, "mock", "Tools").await;
    let run_id = RunId::generate();
    send_message(&orch, &thread_id, run_id.clone(), "tools", false).await;
    let item_id = TurnItemId::generate();
    let start = ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_id.clone(),
        native_item_id: None,
        tool_name: "read".into(),
        input: serde_json::json!({"path": "README.md"}),
        started_at: IsoDateTime::now(),
    };
    orch.ingest_provider_event(start.clone()).await.unwrap();
    orch.ingest_provider_event(start).await.unwrap();
    assert_eq!(
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .item_count,
        2
    );
    let update = |output: Option<&str>| ProviderEvent::ToolCallUpdated {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_id.clone(),
        output: output.map(serde_json::Value::from),
        status: ToolCallStatus::InProgress,
        updated_at: IsoDateTime::now(),
    };
    let read = || orch.get_turn_item(&thread_id, &item_id).unwrap().unwrap();
    let output_is = |expected: &str| {
        matches!(read(), TurnItem::ToolCall {
        output: Some(ref output), .. } if output == expected)
    };
    let seq = || {
        orch.with_read_connection(ProjectionStore::latest_seq)
            .unwrap()
    };
    let before = seq();
    orch.ingest_provider_event(update(Some("a"))).await.unwrap();
    assert!(output_is("a"));
    orch.ingest_provider_event(update(Some("ab")))
        .await
        .unwrap();
    orch.ingest_provider_event(update(Some("abc")))
        .await
        .unwrap();
    assert_eq!(seq(), before + 1);
    wait_until(Duration::from_secs(2), || output_is("abc")).await;

    orch.ingest_provider_event(update(Some("abcd")))
        .await
        .unwrap();
    orch.ingest_provider_event(update(None)).await.unwrap();
    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_id.clone(),
        output: None,
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let end = seq();
    assert!(output_is("abcd"));
    assert!(matches!(
        read(),
        TurnItem::ToolCall {
            status: ToolCallStatus::Completed,
            exit_code: Some(0),
            ..
        }
    ));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(seq(), end, "the timer must not resurrect a completed call");
    let replay = orch
        .with_read_connection(|conn| {
            ProjectionStore::read_events_range(conn, before, end, Some(&thread_id))
        })
        .unwrap();
    let items: Vec<_> = replay
        .into_iter()
        .filter_map(|e| match e.event {
            cgear_contracts::OrchestrationEvent::TurnItemUpserted { item } => Some(item),
            _ => None,
        })
        .collect();
    assert_eq!(items.len(), 3);
    assert_eq!(items.last(), Some(&read()));
}

#[tokio::test]
async fn effect_lane_wakes_for_an_earlier_enqueue_and_returns_to_its_deadline() {
    use cgear_core::{InternalWrite, PendingEffect};
    let orch = make_orchestrator();
    let project = create_project(&orch, "mock").await;
    let thread = create_thread(&orch, &project, "mock", "Outbox").await;
    let enqueue = |delay_ms| {
        let at = chrono::Utc::now() + chrono::Duration::milliseconds(delay_ms);
        let effect = PendingEffect::with_available_at(
            thread.clone(),
            OutboxEffect::CloseSession {
                thread_id: thread.clone(),
                session_id: SessionId::generate(),
            },
            IsoDateTime::new(at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        );
        let id = effect.effect_id.clone();
        orch.event_sink()
            .write_internal_with(|_| {
                Ok(InternalWrite {
                    effects: vec![effect],
                    ..Default::default()
                })
            })
            .unwrap();
        id
    };
    let status = |id: &str| {
        orch.with_read_connection(|conn| {
            Ok(conn.query_row(
                "SELECT status FROM effect_outbox WHERE effect_id = ?1",
                [id],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap()
    };
    let later = enqueue(400);
    let worker = EffectWorker::start(orch.clone(), ProviderRegistry::new());
    tokio::task::yield_now().await;
    let immediate = enqueue(0);
    wait_until(Duration::from_secs(2), || status(&immediate) == "succeeded").await;
    assert_eq!(status(&later), "pending");
    wait_until(Duration::from_secs(2), || status(&later) == "succeeded").await;
    tokio::time::timeout(Duration::from_secs(1), worker.shutdown())
        .await
        .unwrap();
}

#[tokio::test]
async fn usage_window_keeps_utc_boundaries_fallbacks_and_unbounded_unknowns() {
    let orch = make_orchestrator();
    let project = create_project(&orch, "mock").await;
    let thread = create_thread(&orch, &project, "mock", "Usage").await;
    let today = chrono::Utc::now().date_naive();
    let yesterday = today.pred_opt().unwrap();
    let tomorrow = today.succ_opt().unwrap();
    let db = orch.db().lock().unwrap();
    let conn = db.connection();
    for (i, (requested, started, completed)) in [
        (
            format!("{yesterday}T23:30:00-02:00"),
            String::new(),
            String::new(),
        ),
        (
            "2000-01-01".into(),
            format!("{today} 23:59:59.999999"),
            String::new(),
        ),
        (
            "2000-01-01".into(),
            "2000-01-02".into(),
            format!("{tomorrow}T01:00:00+08:00"),
        ),
        (
            today.to_string(),
            String::new(),
            format!("{today}T01:00:00+08:00"),
        ),
        ("2000-01-01".into(), String::new(), String::new()),
        ("invalid".into(), String::new(), String::new()),
    ]
    .into_iter()
    .enumerate()
    {
        conn.execute(
            "INSERT INTO runs(id,thread_id,ordinal,status,provider_instance_id,model_selection_json,
                runtime_mode,interaction_mode,created_by,creation_source,requested_at,started_at,completed_at,usage_json)
             VALUES (?1,?2,?3,'completed','mock','{}','auto','default','user','client',?4,?5,?6,'{\"totalTokens\":10}')",
            rusqlite::params![format!("run-{i}"),thread.as_str(),i,requested,started,completed]
        ).unwrap();
    }
    let bounded = ProjectionStore::query_usage_summary(
        conn,
        Some(1),
        Some(&project),
        Some(&ProviderInstanceId::new("mock")),
    )
    .unwrap();
    assert_eq!(bounded.totals.total_tokens, 30);
    assert_eq!(bounded.daily[0].date, today.to_string());
    let all = ProjectionStore::query_usage_summary(conn, None, None, None).unwrap();
    assert_eq!(all.totals.total_tokens, 60);
    assert!(all.daily.iter().any(|day| day.date == "unknown"));
}

async fn run_with_buffered_tool_output() -> (Orchestrator, ThreadId, RunId, TurnItemId) {
    let orch = make_orchestrator();
    let project = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project, "mock", "Incomplete tool").await;
    let run_id = RunId::generate();
    send_message(&orch, &thread_id, run_id.clone(), "run", false).await;
    let item_id = TurnItemId::generate();
    for value in ["first", "last"] {
        orch.ingest_provider_event(ProviderEvent::ToolCallUpdated {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: item_id.clone(),
            output: Some(value.into()),
            status: ToolCallStatus::InProgress,
            updated_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    }
    (orch, thread_id, run_id, item_id)
}

#[tokio::test]
async fn secret_start_survives_a_failed_tool_flush_and_redacts_inline_completion() {
    let (orch, thread_id, run_id, _) = run_with_buffered_tool_output().await;
    let item_id = TurnItemId::generate();
    let sql = |query| {
        orch.db()
            .lock()
            .unwrap()
            .connection()
            .execute_batch(query)
            .unwrap()
    };
    sql(
        "CREATE TEMP TRIGGER fail_flush BEFORE UPDATE ON turn_items BEGIN
             SELECT RAISE(ABORT, 'preceding tool write failed');
         END;",
    );
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_id.clone(),
        native_item_id: None,
        tool_name: "request_secret".into(),
        input: serde_json::json!({"label": "Token"}),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    sql("DROP TRIGGER fail_flush");
    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id,
        item_id: item_id.clone(),
        output: Some(serde_json::json!({"delivery": "inline", "value": "test-inline-value"})),
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert!(matches!(
        orch.get_turn_item(&thread_id, &item_id).unwrap(),
        Some(TurnItem::ToolCall {
            tool_name, status: ToolCallStatus::Completed, output: Some(output), ..
        }) if tool_name == "request_secret" && output["value"] == "[REDACTED]"
    ));
    let leaked: bool = orch.db().lock().unwrap().connection().query_row(
        "SELECT EXISTS(SELECT 1 FROM events WHERE instr(payload_json, 'test-inline-value') > 0)",
        [],
        |row| row.get(0),
    ).unwrap();
    assert!(!leaked);
}

#[tokio::test]
async fn settlement_flushes_tool_output_even_without_start_or_completion() {
    let (orch, thread_id, run_id, _) = run_with_buffered_tool_output().await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id,
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.item_count as usize, detail.items.len());
    assert!(matches!(
        detail.items.last(),
        Some(TurnItem::ToolCall { output: Some(v), .. }) if v == "last"
    ));
}

#[tokio::test]
async fn settlement_survives_partial_tool_flush_failure_and_retries_only_uncommitted_updates() {
    let orch = make_orchestrator();
    let project = create_project(&orch, "mock").await;
    let thread_id = create_thread(&orch, &project, "mock", "Tools").await;
    let run_id = RunId::generate();
    send_message(&orch, &thread_id, run_id.clone(), "run", false).await;
    let items = [TurnItemId::generate(), TurnItemId::generate(), TurnItemId::generate()];
    for item in &items {
        for value in ["first", "last"] {
            orch.ingest_provider_event(ProviderEvent::ToolCallUpdated {
                thread_id: thread_id.clone(),
                run_id: run_id.clone(),
                item_id: item.clone(),
                output: Some(value.into()),
                status: ToolCallStatus::InProgress,
                updated_at: IsoDateTime::now(),
            })
            .await
            .unwrap();
        }
    }
    // Fail the second write regardless of map order. The primary key also catches
    // a retry of the first, already committed update.
    let sql = |query| orch.db().lock().unwrap().connection().execute_batch(query).unwrap();
    sql("CREATE TEMP TABLE flushed(id TEXT PRIMARY KEY);
         CREATE TEMP TRIGGER record_flush AFTER UPDATE ON turn_items BEGIN
             INSERT INTO flushed VALUES (NEW.id);
         END;
         CREATE TEMP TRIGGER fail_second BEFORE UPDATE ON turn_items
         WHEN (SELECT COUNT(*) FROM flushed) = 1 BEGIN
             SELECT RAISE(ABORT, 'second tool write failed');
         END;");
    let settle = ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id,
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    };
    orch.ingest_provider_event(settle).await.unwrap();
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs[0].status, RunStatus::Completed);
    assert!(detail.thread.active_run_id.is_none());

    let flushed_count = || {
        items.iter()
            .filter(|item| {
                matches!(
                    orch.get_turn_item(&thread_id, item).unwrap(),
                    Some(TurnItem::ToolCall { output: Some(v), .. }) if v == "last"
                )
            })
            .count()
    };
    assert_eq!(flushed_count(), 1);
    sql("DROP TRIGGER fail_second");
    // The pending timers retry the remaining writes without replaying settlement.
    wait_until(Duration::from_secs(2), || flushed_count() == items.len()).await;
}

#[tokio::test]
async fn completion_without_output_keeps_the_snapshot_after_a_failed_tool_timer() {
    let (orch, thread_id, run_id, item_id) = run_with_buffered_tool_output().await;

    // SQLite counts the trigger's insert in total_changes even after rollback.
    // Wait for the timer to actually attempt the write before completing the call.
    let sql = |query| orch.db().lock().unwrap().connection().execute_batch(query).unwrap();
    sql("CREATE TEMP TABLE attempts(id TEXT);
         CREATE TEMP TRIGGER fail_timer BEFORE UPDATE ON turn_items BEGIN
             INSERT INTO attempts VALUES (NEW.id);
             SELECT RAISE(ABORT, 'timer write failed');
         END;");
    let changes = || orch.db().lock().unwrap().connection().total_changes();
    // Observe both the original attempt and an automatic retry.
    for _ in 0..2 {
        let before = changes();
        wait_until(Duration::from_secs(2), || changes() > before).await;
    }
    sql("DROP TRIGGER fail_timer");

    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id,
        item_id: item_id.clone(),
        output: None,
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert!(matches!(
        orch.get_turn_item(&thread_id, &item_id).unwrap(),
        Some(TurnItem::ToolCall {
            status: ToolCallStatus::Completed, output: Some(v), ..
        }) if v == "last"
    ));
}

#[tokio::test]
async fn failed_tool_completion_retries_with_the_buffered_output() {
    let (orch, thread_id, run_id, item_id) = run_with_buffered_tool_output().await;
    let sql = |query| orch.db().lock().unwrap().connection().execute_batch(query).unwrap();
    sql("CREATE TEMP TRIGGER fail_completion BEFORE UPDATE ON turn_items BEGIN
             SELECT RAISE(ABORT, 'completion write failed');
         END;");
    let err = orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id,
        item_id: item_id.clone(),
        output: None,
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap_err();
    assert!(format!("{err:#}").contains("completion write failed"));
    sql("DROP TRIGGER fail_completion");

    // No second provider event: the window retries the merged completion itself.
    wait_until(Duration::from_secs(2), || {
        matches!(
            orch.get_turn_item(&thread_id, &item_id).unwrap(),
            Some(TurnItem::ToolCall {
                status: ToolCallStatus::Completed,
                output: Some(v),
                exit_code: Some(0),
                completed_at: Some(_),
                ..
            }) if v == "last"
        )
    })
    .await;
}
