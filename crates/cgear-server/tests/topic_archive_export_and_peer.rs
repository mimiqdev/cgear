use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, AuthScope, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId,
    DelegatedWakePolicy, EnvironmentDescriptor, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, PairingExchangeRequest, PeerLinkId, PeerLinkRecord, ProjectId,
    ProviderEvent, ProviderInstanceId, RunId, RuntimeMode, ThreadId, TopicId, TopicMemoryAuthor,
    TopicMemoryKind, TopicProjectLinkInput, TopicStatus, WorkspaceMode,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, PeerStore, ProviderRegistry,
};
use cgear_server::{AppState, build_router, create_invite, exchange_invite};
use serde_json::{Value, json};
use tower::ServiceExt;

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-archive-export-peer-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

fn issue_token(state: &AppState) -> (String, String) {
    let meta = state.orchestrator.get_or_init_environment_meta().unwrap();
    let env_desc = EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        server_public_key: None,
        providers: vec![],
    };
    let mut db = state.orchestrator.db().lock().unwrap();
    let invite = create_invite(
        &mut db,
        Some("test-client".to_owned()),
        vec![
            AuthScope::OrchestrationRead,
            AuthScope::OrchestrationOperate,
        ],
        RuntimeMode::FullAccess,
        3600,
    )
    .unwrap();
    let exchanged = exchange_invite(
        &mut db,
        &PairingExchangeRequest {
            code: invite.code,
            device_label: "test-client".to_owned(),
            device_os: None,
            device_type: None,
        },
        env_desc,
    )
    .unwrap();
    (exchanged.access_token, exchanged.session_id.to_string())
}

async fn mcp_call(
    app: &axum::Router,
    mcp_token: &str,
    tool_name: &str,
    arguments: Value,
) -> (StatusCode, Value) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        }
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {mcp_token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
    (status, payload)
}

fn is_mcp_tool_error(payload: &Value) -> bool {
    payload.get("error").is_some()
        || payload
            .pointer("/result/isError")
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

#[tokio::test]
async fn topic_archive_cascade_skips_running_workers_and_restores_only_cascaded_threads() {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));

    let proj = ProjectId::new("proj_cascade");
    let proj_root = tmp.path().join("repo-cascade");
    std::fs::create_dir_all(&proj_root).unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: proj.clone(),
            title: "Cascade Repo".to_owned(),
            workspace_root: proj_root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let topic_id = TopicId::new("topic_cascade");
    let lead_tid = ThreadId::new("th_lead_cascade");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "cascade-demo".to_owned(),
            title: "Cascade Demo".to_owned(),
            brief_md: "Initial brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: proj.clone(),
                is_primary: true,
                note: "Primary backend".to_owned(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Start and settle a Lead turn so we can delegate 3 workers.
    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: lead_run.clone(),
                text: "Kick off workers".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            None,
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Worker A: idle (completed)
    let worker_idle = ThreadId::new("th_worker_idle");
    let run_idle = RunId::generate();
    // Worker B: running (active)
    let worker_running = ThreadId::new("th_worker_running");
    let run_running = RunId::generate();
    // Worker C: pre-archived before TopicArchive
    let worker_pre_archived = ThreadId::new("th_worker_pre_archived");
    let run_pre_archived = RunId::generate();

    for (wid, rid, title) in [
        (&worker_idle, &run_idle, "Idle Worker"),
        (&worker_running, &run_running, "Running Worker"),
        (&worker_pre_archived, &run_pre_archived, "Pre-Archived Worker"),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: lead_tid.clone(),
                parent_run_id: lead_run.clone(),
                child_thread_id: wid.clone(),
                child_run_id: rid.clone(),
                title: title.to_owned(),
                task: title.to_owned(),
                role: Some("implementation".to_owned()),
                model_selection: test_model(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: Some(WorkspaceMode::Shared),
                workspace_backend: None,
                wake_policy: DelegatedWakePolicy::Silent,
                target_project_id: Some(proj.clone()),
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            })
            .await
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }

    // Complete Lead, Worker A (idle), and Worker C (to be pre-archived); leave Worker B running.
    for (tid, rid) in [
        (&lead_tid, &lead_run),
        (&worker_idle, &run_idle),
        (&worker_pre_archived, &run_pre_archived),
    ] {
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: tid.clone(),
            run_id: rid.clone(),
            native_turn_id: None,
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    }

    // Manually archive Worker C BEFORE TopicArchive.
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: worker_pre_archived.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Now archive the Topic!
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicArchive {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Double archive MUST be rejected so cascade snapshot is not clobbered.
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicArchive {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Rejected
    );

    // Verify cascade results:
    // - Lead & Worker A archived
    // - Worker B (running) skipped (still active)
    // - Worker C still archived
    assert!(orch.get_thread_shell(&lead_tid).unwrap().unwrap().archived_at.is_some());
    assert!(orch.get_thread_shell(&worker_idle).unwrap().unwrap().archived_at.is_some());
    assert!(orch.get_thread_shell(&worker_running).unwrap().unwrap().archived_at.is_none());
    assert!(orch.get_thread_shell(&worker_pre_archived).unwrap().unwrap().archived_at.is_some());

    // Restore Topic via TopicUpdate { status: Active }
    let detail = orch.get_topic_detail(&topic_id).unwrap().unwrap();
    assert_eq!(detail.topic.status, TopicStatus::Archived);
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(detail.topic.revision),
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: Some(TopicStatus::Active),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Lead & Worker A MUST be restored; Worker C (pre-archived) MUST remain archived!
    assert!(orch.get_thread_shell(&lead_tid).unwrap().unwrap().archived_at.is_none());
    assert!(orch.get_thread_shell(&worker_idle).unwrap().unwrap().archived_at.is_none());
    assert!(orch.get_thread_shell(&worker_running).unwrap().unwrap().archived_at.is_none());
    assert!(orch.get_thread_shell(&worker_pre_archived).unwrap().unwrap().archived_at.is_some());

    // Cascade snapshot column cleared.
    let cascade_json: Option<String> = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT lead_status_cascade_json FROM threads WHERE id = ?1",
                [lead_tid.as_str()],
                |r| r.get(0),
            )
            .unwrap()
    };
    assert!(cascade_json.is_none());
}

#[tokio::test]
async fn topic_markdown_export_writes_deterministic_file_and_blocks_unbound_project() {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));
    let registry = ProviderRegistry::new();
    let state = AppState::new(orch.clone(), registry, "127.0.0.1:0".parse().unwrap());
    let app = build_router(state.clone());
    let (token, _) = issue_token(&state);

    let proj_bound = ProjectId::new("proj_export_bound");
    let bound_root = tmp.path().join("bound-repo");
    std::fs::create_dir_all(&bound_root).unwrap();
    let proj_other = ProjectId::new("proj_export_other");
    let other_root = tmp.path().join("other-repo");
    std::fs::create_dir_all(&other_root).unwrap();

    for (pid, title, root) in [
        (&proj_bound, "Bound Repo", &bound_root),
        (&proj_other, "Other Repo", &other_root),
    ] {
        assert_eq!(
            orch.dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: pid.clone(),
                title: title.to_owned(),
                workspace_root: root.to_string_lossy().to_string(),
                default_model_selection: None,
            })
            .await
            .unwrap()
            .status,
            CommandReceiptStatus::Accepted
        );
    }

    let topic_id = TopicId::new("topic_export");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "direct-ip-export".to_owned(),
            title: "Direct-IP Export".to_owned(),
            brief_md: "Ship clean Markdown export.".to_owned(),
            lead_thread_id: ThreadId::new("th_lead_export"),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: proj_bound.clone(),
                is_primary: true,
                note: "Core Rust server".to_owned(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "sqlite-only".to_owned(),
            kind: TopicMemoryKind::Decision,
            content: "SQLite is the sole authoritative store.".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(true),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
            expected_revision: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Export to default primary project succeeds.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{topic_id}/export"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap(),
    )
    .unwrap();
    assert_eq!(body["relativePath"], ".cgear/topics/direct-ip-export.md");

    let exported_path = bound_root.join(".cgear/topics/direct-ip-export.md");
    let content = std::fs::read_to_string(&exported_path).expect("exported md on disk");
    assert!(content.contains("# Direct-IP Export"));
    assert!(content.contains("Core Rust server"));
    assert!(content.contains("Ship clean Markdown export."));
    assert!(content.contains("sqlite-only"));
    assert!(content.contains("[LOCKED]"));

    // Export targeting an unbound project MUST return 400.
    let bad_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{topic_id}/export"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(json!({ "projectId": proj_other }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);

    // Second Topic with case-colliding slug targeting same project MUST return 409 Conflict
    // and MUST NOT overwrite the first Topic's file.
    let colliding_topic = TopicId::new("topic_export_collide");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: colliding_topic.clone(),
            slug: "Direct-IP-Export".to_owned(),
            title: "Colliding Topic".to_owned(),
            brief_md: "Should not overwrite.".to_owned(),
            lead_thread_id: ThreadId::new("th_lead_collide"),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: proj_bound.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let collide_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{colliding_topic}/export"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(collide_resp.status(), StatusCode::CONFLICT);
    let intact = std::fs::read_to_string(&exported_path).unwrap();
    assert!(intact.contains("# Direct-IP Export"));

    // Pre-existing unowned user Markdown file (no Topic ID header) MUST return 409 Conflict
    // and MUST NOT be overwritten.
    let unowned_path = bound_root.join(".cgear/topics/unowned-doc.md");
    std::fs::create_dir_all(unowned_path.parent().unwrap()).unwrap();
    std::fs::write(&unowned_path, "# My hand-written notes\nDo not overwrite me.\n").unwrap();
    let unowned_topic = TopicId::new("topic_unowned_collide");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: unowned_topic.clone(),
            slug: "unowned-doc".to_owned(),
            title: "Unowned Collide".to_owned(),
            brief_md: "Attempt overwrite.".to_owned(),
            lead_thread_id: ThreadId::new("th_lead_unowned"),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: proj_bound.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let unowned_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{unowned_topic}/export"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unowned_resp.status(), StatusCode::CONFLICT);
    assert!(
        std::fs::read_to_string(&unowned_path)
            .unwrap()
            .contains("Do not overwrite me.")
    );

    // Scratch-only Topic (0 bound projects) MUST return 400 Bad Request, not 404.
    let scratch_only_topic = TopicId::new("topic_export_scratch");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: scratch_only_topic.clone(),
            slug: "scratch-only".to_owned(),
            title: "Scratch Only".to_owned(),
            brief_md: String::new(),
            lead_thread_id: ThreadId::new("th_lead_scratch_exp"),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: Vec::new(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let scratch_resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{scratch_only_topic}/export"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(scratch_resp.status(), StatusCode::BAD_REQUEST);
}

async fn next_attention(
    shell: &mut tokio::sync::broadcast::Receiver<
        std::sync::Arc<cgear_contracts::ShellStreamMessage>,
    >,
) -> (u64, Vec<cgear_contracts::PendingAttentionItem>) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let frame = shell.recv().await.unwrap();
            if let cgear_contracts::ShellStreamMessage::AttentionUpdated { seq, items } =
                frame.as_ref()
            {
                return (*seq, items.clone());
            }
        }
    })
    .await
    .expect("missing live attention snapshot")
}

// ReadPool ends its deferred read transaction with ROLLBACK. Pause exactly
// there to reproduce the overlap without depending on the size of the DB.
fn pause_local_attention_refresh(
    orch: &Orchestrator,
) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization, TransactionOperation};
    use std::sync::mpsc::channel;
    use std::time::Duration;

    let (ready, paused) = channel();
    let (resume, wait) = channel();
    let mut once = Some(ready);
    orch.with_read_connection(|conn| {
        conn.authorizer(Some(move |ctx: AuthContext<'_>| {
            if let AuthAction::Transaction {
                operation: TransactionOperation::Rollback,
            } = ctx.action
                && let Some(ready) = once.take()
            {
                ready.send(()).unwrap();
                let _ = wait.recv_timeout(Duration::from_secs(10));
            }
            Authorization::Allow
        }));
        Ok(())
    })
    .unwrap();
    let local = orch.clone();
    let refresh = std::thread::spawn(move || local.publish_attention_snapshot());
    paused
        .recv_timeout(Duration::from_secs(5))
        .expect("local WAL read");
    (resume, refresh)
}

#[tokio::test]
async fn topic_lead_cross_machine_peer_delegation_enforces_guards_and_delegates_to_loopback_peer() {
    let tmp = TestTempDir::new();

    // 1. Spin up a real Remote Peer server on loopback.
    let remote_db = Database::open_in_memory().expect("remote db");
    let remote_orch = Orchestrator::new(remote_db, OrchestratorConfig::default());
    let remote_registry = ProviderRegistry::new();
    let remote_pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    remote_registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(remote_pi)),
        "Pi",
        true,
    );
    let remote_state = AppState::new(
        remote_orch.clone(),
        remote_registry,
        "127.0.0.1:0".parse().unwrap(),
    );
    let (remote_token, _) = issue_token(&remote_state);
    let remote_meta = remote_orch.get_or_init_environment_meta().unwrap();
    let remote_proj = ProjectId::new("proj_remote_build");
    let remote_root = tmp.path().join("remote-repo");
    std::fs::create_dir_all(&remote_root).unwrap();
    assert_eq!(
        remote_orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: remote_proj.clone(),
                title: "Remote Build Repo".to_owned(),
                workspace_root: remote_root.to_string_lossy().to_string(),
                default_model_selection: Some(test_model()),
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let remote_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let remote_addr = remote_listener.local_addr().unwrap();
    let remote_app = build_router(remote_state.clone());
    let remote_handle = tokio::spawn(async move {
        let _ = axum::serve(remote_listener, remote_app).await;
    });

    // 2. Spin up Local server with a Topic Lead and paired PeerLink.
    let local_db = Database::open(tmp.path().join("local.db")).expect("local db");
    let local_orch = Orchestrator::new(local_db, OrchestratorConfig::default());
    local_orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));
    let local_registry = ProviderRegistry::new();
    let local_pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    local_registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(local_pi)),
        "Pi",
        true,
    );
    let local_state = AppState::new(
        local_orch.clone(),
        local_registry,
        "127.0.0.1:0".parse().unwrap(),
    );
    let (_, local_session_id) = issue_token(&local_state);
    let local_app = build_router(local_state.clone());

    {
        let db = local_orch.db().lock().unwrap();
        let link = PeerLinkRecord {
            id: PeerLinkId::new("link_build_box"),
            peer_environment_id: remote_meta.environment_id.clone(),
            peer_name: "Build Box".to_owned(),
            peer_base_url: format!("http://{remote_addr}"),
            max_runtime_mode: RuntimeMode::Auto,
            access_token_hint: "tok_hint".to_owned(),
            created_at: IsoDateTime::now(),
            revoked_at: None,
            last_checked_at: None,
            last_reachable_at: None,
            last_error: None,
        };
        PeerStore::insert_peer_link(db.connection(), &link, &remote_token).unwrap();
    }

    let topic_id = TopicId::new("topic_peer");
    let lead_tid = ThreadId::new("th_lead_peer");
    assert_eq!(
        local_orch
            .dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: topic_id.clone(),
                slug: "peer-topic".to_owned(),
                title: "Peer Topic".to_owned(),
                brief_md: "Coordinate remote build.".to_owned(),
                lead_thread_id: lead_tid.clone(),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: test_model(),
                lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
                max_auto_turns_per_human_turn: Some(15),
                projects: Vec::new(),
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );

    let lead_run = RunId::generate();
    assert_eq!(
        local_orch
            .dispatch_with_session(
                OrchestrationCommand::RunSendMessage {
                    command_id: CommandId::generate(),
                    thread_id: lead_tid.clone(),
                    run_id: lead_run.clone(),
                    text: "Run build on Build Box".to_owned(),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    model_selection: None,
                    queue_if_running: true,
                    fresh_context: false,
                    restart_active: false,
                    attachments: Vec::new(),
                    output_schema: None,
                },
                RuntimeMode::FullAccess,
                Some(local_session_id),
            )
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );

    let lead_token = local_state
        .mcp_registry
        .prepare_run(&lead_tid, &lead_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();

    // 2a. Blind contextPolicy on remote peer MUST be rejected honestly.
    let (_, blind_remote) = mcp_call(
        &local_app,
        &lead_token,
        "delegate_task",
        json!({
            "task": "blind remote review",
            "environmentId": remote_meta.environment_id,
            "projectId": remote_proj,
            "contextPolicy": "blind"
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&blind_remote),
        "remote blind delegation must be rejected: {blind_remote}"
    );

    // 2b. Paused Topic MUST block remote delegation.
    assert_eq!(
        local_orch
            .dispatch(OrchestrationCommand::TopicUpdate {
                command_id: CommandId::generate(),
                topic_id: topic_id.clone(),
                expected_revision: None,
                title: None,
                lead_mode: None,
                strict_enforcement: None,
                worker_runtime_ceiling: None,
                auto_dream_enabled: None,
                automation_paused: Some(true),
                max_auto_turns_per_human_turn: None,
                default_model_selection: None,
                clear_default_model: false,
                status: None,
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let (_, paused_remote) = mcp_call(
        &local_app,
        &lead_token,
        "delegate_task",
        json!({
            "task": "blocked while paused",
            "environmentId": remote_meta.environment_id,
            "projectId": remote_proj
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&paused_remote),
        "paused topic must block remote delegation: {paused_remote}"
    );

    // 2c. Resume Topic and delegate to real loopback Remote Peer -> succeeds!
    assert_eq!(
        local_orch
            .dispatch(OrchestrationCommand::TopicUpdate {
                command_id: CommandId::generate(),
                topic_id: topic_id.clone(),
                expected_revision: None,
                title: None,
                lead_mode: None,
                strict_enforcement: None,
                worker_runtime_ceiling: None,
                auto_dream_enabled: None,
                automation_paused: Some(false),
                max_auto_turns_per_human_turn: None,
                default_model_selection: None,
                clear_default_model: false,
                status: None,
            })
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let mut initial_shell = local_orch.hub().subscribe_shell_raw();
    let (_, ok_remote) = mcp_call(
        &local_app,
        &lead_token,
        "delegate_task",
        json!({
            "task": "run cargo check on build box",
            "title": "Remote Build Check",
            "environmentId": remote_meta.environment_id,
            "projectId": remote_proj
        }),
    )
    .await;
    assert!(
        !is_mcp_tool_error(&ok_remote),
        "active topic lead remote delegation should succeed: {ok_remote}"
    );
    let remote_records = {
        let db = local_orch.db().lock().unwrap();
        PeerStore::list_remote_delegations(db.connection(), &lead_tid).unwrap()
    };
    assert_eq!(remote_records.len(), 1);
    assert_eq!(
        remote_records[0].target_environment_id,
        remote_meta.environment_id
    );
    let remote_tid = remote_records[0].remote_thread_id.clone().unwrap();
    let remote_rid = remote_records[0].remote_run_id.clone().unwrap();
    let remote_task_id = remote_records[0].task_id.clone();

    // 2d. P1-1: Verify remote Worker preserves source_topic_id and blocks delegate_task in tools/list.
    let remote_shell = remote_orch.get_thread_shell(&remote_tid).unwrap().unwrap();
    assert_eq!(
        remote_shell.link_origin.as_ref().and_then(|o| o.source_topic_id.as_ref()),
        Some(&topic_id)
    );
    let remote_mcp_tok = remote_state
        .mcp_registry
        .prepare_run(&remote_tid, &remote_rid)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();
    let remote_router = build_router(remote_state.clone());
    let list_resp = remote_router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {remote_mcp_tok}"))
                .body(Body::from(
                    json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let list_json: Value = serde_json::from_slice(
        &axum::body::to_bytes(list_resp.into_body(), usize::MAX).await.unwrap(),
    )
    .unwrap();
    let advertised: Vec<&str> = list_json
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str))
        .collect();
    assert!(
        !advertised.contains(&"delegate_task"),
        "remote Topic Worker must not advertise delegate_task: {advertised:?}"
    );
    // Remote Topic Worker MUST also be blocked from inline secret delivery.
    let remote_router2 = build_router(remote_state.clone());
    let (_, inline_secret_res) = mcp_call(
        &remote_router2,
        &remote_mcp_tok,
        "request_secret",
        json!({
            "label": "API Key",
            "reason": "test",
            "delivery": "inline"
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&inline_secret_res),
        "remote Topic Worker must be denied inline secret delivery: {inline_secret_res}"
    );

    // 2e. P1-2: Remote RuntimeRequestOpened enters both remote and local Needs You under source Topic.
    // Finish the relay's initial sync before deliberately overlapping the next one.
    assert!(next_attention(&mut initial_shell).await.1.is_empty());
    // Hold a local refresh after it read the old WAL snapshot but before it can
    // publish. The peer may commit meanwhile, without advancing the event cursor.
    let mut shell = local_orch.hub().subscribe_shell_raw();
    let (resume, refresh) = pause_local_attention_refresh(&local_orch);
    remote_orch
        .ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
            thread_id: remote_tid.clone(),
            run_id: remote_rid.clone(),
            request_id: cgear_contracts::RequestId::new("req_remote_cmd_1"),
            native_request_id: None,
            kind: cgear_contracts::RuntimeRequestKind::Command,
            prompt: Some("Run cargo test".to_owned()),
            reason: None,
            tool_name: Some("bash".to_owned()),
            input: None,
            questions: Vec::new(),
            created_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    {
        let rdb = remote_orch.db().lock().unwrap();
        let r_att = cgear_core::ProjectionStore::list_pending_attention(rdb.connection()).unwrap();
        assert_eq!(r_att.len(), 1);
        assert_eq!(r_att[0].topic_id.as_ref(), Some(&topic_id));
    }
    // Background relay must surface the request without a task_status call.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let attention = local_orch
                .with_read_connection(cgear_core::ProjectionStore::list_pending_attention)
                .unwrap();
            if attention
                .iter()
                .any(|item| item.request_id == "req_remote_cmd_1")
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("remote attention was not pushed");
    resume.send(()).unwrap();
    refresh.join().unwrap();
    let (seq, before) = next_attention(&mut shell).await;
    assert!(before.is_empty(), "local refresh must publish first");
    let (peer_seq, after) = next_attention(&mut shell).await;
    assert_eq!(peer_seq, seq);
    assert!(after.iter().any(|item| item.request_id == "req_remote_cmd_1"));
    let (_, status_res) = mcp_call(
        &local_app,
        &lead_token,
        "task_status",
        json!({ "taskId": remote_task_id }),
    )
    .await;
    assert!(!is_mcp_tool_error(&status_res), "task_status failed: {status_res}");
    {
        let ldb = local_orch.db().lock().unwrap();
        let l_att = cgear_core::ProjectionStore::list_pending_attention(ldb.connection()).unwrap();
        assert_eq!(l_att.len(), 1);
        assert_eq!(l_att[0].topic_id.as_ref(), Some(&topic_id));
        assert_eq!(l_att[0].thread_id, remote_tid);
        assert_eq!(l_att[0].request_id, "req_remote_cmd_1");
        assert_eq!(
            l_att[0].target_environment_id.as_ref(),
            Some(&remote_meta.environment_id)
        );
    }

    // 2f. P1-3: Concurrent duplicate clientRequestId MUST NOT create duplicate remote threads.
    let (dup_a, dup_b) = tokio::join!(
        mcp_call(
            &local_app,
            &lead_token,
            "delegate_task",
            json!({
                "task": "concurrent idempotent check",
                "clientRequestId": "peer-dedup-1",
                "environmentId": remote_meta.environment_id,
                "projectId": remote_proj
            }),
        ),
        mcp_call(
            &local_app,
            &lead_token,
            "delegate_task",
            json!({
                "task": "concurrent idempotent check",
                "clientRequestId": "peer-dedup-1",
                "environmentId": remote_meta.environment_id,
                "projectId": remote_proj
            }),
        ),
    );
    assert!(!is_mcp_tool_error(&dup_a.1), "dup_a failed: {}", dup_a.1);
    assert!(!is_mcp_tool_error(&dup_b.1), "dup_b failed: {}", dup_b.1);
    let records_after = {
        let db = local_orch.db().lock().unwrap();
        PeerStore::list_remote_delegations(db.connection(), &lead_tid).unwrap()
    };
    assert_eq!(records_after.len(), 2, "concurrent duplicate must only add 1 record");
    let remote_threads_count: i64 = {
        let rdb = remote_orch.db().lock().unwrap();
        rdb.connection()
            .query_row("SELECT COUNT(*) FROM threads", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(remote_threads_count, 2, "concurrent duplicate must not spawn extra remote threads");

    remote_handle.abort();
}
