use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderOptionSelection, ProviderOptionValue, ProviderRespondRequestInput,
    ProviderSessionCapabilities, ProviderStartTurnInput, ProviderSteerTurnInput,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities, RunId,
    RunStatus, RuntimeMode, RuntimePolicyEnforcement, SessionId, ThreadId, ThreadStatus, TurnItem,
    TurnItemId,
};
use cgear_core::{Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use tokio::sync::mpsc::UnboundedSender;

fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn model_selection_with_options(
    instance_id: &str,
    model: &str,
    options: Vec<(&str, &str)>,
) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: options
            .into_iter()
            .map(|(id, val)| ProviderOptionSelection {
                id: id.to_owned(),
                value: ProviderOptionValue::String(val.to_owned()),
            })
            .collect(),
    }
}

#[derive(Default)]
struct RecordedCalls {
    opened: Vec<(SessionId, ProviderOpenSessionInput)>,
    started: Vec<ProviderStartTurnInput>,
    steered: Vec<ProviderSteerTurnInput>,
}

struct QueueMockAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    supports_model_switch_in_session: bool,
    emit_turn_started: bool,
    state: Arc<Mutex<RecordedCalls>>,
    next_id: Mutex<u64>,
    events_tx: Mutex<Option<UnboundedSender<ProviderEvent>>>,
}

impl QueueMockAdapter {
    fn new(
        instance_id: &str,
        driver: ProviderDriverKind,
        supports_model_switch_in_session: bool,
        emit_turn_started: bool,
    ) -> (Arc<Self>, Arc<Mutex<RecordedCalls>>) {
        let state = Arc::new(Mutex::new(RecordedCalls::default()));
        let adapter = Arc::new(Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            supports_model_switch_in_session,
            emit_turn_started,
            state: Arc::clone(&state),
            next_id: Mutex::new(1),
            events_tx: Mutex::new(None),
        });
        (adapter, state)
    }

    fn emit(&self, event: ProviderEvent) {
        if let Some(tx) = self.events_tx.lock().unwrap().as_ref() {
            let _ = tx.send(event);
        }
    }
}

#[async_trait]
impl ProviderAdapter for QueueMockAdapter {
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
                supports_model_switch_in_session: self.supports_model_switch_in_session,
                supports_runtime_mode_switch_in_session: false,
                can_resume_after_restart: true,
            },
            turns: ProviderTurnCapabilities {
                supports_active_steering: true,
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
        Ok(Vec::new())
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        let mut guard = self.next_id.lock().unwrap();
        let seq = *guard;
        *guard += 1;
        drop(guard);
        *self.events_tx.lock().unwrap() = Some(events);
        self.state
            .lock()
            .unwrap()
            .opened
            .push((input.session_id.clone(), input));
        Ok(format!("nat-{}-{seq}", self.instance_id))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let thread_id = input.thread_id.clone();
        let run_id = input.run_id.clone();
        self.state.lock().unwrap().started.push(input);
        if self.emit_turn_started {
            self.emit(ProviderEvent::TurnStarted {
                thread_id,
                run_id,
                native_turn_id: Some("turn-1".to_owned()),
                started_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().steered.push(input);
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

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "a45-test".to_owned(),
            event_retention: 500,
        },
    )
}

async fn setup_project_and_thread(
    orch: &Orchestrator,
    selection: ModelSelection,
    runtime_mode: RuntimeMode,
) -> (cgear_contracts::ProjectId, ThreadId) {
    let project_id = cgear_contracts::ProjectId::generate();
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A45 Project".to_owned(),
            workspace_root: "/tmp/a45-project".to_owned(),
            default_model_selection: Some(selection.clone()),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "A45 Thread".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            model_selection: selection,
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            workspace_mode: None,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            link_origin: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    (project_id, thread_id)
}

async fn send_msg(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    model_override: Option<ModelSelection>,
    queue_if_running: bool,
    attachments: Vec<ChatAttachment>,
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
            model_selection: model_override,
            queue_if_running,
            attachments,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_until<F>(label: &str, mut predicate: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if predicate() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {label}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_run_status(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId, want: RunStatus) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if orch
            .get_thread_detail(thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| &r.id == run_id && r.status == want)
        {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            let detail = orch.get_thread_detail(thread_id).unwrap().unwrap();
            panic!(
                "timed out waiting for run {run_id} -> {want:?}; thread={:?}, runs={:?}, items={:?}",
                detail.thread, detail.runs, detail.items
            );
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn settle_run(orch: &Orchestrator, thread_id: &ThreadId, run_id: &RunId) {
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
}

fn sample_attachment(id: &str) -> ChatAttachment {
    ChatAttachment {
        id: id.to_owned(),
        name: format!("{id}.png"),
        mime_type: "image/png".to_owned(),
        data_base64: Some("aGVsbG8=".to_owned()),
        file_path: None,
        size_bytes: Some(5),
    }
}

#[tokio::test]
async fn queue_send_with_explicit_selection_does_not_clobber_active_thread_selection() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter_a, state_a) =
        QueueMockAdapter::new("inst-a", ProviderDriverKind::Codex, false, true);
    let (adapter_b, state_b) =
        QueueMockAdapter::new("inst-b", ProviderDriverKind::Pi, false, true);
    registry.register(adapter_a, "Inst A", true);
    registry.register(adapter_b, "Inst B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let sel_a = model_selection("inst-a", "m1");
    let sel_b = model_selection_with_options("inst-b", "m2", vec![("effort", "high")]);
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, sel_a.clone(), RuntimeMode::FullAccess).await;

    let r1 = send_msg(&orch, &thread_id, "first", None, false, Vec::new()).await;
    wait_run_status(&orch, &thread_id, &r1, RunStatus::Running).await;

    // Queue q1 with explicit override on inst-b/m2, then q2 omitting model_selection.
    let q1 = send_msg(&orch, &thread_id, "override run", Some(sel_b.clone()), true, Vec::new()).await;
    let q2 = send_msg(&orch, &thread_id, "default run", None, true, Vec::new()).await;

    // Active thread selection MUST remain sel_a while r1 is running, and q2 must NOT inherit sel_b.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.model_selection, sel_a);
    assert_eq!(detail.thread.provider_instance_id.as_str(), "inst-a");
    let q1_rec = detail.runs.iter().find(|r| r.id == q1).unwrap();
    let q2_rec = detail.runs.iter().find(|r| r.id == q2).unwrap();
    assert_eq!(q1_rec.model_selection, sel_b);
    assert_eq!(q1_rec.provider_instance_id.as_str(), "inst-b");
    assert_eq!(q2_rec.model_selection, sel_a);
    assert_eq!(q2_rec.provider_instance_id.as_str(), "inst-a");

    // Settling r1 starts q1 on inst-b/m2 with handoff (A50) and updates thread selection to sel_b.
    settle_run(&orch, &thread_id, &r1).await;
    wait_run_status(&orch, &thread_id, &q1, RunStatus::Running).await;
    {
        let shell = orch.get_thread_shell(&thread_id).unwrap().unwrap();
        assert_eq!(shell.model_selection, sel_b);
        assert_eq!(shell.provider_instance_id.as_str(), "inst-b");
    }
    {
        let started_b = state_b.lock().unwrap().started.clone();
        assert_eq!(started_b.len(), 1);
        assert_eq!(started_b[0].model_selection, sel_b);
        assert!(
            started_b[0]
                .message
                .text
                .contains("[Context handoff from previous provider session]")
        );
    }

    // Settling q1 starts q2 on inst-a/m1 and updates thread selection back to sel_a.
    settle_run(&orch, &thread_id, &q1).await;
    wait_run_status(&orch, &thread_id, &q2, RunStatus::Running).await;
    {
        let shell = orch.get_thread_shell(&thread_id).unwrap().unwrap();
        assert_eq!(shell.model_selection, sel_a);
        assert_eq!(shell.provider_instance_id.as_str(), "inst-a");
    }
    {
        let started_a = state_a.lock().unwrap().started.clone();
        assert_eq!(started_a.len(), 2);
        assert_eq!(started_a[1].run_id, q2);
        assert_eq!(started_a[1].model_selection, sel_a);
    }

    worker.shutdown().await;
}

#[tokio::test]
async fn promote_to_steer_rejects_mismatched_provider_model_or_options_and_preserves_queue() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter_a, state_a) =
        QueueMockAdapter::new("inst-a", ProviderDriverKind::Codex, true, true);
    let (adapter_b, _state_b) =
        QueueMockAdapter::new("inst-b", ProviderDriverKind::Codex, true, true);
    registry.register(adapter_a, "Inst A", true);
    registry.register(adapter_b, "Inst B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let active_sel = model_selection_with_options(
        "inst-a",
        "m1",
        vec![("effort", "low"), ("mode", "fast")],
    );
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, active_sel.clone(), RuntimeMode::FullAccess).await;

    let r1 = send_msg(&orch, &thread_id, "active turn", None, false, Vec::new()).await;
    wait_run_status(&orch, &thread_id, &r1, RunStatus::Running).await;

    let q_provider = send_msg(
        &orch,
        &thread_id,
        "switch provider",
        Some(model_selection_with_options(
            "inst-b",
            "m1",
            vec![("effort", "low"), ("mode", "fast")],
        )),
        true,
        vec![sample_attachment("a1")],
    )
    .await;
    let q_model = send_msg(
        &orch,
        &thread_id,
        "switch model",
        Some(model_selection_with_options(
            "inst-a",
            "m2",
            vec![("effort", "low"), ("mode", "fast")],
        )),
        true,
        Vec::new(),
    )
    .await;
    let q_option = send_msg(
        &orch,
        &thread_id,
        "switch option",
        Some(model_selection_with_options(
            "inst-a",
            "m1",
            vec![("effort", "high"), ("mode", "fast")],
        )),
        true,
        Vec::new(),
    )
    .await;
    let q_extra_option = send_msg(
        &orch,
        &thread_id,
        "extra option",
        Some(model_selection_with_options("inst-a", "m1", vec![("effort", "low")])),
        true,
        Vec::new(),
    )
    .await;
    let q_match_reordered = send_msg(
        &orch,
        &thread_id,
        "same selection reordered options",
        Some(model_selection_with_options(
            "inst-a",
            "m1",
            vec![("mode", "fast"), ("effort", "low")],
        )),
        true,
        Vec::new(),
    )
    .await;

    // Assign explicit queue orders to verify they are preserved on refusal.
    let reorder = orch
        .dispatch(OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_ids: vec![
                q_provider.clone(),
                q_model.clone(),
                q_option.clone(),
                q_extra_option.clone(),
                q_match_reordered.clone(),
            ],
        })
        .await
        .unwrap();
    assert_eq!(reorder.status, CommandReceiptStatus::Accepted);

    let reject_provider_cmd = CommandId::generate();
    for (cmd_id, qid, expected_substr) in [
        (reject_provider_cmd.clone(), &q_provider, "provider instances"),
        (CommandId::generate(), &q_model, "different model"),
        (CommandId::generate(), &q_option, "model options"),
        (CommandId::generate(), &q_extra_option, "model options"),
    ] {
        let receipt = orch
            .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
                command_id: cmd_id,
                thread_id: thread_id.clone(),
                run_id: qid.clone(),
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert!(
            receipt.error.as_deref().unwrap_or("").contains(expected_substr),
            "expected {expected_substr:?} in {:?}",
            receipt.error
        );
    }

    // Replaying the rejected command_id returns the exact cached rejection receipt.
    let replay_reject = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: reject_provider_cmd,
            thread_id: thread_id.clone(),
            run_id: q_provider.clone(),
        })
        .await
        .unwrap();
    assert_eq!(replay_reject.status, CommandReceiptStatus::Rejected);

    // Every rejected queued run stays Queued with its queue_order, selection, and attachments intact.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    for (idx, qid) in [&q_provider, &q_model, &q_option, &q_extra_option]
        .into_iter()
        .enumerate()
    {
        let rec = detail.runs.iter().find(|r| &r.id == qid).unwrap();
        assert_eq!(rec.status, RunStatus::Queued);
        assert_eq!(rec.queue_order, Some((idx as i64) + 1));
    }
    assert_eq!(
        detail
            .runs
            .iter()
            .find(|r| r.id == q_provider)
            .unwrap()
            .attachments,
        vec![sample_attachment("a1")]
    );
    assert!(state_a.lock().unwrap().steered.is_empty());

    // Exact match with reordered options succeeds and steers exactly once (even on replay).
    let steer_cmd = CommandId::generate();
    let ok = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: steer_cmd.clone(),
            thread_id: thread_id.clone(),
            run_id: q_match_reordered.clone(),
        })
        .await
        .unwrap();
    assert_eq!(ok.status, CommandReceiptStatus::Accepted);

    let replay_ok = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: steer_cmd,
            thread_id: thread_id.clone(),
            run_id: q_match_reordered.clone(),
        })
        .await
        .unwrap();
    assert_eq!(replay_ok.status, CommandReceiptStatus::Accepted);
    assert_eq!(replay_ok.result_sequence, ok.result_sequence);

    wait_until("reordered-options steer", || {
        state_a.lock().unwrap().steered.len() == 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(state_a.lock().unwrap().steered.len(), 1);
    assert_eq!(
        state_a.lock().unwrap().steered[0].message.text,
        "same selection reordered options"
    );

    // A new command_id trying to promote the already-promoted run is rejected.
    let second_cmd = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q_match_reordered.clone(),
        })
        .await
        .unwrap();
    assert_eq!(second_cmd.status, CommandReceiptStatus::Rejected);

    worker.shutdown().await;
}

#[tokio::test]
async fn promote_to_steer_rejects_on_divergent_session_selection_not_running_target_or_command() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    // Do NOT emit TurnStarted automatically so we can test active run still in Queued status.
    let (adapter_a, state_a) =
        QueueMockAdapter::new("inst-a", ProviderDriverKind::Codex, true, false);
    registry.register(adapter_a, "Inst A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let sel_m1 = model_selection("inst-a", "m1");
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, sel_m1.clone(), RuntimeMode::FullAccess).await;

    let r1 = send_msg(&orch, &thread_id, "first", None, false, Vec::new()).await;
    wait_until("provider session opened", || {
        !state_a.lock().unwrap().opened.is_empty()
    })
    .await;

    let q_normal = send_msg(&orch, &thread_id, "follow up", None, true, Vec::new()).await;
    // Insert /compact and /goal directly as queued runs (RunSendMessage currently executes
    // them immediately instead of queuing when a turn is active).
    let q_compact = RunId::generate();
    let q_goal = RunId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            for (rid, text) in [(&q_compact, "/compact"), (&q_goal, "/goal ship it")] {
                let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
                ProjectionStore::upsert_run(
                    tx,
                    &cgear_contracts::RunRecord {
                        id: rid.clone(),
                        thread_id: thread_id.clone(),
                        ordinal,
                        status: RunStatus::Queued,
                        provider_instance_id: ProviderInstanceId::new("inst-a"),
                        model_selection: sel_m1.clone(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        parent_run_id: None,
                        delegated_task_id: None,
                        requested_at: now.clone(),
                        started_at: None,
                        completed_at: None,
                        error: None,
                        attachments: Vec::new(),
                        usage: None,
                        queue_order: None,
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::generate(),
                        thread_id: thread_id.clone(),
                        run_id: Some(rid.clone()),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        notification: None,
                        sender_thread_id: None,
                        text: text.to_owned(),
                        attachments: Vec::new(),
                        created_at: now.clone(),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    // 1. Target run is still Queued (not yet Running) even though a session is open -> reject.
    let not_running = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q_normal.clone(),
        })
        .await
        .unwrap();
    assert_eq!(not_running.status, CommandReceiptStatus::Rejected);
    assert!(
        not_running
            .error
            .as_deref()
            .unwrap_or("")
            .contains("not running yet")
    );

    // Transition r1 to Running.
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: r1.clone(),
        native_turn_id: Some("turn-1".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    wait_run_status(&orch, &thread_id, &r1, RunStatus::Running).await;

    // 2. Slash commands (/compact, /goal) cannot be steered into an active turn -> reject.
    for q_cmd in [&q_compact, &q_goal] {
        let receipt = orch
            .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: q_cmd.clone(),
            })
            .await
            .unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
        assert!(
            receipt
                .error
                .as_deref()
                .unwrap_or("")
                .contains("commands cannot steer")
        );
    }

    // 3. Simulate stale session whose persisted model_selection diverged from target_run -> reject.
    let stale_sel_json = serde_json::to_string(&model_selection("inst-a", "m2")).unwrap();
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE provider_sessions SET model_selection_json = ?1 WHERE thread_id = ?2",
                rusqlite::params![stale_sel_json, thread_id.as_str()],
            )
            .unwrap();
    }
    let divergent_session = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q_normal.clone(),
        })
        .await
        .unwrap();
    assert_eq!(divergent_session.status, CommandReceiptStatus::Rejected);
    assert!(
        divergent_session
            .error
            .as_deref()
            .unwrap_or("")
            .contains("session model")
    );

    // 4. Queued run missing its UserMessage item -> reject cleanly instead of steering "".
    let orphan_q = RunId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: orphan_q.clone(),
                    thread_id: thread_id.clone(),
                    ordinal,
                    status: RunStatus::Queued,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    model_selection: sel_m1.clone(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now,
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    let missing_msg = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: orphan_q.clone(),
        })
        .await
        .unwrap();
    assert_eq!(missing_msg.status, CommandReceiptStatus::Rejected);

    // All rejected queued runs remain Queued and zero steer calls were sent.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    for qid in [&q_normal, &q_compact, &q_goal, &orphan_q] {
        assert_eq!(
            detail.runs.iter().find(|r| &r.id == qid).unwrap().status,
            RunStatus::Queued
        );
    }
    assert!(state_a.lock().unwrap().steered.is_empty());

    worker.shutdown().await;
}

#[tokio::test]
async fn promote_to_steer_on_idle_starts_queued_run_directly_without_duplication() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter_b, state_b) =
        QueueMockAdapter::new("inst-b", ProviderDriverKind::Pi, false, true);
    registry.register(adapter_b, "Inst B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let sel_a = model_selection("inst-a", "m1");
    let sel_b = model_selection_with_options("inst-b", "m2", vec![("effort", "high")]);
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, sel_a, RuntimeMode::FullAccess).await;

    let idle_q = RunId::generate();
    let att = sample_attachment("idle-att");
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: idle_q.clone(),
                    thread_id: thread_id.clone(),
                    ordinal,
                    status: RunStatus::Queued,
                    provider_instance_id: ProviderInstanceId::new("inst-b"),
                    model_selection: sel_b.clone(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: vec![att.clone()],
                    usage: None,
                    queue_order: Some(3),
                },
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: Some(idle_q.clone()),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    notification: None,
                    sender_thread_id: None,
                    text: "run directly on idle".to_owned(),
                    attachments: vec![att.clone()],
                    created_at: now,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }

    let cmd_id = CommandId::generate();
    let promote = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: cmd_id.clone(),
            thread_id: thread_id.clone(),
            run_id: idle_q.clone(),
        })
        .await
        .unwrap();
    assert_eq!(promote.status, CommandReceiptStatus::Accepted);

    // Replay same command_id is idempotent.
    let replay = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: cmd_id,
            thread_id: thread_id.clone(),
            run_id: idle_q.clone(),
        })
        .await
        .unwrap();
    assert_eq!(replay.status, CommandReceiptStatus::Accepted);
    assert_eq!(replay.result_sequence, promote.result_sequence);

    wait_run_status(&orch, &thread_id, &idle_q, RunStatus::Running).await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.runs.len(), 1, "must not create a duplicate run on idle promotion");
    assert_eq!(detail.runs[0].id, idle_q);
    assert_eq!(detail.runs[0].queue_order, None);
    assert_eq!(detail.runs[0].attachments, vec![att]);
    assert_eq!(detail.thread.active_run_id.as_ref(), Some(&idle_q));
    assert_eq!(detail.thread.model_selection, sel_b);
    assert_eq!(detail.thread.provider_instance_id.as_str(), "inst-b");
    let user_msg_count = detail
        .items
        .iter()
        .filter(|item| matches!(item, TurnItem::UserMessage { .. }))
        .count();
    assert_eq!(user_msg_count, 1, "must not duplicate user message item");

    let started = state_b.lock().unwrap().started.clone();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].run_id, idle_q);
    assert_eq!(started[0].model_selection, sel_b);
    assert_eq!(started[0].message.text, "run directly on idle");

    worker.shutdown().await;
}

#[tokio::test]
async fn edit_cancel_start_and_resume_preserve_invariants_and_idempotency() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let (adapter_a, _state_a) =
        QueueMockAdapter::new("inst-a", ProviderDriverKind::Codex, false, true);
    let (adapter_b, state_b) =
        QueueMockAdapter::new("inst-b", ProviderDriverKind::Codex, false, true);
    registry.register(adapter_a, "Inst A", true);
    registry.register(adapter_b, "Inst B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let sel_a = model_selection("inst-a", "m1");
    let sel_b = model_selection_with_options("inst-b", "m2", vec![("effort", "medium")]);
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, sel_a.clone(), RuntimeMode::FullAccess).await;

    let r1 = send_msg(&orch, &thread_id, "first", None, false, Vec::new()).await;
    wait_run_status(&orch, &thread_id, &r1, RunStatus::Running).await;

    let q1 = send_msg(
        &orch,
        &thread_id,
        "q1 initial",
        Some(sel_b.clone()),
        true,
        vec![sample_attachment("att1")],
    )
    .await;
    let q2 = send_msg(&orch, &thread_id, "q2 initial", None, true, Vec::new()).await;

    // Reorder so queue_order is assigned.
    let reorder = orch
        .dispatch(OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_ids: vec![q1.clone(), q2.clone()],
        })
        .await
        .unwrap();
    assert_eq!(reorder.status, CommandReceiptStatus::Accepted);

    // Edit q1 text only -> preserves selection, provider_instance_id, attachments, and queue_order.
    let edit_cmd = CommandId::generate();
    let edit_ok = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: edit_cmd.clone(),
            thread_id: thread_id.clone(),
            run_id: q1.clone(),
            text: "q1 edited".to_owned(),
            attachments: None,
        })
        .await
        .unwrap();
    assert_eq!(edit_ok.status, CommandReceiptStatus::Accepted);
    let edit_replay = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: edit_cmd,
            thread_id: thread_id.clone(),
            run_id: q1.clone(),
            text: "should be ignored on replay".to_owned(),
            attachments: Some(Vec::new()),
        })
        .await
        .unwrap();
    assert_eq!(edit_replay.status, CommandReceiptStatus::Accepted);
    assert_eq!(edit_replay.result_sequence, edit_ok.result_sequence);

    {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        let q1_rec = detail.runs.iter().find(|r| r.id == q1).unwrap();
        assert_eq!(q1_rec.model_selection, sel_b);
        assert_eq!(q1_rec.provider_instance_id.as_str(), "inst-b");
        assert_eq!(q1_rec.attachments, vec![sample_attachment("att1")]);
        assert_eq!(q1_rec.queue_order, Some(1));
        assert_eq!(detail.thread.model_selection, sel_a);
    }

    // Cancel q2 -> clears queue_order.
    let cancel = orch
        .dispatch(OrchestrationCommand::RunCancelQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q2.clone(),
        })
        .await
        .unwrap();
    assert_eq!(cancel.status, CommandReceiptStatus::Accepted);
    {
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        let q2_rec = detail.runs.iter().find(|r| r.id == q2).unwrap();
        assert_eq!(q2_rec.status, RunStatus::Cancelled);
        assert_eq!(q2_rec.queue_order, None);
    }

    // Interrupt r1 with hold_queue=true, lower thread runtime_mode to ApprovalRequired, then QueueResume.
    let interrupt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(r1),
            reason: None,
            hold_queue: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(interrupt.status, CommandReceiptStatus::Accepted);

    let narrow = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            title: None,
            pinned: None,
            model_selection: None,
            runtime_mode: Some(RuntimeMode::ApprovalRequired),
            interaction_mode: None,
        })
        .await
        .unwrap();
    assert_eq!(narrow.status, CommandReceiptStatus::Accepted);

    let resume = orch
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(resume.status, CommandReceiptStatus::Accepted);
    wait_run_status(&orch, &thread_id, &q1, RunStatus::Running).await;

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.model_selection, sel_b);
    assert_eq!(detail.thread.provider_instance_id.as_str(), "inst-b");
    assert_eq!(detail.thread.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(detail.thread.status, ThreadStatus::Running);
    let q1_rec = detail.runs.iter().find(|r| r.id == q1).unwrap();
    assert_eq!(q1_rec.queue_order, None);
    assert_eq!(q1_rec.runtime_mode, RuntimeMode::ApprovalRequired);

    let started_b = state_b.lock().unwrap().started.clone();
    assert_eq!(started_b.len(), 1);
    assert_eq!(started_b[0].model_selection, sel_b);
    assert_eq!(
        started_b[0].runtime_policy.runtime_mode,
        RuntimeMode::ApprovalRequired
    );
    assert!(
        started_b[0]
            .message
            .text
            .contains("[Context handoff from previous provider session]")
            && started_b[0]
                .message
                .text
                .ends_with("[Current request]\nq1 edited"),
        "expected handoff prompt ending with edited text, got {:?}",
        started_b[0].message.text
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn start_queued_syncs_selection_clears_queue_order_and_rejects_missing_message() {
    let orch = make_orchestrator();
    let sel_a = model_selection("inst-a", "m1");
    let sel_b = model_selection("inst-b", "m2");
    let (_project_id, thread_id) =
        setup_project_and_thread(&orch, sel_a, RuntimeMode::FullAccess).await;

    let orphan = RunId::generate();
    let valid = RunId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: orphan.clone(),
                    thread_id: thread_id.clone(),
                    ordinal: 1,
                    status: RunStatus::Queued,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    model_selection: model_selection("inst-a", "m1"),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: Some(1),
                },
            )?;
            ProjectionStore::upsert_run(
                tx,
                &cgear_contracts::RunRecord {
                    id: valid.clone(),
                    thread_id: thread_id.clone(),
                    ordinal: 2,
                    status: RunStatus::Queued,
                    provider_instance_id: ProviderInstanceId::new("inst-b"),
                    model_selection: sel_b.clone(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: None,
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: Some(2),
                },
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::generate(),
                    thread_id: thread_id.clone(),
                    run_id: Some(valid.clone()),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    notification: None,
                    sender_thread_id: None,
                    text: "valid queued".to_owned(),
                    attachments: Vec::new(),
                    created_at: now,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }

    let reject_orphan = orch
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: orphan.clone(),
        })
        .await
        .unwrap();
    assert_eq!(reject_orphan.status, CommandReceiptStatus::Rejected);

    let reject_resume = orch
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(reject_resume.status, CommandReceiptStatus::Rejected);

    let start_valid = orch
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: valid.clone(),
        })
        .await
        .unwrap();
    assert_eq!(start_valid.status, CommandReceiptStatus::Accepted);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.active_run_id.as_ref(), Some(&valid));
    assert_eq!(detail.thread.model_selection, sel_b);
    assert_eq!(detail.thread.provider_instance_id.as_str(), "inst-b");
    assert_eq!(
        detail.runs.iter().find(|r| r.id == valid).unwrap().queue_order,
        None
    );
}
