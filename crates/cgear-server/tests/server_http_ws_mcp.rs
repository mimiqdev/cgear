use std::collections::{BTreeMap, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use futures_util::{SinkExt, StreamExt};
use cgear_contracts::{ProviderInstanceId, RuntimeMode, SessionId};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry,
    ProviderRuntimeRecoveryService,
};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
use cgear_server::auth::{create_invite, default_scopes, revoke_session};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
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

fn write_fake_pi_script(dir: &Path) -> PathBuf {
    let script_path = dir.join("fake-pi");
    let script = r#"#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.2.3\n");
  process.exit(0);
}
const outFile = process.env.CGEAR_TEST_OUT_FILE;
if (outFile && process.env.CGEAR_MCP_URL && process.env.CGEAR_MCP_BEARER_TOKEN) {
  try {
    fs.appendFileSync(
      outFile,
      JSON.stringify({
        url: process.env.CGEAR_MCP_URL,
        token: process.env.CGEAR_MCP_BEARER_TOKEN,
        runtimeMode: process.env.CGEAR_RUNTIME_MODE || "",
        pid: process.pid,
      }) + "\n"
    );
  } catch (_) {}
}
let model = { provider: "openai", id: "gpt-4o" };
let thinkingLevel = "medium";
let buffer = "";
let activeTurn = false;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
function handleRecord(msg) {
  const { id, type } = msg;
  if (type === "get_state") {
    send({
      id, type: "response", command: "get_state", success: true,
      data: { sessionId: "fake-session", sessionFile: "/tmp/fake-session.jsonl", model, thinkingLevel },
    });
    return;
  }
  if (type === "get_available_models") {
    send({
      id, type: "response", command: "get_available_models", success: true,
      data: { models: [
        { provider: "openai", id: "gpt-4o", name: "GPT 4o", reasoning: true, thinkingLevelMap: { high: "high" }, contextWindow: 200000 },
      ]},
    });
    return;
  }
  if (type === "set_model") {
    model = { provider: msg.provider, id: msg.modelId };
    send({ id, type: "response", command: "set_model", success: true, data: model });
    return;
  }
  if (type === "set_thinking_level") {
    thinkingLevel = msg.level;
    send({ id, type: "response", command: "set_thinking_level", success: true, data: { level: thinkingLevel } });
    return;
  }
  if (type === "clear_queue") {
    send({ id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: [] } });
    return;
  }
  if (type === "abort") {
    send({ id, type: "response", command: "abort", success: true, data: {} });
    if (activeTurn) { activeTurn = false; send({ type: "agent_end", aborted: true }); }
    return;
  }
  if (type === "steer" || type === "follow_up") {
    send({ id, type: "response", command: type, success: true, data: {} });
    return;
  }
  if (type === "extension_ui_response") {
    if (activeTurn) { activeTurn = false; send({ type: "agent_end" }); }
    return;
  }
  if (type === "prompt") {
    send({ id, type: "response", command: "prompt", success: true, data: {} });
    const text = String(msg.message ?? "");
    activeTurn = true;
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant" } });
    if (text === "WAIT_FOR_MCP") {
      return;
    }
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hello from fake pi" } });
    activeTurn = false;
    send({ type: "agent_end" });
  }
}
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    let line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length === 0) continue;
    handleRecord(JSON.parse(line));
  }
});
"#;
    std::fs::write(&script_path, script).expect("write fake pi script");
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(&script_path)
        .expect("stat fake pi")
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).expect("chmod fake pi");
    script_path
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    let body_text = body.map(|value| value.to_string());
    if let Some(ref text) = body_text {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            text.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(ref text) = body_text {
        request.push_str(text);
    }
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write http request");
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .await
        .expect("read http response");
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status line");
    (status, body.to_owned())
}

async fn mcp_post(addr: SocketAddr, token: Option<&str>, payload: &Value) -> (u16, String) {
    http_request(addr, "POST", "/mcp", token, Some(payload)).await
}

async fn mcp_call_tool(
    addr: SocketAddr,
    token: &str,
    id: u64,
    name: &str,
    arguments: Value,
) -> Value {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": { "name": name, "arguments": arguments }
    });
    let (status, body) = mcp_post(addr, Some(token), &payload).await;
    assert_eq!(status, 200, "mcp tools/call {name} failed: {body}");
    let response: Value = serde_json::from_str(&body).expect("mcp json response");
    assert!(
        response.get("error").is_none(),
        "mcp tools/call {name} returned json-rpc error: {response}"
    );
    response["result"].clone()
}

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct WsClient {
    stream: WsStream,
    pending: VecDeque<Value>,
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
        let (stream, _) = connect_async(request)
            .await
            .map_err(|err| anyhow!("ws connect failed: {err}"))?;
        Ok(Self {
            stream,
            pending: VecDeque::new(),
        })
    }

    async fn connect_ticket(addr: SocketAddr, ticket: &str) -> Result<Self> {
        let url = format!("ws://{addr}/ws?ticket={ticket}");
        let (stream, _) = connect_async(url)
            .await
            .map_err(|err| anyhow!("ws ticket connect failed: {err}"))?;
        Ok(Self {
            stream,
            pending: VecDeque::new(),
        })
    }

    async fn send(&mut self, frame: Value) {
        self.stream
            .send(Message::Text(frame.to_string().into()))
            .await
            .expect("ws send");
    }

    async fn wait_for<F>(&mut self, timeout: Duration, predicate: F) -> Value
    where
        F: Fn(&Value) -> bool,
    {
        if let Some(index) = self.pending.iter().position(|value| predicate(value)) {
            return self.pending.remove(index).expect("pending frame");
        }
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for matching websocket frame"
            );
            let next = tokio::time::timeout(remaining, self.stream.next())
                .await
                .expect("timed out waiting for websocket frame");
            match next {
                None => panic!("websocket closed unexpectedly"),
                Some(Err(err)) => panic!("websocket error: {err}"),
                Some(Ok(Message::Text(text))) => {
                    let value: Value =
                        serde_json::from_str(text.as_str()).expect("parse ws server frame");
                    if predicate(&value) {
                        return value;
                    }
                    self.pending.push_back(value);
                }
                Some(Ok(Message::Close(frame))) => {
                    panic!("websocket closed unexpectedly: {frame:?}");
                }
                Some(Ok(_)) => continue,
            }
        }
    }

    async fn wait_close(&mut self, timeout: Duration) -> Option<u16> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for websocket close"
            );
            let next = tokio::time::timeout(remaining, self.stream.next())
                .await
                .expect("timed out waiting for websocket close");
            match next {
                None => return None,
                Some(Err(_)) => return None,
                Some(Ok(Message::Close(frame))) => {
                    return frame.map(|close| u16::from(close.code));
                }
                Some(Ok(Message::Text(_))) => continue,
                Some(Ok(_)) => continue,
            }
        }
    }
}

async fn wait_for_mcp_token_line(path: &Path, timeout: Duration) -> Value {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Ok(text) = tokio::fs::read_to_string(path).await {
            for line in text.lines() {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    if value["token"].as_str().is_some_and(|t| !t.is_empty()) {
                        return value;
                    }
                }
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for fake pi to report MCP env injection"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn direct_ip_http_ws_mcp_and_revocation_end_to_end() {
    let dir = TempDir::new("cgear-server-e2e");
    let data_dir = dir.path().join("data");
    let project_dir = dir.path().join("workspace");
    std::fs::create_dir_all(&project_dir).expect("create project dir");
    let fake_pi = write_fake_pi_script(dir.path());
    let token_out = dir.path().join("mcp-tokens.jsonl");

    // --- Server fixture -----------------------------------------------------
    let db_path = data_dir.join("cgear.db");
    let db = Database::open(&db_path).expect("open sqlite db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::Auto,
            display_name: "Test Env".to_owned(),
            ..Default::default()
        },
    );
    let meta = orchestrator
        .get_or_init_environment_meta()
        .expect("init env meta");
    ProviderRuntimeRecoveryService::recover_on_startup(&orchestrator)
        .await
        .expect("recovery");

    let pi_instance = ProviderInstanceId::new("pi");
    let adapter = std::sync::Arc::new(PiProviderAdapter::new(
        PiAdapterConfig::new(pi_instance.clone())
            .with_binary_path(fake_pi.to_string_lossy().into_owned())
            .with_extension_cache_dir(dir.path().join("pi-ext"))
            .with_env(BTreeMap::from([(
                "CGEAR_TEST_OUT_FILE".to_owned(),
                token_out.to_string_lossy().into_owned(),
            )])),
    ));
    let registry = ProviderRegistry::new();
    registry.register(adapter, "Pi", true);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator.clone(), registry.clone(), addr);
    let worker = EffectWorker::start(orchestrator.clone(), registry.clone());
    let server = tokio::spawn(start_server(listener, state.clone()));

    // --- 1. Environment, pairing exchange, bearer session -------------------
    let (status, body) = http_request(addr, "GET", "/api/environment", None, None).await;
    assert_eq!(status, 200, "GET /api/environment failed: {body}");
    let environment: Value = serde_json::from_str(&body).expect("environment json");
    assert_eq!(
        environment["environmentId"].as_str(),
        Some(meta.environment_id.as_str())
    );
    assert_eq!(environment["name"], "Test Env");
    assert_eq!(environment["protocolVersion"], 1);
    assert_eq!(environment["requiresPairing"], true);
    let env_providers = environment["providers"]
        .as_array()
        .expect("providers array");
    assert!(
        env_providers
            .iter()
            .any(|provider| provider["instanceId"] == "pi"),
        "expected registered Pi provider: {environment}"
    );

    let invite = {
        let mut guard = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut guard,
            Some("test-device".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("create invite")
    };
    let exchange_body = json!({
        "code": invite.code,
        "deviceLabel": "test-device",
        "deviceOs": "linux",
        "deviceType": "desktop"
    });
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&exchange_body),
    )
    .await;
    assert_eq!(status, 200, "pairing exchange failed: {body}");
    let exchange: Value = serde_json::from_str(&body).expect("exchange json");
    let token = exchange["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_owned();
    let session_id = exchange["sessionId"]
        .as_str()
        .expect("sessionId")
        .to_owned();
    assert_eq!(exchange["maxRuntimeMode"], "auto");
    assert_eq!(
        exchange["environment"]["environmentId"].as_str(),
        Some(meta.environment_id.as_str())
    );

    // Single-use invite code cannot be exchanged twice.
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&exchange_body),
    )
    .await;
    assert_eq!(status, 401, "reused invite must be rejected");

    let (status, body) = http_request(addr, "GET", "/api/providers", Some(&token), None).await;
    assert_eq!(status, 200, "GET /api/providers failed: {body}");
    let providers: Value = serde_json::from_str(&body).expect("providers json");
    assert!(
        providers
            .as_array()
            .expect("providers array")
            .iter()
            .any(|provider| provider["instanceId"] == "pi")
    );

    let (status, body) =
        http_request(addr, "GET", "/api/providers/pi/models", Some(&token), None).await;
    assert_eq!(status, 200, "GET models failed: {body}");
    let models: Value = serde_json::from_str(&body).expect("models json");
    assert!(
        models
            .as_array()
            .expect("models array")
            .iter()
            .any(|model| model["id"] == "default")
    );

    // Unauthenticated dispatch must be rejected.
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/rpc/dispatch",
        None,
        Some(&json!({
            "type": "projectCreate",
            "commandId": "cmd_unauth",
            "projectId": "proj_unauth",
            "title": "Unauth",
            "workspaceRoot": "/tmp/unauth"
        })),
    )
    .await;
    assert_eq!(status, 401);

    // --- 2. WebSocket auth + shell/thread subscriptions + streaming ---------
    let mut ws = WsClient::connect_bearer(addr, &token)
        .await
        .expect("ws connect with bearer token");
    ws.send(json!({ "type": "subscribeShell" })).await;
    let snapshot = ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "shellEvent" && frame["message"]["type"] == "snapshot"
        })
        .await;
    assert!(
        snapshot["message"]["projects"]
            .as_array()
            .expect("snapshot projects")
            .is_empty()
    );
    ws.wait_for(Duration::from_secs(5), |frame| {
        frame["type"] == "shellEvent" && frame["message"]["type"] == "synchronized"
    })
    .await;

    let project_id = "proj_ws_1".to_owned();
    let workspace_root = project_dir.to_string_lossy().into_owned();
    ws.send(json!({
        "type": "dispatchCommand",
        "requestId": "req-project",
        "command": {
            "type": "projectCreate",
            "commandId": "cmd_project_1",
            "projectId": project_id,
            "title": "WS Project",
            "workspaceRoot": workspace_root
        }
    }))
    .await;
    let result = ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "commandResult" && frame["requestId"] == "req-project"
        })
        .await;
    assert_eq!(result["receipt"]["status"], "accepted", "{result}");
    ws.wait_for(Duration::from_secs(5), |frame| {
        frame["type"] == "shellEvent"
            && frame["message"]["type"] == "projectUpserted"
            && frame["message"]["project"]["id"].as_str() == Some(project_id.as_str())
    })
    .await;

    let thread_id = "thread_ws_1".to_owned();
    ws.send(json!({
        "type": "dispatchCommand",
        "requestId": "req-thread",
        "command": {
            "type": "threadCreate",
            "commandId": "cmd_thread_1",
            "threadId": thread_id,
            "projectId": project_id,
            "title": "WS Thread",
            "modelSelection": { "instanceId": "pi", "model": "default" },
            "runtimeMode": "auto-accept-edits",
            "interactionMode": "default",
            "createdBy": "user",
            "creationSource": "client"
        }
    }))
    .await;
    let result = ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "commandResult" && frame["requestId"] == "req-thread"
        })
        .await;
    assert_eq!(result["receipt"]["status"], "accepted", "{result}");
    ws.wait_for(Duration::from_secs(5), |frame| {
        frame["type"] == "shellEvent"
            && frame["message"]["type"] == "threadUpserted"
            && frame["message"]["thread"]["id"].as_str() == Some(thread_id.as_str())
    })
    .await;

    ws.send(json!({ "type": "subscribeThread", "threadId": thread_id }))
        .await;
    let thread_snapshot = ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "threadEvent"
                && frame["threadId"].as_str() == Some(thread_id.as_str())
                && frame["message"]["type"] == "snapshot"
        })
        .await;
    assert_eq!(
        thread_snapshot["message"]["detail"]["thread"]["id"].as_str(),
        Some(thread_id.as_str())
    );

    ws.send(json!({ "type": "ping", "ts": 4242 })).await;
    ws.wait_for(Duration::from_secs(5), |frame| {
        frame["type"] == "pong" && frame["ts"] == 4242
    })
    .await;

    let run_id = "run_ws_1".to_owned();
    ws.send(json!({
        "type": "dispatchCommand",
        "requestId": "req-send",
        "command": {
            "type": "runSendMessage",
            "commandId": "cmd_send_1",
            "threadId": thread_id,
            "runId": run_id,
            "text": "Hello test",
            "createdBy": "user",
            "creationSource": "client",
            "senderThreadId": null,
            "modelSelection": null,
            "queueIfRunning": false
        }
    }))
    .await;
    let result = ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "commandResult" && frame["requestId"] == "req-send"
        })
        .await;
    assert_eq!(result["receipt"]["status"], "accepted", "{result}");
    ws.wait_for(Duration::from_secs(10), |frame| {
        frame["type"] == "threadEvent"
            && frame["threadId"].as_str() == Some(thread_id.as_str())
            && frame["message"]["type"] == "itemUpserted"
            && frame["message"]["item"]["type"] == "assistant_message"
            && frame["message"]["item"]["text"]
                .as_str()
                .is_some_and(|text| text.contains("Hello from fake pi"))
    })
    .await;
    ws.wait_for(Duration::from_secs(10), |frame| {
        frame["type"] == "threadEvent"
            && frame["threadId"].as_str() == Some(thread_id.as_str())
            && frame["message"]["type"] == "runUpdated"
            && frame["message"]["run"]["id"].as_str() == Some(run_id.as_str())
            && frame["message"]["run"]["status"] == "completed"
    })
    .await;

    // --- 3. MCP run credential + JSON-RPC tools -----------------------------
    let mcp_thread_id = "thread_mcp_parent".to_owned();
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/rpc/dispatch",
        Some(&token),
        Some(&json!({
            "type": "threadCreate",
            "commandId": "cmd_thread_2",
            "threadId": mcp_thread_id,
            "projectId": project_id,
            "title": "MCP Parent",
            "modelSelection": { "instanceId": "pi", "model": "default" },
            "runtimeMode": "auto-accept-edits",
            "interactionMode": "default",
            "createdBy": "user",
            "creationSource": "client"
        })),
    )
    .await;
    assert_eq!(status, 200, "HTTP dispatch threadCreate failed: {body}");
    let receipt: Value = serde_json::from_str(&body).expect("receipt json");
    assert_eq!(receipt["status"], "accepted", "{receipt}");

    let _ = std::fs::remove_file(&token_out);
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/rpc/dispatch",
        Some(&token),
        Some(&json!({
            "type": "runSendMessage",
            "commandId": "cmd_run_2",
            "threadId": mcp_thread_id,
            "runId": "run_mcp_parent",
            "text": "WAIT_FOR_MCP",
            "createdBy": "user",
            "creationSource": "client",
            "senderThreadId": null,
            "modelSelection": null,
            "queueIfRunning": false
        })),
    )
    .await;
    assert_eq!(status, 200, "HTTP dispatch runSendMessage failed: {body}");

    let injected = wait_for_mcp_token_line(&token_out, Duration::from_secs(15)).await;
    let mcp_url = injected["url"].as_str().expect("mcp url").to_owned();
    let mcp_token = injected["token"].as_str().expect("mcp token").to_owned();
    assert_eq!(mcp_url, format!("http://127.0.0.1:{}/mcp", addr.port()));
    assert_eq!(injected["runtimeMode"], "auto-accept-edits");

    let (status, _) = mcp_post(
        addr,
        None,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    assert_eq!(status, 401, "MCP without token must be rejected");

    let (status, body) = mcp_post(
        addr,
        Some(&mcp_token),
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "1.0.0" }
            }
        }),
    )
    .await;
    assert_eq!(status, 200, "MCP initialize failed: {body}");
    let init: Value = serde_json::from_str(&body).expect("initialize json");
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert!(init["result"]["capabilities"]["tools"].is_object());

    let (status, body) = mcp_post(
        addr,
        Some(&mcp_token),
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
    )
    .await;
    assert_eq!(status, 202, "notification should return 202: {body}");
    assert!(body.trim().is_empty());

    let (status, body) = mcp_post(
        addr,
        Some(&mcp_token),
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    assert_eq!(status, 200, "MCP tools/list failed: {body}");
    let listed: Value = serde_json::from_str(&body).expect("tools/list json");
    let listed_tools = listed["result"]["tools"]
        .as_array()
        .expect("tools array");
    let mut names: Vec<&str> = listed_tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        vec![
            "delegate_task",
            "orchestrator_capabilities",
            "task_status",
            "tool_call",
            "tool_search",
        ],
        "tools/list must expose only the five eager tools"
    );
    for tool in listed_tools {
        assert!(
            tool["description"].as_str().is_some_and(|d| !d.is_empty()),
            "tools/list tool missing description: {tool}"
        );
        assert!(
            tool["inputSchema"].is_object(),
            "tools/list tool missing inputSchema: {tool}"
        );
    }

    // tool_search with no query stays within MAX_PROXY_SCHEMA_BYTES and MAX_TOOL_SEARCH_RESULTS.
    let all_deferred = mcp_call_tool(addr, &mcp_token, 20, "tool_search", json!({})).await;
    assert_eq!(all_deferred["isError"], false, "{all_deferred}");
    let all_deferred_bytes = serde_json::to_vec(&all_deferred["structuredContent"])
        .expect("serialize tool_search result")
        .len();
    assert!(
        all_deferred_bytes <= cgear_server::mcp::MAX_PROXY_SCHEMA_BYTES,
        "empty-query tool_search exceeded budget: {all_deferred_bytes}"
    );
    let deferred_tools = all_deferred["structuredContent"]["tools"]
        .as_array()
        .expect("deferred tools array");
    assert!(!deferred_tools.is_empty());
    assert!(deferred_tools.len() <= cgear_server::mcp::MAX_TOOL_SEARCH_RESULTS);
    for tool in deferred_tools {
        let name = tool["name"].as_str().expect("deferred tool name");
        assert!(
            cgear_server::mcp::DEFERRED_TOOL_NAMES.contains(&name),
            "unexpected tool in deferred search: {name}"
        );
        assert!(
            tool["description"].as_str().is_some_and(|d| !d.is_empty()),
            "deferred tool missing description: {tool}"
        );
    }

    // Targeted search returns the matching tool with its full inputSchema.
    let schedule_search = mcp_call_tool(
        addr,
        &mcp_token,
        24,
        "tool_search",
        json!({ "query": "schedule_task" }),
    )
    .await;
    let schedule_tool = schedule_search["structuredContent"]["tools"]
        .as_array()
        .and_then(|arr| arr.iter().find(|t| t["name"] == "schedule_task"))
        .expect("schedule_task schema");
    assert_eq!(
        schedule_tool["inputSchema"]["properties"]["prompt"]["type"],
        "string"
    );
    let thread_send_search = mcp_call_tool(
        addr,
        &mcp_token,
        25,
        "tool_search",
        json!({ "query": "cgear_thread_send" }),
    )
    .await;
    let thread_send_tool = thread_send_search["structuredContent"]["tools"]
        .as_array()
        .and_then(|arr| arr.iter().find(|t| t["name"] == "cgear_thread_send"))
        .expect("cgear_thread_send schema");
    assert_eq!(
        thread_send_tool["inputSchema"]["properties"]["text"]["type"],
        "string"
    );

    let empty_query_search = mcp_call_tool(
        addr,
        &mcp_token,
        21,
        "tool_search",
        json!({ "query": "" }),
    )
    .await;
    assert_eq!(empty_query_search["isError"], false, "{empty_query_search}");
    assert_eq!(
        empty_query_search["structuredContent"]["tools"]
            .as_array()
            .map(Vec::len),
        Some(deferred_tools.len())
    );

    // Case-insensitive fuzzy matching returns the matching tool with its full schema.
    let cancel_search = mcp_call_tool(
        addr,
        &mcp_token,
        22,
        "tool_search",
        json!({ "query": "CANCEL" }),
    )
    .await;
    assert_eq!(cancel_search["isError"], false, "{cancel_search}");
    let cancel_results = cancel_search["structuredContent"]["tools"]
        .as_array()
        .expect("cancel search results");
    assert!(!cancel_results.is_empty(), "{cancel_search}");
    assert_eq!(cancel_results[0]["name"], "task_cancel");
    assert_eq!(
        cancel_results[0]["inputSchema"]["properties"]["taskId"]["type"],
        "string"
    );
    assert_eq!(
        cancel_results[0]["inputSchema"]["required"][0],
        "taskId"
    );

    let interrupt_search = mcp_call_tool(
        addr,
        &mcp_token,
        23,
        "tool_search",
        json!({ "query": "interr" }),
    )
    .await;
    assert_eq!(interrupt_search["isError"], false, "{interrupt_search}");
    assert!(
        interrupt_search["structuredContent"]["tools"]
            .as_array()
            .expect("interrupt search results")
            .iter()
            .any(|tool| tool["name"] == "cgear_thread_interrupt"),
        "substring search must find cgear_thread_interrupt: {interrupt_search}"
    );

    let capabilities =
        mcp_call_tool(addr, &mcp_token, 3, "orchestrator_capabilities", json!({})).await;
    assert_eq!(capabilities["isError"], false, "{capabilities}");
    let cap = &capabilities["structuredContent"];
    assert!(
        cap["providers"]
            .as_array()
            .expect("capabilities providers")
            .iter()
            .any(|provider| provider["instanceId"] == "pi")
    );
    let runtime_modes: Vec<&str> = cap["runtimeModes"]
        .as_array()
        .expect("runtimeModes")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        runtime_modes,
        vec!["approval-required", "auto-accept-edits"]
    );

    let delegated = mcp_call_tool(
        addr,
        &mcp_token,
        4,
        "delegate_task",
        json!({
            "task": "Do child work",
            "title": "Child job",
            "clientRequestId": "req-child-1",
            "runtimeMode": "full-access",
            "thinking": "high"
        }),
    )
    .await;
    assert_eq!(delegated["isError"], false, "{delegated}");
    let task = &delegated["structuredContent"];
    let task_id = task["taskId"].as_str().expect("taskId").to_owned();
    let child_thread_id = task["childThreadId"]
        .as_str()
        .expect("childThreadId")
        .to_owned();
    assert!(task["childRunId"].as_str().is_some());
    assert_eq!(task["status"], "queued");
    assert_eq!(task["workState"], "working");
    assert_eq!(
        task["runtimeMode"], "auto-accept-edits",
        "requested full-access must narrow to session/parent ceiling"
    );

    // Same clientRequestId on the same parent run must deduplicate.
    let delegated_again = mcp_call_tool(
        addr,
        &mcp_token,
        5,
        "delegate_task",
        json!({ "task": "Duplicate", "clientRequestId": "req-child-1" }),
    )
    .await;
    assert_eq!(delegated_again["isError"], false, "{delegated_again}");
    assert_eq!(
        delegated_again["structuredContent"]["taskId"].as_str(),
        Some(task_id.as_str())
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let completed = loop {
        let status_result = mcp_call_tool(
            addr,
            &mcp_token,
            6,
            "task_status",
            json!({ "taskId": task_id }),
        )
        .await;
        assert_eq!(status_result["isError"], false, "{status_result}");
        let content = status_result["structuredContent"].clone();
        let work_state = content["workState"].as_str().unwrap_or("");
        if work_state == "completed" {
            break content;
        }
        assert!(
            work_state == "working" || work_state == "waiting_for_children",
            "unexpected delegated task work state `{work_state}`: {content}"
        );
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for delegated task completion"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(completed["status"], "completed", "{completed}");
    assert!(
        completed["summary"]
            .as_str()
            .is_some_and(|summary| summary.contains("Hello from fake pi")),
        "expected delegated summary from fake pi: {completed}"
    );

    let listed_threads = mcp_call_tool(addr, &mcp_token, 7, "cgear_thread_list", json!({})).await;
    assert_eq!(listed_threads["isError"], false, "{listed_threads}");
    let threads = listed_threads["structuredContent"]["threads"]
        .as_array()
        .expect("threads array");
    assert!(
        threads
            .iter()
            .any(|thread| thread["id"].as_str() == Some(mcp_thread_id.as_str()))
    );
    assert!(
        threads
            .iter()
            .any(|thread| thread["id"].as_str() == Some(child_thread_id.as_str()))
    );

    let read_thread = mcp_call_tool(
        addr,
        &mcp_token,
        8,
        "cgear_thread_read",
        json!({ "threadId": child_thread_id, "limit": 5 }),
    )
    .await;
    assert_eq!(read_thread["isError"], false, "{read_thread}");
    assert_eq!(
        read_thread["structuredContent"]["thread"]["id"].as_str(),
        Some(child_thread_id.as_str())
    );

    // tool_call forwards to a deferred tool with arguments and returns its result.
    let proxied_read = mcp_call_tool(
        addr,
        &mcp_token,
        24,
        "tool_call",
        json!({
            "name": "cgear_thread_read",
            "arguments": { "threadId": child_thread_id, "limit": 5 }
        }),
    )
    .await;
    assert_eq!(proxied_read["isError"], false, "{proxied_read}");
    assert_eq!(
        proxied_read["structuredContent"]["thread"]["id"].as_str(),
        Some(child_thread_id.as_str())
    );

    // `arguments` is optional and defaults to `{}`.
    let proxied_list = mcp_call_tool(
        addr,
        &mcp_token,
        25,
        "tool_call",
        json!({ "name": "cgear_thread_list" }),
    )
    .await;
    assert_eq!(proxied_list["isError"], false, "{proxied_list}");
    assert!(
        proxied_list["structuredContent"]["threads"]
            .as_array()
            .expect("proxied thread list")
            .iter()
            .any(|thread| thread["id"].as_str() == Some(child_thread_id.as_str())),
        "tool_call must forward to cgear_thread_list: {proxied_list}"
    );

    // tool_call must not recurse into meta tools or accept non-object arguments.
    let recursive_call = mcp_call_tool(
        addr,
        &mcp_token,
        26,
        "tool_call",
        json!({ "name": "tool_call", "arguments": {} }),
    )
    .await;
    assert_eq!(recursive_call["isError"], true, "{recursive_call}");
    assert_eq!(
        recursive_call["structuredContent"]["error"]["code"],
        "invalid_request"
    );
    let search_via_call = mcp_call_tool(
        addr,
        &mcp_token,
        27,
        "tool_call",
        json!({ "name": "tool_search" }),
    )
    .await;
    assert_eq!(search_via_call["isError"], true, "{search_via_call}");
    let bad_arguments = mcp_call_tool(
        addr,
        &mcp_token,
        28,
        "tool_call",
        json!({ "name": "cgear_thread_list", "arguments": [] }),
    )
    .await;
    assert_eq!(bad_arguments["isError"], true, "{bad_arguments}");

    // A silent task gives us a terminal result with no automatic observer.
    let probe = mcp_call_tool(addr, &mcp_token, 71, "delegate_task",
        json!({"task":"Read receipt probe", "wakePolicy":"silent"})).await;
    let child = probe["structuredContent"]["childThreadId"].as_str().unwrap();
    let probe_id = &probe["structuredContent"]["taskId"];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    for limit in [0, 5] {
        loop {
            let parent = mcp_call_tool(addr, &mcp_token, 72, "cgear_thread_read",
                json!({"threadId": mcp_thread_id, "limit":0})).await;
            let task = parent["structuredContent"]["delegatedTasks"].as_array().unwrap()
                .iter().find(|t| t["taskId"] == *probe_id).unwrap();
            if task["status"] == "completed" {
                assert!(task["observedByParentRunId"].is_null(), "{task}");
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "{task}");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        let result = mcp_call_tool(addr, &mcp_token, 73, "cgear_thread_read",
            json!({"threadId":child, "limit":limit})).await;
        assert_eq!(result["isError"], false, "{result}");
    }
    let parent = mcp_call_tool(addr, &mcp_token, 74, "cgear_thread_read",
        json!({"threadId":mcp_thread_id, "limit":0})).await;
    let task = parent["structuredContent"]["delegatedTasks"].as_array().unwrap()
        .iter().find(|t| t["taskId"] == *probe_id).unwrap();
    assert!(task["observedByParentRunId"].is_string(), "{task}");

    // task_cancel stops a queued/running delegated task.
    let cancel_delegate = mcp_call_tool(
        addr,
        &mcp_token,
        9,
        "delegate_task",
        json!({ "task": "WAIT_FOR_MCP", "clientRequestId": "req-child-cancel" }),
    )
    .await;
    assert_eq!(cancel_delegate["isError"], false, "{cancel_delegate}");
    let cancel_task_id = cancel_delegate["structuredContent"]["taskId"]
        .as_str()
        .expect("cancel taskId")
        .to_owned();
    let cancelled = mcp_call_tool(
        addr,
        &mcp_token,
        10,
        "task_cancel",
        json!({ "taskId": cancel_task_id, "reason": "test cancel" }),
    )
    .await;
    assert_eq!(cancelled["isError"], false, "{cancelled}");
    assert_eq!(cancelled["structuredContent"]["cancelled"], true);
    assert_eq!(cancelled["structuredContent"]["status"], "cancelled");
    assert_eq!(cancelled["structuredContent"]["workState"], "cancelled");

    let import = json!({
        "source":{"environmentId":"remote","threadId":"source","handoffId":"transfer1"},
        "projectId":project_id,"title":"History",
        "modelSelection":{"instanceId":"pi","model":"default"},
        "messages":[{"role":"user","text":"old","createdAt":"2026-01-01T00:00:00Z"},
            {"role":"assistant","text":"answer","createdAt":"2026-01-01T00:00:01Z"}]
    });
    let (a,b) = tokio::join!(
        mcp_call_tool(addr,&mcp_token,301,"cgear_thread_import",import.clone()),
        mcp_call_tool(addr,&mcp_token,302,"cgear_thread_import",import.clone())
    );
    for result in [&a,&b] {
        assert_eq!(result["isError"],false,"{result}");
        assert!(result["structuredContent"]["runId"].is_null());
    }
    let imported = &a["structuredContent"]["threadId"];
    assert_eq!(imported,&b["structuredContent"]["threadId"]);
    assert_ne!(a["structuredContent"]["created"],b["structuredContent"]["created"]);
    let read = mcp_call_tool(
        addr, &mcp_token, 306, "cgear_thread_read", json!({"threadId": imported}),
    ).await;
    let detail = &read["structuredContent"];
    assert_eq!(detail["runs"], json!([]), "{read}");
    assert_eq!(detail["thread"]["itemCount"], 2);
    assert_eq!(detail["importSource"], json!({
        "environmentId":"remote", "threadId":"source", "continuationRunId":null
    }));
    assert_eq!(detail["items"][0]["text"], "old");
    assert_eq!(detail["items"][1]["text"], "answer");
    assert!(detail["items"].as_array().unwrap().iter().all(|v| v["runId"].is_null()));
    for (field, invalid) in [
        ("role", json!("system")),
        ("createdAt", json!("not a date")),
        ("runId", json!("remote")),
    ] {
        let mut malformed = import.clone();
        malformed["messages"][0][field] = invalid;
        let bad = mcp_call_tool(addr, &mcp_token, 307, "cgear_thread_import", malformed).await;
        assert_eq!(bad["isError"], true, "{bad}");
    }
    let mut changed = import.clone();
    changed["projectId"] = json!("other");
    let rejected = mcp_call_tool(addr,&mcp_token,303,"cgear_thread_import",changed).await;
    assert_eq!(rejected["isError"],true,"{rejected}");
    let mut later = import.clone();
    later["continuationPrompt"] = json!("later");
    let (late_a, late_b) = tokio::join!(
        mcp_call_tool(addr, &mcp_token, 309, "cgear_thread_import", later.clone()),
        mcp_call_tool(addr, &mcp_token, 310, "cgear_thread_import", later)
    );
    let late_run = &late_a["structuredContent"]["runId"];
    assert!(late_run.is_string(), "{late_a}");
    assert_eq!(late_a["structuredContent"]["created"], false);
    assert_eq!(late_run, &late_b["structuredContent"]["runId"]);
    let late = mcp_call_tool(
        addr, &mcp_token, 311, "cgear_thread_read", json!({"threadId":imported}),
    ).await;
    assert_eq!(late["structuredContent"]["runs"].as_array().unwrap().len(), 1);
    assert_eq!(late["structuredContent"]["importSource"]["continuationRunId"], *late_run);
    assert_eq!(late["structuredContent"]["items"][2]["text"], "later");

    let mut continued = import.clone();
    continued["source"]["handoffId"] = json!("transfer2");
    continued["runtimeMode"] = json!("full-access");
    continued["continuationPrompt"] = json!("continue");
    let first = mcp_call_tool(addr,&mcp_token,304,"cgear_thread_import",continued.clone()).await;
    let replay = mcp_call_tool(addr,&mcp_token,305,"cgear_thread_import",continued).await;
    assert!(first["structuredContent"]["runId"].is_string(),"{first}");
    assert_ne!(first["structuredContent"]["threadId"],*imported);
    assert_eq!(first["structuredContent"]["runId"],replay["structuredContent"]["runId"]);

    let state = mcp_call_tool(
        addr, &mcp_token, 308, "cgear_thread_read",
        json!({"threadId":first["structuredContent"]["threadId"]}),
    ).await;
    let continued_thread = &state["structuredContent"];
    assert_eq!(continued_thread["runs"].as_array().unwrap().len(), 1);
    assert_ne!(continued_thread["thread"]["runtimeMode"], "full-access");
    assert_eq!(continued_thread["items"][2]["text"], "continue");
    assert_eq!(continued_thread["importSource"]["continuationRunId"], first["structuredContent"]["runId"]);
    assert_eq!(continued_thread["items"][2]["id"], format!("{}:continue", first["structuredContent"]["threadId"].as_str().unwrap()));

    // cgear_thread_send + cgear_thread_interrupt drive another thread over MCP.
    let sent = mcp_call_tool(
        addr,
        &mcp_token,
        11,
        "cgear_thread_send",
        json!({ "threadId": child_thread_id, "text": "WAIT_FOR_MCP", "mode": "auto" }),
    )
    .await;
    assert_eq!(sent["isError"], false, "{sent}");
    assert_eq!(sent["structuredContent"]["status"], "accepted");
    let interrupt = mcp_call_tool(
        addr,
        &mcp_token,
        12,
        "cgear_thread_interrupt",
        json!({
            "threadId": child_thread_id,
            "runId": sent["structuredContent"]["runId"],
            "reason": "test interrupt"
        }),
    )
    .await;
    assert_eq!(interrupt["isError"], false, "{interrupt}");
    assert_eq!(interrupt["structuredContent"]["status"], "accepted");

    // cgear_pending_request_list & cgear_pending_request_respond are discoverable via tool_search
    // and callable via tool_call to inspect/answer a child thread's pending request.
    let pending_search = mcp_call_tool(
        addr,
        &mcp_token,
        29,
        "tool_search",
        json!({ "query": "pending request" }),
    )
    .await;
    assert_eq!(pending_search["isError"], false, "{pending_search}");
    let pending_tool_names: Vec<&str> = pending_search["structuredContent"]["tools"]
        .as_array()
        .expect("pending search tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(
        pending_tool_names.contains(&"cgear_pending_request_list"),
        "missing cgear_pending_request_list: {pending_tool_names:?}"
    );
    assert!(
        pending_tool_names.contains(&"cgear_pending_request_respond"),
        "missing cgear_pending_request_respond: {pending_tool_names:?}"
    );

    let child_req_id = cgear_contracts::RequestId::generate();
    let child_run_for_req = cgear_contracts::RunId::new(sent["structuredContent"]["runId"].as_str().unwrap());
    orchestrator
        .ingest_provider_event(cgear_contracts::ProviderEvent::RuntimeRequestOpened {
            thread_id: cgear_contracts::ThreadId::new(child_thread_id.clone()),
            run_id: child_run_for_req,
            request_id: child_req_id.clone(),
            native_request_id: Some("native-req-mcp-1".to_owned()),
            kind: cgear_contracts::RuntimeRequestKind::UserInput,
            prompt: Some("Which output format should I use?".to_owned()),
            reason: None,
            tool_name: None,
            input: None,
            questions: vec![cgear_contracts::UserInputQuestion {
                id: "fmt".to_owned(),
                header: "Format".to_owned(),
                question: "JSON or YAML?".to_owned(),
                options: Vec::new(),
                allow_custom_answer: Some(true),
                multi_select: false,
                is_secret: None,
            }],
            created_at: cgear_contracts::IsoDateTime::now(),
        })
        .await
        .expect("open child runtime request");

    let listed_all_pending = mcp_call_tool(
        addr,
        &mcp_token,
        30,
        "tool_call",
        json!({ "name": "cgear_pending_request_list", "arguments": {} }),
    )
    .await;
    assert_eq!(listed_all_pending["isError"], false, "{listed_all_pending}");
    let listed_requests = listed_all_pending["structuredContent"]["requests"]
        .as_array()
        .expect("requests array");
    assert!(
        listed_requests
            .iter()
            .any(|r| r["id"] == child_req_id.as_str()),
        "expected child request in list: {listed_all_pending}"
    );

    let listed_one_child = mcp_call_tool(
        addr,
        &mcp_token,
        31,
        "tool_call",
        json!({
            "name": "cgear_pending_request_list",
            "arguments": { "threadId": child_thread_id }
        }),
    )
    .await;
    assert_eq!(listed_one_child["isError"], false, "{listed_one_child}");
    assert_eq!(
        listed_one_child["structuredContent"]["requests"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Parent cannot inspect its own thread as a child via cgear_pending_request_list.
    let self_list = mcp_call_tool(
        addr,
        &mcp_token,
        32,
        "tool_call",
        json!({
            "name": "cgear_pending_request_list",
            "arguments": { "threadId": mcp_thread_id }
        }),
    )
    .await;
    assert_eq!(self_list["isError"], true, "{self_list}");

    let responded = mcp_call_tool(
        addr,
        &mcp_token,
        33,
        "tool_call",
        json!({
            "name": "cgear_pending_request_respond",
            "arguments": {
                "threadId": child_thread_id,
                "requestId": child_req_id,
                "answers": { "fmt": "JSON" },
                "feedback": "Parent answered based on task spec"
            }
        }),
    )
    .await;
    assert_eq!(responded["isError"], false, "{responded}");
    assert_eq!(responded["structuredContent"]["status"], "accepted");
    assert_eq!(responded["structuredContent"]["request"]["status"], "answered");
    assert_eq!(
        responded["structuredContent"]["request"]["answers"]["fmt"],
        "JSON"
    );

    let listed_after_respond = mcp_call_tool(
        addr,
        &mcp_token,
        34,
        "tool_call",
        json!({
            "name": "cgear_pending_request_list",
            "arguments": { "threadId": child_thread_id }
        }),
    )
    .await;
    assert_eq!(listed_after_respond["isError"], false, "{listed_after_respond}");
    assert!(
        listed_after_respond["structuredContent"]["requests"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // --- 4. WS ticket + session revocation closes live WS and rejects HTTP ---
    let (status, body) = http_request(addr, "POST", "/api/ws-ticket", Some(&token), None).await;
    assert_eq!(status, 200, "POST /api/ws-ticket failed: {body}");
    let ticket_body: Value = serde_json::from_str(&body).expect("ws-ticket json");
    let ticket = ticket_body["ticket"].as_str().expect("ticket").to_owned();
    assert!(ticket_body["expiresAt"].is_string());
    assert_eq!(ticket_body["scopes"], json!(default_scopes()));

    let mut ticket_ws = WsClient::connect_ticket(addr, &ticket)
        .await
        .expect("ws connect with ticket");
    ticket_ws.send(json!({ "type": "ping", "ts": 9 })).await;
    ticket_ws
        .wait_for(Duration::from_secs(5), |frame| {
            frame["type"] == "pong" && frame["ts"] == 9
        })
        .await;
    drop(ticket_ws);

    // Mint one more ticket before revocation so we can verify it is refused afterwards.
    let (status, body) = http_request(addr, "POST", "/api/ws-ticket", Some(&token), None).await;
    assert_eq!(status, 200, "{body}");
    let pre_revoke_ticket: Value = serde_json::from_str(&body).expect("ws-ticket json");
    let pre_revoke_ticket = pre_revoke_ticket["ticket"].as_str().unwrap().to_owned();

    let revoked = {
        let db = orchestrator.db().lock().expect("db lock");
        revoke_session(&db, &SessionId::new(session_id.clone())).expect("revoke session")
    };
    assert!(revoked, "session should have been revoked");

    let close_code = ws.wait_close(Duration::from_secs(5)).await;
    assert_eq!(
        close_code,
        Some(4001),
        "revoked session WS must close with 4001"
    );

    let (status, _) = http_request(addr, "GET", "/api/providers", Some(&token), None).await;
    assert_eq!(status, 401, "revoked bearer must fail HTTP with 401");
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/rpc/dispatch",
        Some(&token),
        Some(&json!({
            "type": "projectCreate",
            "commandId": "cmd_after_revoke",
            "projectId": "proj_after_revoke",
            "title": "After revoke",
            "workspaceRoot": "/tmp/after-revoke"
        })),
    )
    .await;
    assert_eq!(status, 401, "revoked bearer dispatch must fail with 401");
    let (status, _) = http_request(addr, "POST", "/api/ws-ticket", Some(&token), None).await;
    assert_eq!(status, 401, "revoked bearer ws-ticket must fail with 401");

    assert!(
        WsClient::connect_bearer(addr, &token).await.is_err(),
        "revoked session must not open a new WebSocket"
    );
    assert!(
        WsClient::connect_ticket(addr, &pre_revoke_ticket)
            .await
            .is_err(),
        "pre-revocation ticket must not open a WebSocket after revocation"
    );

    // Keep the fixture state referenced so it drops after the server task is aborted.
    let _ = state;
    server.abort();
    let _ = server.await;
    worker.shutdown().await;
}

struct GatedProviderAdapter {
    instance_id: ProviderInstanceId,
    started: std::sync::Arc<tokio::sync::Notify>,
    release: std::sync::Arc<tokio::sync::Notify>,
    calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl cgear_contracts::ProviderAdapter for GatedProviderAdapter {
    fn driver(&self) -> cgear_contracts::ProviderDriverKind {
        cgear_contracts::ProviderDriverKind::Pi
    }

    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn capabilities(&self) -> cgear_contracts::ProviderCapabilities {
        cgear_contracts::ProviderCapabilities {
            sessions: cgear_contracts::ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: true,
            },
            turns: cgear_contracts::ProviderTurnCapabilities {
                supports_interrupt: true,
                supports_active_steering: true,
                steering_applied_ack: false,
                supports_queued_messages: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: cgear_contracts::ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: true,
                streams_tool_output: true,
            },
            tools: cgear_contracts::ProviderToolCapabilities {
                emits_tool_started: true,
                emits_tool_completed: true,
                supports_mcp_tools: true,
            },
            approvals: cgear_contracts::ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: cgear_contracts::RuntimePolicyEnforcement::Native,
            lead_enforcement: Default::default(),
            emits_compaction_signal: false,
            supports_checkpoint_rewind: false,
            session_activity: false,
            structured_usage: false,
            rate_limits: false,
            subagent_events: false,
            native_fork_at_turn: false,
            source: None,
        }
    }

    async fn list_models(
        &self,
    ) -> Result<Vec<cgear_contracts::ProviderModelInfo>, cgear_contracts::ProviderAdapterError> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.started.notify_waiters();
        self.release.notified().await;
        Ok(vec![cgear_contracts::ProviderModelInfo {
            id: "m1".to_owned(),
            label: Some("Model 1".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: None,
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        _input: cgear_contracts::ProviderOpenSessionInput,
        _events: tokio::sync::mpsc::UnboundedSender<cgear_contracts::ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }

    async fn start_turn(
        &self,
        _input: cgear_contracts::ProviderStartTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }

    async fn steer_turn(
        &self,
        _input: cgear_contracts::ProviderSteerTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }

    async fn interrupt_turn(
        &self,
        _input: cgear_contracts::ProviderInterruptTurnInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }

    async fn respond_to_request(
        &self,
        _input: cgear_contracts::ProviderRespondRequestInput,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }

    async fn close_session(
        &self,
        _session_id: &SessionId,
    ) -> Result<(), cgear_contracts::ProviderAdapterError> {
        unimplemented!()
    }
}

#[tokio::test]
async fn environment_and_pairing_do_not_block_on_inflight_provider_probe() {
    let dir = TempDir::new("env-nonblocking");
    let db = Database::open(&dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Fast Start Env".to_owned(),
            ..Default::default()
        },
    );
    let _meta = orchestrator.get_or_init_environment_meta().expect("init meta");

    let started = std::sync::Arc::new(tokio::sync::Notify::new());
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let adapter = std::sync::Arc::new(GatedProviderAdapter {
        instance_id: ProviderInstanceId::new("gated"),
        started: started.clone(),
        release: release.clone(),
        calls: calls.clone(),
    });
    let registry = ProviderRegistry::new();
    registry.register(adapter, "Gated", true);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator.clone(), registry.clone(), addr);
    let server = tokio::spawn(start_server(listener, state));

    let warm_registry = registry.clone();
    let warm = tokio::spawn(async move { warm_registry.warm_descriptors().await });
    started.notified().await;

    // GET /api/environment must return immediately with Starting status while probe is blocked.
    let (status, body) = tokio::time::timeout(
        Duration::from_millis(500),
        http_request(addr, "GET", "/api/environment", None, None),
    )
    .await
    .expect("GET /api/environment must not block on provider probe");
    assert_eq!(status, 200, "GET /api/environment failed: {body}");
    let env: Value = serde_json::from_str(&body).expect("env json");
    let gated = env["providers"]
        .as_array()
        .expect("providers array")
        .iter()
        .find(|p| p["instanceId"] == "gated")
        .expect("gated provider present");
    assert_eq!(gated["status"]["type"], "starting");
    assert_eq!(gated["models"].as_array().expect("models").len(), 0);

    // POST /api/pairing/exchange must also return immediately without waiting for probe.
    let invite = {
        let mut guard = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut guard,
            Some("fast-device".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("create invite")
    };
    let (status, body) = tokio::time::timeout(
        Duration::from_millis(500),
        http_request(
            addr,
            "POST",
            "/api/pairing/exchange",
            None,
            Some(&json!({
                "code": invite.code,
                "deviceLabel": "fast-device",
                "deviceOs": "linux",
                "deviceType": "desktop"
            })),
        ),
    )
    .await
    .expect("POST /api/pairing/exchange must not block on provider probe");
    assert_eq!(status, 200, "pairing failed: {body}");
    let token = serde_json::from_str::<Value>(&body).expect("pairing json")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    // GET /api/providers awaits the in-flight probe (deduplicated) and returns Ready + models.
    let providers_req = {
        let token = token.clone();
        tokio::spawn(async move { http_request(addr, "GET", "/api/providers", Some(&token), None).await })
    };
    tokio::time::sleep(Duration::from_millis(20)).await;
    release.notify_waiters();

    let (status, body) = providers_req.await.expect("providers task");
    assert_eq!(status, 200, "GET /api/providers failed: {body}");
    let providers: Value = serde_json::from_str(&body).expect("providers json");
    let gated = providers
        .as_array()
        .expect("providers array")
        .iter()
        .find(|p| p["instanceId"] == "gated")
        .expect("gated provider");
    assert_eq!(gated["status"]["type"], "ready");
    assert_eq!(gated["models"][0]["id"], "m1");
    warm.await.expect("warm task");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Subsequent GET /api/environment now reflects the cached Ready descriptor and model catalog.
    let (status, body) = http_request(addr, "GET", "/api/environment", None, None).await;
    assert_eq!(status, 200, "{body}");
    let env: Value = serde_json::from_str(&body).expect("env json");
    let gated = env["providers"]
        .as_array()
        .expect("providers array")
        .iter()
        .find(|p| p["instanceId"] == "gated")
        .expect("gated provider");
    assert_eq!(gated["status"]["type"], "ready");
    assert_eq!(gated["models"][0]["id"], "m1");

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn thread_item_endpoint_hydrates_truncated_tool_call_with_auth_and_thread_scope() {
    use cgear_contracts::{
        Actor, AuthScope, CommandId, CreationSource, InteractionMode, ModelSelection,
        OrchestrationCommand, ProjectId, ThreadId, TurnItemId,
    };

    let dir = TempDir::new("lazy-tool-item");
    let db = Database::open(&dir.path().join("cgear.db")).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Lazy Tool Env".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();

    let project_id = ProjectId::new("p-lazy");
    let thread_id = ThreadId::new("t-lazy");
    let other_thread_id = ThreadId::new("t-lazy-other");
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Lazy Tool Project".to_owned(),
            workspace_root: dir.path().to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("create project");
    for tid in [&thread_id, &other_thread_id] {
        orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                project_id: Some(project_id.clone()),
                title: format!("Thread {tid}"),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("mock"),
                    model: "m1".to_owned(),
                    options: Vec::new(),
                },
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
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
            .await
            .expect("create thread");
    }

    let large_output = "output-line\n".repeat(400);
    let item_id = TurnItemId::new("tc-large-1");
    let now = cgear_contracts::IsoDateTime::new("2026-12-25T10:00:00.000Z");
    {
        let mut guard = orchestrator.db().lock().expect("db lock");
        guard
            .transaction(|tx| -> anyhow::Result<()> {
                cgear_core::ProjectionStore::upsert_turn_item(
                    tx,
                    &cgear_contracts::TurnItem::ToolCall {
                        id: item_id.clone(),
                        thread_id: thread_id.clone(),
                        run_id: None,
                        native_item_id: None,
                        tool_name: "read_file".to_owned(),
                        input: json!({
                            "path": "/workspace/src/main.rs",
                            "toolSummary": "Read main.rs",
                            "extraPayload": "x".repeat(600),
                        }),
                        output: Some(json!({ "text": large_output })),
                        status: cgear_contracts::ToolCallStatus::Completed,
                        exit_code: Some(0),
                        details_truncated: false,
                        started_at: Some(now.clone()),
                        completed_at: Some(now.clone()),
                        updated_at: now.clone(),
                    },
                )?;
                Ok(())
            })
            .expect("insert tool call");
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator.clone(), registry, addr);
    let server = tokio::spawn(start_server(listener, state));

    let (read_token, no_read_token) = {
        let mut guard = orchestrator.db().lock().expect("db lock");
        let read_invite = create_invite(
            &mut guard,
            Some("reader".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::Auto,
            600,
        )
        .expect("read invite");
        let env = cgear_contracts::EnvironmentDescriptor {
            environment_id: cgear_contracts::EnvironmentId::new("env-lazy"),
            name: "Lazy".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: Vec::new(),
        };
        let read_session = cgear_server::auth::exchange_invite(
            &mut guard,
            &cgear_contracts::PairingExchangeRequest {
                code: read_invite.code,
                device_label: "reader".to_owned(),
                device_os: None,
                device_type: None,
            },
            env.clone(),
        )
        .expect("exchange read");

        let no_read_invite = create_invite(
            &mut guard,
            Some("ops-only".to_owned()),
            vec![AuthScope::OrchestrationOperate],
            RuntimeMode::Auto,
            600,
        )
        .expect("no-read invite");
        let no_read_session = cgear_server::auth::exchange_invite(
            &mut guard,
            &cgear_contracts::PairingExchangeRequest {
                code: no_read_invite.code,
                device_label: "ops-only".to_owned(),
                device_os: None,
                device_type: None,
            },
            env,
        )
        .expect("exchange no-read");
        (read_session.access_token, no_read_session.access_token)
    };

    // Unauthenticated request -> 401
    let item_path = format!("/api/threads/{thread_id}/items/{item_id}");
    let (status, _) = http_request(addr, "GET", &item_path, None, None).await;
    assert_eq!(status, 401);

    // Missing OrchestrationRead scope -> 403
    let (status, _) = http_request(addr, "GET", &item_path, Some(&no_read_token), None).await;
    assert_eq!(status, 403);

    // Thread detail snapshot returns compacted tool call with detailsTruncated: true
    let (status, body) = http_request(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}"),
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let detail: Value = serde_json::from_str(&body).expect("detail json");
    let compacted = &detail["items"][0];
    assert_eq!(compacted["detailsTruncated"], true);
    assert!(compacted.get("output").is_none());
    assert_eq!(compacted["input"]["path"], "/workspace/src/main.rs");
    assert_eq!(compacted["input"]["toolSummary"], "Read main.rs");
    assert!(compacted["input"].get("extraPayload").is_none());

    // Single-item endpoint returns full un-truncated input and output
    let (status, body) = http_request(addr, "GET", &item_path, Some(&read_token), None).await;
    assert_eq!(status, 200, "{body}");
    let full: Value = serde_json::from_str(&body).expect("full item json");
    assert_ne!(full.get("detailsTruncated"), Some(&Value::Bool(true)));
    assert_eq!(full["output"]["text"], large_output);
    assert_eq!(full["input"]["path"], "/workspace/src/main.rs");
    assert!(full["input"]["extraPayload"].as_str().is_some());

    // Cross-thread item fetch -> 404
    let (status, _) = http_request(
        addr,
        "GET",
        &format!("/api/threads/{other_thread_id}/items/{item_id}"),
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 404);

    // Missing item fetch -> 404
    let (status, _) = http_request(
        addr,
        "GET",
        &format!("/api/threads/{thread_id}/items/does-not-exist"),
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(status, 404);

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn healthz_returns_identity_without_provider_discovery() {
    let dir = TempDir::new("healthz-no-discovery");
    let marker_path = dir.path().join("pi-invoked");
    let fake_pi = dir.path().join("slow-pi");
    std::fs::write(
        &fake_pi,
        format!(
            "#!/bin/sh\ntouch '{}'\nsleep 3\necho '1.0.0'\n",
            marker_path.display()
        ),
    )
    .expect("write slow fake pi");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mut perms = std::fs::metadata(&fake_pi).expect("stat fake pi").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_pi, perms).expect("chmod fake pi");
    }

    let db = Database::open_in_memory().expect("open memory db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "Healthz Host".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let pi_config = PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path(fake_pi.to_string_lossy().into_owned())
        .with_extension_cache_dir(dir.path().join("pi-ext"));
    registry.register(std::sync::Arc::new(PiProviderAdapter::new(pi_config)), "Pi", true);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator, registry, addr);
    let expected_pub_key = state.identity.public_key_b64().to_owned();
    let server = tokio::spawn(start_server(listener, state));

    let started = std::time::Instant::now();
    let (status, body) = http_request(addr, "GET", "/healthz", None, None).await;
    let elapsed = started.elapsed();

    assert_eq!(status, 200, "{body}");
    assert!(
        elapsed < Duration::from_secs(1),
        "expected /healthz to avoid slow provider discovery, took {elapsed:?}"
    );
    assert!(
        !marker_path.exists(),
        "/healthz must not invoke provider CLI discovery"
    );
    let doc: Value = serde_json::from_str(&body).expect("parse /healthz json");
    assert_eq!(doc["ok"].as_bool(), Some(true));
    assert_eq!(doc["name"].as_str(), Some("Healthz Host"));
    assert_eq!(
        doc["protocolVersion"].as_u64(),
        Some(u64::from(cgear_contracts::PROTOCOL_VERSION))
    );
    assert_eq!(doc["serverPublicKey"].as_str(), Some(expected_pub_key.as_str()));
    assert!(doc["environmentId"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(doc["version"].as_str().is_some_and(|s| !s.is_empty()));

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn patch_environment_renames_server_with_access_write_scope() {
    let db = Database::open_in_memory().expect("open memory db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "Initial Host".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orchestrator.clone(), registry, addr);

    let (read_only_token, admin_token) = {
        let environment_id = state
            .orchestrator
            .get_or_init_environment_meta()
            .expect("meta")
            .environment_id;
        let mut db = orchestrator.db().lock().expect("db lock");
        let env = cgear_contracts::EnvironmentDescriptor {
            environment_id,
            name: "Initial Host".to_owned(),
            version: "0.1.0".to_owned(),
            protocol_version: cgear_contracts::PROTOCOL_VERSION,
            listen_addr: addr.to_string(),
            requires_pairing: true,
            server_public_key: None,
            providers: Vec::new(),
        };
        let ro_invite = create_invite(
            &mut db,
            Some("ro-client".to_owned()),
            vec![cgear_contracts::AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            300,
        )
        .expect("ro invite");
        let ro_session = cgear_server::auth::exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: ro_invite.code,
                device_label: "ro-client".to_owned(),
                device_os: Some("linux".to_owned()),
                device_type: Some("desktop".to_owned()),
            },
            env.clone(),
        )
        .expect("ro exchange");

        let admin_invite = create_invite(
            &mut db,
            Some("admin-client".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            300,
        )
        .expect("admin invite");
        let admin_session = cgear_server::auth::exchange_invite(
            &mut db,
            &cgear_contracts::PairingExchangeRequest {
                code: admin_invite.code,
                device_label: "admin-client".to_owned(),
                device_os: Some("linux".to_owned()),
                device_type: Some("desktop".to_owned()),
            },
            env,
        )
        .expect("admin exchange");
        (ro_session.access_token, admin_session.access_token)
    };

    let server = tokio::spawn(start_server(listener, state));

    // Unauthenticated PATCH fails with 401.
    let (status, _) = http_request(
        addr,
        "PATCH",
        "/api/environment",
        None,
        Some(&json!({ "displayName": "No Auth" })),
    )
    .await;
    assert_eq!(status, 401);

    // Read-only scope fails with 403.
    let (status, _) = http_request(
        addr,
        "PATCH",
        "/api/environment",
        Some(&read_only_token),
        Some(&json!({ "displayName": "Forbidden" })),
    )
    .await;
    assert_eq!(status, 403);

    // Blank and overly long names fail with 400.
    let (status, _) = http_request(
        addr,
        "PATCH",
        "/api/environment",
        Some(&admin_token),
        Some(&json!({ "displayName": "   " })),
    )
    .await;
    assert_eq!(status, 400);

    let (status, _) = http_request(
        addr,
        "PATCH",
        "/api/environment",
        Some(&admin_token),
        Some(&json!({ "displayName": "x".repeat(121) })),
    )
    .await;
    assert_eq!(status, 400);

    // Valid PATCH updates persisted name and returns updated EnvironmentDescriptor.
    let (status, body) = http_request(
        addr,
        "PATCH",
        "/api/environment",
        Some(&admin_token),
        Some(&json!({ "displayName": "  Studio Mac Mini  " })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let updated: Value = serde_json::from_str(&body).expect("parse updated descriptor");
    assert_eq!(updated["name"].as_str(), Some("Studio Mac Mini"));

    let (status, body) = http_request(addr, "GET", "/api/environment", None, None).await;
    assert_eq!(status, 200, "{body}");
    let reloaded: Value = serde_json::from_str(&body).expect("parse reloaded descriptor");
    assert_eq!(reloaded["name"].as_str(), Some("Studio Mac Mini"));
    assert_eq!(reloaded["environmentId"], updated["environmentId"]);

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn out_of_band_sqlite_revocation_closes_passive_ws() {
    let temp = TempDir::new("cgear-oob-revoke");
    let db_path = temp.path().join("cgear.db");
    let db = Database::open(&db_path).expect("file-backed db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    let registry = ProviderRegistry::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry,
        addr,
        temp.path().join("worktrees"),
    );
    let server = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("oob-device".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("create invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": invite.code,
            "deviceLabel": "oob-device",
            "deviceOs": "linux",
            "deviceType": "cli"
        })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let exchanged: Value = serde_json::from_str(&body).expect("parse exchange");
    let token = exchanged["accessToken"].as_str().expect("token").to_owned();
    let session_id = exchanged["sessionId"].as_str().expect("sessionId").to_owned();

    // Open a passive WS connection and send no further client frames.
    let mut ws = WsClient::connect_bearer(addr, &token)
        .await
        .expect("ws connect");

    // Simulate a separate `cgear revoke` CLI process updating SQLite directly,
    // bypassing the server's in-memory AUTH_EPOCH and broadcast channel.
    let external_conn = rusqlite::Connection::open(&db_path).expect("open external sqlite conn");
    let updated = external_conn
        .execute(
            "UPDATE auth_sessions SET revoked_at = '2026-12-31T23:59:59.000Z' WHERE session_id = ?1",
            [&session_id],
        )
        .expect("direct sqlite revoke");
    assert_eq!(updated, 1);
    drop(external_conn);

    // Periodic ReadPool check in ws_loop (every 2s) must close the passive WS with 4001.
    let close_code = ws.wait_close(Duration::from_secs(5)).await;
    assert_eq!(
        close_code,
        Some(4001),
        "out-of-band SQLite revocation must terminate passive WS with 4001"
    );

    // The fresh check should also have evicted the session from AuthCache.
    let (status, _) = http_request(addr, "GET", "/api/providers", Some(&token), None).await;
    assert_eq!(status, 401, "revoked bearer must fail HTTP with 401");

    server.abort();
    let _ = server.await;
}
