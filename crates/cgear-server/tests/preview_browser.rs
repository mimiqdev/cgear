use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, ModelSelection, OrchestrationCommand, PairingExchangeRequest, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, ThreadId, WorkspaceMode,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry,
};
use cgear_provider_pi::{CGEAR_MCP_BEARER_TOKEN_ENV, PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::preview_browser::{
    PreviewBrowserConfig, discover_browser_binary, parse_allowed_origins_env,
    validate_preview_url_syntax,
};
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

async fn setup_harness(preview_config_fn: impl FnOnce(u16) -> PreviewBrowserConfig) -> TestHarness {
    let dir = TempDir::new("cgear-preview-browser-test");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open sqlite db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "preview-browser-test".to_owned(),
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
            title: "Preview Test Project".to_owned(),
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
            project_id: Some(project_id),
            title: "Preview Test Thread".to_owned(),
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
            text: "test preview tools".to_owned(),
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
        environment_id: EnvironmentId::new("env-preview-test"),
        name: "preview-test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: 1,
        listen_addr: addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };

    let (operate_token, readonly_token) = {
        let mut db = orchestrator.db().lock().expect("db lock");
        let op_invite = create_invite(
            &mut db,
            Some("op".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::PreviewOperate],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("create op invite");
        let op = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: op_invite.code,
                device_label: "op-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc.clone(),
        )
        .expect("exchange op invite");

        let ro_invite = create_invite(
            &mut db,
            Some("ro".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            300,
        )
        .expect("create ro invite");
        let ro = exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: ro_invite.code,
                device_label: "ro-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange ro invite");
        (op.access_token, ro.access_token)
    };

    let state_clone = state.clone();
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state_clone).await;
    });

    TestHarness {
        _dir: dir,
        addr,
        state,
        thread_id,
        mcp_token,
        operate_token,
        readonly_token,
        server,
    }
}

async fn raw_http(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> (u16, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect server");
    let payload = body.unwrap_or("");
    let req = if body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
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
    let header_str = String::from_utf8_lossy(&raw[..header_end]);
    let status_line = header_str.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body_bytes = raw[header_end + 4..].to_vec();
    (status, body_bytes)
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
    let (status, body) = raw_http(
        harness.addr,
        "POST",
        "/mcp",
        &harness.mcp_token,
        Some(&rpc.to_string()),
    )
    .await;
    assert_eq!(status, 200, "MCP HTTP status: {}", String::from_utf8_lossy(&body));
    let parsed: Value = serde_json::from_slice(&body).expect("valid MCP json");
    let result = parsed.get("result").expect("MCP result field");
    let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
    let structured = result
        .get("structuredContent")
        .cloned()
        .unwrap_or(Value::Null);
    (is_error, structured)
}

async fn start_fixture_server() -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind fixture");
    let addr = listener.local_addr().expect("fixture local_addr");
    let html = r#"<!doctype html>
<html>
<head><meta charset="utf-8"><title>Preview Fixture</title></head>
<body style="font-family: sans-serif; padding: 24px;">
  <h1 id="heading">Hello Preview</h1>
  <input id="name-input" type="text" placeholder="Enter name" />
  <button id="submit-btn" onclick="handleSubmit()">Apply Name</button>
  <p id="output">Waiting</p>
  <script>
    console.log("fixture-loaded");
    console.error("fixture-sample-error");
    function handleSubmit() {
      const val = document.getElementById("name-input").value || "empty";
      document.getElementById("output").textContent = "Applied: " + val;
      console.log("button-clicked:" + val);
    }
  </script>
</body>
</html>"#;
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let html = html.to_owned();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
                    html.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });
    (addr, handle)
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[test]
fn url_guard_enforces_loopback_ssrf_and_allowlist() {
    let server_port = 7319;
    let empty: Vec<_> = Vec::new();

    // Allowed default loopback URLs
    assert!(validate_preview_url_syntax("http://127.0.0.1:3000", server_port, &empty).is_ok());
    assert!(validate_preview_url_syntax("http://localhost:5173/app", server_port, &empty).is_ok());
    assert!(validate_preview_url_syntax("http://[::1]:8080/health", server_port, &empty).is_ok());

    // Blocked schemes, userinfo, metadata, private IPs, and self port
    for blocked in [
        "http://169.254.169.254/latest/meta-data/",
        "http://169.254.170.2/v2/credentials",
        "http://10.0.0.1/",
        "http://192.168.1.1/",
        "http://172.16.0.5/",
        "http://100.64.0.1/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://metadata.goog/",
        "http://[fe80::1]/",
        "http://0.0.0.0:3000/",
        "http://[::]:3000/",
        "http://[::ffff:169.254.169.254]/",
        "file:///etc/passwd",
        "chrome://settings",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "ftp://127.0.0.1:21/",
        "ws://127.0.0.1:3000/ws",
        "http://user:pass@127.0.0.1:3000/",
        "http://127.0.0.1:7319/api/environment",
        "http://localhost:7319/mcp",
        "http://example.com/",
    ] {
        assert!(
            validate_preview_url_syntax(blocked, server_port, &empty).is_err(),
            "expected URL to be blocked: {blocked}"
        );
    }

    // Explicit allowlist permits named dev host while STILL blocking metadata & self port
    let allowlist = parse_allowed_origins_env(
        "https://dev.internal:8443, http://169.254.169.254, http://metadata.google.internal, http://127.0.0.1:7319",
    );
    assert!(
        validate_preview_url_syntax("https://dev.internal:8443/app", server_port, &allowlist)
            .is_ok()
    );
    assert!(
        validate_preview_url_syntax("https://dev.internal:9999/app", server_port, &allowlist)
            .is_err()
    );
    assert!(
        validate_preview_url_syntax("http://169.254.169.254/", server_port, &allowlist).is_err()
    );
    assert!(
        validate_preview_url_syntax(
            "http://metadata.google.internal/",
            server_port,
            &allowlist
        )
        .is_err()
    );
    assert!(
        validate_preview_url_syntax("http://127.0.0.1:7319/api/environment", server_port, &allowlist)
            .is_err()
    );
}

#[tokio::test]
async fn missing_binary_degrades_gracefully_and_enforces_http_scope() {
    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(PathBuf::from("/nonexistent/cgear-chromium-missing")),
        idle_timeout: Duration::from_secs(60),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: false,
    })
    .await;

    // preview_status reports unavailable without panicking
    let (is_err, status_val) = mcp_call(&harness, "preview_status", json!({})).await;
    assert!(!is_err, "preview_status should succeed when unavailable: {status_val}");
    assert_eq!(status_val["available"], json!(false));
    assert_eq!(status_val["active"], json!(false));
    assert!(
        status_val["reason"]
            .as_str()
            .is_some_and(|r| r.contains("CGEAR_PREVIEW_BROWSER_BIN"))
    );

    // preview_open returns actionable error
    let (is_err, open_val) = mcp_call(
        &harness,
        "preview_open",
        json!({ "url": "http://127.0.0.1:4173/" }),
    )
    .await;
    assert!(is_err);
    assert_eq!(open_val["error"]["code"], json!("browser_unavailable"));

    // HTTP preview endpoints require AuthScope::PreviewOperate
    let path = format!("/api/threads/{}/preview", harness.thread_id);
    let (ro_status, _) = raw_http(harness.addr, "GET", &path, &harness.readonly_token, None).await;
    assert_eq!(ro_status, 403, "read-only session must get 403 on GET preview");

    let (op_status, op_body) =
        raw_http(harness.addr, "GET", &path, &harness.operate_token, None).await;
    assert_eq!(op_status, 200);
    let preview_json: Value = serde_json::from_slice(&op_body).expect("preview json");
    assert_eq!(preview_json["active"], json!(false));

    let close_path = format!("/api/threads/{}/preview/close", harness.thread_id);
    let (ro_close, _) = raw_http(
        harness.addr,
        "POST",
        &close_path,
        &harness.readonly_token,
        Some("{}"),
    )
    .await;
    assert_eq!(ro_close, 403);
}

#[cfg(unix)]
#[tokio::test]
async fn premature_browser_exit_fails_fast_with_stderr() {
    use std::os::unix::fs::PermissionsExt;

    let script_dir = TempDir::new("cgear-preview-early-exit");
    let script_path = script_dir.path().join("fake-chromium.sh");
    std::fs::write(
        &script_path,
        "#!/bin/sh\necho 'fake chromium boot failure' >&2\nexit 42\n",
    )
    .expect("write fake chromium script");
    let mut perms = std::fs::metadata(&script_path).expect("metadata").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).expect("chmod script");

    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(script_path.clone()),
        idle_timeout: Duration::from_secs(60),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: false,
    })
    .await;

    let started = std::time::Instant::now();
    let (is_err, open_val) = mcp_call(
        &harness,
        "preview_open",
        json!({ "url": "http://127.0.0.1:4173/" }),
    )
    .await;
    let elapsed = started.elapsed();

    assert!(is_err, "preview_open should fail when browser exits early");
    assert_eq!(open_val["error"]["code"], json!("browser_unavailable"));
    let msg = open_val["error"]["message"].as_str().unwrap_or("");
    assert!(msg.contains("exited early"), "unexpected error message: {msg}");
    assert!(
        msg.contains("fake chromium boot failure"),
        "expected stderr detail in error message: {msg}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "premature exit should fail fast rather than waiting for launch timeout, took {elapsed:?}"
    );
    assert!(harness.state.preview_browser.active_pid().is_none());
}

#[tokio::test]
async fn preview_browser_lazy_launch_e2e_and_idle_reap() {
    let Ok(discovered) = discover_browser_binary(None) else {
        eprintln!("SKIPPING preview_browser_lazy_launch_e2e_and_idle_reap: no Chromium binary found");
        return;
    };

    let (fixture_addr, fixture_handle) = start_fixture_server().await;
    let fixture_url = format!("http://127.0.0.1:{}/", fixture_addr.port());

    let harness = setup_harness(|server_port| PreviewBrowserConfig {
        browser_bin: Some(discovered.path.clone()),
        idle_timeout: Duration::from_secs(1),
        server_port,
        allowed_origins: Vec::new(),
        disable_sandbox: false,
    })
    .await;

    // 1. Lazy startup: Chromium MUST NOT be running yet.
    assert!(harness.state.preview_browser.active_pid().is_none());
    let (is_err, status_before) = mcp_call(&harness, "preview_status", json!({})).await;
    assert!(!is_err);
    assert_eq!(status_before["available"], json!(true));
    assert_eq!(status_before["active"], json!(false));
    assert!(harness.state.preview_browser.active_pid().is_none());

    // 2. Discovery via tool_search finds all preview tools.
    let (is_err, search_res) = mcp_call(&harness, "tool_search", json!({ "query": "preview" })).await;
    assert!(!is_err);
    let found_names: Vec<&str> = search_res["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(found_names.contains(&"preview_open"), "found: {found_names:?}");
    assert!(found_names.contains(&"preview_snapshot"), "found: {found_names:?}");

    // 3. preview_open launches Chromium lazily and loads fixture page.
    let (is_err, opened) = mcp_call(
        &harness,
        "preview_open",
        json!({ "url": fixture_url, "viewport": { "width": 1024, "height": 768 } }),
    )
    .await;
    assert!(!is_err, "preview_open failed: {opened}");
    assert_eq!(opened["active"], json!(true));
    assert_eq!(opened["title"], json!("Preview Fixture"));
    let tab_id = opened["tabId"].as_str().expect("tabId").to_owned();
    let browser_pid = harness
        .state
        .preview_browser
        .active_pid()
        .expect("Chromium PID active after open");

    // HTTP GET /api/threads/{id}/preview reflects synced state.
    let preview_http_path = format!("/api/threads/{}/preview", harness.thread_id);
    let (http_status, http_body) =
        raw_http(harness.addr, "GET", &preview_http_path, &harness.operate_token, None).await;
    assert_eq!(http_status, 200);
    let http_preview: Value = serde_json::from_slice(&http_body).expect("http preview json");
    assert_eq!(http_preview["active"], json!(true));
    assert_eq!(http_preview["tabId"], json!(tab_id));

    // 4. preview_snapshot collects interactive elements with stable refs.
    let (is_err, snap) = mcp_call(&harness, "preview_snapshot", json!({ "tabId": tab_id })).await;
    assert!(!is_err, "preview_snapshot failed: {snap}");
    assert!(snap["text"].as_str().unwrap_or("").contains("Hello Preview"));
    let elements = snap["elements"].as_array().expect("elements");
    let input_ref = elements
        .iter()
        .find(|el| el["tag"] == "input")
        .and_then(|el| el["ref"].as_str())
        .expect("input ref")
        .to_owned();
    let button_ref = elements
        .iter()
        .find(|el| el["tag"] == "button")
        .and_then(|el| el["ref"].as_str())
        .expect("button ref")
        .to_owned();

    // 5. preview_type + preview_click update DOM & console.
    let (is_err, typed) = mcp_call(
        &harness,
        "preview_type",
        json!({ "tabId": tab_id, "ref": input_ref, "text": "C-Gear", "clear": true }),
    )
    .await;
    assert!(!is_err, "preview_type failed: {typed}");
    assert_eq!(typed["value"], json!("C-Gear"));

    let (is_err, clicked) = mcp_call(
        &harness,
        "preview_click",
        json!({ "tabId": tab_id, "ref": button_ref }),
    )
    .await;
    assert!(!is_err, "preview_click failed: {clicked}");

    let (is_err, snap_after) = mcp_call(&harness, "preview_snapshot", json!({ "tabId": tab_id })).await;
    assert!(!is_err);
    assert!(
        snap_after["text"]
            .as_str()
            .unwrap_or("")
            .contains("Applied: C-Gear"),
        "snapshot after click: {}",
        snap_after["text"]
    );

    // 6. preview_console captures log & error entries.
    let (is_err, console) = mcp_call(&harness, "preview_console", json!({ "tabId": tab_id })).await;
    assert!(!is_err, "preview_console failed: {console}");
    let entries = console["entries"].as_array().expect("console entries");
    assert!(
        entries.iter().any(|e| e["text"].as_str().is_some_and(|t| t.contains("button-clicked:C-Gear"))),
        "missing click console log in {entries:?}"
    );
    assert!(
        entries.iter().any(|e| e["level"] == "error"),
        "missing error console log in {entries:?}"
    );

    // 7. preview_screenshot saves PNG to AttachmentStore and serves it via GET /api/attachments/{id}.
    let (is_err, shot) = mcp_call(&harness, "preview_screenshot", json!({ "tabId": tab_id })).await;
    assert!(!is_err, "preview_screenshot failed: {shot}");
    assert_eq!(shot["mimeType"], json!("image/png"));
    let att_id = shot["attachmentId"].as_str().expect("attachmentId");
    let att_url = shot["attachmentUrl"].as_str().expect("attachmentUrl");
    let file_path = shot["filePath"].as_str().expect("filePath");
    assert!(Path::new(file_path).is_file(), "screenshot file missing: {file_path}");
    assert!(harness.state.attachment_store.read(att_id).expect("store read").is_some());

    let (att_status, att_bytes) =
        raw_http(harness.addr, "GET", att_url, &harness.operate_token, None).await;
    assert_eq!(att_status, 200);
    assert!(att_bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "downloaded attachment must be valid PNG");

    // 8. preview_navigate blocks SSRF target (169.254.169.254).
    let (is_err, ssrf) = mcp_call(
        &harness,
        "preview_navigate",
        json!({ "tabId": tab_id, "url": "http://169.254.169.254/latest/meta-data/" }),
    )
    .await;
    assert!(is_err);
    assert_eq!(ssrf["error"]["code"], json!("ssrf_blocked"));

    // 9. Idle reaper kills Chromium after idle_timeout with zero lingering PID.
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(harness.state.preview_browser.reap_if_idle().await);
    assert!(harness.state.preview_browser.active_pid().is_none());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!pid_alive(browser_pid), "Chromium PID {browser_pid} should be terminated after idle reap");

    fixture_handle.abort();
}
