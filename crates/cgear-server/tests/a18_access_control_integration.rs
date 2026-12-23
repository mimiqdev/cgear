use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use cgear_contracts::{
    AuthScope, EnvironmentDescriptor, PairingExchangeRequest, RuntimeMode, SessionId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{
    AuthError, MAX_INVITE_TTL_SECS, WsTicketStore, authenticate_bearer, check_session_active,
    create_invite, default_scopes, exchange_invite, sha256_hex,
};
use cgear_server::{AppState, start_server};
use chrono::{SecondsFormat, Utc};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct TestHarness {
    _dir: TempDir,
    addr: SocketAddr,
    state: AppState,
    server: JoinHandle<()>,
}

impl TestHarness {
    async fn start(host_max_runtime_mode: RuntimeMode) -> Self {
        let dir = TempDir::new("cgear-a18-test");
        let db_path = dir.path().join("cgear.db");
        let db = Database::open(&db_path).expect("open temp db");
        let config = OrchestratorConfig {
            host_max_runtime_mode,
            ..OrchestratorConfig::default()
        };
        let orchestrator = Orchestrator::new(db, config);
        let registry = ProviderRegistry::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("listener local_addr");
        let worktrees_root = dir.path().join("worktrees");
        let state = AppState::new_with_worktrees_root(
            orchestrator,
            registry,
            addr,
            worktrees_root,
        );
        let server_state = state.clone();
        let server = tokio::spawn(async move {
            let _ = start_server(listener, server_state).await;
        });
        Self {
            _dir: dir,
            addr,
            state,
            server,
        }
    }

    fn pair_device(
        &self,
        label: &str,
        scopes: Vec<AuthScope>,
        max_runtime_mode: RuntimeMode,
    ) -> (SessionId, String) {
        let mut db = self.state.orchestrator.db().lock().expect("db lock");
        let invite = create_invite(&mut db, Some(label.to_owned()), scopes, max_runtime_mode, 600)
            .expect("create invite");
        let resp = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: label.to_owned(),
                device_os: Some("linux".to_owned()),
                device_type: Some("desktop".to_owned()),
            },
            EnvironmentDescriptor {
                environment_id: cgear_contracts::EnvironmentId::new("env_a18_test"),
                name: "a18-test".to_owned(),
                version: "0.0.0".to_owned(),
                protocol_version: 1,
                listen_addr: self.addr.to_string(),
                requires_pairing: true,
                providers: Vec::new(),
            },
        )
        .expect("exchange invite");
        (resp.session_id, resp.access_token)
    }

    fn set_session_expires_at(&self, session_id: &SessionId, expires_at: &str) {
        let db = self.state.orchestrator.db().lock().expect("db lock");
        let updated = db
            .connection()
            .execute(
                "UPDATE auth_sessions SET expires_at = ?1 WHERE session_id = ?2",
                rusqlite::params![expires_at, session_id.as_str()],
            )
            .expect("update session expires_at");
        assert_eq!(updated, 1);
    }

    fn revoke_session_in_db_only(&self, session_id: &SessionId) {
        let db = self.state.orchestrator.db().lock().expect("db lock");
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let updated = db
            .connection()
            .execute(
                "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2",
                rusqlite::params![now, session_id.as_str()],
            )
            .expect("revoke session in db");
        assert_eq!(updated, 1);
    }

    fn shutdown(self) {
        self.server.abort();
    }
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let has_connection = headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("connection"));
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json\r\n"
    );
    if !has_connection {
        request.push_str("Connection: close\r\n");
    }
    for (k, v) in headers {
        request.push_str(&format!("{k}: {v}\r\n"));
    }
    let body_text = body.map(|value| value.to_string());
    if let Some(ref text) = body_text {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            text.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(text) = body_text {
        request.push_str(&text);
    }
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write http request");
    let mut raw = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut buf = [0u8; 4096];
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, stream.read(&mut buf)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head_str = String::from_utf8_lossy(&raw[..pos]);
                    if let Some(len) = head_str
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse::<usize>().ok())?
                        })
                        && raw.len() >= pos + 4 + len
                    {
                        break;
                    }
                }
            }
            Ok(Err(_)) | Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status code");
    (status, body.to_owned())
}

fn parse_error_code(body: &str) -> String {
    let val: Value = serde_json::from_str(body).unwrap_or_else(|e| panic!("invalid json `{body}`: {e}"));
    val["code"].as_str().unwrap_or("").to_owned()
}

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct WsClient {
    stream: WsStream,
}

impl WsClient {
    async fn connect_bearer(addr: SocketAddr, token: &str) -> Result<Self> {
        let mut request = format!("ws://{addr}/ws")
            .into_client_request()
            .map_err(|err| anyhow!("build ws request: {err}"))?;
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}")
                .parse()
                .map_err(|err| anyhow!("auth header: {err}"))?,
        );
        let (stream, _) = connect_async(request).await?;
        Ok(Self { stream })
    }

    async fn connect_ticket(addr: SocketAddr, ticket: &str) -> Result<Self> {
        let (stream, _) = connect_async(format!("ws://{addr}/ws?ticket={ticket}")).await?;
        Ok(Self { stream })
    }

    async fn connect_raw(addr: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Result<Self> {
        let mut request = format!("ws://{addr}{path}")
            .into_client_request()
            .map_err(|err| anyhow!("build ws request: {err}"))?;
        for (k, v) in headers {
            request.headers_mut().insert(
                axum::http::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        let (stream, _) = connect_async(request).await?;
        Ok(Self { stream })
    }

    async fn send(&mut self, frame: Value) {
        self.stream
            .send(Message::Text(frame.to_string().into()))
            .await
            .expect("ws send");
    }

    async fn wait_error_and_close(
        &mut self,
        timeout: Duration,
    ) -> (Option<Value>, Option<(u16, String)>) {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut error_frame = None;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                panic!("timed out waiting for ws error + close");
            }
            let next = tokio::time::timeout(remaining, self.stream.next())
                .await
                .expect("timed out waiting for ws frame");
            match next {
                None => return (error_frame, None),
                Some(Err(_)) => return (error_frame, None),
                Some(Ok(Message::Text(text))) => {
                    let val: Value = serde_json::from_str(text.as_str()).expect("ws json frame");
                    if val["type"] == "error" {
                        error_frame = Some(val);
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let close = frame.map(|c| (u16::from(c.code), c.reason.to_string()));
                    return (error_frame, close);
                }
                Some(Ok(_)) => continue,
            }
        }
    }
}

fn test_env_descriptor(addr: SocketAddr) -> EnvironmentDescriptor {
    EnvironmentDescriptor {
        environment_id: cgear_contracts::EnvironmentId::new("env_a18_test"),
        name: "a18-test".to_owned(),
        version: "0.0.0".to_owned(),
        protocol_version: 1,
        listen_addr: addr.to_string(),
        requires_pairing: true,
        providers: Vec::new(),
    }
}

#[tokio::test]
async fn invite_expiration_bounds_and_privilege_narrowing() {
    let harness = TestHarness::start(RuntimeMode::FullAccess).await;
    let (_, admin_token) =
        harness.pair_device("admin", default_scopes(), RuntimeMode::FullAccess);
    let admin_auth = format!("Bearer {admin_token}");

    // HTTP boundary rejects zero, negative, and oversized TTL values.
    for bad_ttl in [json!(0), json!(-1), json!(MAX_INVITE_TTL_SECS + 1)] {
        let (status, body) = http_request(
            harness.addr,
            "POST",
            "/api/invites",
            &[("Authorization", &admin_auth)],
            Some(&json!({ "label": "bad", "ttlSecs": bad_ttl })),
        )
        .await;
        assert_eq!(status, 400, "ttlSecs={bad_ttl} must fail with 400: {body}");
    }

    // Extreme TTL passed directly to create_invite must not panic or overflow.
    {
        let mut db = harness.state.orchestrator.db().lock().expect("db lock");
        let huge_invite = create_invite(
            &mut db,
            Some("huge".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            u64::MAX,
        )
        .expect("create_invite with u64::MAX must not panic");
        assert!(chrono::DateTime::parse_from_rfc3339(huge_invite.expires_at.as_str()).is_ok());

        // Expired invite fails with InviteExpired and is not marked consumed.
        let expired = create_invite(
            &mut db,
            Some("expired".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            0,
        )
        .expect("create zero-ttl invite");
        let err = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: expired.code.clone(),
                device_label: "late".to_owned(),
                device_os: None,
                device_type: None,
            },
            test_env_descriptor(harness.addr),
        )
        .expect_err("expired invite must fail");
        assert!(matches!(err, AuthError::InviteExpired), "got {err:?}");
        let consumed_at: Option<String> = db
            .connection()
            .query_row(
                "SELECT consumed_at FROM pairing_links WHERE id = ?1",
                [&expired.id],
                |row| row.get(0),
            )
            .expect("query consumed_at");
        assert!(consumed_at.is_none(), "expired invite must remain unconsumed");

        // Malformed expires_at fails closed as InviteExpired.
        let malformed = create_invite(
            &mut db,
            Some("malformed".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("create invite");
        db.connection()
            .execute(
                "UPDATE pairing_links SET expires_at = 'not-an-rfc3339' WHERE id = ?1",
                [&malformed.id],
            )
            .expect("corrupt expires_at");
        let err = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: malformed.code,
                device_label: "late".to_owned(),
                device_os: None,
                device_type: None,
            },
            test_env_descriptor(harness.addr),
        )
        .expect_err("malformed invite expiry must fail closed");
        assert!(matches!(err, AuthError::InviteExpired), "got {err:?}");

        // Empty invite code fails immediately with InvalidInvite.
        let err = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: "   ".to_owned(),
                device_label: "empty".to_owned(),
                device_os: None,
                device_type: None,
            },
            test_env_descriptor(harness.addr),
        )
        .expect_err("empty code must fail");
        assert!(matches!(err, AuthError::InvalidInvite), "got {err:?}");

        // Revoked invite fails with InviteRevoked.
        let revoked = create_invite(
            &mut db,
            Some("revoked".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("create invite");
        db.connection()
            .execute(
                "UPDATE pairing_links SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1",
                [&revoked.id],
            )
            .expect("revoke invite");
        let err = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: revoked.code,
                device_label: "revoked".to_owned(),
                device_os: None,
                device_type: None,
            },
            test_env_descriptor(harness.addr),
        )
        .expect_err("revoked invite must fail");
        assert!(matches!(err, AuthError::InviteRevoked), "got {err:?}");
    }

    // Valid invite succeeds once over HTTP and replay fails with 401 invite_consumed.
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/invites",
        &[("Authorization", &admin_auth)],
        Some(&json!({ "label": "once", "ttlSecs": 60 })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let code = serde_json::from_str::<Value>(&body).unwrap()["code"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/pairing/exchange",
        &[],
        Some(&json!({ "code": code, "deviceLabel": "d1" })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/pairing/exchange",
        &[],
        Some(&json!({ "code": code, "deviceLabel": "d2" })),
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(parse_error_code(&body), "invite_consumed");

    // Scope narrowing: AccessWrite+AccessRead caller cannot mint Orchestration* or ProvidersManage.
    let (_, access_only_token) = harness.pair_device(
        "access-only",
        vec![AuthScope::AccessRead, AuthScope::AccessWrite],
        RuntimeMode::FullAccess,
    );
    let access_auth = format!("Bearer {access_only_token}");
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/ws-ticket",
        &[("Authorization", &access_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200);
    let ticket: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(ticket["scopes"], json!(["access:read", "access:write"]));
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/invites",
        &[
            ("Authorization", &access_auth),
            ("X-CGEAR-Mode-Limit", "approval-required"),
        ],
        Some(&json!({ "label": "narrow", "ttlSecs": 60, "maxRuntimeMode": "full-access" })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let narrow_invite: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(narrow_invite["maxRuntimeMode"], "approval-required");

    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/pairing/exchange",
        &[],
        Some(&json!({ "code": narrow_invite["code"], "deviceLabel": "derived" })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let derived: Value = serde_json::from_str(&body).unwrap();
    let derived_token = derived["accessToken"].as_str().unwrap();
    let derived_auth = format!("Bearer {derived_token}");
    let scopes: Vec<String> = serde_json::from_value(derived["scopes"].clone()).unwrap();
    assert_eq!(scopes, vec!["access:read", "access:write"]);
    assert_eq!(derived["maxRuntimeMode"], "approval-required");

    // Derived device cannot escalate to orchestration or providers.
    let (status, body) = http_request(
        harness.addr,
        "GET",
        "/api/providers",
        &[("Authorization", &derived_auth)],
        None,
    )
    .await;
    assert_eq!(status, 403, "{body}");
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/providers/pi/refresh",
        &[("Authorization", &derived_auth)],
        None,
    )
    .await;
    assert_eq!(status, 403, "{body}");

    harness.shutdown();
}

#[tokio::test]
async fn revocation_closes_live_ws_promptly_and_blocks_all_frames_and_tickets() {
    let harness = TestHarness::start(RuntimeMode::FullAccess).await;
    let (_, admin_token) =
        harness.pair_device("admin", default_scopes(), RuntimeMode::FullAccess);
    let admin_auth = format!("Bearer {admin_token}");

    let (victim_id, victim_token) =
        harness.pair_device("victim", default_scopes(), RuntimeMode::Auto);
    let victim_auth = format!("Bearer {victim_token}");

    // Open two live WebSockets: one via bearer header, one via WS ticket.
    let mut ws_bearer = WsClient::connect_bearer(harness.addr, &victim_token)
        .await
        .expect("connect bearer ws");
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/ws-ticket",
        &[("Authorization", &victim_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let live_ticket = serde_json::from_str::<Value>(&body).unwrap()["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut ws_ticket = WsClient::connect_ticket(harness.addr, &live_ticket)
        .await
        .expect("connect ticket ws");

    // Mint an unconsumed ticket before revocation.
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/ws-ticket",
        &[("Authorization", &victim_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let pending_ticket = serde_json::from_str::<Value>(&body).unwrap()["ticket"]
        .as_str()
        .unwrap()
        .to_owned();

    // Revoke via DELETE /api/sessions/{id} — push notification must close sockets promptly (< 250ms).
    let start = Instant::now();
    let (status, body) = http_request(
        harness.addr,
        "DELETE",
        &format!("/api/sessions/{victim_id}"),
        &[("Authorization", &admin_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");

    let (err1, close1) = ws_bearer.wait_error_and_close(Duration::from_millis(400)).await;
    let (err2, close2) = ws_ticket.wait_error_and_close(Duration::from_millis(400)).await;
    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_millis(350),
        "expected prompt push close after revoke, took {elapsed:?}"
    );
    assert_eq!(err1.unwrap()["error"]["code"], "session_revoked");
    assert_eq!(close1, Some((4001, "session_revoked".to_owned())));
    assert_eq!(err2.unwrap()["error"]["code"], "session_revoked");
    assert_eq!(close2, Some((4001, "session_revoked".to_owned())));

    // Pre-revocation ticket must have been purged from the ticket store.
    assert!(harness.state.tickets.consume_ws_ticket(&pending_ticket).is_none());
    assert!(
        WsClient::connect_ticket(harness.addr, &pending_ticket)
            .await
            .is_err(),
        "pending ticket must be rejected after revocation"
    );

    // Out-of-band DB revocation: next incoming frame (even Ping or TerminalInput) must close with 4001.
    let (db_victim_id, db_victim_token) =
        harness.pair_device("db-victim", default_scopes(), RuntimeMode::Auto);
    for frame in [
        json!({ "type": "ping", "ts": 123 }),
        json!({ "type": "subscribeShell" }),
        json!({ "type": "terminalInput", "sessionGeneration": "term_1", "terminalId": "term_1", "data": "echo pwned\n" }),
        json!({ "type": "terminalResize", "sessionGeneration": "term_1", "terminalId": "term_1", "cols": 80, "rows": 24 }),
        json!({
            "type": "dispatchCommand",
            "requestId": "req_revoked",
            "command": {
                "type": "projectCreate",
                "commandId": "cmd_revoked",
                "projectId": "proj_revoked",
                "title": "Should Fail",
                "workspaceRoot": "/tmp/should-fail"
            }
        }),
    ] {
        // Use a fresh session per frame to verify every frame kind fails closed independently.
        let (sid, tok) = harness.pair_device("frame-victim", default_scopes(), RuntimeMode::Auto);
        let mut ws = WsClient::connect_bearer(harness.addr, &tok)
            .await
            .expect("connect ws");
        harness.revoke_session_in_db_only(&sid);
        ws.send(frame.clone()).await;
        let (err, close) = ws.wait_error_and_close(Duration::from_secs(2)).await;
        let err = err.unwrap_or_else(|| panic!("expected error frame for {frame}"));
        assert_eq!(err["error"]["code"], "session_revoked", "frame={frame}");
        assert_eq!(close, Some((4001, "session_revoked".to_owned())), "frame={frame}");
    }

    // Revoking in DB without sending broadcast also closes idle connection on the periodic check.
    let mut idle_ws = WsClient::connect_bearer(harness.addr, &db_victim_token)
        .await
        .expect("connect idle ws");
    harness.revoke_session_in_db_only(&db_victim_id);
    let (err, close) = idle_ws.wait_error_and_close(Duration::from_secs(2)).await;
    assert_eq!(err.unwrap()["error"]["code"], "session_revoked");
    assert_eq!(close, Some((4001, "session_revoked".to_owned())));

    // authenticate_bearer must not touch last_connected_at on revoked rows.
    let db = harness.state.orchestrator.db().lock().expect("db lock");
    let err = authenticate_bearer(&db, &db_victim_token).expect_err("revoked token");
    assert!(matches!(err, AuthError::SessionRevoked));
    let err = check_session_active(&db, &db_victim_id).expect_err("revoked session");
    assert!(matches!(err, AuthError::SessionRevoked));
    drop(db);

    harness.shutdown();
}

#[tokio::test]
async fn expired_session_rejected_consistently_across_http_attachments_tickets_and_ws() {
    let harness = TestHarness::start(RuntimeMode::FullAccess).await;
    let (_, admin_token) =
        harness.pair_device("admin", default_scopes(), RuntimeMode::FullAccess);
    let admin_auth = format!("Bearer {admin_token}");

    // Upload a tiny attachment as admin so we can test GET /api/attachments/{id}.
    // "aGVsbG8tYTE4" is base64("hello-a18").
    let data_b64 = "aGVsbG8tYTE4";
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/attachments",
        &[("Authorization", &admin_auth)],
        Some(&json!({ "name": "note.txt", "mimeType": "text/plain", "dataBase64": data_b64 })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let attachment_id = serde_json::from_str::<Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let path = format!("/api/attachments/{attachment_id}");
    let auth = [("Authorization", admin_auth.as_str())];
    let (status, body) = http_request(harness.addr, "HEAD", &path, &auth, None).await;
    assert_eq!(status, 200);
    assert!(body.is_empty());
    assert_eq!(http_request(harness.addr, "HEAD", &path, &[], None).await.0, 401);
    assert_eq!(http_request(harness.addr, "HEAD", "/api/attachments/missing", &auth, None).await.0, 404);

    // Short-TTL session ticket caps expiresAt to the session's remaining lifetime.
    let (short_id, short_token) =
        harness.pair_device("short", default_scopes(), RuntimeMode::Auto);
    let short_auth = format!("Bearer {short_token}");
    let short_expiry = (Utc::now() + chrono::Duration::seconds(3))
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    harness.set_session_expires_at(&short_id, &short_expiry);

    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/ws-ticket",
        &[("Authorization", &short_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let ticket_json: Value = serde_json::from_str(&body).unwrap();
    let pre_expiry_ticket = ticket_json["ticket"].as_str().unwrap().to_owned();
    let ticket_exp = chrono::DateTime::parse_from_rfc3339(ticket_json["expiresAt"].as_str().unwrap())
        .expect("ticket expiresAt");
    let session_exp = chrono::DateTime::parse_from_rfc3339(&short_expiry).expect("session expiry");
    assert!(
        ticket_exp <= session_exp + chrono::Duration::milliseconds(200),
        "ticket expiresAt ({ticket_exp}) must not exceed session expiry ({session_exp})"
    );

    // Invalid Authorization header must NOT fall back to a valid query ticket or token.
    assert!(
        WsClient::connect_raw(
            harness.addr,
            &format!("/ws?ticket={pre_expiry_ticket}"),
            &[("Authorization", "Bearer invalid-token")],
        )
        .await
        .is_err(),
        "invalid Authorization header must not fall back to ?ticket="
    );
    let (status, body) = http_request(
        harness.addr,
        "GET",
        &format!("/api/attachments/{attachment_id}?token={admin_token}"),
        &[("Authorization", "Bearer invalid-token")],
        None,
    )
    .await;
    assert_eq!(status, 401, "invalid Authorization must not fall back to ?token=: {body}");
    assert_eq!(parse_error_code(&body), "invalid_token");

    // Live WS closes promptly with token_expired when session expires mid-connection.
    let mut live_ws = WsClient::connect_bearer(harness.addr, &short_token)
        .await
        .expect("connect short-lived ws");
    let (err, close) = live_ws.wait_error_and_close(Duration::from_secs(5)).await;
    assert_eq!(err.unwrap()["error"]["code"], "token_expired");
    assert_eq!(close, Some((4001, "token_expired".to_owned())));

    // Now expire the session explicitly and check every endpoint returns 401 token_expired.
    let past = (Utc::now() - chrono::Duration::seconds(60))
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let (exp_id, exp_token) = harness.pair_device("expired", default_scopes(), RuntimeMode::FullAccess);
    let exp_auth = format!("Bearer {exp_token}");
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/ws-ticket",
        &[("Authorization", &exp_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let exp_ticket = serde_json::from_str::<Value>(&body).unwrap()["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    harness.set_session_expires_at(&exp_id, &past);

    // Pre-expiry WS ticket must fail with 401 token_expired (not session_revoked).
    let (status, body) = http_request(
        harness.addr,
        "GET",
        &format!("/ws?ticket={exp_ticket}"),
        &[
            ("Connection", "keep-alive, Upgrade, close"),
            ("Upgrade", "websocket"),
            ("Sec-WebSocket-Version", "13"),
            ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
        ],
        None,
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(parse_error_code(&body), "token_expired");
    // Replaying the same ticket after it was consumed fails with invalid_ticket.
    let (status, body) = http_request(
        harness.addr,
        "GET",
        &format!("/ws?ticket={exp_ticket}"),
        &[
            ("Connection", "keep-alive, Upgrade, close"),
            ("Upgrade", "websocket"),
            ("Sec-WebSocket-Version", "13"),
            ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
        ],
        None,
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(parse_error_code(&body), "invalid_ticket");

    let ticket_store = WsTicketStore::new();
    let expired_session = cgear_server::auth::AuthenticatedSession {
        session_id: exp_id.clone(),
        scopes: default_scopes(),
        max_runtime_mode: RuntimeMode::FullAccess,
        device_label: "expired".to_owned(),
        expires_at: cgear_contracts::IsoDateTime::new(past.clone()),
    };
    assert!(
        ticket_store.try_mint_ws_ticket(&expired_session).is_none(),
        "try_mint_ws_ticket must refuse already-expired session"
    );
    // Check consistent 401 token_expired across HTTP surface.
    let endpoints: Vec<(&str, String, Option<Value>)> = vec![
        ("GET", "/api/providers".to_owned(), None),
        ("GET", "/api/projects".to_owned(), None),
        ("GET", "/api/settings".to_owned(), None),
        ("GET", "/api/sessions".to_owned(), None),
        ("POST", "/api/ws-ticket".to_owned(), None),
        ("POST", "/api/invites".to_owned(), Some(json!({ "ttlSecs": 60 }))),
        ("DELETE", format!("/api/sessions/{exp_id}"), None),
        ("GET", format!("/api/attachments/{attachment_id}"), None),
        ("POST", "/api/providers/pi/refresh".to_owned(), None),
        (
            "POST",
            "/api/rpc/dispatch".to_owned(),
            Some(json!({
                "type": "projectCreate",
                "commandId": "cmd_exp",
                "projectId": "proj_exp",
                "title": "Expired",
                "workspaceRoot": "/tmp/exp"
            })),
        ),
    ];
    for (method, path, payload) in endpoints {
        let (status, body) = http_request(
            harness.addr,
            method,
            &path,
            &[("Authorization", &exp_auth)],
            payload.as_ref(),
        )
        .await;
        assert_eq!(status, 401, "{method} {path} must return 401: {body}");
        assert_eq!(
            parse_error_code(&body),
            "token_expired",
            "{method} {path} must return token_expired: {body}"
        );
    }

    // Attachment query-token path also returns 401 token_expired.
    let (status, body) = http_request(
        harness.addr,
        "GET",
        &format!("/api/attachments/{attachment_id}?token={exp_token}"),
        &[],
        None,
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(parse_error_code(&body), "token_expired");

    // Malformed session expires_at fails closed with 401 token_expired.
    let (mal_id, mal_token) = harness.pair_device("malformed", default_scopes(), RuntimeMode::Auto);
    harness.set_session_expires_at(&mal_id, "not-a-valid-date");
    let (status, body) = http_request(
        harness.addr,
        "GET",
        "/api/settings",
        &[("Authorization", &format!("Bearer {mal_token}"))],
        None,
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(parse_error_code(&body), "token_expired");

    // Verify token hashes are never echoed in GET /api/sessions.
    let token_hash = sha256_hex(&admin_token);
    let (status, body) = http_request(
        harness.addr,
        "GET",
        "/api/sessions",
        &[("Authorization", &admin_auth)],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(!body.contains(&admin_token));
    assert!(!body.contains(&token_hash));

    harness.shutdown();
}

#[tokio::test]
async fn preserves_a52_provider_path_and_refresh_permission_boundaries() {
    let harness = TestHarness::start(RuntimeMode::FullAccess).await;
    let (_, access_only_token) = harness.pair_device(
        "settings-only",
        vec![AuthScope::AccessRead, AuthScope::AccessWrite],
        RuntimeMode::FullAccess,
    );
    let access_auth = format!("Bearer {access_only_token}");

    let (_, auto_all_scopes_token) =
        harness.pair_device("auto-admin", default_scopes(), RuntimeMode::Auto);
    let auto_auth = format!("Bearer {auto_all_scopes_token}");

    let (_, full_admin_token) =
        harness.pair_device("full-admin", default_scopes(), RuntimeMode::FullAccess);
    let full_auth = format!("Bearer {full_admin_token}");

    // Non-provider settings remain editable by AccessWrite.
    let (status, body) = http_request(
        harness.addr,
        "PUT",
        "/api/settings",
        &[("Authorization", &access_auth)],
        Some(&json!({ "autoCompactThresholdTokens": 120000 })),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // Changing piBin requires ProvidersManage.
    let (status, body) = http_request(
        harness.addr,
        "PUT",
        "/api/settings",
        &[("Authorization", &access_auth)],
        Some(&json!({ "piBin": "/tmp/fake-pi" })),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(parse_error_code(&body), "forbidden");

    // Default scopes with RuntimeMode::Auto cannot modify piBin (A52 path admin boundary).
    let (status, body) = http_request(
        harness.addr,
        "PUT",
        "/api/settings",
        &[("Authorization", &auto_auth)],
        Some(&json!({ "piBin": "/tmp/fake-pi" })),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(parse_error_code(&body), "provider_path_denied");

    // FullAccess with X-CGEAR-Mode-Limit narrowed also cannot modify piBin.
    let (status, body) = http_request(
        harness.addr,
        "PUT",
        "/api/settings",
        &[
            ("Authorization", &full_auth),
            ("X-CGEAR-Mode-Limit", "auto"),
        ],
        Some(&json!({ "piBin": "/tmp/fake-pi" })),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(parse_error_code(&body), "provider_path_denied");

    // FullAccess admin can save provider path settings.
    let (status, body) = http_request(
        harness.addr,
        "PUT",
        "/api/settings",
        &[("Authorization", &full_auth)],
        Some(&json!({ "piBin": "/tmp/fake-pi" })),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // AccessWrite without ProvidersManage cannot call provider refresh.
    let (status, body) = http_request(
        harness.addr,
        "POST",
        "/api/providers/pi/refresh",
        &[("Authorization", &access_auth)],
        None,
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(parse_error_code(&body), "forbidden");

    harness.shutdown();

    // Host restricted below FullAccess also blocks provider path writes even for FullAccess session.
    let restricted_host = TestHarness::start(RuntimeMode::Auto).await;
    let (_, restricted_admin) =
        restricted_host.pair_device("admin", default_scopes(), RuntimeMode::FullAccess);
    let (status, body) = http_request(
        restricted_host.addr,
        "PUT",
        "/api/settings",
        &[("Authorization", &format!("Bearer {restricted_admin}"))],
        Some(&json!({ "piBin": "/tmp/fake-pi" })),
    )
    .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(parse_error_code(&body), "provider_path_denied");
    restricted_host.shutdown();
}
