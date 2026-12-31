use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, InteractionMode, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, RuntimeMode, SecretDeliveryMode,
    SecretRequestStatus, ThreadId, TurnItemId, WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::secret_requests::PendingSecretMetadata;
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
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

struct VaultHarness {
    dir: TempDir,
    db_path: PathBuf,
    addr: std::net::SocketAddr,
    state: AppState,
    thread_id: ThreadId,
    run_id: RunId,
    operate_token: String,
    readonly_token: String,
    no_orch_token: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for VaultHarness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn issue_token(state: &AppState, addr: std::net::SocketAddr, label: &str, scopes: Vec<AuthScope>) -> String {
    let mut db = state.orchestrator.db().lock().expect("db lock");
    let invite = create_invite(&mut db, Some(label.to_owned()), scopes, RuntimeMode::FullAccess, 300)
        .expect("create invite");
    let resp = exchange_invite(
        &mut db,
        &cgear_contracts::PairingExchangeRequest {
            code: invite.code,
            device_label: label.to_owned(),
            device_os: None,
            device_type: None,
        },
        cgear_contracts::EnvironmentDescriptor {
            environment_id: cgear_contracts::EnvironmentId::new("env-vault-test"),
            name: "vault-test".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION.to_owned(),
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: vec![],
        },
    )
    .expect("exchange invite");
    resp.access_token
}

async fn setup_harness() -> VaultHarness {
    let dir = TempDir::new("cgear-saved-secrets-test");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open sqlite db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "saved-secrets-test".to_owned(),
            ..Default::default()
        },
    );

    let registry = ProviderRegistry::new();
    let pi = PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(Arc::new(PiProviderAdapter::new(pi)), "Pi", true);

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        dir.path().join("worktrees"),
    )
    .with_data_dir(dir.path().to_path_buf());

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Vault Test".to_owned(),
            workspace_root: dir.path().to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("project create");

    let thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Secret Request Thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "test-model".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("thread create");

    let run_id = RunId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "test".to_owned(),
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
        .expect("turn start");

    let operate_token = issue_token(
        &state,
        addr,
        "operate",
        vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
    )
    .await;
    let readonly_token =
        issue_token(&state, addr, "readonly", vec![AuthScope::OrchestrationRead]).await;
    let no_orch_token =
        issue_token(&state, addr, "access-only", vec![AuthScope::AccessRead]).await;

    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    VaultHarness {
        dir,
        db_path,
        addr,
        state,
        thread_id,
        run_id,
        operate_token,
        readonly_token,
        no_orch_token,
        server,
    }
}

async fn http_request(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let body_bytes = body
        .map(|v| serde_json::to_vec(&v).expect("serialize body"))
        .unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body_bytes.len()
    );
    if let Some(tok) = token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.expect("write head");
    if !body_bytes.is_empty() {
        stream.write_all(&body_bytes).await.expect("write body");
    }
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.expect("read resp");
    let text = String::from_utf8_lossy(&resp).into_owned();
    let (head, body_str) = text.split_once("\r\n\r\n").expect("http separator");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .expect("http status");
    (status, body_str.to_owned())
}

#[tokio::test]
async fn saved_secrets_encrypt_at_rest_with_0600_key_and_never_leak_plaintext() {
    let h = setup_harness().await;
    let plaintext = format!("sk-proj-{}", "vaultSecretValue9f2a");

    // 1. Auth scope checks before any write
    let (status, _) = http_request(h.addr, "GET", "/api/secrets", Some(&h.no_orch_token), None).await;
    assert_eq!(status, 403, "GET /api/secrets requires orchestration:read");

    let (status, _) = http_request(
        h.addr,
        "POST",
        "/api/secrets",
        Some(&h.readonly_token),
        Some(json!({
            "name": "OpenAI",
            "envVar": "OPENAI_API_KEY",
            "value": plaintext,
        })),
    )
    .await;
    assert_eq!(status, 403, "POST /api/secrets requires orchestration:operate");

    // 2. Create secret with operate scope
    let (status, body) = http_request(
        h.addr,
        "POST",
        "/api/secrets",
        Some(&h.operate_token),
        Some(json!({
            "name": "OpenAI Prod",
            "envVar": "OPENAI_API_KEY",
            "description": "Production API key",
            "value": plaintext,
        })),
    )
    .await;
    assert_eq!(status, 200, "POST /api/secrets failed: {body}");
    assert!(!body.contains(&plaintext), "POST response must never contain plaintext");
    let created: Value = serde_json::from_str(&body).expect("parse created");
    let secret_id = created["id"].as_str().expect("secret id").to_owned();
    assert_eq!(created["preview"], "sk-••••9f2a");

    // 3. Key file exists with Unix mode 0600
    let key_path = h.dir.path().join("secrets.key");
    assert!(key_path.exists(), "secrets.key must be created in data_dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&key_path).expect("stat key").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "secrets.key permissions must be 0600");
    }

    // 4. Raw SQLite row never contains plaintext (ciphertext + nonce stored instead)
    let raw_db_conn = rusqlite::Connection::open(&h.db_path).expect("open raw sqlite");
    let (ct, nonce): (String, String) = raw_db_conn
        .query_row(
            "SELECT ciphertext_b64, nonce_b64 FROM saved_secrets WHERE id = ?1",
            [&secret_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read raw row");
    assert!(!ct.is_empty() && !nonce.is_empty(), "ciphertext and nonce must be stored");
    assert!(!ct.contains(&plaintext), "ciphertext must not contain plaintext");
    let raw_db_bytes = std::fs::read(&h.db_path).expect("read db file");
    assert!(
        !raw_db_bytes
            .windows(plaintext.len())
            .any(|w| w == plaintext.as_bytes()),
        "raw SQLite file bytes must never contain plaintext secret"
    );

    // 5. GET /api/secrets works with orchestration:read and never returns plaintext
    let (status, list_body) =
        http_request(h.addr, "GET", "/api/secrets", Some(&h.readonly_token), None).await;
    assert_eq!(status, 200, "GET /api/secrets failed: {list_body}");
    assert!(
        !list_body.contains(&plaintext),
        "GET /api/secrets must never return plaintext"
    );
    let listed: Value = serde_json::from_str(&list_body).expect("parse list");
    assert_eq!(listed["secrets"].as_array().unwrap().len(), 1);
    assert_eq!(listed["secrets"][0]["id"], secret_id);
    assert_eq!(listed["secrets"][0]["envVar"], "OPENAI_API_KEY");
    assert_eq!(listed["secrets"][0]["preview"], "sk-••••9f2a");

    // 6. Update metadata without supplying a new value preserves ciphertext & preview
    let (status, updated_body) = http_request(
        h.addr,
        "POST",
        "/api/secrets",
        Some(&h.operate_token),
        Some(json!({
            "id": secret_id,
            "name": "OpenAI Production",
            "envVar": "OPENAI_API_KEY",
            "description": "Updated description",
        })),
    )
    .await;
    assert_eq!(status, 200, "update metadata failed: {updated_body}");
    assert!(!updated_body.contains(&plaintext));
    let updated: Value = serde_json::from_str(&updated_body).expect("parse updated");
    assert_eq!(updated["name"], "OpenAI Production");
    assert_eq!(updated["preview"], "sk-••••9f2a");

    // 7. Fulfill request_secret using savedSecretId without re-typing
    let request_id = "req-vault-inline-1";
    let meta = PendingSecretMetadata {
        request_id: request_id.to_owned(),
        turn_item_id: TurnItemId::new(format!("secret-req-{request_id}")),
        thread_id: h.thread_id.clone(),
        run_id: Some(h.run_id.clone()),
        label: "OpenAI API Key".to_owned(),
        reason: "Needed for live check".to_owned(),
        kind: Some("api-key".to_owned()),
        delivery: SecretDeliveryMode::Inline,
        placeholder: None,
        url: None,
        fields: Vec::new(),
        ttl_seconds: 60,
    };
    h.state
        .orchestrator
        .dispatch(meta.record_command(
            CommandId::new(format!("secret-request:{request_id}:pending")),
            SecretRequestStatus::Pending,
            None,
        ))
        .await
        .expect("record pending");
    let (mut guard, rx) = h
        .state
        .secret_requests
        .register(meta, h.state.orchestrator.clone());

    let respond_path = format!(
        "/api/threads/{}/secret-requests/{request_id}/respond",
        h.thread_id.as_str()
    );
    // Missing savedSecretId must NOT consume the pending request
    let (status, _) = http_request(
        h.addr,
        "POST",
        &respond_path,
        Some(&h.operate_token),
        Some(json!({ "action": "submit", "savedSecretId": "nonexistent-id" })),
    )
    .await;
    assert_eq!(status, 404, "missing savedSecretId should return 404");

    // Valid savedSecretId fulfills the prompt with decrypted plaintext
    let (status, resp_body) = http_request(
        h.addr,
        "POST",
        &respond_path,
        Some(&h.operate_token),
        Some(json!({ "action": "submit", "savedSecretId": secret_id })),
    )
    .await;
    assert_eq!(status, 200, "respond with savedSecretId failed: {resp_body}");
    assert!(!resp_body.contains(&plaintext), "respond HTTP body must never echo plaintext");
    guard.disarm();

    let resolved = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .expect("timeout")
        .expect("oneshot");
    match resolved {
        cgear_server::secret_requests::SecretResolution::SavedInline { value } => {
            assert_eq!(value.as_str(), plaintext, "decrypted vaulted secret must match original");
        }
        other => panic!("expected SavedInline resolution, got {other:?}"),
    }

    // 8. DELETE auth scope + deletion verification
    let (status, _) = http_request(
        h.addr,
        "DELETE",
        &format!("/api/secrets/{secret_id}"),
        Some(&h.readonly_token),
        None,
    )
    .await;
    assert_eq!(status, 403, "DELETE /api/secrets/{{id}} requires orchestration:operate");

    let (status, del_body) = http_request(
        h.addr,
        "DELETE",
        &format!("/api/secrets/{secret_id}"),
        Some(&h.operate_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "DELETE failed: {del_body}");

    let (status, after_body) =
        http_request(h.addr, "GET", "/api/secrets", Some(&h.readonly_token), None).await;
    assert_eq!(status, 200);
    let after: Value = serde_json::from_str(&after_body).expect("parse after delete");
    assert_eq!(after["secrets"].as_array().unwrap().len(), 0);
}
