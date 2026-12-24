use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskWorkState,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequestKind, SessionId, ShellStreamMessage, ThreadId,
    ThreadStreamMessage, ThreadStatus, ToolCallStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
};
use serde_json::json;
use tokio::sync::{Notify, mpsc::UnboundedSender};

#[derive(Default)]
struct LifecycleMockState {
    opened_sessions: Vec<SessionId>,
    closed_sessions: Vec<SessionId>,
    interrupted_runs: Vec<(ThreadId, RunId)>,
    started_turns: Vec<(ThreadId, RunId)>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct LifecycleMockAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<LifecycleMockState>>,
    open_entered: Option<Arc<Notify>>,
    open_release: Option<Arc<Notify>>,
}

impl LifecycleMockAdapter {
    fn new(instance_id: &str) -> (Arc<Self>, Arc<Mutex<LifecycleMockState>>) {
        let state = Arc::new(Mutex::new(LifecycleMockState::default()));
        let adapter = Arc::new(Self {
            instance_id: ProviderInstanceId::new(instance_id),
            state: Arc::clone(&state),
            open_entered: None,
            open_release: None,
        });
        (adapter, state)
    }

    fn with_open_gate(
        instance_id: &str,
        open_entered: Arc<Notify>,
        open_release: Arc<Notify>,
    ) -> (Arc<Self>, Arc<Mutex<LifecycleMockState>>) {
        let state = Arc::new(Mutex::new(LifecycleMockState::default()));
        let adapter = Arc::new(Self {
            instance_id: ProviderInstanceId::new(instance_id),
            state: Arc::clone(&state),
            open_entered: Some(open_entered),
            open_release: Some(open_release),
        });
        (adapter, state)
    }
}

#[async_trait]
impl ProviderAdapter for LifecycleMockAdapter {
    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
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
                supports_active_steering: true,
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
    ) -> Result<String, ProviderAdapterError> {
        if let Some(entered) = &self.open_entered {
            entered.notify_one();
        }
        if let Some(release) = &self.open_release {
            release.notified().await;
        }
        let session_id = input.session_id.clone();
        let mut st = self.state.lock().unwrap();
        st.opened_sessions.push(session_id.clone());
        st.senders.insert(session_id.clone(), events);
        Ok(format!("native-{session_id}"))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let sender = {
            let mut st = self.state.lock().unwrap();
            st.started_turns
                .push((input.thread_id.clone(), input.run_id.clone()));
            st.senders.get(&input.session_id).cloned()
        };
        if let Some(tx) = sender {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: Some("turn-1".to_owned()),
                started_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        let mut st = self.state.lock().unwrap();
        st.interrupted_runs.push((input.thread_id, input.run_id));
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        let mut st = self.state.lock().unwrap();
        st.closed_sessions.push(session_id.clone());
        st.senders.remove(session_id);
        Ok(())
    }
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "a43-lifecycle-test".to_owned(),
            ..Default::default()
        },
    )
}

async fn create_project(orch: &Orchestrator) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A43 Project".to_owned(),
            workspace_root: "/tmp/a43-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("create project");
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
        .expect("create thread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: RunId,
    text: &str,
    queue_if_running: bool,
) -> cgear_contracts::CommandReceipt {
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
    .expect("send message")
}

async fn wait_until<F>(label: &str, mut predicate: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if predicate() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {label}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

fn count_rows(orch: &Orchestrator, sql: &str, id: &str) -> i64 {
    let db = orch.db().lock().unwrap();
    db.connection()
        .query_row(sql, [id], |row| row.get(0))
        .unwrap()
}

#[tokio::test]
async fn delete_thread_with_active_session_and_live_run_cleans_up_in_order() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) = LifecycleMockAdapter::new("mock");
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Active delete").await;

    let run1 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "first", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    wait_until("first run started", || {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        detail
            .runs
            .iter()
            .any(|r| r.id == run1 && r.status == RunStatus::Running)
            && !state.lock().unwrap().opened_sessions.is_empty()
    })
    .await;

    let run2 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run2.clone(), "queued follow-up", true)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    let req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("native-req-1".to_owned()),
        kind: RuntimeRequestKind::Command,
        prompt: Some("Run command?".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: Some(json!({ "cmd": "ls" })),
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Buffer an unflushed delta before delete.
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        item_id: TurnItemId::generate(),
        delta: "partial".to_owned(),
    })
    .await
    .unwrap();

    let mut shell_sub = orch.subscribe_shell(None).unwrap();
    let mut thread_sub = orch.subscribe_thread(&thread_id, None).unwrap().unwrap();
    let delete_cmd_id = CommandId::generate();

    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: delete_cmd_id.clone(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("delete thread");
    assert_eq!(
        del_receipt.status,
        CommandReceiptStatus::Accepted,
        "delete with active provider session must not fail with FK violation: {:?}",
        del_receipt.error
    );

    // Verify authoritative event log order for this delete command:
    // runUpdated (cancelled) -> turnItemUpserted/runtimeRequestUpdated (cancelled) -> threadDeleted.
    let event_types: Vec<String> = {
        let db = orch.db().lock().unwrap();
        let mut stmt = db
            .connection()
            .prepare(
                "SELECT event_type FROM events
                 WHERE command_id = ?1
                 ORDER BY sequence ASC",
            )
            .unwrap();
        stmt.query_map([delete_cmd_id.as_str()], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let last_event = event_types.last().map(String::as_str);
    assert_eq!(last_event, Some("threadDeleted"));
    let first_req_pos = event_types
        .iter()
        .position(|t| t == "runtimeRequestUpdated")
        .expect("expected runtimeRequestUpdated");
    let run_positions: Vec<usize> = event_types
        .iter()
        .enumerate()
        .filter_map(|(i, t)| (t == "runUpdated").then_some(i))
        .collect();
    assert_eq!(run_positions.len(), 2, "both active and queued runs must cancel");
    assert!(
        run_positions.iter().all(|p| *p < first_req_pos),
        "runs must cancel before requests: {event_types:?}"
    );
    assert!(
        first_req_pos < event_types.len() - 1,
        "requests must cancel before threadDeleted: {event_types:?}"
    );

    // Collect thread stream cancellation events emitted before deletion.
    let mut seen_run1_cancelled = false;
    let mut seen_run2_cancelled = false;
    let mut seen_req_cancelled = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !(seen_run1_cancelled && seen_run2_cancelled && seen_req_cancelled)
        && tokio::time::Instant::now() < deadline
    {
        match tokio::time::timeout(Duration::from_millis(200), thread_sub.recv()).await {
            Ok(Some(ThreadStreamMessage::RunUpdated { run, .. })) => {
                if run.status == RunStatus::Cancelled {
                    if run.id == run1 {
                        seen_run1_cancelled = true;
                    } else if run.id == run2 {
                        seen_run2_cancelled = true;
                    }
                }
            }
            Ok(Some(ThreadStreamMessage::RequestUpdated { request, .. })) => {
                if request.id == req_id && request.status == RequestStatus::Cancelled {
                    seen_req_cancelled = true;
                }
            }
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    assert!(seen_run1_cancelled, "expected active run cancellation on thread stream");
    assert!(seen_run2_cancelled, "expected queued run cancellation on thread stream");
    assert!(seen_req_cancelled, "expected pending request cancellation on thread stream");

    let mut saw_shell_removed = false;
    let shell_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while tokio::time::Instant::now() < shell_deadline {
        match tokio::time::timeout(Duration::from_millis(100), shell_sub.recv()).await {
            Ok(Some(ShellStreamMessage::ThreadRemoved {
                thread_id: tid, ..
            })) if tid == thread_id => {
                saw_shell_removed = true;
                break;
            }
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    assert!(saw_shell_removed, "expected ThreadRemoved on shell stream");

    assert!(worker.session_manager().get_active(&thread_id).await.is_none());
    {
        let st = state.lock().unwrap();
        assert_eq!(st.interrupted_runs, vec![(thread_id.clone(), run1.clone())]);
        assert_eq!(st.closed_sessions.len(), 1);
        assert_eq!(st.started_turns.len(), 1, "queued run2 must never start");
    }

    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM threads WHERE id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM runs WHERE thread_id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM runtime_requests WHERE thread_id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM provider_sessions WHERE thread_id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM effect_outbox WHERE thread_id = ?1", thread_id.as_str()), 0);

    worker.shutdown().await;
}

#[tokio::test]
async fn delete_thread_with_error_status_session_closes_live_runtime() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) = LifecycleMockAdapter::new("mock");
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Error session").await;
    let run1 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "start", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    wait_until("session opened", || {
        !state.lock().unwrap().opened_sessions.is_empty()
    })
    .await;

    // Mark the persisted session row as 'error' (live runtime is still open).
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE provider_sessions SET status = 'error' WHERE thread_id = ?1",
                [thread_id.as_str()],
            )
            .unwrap();
    }

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(worker.session_manager().get_active(&thread_id).await.is_none());
    assert_eq!(state.lock().unwrap().closed_sessions.len(), 1);

    worker.shutdown().await;
}

#[tokio::test]
async fn delete_child_thread_notifies_parent_delegated_task_cancelled() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let parent_id = create_thread(&orch, &project_id, "Parent").await;
    let parent_run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_id, parent_run_id.clone(), "delegate", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    let child_id = ThreadId::generate();
    let task_id = cgear_contracts::DelegatedTaskId::generate();
    let create_task = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: parent_id.clone(),
            parent_run_id,
            child_thread_id: child_id.clone(),
            child_run_id: RunId::generate(),
            title: "Child worker".to_owned(),
            task: "Do work".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            wake_policy: DelegatedWakePolicy::SettledOnly,
        })
        .await
        .unwrap();
    assert_eq!(create_task.status, CommandReceiptStatus::Accepted);

    let mut parent_sub = orch.subscribe_thread(&parent_id, None).unwrap().unwrap();
    let del_child = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: child_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(del_child.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&child_id).unwrap().is_none());
    assert!(orch.get_thread_shell(&parent_id).unwrap().is_some());

    let mut saw_cancelled_task = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(100), parent_sub.recv()).await {
            Ok(Some(ThreadStreamMessage::DelegatedTaskUpdated { task, .. }))
                if task.task_id == task_id =>
            {
                assert_eq!(task.status, RunStatus::Cancelled);
                assert_eq!(task.work_state, DelegatedTaskWorkState::Cancelled);
                assert!(!task.has_pending_approval);
                assert!(!task.has_pending_question);
                saw_cancelled_task = true;
                break;
            }
            Ok(Some(_)) => {}
            _ => break,
        }
    }
    assert!(saw_cancelled_task, "parent must receive DelegatedTaskUpdated(Cancelled)");
}

#[tokio::test]
async fn delete_forked_source_preserves_fork_history() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let source_id = create_thread(&orch, &project_id, "Source").await;
    assert_eq!(
        send_message(&orch, &source_id, RunId::generate(), "source message", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    let fork_id = ThreadId::generate();
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: source_id.clone(),
            new_thread_id: fork_id.clone(),
            title: Some("Forked".to_owned()),
            up_to_run_id: None,
            workspace_mode: None,
        })
        .await
        .unwrap();
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted);

    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: source_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(del_receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&source_id).unwrap().is_none());

    let fork_detail = orch.get_thread_detail(&fork_id).unwrap().expect("fork must survive");
    assert!(fork_detail.thread.lineage.parent_thread_id.is_none());
    assert!(
        fork_detail.items.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage { text, .. } if text == "source message"
        )),
        "fork history must remain readable after source delete"
    );
}

#[tokio::test]
async fn duplicate_and_concurrent_deletes_are_consistent() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. Same command_id retry replays the accepted receipt cleanly.
    let tid1 = create_thread(&orch, &project_id, "Retry delete").await;
    let same_cmd_id = CommandId::generate();
    let first = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: same_cmd_id.clone(),
            thread_id: tid1.clone(),
        })
        .await
        .unwrap();
    let retry = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: same_cmd_id.clone(),
            thread_id: tid1,
        })
        .await
        .unwrap();
    assert_eq!(first.status, CommandReceiptStatus::Accepted);
    assert_eq!(retry.status, CommandReceiptStatus::Accepted);
    assert_eq!(first.result_sequence, retry.result_sequence);

    // 2. Concurrent deletes with distinct command_ids: exactly one Accepted, one Rejected.
    let tid2 = create_thread(&orch, &project_id, "Concurrent delete").await;
    let orch_a = orch.clone();
    let orch_b = orch.clone();
    let tid_a = tid2.clone();
    let tid_b = tid2.clone();
    let (res_a, res_b) = tokio::join!(
        orch_a.dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: tid_a,
        }),
        orch_b.dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: tid_b,
        }),
    );
    let statuses = [res_a.unwrap().status, res_b.unwrap().status];
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == CommandReceiptStatus::Accepted)
            .count(),
        1
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == CommandReceiptStatus::Rejected)
            .count(),
        1
    );
    assert!(orch.get_thread_shell(&tid2).unwrap().is_none());
}

#[tokio::test]
async fn late_provider_events_after_delete_are_ignored_without_fk_errors() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Late events").await;
    let run_id = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run_id.clone(), "hi", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    // Buffer text delta before deletion.
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: TurnItemId::generate(),
        delta: "stale text".to_owned(),
    })
    .await
    .unwrap();

    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let tool_item_id = TurnItemId::generate();
    for event in [
        ProviderEvent::TextDelta {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: TurnItemId::generate(),
            delta: "ghost".to_owned(),
        },
        ProviderEvent::ReasoningDelta {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: TurnItemId::generate(),
            delta: "ghost thought".to_owned(),
        },
        ProviderEvent::TurnStarted {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        },
        ProviderEvent::ToolCallStarted {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: tool_item_id.clone(),
            native_item_id: None,
            tool_name: "bash".to_owned(),
            input: json!({}),
            started_at: IsoDateTime::now(),
        },
        ProviderEvent::ToolCallUpdated {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: tool_item_id.clone(),
            output: Some(json!({ "out": "x" })),
            status: ToolCallStatus::InProgress,
            updated_at: IsoDateTime::now(),
        },
        ProviderEvent::ToolCallCompleted {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: tool_item_id,
            output: Some(json!({ "out": "done" })),
            exit_code: Some(0),
            status: ToolCallStatus::Completed,
            completed_at: IsoDateTime::now(),
        },
        ProviderEvent::RuntimeRequestOpened {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            request_id: RequestId::new("req_late"),
            native_request_id: None,
            kind: RuntimeRequestKind::Command,
            prompt: Some("late?".to_owned()),
            reason: None,
            tool_name: None,
            input: Some(json!({})),
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        },
        ProviderEvent::TurnSettled {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            native_turn_id: None,
            summary: Some("late settle".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        },
        ProviderEvent::TurnFailed {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            native_turn_id: None,
            message: "late fail".to_owned(),
            code: None,
            retryable: false,
            failed_at: IsoDateTime::now(),
        },
        ProviderEvent::SessionClosed {
            session_id: SessionId::new("sess_late"),
            thread_id: thread_id.clone(),
            reason: Some("closed".to_owned()),
            closed_at: IsoDateTime::now(),
        },
    ] {
        orch.ingest_provider_event(event)
            .await
            .expect("late event after delete must be ignored cleanly");
    }

    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM threads WHERE id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM turn_items WHERE thread_id = ?1", thread_id.as_str()), 0);
}

#[tokio::test]
async fn delete_while_open_session_in_flight_closes_late_session_without_leak() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let open_entered = Arc::new(Notify::new());
    let open_release = Arc::new(Notify::new());
    let (adapter, state) = LifecycleMockAdapter::with_open_gate(
        "mock",
        Arc::clone(&open_entered),
        Arc::clone(&open_release),
    );
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "In-flight open").await;
    let run_id = RunId::generate();
    let entered = open_entered.notified();
    tokio::pin!(entered);
    assert_eq!(
        send_message(&orch, &thread_id, run_id, "slow open", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    tokio::time::timeout(Duration::from_secs(5), &mut entered)
        .await
        .expect("timed out waiting for open_session to enter");

    // Delete thread while adapter.open_session is still blocked.
    let del_receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(del_receipt.status, CommandReceiptStatus::Accepted);

    open_release.notify_one();

    wait_until("late-opened session closed", || {
        let st = state.lock().unwrap();
        st.opened_sessions.len() == 1 && st.closed_sessions.len() == 1
    })
    .await;

    assert!(worker.session_manager().get_active(&thread_id).await.is_none());
    assert!(
        state.lock().unwrap().started_turns.is_empty(),
        "start_turn must not run for deleted thread"
    );
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM threads WHERE id = ?1", thread_id.as_str()), 0);
    assert_eq!(count_rows(&orch, "SELECT COUNT(*) FROM provider_sessions WHERE thread_id = ?1", thread_id.as_str()), 0);

    worker.shutdown().await;
}

#[tokio::test]
async fn archive_unarchive_consistency_and_guards() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter, state) = LifecycleMockAdapter::new("mock");
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Archive test").await;

    let run1 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "/goal Keep going", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    wait_until("active run started", || {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        detail
            .runs
            .iter()
            .any(|r| r.id == run1 && r.status == RunStatus::Running)
            && !state.lock().unwrap().opened_sessions.is_empty()
    })
    .await;

    let queued_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, queued_run.clone(), "queued msg", true)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    let req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        request_id: req_id.clone(),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("approve?".to_owned()),
        reason: None,
        tool_name: None,
        input: Some(json!({})),
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Archive with same command_id replays; distinct command_id rejects as already archived.
    let archive_cmd = CommandId::generate();
    let arch1 = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: archive_cmd.clone(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(arch1.status, CommandReceiptStatus::Accepted);

    let arch_replay = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: archive_cmd,
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(arch_replay.status, CommandReceiptStatus::Accepted);
    assert_eq!(arch_replay.result_sequence, arch1.result_sequence);

    let arch_dup = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(arch_dup.status, CommandReceiptStatus::Rejected);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail.thread.archived_at.is_some());
    assert_eq!(detail.thread.pending_request_count, 0);
    assert!(!detail.thread.queue_held);
    assert_eq!(
        detail.runs.iter().find(|r| r.id == queued_run).unwrap().status,
        RunStatus::Cancelled
    );
    assert_eq!(
        detail.pending_requests.len(),
        0,
        "pending requests must be cancelled on archive"
    );
    assert!(worker.session_manager().get_active(&thread_id).await.is_none());
    assert_eq!(state.lock().unwrap().closed_sessions.len(), 1);
    let session_status: String = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT status FROM provider_sessions WHERE thread_id = ?1 LIMIT 1",
                [thread_id.as_str()],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(session_status, "stopped");

    // All active/queue mutations must be rejected while archived.
    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "nope", true)
            .await
            .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
            text: "edited".to_owned(),
            attachments: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_ids: Vec::new(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("x".to_owned()),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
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
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );

    // Late RuntimeRequestOpened while archived is ignored.
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        request_id: RequestId::new("req_while_archived"),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("should not appear".to_owned()),
        reason: None,
        tool_name: None,
        input: Some(json!({})),
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let after_req = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(after_req.pending_requests.len(), 0);
    assert_eq!(after_req.thread.pending_request_count, 0);

    // Late TurnSettled while archived finalizes run1 WITHOUT starting goal continuation.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        native_turn_id: None,
        summary: Some("finished late".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let after_settle = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(after_settle.runs.len(), 2, "must not spawn goal continuation while archived");
    assert_eq!(
        after_settle.runs.iter().find(|r| r.id == run1).unwrap().status,
        RunStatus::Completed
    );
    assert_eq!(after_settle.thread.status, ThreadStatus::Idle);
    assert!(after_settle.thread.active_run_id.is_none());

    // Unarchive restores thread; second unarchive is rejected.
    let unarch1 = orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(unarch1.status, CommandReceiptStatus::Accepted);

    let unarch2 = orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(unarch2.status, CommandReceiptStatus::Rejected);

    // Thread with orphaned active_run_id (e.g. archived before StartTurn ran) is unlocked on unarchive.
    let tid_orphan = create_thread(&orch, &project_id, "Orphan active on archive").await;
    let orphan_run = RunId::generate();
    {
        // Insert directly without waiting for worker to test archive-before-start -> unarchive.
        let orch_no_worker = make_orchestrator();
        let pid = create_project(&orch_no_worker).await;
        let tid = create_thread(&orch_no_worker, &pid, "No worker archive").await;
        let rid = RunId::generate();
        assert_eq!(
            send_message(&orch_no_worker, &tid, rid.clone(), "pending", false)
                .await
                .status,
            CommandReceiptStatus::Accepted
        );
        assert_eq!(
            orch_no_worker
                .dispatch(OrchestrationCommand::ThreadArchive {
                    command_id: CommandId::generate(),
                    thread_id: tid.clone(),
                })
                .await
                .unwrap()
                .status,
            CommandReceiptStatus::Accepted
        );
        assert_eq!(
            orch_no_worker
                .dispatch(OrchestrationCommand::ThreadUnarchive {
                    command_id: CommandId::generate(),
                    thread_id: tid.clone(),
                })
                .await
                .unwrap()
                .status,
            CommandReceiptStatus::Accepted
        );
        let restored = orch_no_worker.get_thread_detail(&tid).unwrap().unwrap();
        assert!(restored.thread.active_run_id.is_none());
        assert_eq!(restored.thread.status, ThreadStatus::Idle);
        assert_eq!(
            restored.runs.iter().find(|r| r.id == rid).unwrap().status,
            RunStatus::Interrupted
        );
        // New message succeeds immediately on restored thread.
        assert_eq!(
            send_message(&orch_no_worker, &tid, RunId::generate(), "resumed", false)
                .await
                .status,
            CommandReceiptStatus::Accepted
        );
    }

    // Active delegated task blocks archiving parent thread.
    let parent_del = create_thread(&orch, &project_id, "Parent busy").await;
    let prun = RunId::generate();
    assert_eq!(
        send_message(&orch, &parent_del, prun.clone(), "spawn child", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: cgear_contracts::DelegatedTaskId::generate(),
            parent_thread_id: parent_del.clone(),
            parent_run_id: prun,
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Busy child".to_owned(),
            task: "Working".to_owned(),
            role: None,
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            wake_policy: DelegatedWakePolicy::SettledOnly,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let busy_archive = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: parent_del,
        })
        .await
        .unwrap();
    assert_eq!(busy_archive.status, CommandReceiptStatus::Rejected);

    // Unused locals guard.
    let _ = (tid_orphan, orphan_run);

    worker.shutdown().await;
}

#[tokio::test]
async fn concurrent_archive_and_delete_are_serialized_and_consistent() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Race archive delete").await;

    let o1 = orch.clone();
    let o2 = orch.clone();
    let t1 = thread_id.clone();
    let t2 = thread_id.clone();
    let (arch_res, del_res) = tokio::join!(
        o1.dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: t1,
        }),
        o2.dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: t2,
        }),
    );

    let arch = arch_res.unwrap();
    let del = del_res.unwrap();
    assert_eq!(del.status, CommandReceiptStatus::Accepted);
    assert!(
        matches!(
            arch.status,
            CommandReceiptStatus::Accepted | CommandReceiptStatus::Rejected
        )
    );
    assert!(orch.get_thread_shell(&thread_id).unwrap().is_none());
}

#[tokio::test]
async fn archived_thread_skips_queued_start_turn_without_error() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let open_entered = Arc::new(Notify::new());
    let open_release = Arc::new(Notify::new());
    let (adapter, state) = LifecycleMockAdapter::with_open_gate(
        "mock",
        Arc::clone(&open_entered),
        Arc::clone(&open_release),
    );
    registry.register(adapter, "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "Archive during open").await;
    let entered = open_entered.notified();
    tokio::pin!(entered);
    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "slow open", false)
            .await
            .status,
        CommandReceiptStatus::Accepted
    );

    tokio::time::timeout(Duration::from_secs(5), &mut entered)
        .await
        .expect("timed out waiting for open_session to enter");

    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    open_release.notify_one();

    wait_until("late session closed on archive", || {
        let st = state.lock().unwrap();
        st.opened_sessions.len() == 1 && st.closed_sessions.len() == 1
    })
    .await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail.thread.archived_at.is_some());
    assert_ne!(
        detail.thread.status,
        ThreadStatus::Error,
        "archive racing open_session must not emit TurnFailed"
    );
    assert!(state.lock().unwrap().started_turns.is_empty());

    worker.shutdown().await;
}

#[tokio::test]
async fn delete_thread_without_worker_succeeds_even_with_active_db_session() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "No worker delete").await;
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            ProjectionStore::upsert_provider_session(
                tx,
                &cgear_core::ProviderSessionRecord {
                    session_id: SessionId::new("sess_orphan"),
                    thread_id: thread_id.clone(),
                    provider_instance_id: ProviderInstanceId::new("mock"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: None,
                    status: "ready".to_owned(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(model_selection()),
                    cwd: None,
                    created_at: now.clone(),
                    updated_at: now,
                    closed_at: None,
                },
            )
        })
        .unwrap();
    }

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().is_none());
}

#[tokio::test]
async fn explicit_settlement_is_idempotent_unpins_and_reopens_on_human_input() {
    use cgear_contracts::SettlementOverride::{Active, Settled};
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let tid = create_thread(&orch, &project, "Settle").await;
    let cleanups = Arc::new(Mutex::new(Vec::new()));
    let log = cleanups.clone();
    orch.set_terminal_settlement(move |id, _| log.lock().unwrap().push(id.clone()));
    let settle = || OrchestrationCommand::ThreadSettle {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
    };
    let shell = || orch.get_thread_shell(&tid).unwrap().unwrap();
    let pin = || OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
        title: None,
        pinned: Some(true),
        model_selection: None,
        runtime_mode: None,
        interaction_mode: None,
    };
    orch.dispatch(pin()).await.unwrap();
    assert!(shell().pinned_at.is_some());
    let cmd = settle();
    let receipt = orch.dispatch(cmd.clone()).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let first = shell();
    assert_eq!(first.settled_override, Some(Settled));
    assert!(first.pinned_at.is_none() && first.settled_at.is_some());
    assert_eq!(orch.dispatch(cmd).await.unwrap(), receipt);
    assert_eq!(orch.dispatch(settle()).await.unwrap().status, CommandReceiptStatus::Accepted);
    assert_eq!(shell(), first);
    assert_eq!(*cleanups.lock().unwrap(), vec![tid.clone()]);
    let reopen = || OrchestrationCommand::ThreadUnsettle {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
    };
    orch.dispatch(reopen()).await.unwrap();
    let active = shell();
    assert_eq!(active.settled_override, Some(Active));
    assert!(active.settled_at.is_none() && active.unsettled_at.is_some());
    orch.dispatch(reopen()).await.unwrap();
    assert_eq!(shell(), active);
    orch.dispatch(settle()).await.unwrap();
    orch.dispatch(pin()).await.unwrap();
    assert_eq!(shell().settled_override, Some(Active));
    orch.dispatch(settle()).await.unwrap();
    let started = send_message(&orch, &tid, RunId::generate(), "again", false).await;
    assert_eq!(started.status, CommandReceiptStatus::Accepted);
    assert_eq!(shell().settled_override, Some(Active));
    assert!(shell().settled_at.is_none());
    let rejected = orch.dispatch(settle()).await.unwrap();
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert_eq!(cleanups.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn settlement_survives_reopen_rejects_archived_changes_and_cascades_on_delete() {
    let dir = std::env::temp_dir().join(format!("cgear-settlement-{}", ThreadId::generate()));
    std::fs::create_dir(&dir).unwrap();
    let open = || Orchestrator::new(
        Database::open(dir.join("test.db")).unwrap(),
        OrchestratorConfig { host_max_runtime_mode: RuntimeMode::FullAccess, ..Default::default() },
    );
    let (tid, expected) = {
        let orch = open();
        let project = create_project(&orch).await;
        let tid = create_thread(&orch, &project, "Persistent").await;
        let receipt = orch.dispatch(OrchestrationCommand::ThreadSettle {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
        }).await.unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        let shell = orch.get_thread_shell(&tid).unwrap().unwrap();
        (tid, shell)
    };
    {
        let orch = open();
        assert_eq!(orch.get_thread_shell(&tid).unwrap().unwrap(), expected);
        assert_eq!(orch.get_shell_snapshot().unwrap().threads, vec![expected]);
        let archive = orch.dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
        }).await.unwrap();
        assert_eq!(archive.status, CommandReceiptStatus::Accepted);
        let result = orch.dispatch(OrchestrationCommand::ThreadUnsettle {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
        }).await.unwrap();
        assert_eq!(result.status, CommandReceiptStatus::Rejected);
        assert!(orch.get_thread_shell(&tid).unwrap().unwrap().settled_at.is_some());
        let deleted = orch.dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
        }).await.unwrap();
        assert_eq!(deleted.status, CommandReceiptStatus::Accepted);
        assert_eq!(count_rows(&orch, "SELECT count(*) FROM thread_settlements WHERE thread_id=?1", tid.as_str()), 0);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn settlement_checks_queue_and_remote_children_even_if_shell_is_idle() {
    let orch = make_orchestrator();
    let project = create_project(&orch).await;
    let tid = create_thread(&orch, &project, "Busy").await;
    let run = RunId::generate();
    send_message(&orch, &tid, run.clone(), "job", false).await;
    let settle = || OrchestrationCommand::ThreadSettle {
        command_id: CommandId::generate(),
        thread_id: tid.clone(),
    };
    {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        conn.execute("UPDATE threads SET status='idle', active_run_id=NULL WHERE id=?1", [tid.as_str()]).unwrap();
        conn.execute("UPDATE runs SET status='queued' WHERE id=?1", [run.as_str()]).unwrap();
    }
    let queued = orch.dispatch(settle()).await.unwrap();
    assert_eq!(queued.status, CommandReceiptStatus::Rejected);
    assert!(queued.error.unwrap().contains("queued"));
    {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        conn.execute("UPDATE runs SET status='completed' WHERE id=?1", [run.as_str()]).unwrap();
        conn.execute(
            "INSERT INTO remote_delegations(task_id, parent_thread_id, parent_run_id, target_environment_id,
                status, created_at, updated_at) VALUES ('task', ?1, ?2, 'peer', 'running', ?3, ?3)",
            [tid.as_str(), run.as_str(), IsoDateTime::now().as_str()],
        ).unwrap();
    }
    let remote = orch.dispatch(settle()).await.unwrap();
    assert_eq!(remote.status, CommandReceiptStatus::Rejected);
    assert!(remote.error.unwrap().contains("delegated"));
    assert!(orch.get_thread_shell(&tid).unwrap().unwrap().settled_at.is_none());
}
