use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use cgear_contracts::{
    Actor, AggregateKind, CommandId, CommandReceipt, CommandReceiptStatus, CreationSource,
    DelegatedTaskWorkState, DelegatedWakePolicy, HandoffId, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RequestId, RequestStatus, RunId, RunRecord, RunStatus, RuntimeMode,
    RuntimePolicyEnforcement, RuntimeRequest, RuntimeRequestKind, SessionId, ThreadHandoffMode,
    ThreadHandoffRecord, ThreadHandoffStatus, ThreadId, ThreadStatus, TurnItem,
};
use cgear_core::{
    CreateDelegatedTaskInput, Database, EffectWorker, MAX_USAGE_LIMIT_RETRIES, Orchestrator,
    OrchestratorConfig, ProjectionStore, ProviderRegistry, USAGE_LIMIT_RETRY_NOTE_PREFIX,
    classify_usage_limit_retry_secs,
};
use tokio::sync::mpsc::UnboundedSender;

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "a51-test".to_owned(),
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
            title: "A51".to_owned(),
            workspace_root: "/tmp/a51-test".to_owned(),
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
            project_id: project_id.clone(),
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
            link_origin: None,
        })
        .await
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(orch: &Orchestrator, thread_id: &ThreadId, text: &str) -> RunId {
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
            model_selection: None,
            queue_if_running: false,
            attachments: Vec::new(),
        })
        .await
        .expect("send message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn send_queued_message(orch: &Orchestrator, thread_id: &ThreadId, text: &str) -> RunId {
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
            model_selection: None,
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .expect("send queued message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_until<F>(label: &str, mut cond: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if cond() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {label}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn count_retry_notes(orch: &Orchestrator, thread_id: &ThreadId) -> usize {
    orch.get_thread_detail(thread_id)
        .ok()
        .flatten()
        .map(|d| {
            d.items
                .iter()
                .filter(|item| {
                    matches!(
                        item,
                        TurnItem::SystemNote { message, .. }
                            if message.starts_with(USAGE_LIMIT_RETRY_NOTE_PREFIX)
                    )
                })
                .count()
        })
        .unwrap_or(0)
}

fn format_rfc3339_offset(epoch_secs: i64, offset_hours: i32) -> String {
    let offset = chrono::FixedOffset::east_opt(offset_hours * 3600).unwrap();
    chrono::DateTime::from_timestamp(epoch_secs, 0).unwrap()
        .with_timezone(&offset)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("unix epoch")
        .as_secs() as i64
}

#[derive(Clone)]
struct FailMode {
    remaining_failures: usize,
    emit_duplicate_failure: bool,
    hold_first_turn_ms: u64,
    message: String,
    code: Option<String>,
}

struct ScriptedAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    event_tx: Mutex<Option<UnboundedSender<ProviderEvent>>>,
    started_turns: Mutex<Vec<ProviderStartTurnInput>>,
    fail_mode: Mutex<FailMode>,
}

impl ScriptedAdapter {
    fn new(
        instance_id: &str,
        driver: ProviderDriverKind,
        remaining_failures: usize,
        emit_duplicate_failure: bool,
        hold_first_turn_ms: u64,
        message: &str,
        code: Option<&str>,
    ) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            event_tx: Mutex::new(None),
            started_turns: Mutex::new(Vec::new()),
            fail_mode: Mutex::new(FailMode {
                remaining_failures,
                emit_duplicate_failure,
                hold_first_turn_ms,
                message: message.to_owned(),
                code: code.map(ToOwned::to_owned),
            }),
        }
    }

    fn started_count(&self) -> usize {
        self.started_turns.lock().expect("started_turns").len()
    }

    fn started_for(&self, thread_id: &ThreadId) -> Vec<ProviderStartTurnInput> {
        self.started_turns
            .lock()
            .expect("started_turns")
            .iter()
            .filter(|t| t.thread_id == *thread_id)
            .cloned()
            .collect()
    }
}

#[async_trait]
impl ProviderAdapter for ScriptedAdapter {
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
                supports_model_switch_in_session: true,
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
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
            },
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(Vec::new())
    }

    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        event_tx: UnboundedSender<ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        *self.event_tx.lock().expect("event_tx") = Some(event_tx);
        Ok(input
            .native_thread_id
            .unwrap_or_else(|| format!("native-a51-{}", input.session_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let turn_index = {
            let mut started = self.started_turns.lock().expect("started_turns");
            started.push(input.clone());
            started.len()
        };
        let (should_fail, emit_dup, hold_ms, msg, code) = {
            let mut mode = self.fail_mode.lock().expect("fail_mode");
            let fail = if mode.remaining_failures > 0 {
                mode.remaining_failures -= 1;
                true
            } else {
                false
            };
            (
                fail,
                mode.emit_duplicate_failure,
                if turn_index == 1 {
                    mode.hold_first_turn_ms
                } else {
                    0
                },
                mode.message.clone(),
                mode.code.clone(),
            )
        };
        let tx = self.event_tx.lock().expect("event_tx").clone();
        if let Some(tx) = tx {
            tokio::spawn(async move {
                let _ = tx.send(ProviderEvent::TurnStarted {
                    thread_id: input.thread_id.clone(),
                    run_id: input.run_id.clone(),
                    native_turn_id: Some(format!("nt-{turn_index}")),
                    started_at: IsoDateTime::now(),
                });
                if hold_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(hold_ms)).await;
                }
                if should_fail {
                    let fail_ev = ProviderEvent::TurnFailed {
                        thread_id: input.thread_id.clone(),
                        run_id: input.run_id.clone(),
                        native_turn_id: Some(format!("nt-{turn_index}")),
                        message: msg,
                        code,
                        retryable: true,
                        failed_at: IsoDateTime::now(),
                    };
                    let _ = tx.send(fail_ev.clone());
                    if emit_dup {
                        let _ = tx.send(fail_ev);
                    }
                } else {
                    let _ = tx.send(ProviderEvent::TurnSettled {
                        thread_id: input.thread_id,
                        run_id: input.run_id,
                        native_turn_id: Some(format!("nt-{turn_index}")),
                        summary: Some("ok".to_owned()),
                        usage: None,
                        completed_at: IsoDateTime::now(),
                    });
                }
            });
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

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

#[test]
fn classifier_parses_units_compound_ms_hours_and_reset_timestamps() {
    // Millisecond markers and units
    assert_eq!(
        classify_usage_limit_retry_secs("rate_limit retry_after_ms: 8500", Some("429")),
        Some(9)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("RESOURCE_EXHAUSTED retryDelayMs=12000", None),
        Some(12)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("429 retryDelay: 6500ms", None),
        Some(7)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("429 retryDelay: 500ms", None),
        Some(5)
    );

    // Hours, minutes, compound durations, and resets-in phrasing
    assert_eq!(
        classify_usage_limit_retry_secs("rate limit reached; try again in 2h", None),
        Some(600)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("rate limit reached; resets in 1m 30s", None),
        Some(90)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("usage limit exceeded, reset in 2 minutes", None),
        Some(120)
    );

    // Non-minute words starting with 'm' must not multiply by 60
    assert_eq!(
        classify_usage_limit_retry_secs("429 too many requests; retry in 30 more seconds", None),
        Some(30)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("429 too many requests; retry after 10 messages", None),
        Some(30)
    );

    // Clamping and non-rate-limit rejection
    assert_eq!(
        classify_usage_limit_retry_secs("429 retry after 0s", None),
        Some(5)
    );
    assert_eq!(
        classify_usage_limit_retry_secs("syntax error on line 4290", None),
        None
    );

    // RFC 3339 reset timestamps (UTC and offset)
    let now = now_epoch_secs();
    let future_42 = format_rfc3339_offset(now + 42, 0);
    let got_42 = classify_usage_limit_retry_secs(
        &format!("usage_limit exceeded; resets at {future_42}"),
        Some("429"),
    )
    .expect("future reset timestamp should schedule");
    assert!(
        (40..=43).contains(&got_42),
        "expected ~42s delay, got {got_42}"
    );

    let future_offset = format_rfc3339_offset(now + 75, 8);
    let got_offset = classify_usage_limit_retry_secs(
        &format!("quota_exhausted {{\"resetAt\":\"{future_offset}\"}}"),
        None,
    )
    .expect("offset reset timestamp should schedule");
    assert!(
        (73..=76).contains(&got_offset),
        "expected ~75s delay, got {got_offset}"
    );

    for delay in [42, 7200] {
        let reset = format_rfc3339_offset(now + delay, 0);
        let actual = classify_usage_limit_retry_secs(&format!("429 retry-after: {reset}"), None).unwrap();
        assert!((delay - 2..=delay).contains(&(actual as i64)), "retry after {reset}: {actual}");
    }

    // Already-expired reset window must not start a retry loop
    let expired = format_rfc3339_offset(now - 60, 0);
    assert_eq!(
        classify_usage_limit_retry_secs(&format!("rate_limit resets at {expired}"), Some("429")),
        None
    );

    // Malformed reset timestamp falls back to default delay
    assert_eq!(
        classify_usage_limit_retry_secs("rate_limit resets at tomorrow", Some("429")),
        Some(30)
    );
}

#[tokio::test]
async fn eligibility_and_idempotency_guards_prevent_spurious_retries() {
    let f_dup = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-dup",
            ProviderDriverKind::Antigravity,
            1,
            true,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Dup", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-dup").await;
        let tid = create_thread(&orch, &proj, "inst-dup", "Dup").await;
        send_message(&orch, &tid, "go").await;

        wait_until("dup retry note", || count_retry_notes(&orch, &tid) == 1).await;
        wait_until("dup auto-retry completed", || {
            orch.get_thread_detail(&tid)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.len() == 2 && d.runs[1].status == RunStatus::Completed)
        })
        .await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(count_retry_notes(&orch, &tid), 1);
        assert_eq!(adapter.started_count(), 2);
        worker.shutdown().await;
    };

    let f_deleted = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-del",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Del", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-del").await;
        let tid = create_thread(&orch, &proj, "inst-del", "Del").await;
        send_message(&orch, &tid, "go").await;
        wait_until("del retry note", || count_retry_notes(&orch, &tid) == 1).await;
        let r = orch
            .dispatch(OrchestrationCommand::ThreadDelete {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
            })
            .await
            .expect("delete thread");
        assert_eq!(r.status, CommandReceiptStatus::Accepted);
        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        assert!(orch.get_thread_detail(&tid).expect("detail").is_none());
        worker.shutdown().await;
    };

    let f_archived = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-arch",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Arch", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-arch").await;
        let tid = create_thread(&orch, &proj, "inst-arch", "Arch").await;
        send_message(&orch, &tid, "go").await;
        wait_until("arch retry note", || count_retry_notes(&orch, &tid) == 1).await;
        let r = orch
            .dispatch(OrchestrationCommand::ThreadArchive {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
            })
            .await
            .expect("archive thread");
        assert_eq!(r.status, CommandReceiptStatus::Accepted);
        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    let f_queue_held = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-held",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Held", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-held").await;
        let tid = create_thread(&orch, &proj, "inst-held", "Held").await;
        send_message(&orch, &tid, "go").await;
        wait_until("held retry note", || count_retry_notes(&orch, &tid) == 1).await;
        orch.event_sink()
            .write_internal_with(|tx| {
                let mut t = ProjectionStore::get_thread_shell(tx, &tid)?.expect("thread");
                t.queue_held = true;
                ProjectionStore::upsert_thread(tx, &t)?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("hold queue");
        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    let f_queued_and_cancelled = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-qc",
            ProviderDriverKind::Antigravity,
            1,
            false,
            250,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "QC", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-qc").await;
        let tid = create_thread(&orch, &proj, "inst-qc", "QC").await;
        let r1 = send_message(&orch, &tid, "first").await;
        wait_until("r1 running", || {
            orch.get_thread_detail(&tid)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Running))
        })
        .await;
        let q2 = send_queued_message(&orch, &tid, "queued follow-up").await;
        wait_until("r1 failed", || {
            orch.get_thread_detail(&tid)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Failed))
        })
        .await;
        // Must not schedule retry while queued run exists.
        assert_eq!(count_retry_notes(&orch, &tid), 0);

        // Manually cancel the queued replacement; r1 must still NOT auto-retry.
        let cancel = orch
            .dispatch(OrchestrationCommand::RunCancelQueued {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                run_id: q2.clone(),
            })
            .await
            .expect("cancel queued");
        assert_eq!(cancel.status, CommandReceiptStatus::Accepted);

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(count_retry_notes(&orch, &tid), 0);
        assert_eq!(adapter.started_count(), 1);
        let detail = orch.get_thread_detail(&tid).expect("detail").expect("exists");
        let q2_row = detail.runs.iter().find(|r| r.id == q2).expect("q2 row");
        assert_eq!(q2_row.status, RunStatus::Cancelled);
        worker.shutdown().await;
    };

    let f_cancelled_after_arm = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-caa",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "CAA", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-caa").await;
        let tid = create_thread(&orch, &proj, "inst-caa", "CAA").await;
        send_message(&orch, &tid, "first").await;
        wait_until("caa retry note", || count_retry_notes(&orch, &tid) == 1).await;

        // Simulate a queued replacement created and manually cancelled while sleeping.
        orch.event_sink()
            .write_internal_with(|tx| {
                let t = ProjectionStore::get_thread_shell(tx, &tid)?.expect("thread");
                let ordinal = ProjectionStore::next_run_ordinal(tx, &tid)?;
                let now = IsoDateTime::now();
                let run = RunRecord {
                    id: RunId::generate(),
                    thread_id: tid.clone(),
                    ordinal,
                    status: RunStatus::Cancelled,
                    provider_instance_id: t.provider_instance_id.clone(),
                    model_selection: t.model_selection.clone(),
                    runtime_mode: t.runtime_mode,
                    interaction_mode: t.interaction_mode,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: None,
                    completed_at: Some(now),
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                };
                ProjectionStore::upsert_run(tx, &run)?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("insert cancelled queued replacement");

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    let f_pending_request = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-req",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Req", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-req").await;
        let tid = create_thread(&orch, &proj, "inst-req", "Req").await;
        let r1 = send_message(&orch, &tid, "first").await;
        wait_until("req retry note", || count_retry_notes(&orch, &tid) == 1).await;

        orch.event_sink()
            .write_internal_with(|tx| {
                let req = RuntimeRequest {
                    id: RequestId::generate(),
                    thread_id: tid.clone(),
                    run_id: Some(r1.clone()),
                    turn_item_id: None,
                    native_request_id: None,
                    kind: RuntimeRequestKind::Command,
                    status: RequestStatus::Pending,
                    prompt: Some("Approve?".to_owned()),
                    reason: None,
                    tool_name: Some("bash".to_owned()),
                    input: None,
                    questions: Vec::new(),
                    decision: None,
                    feedback: None,
                    answers: None,
                    answered_by: None,
                    created_at: IsoDateTime::now(),
                    resolved_at: None,
                };
                ProjectionStore::upsert_runtime_request(tx, &req)?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("insert pending request");

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    let f_handoff_locked = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-ho",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "HO", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-ho").await;
        let tid = create_thread(&orch, &proj, "inst-ho", "HO").await;
        send_message(&orch, &tid, "first").await;
        wait_until("ho retry note", || count_retry_notes(&orch, &tid) == 1).await;

        orch.event_sink()
            .write_internal_with(|tx| {
                let mut t = ProjectionStore::get_thread_shell(tx, &tid)?.expect("thread");
                let now = IsoDateTime::now();
                t.handoff = Some(ThreadHandoffRecord {
                    id: HandoffId("ho_1".to_owned()),
                    thread_id: tid.clone(),
                    mode: ThreadHandoffMode::ConversationOnly,
                    status: ThreadHandoffStatus::Offered,
                    source_environment_id: "env_src".into(),
                    target_environment_id: "env_dst".into(),
                    target_project_id: None,
                    summary: None,
                    error: None,
                    created_at: now.clone(),
                    updated_at: now,
                });
                ProjectionStore::upsert_thread(tx, &t)?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("lock handoff");

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    let f_provider_switch = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter_a = Arc::new(ScriptedAdapter::new(
            "inst-sw-a",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        let adapter_b = Arc::new(ScriptedAdapter::new(
            "inst-sw-b",
            ProviderDriverKind::Pi,
            0,
            false,
            0,
            "",
            None,
        ));
        reg.register(adapter_a.clone(), "SWA", true);
        reg.register(adapter_b.clone(), "SWB", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-sw-a").await;
        let tid = create_thread(&orch, &proj, "inst-sw-a", "SW").await;
        send_message(&orch, &tid, "first").await;
        wait_until("sw retry note", || count_retry_notes(&orch, &tid) == 1).await;

        let upd = orch
            .dispatch(OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                title: None,
                model_selection: Some(model_selection("inst-sw-b")),
                runtime_mode: None,
                interaction_mode: None,
                pinned: None,
            })
            .await
            .expect("switch provider");
        assert_eq!(upd.status, CommandReceiptStatus::Accepted);

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter_a.started_count(), 1);
        assert_eq!(adapter_b.started_count(), 0);
        worker.shutdown().await;
    };

    let f_subagent_parent_archived = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-sub",
            ProviderDriverKind::Antigravity,
            2,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Sub", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-sub").await;
        let parent_tid = create_thread(&orch, &proj, "inst-sub", "Parent").await;
        let parent_run = send_message(&orch, &parent_tid, "parent work").await;
        wait_until("parent run failed", || {
            orch.get_thread_detail(&parent_tid)
                .ok()
                .flatten()
                .is_some_and(|d| {
                    d.runs
                        .iter()
                        .any(|r| r.id == parent_run && r.status == RunStatus::Failed)
                })
        })
        .await;

        let (task, _receipt) = orch
            .create_delegated_task(CreateDelegatedTaskInput {
                command_id: None,
                task_id: None,
                parent_thread_id: parent_tid.clone(),
                parent_run_id: parent_run,
                title: "Child".to_owned(),
                task: "child work".to_owned(),
                role: None,
                model_selection: model_selection("inst-sub"),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
            })
            .await
            .expect("create delegated task");
        let child_tid = task.child_thread_id.clone();

        wait_until("child retry note", || count_retry_notes(&orch, &child_tid) == 1).await;
        assert_eq!(adapter.started_for(&child_tid).len(), 1);

        // Archive parent while child retry timer is sleeping; child must not auto-retry.
        let arch = orch
            .dispatch(OrchestrationCommand::ThreadArchive {
                command_id: CommandId::generate(),
                thread_id: parent_tid.clone(),
            })
            .await
            .expect("archive parent");
        assert_eq!(arch.status, CommandReceiptStatus::Accepted);

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_for(&child_tid).len(), 1);
        worker.shutdown().await;
    };

    let f_delegated_task_cancelled = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-dt",
            ProviderDriverKind::Antigravity,
            2,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "DT", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-dt").await;
        let parent_tid = create_thread(&orch, &proj, "inst-dt", "Parent").await;
        let parent_run = send_message(&orch, &parent_tid, "parent work").await;
        wait_until("dt parent run failed", || {
            orch.get_thread_detail(&parent_tid)
                .ok()
                .flatten()
                .is_some_and(|d| {
                    d.runs
                        .iter()
                        .any(|r| r.id == parent_run && r.status == RunStatus::Failed)
                })
        })
        .await;

        let (task, _receipt) = orch
            .create_delegated_task(CreateDelegatedTaskInput {
                command_id: None,
                task_id: None,
                parent_thread_id: parent_tid.clone(),
                parent_run_id: parent_run,
                title: "Child".to_owned(),
                task: "child work".to_owned(),
                role: None,
                model_selection: model_selection("inst-dt"),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                wake_policy: DelegatedWakePolicy::OnComplete,
            })
            .await
            .expect("create delegated task");
        let child_tid = task.child_thread_id.clone();

        wait_until("dt child retry note", || count_retry_notes(&orch, &child_tid) == 1).await;
        assert_eq!(adapter.started_for(&child_tid).len(), 1);

        orch.event_sink()
            .write_internal_with(|tx| {
                let mut row =
                    ProjectionStore::get_delegated_task(tx, &task.task_id)?.expect("task");
                row.work_state = DelegatedTaskWorkState::Cancelled;
                row.status = RunStatus::Cancelled;
                ProjectionStore::upsert_delegated_task(tx, &row)?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("cancel task");

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_for(&child_tid).len(), 1);
        worker.shutdown().await;
    };

    let f_superseded_by_new_run = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-sup",
            ProviderDriverKind::Antigravity,
            1,
            false,
            0,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Sup", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-sup").await;
        let tid = create_thread(&orch, &proj, "inst-sup", "Sup").await;
        send_message(&orch, &tid, "first").await;
        wait_until("sup retry note", || count_retry_notes(&orch, &tid) == 1).await;

        let r2 = send_message(&orch, &tid, "user replacement").await;
        wait_until("r2 completed", || {
            orch.get_thread_detail(&tid)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.iter().any(|r| r.id == r2 && r.status == RunStatus::Completed))
        })
        .await;

        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(adapter.started_count(), 2);
        worker.shutdown().await;
    };

    let f_preexisting_receipt = async {
        let orch = make_orchestrator();
        let reg = ProviderRegistry::new();
        let adapter = Arc::new(ScriptedAdapter::new(
            "inst-rcpt",
            ProviderDriverKind::Antigravity,
            1,
            false,
            250,
            "RESOURCE_EXHAUSTED retryDelay: 5s",
            Some("429"),
        ));
        reg.register(adapter.clone(), "Rcpt", true);
        let worker = EffectWorker::start(orch.clone(), reg);
        let proj = create_project(&orch, "inst-rcpt").await;
        let tid = create_thread(&orch, &proj, "inst-rcpt", "Rcpt").await;
        let r1 = send_message(&orch, &tid, "first").await;

        // Pre-insert the deterministic command receipt before TurnFailed arrives.
        let det_cmd = CommandId::new(format!("limit-resume:{tid}:{r1}"));
        orch.event_sink()
            .write_internal_with(|tx| {
                ProjectionStore::insert_command_receipt(
                    tx,
                    &CommandReceipt {
                        command_id: det_cmd.clone(),
                        aggregate_kind: AggregateKind::Thread,
                        aggregate_id: tid.to_string(),
                        command_type: "run.send_message".to_owned(),
                        accepted_at: IsoDateTime::now(),
                        result_sequence: 1,
                        status: CommandReceiptStatus::Accepted,
                        error: None,
                    },
                )?;
                Ok(cgear_core::InternalWrite::default())
            })
            .expect("insert deterministic receipt");

        wait_until("rcpt r1 failed", || {
            orch.get_thread_detail(&tid)
                .ok()
                .flatten()
                .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Failed))
        })
        .await;
        tokio::time::sleep(Duration::from_millis(5500)).await;
        assert_eq!(count_retry_notes(&orch, &tid), 0);
        assert_eq!(adapter.started_count(), 1);
        worker.shutdown().await;
    };

    tokio::join!(
        f_dup,
        f_deleted,
        f_archived,
        f_queue_held,
        f_queued_and_cancelled,
        f_cancelled_after_arm,
        f_pending_request,
        f_handoff_locked,
        f_provider_switch,
        f_subagent_parent_archived,
        f_delegated_task_cancelled,
        f_superseded_by_new_run,
        f_preexisting_receipt,
    );
}

#[tokio::test]
async fn retry_cap_stops_after_max_usage_limit_retries() {
    let orch = make_orchestrator();
    let reg = ProviderRegistry::new();
    let adapter = Arc::new(ScriptedAdapter::new(
        "inst-cap",
        ProviderDriverKind::Antigravity,
        10,
        false,
        0,
        "RESOURCE_EXHAUSTED retryDelay: 5s",
        Some("429"),
    ));
    reg.register(adapter.clone(), "Cap", true);
    let worker = EffectWorker::start(orch.clone(), reg);
    let proj = create_project(&orch, "inst-cap").await;
    let tid = create_thread(&orch, &proj, "inst-cap", "Cap").await;
    send_message(&orch, &tid, "first").await;

    wait_until("max retry notes recorded", || {
        count_retry_notes(&orch, &tid) == MAX_USAGE_LIMIT_RETRIES as usize
    })
    .await;
    // Wait past one more retry window and verify no 3rd note or 4th turn occurs.
    let expected_runs = MAX_USAGE_LIMIT_RETRIES as usize + 1;
    wait_until("all capped retries ran", || {
        orch.get_thread_detail(&tid)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.len() == expected_runs && d.thread.status == ThreadStatus::Error)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(5500)).await;
    assert_eq!(count_retry_notes(&orch, &tid), MAX_USAGE_LIMIT_RETRIES as usize);
    assert_eq!(adapter.started_count(), expected_runs);
    worker.shutdown().await;
}
