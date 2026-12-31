//! Peer link access boundaries and "connect then act" client pairing across two isolated
//! Direct-IP hosts: A links one way to B, and a person paired only with A asks A for a
//! one-time code to pair their client with B.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Result;
use cgear_contracts::{
    Actor, AuthScope, CommandId, CommandReceiptStatus, CreationSource, InteractionMode,
    ModelSelection, OrchestrationCommand, PeerClientPairingGrant, PeerLinkRecord, ProjectId,
    ProviderInstanceId, RuntimeMode, ThreadId,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, PeerStore, ProviderRegistry,
};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::peer_http::{PeerHttpClient, PeerHttpResponse};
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

struct Host {
    base_url: String,
    port: u16,
    admin_token: String,
    state: AppState,
    env_id: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Host {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_host(data_dir: &Path, name: &str) -> Result<Host> {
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
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let state = AppState::new_with_worktrees_root(
        orchestrator,
        ProviderRegistry::new(),
        addr,
        data_dir.join("worktrees"),
    );
    let state_for_server = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, state_for_server).await;
    });
    let base_url = format!("http://{addr}");
    let admin_token = pair_client(&state, &base_url, default_scopes(), RuntimeMode::FullAccess).await?;
    Ok(Host {
        base_url,
        port: addr.port(),
        admin_token,
        state,
        env_id: meta.environment_id.to_string(),
        task,
    })
}

/// Mints an invite directly in the host database and exchanges it like a client device.
async fn pair_client(
    state: &AppState,
    base_url: &str,
    scopes: Vec<AuthScope>,
    mode: RuntimeMode,
) -> Result<String> {
    let invite = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        create_invite(&mut db, Some("client".to_owned()), scopes, mode, 600)?
    };
    let body: Value = PeerHttpClient::default()
        .post(&format!("{base_url}/api/pairing/exchange"))
        .json(&json!({ "code": invite.code, "deviceLabel": "phone" }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    Ok(body["accessToken"].as_str().expect("accessToken").to_owned())
}

async fn call(method: &str, url: &str, token: &str, body: Option<Value>) -> Result<PeerHttpResponse> {
    let mut request = PeerHttpClient::default().request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.send().await
}

fn error_code(response: &PeerHttpResponse) -> String {
    response.json::<Value>().ok().and_then(|v| v["code"].as_str().map(str::to_owned)).unwrap_or_default()
}

/// Links `a` to `b` one way through A's HTTP route, as a person on A would.
async fn link(a: &Host, b: &Host, link_mode: RuntimeMode, max_runtime_mode: Option<&str>) -> Result<PeerLinkRecord> {
    let invite = {
        let mut db = b.state.orchestrator.db().lock().expect("db lock");
        create_invite(&mut db, Some("link".to_owned()), default_scopes(), link_mode, 600)?
    };
    let mut body = json!({ "host": "127.0.0.1", "port": b.port, "code": invite.code });
    if let Some(mode) = max_runtime_mode {
        body["maxRuntimeMode"] = json!(mode);
    }
    let response = call("POST", &format!("{}/api/peer-links/pair", a.base_url), &a.admin_token, Some(body)).await?;
    assert!(response.is_success(), "link failed: {}", response.text());
    Ok(response.json()?)
}

fn link_token(a: &Host, record: &PeerLinkRecord) -> String {
    let db = a.state.orchestrator.db().lock().expect("db lock");
    PeerStore::get_peer_link_with_token(db.connection(), &record.id).unwrap().unwrap().1
}

fn link_count(host: &Host) -> usize {
    let db = host.state.orchestrator.db().lock().expect("db lock");
    PeerStore::list_peer_links(db.connection(), true).unwrap().len()
}

fn client_pairing_url(a: &Host, record: &PeerLinkRecord) -> String {
    format!("{}/api/peer-links/{}/client-pairing", a.base_url, record.id)
}

#[tokio::test]
async fn link_sessions_cannot_manage_access_on_the_linked_host() -> Result<()> {
    let (dir_a, dir_b) = (TempDir::new("cgear-pair-a"), TempDir::new("cgear-pair-b"));
    let a = spawn_host(dir_a.path(), "Host A").await?;
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let record = link(&a, &b, RuntimeMode::FullAccess, None).await?;
    let token = link_token(&a, &record);

    for (method, path, body) in [
        ("POST", "/api/invites", Some(json!({}))),
        ("GET", "/api/sessions", None),
        ("PUT", "/api/settings", Some(json!({ "allowPeerClientPairing": true }))),
        ("POST", "/api/peer-links/pair", Some(json!({ "host": "127.0.0.1", "port": a.port, "code": "x" }))),
    ] {
        let response = call(method, &format!("{}{path}", b.base_url), &token, body).await?;
        assert_eq!(response.status(), 403, "{method} {path} must be refused: {}", response.text());
    }
    // A link session still reads and operates threads.
    let projects = call("GET", &format!("{}/api/projects", b.base_url), &token, None).await?;
    assert!(projects.is_success());

    // Removing the link on A still ends A's session on B, without access management.
    let removed: Value = call("DELETE", &format!("{}/api/peer-links/{}", a.base_url, record.id), &a.admin_token, None)
        .await?
        .json()?;
    assert_eq!(removed["endedThere"], json!(true), "{removed}");
    let after = call("GET", &format!("{}/api/projects", b.base_url), &token, None).await?;
    assert_eq!(after.status(), 401);
    Ok(())
}

#[tokio::test]
async fn full_access_link_gets_a_client_code_within_the_callers_access() -> Result<()> {
    let (dir_a, dir_b) = (TempDir::new("cgear-pair-a"), TempDir::new("cgear-pair-b"));
    let a = spawn_host(dir_a.path(), "Host A").await?;
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let record = link(&a, &b, RuntimeMode::FullAccess, None).await?;

    // The person's phone on A holds fewer scopes and a lower mode than the link.
    let caller_scopes = vec![AuthScope::OrchestrationRead, AuthScope::AccessRead, AuthScope::AccessWrite];
    let phone = pair_client(&a.state, &a.base_url, caller_scopes.clone(), RuntimeMode::AutoAcceptEdits).await?;
    let response = call("POST", &client_pairing_url(&a, &record), &phone, None).await?;
    assert!(response.is_success(), "{}", response.text());
    let grant: PeerClientPairingGrant = response.json()?;
    assert_eq!(grant.environment_id.as_str(), b.env_id);
    assert_eq!(grant.base_url.as_deref(), Some(b.base_url.as_str()));
    assert_eq!(grant.scopes, caller_scopes);
    assert_eq!(grant.max_runtime_mode, RuntimeMode::AutoAcceptEdits);

    // The phone exchanges the code with B itself and gets exactly that access on B.
    let exchanged: Value = PeerHttpClient::default()
        .post(&format!("{}/api/pairing/exchange", b.base_url))
        .json(&json!({ "code": grant.code, "deviceLabel": "phone" }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(exchanged["environment"]["environmentId"], json!(b.env_id));
    assert_eq!(exchanged["scopes"], json!(["orchestration:read", "access:read", "access:write"]));
    assert_eq!(exchanged["maxRuntimeMode"], json!("auto-accept-edits"));
    let phone_on_b = exchanged["accessToken"].as_str().unwrap();
    let operate = call(
        "POST",
        &format!("{}/api/rpc/dispatch", b.base_url),
        phone_on_b,
        Some(json!({ "type": "projectCreate", "commandId": "cmd_1", "projectId": "p", "title": "p", "workspaceRoot": "/tmp" })),
    )
    .await?;
    assert_eq!(operate.status(), 403, "the grant must not add orchestration:operate");

    // The code is single use, and pairing created no link in either direction.
    let reuse = PeerHttpClient::default()
        .post(&format!("{}/api/pairing/exchange", b.base_url))
        .json(&json!({ "code": grant.code, "deviceLabel": "other" }))
        .send()
        .await?;
    assert!(!reuse.is_success());
    assert_eq!(link_count(&a), 1);
    assert_eq!(link_count(&b), 0);
    Ok(())
}

/// Sends one request through B's real router and returns its status and CORS headers.
async fn cors_probe(host: &Host, method: &str, path: &str, origin: &str) -> (u16, Option<String>, Option<String>) {
    use tower::ServiceExt;
    let mut request = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{}", host.port))
        .header("origin", origin);
    if method == "OPTIONS" {
        request = request
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "authorization,content-type");
    }
    let response = cgear_server::http_ws::build_router(host.state.clone())
        .oneshot(request.body(axum::body::Body::empty()).unwrap())
        .await
        .unwrap();
    let header = |name: &str| response.headers().get(name).map(|v| v.to_str().unwrap().to_owned());
    assert_eq!(header("access-control-allow-credentials"), None, "credentials are never allowed");
    (
        response.status().as_u16(),
        header("access-control-allow-origin"),
        header("access-control-allow-headers"),
    )
}

#[tokio::test]
async fn linked_host_answers_cors_only_for_origins_its_links_vouch_for() -> Result<()> {
    let (dir_a, dir_b) = (TempDir::new("cgear-pair-a"), TempDir::new("cgear-pair-b"));
    let a = spawn_host(dir_a.path(), "Host A").await?;
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let record = link(&a, &b, RuntimeMode::FullAccess, None).await?;
    let web_a = "http://host-a.test:7400";

    // Before any link vouches for A's web origin, B answers it no CORS at all.
    assert_eq!(cors_probe(&b, "OPTIONS", "/api/environment", web_a).await.1, None);

    // A native client sends no Origin, so A vouches for nothing.
    let native = call("POST", &client_pairing_url(&a, &record), &a.admin_token, None).await?;
    assert!(native.is_success(), "{}", native.text());
    assert_eq!(cors_probe(&b, "GET", "/api/environment", web_a).await.1, None);

    // The browser on A's page asks A for a code; A passes its origin to B through the link.
    let response = PeerHttpClient::default()
        .post(&client_pairing_url(&a, &record))
        .bearer_auth(&a.admin_token)
        .header("Origin", web_a)
        .json(&json!({}))
        .send()
        .await?;
    assert!(response.is_success(), "{}", response.text());

    let (status, origin, headers) = cors_probe(&b, "OPTIONS", "/api/pairing/exchange", web_a).await;
    assert_eq!((status, origin.as_deref()), (204, Some(web_a)));
    assert!(headers.unwrap_or_default().contains("authorization"));
    let (status, origin, _) = cors_probe(&b, "GET", "/api/environment", web_a).await;
    assert_eq!((status, origin.as_deref()), (200, Some(web_a)));
    // Errors carry the header too, so the page can read why B refused.
    let (status, origin, _) = cors_probe(&b, "GET", "/api/projects", web_a).await;
    assert_eq!((status, origin.as_deref()), (401, Some(web_a)));
    // Any other origin, and the same host on another port, stay blocked.
    assert_eq!(cors_probe(&b, "OPTIONS", "/api/environment", "http://evil.test").await.1, None);
    assert_eq!(cors_probe(&b, "GET", "/api/environment", "http://host-a.test:7401").await.1, None);

    // Removing the link ends B's trust in the origin it vouched for.
    let removed = call("DELETE", &format!("{}/api/peer-links/{}", a.base_url, record.id), &a.admin_token, None).await?;
    assert!(removed.is_success(), "{}", removed.text());
    assert_eq!(cors_probe(&b, "GET", "/api/environment", web_a).await.1, None);
    Ok(())
}

/// Sends a JSON POST through B's real router with an `Origin` header and returns
/// `(status, access-control-allow-origin, parsed body)`.
async fn cors_post_json(
    host: &Host,
    path: &str,
    origin: &str,
    body: Value,
) -> (u16, Option<String>, Value) {
    use axum::body::to_bytes;
    use tower::ServiceExt;
    let request = axum::http::Request::builder()
        .method("POST")
        .uri(path)
        .header("host", format!("127.0.0.1:{}", host.port))
        .header("origin", origin)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap();
    let response = cgear_server::http_ws::build_router(host.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let header = |name: &str| response.headers().get(name).map(|v| v.to_str().unwrap().to_owned());
    assert_eq!(header("access-control-allow-credentials"), None, "credentials are never allowed");
    let status = response.status().as_u16();
    let allow_origin = header("access-control-allow-origin");
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, allow_origin, json)
}

#[tokio::test]
async fn direct_cross_origin_pairing_trusts_origin_while_session_is_active() -> Result<()> {
    let dir_b = TempDir::new("cgear-pair-direct-cors");
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let web_a = "http://host-a.test:7400";

    // Before pairing, only POST /api/pairing/exchange (and its preflight) answers CORS;
    // every other API route stays blocked for untrusted origins.
    let (status, origin, headers) = cors_probe(&b, "OPTIONS", "/api/pairing/exchange", web_a).await;
    assert_eq!((status, origin.as_deref()), (204, Some(web_a)));
    assert_eq!(headers.as_deref(), Some("content-type, accept"));
    assert_eq!(cors_probe(&b, "OPTIONS", "/api/environment", web_a).await.1, None);
    assert_eq!(cors_probe(&b, "GET", "/api/environment", web_a).await.1, None);

    // A rejected pairing attempt returns CORS so the UI can show the error,
    // but must never add the origin to trusted_web_origins.
    let (bad_status, bad_origin, _) = cors_post_json(
        &b,
        "/api/pairing/exchange",
        web_a,
        json!({ "code": "0000-0000-0000-0000", "deviceLabel": "c-gear (web)" }),
    )
    .await;
    assert_eq!(bad_status, 401);
    assert_eq!(bad_origin.as_deref(), Some(web_a));
    assert_eq!(cors_probe(&b, "GET", "/api/environment", web_a).await.1, None);

    // Pairing with a valid invite code records web_a against the new session.
    let invite = {
        let mut db = b.state.orchestrator.db().lock().expect("db lock");
        create_invite(&mut db, Some("web-a".to_owned()), default_scopes(), RuntimeMode::FullAccess, 600)?
    };
    let (paired_status, paired_origin, paired_body) = cors_post_json(
        &b,
        "/api/pairing/exchange",
        web_a,
        json!({ "code": invite.code, "deviceLabel": "c-gear (web)" }),
    )
    .await;
    assert_eq!(paired_status, 200);
    assert_eq!(paired_origin.as_deref(), Some(web_a));
    let session_id = cgear_contracts::SessionId::from(
        paired_body["sessionId"].as_str().expect("sessionId"),
    );

    // Immediately after pairing, web_a gets full /api/* CORS while other origins stay blocked.
    let (status, origin, _) = cors_probe(&b, "GET", "/api/environment", web_a).await;
    assert_eq!((status, origin.as_deref()), (200, Some(web_a)));
    assert_eq!(cors_probe(&b, "GET", "/api/environment", "http://host-a.test:7401").await.1, None);
    assert_eq!(cors_probe(&b, "GET", "/api/environment", "http://evil.test").await.1, None);

    // Revoking the paired session ends CORS trust for web_a.
    {
        let mut db = b.state.orchestrator.db().lock().expect("db lock");
        cgear_server::auth::revoke_session(&mut db, &session_id)?;
    }
    assert_eq!(cors_probe(&b, "GET", "/api/environment", web_a).await.1, None);
    Ok(())
}

#[tokio::test]
async fn client_pairing_is_refused_without_full_access_policy_or_a_person() -> Result<()> {
    let (dir_a, dir_b, dir_c) = (
        TempDir::new("cgear-pair-a"),
        TempDir::new("cgear-pair-b"),
        TempDir::new("cgear-pair-c"),
    );
    let a = spawn_host(dir_a.path(), "Host A").await?;
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let c = spawn_host(dir_c.path(), "Host C").await?;
    let full = link(&a, &b, RuntimeMode::FullAccess, None).await?;
    let restricted = link(&a, &c, RuntimeMode::Auto, None).await?;

    // Restricted link: refused on A, and C refuses the link session directly too.
    let response = call("POST", &client_pairing_url(&a, &restricted), &a.admin_token, None).await?;
    assert_eq!((response.status(), error_code(&response).as_str()), (403, "peer_link_not_full_access"));
    let direct = call(
        "POST",
        &format!("{}/api/peer/client-pairing", c.base_url),
        &link_token(&a, &restricted),
        Some(json!({ "scopes": ["orchestration:read"], "maxRuntimeMode": "auto" })),
    )
    .await?;
    assert_eq!((direct.status(), error_code(&direct).as_str()), (403, "peer_link_not_full_access"));

    // B's policy turned off: B refuses and A reports it.
    let off = call("PUT", &format!("{}/api/settings", b.base_url), &b.admin_token, Some(json!({ "allowPeerClientPairing": false }))).await?;
    assert!(off.is_success(), "{}", off.text());
    let response = call("POST", &client_pairing_url(&a, &full), &a.admin_token, None).await?;
    assert_eq!((response.status(), error_code(&response).as_str()), (403, "peer_client_pairing_disabled"));
    call("PUT", &format!("{}/api/settings", b.base_url), &b.admin_token, Some(json!({ "allowPeerClientPairing": true }))).await?;

    // A client on B cannot use the peer route, and a client on A must manage access.
    let response = call(
        "POST",
        &format!("{}/api/peer/client-pairing", b.base_url),
        &b.admin_token,
        Some(json!({ "scopes": ["orchestration:read"], "maxRuntimeMode": "auto" })),
    )
    .await?;
    assert_eq!((response.status(), error_code(&response).as_str()), (403, "peer_link_required"));
    let viewer = pair_client(&a.state, &a.base_url, vec![AuthScope::OrchestrationRead, AuthScope::AccessRead], RuntimeMode::FullAccess).await?;
    let response = call("POST", &client_pairing_url(&a, &full), &viewer, None).await?;
    assert_eq!(response.status(), 403);

    // An agent's MCP credential on A is not a client session.
    let mcp_token = agent_mcp_token(&a).await?;
    let response = call("POST", &client_pairing_url(&a, &full), &mcp_token, None).await?;
    assert_eq!(response.status(), 401);
    assert!(
        !mcp_tool_names(&a, &mcp_token).await?.iter().any(|name| name.contains("pair")),
        "no MCP tool may pair clients"
    );
    Ok(())
}

#[tokio::test]
async fn client_pairing_tells_unreachable_from_revoked() -> Result<()> {
    let (dir_a, dir_b) = (TempDir::new("cgear-pair-a"), TempDir::new("cgear-pair-b"));
    let a = spawn_host(dir_a.path(), "Host A").await?;
    let b = spawn_host(dir_b.path(), "Host B").await?;
    let record = link(&a, &b, RuntimeMode::FullAccess, None).await?;

    // B revokes the link's session (for example from its Sharing settings).
    let sessions: Vec<Value> = call("GET", &format!("{}/api/sessions", b.base_url), &b.admin_token, None).await?.json()?;
    let link_session = sessions
        .iter()
        .find(|s| s["label"] == json!("Host A"))
        .expect("link session on B");
    let revoke = call(
        "DELETE",
        &format!("{}/api/sessions/{}", b.base_url, link_session["sessionId"].as_str().unwrap()),
        &b.admin_token,
        None,
    )
    .await?;
    assert!(revoke.is_success());
    let response = call("POST", &client_pairing_url(&a, &record), &a.admin_token, None).await?;
    assert_eq!((response.status(), error_code(&response).as_str()), (410, "peer_link_revoked"));

    // A second link to a host that then goes offline reports a retryable unreachable error.
    let dir_c = TempDir::new("cgear-pair-c");
    let c = spawn_host(dir_c.path(), "Host C").await?;
    let to_c = link(&a, &c, RuntimeMode::FullAccess, None).await?;
    drop(c);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let response = call("POST", &client_pairing_url(&a, &to_c), &a.admin_token, None).await?;
    let body: Value = response.json()?;
    assert_eq!((response.status(), body["code"].as_str()), (502, Some("peer_unreachable")));
    assert_eq!(body["retryable"], json!(true));

    // A link removed on A is gone.
    call("DELETE", &format!("{}/api/peer-links/{}", a.base_url, to_c.id), &a.admin_token, None).await?;
    let response = call("POST", &client_pairing_url(&a, &to_c), &a.admin_token, None).await?;
    assert_eq!(response.status(), 410);
    Ok(())
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

/// The bearer an agent running on `host` receives for its MCP tools.
async fn agent_mcp_token(host: &Host) -> Result<String> {
    let orch = &host.state.orchestrator;
    let project_id = ProjectId::new("proj_agent");
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Agent".to_owned(),
            workspace_root: std::env::temp_dir().to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await?;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Agent".to_owned(),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hello".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await?;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let run_id = orch.get_thread_shell(&thread_id)?.unwrap().active_run_id.unwrap();
    let injection = host.state.mcp_registry.prepare_run(&thread_id, &run_id).await?;
    Ok(injection
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("mcp token")
        .clone())
}

async fn mcp_tool_names(host: &Host, token: &str) -> Result<Vec<String>> {
    let body: Value = call(
        "POST",
        &format!("{}/mcp", host.base_url),
        token,
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
    )
    .await?
    .json()?;
    let tools = body["result"]["tools"].as_array().cloned().unwrap_or_default();
    assert!(!tools.is_empty(), "tools/list returned no tools: {body}");
    Ok(tools.iter().filter_map(|tool| tool["name"].as_str().map(str::to_owned)).collect())
}
