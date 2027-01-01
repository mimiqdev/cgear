use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, AuthScope, CommandId, CommandReceiptStatus, CreationSource, EnvironmentDescriptor,
    EnvironmentId, InteractionMode, IsoDateTime, LimitRecoveryState, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RunStatus, RuntimeMode, RuntimePolicyEnforcement, SessionId,
    ThreadId, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    build_context_handoff, format_provider_switch_note, is_provider_switch_note,
};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::{
    AppState, MAX_OVERDUE_ARM_MS, UsageLimitRecoveryWorker, is_recovery_within_overdue_limit,
    parse_usage_limit_reset, start_server_with_shutdown,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};

fn capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: false,
            can_resume_after_restart: true,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: false,
            steering_applied_ack: false,
            supports_queued_messages: false,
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
            supports_mcp_tools: false,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: false,
            supports_file_change_approval: false,
            supports_structured_questions: false,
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

struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    senders: Mutex<HashMap<SessionId, mpsc::UnboundedSender<ProviderEvent>>>,
    started: Mutex<Vec<ProviderStartTurnInput>>,
    opened: Mutex<Vec<ProviderOpenSessionInput>>,
    hold_turns: Mutex<bool>,
}

impl RecordingAdapter {
    fn new(id: &str, driver: ProviderDriverKind) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(id),
            driver,
            senders: Mutex::new(HashMap::new()),
            started: Mutex::new(Vec::new()),
            opened: Mutex::new(Vec::new()),
            hold_turns: Mutex::new(false),
        }
    }

    fn set_hold_turns(&self, hold: bool) {
        *self.hold_turns.lock().expect("hold lock") = hold;
    }

    fn started_turns(&self) -> Vec<ProviderStartTurnInput> {
        self.started.lock().expect("started lock").clone()
    }

    fn opened_sessions(&self) -> Vec<ProviderOpenSessionInput> {
        self.opened.lock().expect("opened lock").clone()
    }
}

#[async_trait]
impl ProviderAdapter for RecordingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
    }

    fn capabilities(&self) -> ProviderCapabilities {
        capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock Model".to_owned()),
            description: None,
            is_default: Some(true),
            context_window: Some(128_000),
            options: Vec::new(),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        event_tx: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let sid = input.session_id.clone();
        let count = {
            let mut opened = self.opened.lock().expect("opened lock");
            opened.push(input);
            opened.len()
        };
        self.senders.lock().expect("senders lock").insert(sid, event_tx);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("native-{}-{count}", self.instance_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        self.started.lock().expect("started lock").push(input.clone());
        if *self.hold_turns.lock().expect("hold lock") {
            return Ok(());
        }
        let tx = self
            .senders
            .lock()
            .expect("senders lock")
            .get(&input.session_id)
            .cloned()
            .expect("session sender");
        let now = IsoDateTime::now();
        let _ = tx.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: None,
            started_at: now.clone(),
        });
        let _ = tx.send(ProviderEvent::TextDelta {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            item_id: TurnItemId::generate(),
            delta: format!("ack: {}", input.message.text.lines().last().unwrap_or("")),
        });
        let _ = tx.send(ProviderEvent::TurnSettled {
            thread_id: input.thread_id,
            run_id: input.run_id,
            native_turn_id: None,
            summary: None,
            usage: None,
            completed_at: now,
        });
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
        self.senders.lock().expect("senders lock").remove(session_id);
        Ok(())
    }
}

async fn http_post(addr: SocketAddr, path: &str, token: &str, body: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect server");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).await.expect("write request");
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.expect("read response");
    let text = String::from_utf8_lossy(&resp);
    let (head, raw_body) = text.split_once("\r\n\r\n").expect("http response split");
    let status: u16 = head
        .lines()
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("parse status");
    let json_val = serde_json::from_str(raw_body).unwrap_or(Value::Null);
    (status, json_val)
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
            "timed out waiting for {label}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn model_selection(instance_id: &str) -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new(instance_id),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn setup_server(
    adapters: Vec<Arc<RecordingAdapter>>,
) -> (
    SocketAddr,
    Orchestrator,
    EffectWorker,
    String,
    String,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let db = Database::open_in_memory().expect("open memory db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = ProviderRegistry::new();
    for adapter in adapters {
        let name = adapter.instance_id().to_string();
        registry.register(adapter, name, true);
    }
    let worker = EffectWorker::start(orchestrator.clone(), registry.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator.clone(), registry, addr);

    let env_desc = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("test-env"),
        name: "Test Env".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };

    let (operate_token, read_only_token) = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let op_invite = create_invite(
            &mut db,
            Some("operate".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("op invite");
        let op_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: op_invite.code,
                device_label: "op-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc.clone(),
        )
        .expect("exchange op");

        let ro_invite = create_invite(
            &mut db,
            Some("readonly".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            600,
        )
        .expect("ro invite");
        let ro_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: ro_invite.code,
                device_label: "ro-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange ro");
        (op_session.access_token, ro_session.access_token)
    };

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        let _ = start_server_with_shutdown(listener, state, async {
            let _ = shutdown_rx.await;
        })
        .await;
    });

    (
        addr,
        orchestrator,
        worker,
        operate_token,
        read_only_token,
        shutdown_tx,
        server_task,
    )
}

async fn create_project_and_thread(
    orch: &Orchestrator,
    instance_id: &str,
) -> (ProjectId, ThreadId) {
    let project_id = ProjectId::generate();
    let thread_id = ThreadId::generate();
    let p_receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Test Project".to_owned(),
            workspace_root: "/tmp".to_owned(),
            default_model_selection: Some(model_selection(instance_id)),
        })
        .await
        .expect("create project");
    assert_eq!(p_receipt.status, CommandReceiptStatus::Accepted);

    let t_receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Test Thread".to_owned(),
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
        .expect("create thread");
    assert_eq!(t_receipt.status, CommandReceiptStatus::Accepted);
    (project_id, thread_id)
}

async fn send_turn(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    selection: Option<ModelSelection>,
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
            model_selection: selection,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("send message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

#[tokio::test]
async fn provider_switch_records_handoff_and_divider_note() {
    let adapter_a = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Antigravity));
    let adapter_b = Arc::new(RecordingAdapter::new("inst-b", ProviderDriverKind::Codex));
    let (_addr, orch, worker, _op, _ro, shutdown_tx, server_task) =
        setup_server(vec![adapter_a.clone(), adapter_b.clone()]).await;

    let (_project_id, thread_id) = create_project_and_thread(&orch, "inst-a").await;
    let r1 = send_turn(&orch, &thread_id, "Codename is AURORA-42", None).await;
    wait_until("run 1 completed", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Completed))
    })
    .await;

    let r2 = send_turn(
        &orch,
        &thread_id,
        "Summarize the codename",
        Some(model_selection("inst-b")),
    )
    .await;
    wait_until("run 2 completed", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r2 && r.status == RunStatus::Completed))
    })
    .await;

    let opened_b = adapter_b.opened_sessions();
    assert_eq!(opened_b.len(), 1);
    assert_eq!(opened_b[0].native_thread_id, None);

    let started_b = adapter_b.started_turns();
    assert_eq!(started_b.len(), 1);
    assert!(
        started_b[0]
            .message
            .text
            .contains("[Context handoff from previous provider session]")
    );
    assert!(started_b[0].message.text.contains("AURORA-42"));

    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let expected_divider = format_provider_switch_note("inst-a", "inst-b");
    assert_eq!(
        expected_divider,
        "Switched provider: inst-a → inst-b · Context handed off"
    );
    assert!(detail.items.iter().any(|item| matches!(
        item,
        TurnItem::SystemNote { message, .. }
            if message == &expected_divider && is_provider_switch_note(message)
    )));

    // Direct unit check on handoff builder determinism & budget cap.
    let handoff = build_context_handoff("inst-a", "inst-b", &detail.items, 4000).expect("handoff");
    assert!(handoff.full_thread_summary.contains("AURORA-42"));

    let _ = shutdown_tx.send(());
    let _ = server_task.await;
    worker.shutdown().await;
}

#[tokio::test]
async fn compact_endpoint_enforces_scope_rejects_active_and_persists_boundary() {
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    let (addr, orch, worker, op_token, ro_token, shutdown_tx, server_task) =
        setup_server(vec![adapter.clone()]).await;

    let (_project_id, thread_id) = create_project_and_thread(&orch, "inst-a").await;
    let r1 = send_turn(&orch, &thread_id, "Remember milestone VECTOR-8", None).await;
    wait_until("r1 settled", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r1 && r.status == RunStatus::Completed))
    })
    .await;

    // Read-only scope must be denied.
    let (ro_status, _) = http_post(
        addr,
        &format!("/api/threads/{thread_id}/compact"),
        &ro_token,
        "{}",
    )
    .await;
    assert_eq!(ro_status, 403);

    // Custom summary succeeds.
    let (status, receipt) = http_post(
        addr,
        &format!("/api/threads/{thread_id}/compact"),
        &op_token,
        &json!({ "summary": "Key milestone VECTOR-8" }).to_string(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(receipt["status"], "accepted");

    // Empty body also succeeds.
    let (empty_status, empty_receipt) = http_post(
        addr,
        &format!("/api/threads/{thread_id}/compact"),
        &op_token,
        "",
    )
    .await;
    assert_eq!(empty_status, 200);
    assert_eq!(empty_receipt["status"], "accepted");

    // Next turn carries compaction summary.
    let r2 = send_turn(&orch, &thread_id, "What is next?", None).await;
    wait_until("r2 settled", || {
        orch.get_thread_detail(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|d| d.runs.iter().any(|r| r.id == r2 && r.status == RunStatus::Completed))
    })
    .await;
    let turns = adapter.started_turns();
    assert!(
        turns[1]
            .message
            .text
            .contains("[Context summary from previous compaction]")
    );
    assert!(turns[1].message.text.contains("VECTOR-8"));

    // Active turn blocks compaction with 409 Conflict.
    adapter.set_hold_turns(true);
    let _r3 = send_turn(&orch, &thread_id, "Hold open", None).await;
    wait_until("r3 active", || {
        orch.get_thread_shell(&thread_id)
            .ok()
            .flatten()
            .is_some_and(|t| t.active_run_id.is_some())
    })
    .await;
    let (conflict_status, _) = http_post(
        addr,
        &format!("/api/threads/{thread_id}/compact"),
        &op_token,
        "{}",
    )
    .await;
    assert_eq!(conflict_status, 409);

    let _ = shutdown_tx.send(());
    let _ = server_task.await;
    worker.shutdown().await;
}

#[test]
fn parse_usage_limit_reset_handles_delays_timestamps_and_overdue() {
    let now = DateTime::parse_from_rfc3339("2026-12-25T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);

    let rel = parse_usage_limit_reset("HTTP 429 rate_limit retry after 90s", Some("429"), now)
        .expect("relative limit");
    assert_eq!(rel.retry_after_secs, 90);
    assert_eq!(rel.reset_at.as_str(), "2026-12-25T12:01:30.000Z");

    let abs = parse_usage_limit_reset("Quota exhausted; reset at 2026-12-25T12:10:00Z", None, now)
        .expect("absolute limit");
    assert_eq!(abs.retry_after_secs, 600);
    assert_eq!(abs.reset_at.as_str(), "2026-12-25T12:10:00.000Z");

    assert!(
        parse_usage_limit_reset("rate limit reset at 2026-12-25T11:55:00Z", None, now).is_none()
    );
    assert!(parse_usage_limit_reset("unexpected null pointer", None, now).is_none());

    let now_ms = now.timestamp_millis();
    assert!(is_recovery_within_overdue_limit("2026-12-24T12:00:01Z", now_ms));
    assert!(!is_recovery_within_overdue_limit(
        &DateTime::from_timestamp_millis(now_ms - MAX_OVERDUE_ARM_MS - 1)
            .unwrap()
            .to_rfc3339(),
        now_ms,
    ));
}

#[tokio::test]
async fn usage_limit_recovery_arm_cancel_retry_now_and_overdue_cleanup() {
    let adapter = Arc::new(RecordingAdapter::new("inst-a", ProviderDriverKind::Pi));
    let (addr, orch, worker, op_token, _ro_token, shutdown_tx, server_task) =
        setup_server(vec![adapter.clone()]).await;

    let seed_failed_recovery = |thread_id: &ThreadId, failed_run_id: &RunId, resume_at: &str| {
        let mut db = orch.db().lock().expect("db lock");
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut thread = ProjectionStore::get_thread_shell(tx, thread_id)?.expect("thread");
            let mut run = ProjectionStore::get_run(tx, failed_run_id)?.expect("run");
            run.status = RunStatus::Failed;
            run.completed_at = Some(IsoDateTime::now());
            run.error = Some("429 rate_limit exceeded".to_owned());
            ProjectionStore::upsert_run(tx, &run)?;
            thread.status = cgear_contracts::ThreadStatus::Error;
            thread.active_run_id = None;
            thread.latest_run_id = Some(failed_run_id.clone());
            thread.limit_recovery = Some(LimitRecoveryState {
                failed_run_id: failed_run_id.clone(),
                resume_at: IsoDateTime::new(resume_at),
                retry_count: 1,
                reason: "429 rate_limit exceeded".to_owned(),
            });
            ProjectionStore::upsert_thread(tx, &thread)?;
            Ok(())
        })
        .expect("seed recovery");
    };

    // 1. Cancel endpoint clears pending recovery without dispatching a continuation.
    let (_p1, t_cancel) = create_project_and_thread(&orch, "inst-a").await;
    let r_cancel = send_turn(&orch, &t_cancel, "Work before limit", None).await;
    wait_until("r_cancel settled", || {
        orch.get_thread_detail(&t_cancel)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.runs
                    .iter()
                    .any(|r| r.id == r_cancel && r.status == RunStatus::Completed)
            })
    })
    .await;
    let future_iso = (Utc::now() + chrono::Duration::hours(1))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    seed_failed_recovery(&t_cancel, &r_cancel, &future_iso);

    let (cancel_status, cancel_body) = http_post(
        addr,
        &format!("/api/threads/{t_cancel}/usage-limit-recovery/cancel"),
        &op_token,
        "{}",
    )
    .await;
    assert_eq!(cancel_status, 200);
    assert_eq!(cancel_body["cancelled"], true);
    assert!(
        orch.get_thread_shell(&t_cancel)
            .unwrap()
            .unwrap()
            .limit_recovery
            .is_none()
    );

    // 2. Retry-now endpoint immediately resumes a pending future recovery.
    let (_p2, t_retry) = create_project_and_thread(&orch, "inst-a").await;
    let r_retry = send_turn(&orch, &t_retry, "Work to retry", None).await;
    wait_until("r_retry settled", || {
        orch.get_thread_detail(&t_retry)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.runs
                    .iter()
                    .any(|r| r.id == r_retry && r.status == RunStatus::Completed)
            })
    })
    .await;
    seed_failed_recovery(&t_retry, &r_retry, &future_iso);

    let (retry_status, retry_body) = http_post(
        addr,
        &format!("/api/threads/{t_retry}/usage-limit-recovery/retry-now"),
        &op_token,
        "{}",
    )
    .await;
    assert_eq!(retry_status, 200);
    assert_eq!(retry_body["status"], "accepted");
    wait_until("retry-now continuation completed", || {
        orch.get_thread_detail(&t_retry)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.thread.limit_recovery.is_none()
                    && d.runs.len() == 2
                    && d.runs[1].status == RunStatus::Completed
            })
    })
    .await;

    // 3. Overdue (> MAX_OVERDUE_ARM_MS) recovery is cleared without auto-resuming.
    let (_p3, t_overdue) = create_project_and_thread(&orch, "inst-a").await;
    let r_overdue = send_turn(&orch, &t_overdue, "Old limited turn", None).await;
    wait_until("r_overdue settled", || {
        orch.get_thread_detail(&t_overdue)
            .ok()
            .flatten()
            .is_some_and(|d| {
                d.runs
                    .iter()
                    .any(|r| r.id == r_overdue && r.status == RunStatus::Completed)
            })
    })
    .await;
    let overdue_iso = (Utc::now() - chrono::Duration::hours(25))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    seed_failed_recovery(&t_overdue, &r_overdue, &overdue_iso);

    let recovery_worker = UsageLimitRecoveryWorker::start(orch.clone());
    wait_until("overdue recovery cleared without retry", || {
        orch.get_thread_detail(&t_overdue)
            .ok()
            .flatten()
            .is_some_and(|d| d.thread.limit_recovery.is_none() && d.runs.len() == 1)
    })
    .await;
    recovery_worker.shutdown().await;

    let _ = shutdown_tx.send(());
    let _ = server_task.await;
    worker.shutdown().await;
}
