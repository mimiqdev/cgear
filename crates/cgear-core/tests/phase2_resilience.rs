use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskWorkState,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode, RuntimePolicyEnforcement,
    ServerSettings, SessionId, ThreadId, ThreadStatus, TokenUsage, TurnItem, TurnItemId,
};
use cgear_core::{
    CreateDelegatedTaskInput, DEFAULT_INITIAL_THREAD_ITEMS_LIMIT, Database, EffectWorker,
    Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry, ProviderSessionTransition,
    ProviderSessionTransitionInput, SettingsStore, decide_session_transition,
};
use tokio::sync::mpsc;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(db, OrchestratorConfig::default())
}

fn model_selection(instance: &str, model: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance),
        model: model.to_owned(),
        options: Vec::new(),
    }
}

fn capabilities(supports_model_switch: bool, supports_steer: bool) -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: supports_model_switch,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: supports_steer,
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
        runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
    }
}

#[derive(Default)]
struct Recorder {
    started_prompts: Vec<(RunId, String)>,
    steered_texts: Vec<(RunId, String)>,
    auto_settle: bool,
    auto_settle_usage: Option<TokenUsage>,
    open_calls: Vec<(SessionId, String, Option<String>)>,
}

struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    caps: ProviderCapabilities,
    recorder: Arc<Mutex<Recorder>>,
    event_tx: Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>,
}

impl RecordingAdapter {
    fn new(instance: &str, supports_model_switch: bool, supports_steer: bool) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance),
            caps: capabilities(supports_model_switch, supports_steer),
            recorder: Arc::new(Mutex::new(Recorder::default())),
            event_tx: Mutex::new(None),
        }
    }

    fn emit(&self, event: ProviderEvent) {
        if let Some(tx) = self.event_tx.lock().unwrap().as_ref() {
            let _ = tx.send(event);
        }
    }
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
        self.caps.clone()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "m1".to_owned(),
            label: Some("M1".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        self.recorder.lock().unwrap().open_calls.push((
            input.session_id,
            input.model_selection.model,
            input.native_thread_id.clone(),
        ));
        *self.event_tx.lock().unwrap() = Some(events);
        Ok(input
            .native_thread_id
            .unwrap_or_else(|| format!("native_{}", self.instance_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let (auto_settle, usage) = {
            let mut rec = self.recorder.lock().unwrap();
            rec.started_prompts
                .push((input.run_id.clone(), input.message.text.clone()));
            (rec.auto_settle, rec.auto_settle_usage)
        };
        self.emit(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: Some(format!("nt_{}", input.run_id)),
            started_at: IsoDateTime::now(),
        });
        if auto_settle {
            self.emit(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("done".to_owned()),
                usage,
                completed_at: IsoDateTime::now(),
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        self.recorder
            .lock()
            .unwrap()
            .steered_texts
            .push((input.run_id, input.message.text));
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

async fn setup_project_and_thread(
    orch: &Orchestrator,
    provider: &str,
    model: &str,
) -> (ProjectId, ThreadId) {
    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    let r1 = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Phase 2".to_owned(),
            workspace_root: "/tmp/phase2".to_owned(),
            default_model_selection: Some(model_selection(provider, model)),
        })
        .await
        .unwrap();
    assert_eq!(r1.status, CommandReceiptStatus::Accepted);

    let r2 = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: "Main thread".to_owned(),
            model_selection: model_selection(provider, model),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            workspace_mode: None,
            link_origin: None,
        })
        .await
        .unwrap();
    assert_eq!(r2.status, CommandReceiptStatus::Accepted);
    (project_id, thread_id)
}

async fn send_msg(orch: &Orchestrator, thread_id: &ThreadId, text: &str, queue: bool) -> RunId {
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
            queue_if_running: queue,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(r.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut pred: F) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if pred() {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting");
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

#[test]
fn decide_session_transition_covers_all_cases() {
    let prov_a = ProviderInstanceId::new("a");
    let prov_b = ProviderInstanceId::new("b");

    // Reuse in place when everything matches.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_a,
            target_model: "m1",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: false,
        }),
        ProviderSessionTransition::ReuseInPlace
    );

    // Model switch allowed in session -> ReuseInPlace.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_a,
            target_model: "m2",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::ReuseInPlace
    );

    // Model switch NOT allowed in session -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_a,
            target_model: "m2",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: false,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Runtime mode changed -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_a,
            target_model: "m1",
            target_runtime_mode: RuntimeMode::ApprovalRequired,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Cwd changed -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo-a"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_a,
            target_model: "m1",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo-b"),
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Provider instance changed -> HandoffFreshSession.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: Some(&prov_a),
            active_model: Some("m1"),
            active_runtime_mode: Some(RuntimeMode::FullAccess),
            active_cwd: Some("/repo"),
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_b,
            target_model: "m1",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::HandoffFreshSession
    );

    // No live session, prior session on different provider -> HandoffFreshSession.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            active_provider_instance_id: None,
            active_model: None,
            active_runtime_mode: None,
            active_cwd: None,
            last_session_provider_instance_id: Some(&prov_a),
            target_provider_instance_id: &prov_b,
            target_model: "m1",
            target_runtime_mode: RuntimeMode::FullAccess,
            target_cwd: Some("/repo"),
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::HandoffFreshSession
    );
}

#[tokio::test]
async fn queued_run_edit_reorder_and_promote_to_steer() {
    let orch = make_orchestrator();
    let registry = ProviderRegistry::new();
    let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let run_active = send_msg(&orch, &thread_id, "first", false).await;
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == run_active && r.status == RunStatus::Running)
    })
    .await;

    let q1 = send_msg(&orch, &thread_id, "queued one", true).await;
    let q2 = send_msg(&orch, &thread_id, "queued two", true).await;
    let q3 = send_msg(&orch, &thread_id, "queued three", true).await;

    // Cannot edit active run.
    let reject_active_edit = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_active.clone(),
            text: "illegal".to_owned(),
            attachments: None,
        })
        .await
        .unwrap();
    assert_eq!(reject_active_edit.status, CommandReceiptStatus::Rejected);

    // Edit queued run q2 text & attachments.
    let att = ChatAttachment {
        id: "att_1".to_owned(),
        name: "note.txt".to_owned(),
        mime_type: "text/plain".to_owned(),
        data_base64: None,
        file_path: Some("/tmp/note.txt".to_owned()),
        size_bytes: Some(4),
    };
    let edit_ok = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q2.clone(),
            text: "queued two edited".to_owned(),
            attachments: Some(vec![att.clone()]),
        })
        .await
        .unwrap();
    assert_eq!(edit_ok.status, CommandReceiptStatus::Accepted);

    // Edit again with attachments: None -> preserves existing attachments.
    let edit_keep = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q2.clone(),
            text: "queued two final".to_owned(),
            attachments: None,
        })
        .await
        .unwrap();
    assert_eq!(edit_keep.status, CommandReceiptStatus::Accepted);

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let q2_run = detail.runs.iter().find(|r| r.id == q2).unwrap();
    assert_eq!(q2_run.attachments, vec![att]);
    let q2_text = detail.items.iter().find_map(|item| match item {
        TurnItem::UserMessage {
            run_id: Some(rid),
            text,
            ..
        } if rid == &q2 => Some(text.as_str()),
        _ => None,
    });
    assert_eq!(q2_text, Some("queued two final"));

    // Promote q2 to steer while run_active is running.
    let promote_ok = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: q2.clone(),
        })
        .await
        .unwrap();
    assert_eq!(promote_ok.status, CommandReceiptStatus::Accepted);
    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .steered_texts
            .iter()
            .any(|(rid, text)| rid == &run_active && text == "queued two final")
    })
    .await;
    let detail_after_promote = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        detail_after_promote
            .runs
            .iter()
            .find(|r| r.id == q2)
            .unwrap()
            .status,
        RunStatus::Cancelled
    );

    // Reorder remaining queued runs: [q3, q1].
    let reorder_ok = orch
        .dispatch(OrchestrationCommand::RunReorderQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_ids: vec![q3.clone(), q1.clone()],
        })
        .await
        .unwrap();
    assert_eq!(reorder_ok.status, CommandReceiptStatus::Accepted);

    // Settle active run -> q3 MUST start before q1.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_active,
        native_turn_id: None,
        summary: Some("first done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .started_prompts
            .iter()
            .any(|(rid, _)| rid == &q3)
    })
    .await;
    let started: Vec<RunId> = adapter
        .recorder
        .lock()
        .unwrap()
        .started_prompts
        .iter()
        .map(|(rid, _)| rid.clone())
        .collect();
    assert_eq!(started[1], q3, "reordered q3 must execute before q1");

    // Promote q1 after thread becomes idle -> starts a fresh turn directly.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: q3,
        native_turn_id: None,
        summary: Some("q3 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .started_prompts
            .iter()
            .any(|(rid, _)| rid == &q1)
    })
    .await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: q1,
        native_turn_id: None,
        summary: Some("q1 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Queue a run while idle isn't possible via RunSendMessage, so insert directly and promote.
    let idle_q = RunId::generate();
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
                    provider_instance_id: ProviderInstanceId::new("mock"),
                    model_selection: model_selection("mock", "m1"),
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
                    run_id: Some(idle_q.clone()),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    text: "late steer on idle".to_owned(),
                    attachments: Vec::new(),
                    created_at: now,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    let promote_idle = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: idle_q.clone(),
        })
        .await
        .unwrap();
    assert_eq!(promote_idle.status, CommandReceiptStatus::Accepted);
    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .started_prompts
            .iter()
            .any(|(_, text)| text == "late steer on idle")
    })
    .await;

    worker.shutdown().await;
}

#[tokio::test]
async fn history_paging_slices_large_threads_chronologically() {
    let orch = make_orchestrator();
    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;

    let total = 220usize;
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            for i in 0..total {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::SystemNote {
                        id: TurnItemId::new(format!("item_{i:04}")),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        message: format!("note {i}"),
                        level: cgear_contracts::SystemNoteLevel::Info,
                        created_at: now.clone(),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.items.len(), DEFAULT_INITIAL_THREAD_ITEMS_LIMIT);
    assert!(detail.has_earlier_items);
    assert_eq!(detail.total_item_count, total);
    let expected_first = format!("item_{:04}", total - DEFAULT_INITIAL_THREAD_ITEMS_LIMIT);
    assert_eq!(
        detail.earliest_loaded_item_id.as_ref().map(|id| id.as_str()),
        Some(expected_first.as_str())
    );

    // Fetch the remaining 70 items before `earliest_loaded_item_id`.
    let page2 = orch
        .get_thread_items_page(&thread_id, Some(&expected_first), 100)
        .unwrap()
        .unwrap();
    assert_eq!(page2.items.len(), total - DEFAULT_INITIAL_THREAD_ITEMS_LIMIT);
    assert!(!page2.has_earlier_items);
    assert_eq!(page2.total_item_count, total);
    assert_eq!(
        page2.earliest_loaded_item_id.as_ref().map(|id| id.as_str()),
        Some("item_0000")
    );
    match &page2.items[0] {
        TurnItem::SystemNote { message, .. } => assert_eq!(message, "note 0"),
        other => panic!("unexpected item: {other:?}"),
    }
    match &page2.items[page2.items.len() - 1] {
        TurnItem::SystemNote { message, .. } => {
            assert_eq!(
                message,
                &format!("note {}", total - DEFAULT_INITIAL_THREAD_ITEMS_LIMIT - 1)
            )
        }
        other => panic!("unexpected item: {other:?}"),
    }
}

#[tokio::test]
async fn auto_compaction_on_settle_and_idle_tick() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        SettingsStore::save_server_settings(
            db.connection(),
            &ServerSettings {
                auto_compact_threshold_tokens: Some(1_000),
                ..Default::default()
            },
        )
        .unwrap();
    }

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let run1 = send_msg(&orch, &thread_id, "build big context", false).await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run1,
        native_turn_id: Some("native_1".to_owned()),
        summary: Some("done 1".to_owned()),
        usage: Some(TokenUsage {
            input_tokens: 800,
            output_tokens: 400,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 1_200,
        }),
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.status, ThreadStatus::Idle);
    assert!(
        detail.thread.active_provider_thread_id.is_none(),
        "auto-compaction should clear native session for fresh handoff"
    );
    let compact_notes = detail
        .items
        .iter()
        .filter(|i| matches!(i, TurnItem::SystemNote { message, .. } if message.starts_with("Context compacted")))
        .count();
    assert_eq!(compact_notes, 1);

    // Calling maybe_idle_compact immediately must NOT double-compact.
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);
}

#[tokio::test]
async fn fork_merge_back_appends_structured_system_note() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let fork_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some("Investigation Fork".to_owned()),
            workspace_mode: None,
        })
        .await
        .unwrap();
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    // Add an assistant finding in the fork.
    {
        let mut db = orch.db().lock().unwrap();
        let now = IsoDateTime::now();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::AssistantMessage {
                    id: TurnItemId::generate(),
                    thread_id: fork_id.clone(),
                    run_id: None,
                    text: "Root cause is missing index on turn_items.".to_owned(),
                    streaming: false,
                    created_at: now.clone(),
                    updated_at: now,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }

    // Merge back defaulting target_thread_id to parent.
    let merge_r = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: None,
            summary: None,
        })
        .await
        .unwrap();
    assert_eq!(merge_r.status, CommandReceiptStatus::Accepted);

    let parent_detail = orch.get_thread_detail(&parent_id).unwrap().unwrap();
    let note = parent_detail.items.iter().find_map(|item| match item {
        TurnItem::SystemNote { message, .. } if message.starts_with("Merged fork") => {
            Some(message.as_str())
        }
        _ => None,
    });
    let note = note.expect("merge SystemNote must exist on parent thread");
    assert!(note.contains("Investigation Fork"));
    assert!(note.contains("missing index on turn_items"));

    // Explicit summary override.
    let merge_explicit = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: Some(parent_id.clone()),
            summary: Some("TL;DR: ship it.".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(merge_explicit.status, CommandReceiptStatus::Accepted);
    let parent_detail = orch.get_thread_detail(&parent_id).unwrap().unwrap();
    assert!(parent_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::SystemNote { message, .. } if message.contains("TL;DR: ship it.")
    )));
}

#[tokio::test]
async fn delegated_wake_policy_silent_skips_parent_wake_and_tracks_observation() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let parent_run = send_msg(&orch, &parent_id, "parent", false).await;

    let (silent_task, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_id.clone(),
            parent_run_id: parent_run.clone(),
            title: "Silent Worker".to_owned(),
            task: "work quietly".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: model_selection("mock", "m1"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::Silent,
        })
        .await
        .unwrap();
    assert_eq!(silent_task.wake_policy, DelegatedWakePolicy::Silent);
    assert!(silent_task.observed_by_parent_run_id.is_none());

    let child_run = silent_task.child_run_id.clone().unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: silent_task.child_thread_id.clone(),
        run_id: child_run,
        native_turn_id: None,
        summary: Some("quiet result".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // No notification mailbox entry should be created for Silent tasks.
    let pending = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_notifications(db.connection(), &parent_id).unwrap()
    };
    assert!(pending.is_empty(), "silent delegated task must not wake parent");

    let settled = orch
        .get_delegated_task(&silent_task.task_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled.work_state, DelegatedTaskWorkState::ResultAvailable);
    assert_eq!(settled.summary.as_deref(), Some("quiet result"));

    // Reading via mark_delegated_task_delivered_by stamps observed_by_parent_run_id.
    let observed = orch
        .mark_delegated_task_delivered_by(&silent_task.task_id, Some(&parent_run))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(observed.work_state, DelegatedTaskWorkState::Completed);
    assert_eq!(observed.observed_by_parent_run_id, Some(parent_run));
}

#[test]
fn database_init_adds_phase2_columns_to_existing_schema() {
    let dir = std::env::temp_dir().join(format!(
        "cgear-phase2-upgrade-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("legacy.db");

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE runs (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL,
                provider_instance_id TEXT NOT NULL,
                model_selection_json TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                created_by TEXT NOT NULL,
                creation_source TEXT NOT NULL,
                parent_run_id TEXT,
                delegated_task_id TEXT,
                requested_at TEXT NOT NULL,
                started_at TEXT,
                completed_at TEXT,
                error TEXT,
                attachments_json TEXT,
                usage_json TEXT
            );
            CREATE TABLE delegated_tasks (
                task_id TEXT PRIMARY KEY,
                parent_thread_id TEXT NOT NULL,
                parent_run_id TEXT NOT NULL,
                child_thread_id TEXT NOT NULL,
                child_run_id TEXT,
                title TEXT NOT NULL,
                role TEXT,
                model_selection_json TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                work_state TEXT NOT NULL,
                status TEXT NOT NULL,
                summary TEXT,
                has_pending_question INTEGER NOT NULL DEFAULT 0,
                has_pending_approval INTEGER NOT NULL DEFAULT 0,
                client_request_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE TABLE scheduled_tasks (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                thread_id TEXT,
                name TEXT NOT NULL,
                cron_expression TEXT,
                run_at TEXT,
                prompt TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                last_run_at TEXT,
                next_run_at TEXT,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .unwrap();
    }

    let db = Database::open(&db_path).expect("upgrade legacy db");
    let has_col = |table: &str, col: &str| -> bool {
        let mut stmt = db
            .connection()
            .prepare(&format!("PRAGMA table_info({table})"))
            .unwrap();
        stmt.query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .any(|name| name.unwrap() == col)
    };
    assert!(has_col("runs", "queue_order"));
    assert!(has_col("delegated_tasks", "wake_policy"));
    assert!(has_col("delegated_tasks", "observed_by_parent_run_id"));
    assert!(has_col("scheduled_tasks", "thread_strategy"));
    assert!(has_col("scheduled_tasks", "model_selection_json"));
    assert!(has_col("scheduled_tasks", "runtime_mode"));
    assert!(has_col("scheduled_tasks", "workspace_mode"));

    let _ = std::fs::remove_dir_all(&dir);
}
