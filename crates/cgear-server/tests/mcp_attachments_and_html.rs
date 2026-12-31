use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    HandoffId, InteractionMode, LinkOrigin, ModelSelection, OrchestrationCommand,
    PairingExchangeRequest, PeerLinkId, ProjectId, ProviderInstanceId, RunId, RuntimeMode,
    ThreadHandoffMode, ThreadHandoffRecord, ThreadHandoffStatus, ThreadId, WorkspaceMode,
};
use cgear_core::attachments::base64_encode;
use cgear_core::{
    Database, MAX_ATTACHMENT_BYTES, McpSessionFactory, Orchestrator, OrchestratorConfig,
    ProviderRegistry,
};
use cgear_provider_pi::{CGEAR_MCP_BEARER_TOKEN_ENV, PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::mcp::EAGER_TOOL_NAMES;
use cgear_server::preview_browser::PreviewBrowserConfig;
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
    dir: TempDir,
    outside_dir: TempDir,
    addr: std::net::SocketAddr,
    state: AppState,
    project_id: ProjectId,
    mcp_token: String,
    operate_token: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn setup_harness(preview_config_fn: impl FnOnce(u16) -> PreviewBrowserConfig) -> TestHarness {
    let dir = TempDir::new("cgear-mcp-att-html-test");
    let outside_dir = TempDir::new("cgear-mcp-att-html-outside");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open sqlite db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "mcp-att-html-test".to_owned(),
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
    .with_data_dir(dir.path().to_path_buf())
    .with_preview_browser_config(preview_config_fn(addr.port()));

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Attachment and HTML Project".to_owned(),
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
            project_id: Some(project_id.clone()),
            title: "Caller Thread".to_owned(),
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
            workspace_backend: None,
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
            text: "test attachment and html tools".to_owned(),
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
        .expect("create run");

    let injected = state
        .mcp_registry
        .prepare_run(&thread_id, &run_id)
        .await
        .expect("prepare mcp run");
    let mcp_token = injected.env[CGEAR_MCP_BEARER_TOKEN_ENV].clone();

    let env_desc = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-test"),
        name: "mcp-att-html-test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: 1,
        listen_addr: addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };
    let operate_token = {
        let mut db = orchestrator.db().lock().expect("db lock");
        let invite = create_invite(
            &mut db,
            Some("operate".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            600,
        )
        .expect("create operate invite");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "operate-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange operate invite")
        .access_token
    };

    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });

    TestHarness {
        dir,
        outside_dir,
        addr,
        state,
        project_id,
        mcp_token,
        operate_token,
        server,
    }
}

async fn raw_http(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> (u16, String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let req = if let Some(b) = body {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
            b.len()
        )
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        )
    };
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read resp");

    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("http header separator");
    let header_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
    let status_line = header_str.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body_bytes = raw[header_end + 4..].to_vec();
    (status, header_str, body_bytes)
}

async fn mcp_call(harness: &TestHarness, name: &str, args: Value) -> (bool, Value) {
    let rpc = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": args,
        }
    });
    let (status, _headers, body) = raw_http(
        harness.addr,
        "POST",
        "/mcp",
        &harness.mcp_token,
        Some(&rpc.to_string()),
    )
    .await;
    assert_eq!(
        status,
        200,
        "MCP HTTP status: {}",
        String::from_utf8_lossy(&body)
    );
    let parsed: Value = serde_json::from_slice(&body).expect("valid MCP json");
    let result = parsed.get("result").expect("MCP result field");
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let structured = result
        .get("structuredContent")
        .cloned()
        .unwrap_or(Value::Null);
    (is_error, structured)
}

async fn create_target_thread(
    harness: &TestHarness,
    title: &str,
    runtime_mode: RuntimeMode,
    link_origin: Option<LinkOrigin>,
) -> ThreadId {
    let tid = ThreadId::generate();
    harness
        .state
        .orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: tid.clone(),
            project_id: Some(harness.project_id.clone()),
            title: title.to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "default".to_owned(),
                options: Vec::new(),
            },
            runtime_mode,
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
            link_origin,
            output_schema: None,
        })
        .await
        .expect("create target thread");
    tid
}

#[tokio::test]
async fn attachment_tools_prepare_upload_discard_and_send() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager tool list must stay at 5");
    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(PathBuf::from("/nonexistent/cgear-chromium-missing")),
        idle_timeout: Duration::from_secs(60),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: false,
    })
    .await;

    // Deferred discovery via tool_search finds all 3 attachment tools.
    let (is_err, found) =
        mcp_call(&harness, "tool_search", json!({ "query": "attachment" })).await;
    assert!(!is_err);
    let names: Vec<&str> = found["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "cgear_attachment_prepare_upload",
        "cgear_attachment_discard",
        "cgear_thread_send_attachments",
    ] {
        assert!(names.contains(&expected), "missing {expected} in {names:?}");
    }

    // Reserve an upload ID and reject oversized / zero-byte requests.
    let (is_err, over) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({
            "name": "huge.bin",
            "mimeType": "application/octet-stream",
            "sizeBytes": MAX_ATTACHMENT_BYTES as u64 + 1
        }),
    )
    .await;
    assert!(is_err, "oversized reservation must fail: {over}");

    let (is_err, zero) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({ "name": "empty.txt", "sizeBytes": 0 }),
    )
    .await;
    assert!(is_err, "zero-byte reservation must fail: {zero}");

    let (is_err, prep) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({
            "upload": {
                "name": "notes.txt",
                "mimeType": "text/plain",
                "sizeBytes": 11
            }
        }),
    )
    .await;
    assert!(!is_err, "prepare failed: {prep}");
    let reserved_id = prep["attachmentId"].as_str().expect("attachmentId").to_owned();
    assert_eq!(prep["relativeUrl"], json!("/api/attachments"));
    assert_eq!(prep["maxBytes"], json!(MAX_ATTACHMENT_BYTES));
    assert_eq!(prep["uploaded"], json!(false));

    // Sending before bytes are uploaded must fail.
    let target = create_target_thread(&harness, "Target", RuntimeMode::FullAccess, None).await;
    let (is_err, missing_send) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({
            "threadId": target,
            "message": "before upload",
            "attachments": [reserved_id]
        }),
    )
    .await;
    assert!(is_err, "sending un-uploaded reservation must fail: {missing_send}");

    // Upload bytes via POST /api/attachments using the reserved attachmentId.
    let payload = b"hello world";
    let (upload_status, _, upload_body) = raw_http(
        harness.addr,
        "POST",
        "/api/attachments",
        &harness.operate_token,
        Some(
            &json!({
                "attachmentId": reserved_id,
                "name": "notes.txt",
                "mimeType": "text/plain",
                "dataBase64": base64_encode(payload),
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(
        upload_status,
        200,
        "upload failed: {}",
        String::from_utf8_lossy(&upload_body)
    );
    let uploaded: Value = serde_json::from_slice(&upload_body).expect("upload json");
    assert_eq!(uploaded["id"], json!(reserved_id));

    // Overwriting an existing attachment ID must fail.
    let (dup_status, _, _) = raw_http(
        harness.addr,
        "POST",
        "/api/attachments",
        &harness.operate_token,
        Some(
            &json!({
                "attachmentId": reserved_id,
                "name": "notes.txt",
                "mimeType": "text/plain",
                "dataBase64": base64_encode(b"overwritten"),
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(dup_status, 400, "duplicate attachmentId must not overwrite");

    // Direct dataBase64 upload and jailed workspace filePath upload.
    let (is_err, direct) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({
            "name": "inline.png",
            "mimeType": "image/png",
            "dataBase64": base64_encode(b"\x89PNG\r\n\x1a\nfake"),
        }),
    )
    .await;
    assert!(!is_err, "direct upload failed: {direct}");
    assert_eq!(direct["uploaded"], json!(true));
    let direct_id = direct["attachmentId"].as_str().expect("direct id").to_owned();

    let ws_file = harness.dir.path().join("report.txt");
    std::fs::write(&ws_file, "workspace report").expect("write ws file");
    let (is_err, ws_upload) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({ "filePath": "report.txt" }),
    )
    .await;
    assert!(!is_err, "workspace upload failed: {ws_upload}");
    let ws_id = ws_upload["attachmentId"].as_str().expect("ws id").to_owned();

    // Outside workspace traversal must be rejected.
    let outside_file = harness.outside_dir.path().join("secret.txt");
    std::fs::write(&outside_file, "nope").expect("write outside");
    let (is_err, escape) = mcp_call(
        &harness,
        "cgear_attachment_prepare_upload",
        json!({ "filePath": outside_file.to_string_lossy() }),
    )
    .await;
    assert!(is_err, "outside path must fail: {escape}");

    // Discard invalid ID fails; discard unreferenced upload deletes it.
    let (is_err, bad_discard) = mcp_call(
        &harness,
        "cgear_attachment_discard",
        json!({ "attachmentId": "../etc/passwd" }),
    )
    .await;
    assert!(is_err, "invalid discard ID must fail: {bad_discard}");

    let (is_err, ok_discard) = mcp_call(
        &harness,
        "cgear_attachment_discard",
        json!({ "attachmentId": ws_id }),
    )
    .await;
    assert!(!is_err, "discard failed: {ok_discard}");
    assert_eq!(ok_discard["discarded"], json!(true));
    let (get_after_discard, _, _) = raw_http(
        harness.addr,
        "GET",
        &format!("/api/attachments/{ws_id}"),
        &harness.operate_token,
        None,
    )
    .await;
    assert_eq!(get_after_discard, 404);

    // Reject sending more than 8 attachments.
    let nine: Vec<String> = (0..9).map(|i| format!("att-extra-{i}-txt")).collect();
    let (is_err, too_many) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({ "threadId": target, "attachments": nine }),
    )
    .await;
    assert!(is_err, "9 attachments must fail: {too_many}");

    // Send 2 valid attachments to target thread, idempotently via clientRequestId.
    let (is_err, sent1) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({
            "threadId": target,
            "clientRequestId": "req-att-1",
            "message": "See attached files",
            "attachments": [
                { "attachmentId": reserved_id, "name": "notes.txt" },
                direct_id
            ]
        }),
    )
    .await;
    assert!(!is_err, "send attachments failed: {sent1}");
    assert_eq!(sent1["attachmentCount"], json!(2));

    let (is_err, sent2) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({
            "threadId": target,
            "clientRequestId": "req-att-1",
            "message": "See attached files",
            "attachments": [
                { "attachmentId": reserved_id, "name": "notes.txt" },
                direct_id
            ]
        }),
    )
    .await;
    assert!(!is_err, "idempotent replay failed: {sent2}");
    assert_eq!(sent1["runId"], sent2["runId"]);
    assert_eq!(sent1["commandId"], sent2["commandId"]);

    // Verify runs.attachments_json persisted the attachments on exactly one run.
    let (run_count, attachments_json): (i64, String) = {
        let db = harness.state.orchestrator.db().lock().expect("db lock");
        let count: i64 = db
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM runs WHERE thread_id = ?1",
                [target.as_str()],
                |row| row.get(0),
            )
            .expect("count runs");
        let json_str: String = db
            .connection()
            .query_row(
                "SELECT attachments_json FROM runs WHERE thread_id = ?1 LIMIT 1",
                [target.as_str()],
                |row| row.get(0),
            )
            .expect("read attachments_json");
        (count, json_str)
    };
    assert_eq!(run_count, 1, "idempotent replay must not duplicate run");
    let persisted: Value = serde_json::from_str(&attachments_json).expect("valid json");
    let persisted_arr = persisted.as_array().expect("attachments array");
    assert_eq!(persisted_arr.len(), 2);
    assert_eq!(persisted_arr[0]["id"], json!(reserved_id));
    assert_eq!(persisted_arr[1]["id"], json!(direct_id));

    // Discarding an already-sent attachment must be rejected.
    let (is_err, sent_discard) = mcp_call(
        &harness,
        "cgear_attachment_discard",
        json!({ "attachmentId": reserved_id }),
    )
    .await;
    assert!(is_err, "sent attachment must not be discardable: {sent_discard}");

    // Fenced peer link target must be rejected.
    let fenced_target = create_target_thread(
        &harness,
        "Fenced Target",
        RuntimeMode::FullAccess,
        Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env-peer"),
            link_id: PeerLinkId::new("link-1"),
            fenced: true,
            source_topic_id: None,
        }),
    )
    .await;
    let (is_err, fenced_res) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({ "threadId": fenced_target, "attachments": [reserved_id] }),
    )
    .await;
    assert!(is_err, "fenced thread send must fail: {fenced_res}");
    assert_eq!(fenced_res["error"]["code"], json!("forbidden"));

    // Handoff-locked (Released) target must be rejected.
    let locked_target = create_target_thread(&harness, "Locked Target", RuntimeMode::FullAccess, None).await;
    {
        let db = harness.state.orchestrator.db().lock().expect("db lock");
        let handoff_json = serde_json::to_string(&ThreadHandoffRecord {
            id: HandoffId::new("ho-1"),
            thread_id: locked_target.clone(),
            mode: ThreadHandoffMode::WithWorkspace,
            status: ThreadHandoffStatus::Released,
            source_environment_id: EnvironmentId::new("env-local"),
            target_environment_id: EnvironmentId::new("env-remote"),
            target_project_id: None,
            summary: None,
            error: None,
            created_at: cgear_contracts::IsoDateTime::now(),
            updated_at: cgear_contracts::IsoDateTime::now(),
        })
        .expect("serialize handoff");
        db.connection()
            .execute(
                "UPDATE threads SET handoff_json = ?1 WHERE id = ?2",
                rusqlite::params![handoff_json, locked_target.as_str()],
            )
            .expect("lock thread");
    }
    let (is_err, locked_res) = mcp_call(
        &harness,
        "cgear_thread_send_attachments",
        json!({ "threadId": locked_target, "attachments": [reserved_id] }),
    )
    .await;
    assert!(is_err, "handoff-locked thread send must fail: {locked_res}");
    assert_eq!(locked_res["error"]["code"], json!("forbidden"));
}

#[tokio::test]
async fn html_preview_validation_and_missing_browser_render() {
    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(PathBuf::from("/nonexistent/cgear-chromium-missing")),
        idle_timeout: Duration::from_secs(60),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: false,
    })
    .await;

    // Deferred discovery via tool_search finds html_preview and html_render.
    let (is_err, found) = mcp_call(&harness, "tool_search", json!({ "query": "html" })).await;
    assert!(!is_err);
    let names: Vec<&str> = found["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"html_preview"), "missing html_preview in {names:?}");
    assert!(names.contains(&"html_render"), "missing html_render in {names:?}");

    // Inline html_preview stores HTML artifact with CSP sandbox header.
    let html_doc = "<!doctype html><html><body><h1>Chart</h1></body></html>";
    let (is_err, prev) = mcp_call(
        &harness,
        "html_preview",
        json!({ "html": html_doc, "title": "Revenue Chart", "width": 800, "height": 480 }),
    )
    .await;
    assert!(!is_err, "html_preview failed: {prev}");
    let preview_id = prev["previewId"].as_str().expect("previewId").to_owned();
    assert_eq!(prev["ready"], json!(true));
    assert_eq!(prev["title"], json!("Revenue Chart"));
    assert_eq!(prev["width"], json!(800));
    assert_eq!(prev["height"], json!(480));
    assert_eq!(prev["byteLength"], json!(html_doc.len()));

    let (get_status, get_headers, get_body) = raw_http(
        harness.addr,
        "GET",
        &format!("/api/attachments/{preview_id}"),
        &harness.operate_token,
        None,
    )
    .await;
    assert_eq!(get_status, 200);
    assert!(
        get_headers.to_ascii_lowercase().contains("content-security-policy: sandbox"),
        "expected sandbox CSP header, got: {get_headers}"
    );
    assert_eq!(String::from_utf8_lossy(&get_body), html_doc);

    // Jailed workspace filePath succeeds; outside path, non-html, and oversized fail.
    let ws_html = harness.dir.path().join("page.html");
    std::fs::write(&ws_html, "<!doctype html><html><body>ok</body></html>").expect("write html");
    let (is_err, ws_prev) = mcp_call(
        &harness,
        "html_preview",
        json!({ "filePath": "page.html" }),
    )
    .await;
    assert!(!is_err, "jailed html file failed: {ws_prev}");

    let outside_html = harness.outside_dir.path().join("evil.html");
    std::fs::write(&outside_html, "<html>nope</html>").expect("write outside html");
    let (is_err, esc) = mcp_call(
        &harness,
        "html_preview",
        json!({ "filePath": outside_html.to_string_lossy() }),
    )
    .await;
    assert!(is_err, "outside html must fail: {esc}");

    let txt_file = harness.dir.path().join("notes.txt");
    std::fs::write(&txt_file, "not html").expect("write txt");
    let (is_err, non_html) = mcp_call(
        &harness,
        "html_preview",
        json!({ "filePath": "notes.txt" }),
    )
    .await;
    assert!(is_err, "non-html file must fail: {non_html}");

    let (is_err, oversized) = mcp_call(
        &harness,
        "html_preview",
        json!({ "html": "a".repeat(520_000) }),
    )
    .await;
    assert!(is_err, "oversized html must fail: {oversized}");

    // html_render rejects invalid previewId, missing previewId, and non-HTML attachment.
    let (is_err, bad_id) = mcp_call(
        &harness,
        "html_render",
        json!({ "previewId": "../secret" }),
    )
    .await;
    assert!(is_err, "invalid previewId must fail: {bad_id}");

    let (is_err, missing_id) = mcp_call(
        &harness,
        "html_render",
        json!({ "previewId": "att-does-not-exist-html" }),
    )
    .await;
    assert!(is_err, "missing previewId must fail: {missing_id}");

    let txt_att = harness
        .state
        .attachment_store
        .save_bytes("plain.txt", "text/plain", b"hello")
        .expect("save txt");
    let (is_err, wrong_mime) = mcp_call(
        &harness,
        "html_render",
        json!({ "previewId": txt_att.id }),
    )
    .await;
    assert!(is_err, "non-html attachment must fail html_render: {wrong_mime}");

    // Missing Chromium degrades cleanly with actionable error message.
    let (is_err, unavail) = mcp_call(
        &harness,
        "html_render",
        json!({ "previewId": preview_id, "width": 640 }),
    )
    .await;
    assert!(is_err, "missing Chromium must fail cleanly: {unavail}");
    assert_eq!(unavail["error"]["code"], json!("browser_unavailable"));
    assert!(
        unavail["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("CGEAR_PREVIEW_BROWSER_BIN")),
        "expected CGEAR_PREVIEW_BROWSER_BIN hint, got: {unavail}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn html_render_captures_png_and_blocks_external_requests_via_cdp() {
    use std::os::unix::fs::PermissionsExt;

    let script_dir = TempDir::new("cgear-fake-cdp-bin");
    let fake_bin = script_dir.path().join("fake-chromium");
    let log_file = script_dir.path().join("cdp-events.log");
    let log_path = log_file.to_string_lossy().to_string();

    // Minimal zero-dependency Node.js CDP mock speaking RFC 6455 WebSocket.
    // Verifies that `html_render` enables Fetch interception and fails external requests
    // with `BlockedByClient`, then returns a valid 1x1 PNG screenshot.
    let fake_js = format!(
        r#"#!/usr/bin/env node
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");

const logPath = {log_path:?};
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\n");
const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

const encodeFrame = (text) => {{
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {{
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }}
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}};

const server = net.createServer((socket) => {{
  let upgraded = false;
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {{
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {{
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const req = buf.subarray(0, end).toString("utf8");
      buf = buf.subarray(end + 4);
      const match = req.match(/Sec-WebSocket-Key:\s*(.+)/i);
      const key = match ? match[1].trim() : "";
      const accept = crypto.createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
        accept + "\r\n\r\n"
      );
      upgraded = true;
    }}
    while (buf.length >= 2) {{
      const b1 = buf[1];
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {{
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      }} else if (len === 127) {{
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }}
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const data = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);
      if (masked) {{
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      }}
      let msg;
      try {{
        msg = JSON.parse(data.toString("utf8"));
      }} catch {{
        continue;
      }}
      const send = (obj) => socket.write(encodeFrame(JSON.stringify(obj)));
      if (msg.method === "Target.createTarget") {{
        send({{ id: msg.id, result: {{ targetId: "tgt-1" }} }});
      }} else if (msg.method === "Target.attachToTarget") {{
        send({{ id: msg.id, result: {{ sessionId: "sess-1" }} }});
      }} else if (msg.method === "Page.getFrameTree") {{
        send({{ id: msg.id, result: {{ frameTree: {{ frame: {{ id: "frame-1" }} }} }} }});
      }} else if (msg.method === "Page.setDocumentContent") {{
        log({{ event: "setDocumentContent", htmlLen: (msg.params?.html || "").length }});
        send({{
          method: "Fetch.requestPaused",
          sessionId: msg.sessionId,
          params: {{ requestId: "req-ext-1", request: {{ url: "http://169.254.169.254/latest/meta-data/" }} }}
        }});
        send({{ id: msg.id, result: {{}} }});
      }} else if (msg.method === "Fetch.failRequest") {{
        log({{ event: "fetchFailed", params: msg.params }});
      }} else if (msg.method === "Fetch.continueRequest") {{
        log({{ event: "fetchContinued", params: msg.params }});
      }} else if (msg.method === "Runtime.evaluate") {{
        const expr = msg.params?.expression || "";
        const val = expr.includes("scrollHeight") ? 320 : true;
        send({{ id: msg.id, result: {{ result: {{ type: "number", value: val }} }} }});
      }} else if (msg.method === "Page.captureScreenshot") {{
        log({{ event: "captureScreenshot", clip: msg.params?.clip }});
        send({{ id: msg.id, result: {{ data: png1x1 }} }});
      }} else if (msg.method === "Browser.close") {{
        send({{ id: msg.id, result: {{}} }});
        setTimeout(() => process.exit(0), 20);
      }} else {{
        send({{ id: msg.id, result: {{}} }});
      }}
    }}
  }});
}});

server.listen(0, "127.0.0.1", () => {{
  const addr = server.address();
  process.stderr.write(`DevTools listening on ws://127.0.0.1:${{addr.port}}/devtools/browser/fake\n`);
}});
"#
    );
    std::fs::write(&fake_bin, fake_js).expect("write fake chromium");
    let mut perms = std::fs::metadata(&fake_bin).expect("stat").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_bin, perms).expect("chmod");

    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(fake_bin.clone()),
        idle_timeout: Duration::from_secs(60),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: true,
    })
    .await;

    let (is_err, prev) = mcp_call(
        &harness,
        "html_preview",
        json!({
            "title": "Render Test",
            "html": "<!doctype html><html><body><img src='http://169.254.169.254/latest/meta-data/'><h1>Hi</h1></body></html>",
            "width": 640
        }),
    )
    .await;
    assert!(!is_err, "html_preview failed: {prev}");
    let preview_id = prev["previewId"].as_str().expect("previewId").to_owned();

    let (is_err, rendered) = mcp_call(
        &harness,
        "html_render",
        json!({ "previewId": preview_id, "width": 640 }),
    )
    .await;
    assert!(!is_err, "html_render failed: {rendered}");
    assert_eq!(rendered["previewId"], json!(preview_id));
    assert_eq!(rendered["contentHeight"], json!(320));
    let image_path = rendered["imagePath"].as_str().expect("imagePath");
    assert!(Path::new(image_path).is_file(), "rendered PNG missing: {image_path}");
    let png_bytes = std::fs::read(image_path).expect("read png");
    assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    let att_id = rendered["attachmentId"].as_str().expect("attachmentId");
    let (get_status, _, get_bytes) = raw_http(
        harness.addr,
        "GET",
        &format!("/api/attachments/{att_id}"),
        &harness.operate_token,
        None,
    )
    .await;
    assert_eq!(get_status, 200);
    assert_eq!(get_bytes, png_bytes);

    let events_raw = std::fs::read_to_string(&log_file).expect("read cdp event log");
    let events: Vec<Value> = events_raw
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    assert!(
        events.iter().any(|e| {
            e["event"] == "fetchFailed"
                && e["params"]["requestId"] == "req-ext-1"
                && e["params"]["errorReason"] == "BlockedByClient"
        }),
        "expected external request to be blocked with BlockedByClient, got: {events:?}"
    );
    assert!(
        events.iter().any(|e| {
            e["event"] == "captureScreenshot" && e["clip"]["width"] == 640 && e["clip"]["height"] == 320
        }),
        "expected screenshot clip 640x320, got: {events:?}"
    );

    harness.state.preview_browser.shutdown().await;
}
