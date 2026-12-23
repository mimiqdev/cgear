use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Result<Self> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path)?;
        Ok(Self(path))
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

use anyhow::Result;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use cgear_contracts::{
    AuthScope, EnvironmentDescriptor, EnvironmentId, IsoDateTime, PROTOCOL_VERSION, PeerLinkId,
    PeerLinkRecord, RuntimeMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, PeerStore, ProviderRegistry};
use cgear_server::auth::{authenticate_bearer, create_invite, default_scopes, exchange_invite};
use cgear_server::http_ws::AppState;
use cgear_server::peer::pair_with_remote;
use cgear_server::peer_http::PeerHttpClient;
use cgear_server::start_server;
use serde_json::{Value, json};
use tokio::net::TcpListener;

struct TestServer {
    base_url: String,
    port: u16,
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
    let port = addr.port();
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

    let state_for_srv = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, state_for_srv).await;
    });

    let base_url = format!("http://{addr}");
    let client = PeerHttpClient::default();
    let resp: Value = client
        .post(&format!("{base_url}/api/pairing/exchange"))
        .json(&json!({
            "code": invite.code,
            "deviceLabel": "test-admin-client",
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let admin_token = resp["accessToken"].as_str().unwrap().to_owned();

    Ok(TestServer {
        base_url,
        port,
        admin_token,
        state,
        env_id: meta.environment_id.as_str().to_owned(),
        task,
    })
}

fn create_server_invite(srv: &TestServer, scopes: Vec<AuthScope>, mode: RuntimeMode) -> String {
    let mut db = srv.state.orchestrator.db().lock().expect("db lock");
    create_invite(&mut db, Some("peer-test".to_owned()), scopes, mode, 600)
        .expect("create invite")
        .code
}

fn exchange_direct_session(srv: &TestServer, code: &str, device_label: &str) -> (String, String) {
    let meta = srv
        .state
        .orchestrator
        .get_or_init_environment_meta()
        .expect("meta");
    let descriptor = EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: "0.0.0-test".to_owned(),
        protocol_version: PROTOCOL_VERSION,
        listen_addr: srv.state.listen_addr.clone(),
        requires_pairing: true,
        providers: vec![],
    };
    let mut db = srv.state.orchestrator.db().lock().expect("db lock");
    let resp = exchange_invite(
        &mut db,
        &cgear_contracts::PairingExchangeRequest {
            code: code.to_owned(),
            device_label: device_label.to_owned(),
            device_os: None,
            device_type: Some("peer-server".to_owned()),
        },
        descriptor,
    )
    .expect("exchange invite");
    (resp.session_id.as_str().to_owned(), resp.access_token)
}

#[derive(Clone)]
struct MockPeerState {
    env_id: String,
    exchange_env_id: String,
    protocol_version: u32,
    session_id: String,
    delete_body: Value,
    env_hits: Arc<AtomicUsize>,
    exchange_hits: Arc<AtomicUsize>,
    sessions_list_hits: Arc<AtomicUsize>,
    delete_hits: Arc<AtomicUsize>,
    delete_auth_headers: Arc<Mutex<Vec<String>>>,
}

struct MockPeer {
    port: u16,
    base_url: String,
    state: MockPeerState,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockPeer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_mock_peer(state: MockPeerState) -> MockPeer {
    let app = Router::new()
        .route(
            "/api/environment",
            get(|State(s): State<MockPeerState>| async move {
                s.env_hits.fetch_add(1, Ordering::SeqCst);
                Json(json!({
                    "environmentId": s.env_id,
                    "name": "Mock Peer",
                    "version": "0.1.0",
                    "protocolVersion": s.protocol_version,
                    "listenAddr": "127.0.0.1:0",
                    "requiresPairing": true,
                    "providers": []
                }))
            }),
        )
        .route(
            "/api/pairing/exchange",
            post(|State(s): State<MockPeerState>| async move {
                s.exchange_hits.fetch_add(1, Ordering::SeqCst);
                Json(json!({
                    "sessionId": s.session_id,
                    "accessToken": "mock_peer_secret_token",
                    "environment": {
                        "environmentId": s.exchange_env_id,
                        "name": "Mock Peer",
                        "version": "0.1.0",
                        "protocolVersion": s.protocol_version,
                        "listenAddr": "127.0.0.1:0",
                        "requiresPairing": true,
                        "providers": []
                    },
                    "scopes": ["orchestration:read", "access:write"],
                    "maxRuntimeMode": "auto-accept-edits",
                    "expiresAt": "2099-01-01T00:00:00.000Z"
                }))
            }),
        )
        .route(
            "/api/sessions",
            get(|State(s): State<MockPeerState>| async move {
                s.sessions_list_hits.fetch_add(1, Ordering::SeqCst);
                Json(json!([]))
            }),
        )
        .route(
            "/api/sessions/{session_id}",
            delete(
                |State(s): State<MockPeerState>,
                 headers: HeaderMap,
                 AxumPath(_session_id): AxumPath<String>| async move {
                    s.delete_hits.fetch_add(1, Ordering::SeqCst);
                    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                        s.delete_auth_headers.lock().unwrap().push(auth.to_owned());
                    }
                    (StatusCode::OK, Json(s.delete_body.clone()))
                },
            ),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr: SocketAddr = listener.local_addr().expect("mock addr");
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    MockPeer {
        port: addr.port(),
        base_url: format!("http://{addr}"),
        state,
        task,
    }
}

fn new_mock_state(env_id: &str, exchange_env_id: &str, protocol_version: u32) -> MockPeerState {
    MockPeerState {
        env_id: env_id.to_owned(),
        exchange_env_id: exchange_env_id.to_owned(),
        protocol_version,
        session_id: "sess_mock_1".to_owned(),
        delete_body: json!({ "ok": true }),
        env_hits: Arc::new(AtomicUsize::new(0)),
        exchange_hits: Arc::new(AtomicUsize::new(0)),
        sessions_list_hits: Arc::new(AtomicUsize::new(0)),
        delete_hits: Arc::new(AtomicUsize::new(0)),
        delete_auth_headers: Arc::new(Mutex::new(Vec::new())),
    }
}

#[tokio::test]
async fn pair_verifies_identity_and_unlink_revokes_only_link_session() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let srv_a = spawn_test_server(&tmp.path().join("a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("b"), "Host-B").await?;
    let srv_c = spawn_test_server(&tmp.path().join("c"), "Host-C").await?;
    let client = PeerHttpClient::default();

    // Create an unrelated session on B with the exact same device_label as Host-A.
    let same_label_invite = create_server_invite(&srv_b, default_scopes(), RuntimeMode::FullAccess);
    let (_other_sess_id, other_sess_token) =
        exchange_direct_session(&srv_b, &same_label_invite, "Host-A");

    // Self-pairing must fail without consuming A's invite code.
    let self_invite = create_server_invite(&srv_a, default_scopes(), RuntimeMode::FullAccess);
    let self_resp = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_a.port,
            "useTls": false,
            "code": self_invite,
        }))
        .send()
        .await?;
    assert_eq!(self_resp.status(), 502);
    assert!(self_resp.text().contains("itself"));
    // Verify self_invite is still unconsumed.
    let self_consumed: Option<String> = srv_a
        .state
        .orchestrator
        .db()
        .lock()
        .unwrap()
        .connection()
        .query_row(
            "SELECT consumed_at FROM pairing_links WHERE label = 'peer-test'",
            [],
            |row| row.get(0),
        )?;
    assert!(self_consumed.is_none());

    // Pair A -> B and A -> C.
    let invite_b1 = create_server_invite(&srv_b, default_scopes(), RuntimeMode::AutoAcceptEdits);
    let pair_b: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": invite_b1,
            "label": "Host-B",
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_ab = pair_b["id"].as_str().unwrap().to_owned();
    assert_eq!(pair_b["peerEnvironmentId"], srv_b.env_id);
    assert!(pair_b.get("peerAccessToken").is_none());

    let invite_c = create_server_invite(&srv_c, default_scopes(), RuntimeMode::AutoAcceptEdits);
    let pair_c: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_c.port,
            "useTls": false,
            "code": invite_c,
            "label": "Host-C",
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_ac = pair_c["id"].as_str().unwrap().to_owned();

    // Capture the exact remote session ID and raw token A recorded for link A -> B.
    let (link_ab_token, link_ab_remote_sess) = {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        let (_rec, tok) =
            PeerStore::get_peer_link_with_token(db.connection(), &PeerLinkId::new(&link_ab))?
                .expect("link exists");
        let sess =
            PeerStore::get_peer_link_remote_session(db.connection(), &PeerLinkId::new(&link_ab))?
                .expect("remote session recorded");
        (tok, sess)
    };

    // Duplicate pairing while A -> B is active must fail WITHOUT consuming invite_b2.
    let invite_b2 = create_server_invite(&srv_b, default_scopes(), RuntimeMode::AutoAcceptEdits);
    let dup_resp = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": invite_b2,
        }))
        .send()
        .await?;
    assert_eq!(dup_resp.status(), 502);
    assert!(dup_resp.text().contains("already linked"));

    // Unlink A -> B: must revoke ONLY link_ab_remote_sess on B and confirm endedThere: true.
    let del_resp: Value = client
        .delete(&format!("{}/api/peer-links/{link_ab}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(del_resp["ok"], true);
    assert_eq!(del_resp["removed"], true);
    assert_eq!(del_resp["endedThere"], true);
    assert_eq!(del_resp["remoteStatus"], "revoked");

    // Verify B revoked ONLY A->B's session.
    {
        let db_b = srv_b.state.orchestrator.db().lock().unwrap();
        let err = authenticate_bearer(&db_b, &link_ab_token).unwrap_err();
        assert_eq!(err.code(), "session_revoked");
        // Same-label unrelated session and admin session must remain active!
        assert!(authenticate_bearer(&db_b, &other_sess_token).is_ok());
        assert!(authenticate_bearer(&db_b, &srv_b.admin_token).is_ok());
        let revoked_at: Option<String> = db_b.connection().query_row(
            "SELECT revoked_at FROM auth_sessions WHERE session_id = ?1",
            [&link_ab_remote_sess],
            |row| row.get(0),
        )?;
        assert!(revoked_at.is_some());
    }

    // Verify A wiped token & remote session binding for link_ab, while keeping link_ac intact.
    {
        let db_a = srv_a.state.orchestrator.db().lock().unwrap();
        let (rec, wiped) =
            PeerStore::get_peer_link_with_token(db_a.connection(), &PeerLinkId::new(&link_ab))?
                .unwrap();
        assert!(rec.revoked_at.is_some());
        assert_eq!(wiped, "");
        assert!(
            PeerStore::get_peer_link_remote_session(db_a.connection(), &PeerLinkId::new(&link_ab))?
                .is_none()
        );
        let (rec_c, tok_c) =
            PeerStore::get_peer_link_with_token(db_a.connection(), &PeerLinkId::new(&link_ac))?
                .unwrap();
        assert!(rec_c.revoked_at.is_none());
        assert!(!tok_c.is_empty());
        assert!(
            PeerStore::get_peer_link_remote_session(db_a.connection(), &PeerLinkId::new(&link_ac))?
                .is_some()
        );
    }

    // Second DELETE is idempotent.
    let del_again: Value = client
        .delete(&format!("{}/api/peer-links/{link_ab}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(del_again["ok"], true);
    assert_eq!(del_again["removed"], false);
    assert_eq!(del_again["endedThere"], false);
    assert_eq!(del_again["remoteStatus"], "already_revoked");

    // invite_b2 was never consumed earlier, so re-pairing after unlink succeeds cleanly.
    let repair: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": invite_b2,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_ne!(repair["id"].as_str().unwrap(), link_ab);
    assert_eq!(repair["peerEnvironmentId"], srv_b.env_id);
    Ok(())
}

#[tokio::test]
async fn unlink_offline_peer_removes_locally_and_reports_unconfirmed() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let srv_a = spawn_test_server(&tmp.path().join("a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("b"), "Host-B").await?;
    let srv_c = spawn_test_server(&tmp.path().join("c"), "Host-C").await?;
    let client = PeerHttpClient::default();

    let invite_b = create_server_invite(&srv_b, default_scopes(), RuntimeMode::Auto);
    let pair_b: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": invite_b,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_ab = pair_b["id"].as_str().unwrap().to_owned();

    let invite_c = create_server_invite(&srv_c, default_scopes(), RuntimeMode::Auto);
    let pair_c: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_c.port,
            "useTls": false,
            "code": invite_c,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_ac = pair_c["id"].as_str().unwrap().to_owned();

    // Stop B so it is unreachable.
    srv_b.task.abort();
    drop(srv_b);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let del_resp: Value = client
        .delete(&format!("{}/api/peer-links/{link_ab}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(del_resp["ok"], true);
    assert_eq!(del_resp["removed"], true);
    assert_eq!(del_resp["endedThere"], false);
    assert_eq!(del_resp["remoteStatus"], "unreachable");
    assert!(del_resp["remoteError"].as_str().is_some_and(|s| !s.is_empty()));

    // Only link_ac remains active.
    let active: Value = client
        .get(&format!("{}/api/peer-links", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let arr = active.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], link_ac);
    Ok(())
}

#[tokio::test]
async fn unlink_refuses_identity_mismatch_and_never_guesses_missing_session_id() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let srv_a = spawn_test_server(&tmp.path().join("a"), "Host-A").await?;
    let client = PeerHttpClient::default();

    // 1. Mock peer answers as a DIFFERENT environment during unlink -> token must NOT be sent.
    let mismatch_mock = spawn_mock_peer(new_mock_state("env_impostor", "env_impostor", PROTOCOL_VERSION)).await;
    let mismatch_link = PeerLinkRecord {
        id: PeerLinkId::new("peer_mismatch"),
        peer_environment_id: EnvironmentId::new("env_expected"),
        peer_name: "Expected Peer".to_owned(),
        peer_base_url: mismatch_mock.base_url.clone(),
        max_runtime_mode: RuntimeMode::AutoAcceptEdits,
        access_token_hint: "...ret!".to_owned(),
        created_at: IsoDateTime::now(),
        revoked_at: None,
    };
    {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        PeerStore::insert_peer_link_with_remote_session(
            db.connection(),
            &mismatch_link,
            "super_secret_token",
            "sess_target_1",
        )?;
    }

    let resp: Value = client
        .delete(&format!("{}/api/peer-links/peer_mismatch", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["removed"], true);
    assert_eq!(resp["endedThere"], false);
    assert_eq!(resp["remoteStatus"], "identity_mismatch");
    assert_eq!(mismatch_mock.state.env_hits.load(Ordering::SeqCst), 1);
    assert_eq!(mismatch_mock.state.delete_hits.load(Ordering::SeqCst), 0);
    assert_eq!(mismatch_mock.state.sessions_list_hits.load(Ordering::SeqCst), 0);
    assert!(mismatch_mock.state.delete_auth_headers.lock().unwrap().is_empty());

    // 2. Missing remote_session_id after mapping loss -> zero remote HTTP requests.
    let missing_mock = spawn_mock_peer(new_mock_state("env_missing", "env_missing", PROTOCOL_VERSION)).await;
    let missing_link = PeerLinkRecord {
        id: PeerLinkId::new("peer_missing"),
        peer_environment_id: EnvironmentId::new("env_missing"),
        peer_name: "Missing mapping".to_owned(),
        peer_base_url: missing_mock.base_url.clone(),
        max_runtime_mode: RuntimeMode::AutoAcceptEdits,
        access_token_hint: "...leg!".to_owned(),
        created_at: IsoDateTime::now(),
        revoked_at: None,
    };
    {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        PeerStore::insert_peer_link_with_remote_session(
            db.connection(), &missing_link, "missing_token", "session_missing",
        )?;
        assert!(PeerStore::clear_peer_link_remote_session(db.connection(), &missing_link.id)?);
    }

    let resp_missing: Value = client
        .delete(&format!("{}/api/peer-links/peer_missing", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(resp_missing["ok"], true);
    assert_eq!(resp_missing["removed"], true);
    assert_eq!(resp_missing["endedThere"], false);
    assert_eq!(resp_missing["remoteStatus"], "no_remote_session_id");
    assert_eq!(missing_mock.state.env_hits.load(Ordering::SeqCst), 0);
    assert_eq!(missing_mock.state.delete_hits.load(Ordering::SeqCst), 0);
    assert_eq!(missing_mock.state.sessions_list_hits.load(Ordering::SeqCst), 0);

    // 3. Mock peer returning 200 {} without {"ok":true} -> must NOT report endedThere: true.
    let mut odd_state = new_mock_state("env_odd", "env_odd", PROTOCOL_VERSION);
    odd_state.delete_body = json!({});
    let odd_mock = spawn_mock_peer(odd_state).await;
    let odd_link = PeerLinkRecord {
        id: PeerLinkId::new("peer_odd"),
        peer_environment_id: EnvironmentId::new("env_odd"),
        peer_name: "Odd Peer".to_owned(),
        peer_base_url: odd_mock.base_url.clone(),
        max_runtime_mode: RuntimeMode::AutoAcceptEdits,
        access_token_hint: "...odd!".to_owned(),
        created_at: IsoDateTime::now(),
        revoked_at: None,
    };
    {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        PeerStore::insert_peer_link_with_remote_session(
            db.connection(),
            &odd_link,
            "odd_token",
            "sess_odd",
        )?;
    }

    let resp_odd: Value = client
        .delete(&format!("{}/api/peer-links/peer_odd", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(resp_odd["ok"], true);
    assert_eq!(resp_odd["removed"], true);
    assert_eq!(resp_odd["endedThere"], false);
    assert_eq!(resp_odd["remoteStatus"], "remote_error");
    assert_eq!(odd_mock.state.delete_hits.load(Ordering::SeqCst), 1);

    Ok(())
}

#[tokio::test]
async fn restricted_scope_and_protocol_and_mid_exchange_mismatch() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let srv_a = spawn_test_server(&tmp.path().join("a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    // 1. Restricted invite without AccessWrite: pairing succeeds; unlink reports forbidden & unconfirmed.
    let restricted_invite = create_server_invite(
        &srv_b,
        vec![AuthScope::OrchestrationRead],
        RuntimeMode::ApprovalRequired,
    );
    let pair_r: Value = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": srv_b.port,
            "useTls": false,
            "code": restricted_invite,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()?;
    let link_r = pair_r["id"].as_str().unwrap().to_owned();
    let tok_r = {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        PeerStore::get_peer_link_with_token(db.connection(), &PeerLinkId::new(&link_r))?
            .unwrap()
            .1
    };

    let del_r: Value = client
        .delete(&format!("{}/api/peer-links/{link_r}", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(del_r["ok"], true);
    assert_eq!(del_r["removed"], true);
    assert_eq!(del_r["endedThere"], false);
    assert_eq!(del_r["remoteStatus"], "forbidden");
    // Remote session remains active because B rejected self-revocation without AccessWrite.
    {
        let db_b = srv_b.state.orchestrator.db().lock().unwrap();
        assert!(authenticate_bearer(&db_b, &tok_r).is_ok());
    }

    // 2. Incompatible protocol version rejected BEFORE calling /api/pairing/exchange.
    let bad_proto_mock =
        spawn_mock_peer(new_mock_state("env_bad_proto", "env_bad_proto", PROTOCOL_VERSION + 99)).await;
    let resp_proto = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": bad_proto_mock.port,
            "useTls": false,
            "code": "UNUSED-CODE",
        }))
        .send()
        .await?;
    assert_eq!(resp_proto.status(), 502);
    assert!(resp_proto.text().contains("protocol version"));
    assert_eq!(bad_proto_mock.state.exchange_hits.load(Ordering::SeqCst), 0);

    // 3. Identity changing between probe and exchange fails without saving or calling delete.
    let switched_mock =
        spawn_mock_peer(new_mock_state("env_probe_1", "env_exchange_2", PROTOCOL_VERSION)).await;
    let resp_switch = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": switched_mock.port,
            "useTls": false,
            "code": "CODE-SWITCH",
        }))
        .send()
        .await?;
    assert_eq!(resp_switch.status(), 502);
    assert!(resp_switch.text().contains("changed identity"));
    assert_eq!(switched_mock.state.delete_hits.load(Ordering::SeqCst), 0);
    {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        assert!(PeerStore::list_peer_links(db.connection(), false)?.is_empty());
        assert_eq!(PeerStore::list_peer_links(db.connection(), true)?.len(), 1);
    }

    // 4. Unsafe sessionId returned by mock peer is rejected and not saved.
    let mut unsafe_state = new_mock_state("env_unsafe", "env_unsafe", PROTOCOL_VERSION);
    unsafe_state.session_id = "../settings".to_owned();
    let unsafe_mock = spawn_mock_peer(unsafe_state).await;
    let resp_unsafe = client
        .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
        .bearer_auth(&srv_a.admin_token)
        .json(&json!({
            "host": "127.0.0.1",
            "port": unsafe_mock.port,
            "useTls": false,
            "code": "CODE-UNSAFE",
        }))
        .send()
        .await?;
    assert_eq!(resp_unsafe.status(), 502);
    assert!(resp_unsafe.text().contains("invalid sessionId"));
    {
        let db = srv_a.state.orchestrator.db().lock().unwrap();
        assert!(PeerStore::list_peer_links(db.connection(), false)?.is_empty());
        assert_eq!(PeerStore::list_peer_links(db.connection(), true)?.len(), 1);
    }

    Ok(())
}

#[tokio::test]
async fn concurrent_duplicate_pair_revokes_only_losing_session() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let srv_a = spawn_test_server(&tmp.path().join("a"), "Host-A").await?;
    let srv_b = spawn_test_server(&tmp.path().join("b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    let invite_1 = create_server_invite(&srv_b, default_scopes(), RuntimeMode::Auto);
    let invite_2 = create_server_invite(&srv_b, default_scopes(), RuntimeMode::Auto);

    let (r1, r2) = tokio::join!(
        pair_with_remote(
            &client,
            srv_a.state.orchestrator.db(),
            "127.0.0.1",
            srv_b.port,
            false,
            &invite_1,
            Some("Race-1".to_owned()),
            None,
            "Host-A".to_owned(),
        ),
        pair_with_remote(
            &client,
            srv_a.state.orchestrator.db(),
            "127.0.0.1",
            srv_b.port,
            false,
            &invite_2,
            Some("Race-2".to_owned()),
            None,
            "Host-A".to_owned(),
        )
    );

    let (winner, loser_err) = match (r1, r2) {
        (Ok(w), Err(e)) | (Err(e), Ok(w)) => (w, e),
        other => panic!("expected exactly one winner and one loser, got: {other:?}"),
    };
    let loser_msg = loser_err.to_string();
    assert!(
        loser_msg.contains("already linked") || loser_msg.contains("newly issued remote session was revoked"),
        "unexpected loser error: {loser_msg}"
    );

    // Winner remains active on A and usable on B.
    let (winner_tok, winner_sess) = {
        let db_a = srv_a.state.orchestrator.db().lock().unwrap();
        let active = PeerStore::list_peer_links(db_a.connection(), false)?;
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, winner.id);
        let (_rec, tok) = PeerStore::get_peer_link_with_token(db_a.connection(), &winner.id)?
            .expect("winner token");
        let sess = PeerStore::get_peer_link_remote_session(db_a.connection(), &winner.id)?
            .expect("winner remote session");
        (tok, sess)
    };
    {
        let db_b = srv_b.state.orchestrator.db().lock().unwrap();
        assert!(authenticate_bearer(&db_b, &winner_tok).is_ok());
        // If both invites were exchanged, the losing session must already be revoked on B.
        let mut stmt = db_b
            .connection()
            .prepare("SELECT session_id, revoked_at FROM auth_sessions WHERE device_type = 'peer-server'")?;
        let peer_sessions: Vec<(String, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        assert!(peer_sessions.len() <= 2);
        for (sid, revoked_at) in peer_sessions {
            if sid == winner_sess {
                assert!(revoked_at.is_none(), "winner session must stay active");
            } else {
                assert!(revoked_at.is_some(), "losing session {sid} must be revoked");
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn unlink_survives_db_reopen_via_persisted_remote_session_id() -> Result<()> {
    let tmp = TempDir::new("cgear-a20-test")?;
    let dir_a = tmp.path().join("a");
    let srv_b = spawn_test_server(&tmp.path().join("b"), "Host-B").await?;
    let client = PeerHttpClient::default();

    let (link_ab, link_ab_token) = {
        let srv_a = spawn_test_server(&dir_a, "Host-A").await?;
        let invite_b = create_server_invite(&srv_b, default_scopes(), RuntimeMode::Auto);
        let pair: Value = client
            .post(&format!("{}/api/peer-links/pair", srv_a.base_url))
            .bearer_auth(&srv_a.admin_token)
            .json(&json!({
                "host": "127.0.0.1",
                "port": srv_b.port,
                "useTls": false,
                "code": invite_b,
            }))
            .send()
            .await?
            .error_for_status()?
            .json()?;
        let id = pair["id"].as_str().unwrap().to_owned();
        let tok = {
            let db = srv_a.state.orchestrator.db().lock().unwrap();
            PeerStore::get_peer_link_with_token(db.connection(), &PeerLinkId::new(&id))?
                .unwrap()
                .1
        };
        (id, tok)
    };

    // Reopen server A from the same SQLite DB file and unlink.
    let srv_a2 = spawn_test_server(&dir_a, "Host-A").await?;
    let del_resp: Value = client
        .delete(&format!("{}/api/peer-links/{link_ab}", srv_a2.base_url))
        .bearer_auth(&srv_a2.admin_token)
        .send()
        .await?
        .error_for_status()?
        .json()?;
    assert_eq!(del_resp["ok"], true);
    assert_eq!(del_resp["removed"], true);
    assert_eq!(del_resp["endedThere"], true);
    assert_eq!(del_resp["remoteStatus"], "revoked");

    let db_b = srv_b.state.orchestrator.db().lock().unwrap();
    let err = authenticate_bearer(&db_b, &link_ab_token).unwrap_err();
    assert_eq!(err.code(), "session_revoked");
    Ok(())
}
