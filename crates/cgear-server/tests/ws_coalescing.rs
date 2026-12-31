use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::Result;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use cgear_contracts::{
    RunId, RuntimeMode, ThreadId, ThreadStreamMessage, TurnItemId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes, exchange_invite};
use cgear_server::e2e::{INFO_WS_C2S, INFO_WS_HELLO, INFO_WS_S2C};
use cgear_server::{AppState, start_server};
use futures_util::{SinkExt, StreamExt};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2_11::Sha256;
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

async fn spawn_server(tmp: &Path) -> Result<(TestServer, String)> {
    let db = Database::open(&tmp.join("cgear.db"))?;
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "WS Coalesce Test".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..OrchestratorConfig::default()
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let state = AppState::new_with_worktrees_root(
        orchestrator,
        ProviderRegistry::new(),
        addr,
        tmp.join("wt"),
    );
    let token = {
        let mut db = state.orchestrator.db().lock().expect("db");
        let invite = create_invite(
            &mut db,
            Some("ws-coalesce".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )?;
        let env = cgear_contracts::EnvironmentDescriptor {
            environment_id: cgear_contracts::EnvironmentId::new("env-ws-coalesce"),
            name: "WS Coalesce".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: Some(state.identity.public_key_b64().to_owned()),
            providers: Vec::new(),
        };
        exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: invite.code,
                device_label: "test".to_owned(),
                device_os: None,
                device_type: None,
            },
            env,
        )?
        .access_token
    };
    let server_state = state.clone();
    let task = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    Ok((TestServer { addr, state, task }, token))
}

async fn create_thread(server: &TestServer, tmp: &Path) -> Result<(ThreadId, u64)> {
    let project_dir = tmp.join("repo");
    std::fs::create_dir_all(&project_dir)?;
    let project_id = cgear_contracts::ProjectId::new("proj-coalesce-1");
    server
        .state
        .orchestrator
        .dispatch(cgear_contracts::OrchestrationCommand::ProjectCreate {
            command_id: cgear_contracts::CommandId::new("cmd-proj-1"),
            project_id: project_id.clone(),
            title: "demo".to_owned(),
            workspace_root: project_dir.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await?;
    let thread_id = ThreadId::new("thread-coalesce-1");
    server
        .state
        .orchestrator
        .dispatch(cgear_contracts::OrchestrationCommand::ThreadCreate {
            command_id: cgear_contracts::CommandId::new("cmd-thread-1"),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "coalesce".to_owned(),
            model_selection: cgear_contracts::ModelSelection {
                instance_id: cgear_contracts::ProviderInstanceId::new("pi"),
                model: "test".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: cgear_contracts::InteractionMode::Default,
            created_by: cgear_contracts::Actor::User,
            creation_source: cgear_contracts::CreationSource::Client,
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
        .await?;
    let seq = {
        let db = server.state.orchestrator.db().lock().expect("db");
        cgear_core::ProjectionStore::latest_seq(db.connection())?
    };
    Ok((thread_id, seq))
}

fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut out = [0u8; 32];
    hk.expand(info, &mut out).expect("hkdf");
    out
}

fn seq_nonce(seq: u64) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[4..12].copy_from_slice(&seq.to_be_bytes());
    n
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("getrandom");
    out
}

#[tokio::test]
async fn ws_stream_coalesces_burst_of_200_text_deltas_and_preserves_barrier_ordering() -> Result<()> {
    let tmp = TempDir::new("cgear-ws-coalesce-text");
    let (server, token) = spawn_server(tmp.path()).await?;
    let (thread_id, base_seq) = create_thread(&server, tmp.path()).await?;

    let session = {
        let db = server.state.orchestrator.db().lock().expect("db");
        cgear_server::auth::authenticate_bearer(&db, &token)?
    };
    let (ticket, _) = server
        .state
        .tickets
        .try_mint_ws_ticket(&session)
        .expect("mint ws ticket");
    let ws_url = format!("ws://{}/api/ws?ticket={ticket}", server.addr);
    let (mut ws, _) = connect_async(&ws_url).await?;

    // Subscribe to thread stream.
    ws.send(Message::Text(
        json!({
            "type": "subscribeThread",
            "threadId": thread_id,
            "afterSeq": base_seq,
        })
        .to_string()
        .into(),
    ))
    .await?;

    // Drain initial Snapshot / Synchronized frames.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(120), ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let v: Value = serde_json::from_str(&text)?;
                if v["message"]["type"] == "synchronized" {
                    break;
                }
            }
            _ => break,
        }
    }

    // 1. Isolated single delta arrives immediately (well under 16ms coalesce window).
    let single_start = Instant::now();
    server.state.orchestrator.hub().publish_thread(
        &thread_id,
        ThreadStreamMessage::TextDelta {
            seq: base_seq,
            thread_id: thread_id.clone(),
            run_id: Some(RunId::new("run-1")),
            item_id: TurnItemId::new("item-single"),
            delta: "first!".to_owned(),
            is_reasoning: false,
        },
    );
    let first_msg = tokio::time::timeout(Duration::from_secs(1), ws.next())
        .await?
        .expect("isolated delta")?;
    let single_elapsed = single_start.elapsed();
    let first_json: Value = serde_json::from_str(first_msg.to_text()?)?;
    assert_eq!(first_json["message"]["delta"], "first!");
    assert!(
        single_elapsed < Duration::from_millis(15),
        "isolated delta should flush immediately, took {single_elapsed:?}"
    );

    // Wait past the cooldown window so the burst starts fresh.
    tokio::time::sleep(Duration::from_millis(25)).await;

    // 2. Burst of 200 tiny TextDelta frames followed by a non-mergeable Synchronized barrier.
    let mut expected = String::new();
    for i in 0..200u32 {
        let chunk = format!("d{i} ");
        expected.push_str(&chunk);
        server.state.orchestrator.hub().publish_thread(
            &thread_id,
            ThreadStreamMessage::TextDelta {
                seq: base_seq,
                thread_id: thread_id.clone(),
                run_id: Some(RunId::new("run-1")),
                item_id: TurnItemId::new("item-burst"),
                delta: chunk,
                is_reasoning: false,
            },
        );
    }
    server.state.orchestrator.hub().publish_thread(
        &thread_id,
        ThreadStreamMessage::Synchronized { seq: base_seq + 1 },
    );

    let mut delta_frames = 0usize;
    let mut actual = String::new();
    let mut saw_barrier = false;
    while let Some(Ok(msg)) = tokio::time::timeout(Duration::from_secs(2), ws.next()).await? {
        if let Message::Text(text) = msg {
            let v: Value = serde_json::from_str(&text)?;
            match v["message"]["type"].as_str() {
                Some("textDelta") => {
                    assert!(
                        !saw_barrier,
                        "textDelta arrived after Synchronized barrier!"
                    );
                    delta_frames += 1;
                    actual.push_str(v["message"]["delta"].as_str().unwrap());
                }
                Some("synchronized") => {
                    saw_barrier = true;
                    break;
                }
                _ => {}
            }
        }
    }

    assert!(saw_barrier, "did not observe Synchronized barrier");
    assert_eq!(actual, expected, "concatenated payload must match exactly");
    assert!(
        delta_frames <= 10,
        "expected 200 deltas to coalesce into <= 10 WS frames, got {delta_frames}"
    );
    Ok(())
}

#[tokio::test]
async fn ws_e2e_burst_coalesces_encrypted_frames_with_monotonic_seq() -> Result<()> {
    let tmp = TempDir::new("cgear-ws-coalesce-e2e");
    let (server, _token) = spawn_server(tmp.path()).await?;
    let (thread_id, base_seq) = create_thread(&server, tmp.path()).await?;

    let session = {
        let mut db = server.state.orchestrator.db().lock().expect("db");
        let invite = create_invite(
            &mut db,
            Some("ws-e2e-coal".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )?;
        let env = cgear_contracts::EnvironmentDescriptor {
            environment_id: cgear_contracts::EnvironmentId::new("env-ws-coalesce"),
            name: "WS Coalesce".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: server.addr.to_string(),
            requires_pairing: true,
            server_public_key: Some(server.state.identity.public_key_b64().to_owned()),
            providers: Vec::new(),
        };
        let paired = exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: invite.code,
                device_label: "e2e-test".to_owned(),
                device_os: None,
                device_type: None,
            },
            env,
        )?;
        cgear_server::auth::authenticate_bearer(&db, &paired.access_token)?
    };
    let (ticket, _) = server
        .state
        .tickets
        .try_mint_ws_ticket(&session)
        .expect("mint ws ticket");
    let server_pub = *server.state.identity.public_key_bytes();

    let (mut ws, _) = connect_async(&format!("ws://{}/api/ws?e2e=1", server.addr)).await?;
    let c_priv = StaticSecret::from(random_bytes::<32>());
    let c_pub = PublicKey::from(&c_priv);
    let s_pub = PublicKey::from(server_pub);
    let shared_static = c_priv.diffie_hellman(&s_pub);
    let mut salt_hello = [0u8; 64];
    salt_hello[..32].copy_from_slice(c_pub.as_bytes());
    salt_hello[32..].copy_from_slice(&server_pub);
    let hello_key = hkdf32(shared_static.as_bytes(), &salt_hello, INFO_WS_HELLO);
    let nonce = random_bytes::<12>();
    let ct = Aes256Gcm::new(&hello_key.into())
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: serde_json::to_vec(&json!({ "ticket": ticket }))?.as_slice(),
                aad: INFO_WS_HELLO,
            },
        )
        .expect("encrypt hello");
    ws.send(Message::Text(
        json!({
            "type": "e2eHello",
            "clientPubKey": B64_URL.encode(c_pub.as_bytes()),
            "nonce": B64_URL.encode(nonce),
            "ciphertext": B64_URL.encode(ct),
        })
        .to_string()
        .into(),
    ))
    .await?;

    let ready_msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await?
        .expect("ready")?;
    let ready: Value = serde_json::from_str(ready_msg.to_text()?)?;
    let e_s_raw: [u8; 32] = B64_URL
        .decode(ready["serverEphemeralPubKey"].as_str().unwrap())?
        .try_into()
        .unwrap();
    let shared_fs = c_priv.diffie_hellman(&PublicKey::from(e_s_raw));
    let mut ikm = [0u8; 64];
    ikm[..32].copy_from_slice(shared_static.as_bytes());
    ikm[32..].copy_from_slice(shared_fs.as_bytes());
    let mut salt_sess = [0u8; 96];
    salt_sess[..32].copy_from_slice(c_pub.as_bytes());
    salt_sess[32..64].copy_from_slice(&e_s_raw);
    salt_sess[64..].copy_from_slice(&server_pub);
    let k_c2s = hkdf32(&ikm, &salt_sess, INFO_WS_C2S);
    let k_s2c = hkdf32(&ikm, &salt_sess, INFO_WS_S2C);

    // Send encrypted subscribeThread.
    let sub_pt = json!({
        "type": "subscribeThread",
        "threadId": thread_id,
        "afterSeq": base_seq,
    })
    .to_string();
    let sub_ct = Aes256Gcm::new(&k_c2s.into())
        .encrypt(
            &Nonce::from(seq_nonce(0)),
            Payload {
                msg: sub_pt.as_bytes(),
                aad: b"cgear-e2e-v1:ws:c2s:0",
            },
        )
        .expect("encrypt sub");
    ws.send(Message::Text(
        json!({ "type": "e2e", "seq": 0, "ciphertext": B64_URL.encode(sub_ct) })
            .to_string()
            .into(),
    ))
    .await?;

    let mut next_s2c_seq = 0u64;
    let decrypt_frame = |wire: &str, seq: &mut u64| -> Result<Value> {
        let env: Value = serde_json::from_str(wire)?;
        assert_eq!(env["type"], "e2e");
        assert_eq!(env["seq"], *seq);
        let aad = format!("cgear-e2e-v1:ws:s2c:{}", *seq);
        let pt = Aes256Gcm::new(&k_s2c.into())
            .decrypt(
                &Nonce::from(seq_nonce(*seq)),
                Payload {
                    msg: &B64_URL.decode(env["ciphertext"].as_str().unwrap())?,
                    aad: aad.as_bytes(),
                },
            )
            .expect("decrypt s2c");
        *seq += 1;
        Ok(serde_json::from_slice(&pt)?)
    };

    // Drain initial synchronized frame.
    while let Ok(Some(Ok(Message::Text(wire)))) =
        tokio::time::timeout(Duration::from_millis(200), ws.next()).await
    {
        let v = decrypt_frame(&wire, &mut next_s2c_seq)?;
        if v["message"]["type"] == "synchronized" {
            break;
        }
    }

    // Burst 200 deltas + Synchronized barrier.
    let mut expected = String::new();
    for i in 0..200u32 {
        let chunk = format!("e{i},");
        expected.push_str(&chunk);
        server.state.orchestrator.hub().publish_thread(
            &thread_id,
            ThreadStreamMessage::TextDelta {
                seq: base_seq,
                thread_id: thread_id.clone(),
                run_id: Some(RunId::new("run-e2e")),
                item_id: TurnItemId::new("item-e2e"),
                delta: chunk,
                is_reasoning: false,
            },
        );
    }
    server.state.orchestrator.hub().publish_thread(
        &thread_id,
        ThreadStreamMessage::Synchronized { seq: base_seq + 1 },
    );

    let mut encrypted_delta_frames = 0usize;
    let mut actual = String::new();
    while let Some(Ok(Message::Text(wire))) =
        tokio::time::timeout(Duration::from_secs(2), ws.next()).await?
    {
        let v = decrypt_frame(&wire, &mut next_s2c_seq)?;
        if v["message"]["type"] == "textDelta" {
            encrypted_delta_frames += 1;
            actual.push_str(v["message"]["delta"].as_str().unwrap());
        } else if v["message"]["type"] == "synchronized" {
            break;
        }
    }

    assert_eq!(actual, expected);
    assert!(
        encrypted_delta_frames <= 10,
        "expected <= 10 encrypted WS frames for 200 deltas, got {encrypted_delta_frames}"
    );
    Ok(())
}
