use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, ModelSelection, OrchestrationCommand, PairingExchangeRequest, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, SecretRequestStatus, ThreadId, TurnItem,
    WorkspaceMode,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderRegistry,
};
use cgear_provider_pi::{CGEAR_MCP_BEARER_TOKEN_ENV, PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::mcp::EAGER_TOOL_NAMES;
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

struct TestHarness {
    _dir: TempDir,
    addr: std::net::SocketAddr,
    state: AppState,
    thread_id: ThreadId,
    run_id: RunId,
    mcp_token: String,
    operate_token: String,
    readonly_token: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn setup_harness() -> TestHarness {
    let dir = TempDir::new("cgear-secret-requests-test");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open sqlite db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "secret-requests-test".to_owned(),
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
            title: "Secret Test Project".to_owned(),
            workspace_root: dir.path().to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .expect("create project");

    let thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id,
            title: "Secret Test Thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "default".to_owned(),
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
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create thread");

    let run_id = RunId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: "Please request a secret".to_owned(),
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
        .expect("create active run");

    let mcp_env = state
        .mcp_registry
        .prepare_run(&thread_id, &run_id)
        .await
        .expect("prepare MCP run token");
    let mcp_token = mcp_env
        .env
        .iter()
        .find(|(k, _)| k.as_str() == CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(|(_, v)| v.clone())
        .expect("MCP bearer token env");

    let env_descriptor = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-secret-test"),
        name: "secret-requests-test".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION.to_owned(),
        listen_addr: addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: vec![],
    };

    let (operate_token, readonly_token) = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let op_invite = create_invite(
            &mut db,
            Some("operate".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("op invite");
        let op_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: op_invite.code,
                device_label: "operator-device".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor.clone(),
        )
        .expect("op session");

        let ro_invite = create_invite(
            &mut db,
            Some("readonly".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("ro invite");
        let ro_session = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: ro_invite.code,
                device_label: "readonly-device".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_descriptor,
        )
        .expect("ro session");

        (op_session.access_token, ro_session.access_token)
    };

    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    TestHarness {
        _dir: dir,
        addr,
        state,
        thread_id,
        run_id,
        mcp_token,
        operate_token,
        readonly_token,
        server,
    }
}

async fn http_post_json(
    addr: std::net::SocketAddr,
    path: &str,
    bearer: &str,
    body: &Value,
) -> (u16, String) {
    let payload = serde_json::to_vec(body).expect("serialize body");
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {bearer}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(req.as_bytes()).await.expect("write head");
    stream.write_all(&payload).await.expect("write body");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read resp");
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body_text) = text.split_once("\r\n\r\n").expect("http separator");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status code");
    (status, body_text.to_owned())
}

async fn mcp_tool_call(
    addr: std::net::SocketAddr,
    mcp_token: &str,
    name: &str,
    arguments: Value,
) -> Value {
    let rpc = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments
        }
    });
    let (status, body) = http_post_json(addr, "/mcp", mcp_token, &rpc).await;
    assert_eq!(status, 200, "MCP HTTP status must be 200, got {status}: {body}");
    let parsed: Value = serde_json::from_str(&body).expect("parse MCP response");
    parsed["result"].clone()
}

fn find_secret_item(state: &AppState, thread_id: &ThreadId) -> Option<(String, SecretRequestStatus)> {
    let db = state.orchestrator.db().lock().expect("db lock");
    let items = ProjectionStore::list_turn_items(db.connection(), thread_id).expect("list items");
    for item in items {
        if let TurnItem::SecretRequest {
            request_id, status, ..
        } = item
        {
            return Some((request_id, status));
        }
    }
    None
}

async fn wait_for_secret_item(
    state: &AppState,
    thread_id: &ThreadId,
) -> (String, SecretRequestStatus) {
    for _ in 0..100 {
        if let Some(found) = find_secret_item(state, thread_id) {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for TurnItem::SecretRequest to be persisted");
}

fn count_secret_occurrences_in_sqlite(state: &AppState, needle: &str) -> usize {
    let db = state.orchestrator.db().lock().expect("db lock");
    let conn = db.connection();
    let mut total = 0usize;
    let queries = [
        "SELECT payload_json FROM events",
        "SELECT payload_json FROM turn_items",
        "SELECT COALESCE(error, '') || COALESCE(attachments_json, '') || COALESCE(usage_json, '') || COALESCE(output_schema_json, '') || COALESCE(structured_output_json, '') FROM runs",
        "SELECT COALESCE(command_type, '') || COALESCE(error, '') FROM command_receipts",
    ];
    for sql in queries {
        let mut stmt = conn.prepare(sql).expect("prepare audit query");
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query audit rows");
        for row in rows {
            let text = row.expect("read audit cell");
            total += text.matches(needle).count();
        }
    }
    total
}

#[tokio::test]
async fn request_secret_is_deferred_and_discoverable_via_tool_search() {
    assert!(
        !EAGER_TOOL_NAMES.contains(&"request_secret"),
        "request_secret must be deferred"
    );
    let h = setup_harness().await;
    for query in ["secret", "password", "token", "api_key", "credential"] {
        let result = mcp_tool_call(
            h.addr,
            &h.mcp_token,
            "tool_search",
            json!({ "query": query }),
        )
        .await;
        let matches = result["structuredContent"]["tools"]
            .as_array()
            .expect("tool_search results array");
        assert!(
            matches
                .iter()
                .any(|entry| entry["name"].as_str() == Some("request_secret")),
            "query `{query}` should discover request_secret, got: {matches:?}"
        );
    }
}

#[tokio::test]
async fn file_delivery_writes_0600_file_hides_plaintext_and_expires() {
    let h = setup_harness().await;
    let secret = "cgear-top-secret-file-value-987654";

    let addr = h.addr;
    let mcp_token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &mcp_token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "DEPLOY_TOKEN",
                    "reason": "Authenticate deploy step",
                    "delivery": "file",
                    "ttlSeconds": 1,
                    "kind": "token",
                    "url": "https://example.com/tokens"
                }
            }),
        )
        .await
    });

    let (request_id, status) = wait_for_secret_item(&h.state, &h.thread_id).await;
    assert_eq!(status, SecretRequestStatus::Pending);

    // Read-only session gets 403 Forbidden.
    let (ro_status, ro_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.readonly_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(ro_status, 403, "read-only must get 403: {ro_body}");

    // Blank secret value gets 400 Bad Request.
    let (blank_status, blank_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": "   " }),
    )
    .await;
    assert_eq!(blank_status, 400, "blank value must get 400: {blank_body}");

    // Submit valid secret.
    let (ok_status, ok_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(ok_status, 200, "expected 200 OK: {ok_body}");
    assert!(!ok_body.contains(secret), "HTTP response must not echo secret");
    let ok_json: Value = serde_json::from_str(&ok_body).expect("parse respond json");
    assert_eq!(ok_json["ok"], true);
    assert_eq!(ok_json["status"], "saved");

    let mcp_result = mcp_task.await.expect("mcp task join");
    let mcp_text = serde_json::to_string(&mcp_result).expect("serialize mcp result");
    assert_eq!(mcp_result["isError"], false, "unexpected MCP error: {mcp_text}");
    assert!(
        !mcp_text.contains(secret),
        "file delivery MCP response must never contain plaintext"
    );

    let structured = &mcp_result["structuredContent"];
    assert_eq!(structured["status"], "saved");
    assert_eq!(structured["delivery"], "file");
    assert_eq!(structured["ttlSeconds"], 1);
    let file_path = PathBuf::from(
        structured["filePath"]
            .as_str()
            .expect("filePath string"),
    );
    assert!(file_path.exists(), "secret file should exist immediately");
    assert_eq!(
        std::fs::read_to_string(&file_path).expect("read secret file"),
        secret
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file_mode = std::fs::metadata(&file_path)
            .expect("file metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600, "secret file mode must be 0600");
        let dir_mode = std::fs::metadata(file_path.parent().expect("parent"))
            .expect("dir metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "secret dir mode must be 0700");
    }

    assert_eq!(
        find_secret_item(&h.state, &h.thread_id),
        Some((request_id.clone(), SecretRequestStatus::Saved))
    );
    assert_eq!(
        count_secret_occurrences_in_sqlite(&h.state, secret),
        0,
        "plaintext secret must never appear in SQLite"
    );

    // Wait for TTL cleanup (1s + buffer).
    tokio::time::sleep(Duration::from_millis(1400)).await;
    assert!(!file_path.exists(), "secret file must be deleted after TTL");

    // Duplicate answer returns 409 Conflict.
    let (dup_status, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "cancel" }),
    )
    .await;
    assert_eq!(dup_status, 409);
}

#[tokio::test]
async fn inline_delivery_returns_value_without_persisting_to_sqlite() {
    let h = setup_harness().await;
    let secret = "cgear-inline-secret-value-445566";

    let addr = h.addr;
    let mcp_token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &mcp_token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "API_KEY",
                    "reason": "Need inline key",
                    "delivery": "inline",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    let (request_id, status) = wait_for_secret_item(&h.state, &h.thread_id).await;
    assert_eq!(status, SecretRequestStatus::Pending);

    let (ok_status, ok_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(ok_status, 200);
    assert!(!ok_body.contains(secret), "HTTP response must not echo secret");

    let mcp_result = mcp_task.await.expect("join mcp task");
    assert_eq!(mcp_result["isError"], false);
    assert_eq!(mcp_result["structuredContent"]["status"], "saved");
    assert_eq!(mcp_result["structuredContent"]["delivery"], "inline");
    assert_eq!(mcp_result["structuredContent"]["value"], secret);

    assert_eq!(
        count_secret_occurrences_in_sqlite(&h.state, secret),
        0,
        "inline plaintext secret must never appear in SQLite"
    );
}

#[tokio::test]
async fn cancel_resolves_declined_and_updates_turn_item() {
    let h = setup_harness().await;

    let addr = h.addr;
    let mcp_token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &mcp_token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "PASSPHRASE",
                    "reason": "Unlock signing key"
                }
            }),
        )
        .await
    });

    let (request_id, status) = wait_for_secret_item(&h.state, &h.thread_id).await;
    assert_eq!(status, SecretRequestStatus::Pending);

    let (ok_status, ok_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "cancel" }),
    )
    .await;
    assert_eq!(ok_status, 200, "{ok_body}");
    let ok_json: Value = serde_json::from_str(&ok_body).expect("parse cancel json");
    assert_eq!(ok_json["status"], "declined");

    let mcp_result = mcp_task.await.expect("join mcp task");
    assert_eq!(mcp_result["isError"], false);
    assert_eq!(mcp_result["structuredContent"]["status"], "declined");
    assert_eq!(
        find_secret_item(&h.state, &h.thread_id),
        Some((request_id, SecretRequestStatus::Declined))
    );
}

#[tokio::test]
async fn timeout_marks_expired_and_rejects_late_response() {
    let h = setup_harness().await;

    let mcp_result = mcp_tool_call(
        h.addr,
        &h.mcp_token,
        "tool_call",
        json!({
            "name": "request_secret",
            "arguments": {
                "label": "TEMP_PASSWORD",
                "reason": "Short timeout test",
                "ttlSeconds": 1
            }
        }),
    )
    .await;

    assert_eq!(mcp_result["isError"], false);
    assert_eq!(mcp_result["structuredContent"]["status"], "expired");

    let (request_id, status) =
        find_secret_item(&h.state, &h.thread_id).expect("secret item recorded");
    assert_eq!(status, SecretRequestStatus::Expired);

    let (late_status, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": "too-late" }),
    )
    .await;
    assert_eq!(late_status, 409);
}

#[tokio::test]
async fn rejects_unsafe_url_and_external_secret_record_rpc() {
    let h = setup_harness().await;
    let bad_url_result = mcp_tool_call(
        h.addr,
        &h.mcp_token,
        "tool_call",
        json!({
            "name": "request_secret",
            "arguments": {
                "label": "BAD_URL",
                "reason": "Should be rejected",
                "url": "javascript:alert(1)"
            }
        }),
    )
    .await;
    assert_eq!(bad_url_result["isError"], true);

    let (rpc_status, _) = http_post_json(
        h.addr,
        "/api/rpc/dispatch",
        &h.operate_token,
        &json!({
            "type": "secretRequestRecord",
            "commandId": "cmd-forged",
            "threadId": h.thread_id,
            "runId": h.run_id,
            "turnItemId": "turn-item:secret:forged",
            "requestId": "sec_forged",
            "label": "Forged",
            "reason": "Should fail",
            "delivery": "file",
            "ttlSeconds": 60,
            "status": "pending"
        }),
    )
    .await;
    assert_eq!(rpc_status, 403);
}

#[tokio::test]
async fn multi_field_file_delivery_omits_optional_empty_and_cleans_up() {
    let h = setup_harness().await;
    let password_secret = "cgear-multi-password-998877";

    let addr = h.addr;
    let mcp_token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &mcp_token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "Service Login",
                    "reason": "Authenticate to staging service",
                    "delivery": "file",
                    "ttlSeconds": 1,
                    "fields": [
                        { "name": "username", "label": "Username", "secret": false },
                        { "name": "password", "label": "Password", "secret": true },
                        { "name": "otp", "label": "OTP", "secret": true, "optional": true }
                    ]
                }
            }),
        )
        .await
    });

    let (request_id, status) = wait_for_secret_item(&h.state, &h.thread_id).await;
    assert_eq!(status, SecretRequestStatus::Pending);

    // Reject unknown field names.
    let (bad_field_status, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({
            "action": "submit",
            "values": { "username": "alice", "password": password_secret, "extra": "nope" }
        }),
    )
    .await;
    assert_eq!(bad_field_status, 400);

    // Reject missing required field.
    let (missing_status, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({
            "action": "submit",
            "values": { "username": "alice", "password": "   " }
        }),
    )
    .await;
    assert_eq!(missing_status, 400);

    // Submit valid values with optional `otp` left blank (must be omitted from returned files map).
    let (ok_status, ok_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({
            "action": "submit",
            "values": { "username": "alice", "password": password_secret, "otp": "" }
        }),
    )
    .await;
    assert_eq!(ok_status, 200, "{ok_body}");
    assert!(!ok_body.contains(password_secret));

    let mcp_result = mcp_task.await.expect("mcp task join");
    let mcp_text = serde_json::to_string(&mcp_result).expect("serialize");
    assert_eq!(mcp_result["isError"], false, "{mcp_text}");
    assert!(!mcp_text.contains(password_secret));

    let files = mcp_result["structuredContent"]["files"]
        .as_object()
        .expect("files map");
    assert!(files.contains_key("username"));
    assert!(files.contains_key("password"));
    assert!(!files.contains_key("otp"), "empty optional field must be omitted");

    let user_path = PathBuf::from(files["username"].as_str().expect("username path"));
    let pass_path = PathBuf::from(files["password"].as_str().expect("password path"));
    assert_eq!(std::fs::read_to_string(&user_path).expect("read user"), "alice");
    assert_eq!(
        std::fs::read_to_string(&pass_path).expect("read pass"),
        password_secret
    );
    assert_eq!(count_secret_occurrences_in_sqlite(&h.state, password_secret), 0);

    tokio::time::sleep(Duration::from_millis(1400)).await;
    assert!(!user_path.exists());
    assert!(!pass_path.exists());
}

#[tokio::test]
async fn fields_validation_rejects_non_file_delivery_and_too_many_fields() {
    let h = setup_harness().await;
    let inline_fields = mcp_tool_call(
        h.addr,
        &h.mcp_token,
        "tool_call",
        json!({
            "name": "request_secret",
            "arguments": {
                "label": "Bad",
                "reason": "Inline with fields",
                "delivery": "inline",
                "fields": [{ "name": "a" }]
            }
        }),
    )
    .await;
    assert_eq!(inline_fields["isError"], true);

    let too_many: Vec<Value> = (0..9).map(|i| json!({ "name": format!("f{i}") })).collect();
    let overflow = mcp_tool_call(
        h.addr,
        &h.mcp_token,
        "tool_call",
        json!({
            "name": "request_secret",
            "arguments": {
                "label": "Too many",
                "reason": "More than 8 fields",
                "delivery": "file",
                "fields": too_many
            }
        }),
    )
    .await;
    assert_eq!(overflow["isError"], true);
}

#[tokio::test]
async fn client_request_id_idempotency_reuses_card_and_result() {
    let h = setup_harness().await;
    let secret = "cgear-idempotent-secret-112233";

    let addr = h.addr;
    let token1 = h.mcp_token.clone();
    let first = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &token1,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "DEPLOY_TOKEN",
                    "reason": "Deploy staging",
                    "delivery": "file",
                    "clientRequestId": "cid-deploy-1",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    let (request_id, status) = wait_for_secret_item(&h.state, &h.thread_id).await;
    assert_eq!(status, SecretRequestStatus::Pending);

    // Concurrent retry with the same clientRequestId must wait on the same request.
    let token2 = h.mcp_token.clone();
    let second = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &token2,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "DEPLOY_TOKEN",
                    "reason": "Deploy staging",
                    "delivery": "file",
                    "clientRequestId": "cid-deploy-1",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    tokio::time::sleep(Duration::from_millis(120)).await;
    let (ok_status, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(ok_status, 200);

    let r1 = first.await.expect("first join");
    let r2 = second.await.expect("second join");
    assert_eq!(r1["structuredContent"]["requestId"], request_id);
    assert_eq!(r2["structuredContent"]["requestId"], request_id);
    assert_eq!(r1["structuredContent"]["filePath"], r2["structuredContent"]["filePath"]);
    assert_eq!(r2["structuredContent"]["reused"], true);

    // Post-completion replay also reuses result without creating another card.
    let r3 = mcp_tool_call(
        h.addr,
        &h.mcp_token,
        "tool_call",
        json!({
            "name": "request_secret",
            "arguments": {
                "label": "DEPLOY_TOKEN",
                "reason": "Deploy staging",
                "delivery": "file",
                "clientRequestId": "cid-deploy-1",
                "ttlSeconds": 30
            }
        }),
    )
    .await;
    assert_eq!(r3["structuredContent"]["requestId"], request_id);
    assert_eq!(r3["structuredContent"]["reused"], true);

    let secret_item_count = {
        let db = h.state.orchestrator.db().lock().expect("db lock");
        ProjectionStore::list_turn_items(db.connection(), &h.thread_id)
            .expect("list items")
            .into_iter()
            .filter(|item| matches!(item, TurnItem::SecretRequest { .. }))
            .count()
    };
    assert_eq!(secret_item_count, 1, "idempotent retries must not duplicate cards");
}

#[tokio::test]
async fn secret_ref_delivery_is_opaque_single_use_and_expiring() {
    let h = setup_harness().await;
    let secret = "cgear-opaque-ref-secret-556677";

    let addr = h.addr;
    let mcp_token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &mcp_token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "SIGNING_KEY",
                    "reason": "Sign one request",
                    "delivery": "secret_ref",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    let (request_id, _) = wait_for_secret_item(&h.state, &h.thread_id).await;
    let (ok_status, ok_body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(ok_status, 200);
    assert!(!ok_body.contains(secret));

    let mcp_result = mcp_task.await.expect("mcp join");
    let mcp_text = serde_json::to_string(&mcp_result).expect("serialize");
    assert_eq!(mcp_result["isError"], false, "{mcp_text}");
    assert!(!mcp_text.contains(secret));
    assert!(mcp_result["structuredContent"].get("filePath").is_none());
    let sref = mcp_result["structuredContent"]["secretRef"]
        .as_str()
        .expect("secretRef string")
        .to_owned();
    assert!(sref.starts_with("sref_"));
    assert_eq!(count_secret_occurrences_in_sqlite(&h.state, secret), 0);

    // First consumption succeeds; second fails atomically.
    let consumed = h.state.secret_requests.consume_secret_ref(&sref).expect("first consume");
    assert_eq!(consumed.as_str(), secret);
    assert!(matches!(
        h.state.secret_requests.consume_secret_ref(&sref),
        Err(cgear_server::secret_requests::SecretRefError::NotFound)
    ));

    // Expired secretRef is rejected.
    let (exp_ref, _) = h
        .state
        .secret_requests
        .store_secret_ref(zeroize::Zeroizing::new("expiring".to_owned()), 1);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(h.state.secret_requests.consume_secret_ref(&exp_ref).is_err());
}

#[tokio::test]
async fn ephemeral_file_endpoint_writes_owner_only_file_and_checks_scope() {
    let h = setup_harness().await;
    let secret = "cgear-pasted-ephemeral-secret-778899";

    let (ro_status, _) = http_post_json(
        h.addr,
        "/api/secrets/ephemeral-file",
        &h.readonly_token,
        &json!({ "value": secret }),
    )
    .await;
    assert_eq!(ro_status, 403);

    let (bad_ttl_status, _) = http_post_json(
        h.addr,
        "/api/secrets/ephemeral-file",
        &h.operate_token,
        &json!({ "value": secret, "ttlSeconds": 0 }),
    )
    .await;
    assert_eq!(bad_ttl_status, 400);

    let (ok_status, ok_body) = http_post_json(
        h.addr,
        "/api/secrets/ephemeral-file",
        &h.operate_token,
        &json!({ "value": secret, "ttlSeconds": 1 }),
    )
    .await;
    assert_eq!(ok_status, 200, "{ok_body}");
    assert!(!ok_body.contains(secret));
    let parsed: Value = serde_json::from_str(&ok_body).expect("parse response");
    let path = PathBuf::from(parsed["filePath"].as_str().expect("filePath"));
    assert_eq!(std::fs::read_to_string(&path).expect("read"), secret);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert_eq!(count_secret_occurrences_in_sqlite(&h.state, secret), 0);

    tokio::time::sleep(Duration::from_millis(1300)).await;
    assert!(!path.exists());
}

#[tokio::test]
async fn ephemeral_askpass_and_secret_command_runner_redact_and_cleanup() {
    let h = setup_harness().await;
    let secret = "cgear-askpass-secret-334455";

    // 1. SudoAskpass via secretRef: helper reads secret, stdout echo is redacted, files deleted.
    let (sref, _) = h
        .state
        .secret_requests
        .store_secret_ref(zeroize::Zeroizing::new(secret.to_owned()), 30);
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args(["-c", "pw=$(\"$SUDO_ASKPASS\"); printf 'got=%s' \"$pw\""]);
    let out = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::SecretRef(sref.clone()),
        cgear_server::SecretInjectionMode::SudoAskpass,
        cmd,
    )
    .await
    .expect("run askpass command");
    assert_eq!(out.exit_code, Some(0));
    assert_eq!(out.stdout, "got=[REDACTED]");
    assert!(!out.stdout.contains(secret));
    assert!(h.state.secret_requests.consume_secret_ref(&sref).is_err());
    assert!(h.state.secret_requests.active_file_paths().is_empty());

    // 2. Stdin injection consuming an ephemeral file removes the file immediately.
    let (file_path, _) = h
        .state
        .secret_requests
        .write_ephemeral_file(secret, 30)
        .expect("write file");
    let mut stdin_cmd = tokio::process::Command::new("/bin/sh");
    stdin_cmd.args(["-c", "IFS= read -r line; [ \"$line\" = 'cgear-askpass-secret-334455' ] && echo ok"]);
    let stdin_out = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::File {
            path: file_path.clone(),
            consume_file: true,
        },
        cgear_server::SecretInjectionMode::Stdin {
            append_newline: true,
        },
        stdin_cmd,
    )
    .await
    .expect("run stdin command");
    assert_eq!(stdin_out.exit_code, Some(0));
    assert_eq!(stdin_out.stdout.trim(), "ok");
    assert!(!file_path.exists(), "consumed secret file must be deleted");

    // 3. EnvVar rejects invalid variable names cleanly.
    let (bad_sref, _) = h
        .state
        .secret_requests
        .store_secret_ref(zeroize::Zeroizing::new(secret.to_owned()), 30);
    let err = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::SecretRef(bad_sref),
        cgear_server::SecretInjectionMode::EnvVar("BAD-NAME".to_owned()),
        tokio::process::Command::new("/bin/true"),
    )
    .await
    .expect_err("invalid env var should fail");
    assert!(matches!(err, cgear_server::SecretExecError::InvalidEnvName(_)));
}

#[tokio::test]
async fn consumed_source_file_cleaned_up_on_early_error_and_drop() {
    let h = setup_harness().await;

    // 1. Invalid UTF-8 file fails early and is still deleted immediately.
    let bad_utf8_path = h.state.secret_requests.files_dir().join("bad-utf8.bin");
    std::fs::create_dir_all(bad_utf8_path.parent().expect("parent")).expect("mkdir");
    std::fs::write(&bad_utf8_path, [0xffu8, 0xfe, 0xfd]).expect("write bad utf8");
    let utf8_err = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::File {
            path: bad_utf8_path.clone(),
            consume_file: true,
        },
        cgear_server::SecretInjectionMode::Stdin {
            append_newline: false,
        },
        tokio::process::Command::new("/bin/true"),
    )
    .await
    .expect_err("invalid utf8 must fail");
    assert!(matches!(utf8_err, cgear_server::SecretExecError::Utf8));
    assert!(!bad_utf8_path.exists(), "invalid utf8 consumed file must be deleted");

    // 2. Invalid env var name fails early and still deletes consumed file.
    let (env_file, _) = h
        .state
        .secret_requests
        .write_ephemeral_file("drop-me-env", 30)
        .expect("write env file");
    let env_err = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::File {
            path: env_file.clone(),
            consume_file: true,
        },
        cgear_server::SecretInjectionMode::EnvVar("INVALID-NAME".to_owned()),
        tokio::process::Command::new("/bin/true"),
    )
    .await
    .expect_err("invalid env var must fail");
    assert!(matches!(env_err, cgear_server::SecretExecError::InvalidEnvName(_)));
    assert!(!env_file.exists(), "consumed file must be deleted on early env var error");

    // 3. Cancellation (future dropped mid-await) still deletes consumed file.
    let (cancel_file, _) = h
        .state
        .secret_requests
        .write_ephemeral_file("drop-me-cancel", 30)
        .expect("write cancel file");
    let mut sleep_cmd = tokio::process::Command::new("/bin/sleep");
    sleep_cmd.arg("10");
    let timed_out = tokio::time::timeout(
        Duration::from_millis(80),
        cgear_server::run_command_with_secret(
            &h.state.secret_requests,
            cgear_server::SecretSource::File {
                path: cancel_file.clone(),
                consume_file: true,
            },
            cgear_server::SecretInjectionMode::SudoAskpass,
            sleep_cmd,
        ),
    )
    .await;
    assert!(timed_out.is_err(), "expected timeout cancellation");
    assert!(
        !cancel_file.exists(),
        "consumed file must be zero-overwritten and deleted when future is dropped"
    );
    assert!(
        h.state.secret_requests.active_file_paths().is_empty(),
        "askpass files must be cleaned up on cancellation"
    );
}

#[tokio::test]
async fn client_request_id_scoped_to_run_and_session_epoch() {
    let h = setup_harness().await;
    let secret1 = "run-one-secret-111";
    let secret2 = "run-two-secret-222";

    // First run completes request_secret with clientRequestId="shared-cid".
    let addr = h.addr;
    let token1 = h.mcp_token.clone();
    let first = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &token1,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "TOKEN",
                    "reason": "Run 1",
                    "delivery": "file",
                    "clientRequestId": "shared-cid",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });
    let (req1, _) = wait_for_secret_item(&h.state, &h.thread_id).await;
    let (st1, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{req1}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret1 }),
    )
    .await;
    assert_eq!(st1, 200);
    let r1 = first.await.expect("join r1");
    assert_eq!(r1["structuredContent"]["requestId"], req1);

    // Settle run 1, then start a second run on the same thread with a fresh MCP token and reuse "shared-cid".
    h.state
        .orchestrator
        .ingest_provider_event(cgear_contracts::ProviderEvent::TurnSettled {
            thread_id: h.thread_id.clone(),
            run_id: h.run_id.clone(),
            native_turn_id: None,
            summary: Some("Run 1 done".to_owned()),
            usage: None,
            completed_at: cgear_contracts::IsoDateTime::now(),
        })
        .await
        .expect("settle run 1");

    let run2_id = RunId::generate();
    h.state
        .orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: h.thread_id.clone(),
            run_id: run2_id.clone(),
            text: "Second run".to_owned(),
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
        .expect("start second run");
    let mcp_env2 = h
        .state
        .mcp_registry
        .prepare_run(&h.thread_id, &run2_id)
        .await
        .expect("prepare run2 mcp token");
    let token2 = mcp_env2
        .env
        .iter()
        .find(|(k, _)| k.as_str() == CGEAR_MCP_BEARER_TOKEN_ENV)
        .map(|(_, v)| v.clone())
        .expect("run2 token");

    let second = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &token2,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "TOKEN",
                    "reason": "Run 2",
                    "delivery": "file",
                    "clientRequestId": "shared-cid",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    // Wait for a distinct second pending request item.
    let req2 = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let found = {
                let db = h.state.orchestrator.db().lock().expect("db lock");
                ProjectionStore::list_turn_items(db.connection(), &h.thread_id)
                    .expect("list")
                    .into_iter()
                    .find_map(|item| match item {
                        TurnItem::SecretRequest {
                            request_id, status, ..
                        } if request_id != req1 && status == SecretRequestStatus::Pending => {
                            Some(request_id)
                        }
                        _ => None,
                    })
            };
            if let Some(id) = found {
                break id;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "new run with same clientRequestId must create a new secret request"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let (st2, _) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{req2}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret2 }),
    )
    .await;
    assert_eq!(st2, 200);
    let r2 = second.await.expect("join r2");
    assert_eq!(r2["structuredContent"]["requestId"], req2);
    assert_ne!(req1, req2);
    assert!(r2["structuredContent"].get("reused").is_none());
    assert_ne!(
        r1["structuredContent"]["filePath"],
        r2["structuredContent"]["filePath"]
    );
}

#[tokio::test]
async fn secret_ref_end_to_end_flows_into_run_command_with_secret() {
    let h = setup_harness().await;
    let secret = "cgear-e2e-ref-secret-889900";

    let addr = h.addr;
    let token = h.mcp_token.clone();
    let mcp_task = tokio::spawn(async move {
        mcp_tool_call(
            addr,
            &token,
            "tool_call",
            json!({
                "name": "request_secret",
                "arguments": {
                    "label": "SUDO_PASS",
                    "reason": "Run internal consumer",
                    "delivery": "secret_ref",
                    "ttlSeconds": 30
                }
            }),
        )
        .await
    });

    let (request_id, _) = wait_for_secret_item(&h.state, &h.thread_id).await;
    let (status, body) = http_post_json(
        h.addr,
        &format!("/api/threads/{}/secret-requests/{request_id}/respond", h.thread_id),
        &h.operate_token,
        &json!({ "action": "submit", "value": secret }),
    )
    .await;
    assert_eq!(status, 200);
    assert!(!body.contains(secret));

    let mcp_result = mcp_task.await.expect("mcp join");
    let sref = mcp_result["structuredContent"]["secretRef"]
        .as_str()
        .expect("secretRef")
        .to_owned();

    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args(["-c", "pw=$(\"$SUDO_ASKPASS\"); printf 'echo=%s' \"$pw\""]);
    let out = cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::SecretRef(sref.clone()),
        cgear_server::SecretInjectionMode::SudoAskpass,
        cmd,
    )
    .await
    .expect("run command with secret_ref");
    assert_eq!(out.exit_code, Some(0));
    assert_eq!(out.stdout, "echo=[REDACTED]");
    assert!(h.state.secret_requests.consume_secret_ref(&sref).is_err());
    assert!(h.state.secret_requests.active_file_paths().is_empty());
    assert_eq!(count_secret_occurrences_in_sqlite(&h.state, secret), 0);
}

#[tokio::test]
async fn cancelled_secret_command_terminates_child_process() {
    let h = setup_harness().await;
    let pid_file = h._dir.path().join("child.pid");
    let (cancel_file, _) = h
        .state
        .secret_requests
        .write_ephemeral_file("kill-on-drop-secret", 30)
        .expect("write secret file");

    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args([
        "-c",
        "printf '%s' \"$$\" > \"$1\"; exec /bin/sleep 30",
        "sh",
        &pid_file.to_string_lossy(),
    ]);
    let mut fut = Box::pin(cgear_server::run_command_with_secret(
        &h.state.secret_requests,
        cgear_server::SecretSource::File {
            path: cancel_file.clone(),
            consume_file: true,
        },
        cgear_server::SecretInjectionMode::SudoAskpass,
        cmd,
    ));

    let pid: i32 = tokio::select! {
        res = &mut fut => panic!("sleep command exited unexpectedly: {res:?}"),
        found = async {
            loop {
                if let Ok(text) = std::fs::read_to_string(&pid_file)
                    && let Ok(parsed) = text.trim().parse::<i32>()
                {
                    break parsed;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        } => found,
    };

    // Drop future while child is running -> must kill child AND delete temp files.
    drop(fut);
    assert!(!cancel_file.exists(), "consumed file must be deleted on drop");
    assert!(
        h.state.secret_requests.active_file_paths().is_empty(),
        "askpass files must be deleted on drop"
    );

    #[cfg(unix)]
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let alive = unsafe { libc::kill(pid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "spawned child process {pid} survived future cancellation"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

#[tokio::test]
async fn concurrent_stdin_and_large_stdout_do_not_deadlock() {
    let h = setup_harness().await;
    let large_secret = "S".repeat(256 * 1024);
    let (sref, _) = h
        .state
        .secret_requests
        .store_secret_ref(zeroize::Zeroizing::new(large_secret.clone()), 30);

    // Emit >256 KiB to stdout while consuming >256 KiB from stdin concurrently.
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.args([
        "-c",
        "head -c 262144 /dev/zero | tr '\\0' 'x'; bytes=$(wc -c | tr -d ' '); printf ':%s' \"$bytes\"",
    ]);
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        cgear_server::run_command_with_secret(
            &h.state.secret_requests,
            cgear_server::SecretSource::SecretRef(sref),
            cgear_server::SecretInjectionMode::Stdin {
                append_newline: false,
            },
            cmd,
        ),
    )
    .await
    .expect("concurrent stdin + stdout must not deadlock")
    .expect("command succeeds");
    assert_eq!(out.exit_code, Some(0));
    assert!(out.stdout.ends_with(":262144"), "unexpected stdout tail");
    assert_eq!(out.stdout.len(), 262144 + 7);
}
