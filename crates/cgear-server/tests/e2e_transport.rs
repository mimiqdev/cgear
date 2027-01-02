#[path = "support/secret_provider.rs"]
mod secret_provider;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::Result;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64_STANDARD, URL_SAFE_NO_PAD as B64_URL};
use cgear_contracts::RuntimeMode;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::e2e::{
    INFO_HTTP_REQ, INFO_HTTP_RESP, INFO_PAIRING_REQ, INFO_PAIRING_RESP, INFO_WS_C2S,
    INFO_WS_HELLO, INFO_WS_S2C, SERVER_IDENTITY_META_KEY, WS_CLOSE_E2E_ERROR,
    WS_CLOSE_INVALID_TICKET, WS_CLOSE_TICKET_EXPIRED,
};
use cgear_server::{AppState, start_server};
use futures_util::{SinkExt, StreamExt};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2_11::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use x25519_dalek::{PublicKey, StaticSecret};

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

struct TestServer {
    addr: SocketAddr,
    state: AppState,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn spawn_server(db_path: &Path, worktrees_root: &Path) -> Result<TestServer> {
    let db = Database::open(db_path)?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "E2E Test Server".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..OrchestratorConfig::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let mut state = AppState::new_with_worktrees_root(
        orchestrator,
        registry,
        addr,
        worktrees_root.to_path_buf(),
    );
    state.secret_providers = secret_provider::registry();
    let server_state = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    Ok(TestServer { addr, state, task })
}

async fn raw_http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<(u16, String)> {
    let mut stream = TcpStream::connect(addr).await?;
    let payload = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).await?;
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await?;
    let text = String::from_utf8(resp)?;
    let (head, body_part) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status: u16 = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    Ok((status, body_part.to_owned()))
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("getrandom");
    out
}

fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut out = [0u8; 32];
    hk.expand(info, &mut out).expect("hkdf expand");
    out
}

fn aead_seal(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], pt: &[u8]) -> Vec<u8> {
    Aes256Gcm::new(key.into())
        .encrypt(&Nonce::from(*nonce), Payload { msg: pt, aad })
        .expect("encrypt")
}

fn aead_open(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], ct: &[u8]) -> Result<Vec<u8>> {
    Aes256Gcm::new(key.into())
        .decrypt(&Nonce::from(*nonce), Payload { msg: ct, aad })
        .map_err(|_| anyhow::anyhow!("decrypt failed"))
}

fn decode_pubkey(b64: &str) -> [u8; 32] {
    B64_URL
        .decode(b64)
        .expect("valid b64url pubkey")
        .try_into()
        .expect("32-byte pubkey")
}

fn seal_client_envelope(
    server_pub_raw: &[u8; 32],
    req_info: &[u8],
    resp_info: &[u8],
    plaintext: &[u8],
) -> (Value, [u8; 32]) {
    let c_priv = StaticSecret::from(random_bytes::<32>());
    let c_pub = PublicKey::from(&c_priv);
    let s_pub = PublicKey::from(*server_pub_raw);
    let shared = c_priv.diffie_hellman(&s_pub);
    assert!(shared.was_contributory());

    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(c_pub.as_bytes());
    salt[32..].copy_from_slice(server_pub_raw);

    let req_key = hkdf32(shared.as_bytes(), &salt, req_info);
    let resp_key = hkdf32(shared.as_bytes(), &salt, resp_info);
    let nonce = random_bytes::<12>();
    let ct = aead_seal(&req_key, &nonce, req_info, plaintext);

    let env = json!({
        "e2e": 1,
        "clientPubKey": B64_URL.encode(c_pub.as_bytes()),
        "nonce": B64_URL.encode(nonce),
        "ciphertext": B64_URL.encode(ct),
    });
    (env, resp_key)
}

fn open_server_envelope(resp_key: &[u8; 32], resp_info: &[u8], env: &Value) -> Result<Vec<u8>> {
    assert_eq!(env["e2e"], 1);
    let nonce: [u8; 12] = B64_URL
        .decode(env["nonce"].as_str().expect("nonce"))?
        .try_into()
        .expect("12-byte nonce");
    let ct = B64_URL.decode(env["ciphertext"].as_str().expect("ciphertext"))?;
    aead_open(resp_key, &nonce, resp_info, &ct)
}

async fn e2e_http_call(
    addr: SocketAddr,
    server_pub: &[u8; 32],
    inner: Value,
) -> Result<(u16, Value)> {
    let pt = serde_json::to_vec(&inner)?;
    let (env, resp_key) = seal_client_envelope(server_pub, INFO_HTTP_REQ, INFO_HTTP_RESP, &pt);
    let (status, body) = raw_http(addr, "POST", "/api/e2e", Some(&env.to_string())).await?;
    if status != 200 {
        return Ok((status, serde_json::from_str(&body)?));
    }
    let resp_env: Value = serde_json::from_str(&body)?;
    let resp_pt = open_server_envelope(&resp_key, INFO_HTTP_RESP, &resp_env)?;
    Ok((status, serde_json::from_slice(&resp_pt)?))
}

fn seq_nonce(seq: u64) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[4..12].copy_from_slice(&seq.to_be_bytes());
    n
}

async fn ws_e2e_connect(
    addr: SocketAddr,
    server_pub: &[u8; 32],
    ticket: &str,
) -> Result<(
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    Option<([u8; 32], [u8; 32])>,
    Option<(u16, String)>,
)> {
    let url = format!("ws://{addr}/api/ws?e2e=1");
    let (mut ws, _) = connect_async(&url).await?;

    let c_priv = StaticSecret::from(random_bytes::<32>());
    let c_pub = PublicKey::from(&c_priv);
    let s_pub = PublicKey::from(*server_pub);
    let shared_static = c_priv.diffie_hellman(&s_pub);

    let mut salt_hello = [0u8; 64];
    salt_hello[..32].copy_from_slice(c_pub.as_bytes());
    salt_hello[32..].copy_from_slice(server_pub);
    let hello_key = hkdf32(shared_static.as_bytes(), &salt_hello, INFO_WS_HELLO);
    let nonce = random_bytes::<12>();
    let pt = serde_json::to_vec(&json!({ "ticket": ticket }))?;
    let ct = aead_seal(&hello_key, &nonce, INFO_WS_HELLO, &pt);

    let hello_frame = json!({
        "type": "e2eHello",
        "clientPubKey": B64_URL.encode(c_pub.as_bytes()),
        "nonce": B64_URL.encode(nonce),
        "ciphertext": B64_URL.encode(ct),
    });
    ws.send(Message::Text(hello_frame.to_string().into())).await?;

    match tokio::time::timeout(Duration::from_secs(3), ws.next()).await? {
        Some(Ok(Message::Text(text))) => {
            let ready: Value = serde_json::from_str(&text)?;
            assert_eq!(ready["type"], "e2eReady");
            let e_s_raw = decode_pubkey(ready["serverEphemeralPubKey"].as_str().expect("e_s"));
            let e_s_pub = PublicKey::from(e_s_raw);
            let shared_fs = c_priv.diffie_hellman(&e_s_pub);

            let mut ikm = [0u8; 64];
            ikm[..32].copy_from_slice(shared_static.as_bytes());
            ikm[32..].copy_from_slice(shared_fs.as_bytes());

            let mut salt_sess = [0u8; 96];
            salt_sess[..32].copy_from_slice(c_pub.as_bytes());
            salt_sess[32..64].copy_from_slice(&e_s_raw);
            salt_sess[64..].copy_from_slice(server_pub);

            let k_c2s = hkdf32(&ikm, &salt_sess, INFO_WS_C2S);
            let k_s2c = hkdf32(&ikm, &salt_sess, INFO_WS_S2C);
            Ok((ws, Some((k_c2s, k_s2c)), None))
        }
        Some(Ok(Message::Close(Some(frame)))) => {
            Ok((ws, None, Some((frame.code.into(), frame.reason.to_string()))))
        }
        other => anyhow::bail!("unexpected handshake response: {other:?}"),
    }
}

#[tokio::test]
async fn server_identity_key_persists_across_restart_and_exposed_on_environment_and_invite() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-identity");
    let db_path = tmp.path().join("cgear.db");
    let worktrees = tmp.path().join("wt");

    let first = spawn_server(&db_path, &worktrees).await?;
    let (status, body) = raw_http(first.addr, "GET", "/api/environment", None).await?;
    assert_eq!(status, 200);
    let env1: Value = serde_json::from_str(&body)?;
    let pub1 = env1["serverPublicKey"]
        .as_str()
        .expect("serverPublicKey exposed on /api/environment")
        .to_owned();
    assert_eq!(decode_pubkey(&pub1).len(), 32);

    let invite = {
        let mut db = first.state.orchestrator.db().lock().expect("db");
        let stored_sk: String = db.connection().query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [SERVER_IDENTITY_META_KEY],
            |r| r.get(0),
        )?;
        assert_eq!(B64_URL.decode(&stored_sk)?.len(), 32);
        create_invite(&mut db, Some("pin".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    assert_eq!(invite.server_public_key.as_deref(), Some(pub1.as_str()));

    drop(first);

    // Restart against the same SQLite DB and verify identical server identity key.
    let second = spawn_server(&db_path, &worktrees).await?;
    let (status, body) = raw_http(second.addr, "GET", "/api/environment", None).await?;
    assert_eq!(status, 200);
    let env2: Value = serde_json::from_str(&body)?;
    assert_eq!(env2["serverPublicKey"].as_str(), Some(pub1.as_str()));

    // Check `cgear invite --json` CLI output carries serverPublicKey.
    let bin = env!("CARGO_BIN_EXE_cgear");
    let output = std::process::Command::new(bin)
        .args(["--data-dir", tmp.path().to_str().unwrap(), "invite", "--json"])
        .output()?;
    assert!(output.status.success(), "cgear invite failed: {:?}", output);
    let cli_invite: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(cli_invite["serverPublicKey"].as_str(), Some(pub1.as_str()));

    Ok(())
}

#[tokio::test]
async fn encrypted_pairing_exchange_round_trip_and_rejects_tampering() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-pairing");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("e2e".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };

    let req_bytes = serde_json::to_vec(&json!({
        "code": invite.code,
        "deviceLabel": "e2e-client",
    }))?;

    // Tampered ciphertext rejected with 400 e2e_decrypt_failed.
    let (mut bad_env, _) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let mut bad_ct = B64_URL.decode(bad_env["ciphertext"].as_str().unwrap())?;
    bad_ct[0] ^= 0xff;
    bad_env["ciphertext"] = Value::String(B64_URL.encode(bad_ct));
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&bad_env.to_string())).await?;
    assert_eq!(status, 400);
    let err: Value = serde_json::from_str(&body)?;
    assert_eq!(err["code"], "e2e_decrypt_failed");

    // Wrong server public key rejected with 400 e2e_decrypt_failed.
    let wrong_priv = StaticSecret::from(random_bytes::<32>());
    let wrong_pub = PublicKey::from(&wrong_priv).to_bytes();
    let (wrong_env, _) =
        seal_client_envelope(&wrong_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&wrong_env.to_string())).await?;
    assert_eq!(status, 400);
    let err: Value = serde_json::from_str(&body)?;
    assert_eq!(err["code"], "e2e_decrypt_failed");

    // Valid encrypted pairing exchange succeeds and returns encrypted response.
    let (good_env, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&good_env.to_string())).await?;
    assert_eq!(status, 200, "unexpected pairing status {status}: {body}");
    let resp_env: Value = serde_json::from_str(&body)?;
    let resp_pt = open_server_envelope(&resp_key, INFO_PAIRING_RESP, &resp_env)?;
    let pairing: Value = serde_json::from_slice(&resp_pt)?;
    assert!(pairing["accessToken"].as_str().is_some());
    assert_eq!(
        pairing["environment"]["serverPublicKey"].as_str(),
        Some(server.state.identity.public_key_b64())
    );

    // Replaying the exact same encrypted pairing envelope is rejected with e2e_replay_detected.
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&good_env.to_string())).await?;
    assert_eq!(status, 400);
    let err: Value = serde_json::from_str(&body)?;
    assert_eq!(err["code"], "e2e_replay_detected");

    Ok(())
}

#[tokio::test]
async fn encrypted_http_tunnel_handles_auth_binary_and_rejects_recursion_and_tampering() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-http");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("http".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_bytes = serde_json::to_vec(&json!({ "code": invite.code, "deviceLabel": "http-client" }))?;
    let (env, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&env.to_string())).await?;
    assert_eq!(status, 200);
    let pairing: Value = serde_json::from_slice(&open_server_envelope(
        &resp_key,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let token = pairing["accessToken"].as_str().unwrap().to_owned();
    let auth_header = format!("Bearer {token}");

    // Authenticated GET /api/projects through /api/e2e.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "GET",
            "path": "/api/projects",
            "headers": { "authorization": auth_header },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    assert_eq!(resp["bodyEncoding"], "utf8");
    let projects: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    assert!(projects.is_array());

    // Authenticated POST /api/invites carries serverPublicKey.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/invites",
            "headers": {
                "authorization": auth_header,
                "content-type": "application/json",
            },
            "body": json!({ "label": "via-e2e" }).to_string(),
            "bodyEncoding": "utf8",
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    let created_invite: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    assert_eq!(
        created_invite["serverPublicKey"].as_str(),
        Some(server.state.identity.public_key_b64())
    );

    // Binary payload round-trip via /api/attachments (non-UTF-8 raw bytes).
    let binary_bytes: Vec<u8> = vec![0xff, 0xfe, 0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xc3, 0x28];
    let upload_body = json!({
        "name": "sample.png",
        "mimeType": "image/png",
        "dataBase64": B64_STANDARD.encode(&binary_bytes),
    })
    .to_string();
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/attachments",
            "headers": {
                "authorization": auth_header,
                "content-type": "application/json",
            },
            "body": upload_body,
            "bodyEncoding": "utf8",
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    let uploaded: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    let attachment_id = uploaded["id"].as_str().unwrap();

    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "GET",
            "path": format!("/api/attachments/{attachment_id}"),
            "headers": { "authorization": auth_header },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    assert_eq!(resp["bodyEncoding"], "base64");
    let decoded = B64_STANDARD.decode(resp["body"].as_str().unwrap())?;
    assert_eq!(decoded, binary_bytes);

    // Rejects /api/e2e recursion.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/e2e",
            "headers": HashMap::<String, String>::new(),
        }),
    )
    .await?;
    assert_eq!(status, 400);
    assert_eq!(resp["code"], "bad_request");

    // Rejects /api/ws inside HTTP tunnel.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "GET",
            "path": "/api/ws?e2e=1",
            "headers": HashMap::<String, String>::new(),
        }),
    )
    .await?;
    assert_eq!(status, 400);
    assert_eq!(resp["code"], "bad_request");

    // Rejects tampered ciphertext.
    let inner = serde_json::to_vec(&json!({
        "method": "GET",
        "path": "/api/environment",
        "headers": {},
    }))?;
    let (mut bad_env, _) = seal_client_envelope(&server_pub, INFO_HTTP_REQ, INFO_HTTP_RESP, &inner);
    let mut bad_ct = B64_URL.decode(bad_env["ciphertext"].as_str().unwrap())?;
    bad_ct[0] ^= 0x01;
    bad_env["ciphertext"] = Value::String(B64_URL.encode(bad_ct));
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&bad_env.to_string())).await?;
    assert_eq!(status, 400);
    let err: Value = serde_json::from_str(&body)?;
    assert_eq!(err["code"], "e2e_decrypt_failed");

    Ok(())
}

#[tokio::test]
async fn encrypted_ws_tunnel_pfs_handshake_bidirectional_and_replay_rejection() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-ws");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    // 1. Invalid ticket closes with 4408 (ticket_expired).
    let (_ws, keys, close) = ws_e2e_connect(server.addr, &server_pub, "bogus-ticket").await?;
    assert!(keys.is_none());
    assert_eq!(close, Some((WS_CLOSE_TICKET_EXPIRED, "ticket_expired".to_owned())));

    // Mint valid ticket via encrypted pairing + encrypted /api/ws-ticket.
    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("ws".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_bytes = serde_json::to_vec(&json!({ "code": invite.code, "deviceLabel": "ws-client" }))?;
    let (env, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&env.to_string())).await?;
    assert_eq!(status, 200);
    let pairing: Value = serde_json::from_slice(&open_server_envelope(
        &resp_key,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let token = pairing["accessToken"].as_str().unwrap();

    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": format!("Bearer {token}") },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    let ticket_json: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    let ticket = ticket_json["ticket"].as_str().unwrap().to_owned();

    // 2. Valid PFS handshake and bidirectional encrypted Ping/Pong.
    let (mut ws, keys, close) = ws_e2e_connect(server.addr, &server_pub, &ticket).await?;
    assert_eq!(close, None);
    let (k_c2s, k_s2c) = keys.expect("session keys");

    // Reusing the already-consumed ticket closes with 4408 (ticket_expired).
    let (_ws_dup, keys_dup, close_dup) = ws_e2e_connect(server.addr, &server_pub, &ticket).await?;
    assert!(keys_dup.is_none());
    assert_eq!(close_dup, Some((WS_CLOSE_TICKET_EXPIRED, "ticket_expired".to_owned())));

    let ping0 = json!({ "type": "ping", "ts": 12345 }).to_string();
    let ct0 = aead_seal(&k_c2s, &seq_nonce(0), b"cgear-e2e-v1:ws:c2s:0", ping0.as_bytes());
    let wire0 = json!({
        "type": "e2e",
        "seq": 0,
        "ciphertext": B64_URL.encode(&ct0),
    });
    ws.send(Message::Text(wire0.to_string().into())).await?;

    let msg = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await?
        .expect("pong frame")?;
    let Message::Text(pong_wire) = msg else {
        anyhow::bail!("expected encrypted text frame, got {msg:?}");
    };
    let pong_env: Value = serde_json::from_str(&pong_wire)?;
    assert_eq!(pong_env["type"], "e2e");
    assert_eq!(pong_env["seq"], 0);
    let pong_pt = aead_open(
        &k_s2c,
        &seq_nonce(0),
        b"cgear-e2e-v1:ws:s2c:0",
        &B64_URL.decode(pong_env["ciphertext"].as_str().unwrap())?,
    )?;
    let pong: Value = serde_json::from_slice(&pong_pt)?;
    assert_eq!(pong["type"], "pong");
    assert_eq!(pong["ts"], 12345);

    // 3. Replaying seq=0 immediately closes with 4400.
    ws.send(Message::Text(wire0.to_string().into())).await?;
    match tokio::time::timeout(Duration::from_secs(3), ws.next()).await? {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), WS_CLOSE_E2E_ERROR);
        }
        other => anyhow::bail!("expected 4400 close on replay, got {other:?}"),
    }

    // 4. Tampered ciphertext closes with 4400.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": format!("Bearer {token}") },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    let ticket2 = serde_json::from_str::<Value>(resp["body"].as_str().unwrap())?["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    let (mut ws2, keys2, _) = ws_e2e_connect(server.addr, &server_pub, &ticket2).await?;
    let (k_c2s_2, _) = keys2.unwrap();
    let mut bad_ct = aead_seal(&k_c2s_2, &seq_nonce(0), b"cgear-e2e-v1:ws:c2s:0", ping0.as_bytes());
    bad_ct[0] ^= 0xff;
    ws2.send(Message::Text(
        json!({ "type": "e2e", "seq": 0, "ciphertext": B64_URL.encode(bad_ct) })
            .to_string()
            .into(),
    ))
    .await?;
    match tokio::time::timeout(Duration::from_secs(3), ws2.next()).await? {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), WS_CLOSE_E2E_ERROR);
        }
        other => anyhow::bail!("expected 4400 close on tampered ws frame, got {other:?}"),
    }

    // 5. Plaintext frame after handshake closes with 4400.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": format!("Bearer {token}") },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    let ticket3 = serde_json::from_str::<Value>(resp["body"].as_str().unwrap())?["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    let (mut ws3, _, _) = ws_e2e_connect(server.addr, &server_pub, &ticket3).await?;
    ws3.send(Message::Text(ping0.into())).await?;
    match tokio::time::timeout(Duration::from_secs(3), ws3.next()).await? {
        Some(Ok(Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), WS_CLOSE_E2E_ERROR);
        }
        other => anyhow::bail!("expected 4400 close on plaintext ws frame, got {other:?}"),
    }

    // 6. Revoked auth_sessions row closes with 4401 (session_revoked).
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": format!("Bearer {token}") },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    let revoked_ticket = serde_json::from_str::<Value>(resp["body"].as_str().unwrap())?["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    let session_id = pairing["sessionId"].as_str().unwrap();
    {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().execute(
            "UPDATE auth_sessions SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE session_id = ?1",
            [session_id],
        )?;
    }
    let (_ws_revoked, keys_revoked, close_revoked) =
        ws_e2e_connect(server.addr, &server_pub, &revoked_ticket).await?;
    assert!(keys_revoked.is_none());
    assert_eq!(close_revoked, Some((WS_CLOSE_INVALID_TICKET, "session_revoked".to_owned())));

    // 7. Expired auth_sessions row closes with 4401 (session_expired).
    let invite_exp = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("ws-exp".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_exp = serde_json::to_vec(&json!({ "code": invite_exp.code, "deviceLabel": "ws-exp" }))?;
    let (env_exp, resp_key_exp) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_exp);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&env_exp.to_string())).await?;
    assert_eq!(status, 200);
    let pairing_exp: Value = serde_json::from_slice(&open_server_envelope(
        &resp_key_exp,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let token_exp = pairing_exp["accessToken"].as_str().unwrap();
    let session_id_exp = pairing_exp["sessionId"].as_str().unwrap();
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": format!("Bearer {token_exp}") },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    let expired_ticket = serde_json::from_str::<Value>(resp["body"].as_str().unwrap())?["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().execute(
            "UPDATE auth_sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE session_id = ?1",
            [session_id_exp],
        )?;
    }
    let (_ws_exp, keys_exp, close_exp) =
        ws_e2e_connect(server.addr, &server_pub, &expired_ticket).await?;
    assert!(keys_exp.is_none());
    assert_eq!(close_exp, Some((WS_CLOSE_INVALID_TICKET, "session_expired".to_owned())));

    Ok(())
}

#[tokio::test]
async fn encrypted_http_envelope_replay_is_rejected_and_executes_once() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-replay");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("replay".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_bytes = serde_json::to_vec(&json!({ "code": invite.code, "deviceLabel": "replay-client" }))?;
    let (env, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&env.to_string())).await?;
    assert_eq!(status, 200);
    let pairing: Value = serde_json::from_slice(&open_server_envelope(
        &resp_key,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let auth_header = format!("Bearer {}", pairing["accessToken"].as_str().unwrap());

    let before_count: i64 = {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().query_row("SELECT COUNT(*) FROM pairing_links", [], |r| r.get(0))?
    };

    let inner_bytes = serde_json::to_vec(&json!({
        "method": "POST",
        "path": "/api/invites",
        "headers": {
            "authorization": auth_header,
            "content-type": "application/json",
        },
        "body": json!({ "label": "single-shot" }).to_string(),
        "bodyEncoding": "utf8",
    }))?;
    let (envelope, env_resp_key) =
        seal_client_envelope(&server_pub, INFO_HTTP_REQ, INFO_HTTP_RESP, &inner_bytes);

    // Unauthenticated tampered copy with the same clientPubKey+nonce must NOT poison the replay cache.
    let mut tampered = envelope.clone();
    let mut tampered_ct = B64_URL.decode(tampered["ciphertext"].as_str().unwrap())?;
    tampered_ct[0] ^= 0x55;
    tampered["ciphertext"] = Value::String(B64_URL.encode(tampered_ct));
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&tampered.to_string())).await?;
    assert_eq!(status, 400);
    assert_eq!(serde_json::from_str::<Value>(&body)?["code"], "e2e_decrypt_failed");

    // First valid envelope succeeds and creates exactly one invite row.
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&envelope.to_string())).await?;
    assert_eq!(status, 200);
    let resp_pt = open_server_envelope(&env_resp_key, INFO_HTTP_RESP, &serde_json::from_str(&body)?)?;
    let inner_resp: Value = serde_json::from_slice(&resp_pt)?;
    assert_eq!(inner_resp["status"], 200);

    // Exact replay is rejected with 400 e2e_replay_detected and does NOT re-execute the mutation.
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&envelope.to_string())).await?;
    assert_eq!(status, 400);
    let err: Value = serde_json::from_str(&body)?;
    assert_eq!(err["code"], "e2e_replay_detected");
    assert_eq!(err["message"], "Duplicate E2E envelope rejected.");
    assert_eq!(err["retryable"], false);

    let after_count: i64 = {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().query_row("SELECT COUNT(*) FROM pairing_links", [], |r| r.get(0))?
    };
    assert_eq!(after_count, before_count + 1);

    Ok(())
}

#[tokio::test]
async fn encrypted_http_tunnel_supports_ws_ticket_and_head_attachment() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-ws-ticket-head");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("ticket-head".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_bytes = serde_json::to_vec(&json!({ "code": invite.code, "deviceLabel": "ticket-head-client" }))?;
    let (env, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&env.to_string())).await?;
    assert_eq!(status, 200);
    let pairing: Value = serde_json::from_slice(&open_server_envelope(
        &resp_key,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let auth_header = format!("Bearer {}", pairing["accessToken"].as_str().unwrap());

    // Regression guard: POST /api/ws-ticket succeeds through /api/e2e.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/ws-ticket",
            "headers": { "authorization": auth_header },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    let ticket_body: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    assert!(ticket_body["ticket"].as_str().is_some_and(|t| !t.is_empty()));
    assert!(ticket_body["expiresAt"].as_str().is_some_and(|t| !t.is_empty()));

    // Upload an attachment, then verify HEAD through /api/e2e returns metadata with an empty body.
    let payload_bytes = b"head-check-payload".to_vec();
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "POST",
            "path": "/api/attachments",
            "headers": {
                "authorization": auth_header,
                "content-type": "application/json",
            },
            "body": json!({
                "name": "note.txt",
                "mimeType": "text/plain",
                "dataBase64": B64_STANDARD.encode(&payload_bytes),
            })
            .to_string(),
            "bodyEncoding": "utf8",
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    let uploaded: Value = serde_json::from_str(resp["body"].as_str().unwrap())?;
    let attachment_id = uploaded["id"].as_str().unwrap();

    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "HEAD",
            "path": format!("/api/attachments/{attachment_id}"),
            "headers": { "authorization": auth_header },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    assert_eq!(resp["body"].as_str(), Some(""));
    assert_eq!(resp["headers"]["cache-control"].as_str(), Some("no-store"));
    assert!(resp["headers"]["content-type"].as_str().is_some());

    // HEAD for a missing attachment returns inner 404.
    let (status, resp) = e2e_http_call(
        server.addr,
        &server_pub,
        json!({
            "method": "HEAD",
            "path": "/api/attachments/att_00000000-0000-0000-0000-000000000000",
            "headers": { "authorization": auth_header },
        }),
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 404);

    Ok(())
}

fn derive_session_material(
    c_priv: &StaticSecret,
    c_pub: &PublicKey,
    server_pub: &[u8; 32],
) -> (String, [u8; 32], [u8; 32], [u8; 32]) {
    let shared = c_priv.diffie_hellman(&PublicKey::from(*server_pub));
    assert!(shared.was_contributory());
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(c_pub.as_bytes());
    salt[32..].copy_from_slice(server_pub);
    let hk = Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes());
    let mut sid_raw = [0u8; 16];
    hk.expand(b"cgear-e2e-v2:http-sess:id", &mut sid_raw).expect("sid");
    let sess_req_key = hkdf32(shared.as_bytes(), &salt, b"cgear-e2e-v2:http-sess:req");
    let sess_resp_key = hkdf32(shared.as_bytes(), &salt, b"cgear-e2e-v2:http-sess:resp");
    let v1_resp_key = hkdf32(shared.as_bytes(), &salt, INFO_HTTP_RESP);
    (B64_URL.encode(sid_raw), sess_req_key, sess_resp_key, v1_resp_key)
}

async fn e2e_session_http_call(
    addr: SocketAddr,
    session_id: &str,
    req_key: &[u8; 32],
    resp_key: &[u8; 32],
    seq: u64,
    inner: &Value,
) -> Result<(u16, Value)> {
    let method = inner["method"].as_str().unwrap().trim().to_ascii_uppercase();
    let path = inner["path"].as_str().unwrap();
    let pt = serde_json::to_vec(inner)?;
    let req_aad = format!("cgear-e2e-v2:http:req:{session_id}:{seq}");
    let ct = aead_seal(req_key, &seq_nonce(seq), req_aad.as_bytes(), &pt);
    let env = json!({
        "e2e": 2,
        "sessionId": session_id,
        "seq": seq,
        "ciphertext": B64_URL.encode(ct),
    });
    let (status, body) = raw_http(addr, "POST", "/api/e2e", Some(&env.to_string())).await?;
    if status != 200 {
        return Ok((status, serde_json::from_str(&body)?));
    }
    let resp_env: Value = serde_json::from_str(&body)?;
    assert_eq!(resp_env["e2e"], 2);
    assert_eq!(resp_env["sessionId"], session_id);
    assert_eq!(resp_env["seq"], seq);
    let resp_aad = format!("cgear-e2e-v2:http:resp:{session_id}:{seq}:{method}:{path}");
    let resp_pt = aead_open(
        resp_key,
        &seq_nonce(seq),
        resp_aad.as_bytes(),
        &B64_URL.decode(resp_env["ciphertext"].as_str().unwrap())?,
    )?;
    Ok((status, serde_json::from_slice(&resp_pt)?))
}

#[tokio::test]
async fn e2e_session_fast_path_round_trips_concurrent_enforces_replay_and_falls_back_on_unknown() -> Result<()> {
    let tmp = TempDir::new("cgear-e2e-session-fast");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = *server.state.identity.public_key_bytes();

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(&mut db, Some("sess-fast".to_owned()), default_scopes(), RuntimeMode::FullAccess, 300)?
    };
    let req_bytes = serde_json::to_vec(&json!({ "code": invite.code, "deviceLabel": "sess-client" }))?;
    let (p_env, p_resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);
    let (status, body) = raw_http(server.addr, "POST", "/api/pairing/exchange", Some(&p_env.to_string())).await?;
    assert_eq!(status, 200);
    let pairing: Value = serde_json::from_slice(&open_server_envelope(
        &p_resp_key,
        INFO_PAIRING_RESP,
        &serde_json::from_str(&body)?,
    )?)?;
    let auth_header = format!("Bearer {}", pairing["accessToken"].as_str().unwrap());

    // 1. Handshake with establishSession: true returns confirmed HKDF-derived sessionId.
    let c_priv = StaticSecret::from(random_bytes::<32>());
    let c_pub = PublicKey::from(&c_priv);
    let (expected_sid, sess_req_key, sess_resp_key, v1_resp_key) =
        derive_session_material(&c_priv, &c_pub, &server_pub);
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(c_pub.as_bytes());
    salt[32..].copy_from_slice(&server_pub);
    let v1_req_key = hkdf32(
        c_priv.diffie_hellman(&PublicKey::from(server_pub)).as_bytes(),
        &salt,
        INFO_HTTP_REQ,
    );
    let inner_get = json!({
        "method": "GET",
        "path": "/api/projects",
        "headers": { "authorization": auth_header },
    });
    let nonce = random_bytes::<12>();
    let ct = aead_seal(&v1_req_key, &nonce, INFO_HTTP_REQ, &serde_json::to_vec(&inner_get)?);
    let handshake_env = json!({
        "e2e": 1,
        "clientPubKey": B64_URL.encode(c_pub.as_bytes()),
        "nonce": B64_URL.encode(nonce),
        "ciphertext": B64_URL.encode(ct),
        "establishSession": true,
    });
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&handshake_env.to_string())).await?;
    assert_eq!(status, 200);
    let hs_resp: Value = serde_json::from_str(&body)?;
    assert_eq!(hs_resp["sessionId"].as_str(), Some(expected_sid.as_str()));
    let hs_inner: Value = serde_json::from_slice(&open_server_envelope(&v1_resp_key, INFO_HTTP_RESP, &hs_resp)?)?;
    assert_eq!(hs_inner["status"], 200);

    // 2. Out-of-order concurrent fast-path e2e: 2 calls succeed (seq 2, 0, 1).
    for seq in [2u64, 0, 1] {
        let (status, inner_resp) = e2e_session_http_call(
            server.addr,
            &expected_sid,
            &sess_req_key,
            &sess_resp_key,
            seq,
            &inner_get,
        )
        .await?;
        assert_eq!(status, 200);
        assert_eq!(inner_resp["status"], 200);
        assert!(serde_json::from_str::<Value>(inner_resp["body"].as_str().unwrap())?.is_array());
    }

    // 3. Replaying seq 1 on e2e: 2 is rejected with 400 e2e_replay_detected.
    let (status, err_body) = e2e_session_http_call(
        server.addr,
        &expected_sid,
        &sess_req_key,
        &sess_resp_key,
        1,
        &inner_get,
    )
    .await?;
    assert_eq!(status, 400);
    assert_eq!(err_body["code"], "e2e_replay_detected");

    // 4. Mutation replay executes exactly once.
    let before_count: i64 = {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().query_row("SELECT COUNT(*) FROM pairing_links", [], |r| r.get(0))?
    };
    let create_invite_inner = json!({
        "method": "POST",
        "path": "/api/invites",
        "headers": {
            "authorization": auth_header,
            "content-type": "application/json",
        },
        "body": json!({ "label": "e2e-v2-once" }).to_string(),
        "bodyEncoding": "utf8",
    });
    let (status, resp) = e2e_session_http_call(
        server.addr,
        &expected_sid,
        &sess_req_key,
        &sess_resp_key,
        3,
        &create_invite_inner,
    )
    .await?;
    assert_eq!(status, 200);
    assert_eq!(resp["status"], 200);
    let (status, err) = e2e_session_http_call(
        server.addr,
        &expected_sid,
        &sess_req_key,
        &sess_resp_key,
        3,
        &create_invite_inner,
    )
    .await?;
    assert_eq!(status, 400);
    assert_eq!(err["code"], "e2e_replay_detected");
    let after_count: i64 = {
        let db = server.state.orchestrator.db().lock().expect("db");
        db.connection().query_row("SELECT COUNT(*) FROM pairing_links", [], |r| r.get(0))?
    };
    assert_eq!(after_count, before_count + 1);

    // 5. Unknown session (e.g. after server restart) returns 409 e2e_session_unknown.
    let (status, err) = e2e_session_http_call(
        server.addr,
        "AAAAAAAAAAAAAAAAAAAAAA",
        &sess_req_key,
        &sess_resp_key,
        0,
        &inner_get,
    )
    .await?;
    assert_eq!(status, 409);
    assert_eq!(err["code"], "e2e_session_unknown");

    // 6. Standard e2e: 1 request WITHOUT establishSession omits sessionId (backwards-compat).
    let (plain_env, plain_resp_key) = seal_client_envelope(
        &server_pub,
        INFO_HTTP_REQ,
        INFO_HTTP_RESP,
        &serde_json::to_vec(&inner_get)?,
    );
    let (status, body) = raw_http(server.addr, "POST", "/api/e2e", Some(&plain_env.to_string())).await?;
    assert_eq!(status, 200);
    let plain_resp_env: Value = serde_json::from_str(&body)?;
    assert!(plain_resp_env.get("sessionId").is_none());
    let _ = open_server_envelope(&plain_resp_key, INFO_HTTP_RESP, &plain_resp_env)?;

    Ok(())
}

#[tokio::test]
async fn e2e_cross_origin_pairing_grants_cors_until_session_revoked() -> Result<()> {
    use axum::body::to_bytes;
    use tower::ServiceExt;

    let tmp = TempDir::new("cgear-e2e-cors-pair");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let server_pub = decode_pubkey(&server.state.identity.public_key_b64());
    let web_origin = "http://web-a.test:7319";

    let invite = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        create_invite(
            &mut db,
            Some("web-e2e".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )?
    };
    let req_bytes = serde_json::to_vec(&json!({
        "code": invite.code,
        "deviceLabel": "c-gear (web)",
    }))?;
    let (envelope, resp_key) =
        seal_client_envelope(&server_pub, INFO_PAIRING_REQ, INFO_PAIRING_RESP, &req_bytes);

    let pair_req = axum::http::Request::builder()
        .method("POST")
        .uri("/api/pairing/exchange")
        .header("host", server.addr.to_string())
        .header("origin", web_origin)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(envelope.to_string()))
        .unwrap();
    let pair_resp = cgear_server::http_ws::build_router(server.state.clone())
        .oneshot(pair_req)
        .await
        .unwrap();
    assert_eq!(pair_resp.status().as_u16(), 200);
    assert_eq!(
        pair_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(web_origin)
    );
    let resp_bytes = to_bytes(pair_resp.into_body(), 1024 * 1024).await.unwrap();
    let resp_env: Value = serde_json::from_slice(&resp_bytes)?;
    let opened = open_server_envelope(&resp_key, INFO_PAIRING_RESP, &resp_env)?;
    let paired: Value = serde_json::from_slice(&opened)?;
    let session_id =
        cgear_contracts::SessionId::from(paired["sessionId"].as_str().expect("sessionId"));

    // After E2E pairing succeeds, /api/e2e preflight and API calls from web_origin are trusted.
    let e2e_preflight = axum::http::Request::builder()
        .method("OPTIONS")
        .uri("/api/e2e")
        .header("host", server.addr.to_string())
        .header("origin", web_origin)
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type")
        .body(axum::body::Body::empty())
        .unwrap();
    let preflight_resp = cgear_server::http_ws::build_router(server.state.clone())
        .oneshot(e2e_preflight)
        .await
        .unwrap();
    assert_eq!(preflight_resp.status().as_u16(), 204);
    assert_eq!(
        preflight_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(web_origin)
    );

    // Revoking the session ends CORS trust immediately.
    {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        cgear_server::auth::revoke_session(&mut db, &session_id)?;
    }
    let after_revoke = axum::http::Request::builder()
        .method("OPTIONS")
        .uri("/api/e2e")
        .header("host", server.addr.to_string())
        .header("origin", web_origin)
        .header("access-control-request-method", "POST")
        .body(axum::body::Body::empty())
        .unwrap();
    let revoke_resp = cgear_server::http_ws::build_router(server.state.clone())
        .oneshot(after_revoke)
        .await
        .unwrap();
    assert_eq!(revoke_resp.headers().get("access-control-allow-origin"), None);
    Ok(())
}

#[tokio::test]
async fn e2e_endpoint_skips_outer_compression_while_api_compresses() -> Result<()> {
    use tower::ServiceExt;

    let tmp = TempDir::new("cgear-e2e-compression");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let router = cgear_server::http_ws::build_router(server.state.clone());

    let e2e_req = axum::http::Request::builder()
        .method("POST")
        .uri("/api/e2e")
        .header("content-type", "application/json")
        .header("accept-encoding", "br, gzip")
        .body(axum::body::Body::from(r#"{"e2e":1,"clientPubKey":"bad","nonce":"bad","ciphertext":"bad"}"#))
        .unwrap();
    let e2e_resp = router.clone().oneshot(e2e_req).await.unwrap();
    assert_eq!(
        e2e_resp.headers().get(axum::http::header::CONTENT_ENCODING),
        None,
        "/api/e2e must bypass outer CompressionLayer"
    );

    let api_req = axum::http::Request::builder()
        .method("GET")
        .uri("/api/environment")
        .header("accept-encoding", "gzip")
        .body(axum::body::Body::empty())
        .unwrap();
    let api_resp = router.oneshot(api_req).await.unwrap();
    assert_eq!(api_resp.status(), axum::http::StatusCode::OK);
    assert_eq!(
        api_resp
            .headers()
            .get(axum::http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip"),
        "regular /api/* JSON responses should still be compressed"
    );
    Ok(())
}

#[tokio::test]
async fn secret_providers_require_tunnel_scopes_and_keep_keyring_write_only() -> Result<()> {
    use cgear_contracts::{AuthScope, ProviderDriverKind, ProviderSettingsEntry, ServerSettings};
    use cgear_core::SettingsStore;
    let tmp = TempDir::new("secret-providers");
    let server = spawn_server(&tmp.path().join("cgear.db"), &tmp.path().join("wt")).await?;
    let public = *server.state.identity.public_key_bytes();
    let marker = "opaque-test-value";
    let reference = "secret://keyring/private-key";
    let mut settings = ServerSettings::default();
    let mut entry = ProviderSettingsEntry::new(ProviderDriverKind::Pi);
    entry.env.insert("API_TOKEN".into(), reference.into());
    settings.providers.insert("pi".into(), entry);
    {
        let db = server.state.orchestrator.db().lock().unwrap();
        SettingsStore::save_server_settings(db.connection(), &settings)?;
    }
    let mut tokens = vec![];
    for scope in [AuthScope::AccessRead, AuthScope::AccessWrite] {
        let invite = {
            let mut db = server.state.orchestrator.db().lock().unwrap();
            create_invite(&mut db, None, vec![scope], RuntimeMode::FullAccess, 300)?
        };
        let payload = json!({"code":invite.code, "deviceLabel":"client"});
        let (_, body) = raw_http(
            server.addr,
            "POST",
            "/api/pairing/exchange",
            Some(&payload.to_string()),
        )
        .await?;
        let response: Value = serde_json::from_str(&body)?;
        tokens.push(format!(
            "Bearer {}",
            response["accessToken"].as_str().unwrap()
        ));
    }
    let read = &tokens[0];
    let write = &tokens[1];
    let list = "/api/secrets/providers";
    let probe = "/api/secrets/providers/keyring/probe";
    let store = "/api/secrets/keyring";
    let delete = "/api/secrets/keyring/private-key";
    let body = json!({"key":"private-key","secret":marker}).to_string();
    assert_ne!(
        raw_http(server.addr, "POST", store, Some(&body)).await?.0,
        204
    );
    for (method, path, auth, expected) in [
        ("GET", list, "", 401),
        ("GET", list, write.as_str(), 403),
        ("POST", probe, read.as_str(), 403),
        ("POST", store, read.as_str(), 403),
        ("POST", store, write.as_str(), 204),
        ("GET", list, read.as_str(), 200),
        ("POST", probe, write.as_str(), 200),
        ("GET", "/api/settings", read.as_str(), 200),
        ("DELETE", delete, read.as_str(), 403),
        ("DELETE", delete, write.as_str(), 204),
    ] {
        let mut request = json!({
            "method":method, "path":path,
            "headers":{"authorization":auth, "content-type":"application/json"}
        });
        if path == store {
            request["body"] = json!(body);
        }
        let (_, response) = e2e_http_call(server.addr, &public, request).await?;
        assert_eq!(response["status"], expected, "{method} {path}");
        assert!(!response.to_string().contains(marker));
        assert!(!response.to_string().contains(reference));
        if expected == 204 {
            assert_eq!(response["body"], "");
        }
        if expected == 200 && path == list {
            let rows: Value = serde_json::from_str(response["body"].as_str().unwrap())?;
            assert_eq!(rows[0]["health"], "available");
            assert_eq!(rows[0]["capabilities"]["delete"], true);
        }
        if path == "/api/settings" {
            assert!(!response.to_string().contains("API_TOKEN"));
            assert_eq!(
                server
                    .state
                    .secret_providers
                    .resolve(reference)
                    .await
                    .unwrap()
                    .as_str(),
                marker
            );
            let db = server.state.orchestrator.db().lock().unwrap();
            assert_eq!(
                SettingsStore::get_server_settings(db.connection())?.providers["pi"].env["API_TOKEN"],
                reference
            );
        }
    }
    assert!(
        server
            .state
            .secret_providers
            .resolve(reference)
            .await
            .is_err()
    );
    Ok(())
}
