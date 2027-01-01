use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskWorkState,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderEvent, ProviderInstanceId,
    ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderOptionSelection, ProviderOptionValue,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode, RuntimePolicyEnforcement,
    RuntimeRequest, RuntimeRequestKind, RequestId, RequestStatus,
    ServerSettings, SessionId, ThreadId, ThreadStatus, ThreadStreamMessage, TokenUsage, TurnItem,
    TurnItemId,
};
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, INITIAL_THREAD_HISTORY_POLICY,
    OLDER_THREAD_HISTORY_POLICY, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderContinuationIdentity, ProviderRegistry, ProviderSessionTransition,
    ProviderSessionTransitionInput, ProviderSessionTransitionState, SettingsStore,
    ThreadHistoryPagePolicy, decide_session_transition, model_selections_equal,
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
        runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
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
struct Recorder {
    started_prompts: Vec<(RunId, String)>,
    started_models: Vec<(RunId, ModelSelection)>,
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

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        self.recorder.lock().unwrap().open_calls.push((
            input.session_id,
            input.model_selection.model,
            input.native_thread_id.clone(),
        ));
        *self.event_tx.lock().unwrap() = Some(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(input
            .native_thread_id
            .unwrap_or_else(|| format!("native_{}", self.instance_id))))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let (auto_settle, usage) = {
            let mut rec = self.recorder.lock().unwrap();
            rec.started_prompts
                .push((input.run_id.clone(), input.message.text.clone()));
            rec.started_models
                .push((input.run_id.clone(), input.model_selection.clone()));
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
            title: "Queue History & Compaction".to_owned(),
            workspace_root: "/tmp/queue-history".to_owned(),
            default_model_selection: Some(model_selection(provider, model)),
        })
        .await
        .unwrap();
    assert_eq!(r1.status, CommandReceiptStatus::Accepted);

    let r2 = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Main thread".to_owned(),
            model_selection: model_selection(provider, model),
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
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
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
    let sel_m1 = model_selection("a", "m1");
    let sel_m2 = model_selection("a", "m2");
    let sel_m1_high = ModelSelection {
        instance_id: prov_a.clone(),
        model: "m1".to_owned(),
        options: vec![ProviderOptionSelection {
            id: "thinking".to_owned(),
            value: ProviderOptionValue::String("high".to_owned()),
        }],
    };
    let sel_m1_low = ModelSelection {
        instance_id: prov_a.clone(),
        model: "m1".to_owned(),
        options: vec![ProviderOptionSelection {
            id: "thinking".to_owned(),
            value: ProviderOptionValue::String("low".to_owned()),
        }],
    };
    let sel_m1_reordered = ModelSelection {
        instance_id: prov_a.clone(),
        model: "m1".to_owned(),
        options: vec![
            ProviderOptionSelection {
                id: "verbose".to_owned(),
                value: ProviderOptionValue::Bool(true),
            },
            ProviderOptionSelection {
                id: "thinking".to_owned(),
                value: ProviderOptionValue::String("high".to_owned()),
            },
        ],
    };
    let sel_m1_ordered = ModelSelection {
        instance_id: prov_a.clone(),
        model: "m1".to_owned(),
        options: vec![
            ProviderOptionSelection {
                id: "thinking".to_owned(),
                value: ProviderOptionValue::String("high".to_owned()),
            },
            ProviderOptionSelection {
                id: "verbose".to_owned(),
                value: ProviderOptionValue::Bool(true),
            },
        ],
    };
    let sel_b_m1 = model_selection("b", "m1");
    let id_a = ProviderContinuationIdentity::new(ProviderDriverKind::Pi, "a");
    let id_b = ProviderContinuationIdentity::new(ProviderDriverKind::Pi, "b");
    let id_a_alt = ProviderContinuationIdentity::new(ProviderDriverKind::Pi, "a-alt");

    assert!(model_selections_equal(&sel_m1_ordered, &sel_m1_reordered));
    assert!(!model_selections_equal(&sel_m1_high, &sel_m1_low));

    // Target unavailable -> Reject.
    assert!(matches!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: false,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::Reject { .. }
    ));

    // No current session -> CreateWithHandoff.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: None,
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::CreateWithHandoff
    );

    // Everything matches (including option order-insensitivity) -> Reuse.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_ordered,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_reordered,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: false,
        }),
        ProviderSessionTransition::Reuse
    );

    // Model switch allowed in session -> SwitchModelInSession.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m2,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::SwitchModelInSession
    );

    // Option-level ModelSelection diff (thinking high -> low) -> SwitchModelInSession / RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_high,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_low,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::SwitchModelInSession
    );
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_high,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1_low,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: false,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Model switch NOT allowed in session -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m2,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: false,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Same continuation_identity, different instance_id -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_b_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Runtime mode changed -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::ApprovalRequired,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Cwd changed -> RestartAndResume.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo-a"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo-b"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::RestartAndResume
    );

    // Continuation identity mismatch -> CreateWithHandoff.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a.clone(),
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a_alt,
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::CreateWithHandoff
    );

    // Driver mismatch -> CreateWithHandoff.
    assert_eq!(
        decide_session_transition(&ProviderSessionTransitionInput {
            current: Some(ProviderSessionTransitionState {
                driver: ProviderDriverKind::Pi,
                continuation_identity: id_a,
                model_selection: &sel_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            }),
            target: ProviderSessionTransitionState {
                driver: ProviderDriverKind::Codex,
                continuation_identity: id_b,
                model_selection: &sel_b_m1,
                runtime_mode: RuntimeMode::FullAccess,
                cwd: Some("/repo"),
            },
            target_available: true,
            supports_model_switch_in_session: true,
        }),
        ProviderSessionTransition::CreateWithHandoff
    );
    let _ = (prov_a, prov_b);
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
            model_selection: None,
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
            model_selection: None,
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
            model_selection: None,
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

    // A text-only steer must never silently discard a queued attachment.
    let blocked = orch.dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: q2.clone(),
    }).await.unwrap();
    assert_eq!(blocked.status, CommandReceiptStatus::Rejected);
    let preserved = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let waiting = preserved.runs.iter().find(|r| r.id == q2).unwrap();
    assert_eq!(waiting.status, RunStatus::Queued);
    assert_eq!(waiting.attachments, q2_run.attachments);
    let cleared = orch.dispatch(OrchestrationCommand::RunEditQueued {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: q2.clone(),
        text: "queued two final".to_owned(),
        attachments: Some(vec![]),
        model_selection: None,
    }).await.unwrap();
    assert_eq!(cleared.status, CommandReceiptStatus::Accepted);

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
                    follows_thread_selection: false,
                    fresh_context: false,
                    output_schema: None,
                    structured_output: None,
                    delegation_grant: None,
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

    let initial_limit = INITIAL_THREAD_HISTORY_POLICY.max_items;
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.items.len(), initial_limit);
    assert!(detail.has_earlier_items);
    assert_eq!(detail.total_item_count, total);
    let expected_first = format!("item_{:04}", total - initial_limit);
    assert_eq!(
        detail.earliest_loaded_item_id.as_ref().map(|id| id.as_str()),
        Some(expected_first.as_str())
    );

    // Fetch the remaining items before `earliest_loaded_item_id`.
    let page2 = orch
        .get_thread_items_page(&thread_id, Some(&expected_first), 200)
        .unwrap()
        .unwrap();
    assert_eq!(page2.items.len(), total - initial_limit);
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
                &format!("note {}", total - initial_limit - 1)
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
            context_tokens: None,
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
            workspace_backend: None,
            side_chat: false,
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
            source_run_id: None,
            source_item_id: None,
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
            source_run_id: None,
            source_item_id: None,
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

#[tokio::test]
async fn queue_hold_resume_and_start_specific_queued_run() {
    let orch = make_orchestrator();
    let project_id = ProjectId::new("p_qhold");
    let thread_id = ThreadId::new("t_qhold");

    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "Queue Hold Project".to_owned(),
        workspace_root: "/tmp/qhold".to_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        project_id: Some(project_id),
        title: "Queue Hold Thread".to_owned(),
        model_selection: model_selection("pi", "model-a"),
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

    let run1 = RunId::new("r1");
    let run2 = RunId::new("r2");
    let run3 = RunId::new("r3");

    for (rid, text) in [(&run1, "first"), (&run2, "second"), (&run3, "third")] {
        let receipt = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: rid.clone(),
                text: text.to_owned(),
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
    }

    // Interrupt with hold_queue = true while run2 and run3 are queued.
    let int_receipt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run1.clone()),
            reason: Some("pause queue".to_owned()),
            hold_queue: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(int_receipt.status, CommandReceiptStatus::Accepted);

    let after_interrupt = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(after_interrupt.queue_held, "queue_held must be persisted true");
    assert_eq!(after_interrupt.active_run_id, None);

    // Even if a TurnSettled arrives for an active run while queue_held is true, do not auto-drain.
    let run4 = RunId::new("r4");
    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: run4.clone(),
        text: "ad-hoc".to_owned(),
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
        run_id: run4.clone(),
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let after_settle = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(after_settle.queue_held, "queue_held should remain true after TurnSettled");
    assert_eq!(after_settle.active_run_id, None, "queued runs must not auto-drain while held");
    assert_eq!(after_settle.status, ThreadStatus::Idle);

    // Start run3 out-of-order while idle -> clears queue_held and activates run3 specifically.
    let start_receipt = orch
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run3.clone(),
        })
        .await
        .unwrap();
    assert_eq!(start_receipt.status, CommandReceiptStatus::Accepted);

    let after_start = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(!after_start.queue_held, "RunStartQueued must clear queue_held");
    assert_eq!(after_start.active_run_id.as_ref(), Some(&run3));
    assert_eq!(after_start.status, ThreadStatus::Running);

    // Reject RunStartQueued while thread is busy.
    let busy_reject = orch
        .dispatch(OrchestrationCommand::RunStartQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run2.clone(),
        })
        .await
        .unwrap();
    assert_eq!(busy_reject.status, CommandReceiptStatus::Rejected);

    // Interrupt run3 with default hold_queue (None) while run2 is queued -> auto-holds queue.
    let auto_hold_receipt = orch
        .dispatch(OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: Some(run3.clone()),
            reason: None,
            hold_queue: None,
        })
        .await
        .unwrap();
    assert_eq!(auto_hold_receipt.status, CommandReceiptStatus::Accepted);
    let after_auto_hold = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(after_auto_hold.queue_held, "interrupting active run with queued follow-ups must auto-hold");

    // QueueResume clears queue_held and starts the remaining queued run (run2).
    let resume_receipt = orch
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(resume_receipt.status, CommandReceiptStatus::Accepted);

    let after_resume = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(!after_resume.queue_held, "QueueResume must clear queue_held");
    assert_eq!(after_resume.active_run_id.as_ref(), Some(&run2));
    assert_eq!(after_resume.status, ThreadStatus::Running);
}

#[tokio::test]
async fn list_turn_items_with_policy_enforces_user_turn_and_byte_budgets() {
    let orch = make_orchestrator();
    let project_id = ProjectId::new("p_hist");
    let thread_id = ThreadId::new("t_hist");

    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "History Policy Project".to_owned(),
        workspace_root: "/tmp/hist".to_owned(),
        default_model_selection: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        project_id: Some(project_id),
        title: "History Policy Thread".to_owned(),
        model_selection: model_selection("pi", "model-a"),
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

    // Insert 15 user turns (each with user + assistant message = 30 items).
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for turn in 1..=15 {
                let ts = format!("2026-12-23T00:{turn:02}:00.000Z");
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::new(format!("u_{turn:02}")),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        notification: None,
                        sender_thread_id: None,
                        text: format!("user prompt {turn}"),
                        attachments: Vec::new(),
                        created_at: IsoDateTime::new(&ts),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::AssistantMessage {
                        id: TurnItemId::new(format!("a_{turn:02}")),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        text: format!("assistant reply {turn}"),
                        streaming: false,
                        created_at: IsoDateTime::new(&ts),
                        updated_at: IsoDateTime::new(&ts),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.total_item_count, 30);
    assert!(detail.has_earlier_items);
    assert_eq!(
        detail.items.len(),
        INITIAL_THREAD_HISTORY_POLICY.max_user_turns * 2
    );
    assert_eq!(
        detail.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
        Some("u_12")
    );

    let older_page = orch
        .get_thread_items_page_with_policy(
            &thread_id,
            detail.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
            OLDER_THREAD_HISTORY_POLICY,
        )
        .unwrap()
        .unwrap();
    assert_eq!(older_page.user_turn_count, 11);
    assert_eq!(older_page.items.len(), 22);
    assert!(!older_page.has_earlier_items);
    assert!(older_page.encoded_bytes > 0);

    // Byte-budget enforcement on a 2-turn thread with large payloads.
    let big_thread_id = ThreadId::new("t_hist_big");
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: big_thread_id.clone(),
        project_id: Some(ProjectId::new("p_hist")),
        title: "Big Payload Thread".to_owned(),
        model_selection: model_selection("pi", "model-a"),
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
    {
        let mut db = orch.db().lock().unwrap();
        let big = "x".repeat(4_000);
        db.transaction(|tx| -> anyhow::Result<()> {
            for turn in 1..=2 {
                let ts = format!("2026-12-23T01:{turn:02}:00.000Z");
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::new(format!("bu_{turn}")),
                        thread_id: big_thread_id.clone(),
                        run_id: None,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        notification: None,
                        sender_thread_id: None,
                        text: big.clone(),
                        attachments: Vec::new(),
                        created_at: IsoDateTime::new(&ts),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::AssistantMessage {
                        id: TurnItemId::new(format!("ba_{turn}")),
                        thread_id: big_thread_id.clone(),
                        run_id: None,
                        text: big.clone(),
                        streaming: false,
                        created_at: IsoDateTime::new(&ts),
                        updated_at: IsoDateTime::new(&ts),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    let tight_policy = ThreadHistoryPagePolicy {
        max_user_turns: 10,
        max_items: 75,
        max_turn_items: 500,
        max_encoded_bytes: 5_000,
        max_raw_turns: 150,
        trim_unmatched_turn: true,
    };
    let byte_page = orch
        .get_thread_items_page_with_policy(&big_thread_id, None, tight_policy)
        .unwrap()
        .unwrap();
    assert_eq!(byte_page.items.len(), 1, "byte budget must stop after 1 large item");
    assert!(byte_page.has_earlier_items);
    assert!(byte_page.encoded_bytes > 4_000);

    // Even if a single item exceeds max_encoded_bytes, at least 1 item is always returned.
    let tiny_policy = ThreadHistoryPagePolicy {
        max_user_turns: 10,
        max_items: 75,
        max_turn_items: 500,
        max_encoded_bytes: 64,
        max_raw_turns: 150,
        trim_unmatched_turn: true,
    };
    let single_page = orch
        .get_thread_items_page_with_policy(&big_thread_id, None, tiny_policy)
        .unwrap()
        .unwrap();
    assert_eq!(single_page.items.len(), 1);
    assert!(single_page.has_earlier_items);
}

#[tokio::test]
async fn thread_merge_fork_source_point_slices_and_rejects_invalid() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let fork_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some("Sliceable Fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .unwrap();
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    let run1 = send_msg(&orch, &fork_id, "step 1", false).await;
    let item1 = TurnItemId::new("slice_a1");
    let item2 = TurnItemId::new("slice_a2");
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::AssistantMessage {
                    id: item1.clone(),
                    thread_id: fork_id.clone(),
                    run_id: Some(run1.clone()),
                    text: "early finding alpha".to_owned(),
                    streaming: false,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: fork_id.clone(),
        run_id: run1.clone(),
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let run2 = send_msg(&orch, &fork_id, "step 2", false).await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::AssistantMessage {
                    id: item2.clone(),
                    thread_id: fork_id.clone(),
                    run_id: Some(run2.clone()),
                    text: "later finding beta".to_owned(),
                    streaming: false,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: fork_id.clone(),
        run_id: run2.clone(),
        native_turn_id: None,
        summary: None,
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Slice by source_run_id = run1: should include alpha and exclude beta.
    let by_run = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: Some(parent_id.clone()),
            summary: None,
            source_run_id: Some(run1.clone()),
            source_item_id: None,
        })
        .await
        .unwrap();
    assert_eq!(by_run.status, CommandReceiptStatus::Accepted);
    let parent_detail = orch.get_thread_detail(&parent_id).unwrap().unwrap();
    let run_note = parent_detail
        .items
        .iter()
        .rev()
        .find_map(|item| match item {
            TurnItem::SystemNote { message, .. } if message.contains(run1.as_str()) => {
                Some(message.as_str())
            }
            _ => None,
        })
        .expect("merge note should record source_run_id");
    assert!(run_note.contains("early finding alpha"));
    assert!(!run_note.contains("later finding beta"));

    // Slice by source_item_id = item1: should include alpha and exclude beta.
    let by_item = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: Some(parent_id.clone()),
            summary: None,
            source_run_id: None,
            source_item_id: Some(item1.clone()),
        })
        .await
        .unwrap();
    assert_eq!(by_item.status, CommandReceiptStatus::Accepted);
    let parent_detail = orch.get_thread_detail(&parent_id).unwrap().unwrap();
    let item_note = parent_detail
        .items
        .iter()
        .rev()
        .find_map(|item| match item {
            TurnItem::SystemNote { message, .. } if message.contains(item1.as_str()) => {
                Some(message.as_str())
            }
            _ => None,
        })
        .expect("merge note should record source_item_id");
    assert!(item_note.contains("early finding alpha"));
    assert!(!item_note.contains("later finding beta"));

    // Invalid source_run_id and source_item_id must be rejected.
    let bad_run = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: Some(parent_id.clone()),
            summary: None,
            source_run_id: Some(RunId::new("run_missing")),
            source_item_id: None,
        })
        .await
        .unwrap();
    assert_eq!(bad_run.status, CommandReceiptStatus::Rejected);

    let bad_item = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id,
            target_thread_id: Some(parent_id),
            summary: None,
            source_run_id: None,
            source_item_id: Some(TurnItemId::new("item_missing")),
        })
        .await
        .unwrap();
    assert_eq!(bad_item.status, CommandReceiptStatus::Rejected);
}

#[tokio::test]
async fn delegated_wake_policy_settled_only_mutation_and_dispose() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let parent_run = send_msg(&orch, &parent_id, "parent busy", false).await;

    // Task 1: SettledOnly completes while parent is busy -> no wake queued.
    let (busy_task, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_id.clone(),
            parent_run_id: parent_run.clone(),
            title: "SettledOnly Busy".to_owned(),
            task: "do work".to_owned(),
            role: None,
            model_selection: model_selection("mock", "m1"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::SettledOnly,
        })
        .await
        .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: busy_task.child_thread_id.clone(),
        run_id: busy_task.child_run_id.clone().unwrap(),
        native_turn_id: None,
        summary: Some("busy child result".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let pending_while_busy = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_notifications(db.connection(), &parent_id).unwrap()
    };
    assert!(
        pending_while_busy.is_empty(),
        "SettledOnly must not queue wake while parent is running"
    );
    let busy_loaded = orch.get_delegated_task(&busy_task.task_id).unwrap().unwrap();
    assert_eq!(busy_loaded.work_state, DelegatedTaskWorkState::ResultAvailable);

    // Dispose notification stamps notification_disposed_at and transitions to Completed.
    let dispose_r = orch
        .dispose_delegated_task_notification(parent_id.clone(), busy_task.task_id.clone())
        .await
        .unwrap();
    assert_eq!(dispose_r.status, CommandReceiptStatus::Accepted);
    let disposed = orch.get_delegated_task(&busy_task.task_id).unwrap().unwrap();
    assert!(disposed.notification_disposed_at.is_some());
    assert_eq!(disposed.work_state, DelegatedTaskWorkState::Completed);

    // Settle parent so it is now idle.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: parent_id.clone(),
        run_id: parent_run.clone(),
        native_turn_id: None,
        summary: Some("parent done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Task 2: Created Silent, mutated to SettledOnly, completes while parent is idle -> wake IS queued.
    let (mut_task, _) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_id.clone(),
            parent_run_id: parent_run,
            title: "Mutated SettledOnly".to_owned(),
            task: "do work 2".to_owned(),
            role: None,
            model_selection: model_selection("mock", "m1"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::Silent,
        })
        .await
        .unwrap();
    let update_r = orch
        .update_delegated_task_wake_policy(
            parent_id.clone(),
            mut_task.task_id.clone(),
            DelegatedWakePolicy::SettledOnly,
        )
        .await
        .unwrap();
    assert_eq!(update_r.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_delegated_task(&mut_task.task_id)
            .unwrap()
            .unwrap()
            .wake_policy,
        DelegatedWakePolicy::SettledOnly
    );

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: mut_task.child_thread_id.clone(),
        run_id: mut_task.child_run_id.clone().unwrap(),
        native_turn_id: None,
        summary: Some("idle child result".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let pending_when_idle = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_notifications(db.connection(), &parent_id).unwrap()
    };
    assert_eq!(
        pending_when_idle.len(),
        1,
        "SettledOnly must queue wake when parent is idle"
    );
}

#[tokio::test]
async fn maybe_idle_compact_honors_idle_window_and_pending_requests() {
    let orch = make_orchestrator();
    {
        let db = orch.db().lock().unwrap();
        SettingsStore::save_server_settings(
            db.connection(),
            &ServerSettings {
                auto_compact_threshold_tokens: Some(1_000),
                auto_compact_idle_minutes: Some(15),
                ..Default::default()
            },
        )
        .unwrap();
    }

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let run1 = send_msg(&orch, &thread_id, "heavy context", false).await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run1.clone(),
        native_turn_id: Some("native_idle_1".to_owned()),
        summary: Some("done".to_owned()),
        usage: Some(TokenUsage {
            input_tokens: 900,
            output_tokens: 300,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 1_200,
            context_tokens: None,
        }),
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Fresh run must NOT be compacted immediately when idle window is set.
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        detail.thread.active_provider_thread_id.is_none(),
        "native_turn_id must not pollute active_provider_thread_id"
    );
    assert!(
        !detail.items.iter().any(|i| matches!(
            i,
            TurnItem::SystemNote { message, .. } if message.starts_with("Context compacted")
        )),
        "fresh run must not have a compaction note yet"
    );

    // Backdate completed_at by 20 minutes, but add a pending runtime_request -> must skip!
    let old_ts = IsoDateTime::new("2020-01-01T00:00:00.000Z");
    let req_id = RequestId::generate();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runs SET completed_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), run1.as_str()],
            )?;
            ProjectionStore::upsert_runtime_request(
                tx,
                &RuntimeRequest {
                    id: req_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: Some(run1.clone()),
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
                    created_at: old_ts.clone(),
                    resolved_at: None,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(
        orch.maybe_idle_compact().await.unwrap(),
        0,
        "must skip threads with pending runtime_requests"
    );

    // Resolve the pending request -> now idle window elapsed & clean -> compacts exactly once.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE runtime_requests SET status = 'approved', resolved_at = ?1 WHERE id = ?2",
                rusqlite::params![old_ts.as_str(), req_id.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 1);
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail.thread.active_provider_thread_id.is_none());
    assert!(detail.items.iter().any(|i| matches!(
        i,
        TurnItem::SystemNote { message, .. } if message.starts_with("Context compacted")
    )));
    // Second call must NOT double-compact.
    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 0);
}

#[tokio::test]
async fn provider_session_persists_model_selection_and_cwd_for_resume() {
    let orch = make_orchestrator();
    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let session_id = cgear_contracts::SessionId::generate();
    let now = IsoDateTime::now();
    let mut initial_model = model_selection("mock", "m1");
    initial_model
        .options
        .push(cgear_contracts::ProviderOptionSelection {
            id: "effort".to_owned(),
            value: cgear_contracts::ProviderOptionValue::String("low".to_owned()),
        });

    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_provider_session(
                tx,
                &cgear_core::ProviderSessionRecord {
                    session_id: session_id.clone(),
                    thread_id: thread_id.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("mock"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: Some("native_1".to_owned()),
                    status: "ready".to_owned(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(initial_model.clone()),
                    cwd: Some("/tmp/repo-a".to_owned()),
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    closed_at: None,
                },
            )
        })
        .unwrap();
    }

    let loaded = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session stored")
    };
    assert_eq!(loaded.model_selection.as_ref(), Some(&initial_model));
    assert_eq!(loaded.cwd.as_deref(), Some("/tmp/repo-a"));

    // Updating model in session persists new options cleanly.
    let mut updated_model = model_selection("mock", "m1");
    updated_model
        .options
        .push(cgear_contracts::ProviderOptionSelection {
            id: "effort".to_owned(),
            value: cgear_contracts::ProviderOptionValue::String("high".to_owned()),
        });
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::update_provider_session_model(tx, &session_id, &updated_model)
        })
        .unwrap();
    }
    let reloaded = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_latest_provider_session(db.connection(), &thread_id)
            .unwrap()
            .expect("session reloaded")
    };
    assert_eq!(reloaded.model_selection.as_ref(), Some(&updated_model));
    assert_eq!(reloaded.cwd.as_deref(), Some("/tmp/repo-a"));
}

#[tokio::test]
async fn fork_merge_source_run_excludes_out_of_order_higher_ordinal_runs() {
    let orch = make_orchestrator();
    let (_project_id, parent_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let fork_id = ThreadId::generate();
    let r = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: parent_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some("Out-of-order Fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .unwrap();
    assert_eq!(r.status, CommandReceiptStatus::Accepted);

    let run1 = RunId::generate();
    let run2 = RunId::generate();
    let now = IsoDateTime::now();
    // Simulate run2 (ordinal 2) executing BEFORE run1 (ordinal 1) due to queue reordering!
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for (rid, ord) in [(&run1, 1u64), (&run2, 2u64)] {
                ProjectionStore::upsert_run(
                    tx,
                    &cgear_contracts::RunRecord {
                        id: rid.clone(),
                        thread_id: fork_id.clone(),
                        ordinal: ord,
                        status: RunStatus::Completed,
                        provider_instance_id: ProviderInstanceId::new("mock"),
                        model_selection: model_selection("mock", "m1"),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        parent_run_id: None,
                        delegated_task_id: None,
                        requested_at: now.clone(),
                        started_at: Some(now.clone()),
                        completed_at: Some(now.clone()),
                        error: None,
                        attachments: Vec::new(),
                        usage: None,
                        queue_order: None,
                        follows_thread_selection: false,
                        fresh_context: false,
                        output_schema: None,
                        structured_output: None,
                        delegation_grant: None,
                    },
                )?;
            }
            // run2's answer was inserted earlier in timeline order than run1's answer.
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::AssistantMessage {
                    id: TurnItemId::new("asst_run2"),
                    thread_id: fork_id.clone(),
                    run_id: Some(run2.clone()),
                    text: "HIGHER ORDINAL RUN2 LEAK".to_owned(),
                    streaming: false,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::AssistantMessage {
                    id: TurnItemId::new("asst_run1"),
                    thread_id: fork_id.clone(),
                    run_id: Some(run1.clone()),
                    text: "TARGET RUN1 ANSWER".to_owned(),
                    streaming: false,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            )?;
            Ok(())
        })
        .unwrap();
    }

    let merge = orch
        .dispatch(OrchestrationCommand::ThreadMergeFork {
            command_id: CommandId::generate(),
            fork_thread_id: fork_id.clone(),
            target_thread_id: Some(parent_id.clone()),
            summary: None,
            source_run_id: Some(run1.clone()),
            source_item_id: None,
        })
        .await
        .unwrap();
    assert_eq!(merge.status, CommandReceiptStatus::Accepted);

    let parent_detail = orch.get_thread_detail(&parent_id).unwrap().unwrap();
    let note_text = parent_detail
        .items
        .iter()
        .find_map(|i| match i {
            TurnItem::SystemNote { message, .. } if message.contains("Merged fork") => {
                Some(message.clone())
            }
            _ => None,
        })
        .expect("merge note");
    assert!(note_text.contains("TARGET RUN1 ANSWER"));
    assert!(
        !note_text.contains("HIGHER ORDINAL RUN2 LEAK"),
        "merge note leaked out-of-order higher-ordinal run: {note_text}"
    );
}

#[tokio::test]
async fn cold_open_long_turn_retains_opening_user_message_and_jump_loads_deep_item() {
    let orch = make_orchestrator();
    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let now = IsoDateTime::now();

    // Insert 1 opening UserMessage followed by 100 SystemNote items (> max_items=40, < max_turn_items=120).
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::UserMessage {
                    id: TurnItemId::new("u_opening"),
                    thread_id: thread_id.clone(),
                    run_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    notification: None,
                    sender_thread_id: None,
                    text: "opening prompt of long turn".to_owned(),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                },
            )?;
            for i in 0..100 {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::SystemNote {
                        id: TurnItemId::new(format!("work_{i:03}")),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        message: format!("step {i}"),
                        level: cgear_contracts::SystemNoteLevel::Info,
                        created_at: now.clone(),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }

    // Cold open MUST retain the opening UserMessage (101 items total) instead of chopping at 40.
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.items.len(), 101);
    assert!(!detail.has_earlier_items);
    assert!(matches!(
        &detail.items[0],
        TurnItem::UserMessage { id, .. } if id.as_str() == "u_opening"
    ));

    // Jump-loading across >500 items reaches an early item in a single page.
    let (_p2, deep_thread) = setup_project_and_thread(&orch, "mock", "m1").await;
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for i in 0..600 {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::SystemNote {
                        id: TurnItemId::new(format!("deep_{i:04}")),
                        thread_id: deep_thread.clone(),
                        run_id: None,
                        message: format!("deep note {i}"),
                        level: cgear_contracts::SystemNoteLevel::Info,
                        created_at: now.clone(),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    }
    let deep_detail = orch.get_thread_detail(&deep_thread).unwrap().unwrap();
    assert!(deep_detail.has_earlier_items);
    let cursor = deep_detail
        .earliest_loaded_item_id
        .as_ref()
        .map(|id| id.as_str());
    let jumped = orch
        .get_thread_items_until(&deep_thread, cursor, "deep_0005")
        .unwrap()
        .unwrap();
    assert!(
        jumped
            .items
            .iter()
            .any(|it| matches!(it, TurnItem::SystemNote { id, .. } if id.as_str() == "deep_0005")),
        "expected deep_0005 in jump page"
    );
    assert!(jumped.has_earlier_items, "items 0..4 still remain earlier");

    // When an unmatched turn is truncated to `max_items`, `encoded_bytes` must equal
    // the exact sum of the retained items' serialized byte lengths.
    let mut tight_policy = INITIAL_THREAD_HISTORY_POLICY;
    tight_policy.max_items = 5;
    tight_policy.max_turn_items = 20;
    tight_policy.trim_unmatched_turn = true;
    let truncated_page = orch
        .get_thread_items_page_with_policy(&deep_thread, None, tight_policy)
        .unwrap()
        .unwrap();
    assert_eq!(truncated_page.items.len(), 5);
    let actual_bytes: usize = truncated_page
        .items
        .iter()
        .map(|it| serde_json::to_string(it).unwrap().len())
        .sum();
    assert_eq!(truncated_page.encoded_bytes, actual_bytes);
}

#[tokio::test]
async fn queued_run_without_explicit_model_follows_thread_update_across_reopen() {
    let dir = std::env::temp_dir().join(format!(
        "cgear-queue-follows-{}",
        uuid::Uuid::new_v4()
    ));
    let db_path = dir.join("cgear.db");

    let (project_id, thread_id, active_run, queued_run, m2) = {
        let db = Database::open(&db_path).expect("open disk db");
        let orch = Orchestrator::new(db, OrchestratorConfig::default());
        let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
        let registry = ProviderRegistry::new();
        registry.register(adapter.clone(), "Mock", true);
        let worker = EffectWorker::start(orch.clone(), registry);

        let (project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
        let active_run = send_msg(&orch, &thread_id, "first active", false).await;
        wait_until(Duration::from_secs(3), || {
            orch.get_thread_detail(&thread_id)
                .unwrap()
                .unwrap()
                .runs
                .iter()
                .any(|r| r.id == active_run && r.status == RunStatus::Running)
        })
        .await;

        let queued_run = send_msg(&orch, &thread_id, "follow thread model", true).await;
        let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
        let queued = detail.runs.iter().find(|r| r.id == queued_run).unwrap();
        assert!(
            queued.follows_thread_selection,
            "queued message without explicit model must follow thread selection"
        );

        let m2 = ModelSelection {
            instance_id: ProviderInstanceId::new("mock"),
            model: "m2".to_owned(),
            options: vec![ProviderOptionSelection {
                id: "effort".to_owned(),
                value: ProviderOptionValue::String("high".to_owned()),
            }],
        };
        let update_receipt = orch
            .dispatch(OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                title: None,
                pinned: None,
                model_selection: Some(m2.clone()),
                runtime_mode: None,
                interaction_mode: None,
            })
            .await
            .unwrap();
        assert_eq!(update_receipt.status, CommandReceiptStatus::Accepted);

        worker.shutdown().await;
        (project_id, thread_id, active_run, queued_run, m2)
    };

    // Reopen SQLite from disk and verify follows_thread_selection persisted across restart.
    let db = Database::open(&db_path).expect("reopen disk db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let pre = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let pre_q = pre.runs.iter().find(|r| r.id == queued_run).unwrap();
    assert!(
        pre_q.follows_thread_selection,
        "follows_thread_selection must survive SQLite reopen"
    );
    assert_eq!(pre.thread.model_selection, m2);
    assert_eq!(pre.thread.project_id.as_ref(), Some(&project_id));

    // Promote via turn completion: queued run must start with m2 and thread must stay on m2.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: active_run,
        native_turn_id: None,
        summary: Some("active done".to_owned()),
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
            .started_models
            .iter()
            .any(|(rid, _)| rid == &queued_run)
    })
    .await;

    let delivered = adapter
        .recorder
        .lock()
        .unwrap()
        .started_models
        .iter()
        .find(|(rid, _)| rid == &queued_run)
        .map(|(_, sel)| sel.clone())
        .unwrap();
    assert_eq!(delivered, m2);

    let after = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(after.thread.model_selection, m2);
    assert_eq!(
        after.runs.iter().find(|r| r.id == queued_run).unwrap().model_selection,
        m2
    );

    // Also verify QueueResume resolves follows_thread_selection after another ThreadUpdate.
    let m3 = model_selection("mock", "m3");
    let hold_run = send_msg(&orch, &thread_id, "resume follows m3", true).await;
    orch.dispatch(OrchestrationCommand::RunInterrupt {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: Some(queued_run.clone()),
        reason: Some("hold for resume test".to_owned()),
        hold_queue: Some(true),
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(m3.clone()),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();
    orch.dispatch(OrchestrationCommand::QueueResume {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
    })
    .await
    .unwrap();
    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .started_models
            .iter()
            .any(|(rid, _)| rid == &hold_run)
    })
    .await;
    let resumed_model = adapter
        .recorder
        .lock()
        .unwrap()
        .started_models
        .iter()
        .find(|(rid, _)| rid == &hold_run)
        .map(|(_, sel)| sel.clone())
        .unwrap();
    assert_eq!(resumed_model, m3);

    worker.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn queued_run_with_explicit_model_stays_pinned_after_thread_update() {
    let orch = make_orchestrator();
    let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let active_run = send_msg(&orch, &thread_id, "active m1", false).await;
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == active_run && r.status == RunStatus::Running)
    })
    .await;

    let pinned = model_selection("mock", "m-pinned");
    let queued_run = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
            text: "explicitly pinned".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: Some(pinned.clone()),
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let pre = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        !pre.runs
            .iter()
            .find(|r| r.id == queued_run)
            .unwrap()
            .follows_thread_selection
    );

    // Switch thread selection to a different model before the pinned queued run starts.
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("mock", "m2")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: active_run,
        native_turn_id: None,
        summary: Some("done".to_owned()),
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
            .started_models
            .iter()
            .any(|(rid, _)| rid == &queued_run)
    })
    .await;

    let delivered = adapter
        .recorder
        .lock()
        .unwrap()
        .started_models
        .iter()
        .find(|(rid, _)| rid == &queued_run)
        .map(|(_, sel)| sel.clone())
        .unwrap();
    assert_eq!(delivered, pinned);

    let after = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(after.thread.model_selection, pinned);

    worker.shutdown().await;
}

#[tokio::test]
async fn run_edit_queued_preserves_follow_flag_and_pins_on_explicit_model() {
    let orch = make_orchestrator();
    let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let active_run = send_msg(&orch, &thread_id, "active m1", false).await;
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == active_run && r.status == RunStatus::Running)
    })
    .await;

    let queued_run = send_msg(&orch, &thread_id, "original queued", true).await;

    // Text-only edit preserves follows_thread_selection = true.
    let text_only = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
            text: "edited text only".to_owned(),
            attachments: None,
            model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(text_only.status, CommandReceiptStatus::Accepted);
    let d1 = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(
        d1.runs
            .iter()
            .find(|r| r.id == queued_run)
            .unwrap()
            .follows_thread_selection
    );

    // Explicit model edit pins the queued run without disturbing the active run or thread.
    let edited_model = model_selection("mock", "m-edited");
    let pin_edit = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
            text: "edited with pinned model".to_owned(),
            attachments: None,
            model_selection: Some(edited_model.clone()),
        })
        .await
        .unwrap();
    assert_eq!(pin_edit.status, CommandReceiptStatus::Accepted);
    let d2 = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let q_after_pin = d2.runs.iter().find(|r| r.id == queued_run).unwrap();
    assert!(!q_after_pin.follows_thread_selection);
    assert_eq!(q_after_pin.model_selection, edited_model);
    assert_eq!(d2.thread.model_selection, model_selection("mock", "m1"));
    assert_eq!(
        d2.runs.iter().find(|r| r.id == active_run).unwrap().model_selection,
        model_selection("mock", "m1")
    );
    assert_eq!(
        d2.runs.iter().find(|r| r.id == active_run).unwrap().status,
        RunStatus::Running
    );

    // Subsequent ThreadUpdate must not override the now-pinned queued run.
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("mock", "m3")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: active_run,
        native_turn_id: None,
        summary: Some("active done".to_owned()),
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
            .started_models
            .iter()
            .any(|(rid, _)| rid == &queued_run)
    })
    .await;

    let delivered = adapter
        .recorder
        .lock()
        .unwrap()
        .started_models
        .iter()
        .find(|(rid, _)| rid == &queued_run)
        .map(|(_, sel)| sel.clone())
        .unwrap();
    assert_eq!(delivered, edited_model);

    worker.shutdown().await;
}

#[tokio::test]
async fn run_promote_queued_to_steer_uses_resolved_effective_selection() {
    let orch = make_orchestrator();
    let adapter = Arc::new(RecordingAdapter::new("mock", true, true));
    let registry = ProviderRegistry::new();
    registry.register(adapter.clone(), "Mock", true);
    let worker = EffectWorker::start(orch.clone(), registry);

    let (_project_id, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;
    let active_run = send_msg(&orch, &thread_id, "active m1", false).await;
    wait_until(Duration::from_secs(3), || {
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .runs
            .iter()
            .any(|r| r.id == active_run && r.status == RunStatus::Running)
    })
    .await;

    let queued_run = send_msg(&orch, &thread_id, "steer after switch", true).await;

    // Switching thread selection to m2 causes the following queued run to resolve to m2,
    // which mismatches the active m1 run and must be refused without consuming the queue item.
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("mock", "m2")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();

    let rejected = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
        })
        .await
        .unwrap();
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert!(
        rejected
            .error
            .as_deref()
            .unwrap_or("")
            .contains("m1 -> m2"),
        "expected model mismatch reason, got: {:?}",
        rejected.error
    );
    let still_queued = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        still_queued.runs.iter().find(|r| r.id == queued_run).unwrap().status,
        RunStatus::Queued
    );
    assert!(adapter.recorder.lock().unwrap().steered_texts.is_empty());

    // Switching thread selection back to m1 makes the resolved selection match again.
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(model_selection("mock", "m1")),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();

    let promoted = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run.clone(),
        })
        .await
        .unwrap();
    assert_eq!(promoted.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .steered_texts
            .iter()
            .any(|(rid, text)| rid == &active_run && text == "steer after switch")
    })
    .await;

    // Idle fallback branch: if the active run ended before promotion, the queued run starts
    // directly using the thread's updated model selection instead of reverting to its snapshot.
    let idle_follow = send_msg(&orch, &thread_id, "idle promote follows m2", true).await;
    orch.dispatch(OrchestrationCommand::RunInterrupt {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: Some(active_run),
        reason: Some("stop before promote".to_owned()),
        hold_queue: Some(true),
    })
    .await
    .unwrap();
    let m2 = model_selection("mock", "m2");
    orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: None,
        pinned: None,
        model_selection: Some(m2.clone()),
        runtime_mode: None,
        interaction_mode: None,
    })
    .await
    .unwrap();

    let idle_promoted = orch
        .dispatch(OrchestrationCommand::RunPromoteQueuedToSteer {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: idle_follow.clone(),
        })
        .await
        .unwrap();
    assert_eq!(idle_promoted.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(3), || {
        adapter
            .recorder
            .lock()
            .unwrap()
            .started_models
            .iter()
            .any(|(rid, _)| rid == &idle_follow)
    })
    .await;

    let idle_delivered = adapter
        .recorder
        .lock()
        .unwrap()
        .started_models
        .iter()
        .find(|(rid, _)| rid == &idle_follow)
        .map(|(_, sel)| sel.clone())
        .unwrap();
    assert_eq!(idle_delivered, m2);
    assert_eq!(
        orch.get_thread_detail(&thread_id)
            .unwrap()
            .unwrap()
            .thread
            .model_selection,
        m2
    );

    worker.shutdown().await;
}

#[tokio::test]
async fn idle_compaction_skips_snoozed_settled_and_active_delegated_child_threads() {
    let orch = make_orchestrator();

    let settle_heavy = |thread_id: ThreadId, run_id: RunId| {
        let orch = orch.clone();
        async move {
            orch.ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id,
                run_id,
                native_turn_id: None,
                summary: Some("done".to_owned()),
                usage: Some(TokenUsage {
                    input_tokens: 600,
                    output_tokens: 200,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    total_tokens: 800,
                    context_tokens: None,
                }),
                completed_at: IsoDateTime::now(),
            })
            .await
            .unwrap();
        }
    };

    // 1. Eligible idle thread -> must compact.
    let (project_id, eligible_thread) = setup_project_and_thread(&orch, "mock", "m1").await;
    let r_eligible = send_msg(&orch, &eligible_thread, "eligible context", false).await;
    settle_heavy(eligible_thread.clone(), r_eligible).await;

    let make_thread_in_project = |title: &str| {
        let orch = orch.clone();
        let project_id = project_id.clone();
        let title = title.to_owned();
        async move {
            let tid = ThreadId::generate();
            let receipt = orch
                .dispatch(OrchestrationCommand::ThreadCreate {
                    command_id: CommandId::generate(),
                    thread_id: tid.clone(),
                    project_id: Some(project_id),
                    title,
                    model_selection: model_selection("mock", "m1"),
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
            assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
            tid
        }
    };

    // 2. Snoozed thread -> must skip.
    let snoozed_thread = make_thread_in_project("Snoozed").await;
    let r_snoozed = send_msg(&orch, &snoozed_thread, "snoozed context", false).await;
    settle_heavy(snoozed_thread.clone(), r_snoozed).await;
    let snooze_receipt = orch
        .dispatch(OrchestrationCommand::ThreadSnooze {
            command_id: CommandId::generate(),
            thread_id: snoozed_thread.clone(),
            until: IsoDateTime::new("2099-01-01T00:00:00.000Z"),
        })
        .await
        .unwrap();
    assert_eq!(snooze_receipt.status, CommandReceiptStatus::Accepted);

    // 3. Settled thread -> must skip.
    let settled_thread = make_thread_in_project("Settled").await;
    let r_settled = send_msg(&orch, &settled_thread, "settled context", false).await;
    settle_heavy(settled_thread.clone(), r_settled).await;
    let settle_receipt = orch
        .dispatch(OrchestrationCommand::ThreadSettle {
            command_id: CommandId::generate(),
            thread_id: settled_thread.clone(),
        })
        .await
        .unwrap();
    assert_eq!(settle_receipt.status, CommandReceiptStatus::Accepted);

    // 4. Thread with active silent delegated child -> must skip.
    let delegated_parent = make_thread_in_project("With Active Child").await;
    let r_parent = send_msg(&orch, &delegated_parent, "parent context", false).await;
    settle_heavy(delegated_parent.clone(), r_parent.clone()).await;
    let (_, child_receipt) = orch
        .create_delegated_task(CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: delegated_parent.clone(),
            parent_run_id: r_parent,
            title: "Silent Child".to_owned(),
            task: "Background check".to_owned(),
            role: None,
            model_selection: model_selection("mock", "m1"),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::Silent,
        })
        .await
        .unwrap();
    assert_eq!(child_receipt.status, CommandReceiptStatus::Accepted);

    // Enable auto-compaction now (after turns settled) so only maybe_idle_compact() runs.
    {
        let db = orch.db().lock().unwrap();
        SettingsStore::save_server_settings(
            db.connection(),
            &ServerSettings {
                auto_compact_threshold_tokens: Some(500),
                auto_compact_idle_minutes: None,
                ..Default::default()
            },
        )
        .unwrap();
    }

    assert_eq!(orch.maybe_idle_compact().await.unwrap(), 1);

    let has_compaction_note = |tid: &ThreadId| {
        orch.get_thread_detail(tid)
            .unwrap()
            .unwrap()
            .items
            .iter()
            .any(|i| {
                matches!(
                    i,
                    TurnItem::SystemNote { message, .. } if message.starts_with("Context compacted")
                )
            })
    };
    assert!(has_compaction_note(&eligible_thread), "eligible thread should compact");
    assert!(!has_compaction_note(&snoozed_thread), "snoozed thread must not compact");
    assert!(!has_compaction_note(&settled_thread), "settled thread must not compact");
    assert!(
        !has_compaction_note(&delegated_parent),
        "thread with active delegated child must not compact"
    );
}

#[tokio::test]
async fn queued_user_messages_move_after_inflight_assistant_reply_on_promotion() {
    let orch = make_orchestrator();
    let (_, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;

    let run_a = send_msg(&orch, &thread_id, "User A", true).await;
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let tool_a1 = TurnItemId::generate();
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        item_id: tool_a1.clone(),
        native_item_id: None,
        tool_name: "read_file".to_owned(),
        input: serde_json::json!({ "path": "a.rs" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Queue B and C while Run A is still in-flight (before Run A's final tool call and reply).
    let run_b = send_msg(&orch, &thread_id, "User B", true).await;
    let run_c = send_msg(&orch, &thread_id, "User C", true).await;

    let tool_a2 = TurnItemId::generate();
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        item_id: tool_a2.clone(),
        native_item_id: None,
        tool_name: "edit_file".to_owned(),
        input: serde_json::json!({ "path": "a.rs" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let asst_a = TurnItemId::generate();
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        item_id: asst_a.clone(),
        delta: "Assistant A".to_owned(),
    })
    .await
    .unwrap();

    // Settling Run A promotes Run B: User B must move after Assistant A in SQLite.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        summary: Some("Assistant A".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let after_a = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(after_a.thread.active_run_id, Some(run_b.clone()));
    let summary_after_a: Vec<(&str, Option<&RunId>)> = after_a
        .items
        .iter()
        .map(|item| match item {
            TurnItem::UserMessage { text, run_id, .. } => (text.as_str(), run_id.as_ref()),
            TurnItem::AssistantMessage { text, run_id, .. } => (text.as_str(), run_id.as_ref()),
            TurnItem::ToolCall { tool_name, run_id, .. } => (tool_name.as_str(), run_id.as_ref()),
            other => panic!("unexpected item: {other:?}"),
        })
        .collect();
    let pos_asst_a = summary_after_a
        .iter()
        .position(|(label, _)| *label == "Assistant A")
        .expect("Assistant A present");
    let pos_user_b = summary_after_a
        .iter()
        .position(|(label, _)| *label == "User B")
        .expect("User B present");
    assert!(
        pos_user_b > pos_asst_a,
        "promoted User B must appear after Assistant A, got: {summary_after_a:?}"
    );

    // Run B starts and finishes, promoting Run C.
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_b.clone(),
        native_turn_id: Some("nt_b".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_b.clone(),
        item_id: TurnItemId::generate(),
        delta: "Assistant B".to_owned(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_b.clone(),
        native_turn_id: Some("nt_b".to_owned()),
        summary: Some("Assistant B".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Run C starts and finishes.
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_c.clone(),
        native_turn_id: Some("nt_c".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_c.clone(),
        item_id: TurnItemId::generate(),
        delta: "Assistant C".to_owned(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_c.clone(),
        native_turn_id: Some("nt_c".to_owned()),
        summary: Some("Assistant C".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let extract_labels = |items: &[TurnItem]| -> Vec<String> {
        items
            .iter()
            .map(|item| match item {
                TurnItem::UserMessage { text, .. } => text.clone(),
                TurnItem::AssistantMessage { text, .. } => text.clone(),
                TurnItem::ToolCall { tool_name, .. } => tool_name.clone(),
                other => panic!("unexpected item: {other:?}"),
            })
            .collect()
    };
    let expected = vec![
        "User A",
        "read_file",
        "edit_file",
        "Assistant A",
        "User B",
        "Assistant B",
        "User C",
        "Assistant C",
    ];

    let (all_items, paged_items) = {
        let db = orch.db().lock().unwrap();
        let all = ProjectionStore::list_turn_items(db.connection(), &thread_id).unwrap();
        let paged = ProjectionStore::list_turn_items_with_policy(
            db.connection(),
            &thread_id,
            None,
            INITIAL_THREAD_HISTORY_POLICY,
        )
        .unwrap()
        .items;
        (all, paged)
    };
    assert_eq!(extract_labels(&all_items), expected);
    assert_eq!(extract_labels(&paged_items), expected);
}

#[tokio::test]
async fn queued_user_message_moves_after_failure_on_manual_start() {
    let orch = make_orchestrator();
    let (_, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;

    let run_a = send_msg(&orch, &thread_id, "User A", true).await;
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let run_b = send_msg(&orch, &thread_id, "User B", true).await;
    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        message: "boom".to_owned(),
        code: None,
        retryable: false,
        failed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Wait for Run B to be promoted or start manually if held.
    let detail_after_fail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    if detail_after_fail.thread.active_run_id.is_none() {
        let start_receipt = orch
            .dispatch(OrchestrationCommand::RunStartQueued {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id: run_b.clone(),
            })
            .await
            .unwrap();
        assert_eq!(start_receipt.status, CommandReceiptStatus::Accepted);
    }

    let items = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_turn_items(db.connection(), &thread_id).unwrap()
    };
    let pos_err = items
        .iter()
        .position(|i| matches!(i, TurnItem::Error { message, .. } if message == "boom"))
        .expect("error item present");
    let pos_user_b = items
        .iter()
        .position(|i| matches!(i, TurnItem::UserMessage { text, .. } if text == "User B"))
        .expect("User B present");
    assert!(
        pos_user_b > pos_err,
        "promoted User B must appear after Run A error item, got: {items:?}"
    );
}

#[tokio::test]
async fn promoted_queued_user_message_emits_upsert_after_truncated_snapshot() {
    let orch = make_orchestrator();
    let (_, thread_id) = setup_project_and_thread(&orch, "mock", "m1").await;

    let run_a = send_msg(&orch, &thread_id, "User A", true).await;
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Queue Run B before Run A emits more items than the initial history window.
    let run_b = send_msg(&orch, &thread_id, "User B", true).await;

    for i in 0..125 {
        orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
            thread_id: thread_id.clone(),
            run_id: run_a.clone(),
            item_id: TurnItemId::generate(),
            native_item_id: None,
            tool_name: format!("tool_{i}"),
            input: serde_json::json!({ "i": i }),
            started_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    }
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        item_id: TurnItemId::generate(),
        delta: "Assistant A".to_owned(),
    })
    .await
    .unwrap();

    // Cold-open paginated snapshot before promotion omits queued User B.
    let before_page = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_turn_items_with_policy(
            db.connection(),
            &thread_id,
            None,
            INITIAL_THREAD_HISTORY_POLICY,
        )
        .unwrap()
    };
    assert!(before_page.has_earlier_items);
    assert!(
        !before_page
            .items
            .iter()
            .any(|i| matches!(i, TurnItem::UserMessage { text, .. } if text == "User B")),
        "pre-promotion paginated snapshot should omit User B"
    );

    let mut rx = orch.hub().subscribe_thread_raw(&thread_id);
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_a.clone(),
        native_turn_id: Some("nt_a".to_owned()),
        summary: Some("Assistant A".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let mut saw_thread_promoted_seq = None;
    let mut saw_user_b_upsert_seq = None;
    while let Ok(msg) = rx.try_recv() {
        match &*msg {
            ThreadStreamMessage::ThreadUpdated { seq, thread }
                if thread.active_run_id.as_ref() == Some(&run_b) =>
            {
                saw_thread_promoted_seq = Some(*seq);
            }
            ThreadStreamMessage::ItemUpserted {
                seq,
                item: TurnItem::UserMessage { text, run_id, .. },
            } if text == "User B" && run_id.as_ref() == Some(&run_b) => {
                saw_user_b_upsert_seq = Some(*seq);
            }
            _ => {}
        }
    }
    let promoted_seq = saw_thread_promoted_seq.expect("ThreadUpdated promoting run_b");
    let upsert_seq =
        saw_user_b_upsert_seq.expect("ItemUpserted emitted for promoted User B");
    assert!(
        upsert_seq > promoted_seq,
        "promoted User B ItemUpserted ({upsert_seq}) should follow ThreadUpdated ({promoted_seq})"
    );

    let after_page = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_turn_items_with_policy(
            db.connection(),
            &thread_id,
            None,
            INITIAL_THREAD_HISTORY_POLICY,
        )
        .unwrap()
    };
    let last_two: Vec<&str> = after_page
        .items
        .iter()
        .rev()
        .take(2)
        .map(|item| match item {
            TurnItem::UserMessage { text, .. } => text.as_str(),
            TurnItem::AssistantMessage { text, .. } => text.as_str(),
            other => panic!("unexpected trailing item: {other:?}"),
        })
        .collect();
    assert_eq!(last_two, vec!["User B", "Assistant A"]);
}
