use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentId, InteractionMode, IsoDateTime,
    LinkOrigin, ModelSelection, OrchestrationCommand, PeerLinkId, ProjectId, ProviderAdapter,
    ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind,
    ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RuntimeMode,
    RuntimePolicyEnforcement, SessionId, ThreadId, WorkspaceMode,
};
use cgear_core::{Database, EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::mcp::EAGER_TOOL_NAMES;
use cgear_server::{AppState, McpRunScope, OrchestratorMcpService, build_router};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

const EXPECTED_SECRET_TOKEN: &str = "super-secret-token-123";
const EXPECTED_SESSION_ID: &str = "mock-mcp-session-42";

fn capabilities(can_resume: bool) -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: can_resume,
        },
        turns: ProviderTurnCapabilities {
            supports_interrupt: true,
            supports_active_steering: true,
            steering_applied_ack: false,
            supports_queued_messages: true,
            emits_turn_started: true,
            emits_turn_completed: true,
        },
        streaming: ProviderStreamingCapabilities {
            streams_assistant_text: true,
            streams_reasoning: false,
            streams_tool_output: false,
        },
        tools: ProviderToolCapabilities {
            emits_tool_started: false,
            emits_tool_completed: false,
            supports_mcp_tools: true,
        },
        approvals: ProviderApprovalCapabilities {
            supports_command_approval: false,
            supports_file_change_approval: false,
            supports_structured_questions: false,
        },
        runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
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

#[derive(Default)]
struct OpenRecord {
    extra_mcp_names: Vec<String>,
    extra_mcp_urls: Vec<String>,
    native_thread_id: Option<String>,
}

struct RecordingAdapterState {
    opens: Vec<OpenRecord>,
    closes: usize,
    sender: Option<mpsc::UnboundedSender<ProviderEvent>>,
}

impl Default for RecordingAdapterState {
    fn default() -> Self {
        Self {
            opens: Vec::new(),
            closes: 0,
            sender: None,
        }
    }
}

#[derive(Clone)]
struct RecordingAdapter {
    instance_id: ProviderInstanceId,
    can_resume: bool,
    state: Arc<Mutex<RecordingAdapterState>>,
}

impl RecordingAdapter {
    fn new(can_resume: bool, state: Arc<Mutex<RecordingAdapterState>>) -> Self {
        Self {
            instance_id: ProviderInstanceId::new("mock"),
            can_resume,
            state,
        }
    }
}

#[async_trait]
impl ProviderAdapter for RecordingAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        capabilities(self.can_resume)
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut st = self.state.lock().unwrap();
        let names = input
            .extra_mcp_servers
            .iter()
            .map(|s| s.name.clone())
            .collect();
        let urls = input
            .extra_mcp_servers
            .iter()
            .filter_map(|s| match &s.transport {
                cgear_contracts::McpTransport::Http { url, .. } => Some(url.clone()),
                cgear_contracts::McpTransport::Stdio { command, .. } => Some(command.clone()),
            })
            .collect();
        st.opens.push(OpenRecord {
            extra_mcp_names: names,
            extra_mcp_urls: urls,
            native_thread_id: input.native_thread_id.clone(),
        });
        st.sender = Some(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created("native-hot-reload-thread".to_owned()))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let sender = self.state.lock().unwrap().sender.clone();
        if let Some(tx) = sender {
            let now = IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                native_turn_id: Some(format!("turn-{}", input.run_id)),
                started_at: now.clone(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: Some("ok".to_owned()),
                usage: None,
                completed_at: now,
            });
        }
        Ok(())
    }

    async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        Ok(())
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
        Ok(())
    }

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.state.lock().unwrap().closes += 1;
        Ok(())
    }
}

#[derive(Clone, Default)]
struct MockExternalMcpState {
    saw_auth_header: Arc<AtomicBool>,
    saw_session_id_on_tools_list: Arc<AtomicBool>,
}

async fn mock_http_mcp_handler(
    State(state): State<MockExternalMcpState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if auth == Some(&format!("Bearer {EXPECTED_SECRET_TOKEN}")) {
        state.saw_auth_header.store(true, Ordering::SeqCst);
    } else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "missing or invalid bearer token" })),
        )
            .into_response();
    }

    let method = body.get("method").and_then(Value::as_str).unwrap_or("");
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => {
            let mut resp = Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "mock-external-mcp", "version": "1.0.0" }
                }
            }))
            .into_response();
            resp.headers_mut().insert(
                "mcp-session-id",
                HeaderValue::from_static(EXPECTED_SESSION_ID),
            );
            resp
        }
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "tools/list" => {
            if headers
                .get("mcp-session-id")
                .and_then(|v| v.to_str().ok())
                == Some(EXPECTED_SESSION_ID)
            {
                state
                    .saw_session_id_on_tools_list
                    .store(true, Ordering::SeqCst);
            }
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [
                        { "name": "echo_tool", "description": "Echoes input text" },
                        { "name": "sum_tool", "description": "Adds two numbers" }
                    ]
                }
            }))
            .into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "method not found" } })),
        )
            .into_response(),
    }
}

async fn mock_sse_mcp_handler(Json(body): Json<Value>) -> Response {
    let method = body.get("method").and_then(Value::as_str).unwrap_or("");
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let payload = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "protocolVersion": "2025-06-18", "capabilities": { "tools": {} } }
        }),
        "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": [{ "name": "sse_ping", "description": "Ping over SSE" }] }
        }),
        _ => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "unknown" } }),
    };
    let sse_body = format!(
        "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}}\n\nevent: message\ndata: {payload}\n\n"
    );
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")],
        sse_body,
    )
        .into_response()
}

async fn spawn_mock_mcp_server() -> (SocketAddr, MockExternalMcpState, tokio::task::JoinHandle<()>) {
    let state = MockExternalMcpState::default();
    let app = Router::new()
        .route("/mcp", post(mock_http_mcp_handler))
        .route("/sse", post(mock_sse_mcp_handler))
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (addr, state, handle)
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect tcp");
    let body_text = body.map(|value| value.to_string());
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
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
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").expect("http response split");
    let status = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    (status, body.to_owned())
}

async fn exchange_token(addr: SocketAddr, orchestrator: &Orchestrator, scopes: Vec<AuthScope>, mode: RuntimeMode) -> String {
    let code = {
        let mut db = orchestrator.db().lock().unwrap();
        create_invite(&mut db, Some("test".to_owned()), scopes, mode, 300)
            .unwrap()
            .code
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": code, "deviceLabel": "test" })),
    )
    .await;
    assert_eq!(status, 200, "exchange failed: {body}");
    let parsed: Value = serde_json::from_str(&body).unwrap();
    parsed["accessToken"].as_str().unwrap().to_owned()
}

async fn setup_test_env(can_resume: bool) -> (
    Orchestrator,
    ProviderRegistry,
    ProjectId,
    ThreadId,
    Arc<Mutex<RecordingAdapterState>>,
) {
    let db = Database::open_in_memory().expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "mcp-mgmt-test".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let adapter_state = Arc::new(Mutex::new(RecordingAdapterState::default()));
    registry.register(
        Arc::new(RecordingAdapter::new(can_resume, adapter_state.clone())),
        "Mock",
        true,
    );

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "MCP Test Project".to_owned(),
            workspace_root: "/tmp/mcp-mgmt-workspace".to_owned(),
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
            title: "Top-level Thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("mock"),
                model: "mock-model".to_owned(),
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

    (orchestrator, registry, project_id, thread_id, adapter_state)
}

fn mcp_service_for(
    orchestrator: &Orchestrator,
    registry: &ProviderRegistry,
    thread_id: &ThreadId,
    mode: RuntimeMode,
    active: bool,
) -> OrchestratorMcpService {
    OrchestratorMcpService::new(
        orchestrator.clone(),
        registry.clone(),
        McpRunScope {
            parent_thread_id: thread_id.clone(),
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: mode,
            active,
        },
    )
}

#[tokio::test]
async fn deferred_mcp_server_tools_discoverable_and_crud_redacts_secrets() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");
    let (mock_addr, mock_state, mock_handle) = spawn_mock_mcp_server().await;
    let (orch, registry, _project_id, thread_id, _adapter_state) = setup_test_env(true).await;
    let mcp = mcp_service_for(&orch, &registry, &thread_id, RuntimeMode::FullAccess, true);

    // Discoverable via tool_search
    let search = mcp
        .call_tool("tool_search", &json!({ "query": "external_mcp" }))
        .await
        .expect("tool_search");
    let found: Vec<&str> = search["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(found.contains(&"cgear_mcp_servers_read"), "missing read tool: {found:?}");
    assert!(found.contains(&"cgear_mcp_server_update"), "missing update tool: {found:?}");

    // Add HTTP server with Authorization secret and probe: true
    let created = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "MockDocs",
                    "probe": true,
                    "server": {
                        "enabled": true,
                        "transport": {
                            "type": "http",
                            "url": format!("http://{mock_addr}/mcp"),
                            "headers": {
                                "Authorization": format!("Bearer {EXPECTED_SECRET_TOKEN}"),
                                "X-Custom": "plain-value"
                            }
                        }
                    }
                }
            }),
        )
        .await
        .expect("create mcp server");
    assert_eq!(created["action"], "created");
    assert_eq!(created["server"]["redacted"], true);
    assert_eq!(created["server"]["transport"]["headers"]["Authorization"], "[REDACTED]");
    assert_eq!(created["server"]["transport"]["headers"]["X-Custom"], "plain-value");
    assert!(!created.to_string().contains(EXPECTED_SECRET_TOKEN));
    assert_eq!(created["probeResult"]["ok"], true);
    assert_eq!(created["probeResult"]["status"], "connected");
    assert_eq!(created["probeResult"]["toolCount"], 2);
    assert!(created["hotReloadNote"].as_str().unwrap().contains("newly opened"));
    assert!(mock_state.saw_auth_header.load(Ordering::SeqCst));
    assert!(mock_state.saw_session_id_on_tools_list.load(Ordering::SeqCst));

    let server_id = created["server"]["id"].as_str().unwrap().to_owned();

    // Read redacts Authorization secret
    let read = mcp
        .call_tool("tool_call", &json!({ "name": "cgear_mcp_servers_read", "arguments": {} }))
        .await
        .expect("read mcp servers");
    let list = read["servers"].as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["redacted"], true);
    assert_eq!(list[0]["transport"]["headers"]["Authorization"], "[REDACTED]");
    assert!(!read.to_string().contains(EXPECTED_SECRET_TOKEN));

    // Toggle enabled: false alone keeps transport and secret intact
    let disabled = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "mockdocs",
                    "probe": true,
                    "server": { "enabled": false }
                }
            }),
        )
        .await
        .expect("disable mcp server");
    assert_eq!(disabled["action"], "updated");
    assert_eq!(disabled["server"]["enabled"], false);
    assert_eq!(disabled["probeResult"]["status"], "disabled");
    assert_eq!(disabled["probeResult"]["ok"], true);

    // Update URL while echoing "[REDACTED]" preserves stored Authorization secret
    let updated = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "id": server_id,
                    "probe": true,
                    "server": {
                        "enabled": true,
                        "transport": {
                            "type": "http",
                            "url": format!("http://{mock_addr}/mcp"),
                            "headers": {
                                "Authorization": "[REDACTED]",
                                "X-Custom": "updated-plain"
                            }
                        }
                    }
                }
            }),
        )
        .await
        .expect("update with redacted sentinel");
    assert_eq!(updated["action"], "updated");
    assert_eq!(updated["probeResult"]["ok"], true, "secret should have been preserved!");
    assert_eq!(updated["server"]["transport"]["headers"]["X-Custom"], "updated-plain");
    assert!(!updated.to_string().contains(EXPECTED_SECRET_TOKEN));

    // Delete with server: null
    let deleted = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": { "name": "MockDocs", "server": null }
            }),
        )
        .await
        .expect("delete mcp server");
    assert_eq!(deleted["action"], "deleted");
    assert_eq!(deleted["servers"].as_array().unwrap().len(), 0);

    mock_handle.abort();
}

#[tokio::test]
async fn mcp_server_update_enforces_permissions_and_validation() {
    let (orch, registry, project_id, top_thread, _adapter_state) = setup_test_env(true).await;

    // 1. approval-required scope rejected
    let approval_mcp = mcp_service_for(&orch, &registry, &top_thread, RuntimeMode::ApprovalRequired, true);
    let err = approval_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "BadMode",
                    "server": { "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp" } }
                }
            }),
        )
        .await
        .expect_err("approval-required must be rejected");
    assert_eq!(err.code, "forbidden");
    assert!(err.message.contains("full-access"));

    // 2. auto mode rejected
    let auto_mcp = mcp_service_for(&orch, &registry, &top_thread, RuntimeMode::Auto, true);
    let err = auto_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "AutoMode",
                    "server": { "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp" } }
                }
            }),
        )
        .await
        .expect_err("auto mode must be rejected");
    assert_eq!(err.code, "forbidden");

    // 3. inactive scope rejected
    let inactive_mcp = mcp_service_for(&orch, &registry, &top_thread, RuntimeMode::FullAccess, false);
    let err = inactive_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "Inactive",
                    "server": { "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp" } }
                }
            }),
        )
        .await
        .expect_err("inactive scope must be rejected");
    assert_eq!(err.code, "forbidden");

    // 4. subagent thread hidden & rejected
    let subagent_thread = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: subagent_thread.clone(),
        project_id: Some(project_id.clone()),
        title: "Subagent Child".to_owned(),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("mock"),
            model: "mock-model".to_owned(),
            options: Vec::new(),
        },
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: InteractionMode::Default,
        created_by: Actor::Agent,
        creation_source: CreationSource::Mcp,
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
    .expect("create subagent");
    // Ensure relationship_to_parent is Subagent
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE threads SET relationship_to_parent = 'subagent' WHERE id = ?1",
                [subagent_thread.as_str()],
            )
            .unwrap();
    }
    let sub_mcp = mcp_service_for(&orch, &registry, &subagent_thread, RuntimeMode::FullAccess, true);
    let err = sub_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "SubAttempt",
                    "server": { "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp" } }
                }
            }),
        )
        .await
        .expect_err("subagent must be rejected");
    assert_eq!(err.code, "tool_unavailable");

    // 5. fenced peer link rejected
    let fenced_thread = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: fenced_thread.clone(),
        project_id: Some(project_id),
        title: "Fenced Peer".to_owned(),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("mock"),
            model: "mock-model".to_owned(),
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
        link_origin: Some(LinkOrigin {
            source_environment_id: EnvironmentId::new("env-peer-1"),
            link_id: PeerLinkId::new("peer-1"),
            fenced: true,
            source_topic_id: None,
        }),
        output_schema: None,
    })
    .await
    .expect("create fenced thread");
    let fenced_mcp = mcp_service_for(&orch, &registry, &fenced_thread, RuntimeMode::FullAccess, true);
    let err = fenced_mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "FencedAttempt",
                    "server": { "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp" } }
                }
            }),
        )
        .await
        .expect_err("fenced peer link must be rejected");
    assert_eq!(err.code, "forbidden");

    // 6. Invalid configs rejected cleanly
    let full_mcp = mcp_service_for(&orch, &registry, &top_thread, RuntimeMode::FullAccess, true);
    let cases = vec![
        json!({ "name": "EmptyCmd", "server": { "transport": { "type": "stdio", "command": "   " } } }),
        json!({ "name": "JsUrl", "server": { "transport": { "type": "http", "url": "javascript:alert(1)" } } }),
        json!({ "name": "NulByte", "server": { "transport": { "type": "stdio", "command": "node\0evil" } } }),
        json!({ "name": "BadHeader", "server": { "transport": { "type": "http", "url": "http://127.0.0.1:8080/mcp", "headers": { "X-Bad": "val\r\nInjected: 1" } } } }),
    ];
    for case in cases {
        let err = full_mcp
            .call_tool("tool_call", &json!({ "name": "cgear_mcp_server_update", "arguments": case }))
            .await
            .expect_err("invalid config must be rejected");
        assert_eq!(err.code, "invalid_request", "unexpected error: {err:?}");
    }

    // Confirm DB stayed empty after all rejected calls
    let read = full_mcp
        .call_tool("tool_call", &json!({ "name": "cgear_mcp_servers_read", "arguments": {} }))
        .await
        .unwrap();
    assert_eq!(read["servers"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn http_probe_endpoint_covers_connected_sse_error_disabled_and_stdio() {
    let (mock_addr, _mock_state, mock_handle) = spawn_mock_mcp_server().await;
    let (orch, registry, _project_id, _thread_id, _adapter_state) = setup_test_env(true).await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server_addr = listener.local_addr().unwrap();
    let app_state = AppState::new(orch.clone(), registry, server_addr);
    let server_handle = tokio::spawn(async move {
        axum::serve(listener, build_router(app_state)).await.unwrap();
    });

    let write_token = exchange_token(server_addr, &orch, default_scopes(), RuntimeMode::FullAccess).await;
    let read_token = exchange_token(server_addr, &orch, vec![AuthScope::AccessRead], RuntimeMode::ApprovalRequired).await;

    // Create valid HTTP MCP server
    let (status, body) = http_request(
        server_addr,
        "POST",
        "/api/mcp-servers",
        Some(&write_token),
        Some(&json!({
            "name": "LocalMock",
            "enabled": true,
            "transport": {
                "type": "http",
                "url": format!("http://{mock_addr}/mcp"),
                "headers": { "Authorization": format!("Bearer {EXPECTED_SECRET_TOKEN}") }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "create failed: {body}");
    let created_id = serde_json::from_str::<Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Duplicate case-insensitive name returns 409
    let (dup_status, _dup_body) = http_request(
        server_addr,
        "POST",
        "/api/mcp-servers",
        Some(&write_token),
        Some(&json!({
            "name": "localmock",
            "transport": { "type": "http", "url": format!("http://{mock_addr}/mcp") }
        })),
    )
    .await;
    assert_eq!(dup_status, 409);

    // Read-only token cannot probe
    let (forbidden_status, _) = http_request(
        server_addr,
        "POST",
        &format!("/api/mcp-servers/{created_id}/probe"),
        Some(&read_token),
        None,
    )
    .await;
    assert_eq!(forbidden_status, 403);

    // Live HTTP probe succeeds with exact tool names
    let (probe_status, probe_body) = http_request(
        server_addr,
        "POST",
        &format!("/api/mcp-servers/{created_id}/probe"),
        Some(&write_token),
        None,
    )
    .await;
    assert_eq!(probe_status, 200, "probe failed: {probe_body}");
    let probe: Value = serde_json::from_str(&probe_body).unwrap();
    assert_eq!(probe["ok"], true);
    assert_eq!(probe["status"], "connected");
    assert_eq!(probe["toolCount"], 2);
    let names: Vec<&str> = probe["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["echo_tool", "sum_tool"]);

    // SSE probe succeeds
    let (_, sse_body) = http_request(
        server_addr,
        "POST",
        "/api/mcp-servers",
        Some(&write_token),
        Some(&json!({
            "name": "SseMock",
            "transport": { "type": "http", "url": format!("http://{mock_addr}/sse") }
        })),
    )
    .await;
    let sse_id = serde_json::from_str::<Value>(&sse_body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body) = http_request(
        server_addr,
        "POST",
        &format!("/api/mcp-servers/{sse_id}/probe"),
        Some(&write_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let sse_probe: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(sse_probe["ok"], true);
    assert_eq!(sse_probe["status"], "connected");
    assert_eq!(sse_probe["toolCount"], 1);
    assert_eq!(sse_probe["tools"][0]["name"], "sse_ping");

    // Unreachable port returns ok: false, status: "error"
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    let (_, dead_body) = http_request(
        server_addr,
        "POST",
        "/api/mcp-servers",
        Some(&write_token),
        Some(&json!({
            "name": "Unreachable",
            "transport": { "type": "http", "url": format!("http://127.0.0.1:{dead_port}/mcp") }
        })),
    )
    .await;
    let dead_id = serde_json::from_str::<Value>(&dead_body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body) = http_request(
        server_addr,
        "POST",
        &format!("/api/mcp-servers/{dead_id}/probe"),
        Some(&write_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let dead_probe: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(dead_probe["ok"], false);
    assert_eq!(dead_probe["status"], "error");
    assert!(dead_probe["error"].as_str().is_some_and(|s| !s.is_empty()));

    // Stdio probe works against single-line sh script (no control chars in args)
    let script = r#"while IFS= read -r line; do case "$line" in *'"id":1'*) printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}' ;; *'"id":2'*) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"stdio_hello","description":"Says hello"}]}}' ;; esac; done"#;
    let (_, stdio_body) = http_request(
        server_addr,
        "POST",
        "/api/mcp-servers",
        Some(&write_token),
        Some(&json!({
            "name": "StdioMock",
            "transport": { "type": "stdio", "command": "sh", "args": ["-c", script] }
        })),
    )
    .await;
    let stdio_id = serde_json::from_str::<Value>(&stdio_body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body) = http_request(
        server_addr,
        "POST",
        &format!("/api/mcp-servers/{stdio_id}/probe"),
        Some(&write_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let stdio_probe: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(stdio_probe["ok"], true);
    assert_eq!(stdio_probe["status"], "connected");
    assert_eq!(stdio_probe["toolCount"], 1);
    assert_eq!(stdio_probe["tools"][0]["name"], "stdio_hello");

    server_handle.abort();
    mock_handle.abort();
}

#[tokio::test]
async fn dynamic_mcp_update_recycles_idle_session_hot_without_restart() {
    let (orch, registry, _project_id, thread_id, adapter_state) = setup_test_env(true).await;
    let worker = EffectWorker::start(orch.clone(), registry.clone());

    let run_turn = |text: &str| {
        let orch = orch.clone();
        let thread_id = thread_id.clone();
        let text = text.to_owned();
        async move {
            let run_id = RunId::generate();
            orch.dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
                run_id,
                text,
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
            .expect("dispatch turn");
            // Wait for EffectWorker + ingestor to execute and settle the turn.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                let is_idle = {
                    let db = orch.db().lock().unwrap();
                    let shell = cgear_core::ProjectionStore::get_thread_shell(db.connection(), &thread_id)
                        .unwrap();
                    let runs = cgear_core::ProjectionStore::list_runs(db.connection(), &thread_id)
                        .unwrap();
                    shell.is_some_and(|t| t.active_run_id.is_none())
                        && runs.iter().all(|r| r.status.is_terminal())
                };
                if is_idle {
                    break;
                }
                assert!(tokio::time::Instant::now() < deadline, "turn did not complete in time");
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
    };

    // Turn 1: no external MCP servers configured
    run_turn("first turn").await;
    {
        let st = adapter_state.lock().unwrap();
        assert_eq!(st.opens.len(), 1);
        assert!(st.opens[0].extra_mcp_names.is_empty());
        assert_eq!(st.closes, 0);
    }

    // Dynamically add an external MCP server while the thread is idle with a cached session
    let mcp = mcp_service_for(&orch, &registry, &thread_id, RuntimeMode::FullAccess, true);
    let created = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_mcp_server_update",
                "arguments": {
                    "name": "HotDocs",
                    "server": {
                        "enabled": true,
                        "transport": { "type": "http", "url": "http://127.0.0.1:8123/mcp" }
                    }
                }
            }),
        )
        .await
        .expect("add HotDocs");
    assert_eq!(created["action"], "created");

    // Turn 2: cached idle session MUST be recycled and reopened with HotDocs immediately!
    run_turn("second turn").await;
    {
        let st = adapter_state.lock().unwrap();
        assert_eq!(st.opens.len(), 2, "idle session should have reopened for new MCP server");
        assert_eq!(st.closes, 1, "stale idle session should have been closed cleanly");
        assert_eq!(st.opens[1].extra_mcp_names, vec!["HotDocs".to_owned()]);
        assert_eq!(st.opens[1].extra_mcp_urls, vec!["http://127.0.0.1:8123/mcp".to_owned()]);
        assert_eq!(
            st.opens[1].native_thread_id.as_deref(),
            Some("native-hot-reload-thread"),
            "native thread should resume seamlessly on MCP hot reload"
        );
    }

    // Turn 3 with NO MCP changes: MUST reuse cached session without reopening!
    run_turn("third turn").await;
    {
        let st = adapter_state.lock().unwrap();
        assert_eq!(st.opens.len(), 2, "unchanged MCP config must reuse cached session");
    }

    // Dynamically disable HotDocs -> turn 4 MUST recycle and receive empty extra_mcp_servers!
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_mcp_server_update",
            "arguments": {
                "name": "HotDocs",
                "server": { "enabled": false }
            }
        }),
    )
    .await
    .expect("disable HotDocs");

    run_turn("fourth turn").await;
    {
        let st = adapter_state.lock().unwrap();
        assert_eq!(st.opens.len(), 3, "disabling MCP server must recycle idle session");
        assert_eq!(st.closes, 2);
        assert!(st.opens[2].extra_mcp_names.is_empty());
    }

    worker.shutdown().await;
}
