use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};

use anyhow::Result;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use cgear_contracts::{
    Actor, CommandId, CreationSource, EnvironmentId, HandoffId, HandoffTransferPayload,
    InteractionMode, IsoDateTime, LinkOrigin, ModelSelection, OrchestrationCommand, PeerLinkId,
    ProjectId, ProviderInstanceId, RuntimeMode, ThreadHandoffMode, ThreadHandoffRecord,
    ThreadHandoffStatus, ThreadId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::peer_http::PeerHttpClient;
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::net::TcpListener;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestServer {
    base_url: String,
    admin_token: String,
    state: AppState,
    env_id: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_test_server(data_dir: &Path, name: &str) -> Result<TestServer> {
    std::fs::create_dir_all(data_dir)?;
    let db = Database::open(&data_dir.join("cgear.db"))?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: name.to_owned(),
            ..Default::default()
        },
    );
    let meta = orchestrator.get_or_init_environment_meta()?;
    let registry = ProviderRegistry::new();
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        data_dir.join("worktrees"),
    );

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("test-admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };
    let descriptor = cgear_contracts::EnvironmentDescriptor {
        environment_id: meta.environment_id.clone(),
        name: meta.display_name.clone(),
        version: state.version.clone(),
        protocol_version: 1,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        providers: Vec::new(),
    };
    let exchange = {
        let mut db = orchestrator.db().lock().expect("db lock");
        exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: invite.code,
                device_label: "admin".to_owned(),
                device_os: None,
                device_type: None,
            },
            descriptor,
        )?
    };

    let server_state = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    Ok(TestServer {
        base_url: format!("http://{addr}"),
        admin_token: exchange.access_token,
        state,
        env_id: meta.environment_id.to_string(),
        task,
    })
}

fn issue_token(server: &TestServer, label: &str, max_mode: RuntimeMode) -> Result<String> {
    let meta = server.state.orchestrator.get_or_init_environment_meta()?;
    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some(label.to_owned()),
            default_scopes(),
            max_mode,
            600,
        )?
    };
    let descriptor = cgear_contracts::EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: server.state.version.clone(),
        protocol_version: 1,
        listen_addr: server.state.listen_addr.clone(),
        requires_pairing: true,
        providers: Vec::new(),
    };
    let mut db = server.state.orchestrator.db().lock().expect("db lock");
    let exchange = exchange_invite(
        &mut db,
        &cgear_contracts::PairingExchangeRequest {
            code: invite.code,
            device_label: label.to_owned(),
            device_os: None,
            device_type: Some("peer-server".to_owned()),
        },
        descriptor,
    )?;
    Ok(exchange.access_token)
}

async fn create_project_and_thread(
    server: &TestServer,
    project_id: &str,
    workspace_root: &Path,
    thread_id: &str,
    runtime_mode: RuntimeMode,
) -> Result<()> {
    std::fs::create_dir_all(workspace_root)?;
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("pi-mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    };
    server
        .state
        .orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::new(project_id),
            title: project_id.to_owned(),
            workspace_root: workspace_root.to_string_lossy().into_owned(),
            default_model_selection: Some(model.clone()),
        })
        .await?;
    server
        .state
        .orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: ThreadId::new(thread_id),
            project_id: ProjectId::new(project_id),
            title: thread_id.to_owned(),
            model_selection: model,
            runtime_mode,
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
        .await?;
    Ok(())
}

async fn pair_peer(
    client: &PeerHttpClient,
    source: &TestServer,
    target: &TestServer,
    max_mode: RuntimeMode,
    mode_str: &str,
) -> Result<String> {
    let invite = {
        let mut db = target.state.orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("peer-link".to_owned()),
            default_scopes(),
            max_mode,
            600,
        )?
    };
    let target_addr: std::net::SocketAddr = target.state.listen_addr.parse()?;
    let resp: Value = client
        .post(&format!("{}/api/peer-links/pair", source.base_url))
        .bearer_auth(&source.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": target_addr.port(),
            "useTls": false,
            "code": invite.code,
            "label": "peer",
            "maxRuntimeMode": mode_str,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    Ok(resp["id"].as_str().unwrap().to_owned())
}

#[tokio::test]
async fn limited_link_handoff_arrives_fenced_and_blocks_onward_handoff() -> Result<()> {
    let tmp = TempDir::new("cgear-a22-limited");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    create_project_and_thread(
        &srv_a,
        "proj_a",
        &tmp.path().join("repo-a"),
        "thr_a22_limited",
        RuntimeMode::FullAccess,
    )
    .await?;
    create_project_and_thread(
        &srv_b,
        "proj_b",
        &tmp.path().join("repo-b"),
        "thr_b_dummy",
        RuntimeMode::FullAccess,
    )
    .await?;

    let link_a_to_b = pair_peer(
        &client,
        &srv_a,
        &srv_b,
        RuntimeMode::AutoAcceptEdits,
        "auto-accept-edits",
    )
    .await?;
    let link_b_to_a = pair_peer(
        &client,
        &srv_b,
        &srv_a,
        RuntimeMode::FullAccess,
        "full-access",
    )
    .await?;

    let start_resp = client
        .post(&format!(
            "{}/api/threads/thr_a22_limited/handoff/start",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_a_to_b,
            "targetProjectId": "proj_b",
            "mode": "conversation-only"
        }))
        .send()
        .await?
        .error_for_status()?;
    let started: Value = start_resp.json()?;
    assert_eq!(started["status"], "released");

    // Arrives on B in approval-required with server-derived fenced LinkOrigin.
    let b_detail: Value = client
        .get(&format!("{}/api/threads/thr_a22_limited", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_detail["thread"]["runtimeMode"], "approval-required");
    assert_eq!(b_detail["thread"]["linkOrigin"]["fenced"], true);
    assert!(
        b_detail["thread"]["linkOrigin"]["linkId"]
            .as_str()
            .unwrap()
            .starts_with("session:"),
        "expected server-derived session linkId, got {}",
        b_detail["thread"]["linkOrigin"]
    );

    let limited_token = issue_token(&srv_b, "limited", RuntimeMode::AutoAcceptEdits)?;
    let denied = client
        .post(&format!(
            "{}/api/threads/thr_a22_limited/handoff/adopt",
            srv_b.base_url
        ))
        .bearer_auth(&limited_token)
        .json(&json!({"linkId": b_detail["thread"]["linkOrigin"]["linkId"]}))
        .send()
        .await?;
    assert_eq!(denied.status(), 403);

    // Attempting to move onward from B over a broader FullAccess link must fail with 403.
    let refused_resp = client
        .post(&format!(
            "{}/api/threads/thr_a22_limited/handoff/start",
            srv_b.base_url
        ))
        .bearer_auth(&srv_b.admin_token)
        .json(&json!({
            "linkId": link_b_to_a,
            "targetProjectId": "proj_a",
            "mode": "conversation-only"
        }))
        .send()
        .await?;
    assert_eq!(refused_resp.status(), 403);
    let refused_body: Value = refused_resp.json()?;
    assert_eq!(refused_body["code"], "handoff_origin_fenced");

    // Thread handoff state on B remains adopted (not locked into offered/released).
    let b_after: Value = client
        .get(&format!("{}/api/threads/thr_a22_limited", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(b_after["thread"]["handoff"]["status"], "adopted");
    Ok(())
}

#[tokio::test]
async fn receive_derives_origin_and_mode_limits_from_session_and_rejects_spoofing() -> Result<()> {
    let tmp = TempDir::new("cgear-a22-receive");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("host-b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    create_project_and_thread(
        &srv_a,
        "proj_a",
        &tmp.path().join("repo-a"),
        "thr_template",
        RuntimeMode::FullAccess,
    )
    .await?;
    create_project_and_thread(
        &srv_b,
        "proj_b",
        &tmp.path().join("repo-b"),
        "thr_local_b",
        RuntimeMode::FullAccess,
    )
    .await?;

    let full_token = issue_token(&srv_b, "peer-full", RuntimeMode::FullAccess)?;
    let limited_token = issue_token(&srv_b, "peer-limited", RuntimeMode::AutoAcceptEdits)?;

    let make_payload = |handoff_id: &str,
                        thread_id: &str,
                        target_env: &str,
                        status: ThreadHandoffStatus,
                        link_origin: Option<LinkOrigin>|
     -> HandoffTransferPayload {
        let mut shell = srv_a
            .state
            .orchestrator
            .get_thread_shell(&ThreadId::new("thr_template"))
            .unwrap()
            .unwrap();
        shell.id = ThreadId::new(thread_id);
        shell.link_origin = link_origin;
        let now = IsoDateTime::now();
        shell.handoff = Some(ThreadHandoffRecord {
            id: HandoffId::new(handoff_id),
            thread_id: shell.id.clone(),
            mode: ThreadHandoffMode::ConversationOnly,
            status,
            source_environment_id: EnvironmentId::new(srv_a.env_id.clone()),
            target_environment_id: EnvironmentId::new(target_env),
            target_project_id: Some(ProjectId::new("proj_b")),
            summary: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
        });
        HandoffTransferPayload {
            handoff_id: HandoffId::new(handoff_id),
            thread: shell,
            transcript_items: Vec::new(),
            portable_context: String::new(),
            workspace_bundle: None,
            target_project_id: Some(ProjectId::new("proj_b")),
        }
    };

    // 1. Full-access session cannot spoof another linkId in payload.
    let spoof_payload = make_payload(
        "ho_spoof",
        "thr_spoof_http",
        &srv_b.env_id,
        ThreadHandoffStatus::Offered,
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env_evil"),
            link_id: PeerLinkId::new("peer_evil"),
            fenced: false,
        }),
    );
    client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&full_token)
        .json(&spoof_payload)
        .send()
        .await?
        .error_for_status()?;
    let detail: Value = client
        .get(&format!("{}/api/threads/thr_spoof_http", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert!(
        detail["thread"]["linkOrigin"]["linkId"]
            .as_str()
            .unwrap()
            .starts_with("session:")
    );
    assert_eq!(detail["thread"]["linkOrigin"]["fenced"], false);

    // 2. Full-access session with narrowing X-CGEAR-Mode-Limit header becomes fenced.
    let narrowed_payload = make_payload(
        "ho_narrow",
        "thr_narrow_http",
        &srv_b.env_id,
        ThreadHandoffStatus::Offered,
        None,
    );
    client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&full_token)
        .header("x-cgear-mode-limit", "auto")
        .json(&narrowed_payload)
        .send()
        .await?
        .error_for_status()?;
    let narrowed_detail: Value = client
        .get(&format!("{}/api/threads/thr_narrow_http", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(narrowed_detail["thread"]["linkOrigin"]["fenced"], true);

    // 3. Limited session sending X-CGEAR-Mode-Limit: full-access CANNOT widen ceiling.
    let widen_payload = make_payload(
        "ho_widen",
        "thr_widen_http",
        &srv_b.env_id,
        ThreadHandoffStatus::Offered,
        None,
    );
    client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&limited_token)
        .header("x-cgear-mode-limit", "full-access")
        .json(&widen_payload)
        .send()
        .await?
        .error_for_status()?;
    let widen_detail: Value = client
        .get(&format!("{}/api/threads/thr_widen_http", srv_b.base_url))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(widen_detail["thread"]["linkOrigin"]["fenced"], true);

    // 4. Full-access session cannot strip fenced=true carried by payload.
    let keep_fenced_payload = make_payload(
        "ho_keep_fenced",
        "thr_keep_fenced_http",
        &srv_b.env_id,
        ThreadHandoffStatus::Offered,
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env_earlier"),
            link_id: PeerLinkId::new("session:earlier"),
            fenced: true,
        }),
    );
    client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&full_token)
        .json(&keep_fenced_payload)
        .send()
        .await?
        .error_for_status()?;
    let keep_fenced_detail: Value = client
        .get(&format!(
            "{}/api/threads/thr_keep_fenced_http",
            srv_b.base_url
        ))
        .bearer_auth(&srv_b.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(keep_fenced_detail["thread"]["linkOrigin"]["fenced"], true);

    // 5. Invalid X-CGEAR-Mode-Limit returns 400.
    let bad_hdr = client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&full_token)
        .header("x-cgear-mode-limit", "bogus")
        .json(&make_payload(
            "ho_bad_hdr",
            "thr_bad_hdr",
            &srv_b.env_id,
            ThreadHandoffStatus::Offered,
            None,
        ))
        .send()
        .await?;
    assert_eq!(bad_hdr.status(), 400);

    // 6. Active handoff targeting another environment returns 403 handoff_target_mismatch.
    let wrong_env = client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&full_token)
        .json(&make_payload(
            "ho_wrong_env",
            "thr_wrong_env",
            "env_someone_else",
            ThreadHandoffStatus::Released,
            None,
        ))
        .send()
        .await?;
    assert_eq!(wrong_env.status(), 403);
    assert_eq!(
        wrong_env.json::<Value>()?["code"],
        "handoff_target_mismatch"
    );

    // 7. Limited session cannot overwrite an existing local thread not handed off to it.
    let hijack = client
        .post(&format!("{}/api/peer/handoff/receive", srv_b.base_url))
        .bearer_auth(&limited_token)
        .json(&make_payload(
            "ho_hijack",
            "thr_local_b",
            &srv_b.env_id,
            ThreadHandoffStatus::Released,
            None,
        ))
        .send()
        .await?;
    assert_eq!(hijack.status(), 403);
    assert_eq!(hijack.json::<Value>()?["code"], "handoff_origin_fenced");

    Ok(())
}

#[tokio::test]
async fn handoff_start_narrows_exported_runtime_mode_to_link_and_caller_ceiling() -> Result<()> {
    let tmp = TempDir::new("cgear-a22-outbound");
    let srv_a = spawn_test_server(&tmp.path().join("host-a"), "Host-A").await?;
    let client = PeerHttpClient::default();

    create_project_and_thread(
        &srv_a,
        "proj_a",
        &tmp.path().join("repo-a"),
        "thr_full",
        RuntimeMode::FullAccess,
    )
    .await?;

    // Minimal loopback stub capturing the outbound HandoffTransferPayload.
    let captured: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    let app = Router::new()
        .route(
            "/api/peer/handoff/receive",
            post(
                |State(store): State<Arc<Mutex<Option<Value>>>>, Json(body): Json<Value>| async move {
                    if body["targetProjectId"] == "reject" {
                        return (axum::http::StatusCode::FORBIDDEN, Json(json!({
                            "code": "handoff_origin_fenced",
                            "message": "Origin is restricted",
                            "retryable": false
                        })));
                    }
                    let first = store.lock().expect("store lock").replace(body.clone()).is_none();
                    let now = IsoDateTime::now();
                    (axum::http::StatusCode::OK, Json(json!({
                        "id": body["handoffId"],
                        "threadId": body["thread"]["id"],
                        "mode": "conversation-only",
                        "status": "adopted",
                        "sourceEnvironmentId": body["thread"]["handoff"]["sourceEnvironmentId"],
                        "targetProjectId": if first { json!("wrong") } else { body["targetProjectId"].clone() },
                        "targetEnvironmentId": "env_stub",
                        "createdAt": now.as_str(),
                        "updatedAt": now.as_str(),
                    })))
                },
            ),
        )
        .with_state(captured.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let stub_addr = listener.local_addr()?;
    let stub_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // Register a peer link with max_runtime_mode = auto-accept-edits.
    let link_id = PeerLinkId::new("peer_stub");
    {
        let db = srv_a.state.orchestrator.db().lock().expect("db lock");
        cgear_core::PeerStore::insert_peer_link(
            db.connection(),
            &cgear_contracts::PeerLinkRecord {
                id: link_id.clone(),
                peer_environment_id: EnvironmentId::new("env_stub"),
                peer_name: "stub".to_owned(),
                peer_base_url: format!("http://{stub_addr}"),
                max_runtime_mode: RuntimeMode::AutoAcceptEdits,
                access_token_hint: "...stub".to_owned(),
                created_at: IsoDateTime::now(),
                revoked_at: None,
            },
            "stub-token",
        )?;
    }

    // A structured 403 is a definitive rejection even without HTTP status text in the body.
    let refused = client
        .post(&format!(
            "{}/api/threads/thr_full/handoff/start",
            srv_a.base_url
        ))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": "reject",
            "mode": "conversation-only"
        }))
        .send()
        .await?;
    assert_eq!(refused.status(), 502);
    assert_eq!(refused.json::<Value>()?["code"], "handoff_rejected_by_peer");
    let thread = srv_a
        .state
        .orchestrator
        .get_thread_shell(&ThreadId::new("thr_full"))?
        .unwrap();
    assert_eq!(thread.handoff.unwrap().status, ThreadHandoffStatus::Failed);

    // Then verify an even stricter caller ceiling (approval-required) wins over the link ceiling.
    let caller_token = issue_token(&srv_a, "narrow-caller", RuntimeMode::ApprovalRequired)?;
    let send = || client
        .post(&format!(
            "{}/api/threads/thr_full/handoff/start",
            srv_a.base_url
        ))
        .bearer_auth(&caller_token)
        .json(&json!({
            "linkId": link_id,
            "targetProjectId": "proj_stub",
            "mode": "conversation-only"
        }))
        .send();
    // A successful HTTP response with a different destination is not an acknowledgement.
    let wrong = send().await?;
    assert_eq!(wrong.status(), 502);
    assert_eq!(wrong.json::<Value>()?["code"], "handoff_transfer_failed");
    let pending = srv_a.state.orchestrator.get_thread_shell(&ThreadId::new("thr_full"))?
        .unwrap().handoff.unwrap();
    assert_eq!(pending.status, ThreadHandoffStatus::Released);
    assert!(pending.error.is_some());
    let resp = send()
        .await?
        .error_for_status()?;
    assert_eq!(resp.json::<Value>()?["status"], "released");

    let payload = captured
        .lock()
        .expect("store lock")
        .clone()
        .expect("stub received handoff payload");
    assert_eq!(
        payload["thread"]["runtimeMode"], "approval-required",
        "exported runtimeMode must be narrowed by both link and caller ceilings"
    );

    stub_task.abort();
    Ok(())
}

#[tokio::test]
async fn lifecycle_releases_thread_authorization_even_without_worker() -> Result<()> {
    use cgear_contracts::{CommandReceiptStatus, RunId};
    use cgear_core::McpSessionFactory;

    let dir = TempDir::new("thread-auth-lifecycle");
    let server = spawn_test_server(dir.path(), "local").await?;
    create_project_and_thread(&server, "p", &dir.path().join("project"), "t", RuntimeMode::FullAccess).await?;
    let thread_id = ThreadId::new("t");
    let orch = &server.state.orchestrator;
    let sessions = &server.state.mcp_registry;
    let mut previous: Option<String> = None;
    for archive in [true, false] {
        let run_id = RunId::generate();
        let receipt = orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "test".into(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            attachments: vec![],
        }).await?;
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
        let env = sessions.prepare_run(&thread_id, &run_id).await?;
        let current = env.env["CGEAR_MCP_BEARER_TOKEN"].clone();
        assert!(sessions.resolve(&current).is_some());
        if let Some(ref old) = previous {
            assert!(sessions.resolve(old).is_none());
        }
        let command = if archive {
            OrchestrationCommand::ThreadArchive {
                command_id: CommandId::generate(), thread_id: thread_id.clone(),
            }
        } else {
            OrchestrationCommand::ThreadDelete {
                command_id: CommandId::generate(), thread_id: thread_id.clone(),
            }
        };
        assert_eq!(orch.dispatch(command).await?.status, CommandReceiptStatus::Accepted);
        assert_eq!(sessions.active_count(), 0);
        assert!(sessions.prepare_run(&thread_id, &run_id).await.is_err());
        if archive {
            orch.dispatch(OrchestrationCommand::ThreadUnarchive {
                command_id: CommandId::generate(), thread_id: thread_id.clone(),
            }).await?;
        }
        previous = Some(current);
    }
    Ok(())
}
#[tokio::test]
async fn startup_retries_only_authorized_exports_and_verifies_receipt() -> Result<()> {
    use std::time::Duration;
    let tmp = TempDir::new("cgear-handoff-recovery");
    let dir = tmp.path().join("a");
    let srv = spawn_test_server(&dir, "A").await?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let link = PeerLinkId::new("linked");
    {
        let db = srv.state.orchestrator.db().lock().unwrap();
        cgear_core::PeerStore::insert_peer_link(
            db.connection(),
            &cgear_contracts::PeerLinkRecord {
                id: link.clone(),
                peer_environment_id: EnvironmentId::new("destination"),
                peer_name: "B".into(),
                peer_base_url: format!("http://{addr}"),
                max_runtime_mode: RuntimeMode::FullAccess,
                access_token_hint: "...stub".into(),
                created_at: IsoDateTime::now(),
                revoked_at: None,
            },
            "stub-token",
        )?;
    }
    let unavailable = tokio::spawn(async move {
        let app = Router::new().fallback(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE });
        let _ = axum::serve(listener, app).await;
    });
    let client = PeerHttpClient::default();
    for name in ["revoked", "expired", "read_only", "active"] {
        create_project_and_thread(
            &srv,
            name,
            &tmp.path().join(name),
            name,
            RuntimeMode::FullAccess,
        )
        .await?;
        let token = issue_token(&srv, name, RuntimeMode::ApprovalRequired)?;
        let response = client
            .post(&format!(
                "{}/api/threads/{name}/handoff/start",
                srv.base_url
            ))
            .bearer_auth(&token)
            .json(&json!({"linkId":link,"mode":"conversation-only","targetProjectId":"dest"}))
            .send()
            .await?;
        assert_eq!(response.status(), 502);
        let db = srv.state.orchestrator.db().lock().unwrap();
        let session = cgear_server::authenticate_bearer(&db, &token)?.session_id;
        match name {
            "revoked" => {
                assert!(cgear_server::revoke_session(&db, &session)?);
            }
            "expired" => {
                db.connection().execute("UPDATE auth_sessions SET expires_at='2000-01-01T00:00:00Z' WHERE session_id=?1", [session.as_str()])?;
            }
            "read_only" => {
                db.connection().execute(
                    "UPDATE auth_sessions SET scopes_json='[]' WHERE session_id=?1",
                    [session.as_str()],
                )?;
            }
            _ => (),
        }
    }
    unavailable.abort();
    let _ = unavailable.await;
    drop(srv);
    let received = Arc::new(Mutex::new(Vec::<String>::new()));
    let calls = received.clone();
    let listener = TcpListener::bind(addr).await?;
    let peer = tokio::spawn(async move {
        let app = Router::new().route(
            "/api/peer/handoff/receive",
            post(move |Json(body): Json<Value>| async move {
                let mut receipt = body["thread"]["handoff"].clone();
                calls
                    .lock()
                    .unwrap()
                    .push(body["thread"]["id"].as_str().unwrap().to_string());
                assert_eq!(body["thread"]["runtimeMode"], "approval-required");
                receipt["status"] = json!("adopted");
                Json(receipt)
            }),
        );
        let _ = axum::serve(listener, app).await;
    });
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let state = AppState::new_with_worktrees_root(
        Orchestrator::new(
            Database::open(&dir.join("cgear.db"))?,
            OrchestratorConfig::default(),
        ),
        ProviderRegistry::new(),
        listener.local_addr()?,
        dir.join("worktrees"),
    );
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(cgear_server::start_server_with_shutdown(
        listener,
        state.clone(),
        async move {
            let _ = stopped.await;
        },
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let record = state
                .orchestrator
                .get_thread_shell(&ThreadId::new("active"))
                .unwrap()
                .unwrap()
                .handoff
                .unwrap();
            if record.error.is_none() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    stop.send(()).unwrap();
    server.await??;
    peer.abort();
    assert_eq!(*received.lock().unwrap(), ["active"]);
    let db = state.orchestrator.db().lock().unwrap();
    for table in ["pending_handoff_exports", "handoff_retry_authority"] {
        let count: i64 =
            db.connection()
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?;
        assert_eq!(count, 3, "{table}");
    }
    Ok(())
}
