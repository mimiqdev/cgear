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
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunRecord, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequest, RuntimeRequestKind, ServerSettings, SessionId,
    SystemNoteLevel, ThreadHandoffMode, ThreadHandoffRecord, ThreadHandoffStatus, ThreadId,
    ThreadStatus, TokenUsage, ToolCallStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService, ProviderSessionRecord, SettingsStore,
};
use tokio::sync::Notify;
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct CompactionFakeState {
    opened: Vec<(ProviderOpenSessionInput, String)>,
    started: Vec<ProviderStartTurnInput>,
    closed: Vec<SessionId>,
    senders: HashMap<SessionId, UnboundedSender<ProviderEvent>>,
}

struct CompactionFakeAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    native_prefix: String,
    fail_next_open: Mutex<Option<String>>,
    drop_turn_started_next: Mutex<bool>,
    open_gate: Option<(Arc<Notify>, Arc<Notify>)>,
    state: Mutex<CompactionFakeState>,
}

impl CompactionFakeAdapter {
    fn new(instance_id: &str, driver: ProviderDriverKind, native_prefix: &str) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            native_prefix: native_prefix.to_owned(),
            fail_next_open: Mutex::new(None),
            drop_turn_started_next: Mutex::new(false),
            open_gate: None,
            state: Mutex::new(CompactionFakeState::default()),
        }
    }

    fn with_open_gate(mut self, entered: Arc<Notify>, release: Arc<Notify>) -> Self {
        self.open_gate = Some((entered, release));
        self
    }

    fn fail_next_open(&self, msg: &str) {
        *self.fail_next_open.lock().expect("lock") = Some(msg.to_owned());
    }

    fn drop_next_turn_events(&self) {
        *self.drop_turn_started_next.lock().expect("lock") = true;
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
impl ProviderAdapter for CompactionFakeAdapter {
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
        if let Some((entered, release)) = &self.open_gate {
            entered.notify_one();
            release.notified().await;
        }
        if let Some(err) = self.fail_next_open.lock().expect("lock").take() {
            return Err(ProviderAdapterError::SessionOpenFailed(err));
        }
        let mut st = self.state.lock().expect("lock");
        let n = st.opened.len() + 1;
        let native_id = input
            .native_thread_id
            .clone()
            .unwrap_or_else(|| format!("{}-{n}", self.native_prefix));
        st.senders.insert(input.session_id.clone(), events);
        st.opened.push((input, native_id.clone()));
        Ok(native_id)
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let sender = {
            let mut st = self.state.lock().expect("lock");
            st.started.push(input.clone());
            st.senders.get(&input.session_id).cloned()
        };
        let drop_events = {
            let mut flag = self.drop_turn_started_next.lock().expect("lock");
            let v = *flag;
            *flag = false;
            v
        };
        if drop_events {
            return Ok(());
        }
        if let Some(tx) = sender {
            let now = IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn-{}", input.run_id)),
                started_at: now.clone(),
            });
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: TurnItemId::generate(),
                delta: format!("ok: {}", input.message.text),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("ok".to_owned()),
                usage: None,
                completed_at: now,
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Err(ProviderAdapterError::SteerUnsupported("no steer".to_owned()))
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
        let mut st = self.state.lock().expect("lock");
        st.senders.remove(session_id);
        st.closed.push(session_id.clone());
        Ok(())
    }
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "a49-test".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    )
}

fn model_selection(instance_id: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn token_usage(total_tokens: u64) -> TokenUsage {
    TokenUsage {
        input_tokens: total_tokens,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_tokens,
    }
}

async fn create_project(orch: &Orchestrator, instance_id: &str) -> ProjectId {
    let project_id = ProjectId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A49 Test".to_owned(),
            workspace_root: "/tmp/a49-compaction-ws".to_owned(),
            default_model_selection: Some(model_selection(instance_id, "fake-model")),
        })
        .await
        .expect("project create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(orch: &Orchestrator, project_id: &ProjectId, instance_id: &str) -> ThreadId {
    let thread_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "A49 Thread".to_owned(),
            model_selection: model_selection(instance_id, "fake-model"),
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
            link_origin: None,
        })
        .await
        .expect("thread create");
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    queue_if_running: bool,
) -> (CommandReceiptStatus, RunId) {
    let run_id = RunId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: text.to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            attachments: Vec::new(),
            queue_if_running,
        })
        .await
        .expect("send message");
    (r.status, run_id)
}

async fn settle_run(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    usage: Option<TokenUsage>,
) {
    let now = IsoDateTime::now();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: Some(format!("nt-{run_id}")),
        summary: Some("done".to_owned()),
        usage,
        completed_at: now,
    })
    .await
    .expect("settle run");
}

async fn wait_until<F>(label: &str, mut cond: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if cond() {
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {label}");
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

async fn wait_for_run_status(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    expected: RunStatus,
) {
    wait_until(&format!("run {run_id} -> {expected:?}"), || {
        orch.get_thread_detail(thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| &r.id == run_id && r.status == expected))
    })
    .await;
}

fn count_compaction_notes(orch: &Orchestrator, thread_id: &ThreadId) -> usize {
    orch.get_thread_detail(thread_id)
        .unwrap()
        .unwrap()
        .items
        .iter()
        .filter(|i| {
            matches!(i, TurnItem::SystemNote { message, .. } if message.starts_with("Context compacted"))
        })
        .count()
}

fn insert_pending_request(orch: &Orchestrator, thread_id: &ThreadId, run_id: Option<&RunId>) -> RequestId {
    let req_id = RequestId::generate();
    let now = IsoDateTime::now();
    let mut db = orch.db().lock().unwrap();
    db.transaction(|tx| -> anyhow::Result<()> {
        ProjectionStore::upsert_runtime_request(
            tx,
            &RuntimeRequest {
                id: req_id.clone(),
                thread_id: thread_id.clone(),
                run_id: run_id.cloned(),
                turn_item_id: None,
                native_request_id: None,
                kind: RuntimeRequestKind::Permission,
                status: RequestStatus::Pending,
                prompt: Some("approve?".to_owned()),
                reason: None,
                tool_name: None,
                input: None,
                questions: Vec::new(),
                decision: None,
                feedback: None,
                answers: None,
                answered_by: None,
                created_at: now.clone(),
                resolved_at: None,
            },
        )?;
        Ok(())
    })
    .unwrap();
    req_id
}

fn insert_pending_delegated_wake(orch: &Orchestrator, thread_id: &ThreadId, parent_run_id: &RunId) {
    let now = IsoDateTime::now();
    let task_id = cgear_contracts::DelegatedTaskId::generate();
    let child_thread_id = ThreadId::generate();
    let mut db = orch.db().lock().unwrap();
    db.transaction(|tx| -> anyhow::Result<()> {
        let parent = ProjectionStore::get_thread_shell(tx, thread_id)?.unwrap();
        let mut child = parent.clone();
        child.id = child_thread_id.clone();
        child.lineage.parent_thread_id = Some(thread_id.clone());
        child.lineage.relationship_to_parent = Some(cgear_contracts::ThreadRelationship::Subagent);
        child.status = ThreadStatus::Idle;
        child.active_run_id = None;
        child.pending_request_count = 0;
        ProjectionStore::upsert_thread(tx, &child)?;

        let task = cgear_contracts::DelegatedTaskRecord {
            task_id: task_id.clone(),
            parent_thread_id: thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            child_thread_id,
            child_run_id: None,
            title: "child task".to_owned(),
            role: None,
            model_selection: parent.model_selection.clone(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            work_state: cgear_contracts::DelegatedTaskWorkState::ResultAvailable,
            status: RunStatus::Completed,
            summary: Some("child done".to_owned()),
            has_pending_question: false,
            has_pending_approval: false,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            completion_delivery: None,
            observed_by_parent_run_id: None,
            notification_disposed_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            completed_at: Some(now.clone()),
        };
        ProjectionStore::upsert_delegated_task(tx, &task)?;
        ProjectionStore::insert_notification_mailbox(
            tx,
            &cgear_core::NotificationMailboxEntry {
                id: format!("notif_{task_id}"),
                thread_id: thread_id.clone(),
                source_kind: "delegated_task".to_owned(),
                source_id: task_id.to_string(),
                payload_json: "{}".to_owned(),
                status: "pending".to_owned(),
                created_at: now.clone(),
                delivered_at: None,
            },
        )?;
        let effect = cgear_contracts::OutboxEffect::DeliverDelegatedResult {
            parent_thread_id: thread_id.clone(),
            parent_run_id: parent_run_id.clone(),
            task_id: task_id.clone(),
        };
        ProjectionStore::enqueue_outbox_effect(
            tx,
            &format!("eff_{task_id}"),
            &CommandId::generate(),
            thread_id,
            &effect,
            &now,
        )?;
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn manual_compaction_rejects_inflight_queued_pending_request_and_handoff_lock() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;

    // 1. In-flight run blocks both `/compact` and `ThreadCompact`.
    let (status, run1) = send_message(&orch, &thread_id, "working", false).await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    let (slash_status, _) = send_message(&orch, &thread_id, "/compact now", true).await;
    assert_eq!(slash_status, CommandReceiptStatus::Rejected);
    let cmd_res = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("should fail".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(cmd_res.status, CommandReceiptStatus::Rejected);
    assert_eq!(count_compaction_notes(&orch, &thread_id), 0);
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().active_run_id,
        Some(run1.clone())
    );

    // 2. Queued run on an idle thread also blocks manual compaction.
    settle_run(&orch, &thread_id, &run1, None).await;
    let q_id = RunId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            let ordinal = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: q_id.clone(),
                    thread_id: thread_id.clone(),
                    ordinal,
                    status: RunStatus::Queued,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    model_selection: model_selection("inst-a", "fake-model"),
                    runtime_mode: RuntimeMode::Auto,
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
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(
        send_message(&orch, &thread_id, "/compact while queued", false).await.0,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("while queued".to_owned()),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(count_compaction_notes(&orch, &thread_id), 0);

    // Remove queued run, add a pending runtime_request (leaving pending_request_count stale at 0).
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET status = 'cancelled', queue_order = NULL WHERE id = ?1",
                [q_id.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }
    let req_id = insert_pending_request(&orch, &thread_id, Some(&run1));
    assert_eq!(
        send_message(&orch, &thread_id, "/compact while pending", false).await.0,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("while pending".to_owned()),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );
    assert_eq!(count_compaction_notes(&orch, &thread_id), 0);

    // Resolve request, set handoff lock -> ThreadCompact must reject just like `/compact`.
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runtime_requests SET status = 'approved', resolved_at = ?1 WHERE id = ?2",
                rusqlite::params![now.as_str(), req_id.as_str()],
            )?;
            let mut thread = ProjectionStore::get_thread_shell(tx, &thread_id)?.unwrap();
            thread.handoff = Some(ThreadHandoffRecord {
                id: cgear_contracts::HandoffId::generate(),
                thread_id: thread_id.clone(),
                mode: ThreadHandoffMode::ConversationOnly,
                status: ThreadHandoffStatus::Offered,
                source_environment_id: cgear_contracts::EnvironmentId::new("env-src"),
                target_environment_id: cgear_contracts::EnvironmentId::new("env-dst"),
                target_project_id: None,
                summary: None,
                error: None,
                created_at: now.clone(),
                updated_at: now,
            });
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("locked".to_owned()),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );

    // Clear lock and mark thread Interrupted (no active run, no pending request) -> recovery compact accepted.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut thread = ProjectionStore::get_thread_shell(tx, &thread_id)?.unwrap();
            thread.handoff = None;
            thread.status = ThreadStatus::Interrupted;
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(
        send_message(&orch, &thread_id, "/compact recover", false).await.0,
        CommandReceiptStatus::Accepted
    );
    assert_eq!(count_compaction_notes(&orch, &thread_id), 1);
}

#[tokio::test]
async fn apply_compaction_closes_all_non_stopped_provider_sessions() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;
    let s1 = SessionId::generate();
    let s2 = SessionId::generate();
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for (sid, status) in [(&s1, "ready"), (&s2, "waiting")] {
                ProjectionStore::upsert_provider_session(
                    tx,
                    &ProviderSessionRecord {
                        session_id: sid.clone(),
                        thread_id: thread_id.clone(),
                        provider_instance_id: ProviderInstanceId::new("inst-a"),
                        driver: ProviderDriverKind::Pi,
                        native_thread_id: Some(format!("nat-{sid}")),
                        status: status.to_owned(),
                        runtime_mode: RuntimeMode::Auto,
                        interaction_mode: InteractionMode::Default,
                        model_selection: Some(model_selection("inst-a", "fake-model")),
                        cwd: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        closed_at: None,
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    let r = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("close all sessions".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    let close_ids: Vec<String> = {
        let db = orch.db().lock().unwrap();
        let mut stmt = db
            .connection()
            .prepare(
                "SELECT json_extract(payload_json, '$.sessionId')
                 FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'closeSession'",
            )
            .unwrap();
        stmt.query_map([thread_id.as_str()], |row| row.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };
    assert!(close_ids.contains(&s1.to_string()));
    assert!(close_ids.contains(&s2.to_string()));
    assert_eq!(close_ids.len(), 2);
}

#[tokio::test]
async fn auto_compaction_on_settle_skips_held_queue_delegated_wake_and_active_tool() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        SettingsStore::save_server_settings(
            db.connection(),
            &ServerSettings {
                auto_compact_threshold_tokens: Some(1_000),
                auto_compact_idle_minutes: None,
                ..Default::default()
            },
        )
        .unwrap();
    }
    let project_id = create_project(&orch, "inst-a").await;

    // A: Held queue with a queued run must skip auto-compaction.
    let t_queue = create_thread(&orch, &project_id, "inst-a").await;
    let (_, r1) = send_message(&orch, &t_queue, "big turn", false).await;
    let (_, _r2) = send_message(&orch, &t_queue, "queued follow-up", true).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut thread = ProjectionStore::get_thread_shell(tx, &t_queue)?.unwrap();
            thread.queue_held = true;
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .unwrap();
    }
    settle_run(&orch, &t_queue, &r1, Some(token_usage(1_500))).await;
    assert_eq!(count_compaction_notes(&orch, &t_queue), 0);

    // B: Pending delegated wake must skip auto-compaction.
    let t_wake = create_thread(&orch, &project_id, "inst-a").await;
    let (_, rw) = send_message(&orch, &t_wake, "wait for child", false).await;
    insert_pending_delegated_wake(&orch, &t_wake, &rw);
    settle_run(&orch, &t_wake, &rw, Some(token_usage(1_500))).await;
    assert_eq!(count_compaction_notes(&orch, &t_wake), 0);

    // C: In-progress ToolCall on settling run must skip auto-compaction.
    let t_tool = create_thread(&orch, &project_id, "inst-a").await;
    let (_, rt) = send_message(&orch, &t_tool, "run bg tool", false).await;
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::generate(),
                    thread_id: t_tool.clone(),
                    run_id: Some(rt.clone()),
                    native_item_id: None,
                    tool_name: "shell".to_owned(),
                    input: serde_json::json!({}),
                    output: None,
                    status: ToolCallStatus::InProgress,
                    exit_code: None,
                    started_at: Some(now.clone()),
                    completed_at: None,
                    updated_at: now.clone(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    settle_run(&orch, &t_tool, &rt, Some(token_usage(1_500))).await;
    assert_eq!(count_compaction_notes(&orch, &t_tool), 0);

    // D: Orphaned InProgress ToolCall from an older Interrupted run must NOT permanently block auto-compaction.
    let t_stale_tool = create_thread(&orch, &project_id, "inst-a").await;
    let (_, r_old) = send_message(&orch, &t_stale_tool, "crashed", false).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::generate(),
                    thread_id: t_stale_tool.clone(),
                    run_id: Some(r_old.clone()),
                    native_item_id: None,
                    tool_name: "shell".to_owned(),
                    input: serde_json::json!({}),
                    output: None,
                    status: ToolCallStatus::InProgress,
                    exit_code: None,
                    started_at: Some(now.clone()),
                    completed_at: None,
                    updated_at: now.clone(),
                },
            )?;
            let mut old_run = ProjectionStore::get_run(tx, &r_old)?.unwrap();
            old_run.status = RunStatus::Interrupted;
            ProjectionStore::upsert_run(tx, &old_run)?;
            let mut thread = ProjectionStore::get_thread_shell(tx, &t_stale_tool)?.unwrap();
            thread.active_run_id = None;
            thread.status = ThreadStatus::Idle;
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .unwrap();
    }
    let (_, r_new) = send_message(&orch, &t_stale_tool, "clean run", false).await;
    settle_run(&orch, &t_stale_tool, &r_new, Some(token_usage(1_500))).await;
    assert_eq!(count_compaction_notes(&orch, &t_stale_tool), 1);
}

#[tokio::test]
async fn idle_compaction_checks_latest_run_model_match_delegated_wake_and_trailing_notes() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        SettingsStore::save_server_settings(
            db.connection(),
            &ServerSettings {
                auto_compact_threshold_tokens: Some(1_000),
                auto_compact_idle_minutes: Some(10),
                ..Default::default()
            },
        )
        .unwrap();
    }
    let project_id = create_project(&orch, "inst-a").await;
    let old_ts = IsoDateTime::new("2020-01-01T00:00:00.000Z");

    // A: Latest run failed after an older completed heavy run -> skip.
    let t_failed = create_thread(&orch, &project_id, "inst-a").await;
    let (_, r1) = send_message(&orch, &t_failed, "heavy", false).await;
    settle_run(&orch, &t_failed, &r1, Some(token_usage(1_500))).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET completed_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), r1.as_str()],
            )?;
            let ord = ProjectionStore::next_run_ordinal(tx, &t_failed)?;
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: RunId::generate(),
                    thread_id: t_failed.clone(),
                    ordinal: ord,
                    status: RunStatus::Failed,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    model_selection: model_selection("inst-a", "fake-model"),
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: old_ts.clone(),
                    started_at: Some(old_ts.clone()),
                    completed_at: Some(old_ts.clone()),
                    error: Some("boom".to_owned()),
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);

    // B: Model switched after completed run -> skip.
    let t_model = create_thread(&orch, &project_id, "inst-a").await;
    let (_, rm) = send_message(&orch, &t_model, "heavy", false).await;
    settle_run(&orch, &t_model, &rm, Some(token_usage(1_500))).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET completed_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), rm.as_str()],
            )?;
            let mut thread = ProjectionStore::get_thread_shell(tx, &t_model)?.unwrap();
            thread.model_selection = model_selection("inst-a", "different-model");
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);

    // C: Pending delegated wake -> skip.
    let t_wake = create_thread(&orch, &project_id, "inst-a").await;
    let (_, rw) = send_message(&orch, &t_wake, "heavy", false).await;
    settle_run(&orch, &t_wake, &rw, Some(token_usage(1_500))).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET completed_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), rw.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }
    insert_pending_delegated_wake(&orch, &t_wake, &rw);
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);

    // D: Unstarted cancelled queued run after completed run does NOT hide the completed run -> compacts once.
    let t_cancel = create_thread(&orch, &project_id, "inst-a").await;
    let (_, rc) = send_message(&orch, &t_cancel, "heavy", false).await;
    settle_run(&orch, &t_cancel, &rc, Some(token_usage(1_500))).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET completed_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), rc.as_str()],
            )?;
            let ord = ProjectionStore::next_run_ordinal(tx, &t_cancel)?;
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: RunId::generate(),
                    thread_id: t_cancel.clone(),
                    ordinal: ord,
                    status: RunStatus::Cancelled,
                    provider_instance_id: ProviderInstanceId::new("inst-a"),
                    model_selection: model_selection("inst-a", "fake-model"),
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: old_ts.clone(),
                    started_at: None,
                    completed_at: Some(old_ts.clone()),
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
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 1);
    assert_eq!(count_compaction_notes(&orch, &t_cancel), 1);

    // Trailing non-compaction SystemNote and unstarted cancelled message must NOT cause double-compact.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::SystemNote {
                    id: TurnItemId::generate(),
                    thread_id: t_cancel.clone(),
                    run_id: None,
                    message: "Goal set: unrelated".to_owned(),
                    level: SystemNoteLevel::Info,
                    created_at: IsoDateTime::now(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);
    assert_eq!(count_compaction_notes(&orch, &t_cancel), 1);
}

#[tokio::test]
async fn start_turn_consumes_compaction_summary_once_even_with_queued_followup() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let adapter = Arc::new(
        CompactionFakeAdapter::new("inst-a", ProviderDriverKind::Codex, "nat-q")
            .with_open_gate(Arc::clone(&entered), Arc::clone(&release)),
    );
    registry.register(adapter.clone(), "Codex A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;

    let entered_wait = entered.notified();
    tokio::pin!(entered_wait);
    let (_, r1) = send_message(&orch, &thread_id, "turn 1", false).await;
    tokio::time::timeout(Duration::from_secs(5), &mut entered_wait)
        .await
        .expect("r1 entered open_session");
    release.notify_one();
    wait_for_run_status(&orch, &thread_id, &r1, RunStatus::Completed).await;

    let compact = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("KEEP-ONCE-A49".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(compact.status, CommandReceiptStatus::Accepted);
    wait_until("s1 closed", || !adapter.closed_sessions().is_empty()).await;

    // Gate r2 inside open_session and queue r3 BEFORE r2 finishes starting.
    let entered2 = entered.notified();
    tokio::pin!(entered2);
    let (_, r2) = send_message(&orch, &thread_id, "turn 2", false).await;
    let (_, r3) = send_message(&orch, &thread_id, "turn 3 queued", true).await;
    tokio::time::timeout(Duration::from_secs(5), &mut entered2)
        .await
        .expect("r2 entered open_session");
    release.notify_one();

    wait_for_run_status(&orch, &thread_id, &r2, RunStatus::Completed).await;
    wait_for_run_status(&orch, &thread_id, &r3, RunStatus::Completed).await;

    let opened = adapter.opened_inputs();
    assert_eq!(opened.len(), 2);
    assert_eq!(opened[1].0.native_thread_id, None);

    let started = adapter.started_inputs();
    assert_eq!(started.len(), 3);
    assert!(
        started[1]
            .message
            .text
            .contains("[Context summary from previous compaction]"),
        "r2 must receive compaction summary even when r3 was already queued"
    );
    assert!(started[1].message.text.contains("KEEP-ONCE-A49"));
    assert_eq!(
        started[2].message.text, "turn 3 queued",
        "r3 must NOT re-consume compaction summary"
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn start_turn_after_restart_does_not_reinject_when_prior_start_turn_completed() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(CompactionFakeAdapter::new(
        "inst-a",
        ProviderDriverKind::Codex,
        "nat-r",
    ));
    registry.register(adapter.clone(), "Codex A", true);
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;

    let (_, r1) = send_message(&orch, &thread_id, "seed", false).await;
    wait_for_run_status(&orch, &thread_id, &r1, RunStatus::Completed).await;

    let compact = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("REBUILD-ONCE-A49".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(compact.status, CommandReceiptStatus::Accepted);
    wait_until("s1 closed", || !adapter.closed_sessions().is_empty()).await;

    // r2 receives the compaction summary in start_turn, then crashes BEFORE emitting TurnStarted.
    adapter.drop_next_turn_events();
    let (_, r2) = send_message(&orch, &thread_id, "post compact crash", false).await;
    wait_until("r2 start_turn executed and settled in outbox", || {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT COUNT(*) FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'startTurn'
                   AND json_extract(payload_json, '$.runId') = ?2
                   AND status = 'succeeded'",
                rusqlite::params![thread_id.as_str(), r2.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            == 1
    })
    .await;

    worker.shutdown().await;
    ProviderRuntimeRecoveryService::recover_on_shutdown(&orch)
        .expect("reconcile interrupted state");

    // Verify r2 was marked Interrupted with started_at == None.
    let r2_rec = orch
        .get_thread_detail(&thread_id)
        .unwrap()
        .unwrap()
        .runs
        .into_iter()
        .find(|r| r.id == r2)
        .unwrap();
    assert_eq!(r2_rec.status, RunStatus::Interrupted);
    assert!(r2_rec.started_at.is_none());

    // Restart worker and send r3: must resume nat-r-2 and NOT re-inject the compaction summary.
    let worker2 = EffectWorker::start(orch.clone(), registry);
    let (_, r3) = send_message(&orch, &thread_id, "after restart", false).await;
    wait_for_run_status(&orch, &thread_id, &r3, RunStatus::Completed).await;

    let opened = adapter.opened_inputs();
    assert_eq!(opened.len(), 3);
    assert_eq!(opened[1].0.native_thread_id, None);
    assert_eq!(opened[1].1, "nat-r-2");
    assert_eq!(opened[2].0.native_thread_id.as_deref(), Some("nat-r-2"));

    let started = adapter.started_inputs();
    assert_eq!(started.len(), 3);
    assert!(started[1].message.text.contains("REBUILD-ONCE-A49"));
    assert_eq!(started[2].message.text, "after restart");

    worker2.shutdown().await;
}

#[tokio::test]
async fn failed_open_and_cancelled_queued_run_do_not_swallow_compaction_summary() {
    // Subcase A: open_session fails for r2 before start_turn -> r3 still consumes summary once.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(CompactionFakeAdapter::new(
            "inst-a",
            ProviderDriverKind::Codex,
            "nat-f",
        ));
        registry.register(adapter.clone(), "Codex A", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a").await;
        let (_, r1) = send_message(&orch, &thread_id, "seed", false).await;
        wait_for_run_status(&orch, &thread_id, &r1, RunStatus::Completed).await;

        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("RETRY-AFTER-FAIL-A49".to_owned()),
        })
        .await
        .unwrap();
        wait_until("s1 closed", || !adapter.closed_sessions().is_empty()).await;

        adapter.fail_next_open("temporary spawn failure");
        let (_, r2) = send_message(&orch, &thread_id, "fails open", false).await;
        wait_for_run_status(&orch, &thread_id, &r2, RunStatus::Failed).await;

        let (_, r3) = send_message(&orch, &thread_id, "retry turn", false).await;
        wait_for_run_status(&orch, &thread_id, &r3, RunStatus::Completed).await;
        let (_, r4) = send_message(&orch, &thread_id, "fourth turn", false).await;
        wait_for_run_status(&orch, &thread_id, &r4, RunStatus::Completed).await;

        let started = adapter.started_inputs();
        assert_eq!(started.len(), 3);
        assert!(started[1].message.text.contains("RETRY-AFTER-FAIL-A49"));
        assert_eq!(started[2].message.text, "fourth turn");

        worker.shutdown().await;
    }

    // Subcase B: queued run cancelled before starting -> next run still consumes summary once.
    {
        let orch = make_orchestrator();
        let registry = ProviderRegistry::new();
        let adapter = Arc::new(CompactionFakeAdapter::new(
            "inst-a",
            ProviderDriverKind::Codex,
            "nat-c",
        ));
        registry.register(adapter.clone(), "Codex A", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let project_id = create_project(&orch, "inst-a").await;
        let thread_id = create_thread(&orch, &project_id, "inst-a").await;
        orch.dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("SURVIVE-CANCEL-A49".to_owned()),
        })
        .await
        .unwrap();

        let cancelled_run = RunId::generate();
        let now = IsoDateTime::now();
        {
            let mut db = orch.db().lock().unwrap();
            db.transaction(|tx| -> anyhow::Result<()> {
                let ord = ProjectionStore::next_run_ordinal(tx, &thread_id)?;
                ProjectionStore::upsert_run(
                    tx,
                    &RunRecord {
                        id: cancelled_run.clone(),
                        thread_id: thread_id.clone(),
                        ordinal: ord,
                        status: RunStatus::Cancelled,
                        provider_instance_id: ProviderInstanceId::new("inst-a"),
                        model_selection: model_selection("inst-a", "fake-model"),
                        runtime_mode: RuntimeMode::Auto,
                        interaction_mode: InteractionMode::Default,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        parent_run_id: None,
                        delegated_task_id: None,
                        requested_at: now.clone(),
                        started_at: None,
                        completed_at: Some(now.clone()),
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
                        run_id: Some(cancelled_run.clone()),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        notification: None,
                        sender_thread_id: None,
                        text: "cancelled msg".to_owned(),
                        attachments: Vec::new(),
                        created_at: now,
                    },
                )?;
                Ok(())
            })
            .unwrap();
        }

        let (_, r2) = send_message(&orch, &thread_id, "first real run", false).await;
        wait_for_run_status(&orch, &thread_id, &r2, RunStatus::Completed).await;
        let (_, r3) = send_message(&orch, &thread_id, "second real run", false).await;
        wait_for_run_status(&orch, &thread_id, &r3, RunStatus::Completed).await;

        let started = adapter.started_inputs();
        assert_eq!(started.len(), 2);
        assert!(started[0].message.text.contains("SURVIVE-CANCEL-A49"));
        assert_eq!(started[1].message.text, "second real run");

        worker.shutdown().await;
    }
}

#[tokio::test]
async fn provider_switch_and_fork_first_turn_preserve_and_consume_compaction_summary_once() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter_a = Arc::new(CompactionFakeAdapter::new(
        "inst-a",
        ProviderDriverKind::Pi,
        "nat-a",
    ));
    let adapter_b = Arc::new(CompactionFakeAdapter::new(
        "inst-b",
        ProviderDriverKind::Codex,
        "nat-b",
    ));
    registry.register(adapter_a.clone(), "Pi A", true);
    registry.register(adapter_b.clone(), "Codex B", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    // Subcase A: provider switch after compaction with prior history.
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;
    let (_, r1) = send_message(&orch, &thread_id, "initial on A", false).await;
    wait_for_run_status(&orch, &thread_id, &r1, RunStatus::Completed).await;

    orch.dispatch(OrchestrationCommand::ThreadCompact {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        summary: Some("SWITCH-KEEP-A49".to_owned()),
    })
    .await
    .unwrap();
    wait_until("a closed", || !adapter_a.closed_sessions().is_empty()).await;

    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("inst-b", "fake-model")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();
    let (_, r2) = send_message(&orch, &thread_id, "after switch", false).await;
    wait_for_run_status(&orch, &thread_id, &r2, RunStatus::Completed).await;
    let (_, r3) = send_message(&orch, &thread_id, "follow up on B", false).await;
    wait_for_run_status(&orch, &thread_id, &r3, RunStatus::Completed).await;

    let b_started = adapter_b.started_inputs();
    assert_eq!(b_started.len(), 2);
    assert!(
        b_started[0]
            .message
            .text
            .contains("[Context handoff from previous provider session]")
    );
    assert!(
        b_started[0]
            .message
            .text
            .contains("[Context summary from previous compaction]")
    );
    assert!(b_started[0].message.text.contains("SWITCH-KEEP-A49"));
    assert_eq!(b_started[1].message.text, "follow up on B");

    // Subcase B: empty thread compacted then switched to inst-b.
    let empty_thread = create_thread(&orch, &project_id, "inst-a").await;
    orch.dispatch(OrchestrationCommand::ThreadCompact {
        command_id: CommandId::generate(),
        thread_id: empty_thread.clone(),
        summary: Some("EMPTY-SWITCH-A49".to_owned()),
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: empty_thread.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("inst-b", "fake-model")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();
    let (_, re1) = send_message(&orch, &empty_thread, "first on B", false).await;
    wait_for_run_status(&orch, &empty_thread, &re1, RunStatus::Completed).await;
    let (_, re2) = send_message(&orch, &empty_thread, "second on B", false).await;
    wait_for_run_status(&orch, &empty_thread, &re2, RunStatus::Completed).await;

    let b_empty: Vec<_> = adapter_b
        .started_inputs()
        .into_iter()
        .filter(|s| s.thread_id == empty_thread)
        .collect();
    assert_eq!(b_empty.len(), 2);
    assert!(b_empty[0].message.text.contains("EMPTY-SWITCH-A49"));
    assert_eq!(b_empty[1].message.text, "second on B");

    // Subcase C: forked thread compacted before its first turn.
    let fork_id = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadFork {
        command_id: CommandId::generate(),
        source_thread_id: thread_id.clone(),
        new_thread_id: fork_id.clone(),
        up_to_run_id: None,
        title: Some("Fork Compact".to_owned()),
        workspace_mode: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::ThreadCompact {
        command_id: CommandId::generate(),
        thread_id: fork_id.clone(),
        summary: Some("FORK-KEEP-A49".to_owned()),
    })
    .await
    .unwrap();
    let (_, rf1) = send_message(&orch, &fork_id, "first on fork", false).await;
    wait_for_run_status(&orch, &fork_id, &rf1, RunStatus::Completed).await;
    let (_, rf2) = send_message(&orch, &fork_id, "second on fork", false).await;
    wait_for_run_status(&orch, &fork_id, &rf2, RunStatus::Completed).await;

    let b_fork: Vec<_> = adapter_b
        .started_inputs()
        .into_iter()
        .filter(|s| s.thread_id == fork_id)
        .collect();
    assert_eq!(b_fork.len(), 2);
    assert!(
        b_fork[0]
            .message
            .text
            .contains("[Forked conversation history]")
    );
    assert!(
        b_fork[0]
            .message
            .text
            .contains("[Context summary from previous compaction]")
    );
    assert!(b_fork[0].message.text.contains("FORK-KEEP-A49"));
    assert_eq!(b_fork[1].message.text, "second on fork");

    worker.shutdown().await;
}
#[tokio::test]
async fn interrupted_open_keeps_summary_for_the_next_delivered_turn() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let adapter = Arc::new(
        CompactionFakeAdapter::new("inst-a", ProviderDriverKind::Codex, "nat-q")
            .with_open_gate(Arc::clone(&entered), Arc::clone(&release)),
    );
    registry.register(adapter.clone(), "Codex A", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let project_id = create_project(&orch, "inst-a").await;
    let thread_id = create_thread(&orch, &project_id, "inst-a").await;

    let entered_wait = entered.notified();
    tokio::pin!(entered_wait);
    let (_, r1) = send_message(&orch, &thread_id, "turn 1", false).await;
    tokio::time::timeout(Duration::from_secs(5), &mut entered_wait)
        .await
        .expect("r1 entered open_session");
    release.notify_one();
    wait_for_run_status(&orch, &thread_id, &r1, RunStatus::Completed).await;

    let compact = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            summary: Some("KEEP-ONCE-A49".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(compact.status, CommandReceiptStatus::Accepted);
    wait_until("s1 closed", || !adapter.closed_sessions().is_empty()).await;

    let (_, interrupted) = send_message(&orch, &thread_id, "interrupt this", false).await;
    tokio::time::timeout(Duration::from_secs(5), entered.notified()).await.unwrap();
    let receipt = orch.dispatch(OrchestrationCommand::RunInterrupt {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: Some(interrupted.clone()),
        reason: Some("cancel during open".into()),
        hold_queue: None,
    }).await.unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    release.notify_one();
    wait_for_run_status(&orch, &thread_id, &interrupted, RunStatus::Interrupted).await;

    let (_, next) = send_message(&orch, &thread_id, "continue", false).await;
    tokio::time::timeout(Duration::from_secs(5), entered.notified()).await.unwrap();
    release.notify_one();
    wait_for_run_status(&orch, &thread_id, &next, RunStatus::Completed).await;
    let sent = adapter.started_inputs();
    assert_eq!(sent.len(), 2);
    assert!(sent[1].message.text.contains("KEEP-ONCE-A49"));
    worker.shutdown().await;
}
