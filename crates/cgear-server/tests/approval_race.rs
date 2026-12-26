use std::collections::{BTreeMap, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use cgear_contracts::{
    AuthScope, CommandId, CommandReceiptStatus, EnvironmentId, IsoDateTime, ProviderAdapter,
    ProviderAdapterError, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderStartTurnInput, ProviderSteerTurnInput, RequestId,
    RuntimeMode, RuntimeRequestKind, SessionId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService,
};
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter, pi_capabilities};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::{AppState, start_server};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Barrier;
use tokio::sync::mpsc::UnboundedSender;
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

fn write_fake_pi_approval_script(dir: &Path) -> PathBuf {
    let script_path = dir.join("fake-pi-approval");
    let script = r#"#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.2.3\n");
  process.exit(0);
}
const approvalLog = process.env.CGEAR_APPROVAL_LOG;
function appendLog(entry) {
  if (!approvalLog) return;
  fs.appendFileSync(approvalLog, JSON.stringify(entry) + "\n");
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
    appendLog({
      id: msg.id ?? null,
      confirmed: msg.confirmed ?? null,
      cancelled: msg.cancelled ?? null,
      ts: Date.now(),
      raw: msg,
    });
    if (activeTurn) {
      send({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 1,
          delta: `resolved:${msg.id}:${String(msg.confirmed)}`,
        },
      });
      activeTurn = false;
      send({ type: "agent_end" });
    }
    return;
  }
  if (type === "prompt") {
    send({ id, type: "response", command: "prompt", success: true, data: {} });
    const text = String(msg.message ?? "");
    activeTurn = true;
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant" } });
    if (text.startsWith("OPEN_APPROVAL:")) {
      const nativeId = text.slice("OPEN_APPROVAL:".length).trim();
      send({
        type: "extension_ui_request",
        method: "confirm",
        id: nativeId,
        title: "Allow shell?",
        message: `Run echo ok (${nativeId})`,
      });
      return;
    }
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "ok" },
    });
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

struct FailingRespondAdapter {
    instance_id: ProviderInstanceId,
    events: tokio::sync::Mutex<Option<UnboundedSender<ProviderEvent>>>,
    respond_calls: Arc<AtomicUsize>,
    next_native_id: String,
    fail_remaining: AtomicUsize,
    error_message: String,
    gate: Option<(Arc<tokio::sync::Barrier>, Arc<tokio::sync::Barrier>)>,
}

impl FailingRespondAdapter {
    fn new(
        instance_id: ProviderInstanceId,
        respond_calls: Arc<AtomicUsize>,
        next_native_id: &str,
    ) -> Self {
        Self {
            instance_id,
            events: tokio::sync::Mutex::new(None),
            respond_calls,
            next_native_id: next_native_id.to_owned(),
            fail_remaining: AtomicUsize::new(usize::MAX),
            error_message: "simulated provider transport error".to_owned(),
            gate: None,
        }
    }

    fn with_fail_count(mut self, count: usize) -> Self {
        self.fail_remaining = AtomicUsize::new(count);
        self
    }

    fn with_error_message(mut self, message: &str) -> Self {
        self.error_message = message.to_owned();
        self
    }

    fn with_gate(
        mut self,
        entered: Arc<tokio::sync::Barrier>,
        release: Arc<tokio::sync::Barrier>,
    ) -> Self {
        self.gate = Some((entered, release));
        self
    }

    async fn emit_turn_failed(&self, thread_id: &str, run_id: &str, message: &str) {
        let tx = self
            .events
            .lock()
            .await
            .clone()
            .expect("active event sink");
        let _ = tx.send(ProviderEvent::TurnFailed {
            thread_id: cgear_contracts::ThreadId::new(thread_id),
            run_id: cgear_contracts::RunId::new(run_id),
            native_turn_id: Some("turn-fail-1".to_owned()),
            message: message.to_owned(),
            code: Some("adapter_crash".to_owned()),
            retryable: false,
            failed_at: IsoDateTime::now(),
        });
    }
}

#[async_trait]
impl ProviderAdapter for FailingRespondAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        pi_capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "gpt-4o".to_owned(),
            label: Some("GPT 4o".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        *self.events.lock().await = Some(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created(format!("failing-native-{}", input.session_id)))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let tx = self
            .events
            .lock()
            .await
            .clone()
            .ok_or_else(|| ProviderAdapterError::SessionClosed("no event sink".to_owned()))?;
        let now = IsoDateTime::now();
        let _ = tx.send(ProviderEvent::TurnStarted {
            thread_id: input.thread_id.clone(),
            run_id: input.run_id.clone(),
            native_turn_id: Some("turn-fail-1".to_owned()),
            started_at: now.clone(),
        });
        let _ = tx.send(ProviderEvent::RuntimeRequestOpened {
            thread_id: input.thread_id,
            run_id: input.run_id,
            request_id: RequestId::generate(),
            native_request_id: Some(self.next_native_id.clone()),
            kind: RuntimeRequestKind::Command,
            prompt: Some("Simulated approval requiring delivery failure".to_owned()),
            reason: None,
            tool_name: Some("shell".to_owned()),
            input: None,
            questions: Vec::new(),
            created_at: now,
        });
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Err(ProviderAdapterError::SteerUnsupported(
            "not implemented in failing test adapter".to_owned(),
        ))
    }

    async fn interrupt_turn(
        &self,
        _input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }

    async fn respond_to_request(
        &self,
        _input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        self.respond_calls.fetch_add(1, Ordering::SeqCst);
        if let Some((ref entered, ref release)) = self.gate {
            entered.wait().await;
            release.wait().await;
        }
        let mut current = self.fail_remaining.load(Ordering::SeqCst);
        while current > 0 {
            match self.fail_remaining.compare_exchange(
                current,
                current - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => {
                    return Err(ProviderAdapterError::RequestResponseFailed(
                        self.error_message.clone(),
                    ));
                }
                Err(actual) => current = actual,
            }
        }
        Ok(())
    }

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        *self.events.lock().await = None;
        Ok(())
    }
}

async fn http_request_with_headers(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    for (k, v) in extra_headers {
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

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, String) {
    http_request_with_headers(addr, method, path, bearer, &[], body).await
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
                "timed out waiting for matching websocket frame; pending={:?}",
                self.pending
            );
            let next = tokio::time::timeout(remaining, self.stream.next())
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "timed out waiting for websocket frame; pending={:?}",
                        self.pending
                    )
                });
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

    async fn collect_for(&mut self, duration: Duration) -> Vec<Value> {
        let mut frames = Vec::new();
        while let Some(v) = self.pending.pop_front() {
            frames.push(v);
        }
        let deadline = tokio::time::Instant::now() + duration;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, self.stream.next()).await {
                Err(_) => break,
                Ok(None) | Ok(Some(Err(_))) | Ok(Some(Ok(Message::Close(_)))) => break,
                Ok(Some(Ok(Message::Text(text)))) => {
                    let value: Value =
                        serde_json::from_str(text.as_str()).expect("parse ws server frame");
                    frames.push(value);
                }
                Ok(Some(Ok(_))) => continue,
            }
        }
        frames
    }

    async fn close(mut self) {
        let _ = self.stream.send(Message::Close(None)).await;
        let _ = self.stream.close(None).await;
    }
}

#[derive(Clone)]
struct SyntheticClient {
    addr: SocketAddr,
    session_id: SessionId,
    token: String,
}

impl SyntheticClient {
    async fn dispatch_http(
        &self,
        command: &Value,
        extra_headers: &[(&str, &str)],
    ) -> (u16, Value) {
        let (status, body) = http_request_with_headers(
            self.addr,
            "POST",
            "/api/rpc/dispatch",
            Some(&self.token),
            extra_headers,
            Some(command),
        )
        .await;
        let json: Value = serde_json::from_str(&body)
            .unwrap_or_else(|e| panic!("invalid JSON from /api/rpc/dispatch ({status}): {body}: {e}"));
        (status, json)
    }

    async fn get_thread_detail(&self, thread_id: &str) -> Value {
        let (status, body) = http_request(
            self.addr,
            "GET",
            &format!("/api/threads/{thread_id}"),
            Some(&self.token),
            None,
        )
        .await;
        assert_eq!(status, 200, "GET /api/threads/{thread_id} failed: {body}");
        serde_json::from_str(&body).expect("thread detail json")
    }

    async fn mint_ws_ticket(&self) -> String {
        let (status, body) =
            http_request(self.addr, "POST", "/api/ws-ticket", Some(&self.token), None).await;
        assert_eq!(status, 200, "POST /api/ws-ticket failed: {body}");
        let v: Value = serde_json::from_str(&body).expect("ws ticket json");
        v["ticket"].as_str().expect("ticket string").to_owned()
    }

    async fn connect_ws(&self) -> WsClient {
        WsClient::connect_bearer(self.addr, &self.token)
            .await
            .expect("connect bearer ws")
    }

    async fn connect_ws_ticket(&self) -> WsClient {
        let ticket = self.mint_ws_ticket().await;
        WsClient::connect_ticket(self.addr, &ticket)
            .await
            .expect("connect ticket ws")
    }
}

struct TestHarness {
    _dir: TempDir,
    project_dir: PathBuf,
    approval_log: PathBuf,
    addr: SocketAddr,
    env_id: EnvironmentId,
    orchestrator: Orchestrator,
    worker: EffectWorker,
    server: JoinHandle<()>,
}

impl TestHarness {
    async fn start(host_max_runtime_mode: RuntimeMode) -> Self {
        Self::start_with_extra_provider(host_max_runtime_mode, None).await
    }

    async fn start_with_extra_provider(
        host_max_runtime_mode: RuntimeMode,
        extra: Option<(Arc<dyn ProviderAdapter>, &'static str)>,
    ) -> Self {
        let dir = TempDir::new("cgear-approval-race");
        let data_dir = dir.path().join("data");
        let project_dir = dir.path().join("workspace");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&project_dir).expect("create project dir");
        let fake_pi = write_fake_pi_approval_script(dir.path());
        let approval_log = dir.path().join("approval-responses.jsonl");

        let db = Database::open(&data_dir.join("cgear.db")).expect("open temp db");
        let orchestrator = Orchestrator::new(
            db,
            OrchestratorConfig {
                host_max_runtime_mode,
                display_name: "Approval Race Env".to_owned(),
                ..Default::default()
            },
        );
        let meta = orchestrator
            .get_or_init_environment_meta()
            .expect("init env meta");
        ProviderRuntimeRecoveryService::recover_on_startup(&orchestrator)
            .await
            .expect("startup recovery");

        let pi_instance = ProviderInstanceId::new("pi");
        let adapter = Arc::new(PiProviderAdapter::new(
            PiAdapterConfig::new(pi_instance)
                .with_binary_path(fake_pi.to_string_lossy().into_owned())
                .with_extension_cache_dir(dir.path().join("pi-ext"))
                .with_env(BTreeMap::from([(
                    "CGEAR_APPROVAL_LOG".to_owned(),
                    approval_log.to_string_lossy().into_owned(),
                )])),
        ));
        let registry = ProviderRegistry::new();
        registry.register(adapter, "Pi", true);
        if let Some((extra_adapter, label)) = extra {
            registry.register(extra_adapter, label, true);
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("listener local_addr");
        let state = AppState::new_with_worktrees_root(
            orchestrator.clone(),
            registry.clone(),
            addr,
            dir.path().join("worktrees"),
        );
        let worker = EffectWorker::start(orchestrator.clone(), registry);
        let server = tokio::spawn(async move {
            let _ = start_server(listener, state).await;
        });

        Self {
            _dir: dir,
            project_dir,
            approval_log,
            addr,
            env_id: meta.environment_id,
            orchestrator,
            worker,
            server,
        }
    }

    async fn pair_client(
        &self,
        label: &str,
        scopes: Vec<AuthScope>,
        max_runtime_mode: RuntimeMode,
    ) -> SyntheticClient {
        let invite = {
            let mut db = self.orchestrator.db().lock().expect("db lock");
            create_invite(&mut db, Some(label.to_owned()), scopes, max_runtime_mode, 600)
                .expect("create invite")
        };
        let body = json!({
            "code": invite.code,
            "deviceLabel": label,
            "deviceOs": "linux",
            "deviceType": "desktop"
        });
        let (status, resp_body) =
            http_request(self.addr, "POST", "/api/pairing/exchange", None, Some(&body)).await;
        assert_eq!(status, 200, "pairing exchange failed for {label}: {resp_body}");
        let resp: Value = serde_json::from_str(&resp_body).expect("pairing exchange json");
        SyntheticClient {
            addr: self.addr,
            session_id: SessionId::new(resp["sessionId"].as_str().expect("sessionId")),
            token: resp["accessToken"].as_str().expect("accessToken").to_owned(),
        }
    }

    async fn create_project_and_thread(
        &self,
        client: &SyntheticClient,
        provider_instance_id: &str,
        project_id: &str,
        thread_id: &str,
        runtime_mode: &str,
    ) {
        let (status, receipt) = client
            .dispatch_http(
                &json!({
                    "type": "projectCreate",
                    "commandId": format!("cmd-proj-{project_id}"),
                    "projectId": project_id,
                    "title": format!("Project {project_id}"),
                    "workspaceRoot": self.project_dir.to_string_lossy(),
                }),
                &[],
            )
            .await;
        assert_eq!(status, 200, "projectCreate failed: {receipt}");
        assert_eq!(receipt["status"], "accepted", "projectCreate rejected: {receipt}");

        let (status, receipt) = client
            .dispatch_http(
                &json!({
                    "type": "threadCreate",
                    "commandId": format!("cmd-thread-{thread_id}"),
                    "threadId": thread_id,
                    "projectId": project_id,
                    "title": format!("Thread {thread_id}"),
                    "modelSelection": {
                        "instanceId": provider_instance_id,
                        "model": "openai/gpt-4o",
                        "options": []
                    },
                    "runtimeMode": runtime_mode,
                    "interactionMode": "default",
                    "createdBy": "user",
                    "creationSource": "client"
                }),
                &[],
            )
            .await;
        assert_eq!(status, 200, "threadCreate failed: {receipt}");
        assert_eq!(receipt["status"], "accepted", "threadCreate rejected: {receipt}");
    }

    async fn trigger_approval(
        &self,
        client: &SyntheticClient,
        thread_id: &str,
        native_id: &str,
    ) -> Value {
        let (status, receipt) = client
            .dispatch_http(
                &json!({
                    "type": "runSendMessage",
                    "commandId": format!("cmd-run-{native_id}"),
                    "threadId": thread_id,
                    "runId": format!("run-{native_id}"),
                    "text": format!("OPEN_APPROVAL:{native_id}"),
                    "createdBy": "user",
                    "creationSource": "client",
                    "queueIfRunning": false,
                    "attachments": []
                }),
                &[],
            )
            .await;
        assert_eq!(status, 200, "runSendMessage failed: {receipt}");
        assert_eq!(receipt["status"], "accepted", "runSendMessage rejected: {receipt}");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let detail = client.get_thread_detail(thread_id).await;
            if let Some(pending) = detail["pendingRequests"]
                .as_array()
                .and_then(|arr| {
                    arr.iter().find(|r| {
                        r["nativeRequestId"].as_str() == Some(native_id)
                            && r["status"].as_str() == Some("pending")
                    })
                })
                .cloned()
            {
                return pending;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for pending approval {native_id}; detail={detail}"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn read_approval_log(&self) -> Vec<Value> {
        let Ok(text) = std::fs::read_to_string(&self.approval_log) else {
            return Vec::new();
        };
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str::<Value>(line).expect("parse approval log line"))
            .collect()
    }

    async fn wait_for_approval_log_for(&self, native_id: &str, expected: usize) -> Vec<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let entries: Vec<Value> = self
                .read_approval_log()
                .into_iter()
                .filter(|v| v["id"].as_str() == Some(native_id))
                .collect();
            if entries.len() >= expected {
                return entries;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {expected} approval log entries for {native_id}; got {entries:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn approval_log_for(&self, native_id: &str) -> Vec<Value> {
        self.read_approval_log()
            .into_iter()
            .filter(|v| v["id"].as_str() == Some(native_id))
            .collect()
    }

    fn outbox_rows_for_request(&self, request_id: &str) -> Vec<(String, String, i64, Option<String>)> {
        let db = self.orchestrator.db().lock().expect("db lock");
        let mut stmt = db
            .connection()
            .prepare(
                "SELECT effect_id, status, attempt_count, last_error
                 FROM effect_outbox
                 WHERE effect_type = 'respondRuntimeRequest' AND payload_json LIKE ?1
                 ORDER BY rowid ASC",
            )
            .expect("prepare outbox query");
        let pattern = format!("%\"{request_id}\"%");
        stmt.query_map([pattern], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .expect("query outbox")
        .map(|r| r.expect("outbox row"))
        .collect()
    }

    fn receipt_row(&self, command_id: &str) -> Option<cgear_contracts::CommandReceipt> {
        let db = self.orchestrator.db().lock().expect("db lock");
        ProjectionStore::get_command_receipt(db.connection(), &CommandId::new(command_id))
            .expect("get_command_receipt")
    }

    async fn wait_for_thread_idle(&self, client: &SyntheticClient, thread_id: &str) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let detail = client.get_thread_detail(thread_id).await;
            if detail["thread"]["status"].as_str() == Some("idle")
                && detail["thread"]["pendingRequestCount"].as_u64() == Some(0)
                // The checkpoint worker can settle between the two clients' reads.
                && detail["checkpoints"].as_array().unwrap().iter().all(|cp| cp["status"] != "pending")
            {
                return detail;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for thread {thread_id} idle; detail={detail}"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    async fn wait_for_outbox_settled(
        &self,
        request_id: &str,
    ) -> Vec<(String, String, i64, Option<String>)> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let rows = self.outbox_rows_for_request(request_id);
            if !rows.is_empty() && rows.iter().all(|(_, st, _, _)| st == "succeeded" || st == "failed")
            {
                return rows;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for outbox row for {request_id}; rows={rows:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn shutdown(self) {
        self.worker.shutdown().await;
        self.server.abort();
    }
}

fn respond_command(
    command_id: &str,
    thread_id: &str,
    request_id: &str,
    decision: &str,
) -> Value {
    json!({
        "type": "runtimeRequestRespond",
        "commandId": command_id,
        "threadId": thread_id,
        "requestId": request_id,
        "decision": decision,
        "answeredBy": "user"
    })
}

fn find_request_item<'a>(detail: &'a Value, request_id: &str) -> &'a Value {
    detail["items"]
        .as_array()
        .expect("items array")
        .iter()
        .find(|item| {
            item["type"].as_str() == Some("runtime_request")
                && item["requestId"].as_str() == Some(request_id)
        })
        .unwrap_or_else(|| panic!("runtimeRequest item {request_id} not found in {detail}"))
}

fn assert_dual_detail_converged(
    detail_a: &Value,
    detail_b: &Value,
    request_id: &str,
    expected_status: &str,
    expected_decision: &str,
) {
    assert_eq!(detail_a, detail_b, "client A and B ThreadDetail diverged");
    assert_eq!(detail_a["thread"]["pendingRequestCount"], 0);
    assert!(
        detail_a["pendingRequests"]
            .as_array()
            .expect("pendingRequests")
            .is_empty(),
        "expected no pending requests: {detail_a}"
    );
    let item = find_request_item(detail_a, request_id);
    assert_eq!(item["status"], expected_status);
    assert_eq!(item["decision"], expected_decision);
    assert!(item["resolvedAt"].is_string());
}

fn decision_to_confirmed(decision: &str) -> bool {
    match decision {
        "accept" | "acceptForSession" | "acceptAlways" => true,
        "decline" | "cancel" => false,
        other => panic!("unexpected decision {other}"),
    }
}

fn decision_to_status(decision: &str) -> &'static str {
    match decision {
        "accept" | "acceptForSession" | "acceptAlways" => "approved",
        "decline" => "denied",
        "cancel" => "cancelled",
        other => panic!("unexpected decision {other}"),
    }
}

#[tokio::test]
async fn concurrent_ws_approval_from_two_clients_executes_once_and_converges() {
    let h = TestHarness::start(RuntimeMode::Auto).await;
    let client_a = h
        .pair_client("device-a", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_b = h
        .pair_client("device-b", default_scopes(), RuntimeMode::Auto)
        .await;

    let project_id = "proj-ws-race";
    let thread_id = "thread-ws-race";
    let native_id = "native-req-ws-race-1";
    h.create_project_and_thread(&client_a, "pi", project_id, thread_id, "approval-required")
        .await;

    let mut ws_a = client_a.connect_ws().await;
    let mut ws_b = client_b.connect_ws().await;
    for ws in [&mut ws_a, &mut ws_b] {
        ws.send(json!({ "type": "subscribeShell" })).await;
        ws.send(json!({ "type": "subscribeThread", "threadId": thread_id }))
            .await;
        let _ = ws
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "threadEvent" && f["message"]["type"] == "snapshot"
            })
            .await;
    }

    let pending = h.trigger_approval(&client_a, thread_id, native_id).await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    // Wait until both clients independently observe the pending request on WS.
    for ws in [&mut ws_a, &mut ws_b] {
        let req_id = request_id.clone();
        let frame = ws
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "threadEvent"
                    && f["message"]["type"] == "requestUpdated"
                    && f["message"]["request"]["id"].as_str() == Some(req_id.as_str())
                    && f["message"]["request"]["status"].as_str() == Some("pending")
            })
            .await;
        assert_eq!(frame["message"]["request"]["nativeRequestId"], native_id);
    }

    let barrier = Arc::new(Barrier::new(2));
    let cmd_a = respond_command("cmd-ws-race-a", thread_id, &request_id, "accept");
    let cmd_b = respond_command("cmd-ws-race-b", thread_id, &request_id, "decline");

    let b_a = Arc::clone(&barrier);
    let b_b = Arc::clone(&barrier);
    let task_a = tokio::spawn(async move {
        b_a.wait().await;
        ws_a.send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-req-a",
            "command": cmd_a,
        }))
        .await;
        let result = ws_a
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "commandResult" && f["requestId"] == "ws-req-a"
            })
            .await;
        (ws_a, result)
    });
    let task_b = tokio::spawn(async move {
        b_b.wait().await;
        ws_b.send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-req-b",
            "command": cmd_b,
        }))
        .await;
        let result = ws_b
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "commandResult" && f["requestId"] == "ws-req-b"
            })
            .await;
        (ws_b, result)
    });

    let (join_a, join_b) = tokio::join!(task_a, task_b);
    let (mut ws_a, res_a) = join_a.expect("task_a panicked");
    let (mut ws_b, res_b) = join_b.expect("task_b panicked");
    let res_a = res_a["receipt"].clone();
    let res_b = res_b["receipt"].clone();

    let accepted: Vec<(&str, &Value, &str)> = [
        ("cmd-ws-race-a", &res_a, "accept"),
        ("cmd-ws-race-b", &res_b, "decline"),
    ]
    .into_iter()
    .filter(|(_, r, _)| r["status"] == "accepted")
    .collect();
    let rejected: Vec<(&str, &Value, &str)> = [
        ("cmd-ws-race-a", &res_a, "accept"),
        ("cmd-ws-race-b", &res_b, "decline"),
    ]
    .into_iter()
    .filter(|(_, r, _)| r["status"] == "rejected")
    .collect();

    assert_eq!(accepted.len(), 1, "expected exactly 1 accepted receipt: a={res_a}, b={res_b}");
    assert_eq!(rejected.len(), 1, "expected exactly 1 rejected receipt: a={res_a}, b={res_b}");

    let (win_cmd, win_receipt, win_decision) = accepted[0];
    let (lose_cmd, lose_receipt, _) = rejected[0];
    assert!(
        lose_receipt["error"]
            .as_str()
            .is_some_and(|e| e.contains("already resolved")),
        "unexpected loser error: {lose_receipt}"
    );

    // Persisted command_receipts must match both inline WS receipts.
    let win_db = h.receipt_row(win_cmd).expect("winner receipt row");
    assert_eq!(win_db.status, CommandReceiptStatus::Accepted);
    assert_eq!(win_db.result_sequence, win_receipt["resultSequence"].as_u64().unwrap());
    let lose_db = h.receipt_row(lose_cmd).expect("loser receipt row");
    assert_eq!(lose_db.status, CommandReceiptStatus::Rejected);
    assert_eq!(lose_db.error.as_deref(), lose_receipt["error"].as_str());

    // Both clients observe the exact same resolved RequestUpdated event on WS.
    let expected_status = decision_to_status(win_decision);
    let mut resolved_frames = Vec::new();
    for ws in [&mut ws_a, &mut ws_b] {
        let req_id = request_id.clone();
        let frame = ws
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "threadEvent"
                    && f["message"]["type"] == "requestUpdated"
                    && f["message"]["request"]["id"].as_str() == Some(req_id.as_str())
                    && f["message"]["request"]["status"].as_str() != Some("pending")
            })
            .await;
        assert_eq!(frame["message"]["request"]["status"], expected_status);
        assert_eq!(frame["message"]["request"]["decision"], win_decision);
        assert_eq!(frame["message"]["request"]["answeredBy"], "user");
        resolved_frames.push(frame["message"].clone());
    }
    assert_eq!(
        resolved_frames[0], resolved_frames[1],
        "clients observed different resolved requestUpdated events"
    );

    // Provider receives exactly one reply matching the winner's decision.
    let logged = h.wait_for_approval_log_for(native_id, 1).await;
    assert_eq!(logged.len(), 1, "provider received duplicate replies: {logged:?}");
    assert_eq!(logged[0]["confirmed"], decision_to_confirmed(win_decision));

    // Wait briefly to ensure no delayed duplicate delivery arrives.
    let detail_a = h.wait_for_thread_idle(&client_a, thread_id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let logged_after = h.approval_log_for(native_id);
    assert_eq!(logged_after.len(), 1, "delayed duplicate reply reached provider: {logged_after:?}");

    // Exactly one outbox row, succeeded on attempt 1.
    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1, "expected 1 outbox row, got {outbox:?}");
    assert_eq!(outbox[0].1, "succeeded");
    assert_eq!(outbox[0].2, 1);

    let detail_b = client_b.get_thread_detail(thread_id).await;
    assert_dual_detail_converged(&detail_a, &detail_b, &request_id, expected_status, win_decision);

    ws_a.close().await;
    ws_b.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn concurrent_http_approval_and_resends_preserve_receipts_and_single_delivery() {
    let h = TestHarness::start(RuntimeMode::Auto).await;
    let client_a = h
        .pair_client("http-a", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_b = h
        .pair_client("http-b", default_scopes(), RuntimeMode::Auto)
        .await;

    let project_id = "proj-http-race";
    let thread_id = "thread-http-race";
    let native_id = "native-req-http-race-2";
    h.create_project_and_thread(&client_a, "pi", project_id, thread_id, "approval-required")
        .await;
    let pending = h.trigger_approval(&client_a, thread_id, native_id).await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    let barrier = Arc::new(Barrier::new(2));
    let c_a = client_a.clone();
    let c_b = client_b.clone();
    let b_a = Arc::clone(&barrier);
    let b_b = Arc::clone(&barrier);
    let req_a = request_id.clone();
    let req_b = request_id.clone();

    let task_a = tokio::spawn(async move {
        b_a.wait().await;
        c_a.dispatch_http(
            &respond_command("cmd-http-race-a", thread_id, &req_a, "accept"),
            &[],
        )
        .await
    });
    let task_b = tokio::spawn(async move {
        b_b.wait().await;
        c_b.dispatch_http(
            &respond_command("cmd-http-race-b", thread_id, &req_b, "decline"),
            &[],
        )
        .await
    });

    let (join_a, join_b) = tokio::join!(task_a, task_b);
    let (status_a, res_a) = join_a.expect("task_a panicked");
    let (status_b, res_b) = join_b.expect("task_b panicked");
    assert_eq!(status_a, 200);
    assert_eq!(status_b, 200);

    let outcomes = [
        ("cmd-http-race-a", &res_a, "accept", &client_a),
        ("cmd-http-race-b", &res_b, "decline", &client_b),
    ];
    let accepted: Vec<_> = outcomes.iter().filter(|x| x.1["status"] == "accepted").collect();
    let rejected: Vec<_> = outcomes.iter().filter(|x| x.1["status"] == "rejected").collect();
    assert_eq!(accepted.len(), 1, "expected 1 accepted: a={res_a}, b={res_b}");
    assert_eq!(rejected.len(), 1, "expected 1 rejected: a={res_a}, b={res_b}");

    let (win_cmd, win_receipt, win_decision, win_client) = *accepted[0];
    let (lose_cmd, lose_receipt, lose_decision, lose_client) = *rejected[0];

    // 1) Resend winning commandId over HTTP (same payload) -> exact cached receipt.
    let (st, replay_http) = win_client
        .dispatch_http(
            &respond_command(win_cmd, thread_id, &request_id, win_decision),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        replay_http, *win_receipt,
        "HTTP resend of winning commandId must return identical receipt"
    );

    // 2) Resend winning commandId over WS with opposite decision -> still cached Accepted receipt.
    let mut ws_win = win_client.connect_ws().await;
    ws_win
        .send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-replay-win",
            "command": respond_command(win_cmd, thread_id, &request_id, lose_decision),
        }))
        .await;
    let replay_ws = ws_win
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "commandResult" && f["requestId"] == "ws-replay-win"
        })
        .await;
    assert_eq!(
        replay_ws["receipt"], *win_receipt,
        "WS resend of winning commandId (even with opposite decision) must return original receipt"
    );

    // 3) Resend losing commandId over HTTP and WS -> exact cached Rejected receipt.
    let (st, lose_replay_http) = lose_client
        .dispatch_http(
            &respond_command(lose_cmd, thread_id, &request_id, lose_decision),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(lose_replay_http, *lose_receipt);

    let mut ws_lose = lose_client.connect_ws().await;
    ws_lose
        .send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-replay-lose",
            "command": respond_command(lose_cmd, thread_id, &request_id, lose_decision),
        }))
        .await;
    let lose_replay_ws = ws_lose
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "commandResult" && f["requestId"] == "ws-replay-lose"
        })
        .await;
    assert_eq!(lose_replay_ws["receipt"], *lose_receipt);

    // 4) Brand-new commandIds from both clients for the resolved request -> both rejected.
    for (idx, (client, decision)) in [(&client_a, "decline"), (&client_b, "accept")]
        .into_iter()
        .enumerate()
    {
        let (st, fresh_rej) = client
            .dispatch_http(
                &respond_command(
                    &format!("cmd-http-fresh-after-{idx}"),
                    thread_id,
                    &request_id,
                    decision,
                ),
                &[],
            )
            .await;
        assert_eq!(st, 200);
        assert_eq!(fresh_rej["status"], "rejected");
        assert!(
            fresh_rej["error"]
                .as_str()
                .is_some_and(|e| e.contains("already resolved")),
            "expected already resolved, got {fresh_rej}"
        );
    }

    let logged = h.wait_for_approval_log_for(native_id, 1).await;
    let detail_a = h.wait_for_thread_idle(&client_a, thread_id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let logged_after = h.approval_log_for(native_id);
    assert_eq!(logged.len(), 1);
    assert_eq!(logged_after.len(), 1, "resends triggered extra provider replies: {logged_after:?}");
    assert_eq!(
        logged_after[0]["confirmed"],
        decision_to_confirmed(win_decision)
    );

    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "succeeded");
    assert_eq!(outbox[0].2, 1);

    let detail_b = client_b.get_thread_detail(thread_id).await;
    assert_dual_detail_converged(
        &detail_a,
        &detail_b,
        &request_id,
        decision_to_status(win_decision),
        win_decision,
    );

    ws_win.close().await;
    ws_lose.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn disconnect_reconnect_replay_and_stale_retry_converge_single_delivery() {
    let h = TestHarness::start(RuntimeMode::Auto).await;
    let client_a = h
        .pair_client("recon-a", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_b = h
        .pair_client("recon-b", default_scopes(), RuntimeMode::Auto)
        .await;

    let project_id = "proj-reconnect";
    let thread_id = "thread-reconnect";
    let native_id = "native-req-reconnect-3";
    h.create_project_and_thread(&client_a, "pi", project_id, thread_id, "approval-required")
        .await;

    let mut ws_a = client_a.connect_ws_ticket().await;
    let mut ws_b = client_b.connect_ws_ticket().await;
    for ws in [&mut ws_a, &mut ws_b] {
        ws.send(json!({ "type": "subscribeThread", "threadId": thread_id }))
            .await;
        let _ = ws
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "threadEvent" && f["message"]["type"] == "snapshot"
            })
            .await;
    }

    let pending = h.trigger_approval(&client_a, thread_id, native_id).await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    // Both clients observe pending request and record its seq.
    let pending_a = ws_a
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "threadEvent"
                && f["message"]["type"] == "requestUpdated"
                && f["message"]["request"]["id"].as_str() == Some(request_id.as_str())
                && f["message"]["request"]["status"] == "pending"
        })
        .await;
    let pending_b = ws_b
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "threadEvent"
                && f["message"]["type"] == "requestUpdated"
                && f["message"]["request"]["id"].as_str() == Some(request_id.as_str())
                && f["message"]["request"]["status"] == "pending"
        })
        .await;
    let pending_seq = pending_b["message"]["seq"].as_u64().expect("pending seq");
    assert_eq!(pending_a["message"]["seq"].as_u64(), Some(pending_seq));

    // Client B disconnects before approval happens.
    ws_b.close().await;

    // Client A approves and immediately disconnects (simulating lost ack / post-send drop).
    let win_cmd = "cmd-offline-approve-a";
    ws_a.send(json!({
        "type": "dispatchCommand",
        "requestId": "ws-offline-send",
        "command": respond_command(win_cmd, thread_id, &request_id, "accept"),
    }))
    .await;
    let win_result = ws_a
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "commandResult" && f["requestId"] == "ws-offline-send"
        })
        .await;
    let win_receipt = win_result["receipt"].clone();
    assert_eq!(win_receipt["status"], "accepted", "expected accepted: {win_receipt}");
    ws_a.close().await;

    // Wait for provider reply and turn settlement while both clients are disconnected.
    let logged = h.wait_for_approval_log_for(native_id, 1).await;
    assert_eq!(logged.len(), 1);
    assert_eq!(logged[0]["confirmed"], true);
    let settled_detail = h.wait_for_thread_idle(&client_a, thread_id).await;
    let latest_seq = settled_detail["seq"].as_u64().expect("settled seq");
    assert!(latest_seq > pending_seq);

    // Client B reconnects with fresh ticket and replays from `pending_seq`.
    let mut ws_b2 = client_b.connect_ws_ticket().await;
    ws_b2
        .send(json!({
            "type": "subscribeThread",
            "threadId": thread_id,
            "afterSeq": pending_seq,
        }))
        .await;
    // Wait for `synchronized` so we inspect every replayed frame in exact arrival order.
    let mut replay_b_frames = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for replay synchronized frame");
        let next = tokio::time::timeout(remaining, ws_b2.stream.next())
            .await
            .expect("timed out waiting for replay frame");
        match next {
            Some(Ok(Message::Text(text))) => {
                let value: Value = serde_json::from_str(text.as_str()).expect("parse ws frame");
                let is_sync =
                    value["type"] == "threadEvent" && value["message"]["type"] == "synchronized";
                replay_b_frames.push(value);
                if is_sync {
                    break;
                }
            }
            other => panic!("unexpected ws frame during replay: {other:?}"),
        }
    }

    let mut seen_event_seqs: Vec<u64> = Vec::new();
    let mut replay_b_req: Option<Value> = None;
    let mut saw_resolved_thread = false;
    for f in &replay_b_frames {
        if f["type"] != "threadEvent" {
            continue;
        }
        let msg = &f["message"];
        match msg["type"].as_str() {
            Some("synchronized") => {
                assert_eq!(msg["seq"].as_u64(), Some(latest_seq));
            }
            Some("textDelta") => {}
            _ => {
                let seq = msg["seq"].as_u64().expect("replayed event seq");
                assert!(seq > pending_seq, "replayed frame seq <= pending_seq: {f}");
                seen_event_seqs.push(seq);
                if msg["type"] == "requestUpdated"
                    && msg["request"]["id"].as_str() == Some(request_id.as_str())
                {
                    replay_b_req = Some(msg.clone());
                }
                if msg["type"] == "threadUpdated"
                    && msg["thread"]["status"] == "idle"
                    && msg["thread"]["pendingRequestCount"] == 0
                {
                    saw_resolved_thread = true;
                }
            }
        }
    }
    let replay_b_req = replay_b_req.expect("replayed requestUpdated missing");
    assert_eq!(replay_b_req["request"]["status"], "approved");
    assert_eq!(replay_b_req["request"]["decision"], "accept");
    assert!(saw_resolved_thread, "replayed idle threadUpdated missing: {replay_b_frames:?}");
    let mut sorted = seen_event_seqs.clone();
    sorted.sort_unstable();
    assert_eq!(
        seen_event_seqs, sorted,
        "replayed event sequences out of order: {seen_event_seqs:?}"
    );
    let mut deduped = seen_event_seqs.clone();
    deduped.dedup();
    assert_eq!(
        seen_event_seqs, deduped,
        "replayed event sequences contained duplicates: {seen_event_seqs:?}"
    );

    // Client B tries a stale approval with a brand-new commandId after reconnect -> rejected.
    ws_b2
        .send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-b-stale-new",
            "command": respond_command("cmd-b-stale-after-reconnect", thread_id, &request_id, "decline"),
        }))
        .await;
    let stale_res = ws_b2
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "commandResult" && f["requestId"] == "ws-b-stale-new"
        })
        .await;
    assert_eq!(stale_res["receipt"]["status"], "rejected");
    assert!(
        stale_res["receipt"]["error"]
            .as_str()
            .is_some_and(|e| e.contains("already resolved")),
        "unexpected stale error: {stale_res}"
    );

    // Client A reconnects with fresh ticket and replays from `pending_seq`, then retries `win_cmd`.
    let mut ws_a2 = client_a.connect_ws_ticket().await;
    ws_a2
        .send(json!({
            "type": "subscribeThread",
            "threadId": thread_id,
            "afterSeq": pending_seq,
        }))
        .await;
    let replay_a_req = ws_a2
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "threadEvent"
                && f["message"]["type"] == "requestUpdated"
                && f["message"]["request"]["id"].as_str() == Some(request_id.as_str())
        })
        .await;
    assert_eq!(replay_a_req["message"], replay_b_req);

    ws_a2
        .send(json!({
            "type": "dispatchCommand",
            "requestId": "ws-a-retry-same",
            "command": respond_command(win_cmd, thread_id, &request_id, "accept"),
        }))
        .await;
    let retry_res = ws_a2
        .wait_for(Duration::from_secs(5), |f| {
            f["type"] == "commandResult" && f["requestId"] == "ws-a-retry-same"
        })
        .await;
    assert_eq!(
        retry_res["receipt"], win_receipt,
        "retry of original commandId after reconnect must return original receipt"
    );

    // Subscribing with up-to-date `afterSeq: latest_seq` emits no duplicate snapshot or event.
    let mut ws_b3 = client_b.connect_ws_ticket().await;
    ws_b3
        .send(json!({
            "type": "subscribeThread",
            "threadId": thread_id,
            "afterSeq": latest_seq,
        }))
        .await;
    let quiet_frames = ws_b3.collect_for(Duration::from_millis(200)).await;
    let unexpected: Vec<_> = quiet_frames
        .iter()
        .filter(|f| {
            f["type"] == "threadEvent" && f["message"]["type"] != "synchronized"
        })
        .collect();
    assert!(
        unexpected.is_empty(),
        "up-to-date afterSeq={latest_seq} unexpectedly replayed frames: {unexpected:?}"
    );

    // Verify single delivery and full dual-client convergence.
    let logged_after = h.approval_log_for(native_id);
    assert_eq!(logged_after.len(), 1, "provider got extra replies: {logged_after:?}");
    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "succeeded");
    assert_eq!(outbox[0].2, 1);

    let detail_a = client_a.get_thread_detail(thread_id).await;
    let detail_b = client_b.get_thread_detail(thread_id).await;
    assert_dual_detail_converged(&detail_a, &detail_b, &request_id, "approved", "accept");

    ws_a2.close().await;
    ws_b2.close().await;
    ws_b3.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn scope_revocation_and_fenced_origin_during_approval_race() {
    let h = TestHarness::start(RuntimeMode::Auto).await;
    let client_a = h
        .pair_client("auth-admin", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_ro = h
        .pair_client("auth-readonly", vec![AuthScope::OrchestrationRead], RuntimeMode::Auto)
        .await;
    let client_revoked = h
        .pair_client("auth-revoked", default_scopes(), RuntimeMode::Auto)
        .await;

    let project_id = "proj-scope-revocation-race";
    let thread_id = "thread-scope-revocation-race";
    let native_id = "native-req-scope-revocation-4";
    h.create_project_and_thread(&client_a, "pi", project_id, thread_id, "approval-required")
        .await;
    let pending = h.trigger_approval(&client_a, thread_id, native_id).await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    // Revoke client_revoked before the race.
    let (revoke_status, revoke_body) = http_request(
        h.addr,
        "DELETE",
        &format!("/api/sessions/{}", client_revoked.session_id),
        Some(&client_a.token),
        None,
    )
    .await;
    assert_eq!(revoke_status, 200, "DELETE session failed: {revoke_body}");

    let mut ws_ro = client_ro.connect_ws().await;
    let barrier = Arc::new(Barrier::new(4));

    let b1 = Arc::clone(&barrier);
    let ro = client_ro.clone();
    let req1 = request_id.clone();
    let t_ro_http = tokio::spawn(async move {
        b1.wait().await;
        ro.dispatch_http(&respond_command("cmd-ro-http", thread_id, &req1, "accept"), &[])
            .await
    });

    let b2 = Arc::clone(&barrier);
    let rev = client_revoked.clone();
    let req2 = request_id.clone();
    let t_rev_http = tokio::spawn(async move {
        b2.wait().await;
        rev.dispatch_http(
            &respond_command("cmd-rev-http", thread_id, &req2, "accept"),
            &[],
        )
        .await
    });

    let b3 = Arc::clone(&barrier);
    let fenced = client_a.clone();
    let req3 = request_id.clone();
    let t_fenced = tokio::spawn(async move {
        b3.wait().await;
        fenced
            .dispatch_http(
                &respond_command("cmd-fenced-mismatch", thread_id, &req3, "accept"),
                &[
                    ("X-CGEAR-Source-Env", "env_other"),
                    ("X-CGEAR-Peer-Link-Id", "link_other"),
                    ("X-CGEAR-Mode-Limit", "approval-required"),
                ],
            )
            .await
    });

    let b4 = Arc::clone(&barrier);
    let req4 = request_id.clone();
    let t_ro_ws = tokio::spawn(async move {
        b4.wait().await;
        ws_ro
            .send(json!({
                "type": "dispatchCommand",
                "requestId": "ws-ro-deny",
                "command": respond_command("cmd-ro-ws", thread_id, &req4, "accept"),
            }))
            .await;
        let err = ws_ro
            .wait_for(Duration::from_secs(5), |f| {
                f["type"] == "error" && f["requestId"] == "ws-ro-deny"
            })
            .await;
        (ws_ro, err)
    });

    let (j_ro_http, j_rev_http, j_fenced, j_ro_ws) =
        tokio::join!(t_ro_http, t_rev_http, t_fenced, t_ro_ws);
    let (ro_st, ro_body) = j_ro_http.expect("ro_http panicked");
    let (rev_st, rev_body) = j_rev_http.expect("rev_http panicked");
    let (fen_st, fen_body) = j_fenced.expect("fenced panicked");
    let (ws_ro, ws_ro_err) = j_ro_ws.expect("ro_ws panicked");

    assert_eq!(ro_st, 403, "read-only HTTP approve must be 403: {ro_body}");
    assert_eq!(ro_body["code"], "forbidden");
    assert_eq!(ws_ro_err["error"]["code"], "forbidden");
    assert_eq!(rev_st, 401, "revoked HTTP approve must be 401: {rev_body}");
    assert_eq!(rev_body["code"], "session_revoked");
    assert_eq!(fen_st, 200);
    assert_eq!(fen_body["status"], "rejected");
    assert!(
        fen_body["error"]
            .as_str()
            .is_some_and(|e| e.contains("fenced link origin")),
        "expected fenced link origin rejection, got {fen_body}"
    );

    // Request must still be pending and provider must have received 0 replies.
    assert_eq!(h.approval_log_for(native_id).len(), 0);
    let still_pending = client_ro.get_thread_detail(thread_id).await;
    assert_eq!(still_pending["thread"]["pendingRequestCount"], 1);

    // Authorized client now declines.
    let (win_st, win_body) = client_a
        .dispatch_http(
            &respond_command("cmd-auth-winner", thread_id, &request_id, "decline"),
            &[],
        )
        .await;
    assert_eq!(win_st, 200);
    assert_eq!(win_body["status"], "accepted");

    let logged = h.wait_for_approval_log_for(native_id, 1).await;
    assert_eq!(logged.len(), 1);
    assert_eq!(logged[0]["confirmed"], false);

    let detail_a = h.wait_for_thread_idle(&client_a, thread_id).await;
    let detail_ro = client_ro.get_thread_detail(thread_id).await;
    assert_dual_detail_converged(&detail_a, &detail_ro, &request_id, "denied", "decline");

    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "succeeded");
    assert_eq!(outbox[0].2, 1);

    ws_ro.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn approval_edge_cases_cross_request_command_id_and_mode_ceiling() {
    let h = TestHarness::start(RuntimeMode::FullAccess).await;
    let client_admin = h
        .pair_client("edge-admin", default_scopes(), RuntimeMode::FullAccess)
        .await;
    let client_low = h
        .pair_client("edge-low", default_scopes(), RuntimeMode::ApprovalRequired)
        .await;

    // 5a: Cross-thread / cross-request command_id reuse (characterizes gap vs upstream Orchestrator.ts:473).
    let thread_1 = "thread-edge-1";
    let thread_2 = "thread-edge-2";
    h.create_project_and_thread(&client_admin, "pi", "proj-edge-1", thread_1, "approval-required")
        .await;
    h.create_project_and_thread(&client_admin, "pi", "proj-edge-2", thread_2, "approval-required")
        .await;

    let req_1 = h
        .trigger_approval(&client_admin, thread_1, "native-edge-1")
        .await;
    let req_1_id = req_1["id"].as_str().unwrap().to_owned();
    let req_2 = h
        .trigger_approval(&client_admin, thread_2, "native-edge-2")
        .await;
    let req_2_id = req_2["id"].as_str().unwrap().to_owned();

    let (st1, receipt_1) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-shared-id", thread_1, &req_1_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st1, 200);
    assert_eq!(receipt_1["status"], "accepted");
    assert_eq!(receipt_1["aggregateId"], thread_1);
    h.wait_for_approval_log_for("native-edge-1", 1).await;

    // 5a: Cross-thread command_id reuse must fail with a conflict error without altering the
    // original receipt or touching thread_2 (aligned with upstream Orchestrator.ts:473 / :19380).
    let (st2, reused_cross) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-shared-id", thread_2, &req_2_id, "decline"),
            &[],
        )
        .await;
    assert_eq!(st2, 409, "cross-thread command_id reuse must fail: {reused_cross}");
    assert_eq!(reused_cross["code"], "command_id_conflict");
    assert_eq!(reused_cross["retryable"], false);
    let cross_msg = reused_cross["message"].as_str().unwrap_or_default();
    assert!(
        cross_msg.contains("cmd-edge-shared-id")
            && cross_msg.contains(thread_1)
            && cross_msg.contains(thread_2),
        "unexpected cross-thread conflict error: {reused_cross}"
    );
    assert_eq!(
        h.approval_log_for("native-edge-2").len(),
        0,
        "thread_2 provider must not receive a reply from the conflicting command_id"
    );
    let detail_2_pending = client_admin.get_thread_detail(thread_2).await;
    assert_eq!(detail_2_pending["thread"]["pendingRequestCount"], 1);

    // Same-thread, same-request retry with original command_id must remain idempotent and return
    // the exact original receipt untouched (even with a different decision payload).
    let (st_retry_1, retry_receipt_1) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-shared-id", thread_1, &req_1_id, "decline"),
            &[],
        )
        .await;
    assert_eq!(st_retry_1, 200);
    assert_eq!(
        retry_receipt_1, receipt_1,
        "same-request retry must return the exact original receipt"
    );

    // 5b: Low-ceiling session (`ApprovalRequired`) sending `acceptAlways` or `acceptForSession`
    // must be rejected without consuming the pending request (aligned with upstream
    // Orchestrator.ts:13639 / C-Gear full-access ceiling policy).
    let (st_low, low_receipt) = client_low
        .dispatch_http(
            &respond_command("cmd-edge-low-accept-always", thread_2, &req_2_id, "acceptAlways"),
            &[],
        )
        .await;
    assert_eq!(st_low, 200);
    assert_eq!(
        low_receipt["status"], "rejected",
        "restricted session acceptAlways must be rejected: {low_receipt}"
    );
    assert!(
        low_receipt["error"]
            .as_str()
            .is_some_and(|e| e.contains("acceptAlways") && e.contains("full-access")),
        "unexpected acceptAlways rejection error: {low_receipt}"
    );
    // Retrying the rejected command_id on the same request returns the exact original rejection receipt.
    let (st_low_retry, low_retry) = client_low
        .dispatch_http(
            &respond_command("cmd-edge-low-accept-always", thread_2, &req_2_id, "acceptAlways"),
            &[],
        )
        .await;
    assert_eq!(st_low_retry, 200);
    assert_eq!(low_retry, low_receipt);

    let (st_low_sess, low_sess_receipt) = client_low
        .dispatch_http(
            &respond_command(
                "cmd-edge-low-accept-session",
                thread_2,
                &req_2_id,
                "acceptForSession",
            ),
            &[],
        )
        .await;
    assert_eq!(st_low_sess, 200);
    assert_eq!(
        low_sess_receipt["status"], "rejected",
        "restricted session acceptForSession must be rejected: {low_sess_receipt}"
    );
    assert!(
        low_sess_receipt["error"]
            .as_str()
            .is_some_and(|e| e.contains("acceptForSession") && e.contains("full-access")),
        "unexpected acceptForSession rejection error: {low_sess_receipt}"
    );
    assert_eq!(h.approval_log_for("native-edge-2").len(), 0);
    assert_eq!(
        client_admin.get_thread_detail(thread_2).await["thread"]["pendingRequestCount"],
        1
    );

    // Full-access admin session can still grant acceptAlways on the pending request.
    let (st_admin_2, receipt_2) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-admin-2", thread_2, &req_2_id, "acceptAlways"),
            &[],
        )
        .await;
    assert_eq!(st_admin_2, 200);
    assert_eq!(receipt_2["status"], "accepted", "admin acceptAlways failed: {receipt_2}");
    let logged_2 = h.wait_for_approval_log_for("native-edge-2", 1).await;
    assert_eq!(logged_2.len(), 1);
    assert_eq!(logged_2[0]["confirmed"], true);

    let detail_2_a = h.wait_for_thread_idle(&client_admin, thread_2).await;
    let detail_2_b = client_low.get_thread_detail(thread_2).await;
    assert_dual_detail_converged(&detail_2_a, &detail_2_b, &req_2_id, "approved", "acceptAlways");

    // 5a-bis: Same-thread, cross-request command_id reuse on an accepted RuntimeRequestRespond
    // must fail with a conflict error without altering the original receipt or answering the new request.
    let req_2b = h
        .trigger_approval(&client_admin, thread_2, "native-edge-2b")
        .await;
    let req_2b_id = req_2b["id"].as_str().unwrap().to_owned();
    let (st_cross_req, cross_req_err) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-admin-2", thread_2, &req_2b_id, "decline"),
            &[],
        )
        .await;
    assert_eq!(
        st_cross_req, 409,
        "same-thread cross-request command_id reuse must fail: {cross_req_err}"
    );
    let cross_req_msg = cross_req_err["message"].as_str().unwrap_or_default();
    assert!(
        cross_req_msg.contains("cmd-edge-admin-2")
            && cross_req_msg.contains(&req_2_id)
            && cross_req_msg.contains(&req_2b_id),
        "unexpected cross-request conflict error: {cross_req_err}"
    );
    assert_eq!(h.approval_log_for("native-edge-2b").len(), 0);
    assert_eq!(
        client_admin.get_thread_detail(thread_2).await["thread"]["pendingRequestCount"],
        1
    );
    let (st_retry_2, retry_receipt_2) = client_admin
        .dispatch_http(
            &respond_command("cmd-edge-admin-2", thread_2, &req_2_id, "acceptAlways"),
            &[],
        )
        .await;
    assert_eq!(st_retry_2, 200);
    assert_eq!(retry_receipt_2, receipt_2);

    // 5b-bis: Restricted session (`ApprovalRequired`) cannot answer even a one-time `accept`
    // on a turn whose runtime mode (`full-access`) exceeds its ceiling.
    let thread_3 = "thread-edge-3-full";
    h.create_project_and_thread(&client_admin, "pi", "proj-edge-3", thread_3, "full-access")
        .await;
    let req_3 = h
        .trigger_approval(&client_admin, thread_3, "native-edge-3")
        .await;
    let req_3_id = req_3["id"].as_str().unwrap().to_owned();
    let (st_low_above, low_above_receipt) = client_low
        .dispatch_http(
            &respond_command("cmd-edge-low-above-mode", thread_3, &req_3_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st_low_above, 200);
    assert_eq!(
        low_above_receipt["status"], "rejected",
        "restricted session responding to full-access turn must be rejected: {low_above_receipt}"
    );
    assert!(
        low_above_receipt["error"]
            .as_str()
            .is_some_and(|e| e.contains("full-access") && e.contains("approval-required")),
        "unexpected mode ceiling rejection error: {low_above_receipt}"
    );
    assert_eq!(h.approval_log_for("native-edge-3").len(), 0);
    assert_eq!(
        client_admin.get_thread_detail(thread_3).await["thread"]["pendingRequestCount"],
        1
    );

    // Suppress unused env_id warning while verifying descriptor identity is initialized.
    assert!(h.env_id.as_str().starts_with("env_"));

    h.shutdown().await;
}

#[tokio::test]
async fn provider_delivery_failure_reopens_pending_and_allows_explicit_retry() {
    let respond_calls = Arc::new(AtomicUsize::new(0));
    let failing = Arc::new(
        FailingRespondAdapter::new(
            ProviderInstanceId::new("failing-pi"),
            Arc::clone(&respond_calls),
            "native-delivery-fail-1",
        )
        .with_fail_count(1),
    );
    let h = TestHarness::start_with_extra_provider(
        RuntimeMode::Auto,
        Some((failing, "Failing Pi")),
    )
    .await;

    let client_a = h
        .pair_client("fail-a", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_b = h
        .pair_client("fail-b", default_scopes(), RuntimeMode::Auto)
        .await;

    let thread_id = "thread-delivery-fail";
    h.create_project_and_thread(
        &client_a,
        "failing-pi",
        "proj-delivery-fail",
        thread_id,
        "approval-required",
    )
    .await;
    let pending = h
        .trigger_approval(&client_a, thread_id, "native-delivery-fail-1")
        .await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    let (st, receipt) = client_a
        .dispatch_http(
            &respond_command("cmd-fail-delivery", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["status"], "accepted");

    // Wait for outbox effect to fail once and confirm there is no silent auto-retry.
    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "failed");
    assert_eq!(outbox[0].2, 1);
    assert!(
        outbox[0]
            .3
            .as_deref()
            .is_some_and(|e| e.contains("simulated provider transport error")),
        "unexpected outbox error: {outbox:?}"
    );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(respond_calls.load(Ordering::SeqCst), 1);

    // Request, turn item, thread, and pending count must all reflect retryable failure.
    let detail_a = client_a.get_thread_detail(thread_id).await;
    let detail_b = client_b.get_thread_detail(thread_id).await;
    assert_eq!(detail_a, detail_b, "client A and B ThreadDetail diverged");
    assert_eq!(detail_a["thread"]["status"], "waiting_approval");
    assert_eq!(detail_a["thread"]["pendingRequestCount"], 1);
    assert_eq!(
        detail_a["thread"]["itemCount"].as_u64(),
        Some(detail_a["items"].as_array().expect("items").len() as u64)
    );
    assert!(
        detail_a["thread"]["lastError"]
            .as_str()
            .is_some_and(|e| e.contains("simulated provider transport error")),
        "missing delivery failure lastError: {}",
        detail_a["thread"]
    );
    let pending_list = detail_a["pendingRequests"]
        .as_array()
        .expect("pendingRequests");
    assert_eq!(pending_list.len(), 1);
    assert_eq!(pending_list[0]["id"], request_id);
    assert_eq!(pending_list[0]["status"], "pending");
    assert!(pending_list[0]["decision"].is_null());
    assert!(pending_list[0]["resolvedAt"].is_null());

    let req_item = find_request_item(&detail_a, &request_id);
    assert_eq!(req_item["status"], "pending");
    assert!(req_item["decision"].is_null());
    assert!(req_item["resolvedAt"].is_null());

    let expected_err_id = format!("turn-item:runtime-request-delivery-failure:{request_id}");
    let err_item = detail_a["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|it| it["id"].as_str() == Some(expected_err_id.as_str()))
        .unwrap_or_else(|| panic!("expected delivery failure item {expected_err_id} in {detail_a}"));
    assert_eq!(err_item["type"], "error");
    assert_eq!(err_item["code"], "runtime_request_delivery_failed");
    assert_eq!(err_item["retryable"], true);
    assert!(
        err_item["message"]
            .as_str()
            .is_some_and(|e| e.contains("simulated provider transport error"))
    );

    // Explicit retry with a new commandId succeeds and delivers once more.
    let (st_retry, retry_receipt) = client_b
        .dispatch_http(
            &respond_command("cmd-fail-delivery-retry", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st_retry, 200);
    assert_eq!(retry_receipt["status"], "accepted");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let final_outbox = loop {
        let rows = h.outbox_rows_for_request(&request_id);
        if rows.len() == 2 && rows.iter().all(|(_, s, _, _)| s == "succeeded" || s == "failed") {
            break rows;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for retry outbox settlement: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(final_outbox[0].1, "failed");
    assert_eq!(final_outbox[0].2, 1);
    assert_eq!(final_outbox[1].1, "succeeded");
    assert_eq!(final_outbox[1].2, 1);
    assert_eq!(respond_calls.load(Ordering::SeqCst), 2);

    let after_a = client_a.get_thread_detail(thread_id).await;
    let after_b = client_b.get_thread_detail(thread_id).await;
    assert_dual_detail_converged(&after_a, &after_b, &request_id, "approved", "accept");
    assert_eq!(after_a["thread"]["status"], "running");

    h.shutdown().await;
}

#[tokio::test]
async fn provider_delivery_without_active_session_fails_without_fake_success() {
    let respond_calls = Arc::new(AtomicUsize::new(0));
    let failing = Arc::new(FailingRespondAdapter::new(
        ProviderInstanceId::new("failing-pi"),
        Arc::clone(&respond_calls),
        "native-no-session-1",
    ));
    let h = TestHarness::start_with_extra_provider(
        RuntimeMode::Auto,
        Some((failing, "Failing Pi")),
    )
    .await;

    let client_a = h
        .pair_client("nosess-a", default_scopes(), RuntimeMode::Auto)
        .await;
    let client_b = h
        .pair_client("nosess-b", default_scopes(), RuntimeMode::Auto)
        .await;

    let thread_id = "thread-no-session-delivery";
    h.create_project_and_thread(
        &client_a,
        "failing-pi",
        "proj-no-session-delivery",
        thread_id,
        "approval-required",
    )
    .await;
    let pending = h
        .trigger_approval(&client_a, thread_id, "native-no-session-1")
        .await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    // Remove the live in-memory session while keeping the DB provider_sessions row marked
    // active (simulating a stale DB session binding after session loss) so the outbox effect
    // is still enqueued and exercises EffectWorker's missing-session branch.
    let (active_session_id, _) = h
        .worker
        .session_manager()
        .get_active(&cgear_contracts::ThreadId::new(thread_id))
        .await
        .expect("live session before removal");
    h.worker
        .session_manager()
        .close_session(
            &cgear_contracts::ThreadId::new(thread_id),
            &active_session_id,
        )
        .await
        .expect("close live session");
    let (status, rejected) = client_a
        .dispatch_http(
            &respond_command("cmd-no-db-session", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(rejected["status"], "rejected");
    let pending_detail = client_b.get_thread_detail(thread_id).await;
    assert_eq!(pending_detail["thread"]["pendingRequestCount"], 1);
    assert_eq!(pending_detail["pendingRequests"][0]["id"], request_id);
    assert_eq!(respond_calls.load(Ordering::SeqCst), 0);
    {
        let db = h.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE provider_sessions SET status = 'ready', closed_at = NULL WHERE session_id = ?1",
                [active_session_id.as_str()],
            )
            .expect("restore stale active session row");
    }

    let (st, receipt) = client_a
        .dispatch_http(
            &respond_command("cmd-no-session-delivery", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["status"], "accepted");

    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "failed");
    assert_eq!(outbox[0].2, 1);
    assert!(
        outbox[0]
            .3
            .as_deref()
            .is_some_and(|e| e.contains("no active provider session")),
        "unexpected outbox error: {outbox:?}"
    );
    assert_eq!(respond_calls.load(Ordering::SeqCst), 0);

    let detail_a = client_a.get_thread_detail(thread_id).await;
    let detail_b = client_b.get_thread_detail(thread_id).await;
    assert_eq!(detail_a, detail_b);
    assert_eq!(detail_a["thread"]["pendingRequestCount"], 0);
    assert_eq!(detail_a["thread"]["status"], "running");
    assert!(
        detail_a["pendingRequests"]
            .as_array()
            .expect("pendingRequests")
            .is_empty()
    );
    assert!(
        detail_a["thread"]["lastError"]
            .as_str()
            .is_some_and(|e| e.contains("no active provider session")),
        "missing lastError: {}",
        detail_a["thread"]
    );
    let req_item = find_request_item(&detail_a, &request_id);
    assert_eq!(req_item["status"], "cancelled");
    assert!(req_item["decision"].is_null());
    assert!(req_item["resolvedAt"].is_string());

    let expected_err_id = format!("turn-item:runtime-request-delivery-failure:{request_id}");
    let err_item = detail_a["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|it| it["id"].as_str() == Some(expected_err_id.as_str()))
        .expect("delivery failure error item");
    assert_eq!(err_item["type"], "error");
    assert_eq!(err_item["retryable"], false);

    let (st_retry, retry_rej) = client_b
        .dispatch_http(
            &respond_command("cmd-no-session-retry", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st_retry, 200);
    assert_eq!(retry_rej["status"], "rejected");
    assert!(
        retry_rej["error"]
            .as_str()
            .is_some_and(|e| e.contains("already resolved")),
        "unexpected retry error: {retry_rej}"
    );

    h.shutdown().await;
}

#[tokio::test]
async fn provider_delivery_failure_non_retryable_error_cancels_request() {
    let respond_calls = Arc::new(AtomicUsize::new(0));
    let failing = Arc::new(
        FailingRespondAdapter::new(
            ProviderInstanceId::new("failing-pi"),
            Arc::clone(&respond_calls),
            "native-missing-req-1",
        )
        .with_error_message("no pending Pi request req-missing"),
    );
    let h = TestHarness::start_with_extra_provider(
        RuntimeMode::Auto,
        Some((failing, "Failing Pi")),
    )
    .await;

    let client_a = h
        .pair_client("nonretry-a", default_scopes(), RuntimeMode::Auto)
        .await;

    let thread_id = "thread-nonretry-delivery";
    h.create_project_and_thread(
        &client_a,
        "failing-pi",
        "proj-nonretry-delivery",
        thread_id,
        "approval-required",
    )
    .await;
    let pending = h
        .trigger_approval(&client_a, thread_id, "native-missing-req-1")
        .await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();

    let (st, receipt) = client_a
        .dispatch_http(
            &respond_command("cmd-nonretry-delivery", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["status"], "accepted");

    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "failed");
    assert_eq!(outbox[0].2, 1);
    assert_eq!(respond_calls.load(Ordering::SeqCst), 1);

    let detail = client_a.get_thread_detail(thread_id).await;
    assert_eq!(detail["thread"]["pendingRequestCount"], 0);
    assert_eq!(detail["thread"]["status"], "running");
    let req_item = find_request_item(&detail, &request_id);
    assert_eq!(req_item["status"], "cancelled");
    assert!(req_item["decision"].is_null());
    assert!(req_item["resolvedAt"].is_string());

    let expected_err_id = format!("turn-item:runtime-request-delivery-failure:{request_id}");
    let err_item = detail["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|it| it["id"].as_str() == Some(expected_err_id.as_str()))
        .expect("delivery failure error item");
    assert_eq!(err_item["retryable"], false);

    let (st_retry, retry_rej) = client_a
        .dispatch_http(
            &respond_command("cmd-nonretry-delivery-retry", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st_retry, 200);
    assert_eq!(retry_rej["status"], "rejected");
    assert_eq!(respond_calls.load(Ordering::SeqCst), 1);

    h.shutdown().await;
}

#[tokio::test]
async fn provider_delivery_failure_does_not_resurrect_terminal_thread() {
    let respond_calls = Arc::new(AtomicUsize::new(0));
    let entered = Arc::new(tokio::sync::Barrier::new(2));
    let release = Arc::new(tokio::sync::Barrier::new(2));
    let failing = Arc::new(
        FailingRespondAdapter::new(
            ProviderInstanceId::new("failing-pi"),
            Arc::clone(&respond_calls),
            "native-terminal-1",
        )
        .with_gate(Arc::clone(&entered), Arc::clone(&release)),
    );
    let failing_ref = Arc::clone(&failing);
    let h = TestHarness::start_with_extra_provider(
        RuntimeMode::Auto,
        Some((failing, "Failing Pi")),
    )
    .await;

    let client_a = h
        .pair_client("term-a", default_scopes(), RuntimeMode::Auto)
        .await;

    let thread_id = "thread-terminal-delivery";
    h.create_project_and_thread(
        &client_a,
        "failing-pi",
        "proj-terminal-delivery",
        thread_id,
        "approval-required",
    )
    .await;
    let pending = h
        .trigger_approval(&client_a, thread_id, "native-terminal-1")
        .await;
    let request_id = pending["id"].as_str().expect("request id").to_owned();
    let run_id = pending["runId"].as_str().expect("runId").to_owned();

    let (st, receipt) = client_a
        .dispatch_http(
            &respond_command("cmd-terminal-delivery", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st, 200);
    assert_eq!(receipt["status"], "accepted");

    // Wait until respond_to_request is paused inside the adapter, then fail the turn.
    tokio::time::timeout(Duration::from_secs(5), entered.wait())
        .await
        .expect("adapter respond_to_request should enter gate");
    failing_ref
        .emit_turn_failed(thread_id, &run_id, "upstream run crashed")
        .await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let detail = client_a.get_thread_detail(thread_id).await;
        if detail["thread"]["status"] == "error" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for thread error status: {detail}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Release the adapter so delivery fails with a retryable transport error after turn failure.
    tokio::time::timeout(Duration::from_secs(5), release.wait())
        .await
        .expect("adapter respond_to_request should release gate");
    let outbox = h.wait_for_outbox_settled(&request_id).await;
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].1, "failed");
    assert_eq!(outbox[0].2, 1);
    assert_eq!(respond_calls.load(Ordering::SeqCst), 1);

    let detail = client_a.get_thread_detail(thread_id).await;
    assert_eq!(detail["thread"]["status"], "error");
    assert_eq!(detail["thread"]["pendingRequestCount"], 0);
    assert_eq!(detail["thread"]["lastError"], "upstream run crashed");
    assert!(
        detail["pendingRequests"]
            .as_array()
            .expect("pendingRequests")
            .is_empty()
    );
    let req_item = find_request_item(&detail, &request_id);
    assert_eq!(req_item["status"], "cancelled");
    assert!(req_item["decision"].is_null());
    assert!(req_item["resolvedAt"].is_string());

    let expected_err_id = format!("turn-item:runtime-request-delivery-failure:{request_id}");
    let err_item = detail["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|it| it["id"].as_str() == Some(expected_err_id.as_str()))
        .expect("delivery failure error item");
    assert_eq!(err_item["retryable"], false);

    let (st_retry, retry_rej) = client_a
        .dispatch_http(
            &respond_command("cmd-terminal-delivery-retry", thread_id, &request_id, "accept"),
            &[],
        )
        .await;
    assert_eq!(st_retry, 200);
    assert_eq!(retry_rej["status"], "rejected");
    assert_eq!(respond_calls.load(Ordering::SeqCst), 1);

    h.shutdown().await;
}
