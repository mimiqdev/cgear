use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderInstanceId,
    ProviderInstanceDescriptor, ProviderInterruptTurnInput, ProviderModelInfo,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderSessionCapabilities,
    ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
    ProviderToolCapabilities, ProviderTurnCapabilities, RunId, RuntimeMode,
    RuntimePolicyEnforcement, ThreadId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProviderRegistry,
};
use cgear_provider_pi::CGEAR_MCP_BEARER_TOKEN_ENV;
use cgear_server::auth::{create_invite, default_scopes};
use cgear_server::scheduler::{next_cron_time, tick_scheduler};
use cgear_server::{AppState, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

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

fn capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        sessions: ProviderSessionCapabilities {
            supports_model_switch_in_session: true,
            supports_runtime_mode_switch_in_session: true,
            can_resume_after_restart: false,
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
struct MockState {
    mcp_token: Option<String>,
    extra_mcp_names: Vec<String>,
    model_probe_count: u32,
    developer_instructions: Vec<(ThreadId, Option<String>)>,
}

#[derive(Clone)]
struct MockAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<MockState>>,
}

impl MockAdapter {
    fn new(state: Arc<Mutex<MockState>>) -> Self {
        Self {
            instance_id: ProviderInstanceId::new("mock"),
            state,
        }
    }
}

#[async_trait]
impl ProviderAdapter for MockAdapter {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        ProviderDriverKind::Pi
    }

    fn capabilities(&self) -> ProviderCapabilities {
        capabilities()
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        let mut state = self.state.lock().unwrap();
        state.model_probe_count += 1;
        let probe = state.model_probe_count;
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some(format!("Mock model probe {probe}")),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        _events: tokio::sync::mpsc::UnboundedSender<cgear_contracts::ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut state = self.state.lock().unwrap();
        if let Some(token) = input.runtime_policy.env.get(CGEAR_MCP_BEARER_TOKEN_ENV) {
            state.mcp_token = Some(token.clone());
        }
        state.extra_mcp_names = input
            .extra_mcp_servers
            .iter()
            .map(|server| server.name.clone())
            .collect();
        state
            .developer_instructions
            .push((input.thread_id.clone(), input.developer_instructions.clone()));
        Ok(cgear_contracts::ProviderOpenSessionOutput::created("native_mock_thread".to_owned()))
    }

    async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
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

    async fn close_session(
        &self,
        _session_id: &cgear_contracts::SessionId,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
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
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read response");
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status");
    (status, body.to_owned())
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
    let (status, body) = http_request(addr, "POST", "/mcp", Some(token), Some(&payload)).await;
    assert_eq!(status, 200, "mcp tools/call {name} failed: {body}");
    let response: Value = serde_json::from_str(&body).expect("mcp json");
    assert!(
        response.get("error").is_none(),
        "mcp tools/call {name} error: {response}"
    );
    response["result"].clone()
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Vec::new(),
    }
}

async fn create_project(orch: &Orchestrator) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Settings Server Project".to_owned(),
            workspace_root: "/tmp/settings-server-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("dispatch project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(orch: &Orchestrator, project_id: &ProjectId, title: &str) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: title.to_owned(),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::FullAccess,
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
        .expect("dispatch thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(orch: &Orchestrator, thread_id: &ThreadId, text: &str) -> RunId {
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: text.to_owned(),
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
        .expect("dispatch send message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn wait_until<F>(timeout: Duration, mut predicate: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for condition"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_mcp_scheduler_sessions_and_mcp_tool() {
    let dir = TempDir::new("cgear-settings-server");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Settings Server".to_owned(),
            ..Default::default()
        },
    );
    let project_id = create_project(&orchestrator).await;

    let mock_state = Arc::new(Mutex::new(MockState::default()));
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(MockAdapter::new(Arc::clone(&mock_state))),
        "Mock",
        true,
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_state = state.clone();
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });
    let worker = EffectWorker::start(orchestrator.clone(), registry.clone());

    // Admin invite -> bearer session.
    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin-device".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("create admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": admin_invite.code,
            "deviceLabel": "admin-device"
        })),
    )
    .await;
    assert_eq!(status, 200, "pairing exchange failed: {body}");
    let exchanged: Value = serde_json::from_str(&body).expect("exchange json");
    let admin_token = exchanged["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned();
    let admin_session_id = exchanged["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();

    // Trigger a run so the mock provider captures the per-run MCP credential.
    let thread1 = create_thread(&orchestrator, &project_id, "MCP Trigger Thread").await;
    let _run1 = send_message(&orchestrator, &thread1, "hello").await;
    wait_until(Duration::from_secs(5), || {
        mock_state.lock().unwrap().mcp_token.is_some()
    })
    .await;
    let mcp_token = mock_state
        .lock()
        .unwrap()
        .mcp_token
        .clone()
        .expect("captured mcp token");

    // --- Settings ---
    let (status, body) = http_request(addr, "GET", "/api/settings", Some(&admin_token), None).await;
    assert_eq!(status, 200, "GET /api/settings failed: {body}");
    let defaults: Value = serde_json::from_str(&body).expect("settings json");
    assert_eq!(defaults["defaultRuntimeMode"], "full-access");
    assert_eq!(defaults["defaultWorkspaceMode"], "shared");
    assert_eq!(defaults["autoTitleEnabled"], true);
    assert!(defaults.get("providers").is_none());

    let (status, body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "autoTitleEnabled": false,
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "command": "/custom/pi"
                }
            },
            "customInstructions": "Stay concise."
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT /api/settings failed: {body}");
    let updated: Value = serde_json::from_str(&body).expect("updated settings json");
    assert_eq!(updated["autoTitleEnabled"], false);
    assert_eq!(updated["providers"]["pi"]["command"], "/custom/pi");
    assert_eq!(updated["customInstructions"], "Stay concise.");
    assert_eq!(updated["defaultRuntimeMode"], "full-access");
    assert_eq!(updated["defaultWorkspaceMode"], "shared");

    let (status, body) = http_request(addr, "GET", "/api/settings", Some(&admin_token), None).await;
    assert_eq!(status, 200);
    let fetched: Value = serde_json::from_str(&body).expect("fetched settings json");
    assert_eq!(fetched["autoTitleEnabled"], false);
    assert_eq!(fetched["providers"]["pi"]["command"], "/custom/pi");

    // --- MCP servers ---
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/mcp-servers",
        Some(&admin_token),
        Some(&json!({
            "name": "Local MCP",
            "transport": { "type": "stdio", "command": "npx", "args": ["-y", "server"], "env": { "K": "V" } },
            "enabled": true
        })),
    )
    .await;
    assert_eq!(status, 200, "POST /api/mcp-servers failed: {body}");
    let mcp1: Value = serde_json::from_str(&body).expect("mcp1 json");
    let mcp1_id = mcp1["id"].as_str().expect("mcp1 id").to_owned();
    assert_eq!(mcp1["name"], "Local MCP");
    assert_eq!(mcp1["transport"]["type"], "stdio");
    assert_eq!(mcp1["transport"]["args"][1], "server");

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/mcp-servers",
        Some(&admin_token),
        Some(&json!({
            "name": "HTTP MCP",
            "transport": { "type": "http", "url": "http://127.0.0.1:9999/mcp", "headers": { "X-A": "1" } }
        })),
    )
    .await;
    assert_eq!(status, 200, "POST http mcp server failed: {body}");
    let mcp2: Value = serde_json::from_str(&body).expect("mcp2 json");
    let mcp2_id = mcp2["id"].as_str().expect("mcp2 id").to_owned();
    assert_eq!(mcp2["transport"]["type"], "http");
    assert_eq!(mcp2["enabled"], true);

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/mcp-servers",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let list: Value = serde_json::from_str(&body).expect("mcp list json");
    assert_eq!(list.as_array().unwrap().len(), 2);

    let (status, body) = http_request(
        addr,
        "PUT",
        &format!("/api/mcp-servers/{mcp2_id}"),
        Some(&admin_token),
        Some(&json!({ "enabled": false, "name": "HTTP MCP updated" })),
    )
    .await;
    assert_eq!(status, 200, "PUT mcp server failed: {body}");
    let updated_mcp2: Value = serde_json::from_str(&body).expect("updated mcp2");
    assert_eq!(updated_mcp2["enabled"], false);
    assert_eq!(updated_mcp2["name"], "HTTP MCP updated");

    // New run should receive only the enabled MCP server config.
    let thread2 = create_thread(&orchestrator, &project_id, "MCP Env Thread").await;
    let _run2 = send_message(&orchestrator, &thread2, "check mcp env").await;
    wait_until(Duration::from_secs(5), || {
        !mock_state.lock().unwrap().extra_mcp_names.is_empty()
    })
    .await;
    assert_eq!(
        mock_state.lock().unwrap().extra_mcp_names,
        vec!["Local MCP".to_owned()]
    );

    let (status, _) = http_request(
        addr,
        "DELETE",
        &format!("/api/mcp-servers/{mcp2_id}"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/mcp-servers",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let list: Value = serde_json::from_str(&body).expect("mcp list after delete");
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], mcp1_id);

    // --- Scheduled tasks ---
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/scheduled-tasks",
        Some(&admin_token),
        Some(&json!({
            "projectId": project_id,
            "name": "Nightly checks",
            "prompt": "Run the nightly checks",
            "cronExpression": "0 3 * * *"
        })),
    )
    .await;
    assert_eq!(status, 200, "POST scheduled task failed: {body}");
    let task: Value = serde_json::from_str(&body).expect("task json");
    let task_id = task["id"].as_str().expect("task id").to_owned();
    assert!(task["threadId"].is_null());
    assert_eq!(task["cronExpression"], "0 3 * * *");
    assert_eq!(task["enabled"], true);
    assert!(task["nextRunAt"].as_str().is_some());

    let (status, body) = http_request(
        addr,
        "PUT",
        &format!("/api/scheduled-tasks/{task_id}"),
        Some(&admin_token),
        Some(&json!({ "enabled": false, "cronExpression": "*/5 * * * *" })),
    )
    .await;
    assert_eq!(status, 200, "PUT scheduled task failed: {body}");
    let updated_task: Value = serde_json::from_str(&body).expect("updated task");
    assert_eq!(updated_task["enabled"], false);
    assert_eq!(updated_task["cronExpression"], "*/5 * * * *");
    assert!(updated_task["nextRunAt"].as_str().is_some());

    let (status, body) = http_request(
        addr,
        "PUT",
        &format!("/api/scheduled-tasks/{task_id}"),
        Some(&admin_token),
        Some(&json!({ "enabled": true })),
    )
    .await;
    assert_eq!(status, 200, "re-enable task failed: {body}");

    // PATCH edits name, prompt, cronExpr, strategy, modelSelection, runtimeMode, workspaceMode.
    let (status, body) = http_request(
        addr,
        "PATCH",
        &format!("/api/scheduled-tasks/{task_id}"),
        Some(&admin_token),
        Some(&json!({
            "name": "Nightly checks v2",
            "prompt": "Run the nightly checks v2",
            "cronExpr": "10 4 * * *",
            "threadStrategy": "new_thread",
            "modelSelection": { "instanceId": "mock", "model": "mock-model-v2", "options": [] },
            "runtimeMode": "auto",
            "workspaceMode": "shared"
        })),
    )
    .await;
    assert_eq!(status, 200, "PATCH scheduled task failed: {body}");
    let patched_task: Value = serde_json::from_str(&body).expect("patched task");
    assert_eq!(patched_task["name"], "Nightly checks v2");
    assert_eq!(patched_task["prompt"], "Run the nightly checks v2");
    assert_eq!(patched_task["cronExpression"], "10 4 * * *");
    assert_eq!(patched_task["threadStrategy"], "new_thread");
    assert_eq!(patched_task["modelSelection"]["model"], "mock-model-v2");
    assert_eq!(patched_task["runtimeMode"], "auto");
    assert_eq!(patched_task["workspaceMode"], "shared");

    // Run now twice under `new_thread` strategy -> creates two distinct threads with configured overrides.
    let (status, body) = http_request(
        addr,
        "POST",
        &format!("/api/scheduled-tasks/{task_id}/run"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "run scheduled task now #1 failed: {body}");
    let ran: Value = serde_json::from_str(&body).expect("run-now json");
    let created_thread_id = ran["threadId"].as_str().expect("threadId").to_owned();
    let created_run_id = ran["runId"].as_str().expect("runId").to_owned();
    assert!(ran["task"]["lastRunAt"].as_str().is_some());
    assert!(ran["task"]["threadId"].is_null(), "new_thread strategy must not bind threadId");
    let created_thread = ThreadId::new(created_thread_id.clone());
    let detail = orchestrator
        .get_thread_detail(&created_thread)
        .expect("detail")
        .expect("thread detail");
    assert_eq!(detail.thread.title, "Nightly checks v2");
    assert_eq!(detail.thread.model_selection.model, "mock-model-v2");
    assert_eq!(detail.thread.runtime_mode, RuntimeMode::Auto);
    assert!(detail.runs.iter().any(|run| run.id.as_str() == created_run_id));

    let (status, body) = http_request(
        addr,
        "POST",
        &format!("/api/scheduled-tasks/{task_id}/run"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "run scheduled task now #2 failed: {body}");
    let ran2: Value = serde_json::from_str(&body).expect("run-now #2 json");
    let created_thread_id_2 = ran2["threadId"].as_str().expect("threadId #2").to_owned();
    assert_ne!(created_thread_id, created_thread_id_2, "new_thread must create fresh thread per run");

    // GET /api/threads/{thread_id}/items supports backward paging.
    let (status, body) = http_request(
        addr,
        "GET",
        &format!("/api/threads/{created_thread_id}/items?limit=10"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/threads/.../items failed: {body}");
    let page: Value = serde_json::from_str(&body).expect("items page json");
    assert_eq!(page["hasEarlierItems"], false);
    assert!(page["totalItemCount"].as_u64().unwrap() >= 1);
    assert!(!page["items"].as_array().unwrap().is_empty());

    // MCP delegate_task supports wakePolicy: "silent" and only reading the result acknowledges it.
    let delegated = mcp_call_tool(
        addr,
        &mcp_token,
        20,
        "delegate_task",
        json!({
            "task": "Quiet child check",
            "title": "Silent MCP Child",
            "wakePolicy": "silent"
        }),
    )
    .await;
    assert_eq!(delegated["isError"], false, "delegate_task silent failed: {delegated}");
    assert_eq!(delegated["structuredContent"]["wakePolicy"], "silent");
    let delegated_task_id = delegated["structuredContent"]["taskId"]
        .as_str()
        .expect("taskId")
        .to_owned();
    let status_res = mcp_call_tool(
        addr,
        &mcp_token,
        21,
        "task_status",
        json!({ "taskId": delegated_task_id }),
    )
    .await;
    assert_eq!(status_res["isError"], false, "task_status failed: {status_res}");
    let task = &status_res["structuredContent"];
    assert!(task["observedByParentRunId"].is_null(), "progress lookup acknowledged the result");
    orchestrator.ingest_provider_event(cgear_contracts::ProviderEvent::TurnSettled {
        thread_id: ThreadId::new(task["childThreadId"].as_str().unwrap()),
        run_id: RunId::new(task["childRunId"].as_str().unwrap()),
        native_turn_id: None,
        summary: Some("quiet child finished".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    }).await.unwrap();
    for id in [22, 23] {
        let result = mcp_call_tool(addr, &mcp_token, id, "task_status", json!({
            "taskId": delegated_task_id,
        })).await;
        assert_eq!(result["structuredContent"]["observedByParentRunId"], _run1.as_str(), "{result}");
    }

    // --- Worker presets ---
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/worker-presets",
        Some(&admin_token),
        Some(&json!({
            "name": "Linux tester",
            "responsibility": "Run the tests.",
            "modelSelection": { "instanceId": "mock", "model": "mock-model" },
            "runtimeCeiling": "approval-required"
        })),
    )
    .await;
    assert_eq!(status, 200, "POST /api/worker-presets failed: {body}");
    let tester: Value = serde_json::from_str(&body).expect("preset json");
    let tester_id = tester["id"].as_str().expect("preset id").to_owned();
    assert_eq!(tester["revision"], 1);

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/worker-presets",
        Some(&admin_token),
        Some(&json!({ "name": "LINUX TESTER" })),
    )
    .await;
    assert_eq!(status, 409, "preset names must be unique ignoring case: {body}");

    let tester_v2 = json!({
        "name": "Linux tester",
        "responsibility": "Run the tests; never edit application code.",
        "modelSelection": { "instanceId": "mock", "model": "mock-model" },
        "runtimeCeiling": "approval-required"
    });
    for _ in 0..2 {
        let (status, body) = http_request(
            addr,
            "PUT",
            &format!("/api/worker-presets/{tester_id}"),
            Some(&admin_token),
            Some(&tester_v2),
        )
        .await;
        assert_eq!(status, 200, "PUT worker preset failed: {body}");
        let updated: Value = serde_json::from_str(&body).expect("updated preset");
        assert_eq!(updated["revision"], 2, "only a real change bumps the revision: {updated}");
    }
    for preset in [
        json!({ "name": "Blind reviewer", "responsibility": "Review independently.", "blind": true }),
        json!({ "name": "Ghost", "modelSelection": { "instanceId": "mock", "model": "gone-model" } }),
    ] {
        let (status, body) =
            http_request(addr, "POST", "/api/worker-presets", Some(&admin_token), Some(&preset))
                .await;
        assert_eq!(status, 200, "POST preset failed: {body}");
    }

    let caps = mcp_call_tool(addr, &mcp_token, 30, "orchestrator_capabilities", json!({})).await;
    let preset_names: Vec<&str> = caps["structuredContent"]["workerPresets"]
        .as_array()
        .expect("workerPresets in capabilities")
        .iter()
        .filter_map(|p| p["name"].as_str())
        .collect();
    assert_eq!(preset_names, ["Blind reviewer", "Ghost", "Linux tester"]);

    // The preset caps an explicit wider runtimeMode, names the role, and records the override.
    let delegated = mcp_call_tool(
        addr,
        &mcp_token,
        31,
        "delegate_task",
        json!({ "task": "Run the suite", "presetId": "linux TESTER", "runtimeMode": "full-access" }),
    )
    .await;
    assert_eq!(delegated["isError"], false, "delegate_task with preset failed: {delegated}");
    let preset_task = delegated["structuredContent"].clone();
    assert_eq!(preset_task["runtimeMode"], "approval-required");
    assert_eq!(preset_task["role"], "Linux tester");
    assert_eq!(preset_task["modelSelection"]["model"], "mock-model");
    assert_eq!(preset_task["preset"]["presetId"], tester_id.as_str());
    assert_eq!(preset_task["preset"]["revision"], 2);
    assert_eq!(preset_task["preset"]["overrides"], json!(["runtimeMode"]));
    let preset_child = ThreadId::new(preset_task["childThreadId"].as_str().unwrap());
    wait_until(Duration::from_secs(5), || {
        mock_state
            .lock()
            .unwrap()
            .developer_instructions
            .iter()
            .any(|(thread, _)| thread == &preset_child)
    })
    .await;
    let child_instructions = mock_state
        .lock()
        .unwrap()
        .developer_instructions
        .iter()
        .find(|(thread, _)| thread == &preset_child)
        .and_then(|(_, text)| text.clone())
        .expect("child developer instructions");
    assert!(
        child_instructions.contains("## Worker role: Linux tester\nRun the tests; never edit application code."),
        "{child_instructions}"
    );

    // A blind preset stays blind even when the Lead asks for normal context.
    let blind = mcp_call_tool(
        addr,
        &mcp_token,
        32,
        "delegate_task",
        json!({ "task": "Review it", "presetId": "Blind reviewer", "contextPolicy": "normal" }),
    )
    .await;
    assert_eq!(blind["isError"], false, "blind preset delegation failed: {blind}");
    let blind_child = ThreadId::new(blind["structuredContent"]["childThreadId"].as_str().unwrap());
    let blind_thread = orchestrator
        .get_thread_shell(&blind_child)
        .expect("blind thread")
        .expect("blind thread exists");
    assert_eq!(blind_thread.context_policy, cgear_contracts::ThreadContextPolicy::Blind);

    // A preset model that is no longer advertised fails instead of switching models.
    let ghost = mcp_call_tool(
        addr,
        &mcp_token,
        33,
        "delegate_task",
        json!({ "task": "Anything", "presetId": "Ghost" }),
    )
    .await;
    assert_eq!(ghost["isError"], true, "missing preset model must fail: {ghost}");
    let ghost_text = ghost.to_string();
    assert!(ghost_text.contains("Worker preset `Ghost`") && ghost_text.contains("gone-model"), "{ghost_text}");

    // Deleting a preset leaves the Worker's recorded preset untouched.
    let (status, body) = http_request(
        addr,
        "DELETE",
        &format!("/api/worker-presets/{tester_id}"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "DELETE worker preset failed: {body}");
    let after_delete = mcp_call_tool(
        addr,
        &mcp_token,
        34,
        "task_status",
        json!({ "taskId": preset_task["taskId"] }),
    )
    .await;
    assert_eq!(after_delete["structuredContent"]["preset"]["name"], "Linux tester");
    assert_eq!(after_delete["structuredContent"]["runtimeMode"], "approval-required");

    // Presets persist in the database, so a restarted server sees them.
    let reopened = Database::open(&db_path).expect("reopen db");
    let persisted = cgear_core::SettingsStore::list_worker_presets(reopened.connection())
        .expect("list presets after reopen");
    assert_eq!(
        persisted.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        ["Blind reviewer", "Ghost"]
    );

    // One-shot task fires on scheduler tick and disables itself.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/scheduled-tasks",
        Some(&admin_token),
        Some(&json!({
            "projectId": project_id,
            "name": "One shot",
            "prompt": "Run once",
            "runAt": "2020-01-01T00:00:00.000Z"
        })),
    )
    .await;
    assert_eq!(status, 200, "POST one-shot task failed: {body}");
    let one_shot: Value = serde_json::from_str(&body).expect("one shot json");
    let one_shot_id = one_shot["id"].as_str().expect("one shot id").to_owned();

    let fired = tick_scheduler(&orchestrator)
        .await
        .expect("tick scheduler");
    assert!(fired >= 1, "due one-shot task should fire");
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/scheduled-tasks",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let tasks: Value = serde_json::from_str(&body).expect("tasks json");
    let fired_task = tasks
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == one_shot_id.as_str())
        .expect("one-shot task present");
    assert_eq!(fired_task["enabled"], false);
    assert!(fired_task["lastRunAt"].as_str().is_some());
    assert!(fired_task["nextRunAt"].is_null());

    // Cron helper sanity checks.
    let next = next_cron_time(
        "0 3 * * *",
        &IsoDateTime::new("2026-01-01T02:00:00.000Z"),
    )
    .expect("next cron time");
    assert_eq!(next.as_str(), "2026-01-01T03:00:00.000Z");
    assert!(next_cron_time("*/15 * * * *", &IsoDateTime::now()).is_some());
    assert!(next_cron_time("not a cron", &IsoDateTime::now()).is_none());

    // --- Authorized sessions & invites ---
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/sessions",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/sessions failed: {body}");
    assert!(!body.contains("token_hash") && !body.contains("tokenHash"));
    let sessions: Value = serde_json::from_str(&body).expect("sessions json");
    let admin_row = sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["sessionId"] == admin_session_id.as_str())
        .expect("admin session listed");
    assert_eq!(admin_row["label"], "admin-device");
    assert_eq!(admin_row["maxRuntimeMode"], "full-access");
    assert!(admin_row["revokedAt"].is_null());

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/invites",
        Some(&admin_token),
        Some(&json!({ "label": "guest", "ttlSecs": 300, "maxRuntimeMode": "full-access" })),
    )
    .await;
    assert_eq!(status, 200, "POST /api/invites failed: {body}");
    let invite: Value = serde_json::from_str(&body).expect("invite json");
    let invite_code = invite["code"].as_str().expect("invite code").to_owned();
    assert_eq!(invite["label"], "guest");
    assert_eq!(invite["maxRuntimeMode"], "full-access");
    assert!(invite["expiresAt"].as_str().is_some());

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": invite_code,
            "deviceLabel": "guest-device",
            "deviceOs": "linux",
            "deviceType": "desktop"
        })),
    )
    .await;
    assert_eq!(status, 200, "guest exchange failed: {body}");
    let guest: Value = serde_json::from_str(&body).expect("guest exchange json");
    let guest_token = guest["accessToken"].as_str().expect("guest token").to_owned();
    let guest_session_id = guest["sessionId"].as_str().expect("guest session").to_owned();
    let guest_expires_at = guest["expiresAt"].as_str().expect("guest expiresAt").to_owned();

    // Verify enriched session metadata (deviceOs, deviceType, expiresAt).
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/sessions",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/sessions failed: {body}");
    let active_sessions: Value = serde_json::from_str(&body).expect("active sessions json");
    let guest_row = active_sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["sessionId"] == guest_session_id)
        .expect("guest session listed");
    assert_eq!(guest_row["deviceOs"], "linux");
    assert_eq!(guest_row["deviceType"], "desktop");
    assert_eq!(guest_row["expiresAt"], guest_expires_at);

    // Create an Auto-ceiling session and confirm invites narrow to the caller ceiling.
    let auto_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("auto-device".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("auto invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": auto_invite.code, "deviceLabel": "auto-device" })),
    )
    .await;
    assert_eq!(status, 200, "auto exchange failed: {body}");
    let auto_exchange: Value = serde_json::from_str(&body).expect("auto exchange json");
    let auto_token = auto_exchange["accessToken"]
        .as_str()
        .expect("auto token")
        .to_owned();
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/invites",
        Some(&auto_token),
        Some(&json!({ "label": "ask-full", "maxRuntimeMode": "full-access" })),
    )
    .await;
    assert_eq!(status, 200, "narrowed invite failed: {body}");
    let narrowed: Value = serde_json::from_str(&body).expect("narrowed invite json");
    assert_eq!(narrowed["maxRuntimeMode"], "auto");

    // Create a session and mark it expired in SQLite to verify filtering and purge.
    let expired_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("expired-device".to_owned()),
            default_scopes(),
            RuntimeMode::Auto,
            600,
        )
        .expect("expired invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": expired_invite.code,
            "deviceLabel": "expired-device",
            "deviceOs": "macos",
            "deviceType": "web"
        })),
    )
    .await;
    assert_eq!(status, 200, "expired exchange failed: {body}");
    let expired_exchange: Value = serde_json::from_str(&body).expect("expired exchange json");
    let expired_session_id = expired_exchange["sessionId"]
        .as_str()
        .expect("expired session")
        .to_owned();
    {
        let db = orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "UPDATE auth_sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE session_id = ?1",
                [&expired_session_id],
            )
            .expect("expire session row");
    }

    // Revoke guest session; token immediately rejected.
    let (status, _) = http_request(
        addr,
        "DELETE",
        &format!("/api/sessions/{guest_session_id}"),
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = http_request(
        addr,
        "GET",
        "/api/settings",
        Some(&guest_token),
        None,
    )
    .await;
    assert_eq!(status, 401, "revoked session must not authenticate");

    // Default GET /api/sessions returns active-only (excludes revoked & expired).
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/sessions",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/sessions failed: {body}");
    let active_only: Value = serde_json::from_str(&body).expect("active-only sessions json");
    let active_ids: Vec<&str> = active_only
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["sessionId"].as_str())
        .collect();
    assert!(active_ids.contains(&admin_session_id.as_str()));
    assert!(!active_ids.contains(&guest_session_id.as_str()));
    assert!(!active_ids.contains(&expired_session_id.as_str()));

    // ?includeRevoked=true returns revoked and expired sessions as well.
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/sessions?includeRevoked=true",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/sessions?includeRevoked=true failed: {body}");
    let all_sessions: Value = serde_json::from_str(&body).expect("all sessions json");
    let all_ids: Vec<&str> = all_sessions
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["sessionId"].as_str())
        .collect();
    assert!(all_ids.contains(&admin_session_id.as_str()));
    assert!(all_ids.contains(&guest_session_id.as_str()));
    assert!(all_ids.contains(&expired_session_id.as_str()));

    // A session without access:write cannot purge revoked sessions.
    let peer_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("peer-no-access".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("peer invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({
            "code": peer_invite.code,
            "deviceLabel": "peer-host",
            "deviceType": "peer-server"
        })),
    )
    .await;
    assert_eq!(status, 200, "peer exchange failed: {body}");
    let peer_token = serde_json::from_str::<Value>(&body)
        .expect("peer exchange json")["accessToken"]
        .as_str()
        .expect("peer token")
        .to_owned();
    let (status, _) = http_request(
        addr,
        "DELETE",
        "/api/sessions/revoked",
        Some(&peer_token),
        None,
    )
    .await;
    assert_eq!(status, 403, "purge must require access:write");

    // DELETE /api/sessions/revoked removes revoked & expired rows and keeps active ones.
    let (status, body) = http_request(
        addr,
        "DELETE",
        "/api/sessions/revoked",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "DELETE /api/sessions/revoked failed: {body}");
    let purge_result: Value = serde_json::from_str(&body).expect("purge json");
    assert_eq!(purge_result["deletedCount"], 2);

    // Calling purge again returns 0.
    let (status, body) = http_request(
        addr,
        "DELETE",
        "/api/sessions/revoked",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "second purge failed: {body}");
    let purge_again: Value = serde_json::from_str(&body).expect("second purge json");
    assert_eq!(purge_again["deletedCount"], 0);

    // Active sessions remain intact after purge, and revoked/expired are permanently gone.
    let (status, body) = http_request(
        addr,
        "GET",
        "/api/sessions?includeRevoked=true",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "post-purge GET /api/sessions?includeRevoked=true failed: {body}");
    let remaining: Value = serde_json::from_str(&body).expect("remaining sessions json");
    let remaining_ids: Vec<&str> = remaining
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["sessionId"].as_str())
        .collect();
    assert!(remaining_ids.contains(&admin_session_id.as_str()));
    assert!(!remaining_ids.contains(&guest_session_id.as_str()));
    assert!(!remaining_ids.contains(&expired_session_id.as_str()));

    // --- Provider refresh ---
    let probes_before = mock_state.lock().unwrap().model_probe_count;
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/providers/mock/refresh",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "provider refresh failed: {body}");
    let descriptor: ProviderInstanceDescriptor =
        serde_json::from_str(&body).expect("provider descriptor json");
    assert_eq!(descriptor.instance_id, ProviderInstanceId::new("mock"));
    assert_eq!(descriptor.models.len(), 1);
    assert!(
        mock_state.lock().unwrap().model_probe_count > probes_before,
        "refresh must re-probe models"
    );

    // --- MCP schedule_task tool ---
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/list",
        "params": {}
    });
    let (status, body) = http_request(addr, "POST", "/mcp", Some(&mcp_token), Some(&payload)).await;
    assert_eq!(status, 200, "MCP tools/list failed: {body}");
    let listed: Value = serde_json::from_str(&body).expect("tools/list json");
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(names.contains(&"tool_search"), "tools/list: {names:?}");
    assert!(!names.contains(&"schedule_task"), "schedule_task should be deferred: {names:?}");

    let search_result = mcp_call_tool(
        addr,
        &mcp_token,
        10,
        "tool_search",
        json!({ "query": "schedule" }),
    )
    .await;
    assert_eq!(search_result["isError"], false, "tool_search failed: {search_result}");
    let searched_names: Vec<&str> = search_result["structuredContent"]["tools"]
        .as_array()
        .expect("searched tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(
        searched_names.contains(&"schedule_task"),
        "tool_search(schedule): {searched_names:?}"
    );

    let result = mcp_call_tool(
        addr,
        &mcp_token,
        2,
        "schedule_task",
        json!({
            "prompt": "Check CI status",
            "name": "MCP scheduled",
            "cronExpression": "15 * * * *"
        }),
    )
    .await;
    assert_eq!(result["isError"], false, "schedule_task failed: {result}");
    let mcp_task = &result["structuredContent"];
    let mcp_task_id = mcp_task["id"].as_str().expect("mcp task id").to_owned();
    assert_eq!(mcp_task["name"], "MCP scheduled");
    assert_eq!(mcp_task["projectId"], project_id.as_str());
    assert_eq!(mcp_task["threadId"], thread1.as_str());
    assert_eq!(mcp_task["cronExpression"], "15 * * * *");
    assert!(mcp_task["nextRunAt"].as_str().is_some());
    assert_eq!(mcp_task["enabled"], true);

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/scheduled-tasks",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    let tasks: Value = serde_json::from_str(&body).expect("tasks after mcp");
    assert!(
        tasks
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == mcp_task_id.as_str())
    );

    // 0-project Topic Lead: `new_thread` scheduled task rejected at creation/update, `reuse` accepted.
    let unbound_lead_id = ThreadId::new("thread_lead_sched_unbound");
    let topic_rec = orchestrator
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: cgear_contracts::TopicId::new("topic_sched_unbound"),
            slug: "sched-unbound".to_owned(),
            title: "Sched Unbound".to_owned(),
            brief_md: String::new(),
            lead_thread_id: unbound_lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock".to_owned(),
                options: Vec::new(),
            },
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: Vec::new(),
        })
        .await
        .expect("topic create");
    assert_eq!(topic_rec.status, cgear_contracts::CommandReceiptStatus::Accepted);

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/scheduled-tasks",
        Some(&admin_token),
        Some(&json!({
            "threadId": unbound_lead_id.as_str(),
            "threadStrategy": "new_thread",
            "name": "Bad unbound new_thread",
            "prompt": "hi",
            "cronExpression": "0 4 * * *"
        })),
    )
    .await;
    assert_eq!(status, 409, "expected 409 for unbound new_thread task: {body}");
    assert!(body.contains("topic_no_bound_project"), "body={body}");

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/scheduled-tasks",
        Some(&admin_token),
        Some(&json!({
            "threadId": unbound_lead_id.as_str(),
            "threadStrategy": "reuse",
            "name": "Good unbound reuse",
            "prompt": "hi",
            "cronExpression": "0 4 * * *"
        })),
    )
    .await;
    assert_eq!(status, 200, "expected 200 for unbound reuse task: {body}");
    let reuse_task: Value = serde_json::from_str(&body).expect("reuse task json");
    let reuse_id = reuse_task["id"].as_str().expect("reuse task id");

    let (status, body) = http_request(
        addr,
        "PUT",
        &format!("/api/scheduled-tasks/{reuse_id}"),
        Some(&admin_token),
        Some(&json!({ "threadStrategy": "new_thread" })),
    )
    .await;
    assert_eq!(status, 409, "expected 409 switching unbound task to new_thread: {body}");
    assert!(body.contains("topic_no_bound_project"), "body={body}");

    worker.shutdown().await;
    server_handle.abort();
}

#[tokio::test]
async fn acp_env_secrets_are_redacted_from_settings_reads_and_preserved_on_omit() {
    let dir = TempDir::new("cgear-acp-env-redact");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "ACP Secret Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    registry.set_instance_rebuilder(Arc::new(cgear_server::ConfiguredProviderRebuilder::new()));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let readonly_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("reader".to_owned()),
            vec![cgear_contracts::AuthScope::AccessRead],
            RuntimeMode::ApprovalRequired,
            600,
        )
        .expect("readonly invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": readonly_invite.code, "deviceLabel": "reader" })),
    )
    .await;
    assert_eq!(status, 200, "readonly pairing failed: {body}");
    let readonly_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Admin saves both a built-in provider (`pi`) and a custom ACP agent with secret env via PUT /api/settings.
    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "env": { "PI_API_KEY": "builtin-secret-abc" }
                },
                "acp-secret": {
                    "driver": "acp",
                    "displayName": "Secret ACP",
                    "command": "/nonexistent/secret-acp",
                    "args": [],
                    "env": { "ACP_API_KEY": "super-secret-xyz" },
                    "enabled": false
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT /api/settings failed: {put_body}");
    assert!(
        !put_body.contains("super-secret-xyz") && !put_body.contains("builtin-secret-abc"),
        "PUT /api/settings leaked env secret: {put_body}"
    );
    assert!(
        registry.get(&ProviderInstanceId::new("acp-secret")).is_some(),
        "PUT /api/settings must sync persisted ACP agent into registry"
    );

    // AccessRead-only token must never see env secrets, and `env` must be omitted from JSON for ALL providers.
    let (status, ro_body) = http_request(
        addr,
        "GET",
        "/api/settings",
        Some(&readonly_token),
        None,
    )
    .await;
    assert_eq!(status, 200, "GET /api/settings failed: {ro_body}");
    assert!(
        !ro_body.contains("super-secret-xyz") && !ro_body.contains("builtin-secret-abc"),
        "GET /api/settings leaked env secret to AccessRead token: {ro_body}"
    );
    let ro_json: Value = serde_json::from_str(&ro_body).unwrap();
    assert!(
        ro_json["providers"]["acp-secret"].get("env").is_none(),
        "redacted ACP `env` must be omitted from GET /api/settings: {ro_body}"
    );
    assert!(
        ro_json["providers"]["pi"].get("env").is_none(),
        "redacted built-in `env` must be omitted from GET /api/settings: {ro_body}"
    );

    // Admin GET /api/settings also redacts and omits env secrets.
    let (status, admin_body) = http_request(
        addr,
        "GET",
        "/api/settings",
        Some(&admin_token),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert!(!admin_body.contains("super-secret-xyz") && !admin_body.contains("builtin-secret-abc"));
    let mut roundtrip_settings: Value = serde_json::from_str(&admin_body).unwrap();
    assert!(roundtrip_settings["providers"]["acp-secret"].get("env").is_none());
    assert!(roundtrip_settings["providers"]["pi"].get("env").is_none());

    // Round-tripping the exact GET /api/settings payload with an unrelated change preserves stored secrets.
    roundtrip_settings["autoTitleEnabled"] = json!(false);
    let (status, rt_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&roundtrip_settings),
    )
    .await;
    assert_eq!(status, 200, "PUT round-trip GET settings failed: {rt_body}");
    let stored_rt = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert_eq!(stored_rt.auto_title_enabled, false);
    assert_eq!(
        stored_rt.providers["acp-secret"].env.get("ACP_API_KEY").map(String::as_str),
        Some("super-secret-xyz"),
        "spreading GET /api/settings back into PUT /api/settings must preserve stored ACP env secrets"
    );
    assert_eq!(
        stored_rt.providers["pi"].env.get("PI_API_KEY").map(String::as_str),
        Some("builtin-secret-abc"),
        "spreading GET /api/settings back into PUT /api/settings must preserve stored built-in env secrets"
    );

    // Updating displayName/enabled with `env` omitted preserves stored secrets.
    let (status, update_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": false
                },
                "acp-secret": {
                    "driver": "acp",
                    "displayName": "Secret ACP v2",
                    "command": "/nonexistent/secret-acp",
                    "args": [],
                    "enabled": false
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT omit env failed: {update_body}");
    let stored = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert_eq!(
        stored.providers["acp-secret"].env.get("ACP_API_KEY").map(String::as_str),
        Some("super-secret-xyz")
    );
    assert_eq!(
        stored.providers["pi"].env.get("PI_API_KEY").map(String::as_str),
        Some("builtin-secret-abc")
    );
    assert_eq!(
        registry
            .get(&ProviderInstanceId::new("acp-secret"))
            .unwrap()
            .display_name,
        "Secret ACP v2"
    );

    // Explicit `env: {}` clears the secret for both built-in and custom ACP entries.
    let (status, clear_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "env": {}
                },
                "acp-secret": {
                    "driver": "acp",
                    "displayName": "Secret ACP v2",
                    "command": "/nonexistent/secret-acp",
                    "args": [],
                    "env": {},
                    "enabled": false
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT clear env failed: {clear_body}");
    let stored_after = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert!(stored_after.providers["acp-secret"].env.is_empty());
    assert!(stored_after.providers["pi"].env.is_empty());

    server_handle.abort();
}

#[tokio::test]
async fn builtin_enabled_syncs_without_provider_path_refresh_rebuilder() {
    let dir = TempDir::new("cgear-builtin-enabled-no-rebuilder");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Default No-Rebuilder Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    // Intentionally do NOT attach an instance_rebuilder (matches default serve without --allow-provider-path-refresh).
    registry.register(
        Arc::new(cgear_provider_pi::PiProviderAdapter::new(
            cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
                .with_binary_path("/nonexistent/pi"),
        )),
        "Pi",
        true,
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Disable `pi` via PUT /api/settings -> GET /api/providers must immediately reflect enabled: false.
    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": false
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT disable pi failed: {put_body}");

    let (status, providers_body) =
        http_request(addr, "GET", "/api/providers", Some(&admin_token), None).await;
    assert_eq!(status, 200, "GET /api/providers failed: {providers_body}");
    let providers_json: Value = serde_json::from_str(&providers_body).unwrap();
    let pi_disabled = providers_json
        .as_array()
        .expect("providers array")
        .iter()
        .find(|p| p["instanceId"] == "pi")
        .expect("pi provider descriptor");
    assert_eq!(pi_disabled["enabled"], false);
    assert_eq!(pi_disabled["status"]["type"], "unavailable");

    // Re-enable `pi` -> GET /api/providers must immediately reflect enabled: true.
    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT enable pi failed: {put_body}");
    assert!(registry.get(&ProviderInstanceId::new("pi")).unwrap().enabled);

    server_handle.abort();
}

#[tokio::test]
async fn default_model_applies_without_path_refresh_flag_or_409() {
    use cgear_contracts::{
        ProviderAdapter, ProviderAdapterError, ProviderCapabilities, ProviderDriverKind,
        ProviderEvent, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
        ProviderOpenSessionOutput, ProviderRespondRequestInput, ProviderStartTurnInput,
        ProviderSteerTurnInput, SessionId,
    };

    struct CatalogPiAdapter(ProviderInstanceId);

    #[async_trait::async_trait]
    impl ProviderAdapter for CatalogPiAdapter {
        fn instance_id(&self) -> &ProviderInstanceId {
            &self.0
        }
        fn driver(&self) -> ProviderDriverKind {
            ProviderDriverKind::Pi
        }
        fn capabilities(&self) -> ProviderCapabilities {
            cgear_provider_pi::pi_capabilities()
        }
        async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
            Ok(vec![
                ProviderModelInfo {
                    id: "model-a".to_owned(),
                    label: Some("Model A".to_owned()),
                    description: None,
                    options: Vec::new(),
                    context_window: None,
                    is_default: Some(true),
                },
                ProviderModelInfo {
                    id: "model-b".to_owned(),
                    label: Some("Model B".to_owned()),
                    description: None,
                    options: Vec::new(),
                    context_window: None,
                    is_default: Some(false),
                },
            ])
        }
        async fn open_session(
            &self,
            _input: ProviderOpenSessionInput,
            _events: tokio::sync::mpsc::UnboundedSender<ProviderEvent>,
        ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
            unimplemented!()
        }
        async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn interrupt_turn(
            &self,
            _input: ProviderInterruptTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn respond_to_request(
            &self,
            _input: ProviderRespondRequestInput,
        ) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
    }

    let dir = TempDir::new("cgear-default-model-no-rebuilder");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Default Model Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    // Intentionally omit instance_rebuilder (matches default serve without --allow-provider-path-refresh).
    registry.register(
        Arc::new(CatalogPiAdapter(ProviderInstanceId::new("pi"))),
        "Pi",
        true,
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Set providers.pi.defaultModel = "model-b" (non-default catalog model).
    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "defaultModel": "model-b"
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "PUT defaultModel failed: {put_body}");

    // GET /api/providers marks model-b as isDefault: true and model-a as false.
    let (status, providers_body) =
        http_request(addr, "GET", "/api/providers", Some(&admin_token), None).await;
    assert_eq!(status, 200, "GET /api/providers failed: {providers_body}");
    let providers_json: Value = serde_json::from_str(&providers_body).unwrap();
    let pi_models = providers_json
        .as_array()
        .expect("providers array")
        .iter()
        .find(|p| p["instanceId"] == "pi")
        .expect("pi provider")["models"]
        .as_array()
        .expect("models array");
    let model_a = pi_models.iter().find(|m| m["id"] == "model-a").unwrap();
    let model_b = pi_models.iter().find(|m| m["id"] == "model-b").unwrap();
    assert_eq!(model_a["isDefault"], false);
    assert_eq!(model_b["isDefault"], true);

    // POST /api/providers/pi/refresh returns 200 (not 409) and preserves model-b as default.
    let (status, refresh_body) =
        http_request(addr, "POST", "/api/providers/pi/refresh", Some(&admin_token), None).await;
    assert_eq!(status, 200, "POST /api/providers/pi/refresh failed: {refresh_body}");
    let refreshed: Value = serde_json::from_str(&refresh_body).unwrap();
    let refreshed_models = refreshed["models"].as_array().expect("refreshed models");
    assert_eq!(
        refreshed_models.iter().find(|m| m["id"] == "model-a").unwrap()["isDefault"],
        false
    );
    assert_eq!(
        refreshed_models.iter().find(|m| m["id"] == "model-b").unwrap()["isDefault"],
        true
    );

    server_handle.abort();
}

#[tokio::test]
async fn get_provider_models_short_circuits_when_disabled() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use cgear_contracts::{
        ProviderAdapter, ProviderAdapterError, ProviderCapabilities, ProviderDriverKind,
        ProviderEvent, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
        ProviderOpenSessionOutput, ProviderRespondRequestInput, ProviderStartTurnInput,
        ProviderSteerTurnInput, SessionId,
    };

    struct CountingAdapter {
        id: ProviderInstanceId,
        list_calls: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl ProviderAdapter for CountingAdapter {
        fn instance_id(&self) -> &ProviderInstanceId {
            &self.id
        }
        fn driver(&self) -> ProviderDriverKind {
            ProviderDriverKind::Pi
        }
        fn capabilities(&self) -> ProviderCapabilities {
            cgear_provider_pi::pi_capabilities()
        }
        async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
            self.list_calls.fetch_add(1, Ordering::SeqCst);
            Ok(vec![ProviderModelInfo {
                id: "should-not-probe".to_owned(),
                label: None,
                description: None,
                options: Vec::new(),
                context_window: None,
                is_default: Some(true),
            }])
        }
        async fn open_session(
            &self,
            _input: ProviderOpenSessionInput,
            _events: tokio::sync::mpsc::UnboundedSender<ProviderEvent>,
        ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
            unimplemented!()
        }
        async fn start_turn(&self, _input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn steer_turn(&self, _input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn interrupt_turn(
            &self,
            _input: ProviderInterruptTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn respond_to_request(
            &self,
            _input: ProviderRespondRequestInput,
        ) -> Result<(), ProviderAdapterError> {
            unimplemented!()
        }
        async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
    }

    let dir = TempDir::new("cgear-disabled-models-endpoint");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Disabled Models Server".to_owned(),
            ..Default::default()
        },
    );
    let list_calls = Arc::new(AtomicUsize::new(0));
    let registry = ProviderRegistry::new();
    registry.register(
        Arc::new(CountingAdapter {
            id: ProviderInstanceId::new("pi"),
            list_calls: Arc::clone(&list_calls),
        }),
        "Pi",
        false,
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let (status, models_body) =
        http_request(addr, "GET", "/api/providers/pi/models", Some(&admin_token), None).await;
    assert_eq!(status, 200, "GET /api/providers/pi/models failed: {models_body}");
    let models_json: Value = serde_json::from_str(&models_body).unwrap();
    assert_eq!(models_json, json!([]));
    assert_eq!(list_calls.load(Ordering::SeqCst), 0);

    server_handle.abort();
}

#[tokio::test]
async fn put_settings_omitting_providers_preserves_map_and_explicit_empty_clears() {
    let dir = TempDir::new("cgear-put-settings-omit-providers");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Omit Providers Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    registry.set_instance_rebuilder(Arc::new(cgear_server::ConfiguredProviderRebuilder::new()));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Seed both a built-in override and a custom ACP entry with secret env.
    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "providers": {
                "pi": {
                    "driver": "pi",
                    "enabled": true,
                    "command": "/custom/pi",
                    "env": { "PI_SECRET": "keep-me-pi" }
                },
                "acp-keep": {
                    "driver": "acp",
                    "displayName": "Keep ACP",
                    "command": "/nonexistent/keep-acp",
                    "env": { "ACP_SECRET": "keep-me-acp" },
                    "enabled": false
                }
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "seed PUT /api/settings failed: {put_body}");

    // Unrelated PUT omitting `providers` must preserve all entries and secrets verbatim.
    let (status, unrelated_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({
            "autoTitleEnabled": false,
            "customInstructions": "Stay concise."
        })),
    )
    .await;
    assert_eq!(status, 200, "unrelated PUT failed: {unrelated_body}");
    let stored = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert!(!stored.auto_title_enabled);
    assert_eq!(stored.providers.len(), 2);
    assert_eq!(stored.providers["pi"].env.get("PI_SECRET").map(String::as_str), Some("keep-me-pi"));
    assert_eq!(
        stored.providers["acp-keep"].env.get("ACP_SECRET").map(String::as_str),
        Some("keep-me-acp")
    );

    // Explicit `"providers": {}` clears the entire map.
    let (status, clear_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "providers": {} })),
    )
    .await;
    assert_eq!(status, 200, "explicit clear PUT failed: {clear_body}");
    let stored_after = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert!(stored_after.providers.is_empty());

    server_handle.abort();
}

#[tokio::test]
async fn put_settings_rejects_snapshot_orchestrator_mode_when_layerfs_unavailable() {
    let dir = TempDir::new("cgear-orchestrator-v2-gate");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    // Point layerfs_bin at a nonexistent binary so this test is deterministic even on hosts with layerfs installed.
    {
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings");
        settings.layerfs_bin = Some("/nonexistent/cgear-missing-layerfs".to_owned());
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
    }
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "Orchestrator Gate Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    registry.set_instance_rebuilder(Arc::new(cgear_server::ConfiguredProviderRebuilder::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });

    let admin_invite = {
        let mut db = orchestrator.db().lock().expect("db lock");
        create_invite(
            &mut db,
            Some("admin".to_owned()),
            default_scopes(),
            RuntimeMode::FullAccess,
            600,
        )
        .expect("admin invite")
    };
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/pairing/exchange",
        None,
        Some(&json!({ "code": admin_invite.code, "deviceLabel": "admin" })),
    )
    .await;
    assert_eq!(status, 200, "admin pairing failed: {body}");
    let admin_token = serde_json::from_str::<Value>(&body).unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let (status, get_body) = http_request(addr, "GET", "/api/settings", Some(&admin_token), None).await;
    assert_eq!(status, 200, "GET /api/settings failed: {get_body}");
    let parsed_get: Value = serde_json::from_str(&get_body).unwrap();
    assert_eq!(parsed_get["orchestratorMode"], "v1");

    let (status, put_body) = http_request(
        addr,
        "PUT",
        "/api/settings",
        Some(&admin_token),
        Some(&json!({ "orchestratorMode": "v2" })),
    )
    .await;
    assert_eq!(status, 400, "expected 400 when LayerFS unavailable, got {status}: {put_body}");
    assert!(
        put_body.contains("Orchestrator v2 requires LayerFS"),
        "expected clear LayerFS requirement error, got: {put_body}"
    );
    let stored = {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::SettingsStore::get_server_settings(db.connection()).expect("get settings")
    };
    assert_eq!(stored.orchestrator_mode, cgear_contracts::OrchestratorMode::V1);

    server_handle.abort();
}

#[tokio::test]
async fn mcp_delegate_task_schema_and_task_status_snapshot_receipt() {
    let dir = TempDir::new("cgear-mcp-orchestrator-v2");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "MCP Snapshot Server".to_owned(),
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let mock_state = Arc::new(Mutex::new(MockState::default()));
    registry.register(Arc::new(MockAdapter::new(mock_state)), "Mock", true);

    let project_id = ProjectId::new("proj_mcp_v2");
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "MCP v2".to_owned(),
            workspace_root: repo.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap();
    let lead_id = ThreadId::new("thr_mcp_v2_lead");
    let lead_run_id = RunId::new("run_mcp_v2_lead");
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Default::default(),
    };
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Lead".to_owned(),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(cgear_contracts::WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            run_id: lead_run_id.clone(),
            text: "go".to_owned(),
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
        .unwrap();

    let scope = cgear_server::mcp::McpRunScope {
        parent_thread_id: lead_id.clone(),
        parent_run_id: lead_run_id.clone(),
        session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let svc = cgear_server::mcp::OrchestratorMcpService::new(
        orchestrator.clone(),
        registry.clone(),
        scope,
    );

    // In v1: delegate_task omits `fromSnapshot` from schema and rejects it at runtime.
    let v1_tools = svc.list_tools_for_mode(cgear_server::mcp::McpToolExposureMode::Full);
    let v1_delegate = v1_tools
        .iter()
        .find(|t| t["name"] == "delegate_task")
        .expect("delegate_task tool");
    assert!(
        v1_delegate["inputSchema"]["properties"].get("fromSnapshot").is_none(),
        "v1 schema must not advertise fromSnapshot"
    );
    let err = svc
        .call_tool(
            "delegate_task",
            &json!({
                "task": "from snap",
                "fromSnapshot": { "threadId": lead_id.as_str() }
            }),
        )
        .await
        .expect_err("v1 must reject fromSnapshot");
    assert!(
        err.message.contains("Orchestrator v2"),
        "expected Orchestrator v2 error, got: {}",
        err.message
    );

    // Create a delegated Worker with LayerFS binding + checkpoint commit and verify task_status emits workspaceSnapshot.
    let worker_id = ThreadId::new("thr_mcp_v2_worker");
    let worker_run_id = RunId::new("run_mcp_v2_worker");
    let task_id = cgear_contracts::DelegatedTaskId::new("task_mcp_v2_worker");
    orchestrator
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_id.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: worker_id.clone(),
            child_run_id: worker_run_id.clone(),
            title: "LayerFS worker".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: model,
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project_id),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    {
        let db = orchestrator.db().lock().expect("db lock");
        let worker_ws = cgear_contracts::WorkspaceBinding {
            mode: cgear_contracts::WorkspaceMode::Worktree,
            backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
            root_path: "/tmp/lfs-mcp-worker".to_owned(),
            branch: Some("worker-git".to_owned()),
            base_commit: Some("git-0".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/proj_mcp_v2".to_owned(),
                branch: "worker-lfs-branch".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: "host:mcp-worker".to_owned(),
                workspace_id: None,
                caller: Some("thread:thr_mcp_v2_worker".to_owned()),
                base_layerfs_commit: Some("lfs-base".to_owned()),
                last_commit_id: Some("lfs-fallback".to_owned()),
            }),
        };
        cgear_core::ProjectionStore::update_thread_workspace(db.connection(), &worker_id, &worker_ws)
            .unwrap();
        db.connection()
            .execute(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, status, layerfs_commit_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cp_mcp_worker_1",
                    worker_id.as_str(),
                    worker_run_id.as_str(),
                    "refs/cgear/cp/mcp-worker-1",
                    "captured",
                    "lfs-mcp-c99",
                    "2027-01-01T12:00:00.000Z"
                ],
            )
            .unwrap();
    }

    let status_val = svc
        .call_tool("task_status", &json!({ "taskId": task_id.as_str() }))
        .await
        .expect("task_status");
    assert_eq!(status_val["workspaceSnapshot"]["layerfsCommitId"], "lfs-mcp-c99");
    assert_eq!(status_val["workspaceSnapshot"]["workspaceHandle"], "host:mcp-worker");
    assert_eq!(status_val["workspaceSnapshot"]["branch"], "worker-lfs-branch");

    // In v2 with LayerFS: delegate_task schema advertises `fromSnapshot`.
    orchestrator.set_workspace_backend(Arc::new(TestSnapshotLayerfsBackend::default()));
    {
        let db = orchestrator.db().lock().expect("db lock");
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    let v2_tools = svc.list_tools_for_mode(cgear_server::mcp::McpToolExposureMode::Full);
    let v2_delegate = v2_tools
        .iter()
        .find(|t| t["name"] == "delegate_task")
        .expect("delegate_task tool");
    assert!(
        v2_delegate["inputSchema"]["properties"].get("fromSnapshot").is_some(),
        "v2 schema must advertise fromSnapshot"
    );
}

#[derive(Clone, Default)]
struct TestSnapshotLayerfsBackend {
    removed_handles: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl cgear_contracts::WorkspaceBackend for TestSnapshotLayerfsBackend {
    fn kind(&self) -> cgear_contracts::WorkspaceBackendKind {
        cgear_contracts::WorkspaceBackendKind::Layerfs
    }

    fn worktree_path_exists_for(
        &self,
        backend: cgear_contracts::WorkspaceBackendKind,
        _thread_id: &ThreadId,
    ) -> Option<bool> {
        (backend == cgear_contracts::WorkspaceBackendKind::Layerfs).then_some(false)
    }

    async fn prepare_worktree(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
    ) -> Result<cgear_contracts::WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        unreachable!("fromSnapshot retry test must call prepare_child_from_parent_for")
    }

    async fn prepare_child_from_parent_for(
        &self,
        backend: cgear_contracts::WorkspaceBackendKind,
        parent_binding: &cgear_contracts::WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        _new_branch: Option<&str>,
    ) -> Result<cgear_contracts::WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        assert_eq!(backend, cgear_contracts::WorkspaceBackendKind::Layerfs);
        let parent_meta = parent_binding.layerfs.as_ref().expect("parent layerfs meta");
        Ok(cgear_contracts::WorkspaceBinding {
            mode: cgear_contracts::WorkspaceMode::Worktree,
            backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
            root_path: format!("/tmp/lfs-mcp-idem/{child_thread_id}"),
            branch: Some(format!("cgear/{child_thread_id}")),
            base_commit: parent_binding.base_commit.clone(),
            repositories: Vec::new(),
            layerfs: Some(cgear_contracts::LayerfsBindingMeta {
                store: parent_meta.store.clone(),
                store_kind: parent_meta.store_kind,
                project: parent_meta.project.clone(),
                branch: format!("branch-{child_thread_id}"),
                parent_branch: Some(parent_meta.branch.clone()),
                workspace_handle: format!("host:{child_thread_id}"),
                workspace_id: None,
                caller: Some(caller.to_owned()),
                base_layerfs_commit: at_commit.map(ToOwned::to_owned),
                last_commit_id: at_commit.map(ToOwned::to_owned),
            }),
        })
    }

    async fn remove_worktree(
        &self,
        binding: &cgear_contracts::WorkspaceBinding,
    ) -> Result<(), cgear_contracts::WorkspaceBackendError> {
        if let Some(meta) = &binding.layerfs {
            self.removed_handles
                .lock()
                .unwrap()
                .push(meta.workspace_handle.clone());
        }
        Ok(())
    }

    async fn inspect_workspace(
        &self,
        _root_path: &str,
    ) -> Result<cgear_contracts::WorkspaceBinding, cgear_contracts::WorkspaceBackendError> {
        Err(cgear_contracts::WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "inspect_workspace".to_owned(),
        })
    }
}

#[tokio::test]
async fn mcp_delegate_task_from_snapshot_client_request_id_retry_returns_existing() {
    let dir = TempDir::new("cgear-mcp-snap-idem");
    let db_path = dir.path().join("cgear.db");
    let db = Database::open(&db_path).expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "MCP Idempotency Server".to_owned(),
            ..Default::default()
        },
    );
    let backend = TestSnapshotLayerfsBackend::default();
    orchestrator.set_workspace_backend(Arc::new(backend.clone()));
    {
        let db = orchestrator.db().lock().expect("db lock");
        let mut settings = cgear_core::SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    let registry = ProviderRegistry::new();
    let mock_state = Arc::new(Mutex::new(MockState::default()));
    registry.register(Arc::new(MockAdapter::new(mock_state)), "Mock", true);

    let project_id = ProjectId::new("proj_mcp_idem");
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "MCP Idem".to_owned(),
            workspace_root: repo.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap();
    let lead_id = ThreadId::new("thr_mcp_idem_lead");
    let lead_run_id = RunId::new("run_mcp_idem_lead");
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("mock"),
        model: "mock-model".to_owned(),
        options: Default::default(),
    };
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            project_id: Some(project_id),
            title: "Lead".to_owned(),
            model_selection: model,
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(cgear_contracts::WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_id.clone(),
            run_id: lead_run_id.clone(),
            text: "go".to_owned(),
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
        .unwrap();
    let lead_ws = cgear_contracts::WorkspaceBinding {
        mode: cgear_contracts::WorkspaceMode::Worktree,
        backend: cgear_contracts::WorkspaceBackendKind::Layerfs,
        root_path: "/tmp/lfs-mcp-idem/lead".to_owned(),
        branch: Some("lead-git".to_owned()),
        base_commit: Some("git-0".to_owned()),
        repositories: Vec::new(),
        layerfs: Some(cgear_contracts::LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
            project: "cgear/proj_mcp_idem".to_owned(),
            branch: "lead-lfs-branch".to_owned(),
            parent_branch: Some("main".to_owned()),
            workspace_handle: "host:mcp-idem-lead".to_owned(),
            workspace_id: None,
            caller: Some("thread:thr_mcp_idem_lead".to_owned()),
            base_layerfs_commit: Some("lfs-base-0".to_owned()),
            last_commit_id: Some("lfs-lead-c1".to_owned()),
        }),
    };
    {
        let db = orchestrator.db().lock().expect("db lock");
        cgear_core::ProjectionStore::update_thread_workspace(db.connection(), &lead_id, &lead_ws)
            .unwrap();
    }

    let scope = cgear_server::mcp::McpRunScope {
        parent_thread_id: lead_id.clone(),
        parent_run_id: lead_run_id,
        session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let svc = cgear_server::mcp::OrchestratorMcpService::new(
        orchestrator,
        registry,
        scope,
    );

    let first = svc
        .call_tool(
            "delegate_task",
            &json!({
                "task": "first snapshot task",
                "clientRequestId": "snap-idem-1",
                "fromSnapshot": {
                    "threadId": lead_id.as_str(),
                    "layerfsCommitId": "lfs-lead-c1"
                }
            }),
        )
        .await
        .expect("first delegate_task");
    let retry = svc
        .call_tool(
            "delegate_task",
            &json!({
                "task": "first snapshot task",
                "clientRequestId": "snap-idem-1",
                "fromSnapshot": {
                    "threadId": lead_id.as_str(),
                    "layerfsCommitId": "lfs-lead-c1"
                }
            }),
        )
        .await
        .expect("retry delegate_task with same clientRequestId and fromSnapshot");
    assert_eq!(retry["taskId"], first["taskId"]);
    assert_eq!(retry["childThreadId"], first["childThreadId"]);
    assert!(
        backend.removed_handles.lock().unwrap().is_empty(),
        "sequential retry should skip duplicate workspace preparation via clientRequestId dedup"
    );

    // Retry with conflicting snapshot commit must still be rejected.
    let err = svc
        .call_tool(
            "delegate_task",
            &json!({
                "task": "conflicting snapshot task",
                "clientRequestId": "snap-idem-1",
                "fromSnapshot": {
                    "threadId": lead_id.as_str(),
                    "layerfsCommitId": "lfs-base-0"
                }
            }),
        )
        .await
        .expect_err("conflicting fromSnapshot commit must fail");
    assert!(
        err.message.contains("different fromSnapshot source"),
        "expected snapshot conflict error, got: {}",
        err.message
    );
}
