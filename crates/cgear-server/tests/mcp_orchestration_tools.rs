use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, EnvironmentId, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, PeerLinkId, PeerLinkRecord, ProjectId,
    ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities, ProviderCapabilities,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderModelInfo, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderSessionCapabilities, ProviderStartTurnInput, ProviderSteerTurnInput,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities, RunId,
    RunStatus, RuntimeMode, RuntimePolicyEnforcement, SessionId, ThreadId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, PeerStore, ProviderRegistry,
};
use cgear_provider_pi::CGEAR_MCP_BEARER_TOKEN_ENV;
use cgear_server::mcp::{MAX_PROXY_SCHEMA_BYTES, MCP_TOOL_EXPOSURE_HEADER};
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
    events_tx: Option<tokio::sync::mpsc::UnboundedSender<ProviderEvent>>,
}

#[derive(Clone)]
struct MockAdapter {
    instance_id: ProviderInstanceId,
    state: Arc<Mutex<MockState>>,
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
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock Model".to_owned()),
            description: None,
            context_window: Some(64_000),
            options: Vec::new(),
            is_default: Some(true),
        }])
    }

    async fn open_session(&self, input: ProviderOpenSessionInput,
        events: tokio::sync::mpsc::UnboundedSender<ProviderEvent>,
    ) -> Result<cgear_contracts::ProviderOpenSessionOutput, ProviderAdapterError> {
        let mut state = self.state.lock().expect("mock lock");
        if let Some(token) = input.runtime_policy.env.get(CGEAR_MCP_BEARER_TOKEN_ENV) {
            state.mcp_token = Some(token.clone());
        }
        state.events_tx = Some(events);
        Ok(cgear_contracts::ProviderOpenSessionOutput::created("native_mock_thread".to_owned()))
    }

    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        let tx = self.state.lock().expect("mock lock").events_tx.clone();
        if let Some(tx) = tx {
            let _ = tx.send(ProviderEvent::TurnStarted {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: Some("turn-1".to_owned()),
                started_at: IsoDateTime::now(),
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

    async fn close_session(
        &self,
        _session_id: &SessionId,
    ) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

async fn http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.expect("connect server");
    let body_bytes = body.unwrap_or("").as_bytes();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n");
    for (name, value) in headers {
        req.push_str(&format!("{name}: {value}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body_bytes.len()
        ));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.expect("write headers");
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes).await.expect("write body");
    }
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.expect("read response");
    let text = String::from_utf8_lossy(&resp).into_owned();
    let (head, rest) = text.split_once("\r\n\r\n").expect("http response separator");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status");
    (status, rest.to_owned())
}

async fn mcp_list_tools(
    addr: SocketAddr,
    token: &str,
    exposure_header: Option<&str>,
) -> Vec<Value> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/list",
        "params": {}
    })
    .to_string();
    let auth = format!("Bearer {token}");
    let mut headers = vec![("Authorization", auth.as_str())];
    if let Some(exposure) = exposure_header {
        headers.push((MCP_TOOL_EXPOSURE_HEADER, exposure));
    }
    let (status, raw) = http_request(addr, "POST", "/mcp", &headers, Some(&body)).await;
    assert_eq!(status, 200, "MCP tools/list failed: {raw}");
    let parsed: Value = serde_json::from_str(&raw).expect("parse MCP tools/list");
    parsed["result"]["tools"]
        .as_array()
        .cloned()
        .expect("tools array")
}

async fn mcp_call_tool(addr: SocketAddr, token: &str, id: i64, name: &str, args: Value) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": args
        }
    })
    .to_string();
    let auth = format!("Bearer {token}");
    let (status, raw) = http_request(
        addr,
        "POST",
        "/mcp",
        &[("Authorization", auth.as_str())],
        Some(&body),
    )
    .await;
    assert_eq!(status, 200, "MCP HTTP failed: {raw}");
    let parsed: Value = serde_json::from_str(&raw).expect("parse MCP JSON");
    parsed["result"].clone()
}

async fn tool_call(addr: SocketAddr, token: &str, id: i64, target: &str, args: Value) -> Value {
    mcp_call_tool(
        addr,
        token,
        id,
        "tool_call",
        json!({ "name": target, "arguments": args }),
    )
    .await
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

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("run git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test User"]);
    std::fs::write(dir.join("README.md"), "# demo repo\n").expect("write readme");
    run(&["add", "."]);
    run(&["commit", "-m", "initial"]);
}

async fn setup_server(
    dir: &TempDir,
    repo_dir: &Path,
) -> (
    SocketAddr,
    Orchestrator,
    Arc<Mutex<MockState>>,
    ProjectId,
    ThreadId,
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    let db = Database::open(dir.path().join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "mcp-test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..OrchestratorConfig::default()
        },
    );
    let registry = ProviderRegistry::new();
    let mock_state = Arc::new(Mutex::new(MockState::default()));
    let adapter = MockAdapter {
        instance_id: ProviderInstanceId::new("pi"),
        state: mock_state.clone(),
    };
    registry.register(Arc::new(adapter), "Pi Mock", true);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new_with_worktrees_root(
        orch.clone(),
        registry.clone(),
        addr,
        dir.path().join("worktrees"),
    );
    let server_state = state.clone();
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, server_state).await;
    });
    let worker = EffectWorker::start(orch.clone(), registry.clone());
    let worker_handle = tokio::spawn(async move {
        let _keep = worker;
        std::future::pending::<()>().await;
    });

    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "MCP Test Project".to_owned(),
            workspace_root: repo_dir.to_string_lossy().into_owned(),
            default_model_selection: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock-model".to_owned(),
                options: Vec::new(),
            }),
        })
        .await
        .expect("create project");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Parent MCP Thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock-model".to_owned(),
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
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let initial_run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: initial_run_id.clone(),
            text: "start active session".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("start run");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        let token_ready = mock_state.lock().expect("mock lock").mcp_token.is_some();
        if !token_ready {
            return false;
        }
        let db = orch.db().lock().expect("db lock");
        cgear_core::ProjectionStore::get_run(db.connection(), &initial_run_id)
            .ok()
            .flatten()
            .is_some_and(|r| r.status == RunStatus::Running)
    })
    .await;
    let token = mock_state
        .lock()
        .expect("mock lock")
        .mcp_token
        .clone()
        .expect("mcp token");

    (
        addr,
        orch,
        mock_state,
        project_id,
        thread_id,
        token,
        server_handle,
        worker_handle,
    )
}

#[tokio::test]
async fn mcp_exposure_tool_search_budget_and_tool_call_ergonomics() {
    let dir = TempDir::new("cgear-mcp-exposure");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    init_git_repo(&repo_dir);
    let (addr, _orch, _mock, _project_id, _thread_id, token, server_handle, worker_handle) =
        setup_server(&dir, &repo_dir).await;

    // Default tools/list returns only the 5 eager tools.
    let eager_tools = mcp_list_tools(addr, &token, None).await;
    let eager_names: Vec<&str> = eager_tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(eager_names.len(), 5, "unexpected eager tools: {eager_names:?}");

    // `x-cgear-mcp-tool-exposure: full` exposes every enabled tool directly.
    let full_tools = mcp_list_tools(addr, &token, Some("full")).await;
    let full_names: Vec<&str> = full_tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(full_names.len() > eager_names.len());
    for expected in [
        "list_scheduled_tasks",
        "delete_scheduled_task",
        "run_scheduled_task_now",
        "cgear_queue",
        "cgear_thread_search",
        "cgear_thread_update",
        "cgear_thread_configure",
        "cgear_thread_transfer",
        "cgear_thread_handoff",
        "cgear_environment_links",
        "cgear_thread_force_stop",
        "cgear_thread_wait",
        "cgear_background_wait",
        "cgear_project_list",
        "cgear_project_read",
        "cgear_worktree_list",
        "cgear_worktree_status",
    ] {
        assert!(
            full_names.contains(&expected),
            "full exposure missing `{expected}`: {full_names:?}"
        );
    }

    // Empty-query tool_search stays within MAX_PROXY_SCHEMA_BYTES.
    let empty_search = mcp_call_tool(addr, &token, 2, "tool_search", json!({})).await;
    assert_eq!(empty_search["isError"], false, "{empty_search}");
    let sc = &empty_search["structuredContent"];
    let bytes = serde_json::to_vec(sc).expect("serialize").len();
    assert!(
        bytes <= MAX_PROXY_SCHEMA_BYTES,
        "empty-query tool_search exceeded budget: {bytes} > {MAX_PROXY_SCHEMA_BYTES}"
    );
    assert!(
        sc["tools"].as_array().is_some_and(|arr| !arr.is_empty()),
        "empty-query tool_search returned no tools"
    );

    // tool_call strips undeclared toolSummary cleanly.
    let project_list = tool_call(
        addr,
        &token,
        3,
        "cgear_project_list",
        json!({ "toolSummary": "List projects" }),
    )
    .await;
    assert_eq!(project_list["isError"], false, "{project_list}");

    // tool_call appends Expected inputSchema on invalid_request errors.
    let invalid_call = tool_call(addr, &token, 4, "cgear_project_read", json!({})).await;
    assert_eq!(invalid_call["isError"], true, "{invalid_call}");
    let err_msg = invalid_call["structuredContent"]["error"]["message"]
        .as_str()
        .expect("error message");
    assert!(
        err_msg.contains("Expected inputSchema:"),
        "expected schema echo in error message: {err_msg}"
    );
    assert!(
        err_msg.contains("projectId"),
        "expected required field in echoed schema: {err_msg}"
    );

    worker_handle.abort();
    server_handle.abort();
}

#[tokio::test]
async fn mcp_scheduler_tools_create_update_list_run_and_delete() {
    let dir = TempDir::new("cgear-mcp-sched");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    init_git_repo(&repo_dir);
    let (addr, orch, _mock, project_id, thread_id, token, server_handle, worker_handle) =
        setup_server(&dir, &repo_dir).await;

    // Create scheduled task with new_thread strategy.
    let created = tool_call(
        addr,
        &token,
        10,
        "schedule_task",
        json!({
            "name": "Morning Digest",
            "prompt": "Summarize overnight changes",
            "cronExpression": "0 9 * * *",
            "threadStrategy": "new_thread"
        }),
    )
    .await;
    assert_eq!(created["isError"], false, "{created}");
    let task_id = created["structuredContent"]["id"]
        .as_str()
        .expect("task id")
        .to_owned();
    assert_eq!(created["structuredContent"]["threadStrategy"], "new_thread");
    assert_eq!(created["structuredContent"]["enabled"], true);

    // Update existing task in place (pause + rename + switch to reuse).
    let updated = tool_call(
        addr,
        &token,
        11,
        "schedule_task",
        json!({
            "scheduledTaskId": task_id,
            "name": "Daily Digest",
            "enabled": false,
            "threadStrategy": "reuse",
            "threadId": thread_id
        }),
    )
    .await;
    assert_eq!(updated["isError"], false, "{updated}");
    assert_eq!(updated["structuredContent"]["name"], "Daily Digest");
    assert_eq!(updated["structuredContent"]["enabled"], false);
    assert_eq!(updated["structuredContent"]["threadStrategy"], "reuse");
    assert_eq!(updated["structuredContent"]["prompt"], "Summarize overnight changes");

    // List scheduled tasks.
    let listed = tool_call(
        addr,
        &token,
        12,
        "list_scheduled_tasks",
        json!({ "projectId": project_id }),
    )
    .await;
    assert_eq!(listed["isError"], false, "{listed}");
    let tasks = listed["structuredContent"]["tasks"]
        .as_array()
        .expect("tasks array");
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["id"], task_id);

    // Run scheduled task now.
    let ran = tool_call(
        addr,
        &token,
        13,
        "run_scheduled_task_now",
        json!({ "taskId": task_id }),
    )
    .await;
    assert_eq!(ran["isError"], false, "{ran}");
    assert_eq!(ran["structuredContent"]["taskId"], task_id);
    assert_eq!(ran["structuredContent"]["threadId"], thread_id.to_string());
    let dispatched_run_id = ran["structuredContent"]["runId"]
        .as_str()
        .expect("dispatched run id");
    let runs = {
        let db = orch.db().lock().expect("db lock");
        cgear_core::ProjectionStore::list_runs(db.connection(), &thread_id).expect("list runs")
    };
    assert!(runs.iter().any(|r| r.id.as_str() == dispatched_run_id));

    // Delete scheduled task.
    let deleted = tool_call(
        addr,
        &token,
        14,
        "delete_scheduled_task",
        json!({ "scheduledTaskId": task_id }),
    )
    .await;
    assert_eq!(deleted["isError"], false, "{deleted}");
    assert_eq!(deleted["structuredContent"]["deleted"], true);

    let after = tool_call(addr, &token, 15, "list_scheduled_tasks", json!({})).await;
    assert_eq!(after["isError"], false, "{after}");
    assert!(
        after["structuredContent"]["tasks"]
            .as_array()
            .expect("tasks")
            .is_empty()
    );

    worker_handle.abort();
    server_handle.abort();
}

#[tokio::test]
async fn mcp_queue_thread_peer_project_and_worktree_tools() {
    let dir = TempDir::new("cgear-mcp-orch");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    init_git_repo(&repo_dir);
    let (addr, orch, _mock, project_id, thread_id, token, server_handle, worker_handle) =
        setup_server(&dir, &repo_dir).await;

    // Enqueue a follow-up run on the active parent thread.
    let queued_run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: queued_run_id.clone(),
            text: "queued needle message".to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: true,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        })
        .await
        .expect("enqueue message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    // cgear_queue list / read / edit / cancel.
    let q_list = tool_call(addr, &token, 20, "cgear_queue", json!({ "action": "list" })).await;
    assert_eq!(q_list["isError"], false, "{q_list}");
    let q_items = q_list["structuredContent"]["items"]
        .as_array()
        .expect("queue items");
    assert_eq!(q_items.len(), 1);
    assert_eq!(q_items[0]["runId"], queued_run_id.to_string());

    let q_read = tool_call(
        addr,
        &token,
        21,
        "cgear_queue",
        json!({ "action": "read", "runId": queued_run_id }),
    )
    .await;
    assert_eq!(q_read["isError"], false, "{q_read}");
    assert_eq!(q_read["structuredContent"]["text"], "queued needle message");

    let q_edit = tool_call(
        addr,
        &token,
        22,
        "cgear_queue",
        json!({ "action": "edit", "runId": queued_run_id, "text": "edited needle message" }),
    )
    .await;
    assert_eq!(q_edit["isError"], false, "{q_edit}");

    let q_read_after = tool_call(
        addr,
        &token,
        23,
        "cgear_queue",
        json!({ "action": "read", "runId": queued_run_id }),
    )
    .await;
    assert_eq!(q_read_after["structuredContent"]["text"], "edited needle message");

    let q_cancel = tool_call(
        addr,
        &token,
        24,
        "cgear_queue",
        json!({ "action": "cancel", "runId": queued_run_id }),
    )
    .await;
    assert_eq!(q_cancel["isError"], false, "{q_cancel}");
    let cancelled_run = {
        let db = orch.db().lock().expect("db lock");
        cgear_core::ProjectionStore::get_run(db.connection(), &queued_run_id)
            .expect("get run")
            .expect("run exists")
    };
    assert_eq!(cancelled_run.status, RunStatus::Cancelled);

    // cgear_thread_search finds message text in the current project.
    let search = tool_call(
        addr,
        &token,
        25,
        "cgear_thread_search",
        json!({ "query": "Parent MCP", "limit": 5 }),
    )
    .await;
    assert_eq!(search["isError"], false, "{search}");
    let hits = search["structuredContent"]["hits"]
        .as_array()
        .expect("search hits");
    assert!(
        hits.iter().any(|h| h["threadId"] == thread_id.to_string()),
        "expected parent thread in search hits: {hits:?}"
    );

    // cgear_thread_update (rename + pin).
    let updated = tool_call(
        addr,
        &token,
        26,
        "cgear_thread_update",
        json!({ "title": "Renamed Parent Thread", "pinned": true }),
    )
    .await;
    assert_eq!(updated["isError"], false, "{updated}");
    assert_eq!(updated["structuredContent"]["thread"]["title"], "Renamed Parent Thread");
    assert!(
        updated["structuredContent"]["thread"]["pinnedAt"].is_string(),
        "expected pinnedAt timestamp after pinning: {updated}"
    );

    // cgear_thread_configure read, update within ceiling, and reject above ceiling.
    let cfg_read = tool_call(addr, &token, 27, "cgear_thread_configure", json!({})).await;
    assert_eq!(cfg_read["isError"], false, "{cfg_read}");
    assert_eq!(cfg_read["structuredContent"]["runtimeMode"], "auto");

    let cfg_denied = tool_call(
        addr,
        &token,
        28,
        "cgear_thread_configure",
        json!({ "runtimeMode": "full-access" }),
    )
    .await;
    assert_eq!(cfg_denied["isError"], true, "{cfg_denied}");

    let cfg_ok = tool_call(
        addr,
        &token,
        29,
        "cgear_thread_configure",
        json!({ "interactionMode": "plan" }),
    )
    .await;
    assert_eq!(cfg_ok["isError"], false, "{cfg_ok}");
    assert_eq!(cfg_ok["structuredContent"]["interactionMode"], "plan");

    // cgear_thread_transfer fork & merge_back on an idle thread in the same project.
    let idle_thread_id = ThreadId::generate();
    let create_idle = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: idle_thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Idle Source Thread".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock-model".to_owned(),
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
        .expect("create idle thread");
    assert_eq!(create_idle.status, CommandReceiptStatus::Accepted);

    let forked = tool_call(
        addr,
        &token,
        30,
        "cgear_thread_transfer",
        json!({ "action": "fork", "threadId": idle_thread_id, "title": "Forked Child" }),
    )
    .await;
    assert_eq!(forked["isError"], false, "{forked}");
    let fork_id = forked["structuredContent"]["targetThreadId"]
        .as_str()
        .expect("fork id")
        .to_owned();

    let merged = tool_call(
        addr,
        &token,
        31,
        "cgear_thread_transfer",
        json!({
            "action": "merge_back",
            "threadId": fork_id,
            "summary": "merged findings back"
        }),
    )
    .await;
    assert_eq!(merged["isError"], false, "{merged}");

    // cgear_environment_links returns seeded active peer links without exposing secrets.
    {
        let db = orch.db().lock().expect("db lock");
        let link = PeerLinkRecord {
            id: PeerLinkId::new("link-peer-1"),
            peer_environment_id: EnvironmentId::new("env-peer-1"),
            peer_name: "Peer Workstation".to_owned(),
            peer_base_url: "http://127.0.0.1:9999".to_owned(),
            max_runtime_mode: RuntimeMode::Auto,
            access_token_hint: "tok_hint".to_owned(),
            created_at: IsoDateTime::now(),
            revoked_at: None,
            last_checked_at: None,
            last_reachable_at: None,
            last_error: None,
        };
        PeerStore::insert_peer_link(db.connection(), &link, "secret-raw-token")
            .expect("insert peer link");
    }
    let links = tool_call(addr, &token, 32, "cgear_environment_links", json!({})).await;
    assert_eq!(links["isError"], false, "{links}");
    let link_arr = links["structuredContent"]["links"]
        .as_array()
        .expect("links array");
    assert_eq!(link_arr.len(), 1);
    assert_eq!(link_arr[0]["peerEnvironmentId"], "env-peer-1");
    assert!(
        !links.to_string().contains("secret-raw-token"),
        "peer link output must never leak raw token"
    );

    // cgear_project_list & cgear_project_read.
    let proj_list = tool_call(addr, &token, 33, "cgear_project_list", json!({})).await;
    assert_eq!(proj_list["isError"], false, "{proj_list}");
    assert_eq!(
        proj_list["structuredContent"]["projects"]
            .as_array()
            .expect("projects")
            .len(),
        1
    );

    let proj_read = tool_call(
        addr,
        &token,
        34,
        "cgear_project_read",
        json!({ "projectId": project_id }),
    )
    .await;
    assert_eq!(proj_read["isError"], false, "{proj_read}");
    assert_eq!(proj_read["structuredContent"]["id"], project_id.to_string());

    // cgear_worktree_list & cgear_worktree_status.
    let wt_list = tool_call(addr, &token, 35, "cgear_worktree_list", json!({})).await;
    assert_eq!(wt_list["isError"], false, "{wt_list}");
    assert_eq!(wt_list["structuredContent"]["isRepo"], true);
    assert_eq!(wt_list["structuredContent"]["currentBranch"], "main");

    let wt_status = tool_call(addr, &token, 36, "cgear_worktree_status", json!({})).await;
    assert_eq!(wt_status["isError"], false, "{wt_status}");
    assert_eq!(wt_status["structuredContent"]["branch"], "main");
    assert_eq!(wt_status["structuredContent"]["attached"], false);

    worker_handle.abort();
    server_handle.abort();
}

#[tokio::test]
async fn mcp_force_stop_thread_wait_and_background_wait_tools() {
    let dir = TempDir::new("cgear-mcp-wait-force-stop");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    init_git_repo(&repo_dir);
    let (addr, orch, mock_state, project_id, parent_thread_id, token, server_handle, worker_handle) =
        setup_server(&dir, &repo_dir).await;

    // Create a child thread with an already-settled run to verify immediate cgear_thread_wait return.
    let target_thread_id = ThreadId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: target_thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Wait Target".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock-model".to_owned(),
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
        .expect("create target thread")
        .status,
        CommandReceiptStatus::Accepted
    );

    let settled_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: target_thread_id.clone(),
            run_id: settled_run_id.clone(),
            text: "quick answer".to_owned(),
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
        .expect("send settled run")
        .status,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TextDelta {
        thread_id: target_thread_id.clone(),
        run_id: settled_run_id.clone(),
        item_id: cgear_contracts::TurnItemId::generate(),
        delta: "final settled answer".to_owned(),
    })
    .await
    .expect("emit settled text");
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: target_thread_id.clone(),
        run_id: settled_run_id.clone(),
        native_turn_id: None,
        summary: Some("final settled answer".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle run");

    // Immediate return on already-settled run.
    let immediate = tool_call(
        addr,
        &token,
        50,
        "cgear_thread_wait",
        json!({ "threadId": target_thread_id, "runId": settled_run_id, "timeoutMs": 5000 }),
    )
    .await;
    assert_eq!(immediate["isError"], false, "{immediate}");
    assert_eq!(immediate["structuredContent"]["settled"], true);
    assert_eq!(immediate["structuredContent"]["timedOut"], false);
    assert_eq!(immediate["structuredContent"]["status"], "completed");
    assert_eq!(immediate["structuredContent"]["summary"], "final settled answer");

    // Event-driven wait on an active run settles as soon as TurnSettled is ingested.
    let active_run_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: target_thread_id.clone(),
            run_id: active_run_id.clone(),
            text: "async answer".to_owned(),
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
        .expect("send active run")
        .status,
        CommandReceiptStatus::Accepted
    );
    let orch_bg = orch.clone();
    let tid_bg = target_thread_id.clone();
    let rid_bg = active_run_id.clone();
    let settler = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = orch_bg
            .ingest_provider_event(ProviderEvent::TextDelta {
                thread_id: tid_bg.clone(),
                run_id: rid_bg.clone(),
                item_id: cgear_contracts::TurnItemId::generate(),
                delta: "event-driven done".to_owned(),
            })
            .await;
        let _ = orch_bg
            .ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: tid_bg,
                run_id: rid_bg,
                native_turn_id: None,
                summary: Some("event-driven done".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await;
    });
    let waited = tool_call(
        addr,
        &token,
        51,
        "cgear_thread_wait",
        json!({ "threadId": target_thread_id, "timeoutMs": 5000 }),
    )
    .await;
    settler.await.expect("settler joined");
    assert_eq!(waited["isError"], false, "{waited}");
    assert_eq!(waited["structuredContent"]["settled"], true);
    assert_eq!(waited["structuredContent"]["timedOut"], false);
    assert_eq!(waited["structuredContent"]["runId"], active_run_id.to_string());
    assert_eq!(waited["structuredContent"]["summary"], "event-driven done");

    // cgear_thread_wait times out cleanly on a still-running turn.
    let timed_out = tool_call(
        addr,
        &token,
        52,
        "cgear_thread_wait",
        json!({ "threadId": parent_thread_id, "timeoutMs": 60 }),
    )
    .await;
    assert_eq!(timed_out["isError"], false, "{timed_out}");
    assert_eq!(timed_out["structuredContent"]["settled"], false);
    assert_eq!(timed_out["structuredContent"]["timedOut"], true);

    // cgear_background_wait reports notFound immediately when all taskIds are unknown.
    let unknown_only = tool_call(
        addr,
        &token,
        53,
        "cgear_background_wait",
        json!({ "taskIds": ["task_does_not_exist"], "timeoutMs": 1000 }),
    )
    .await;
    assert_eq!(unknown_only["isError"], false, "{unknown_only}");
    assert_eq!(unknown_only["structuredContent"]["timedOut"], false);
    assert_eq!(unknown_only["structuredContent"]["tasks"][0]["notFound"], true);

    // cgear_background_wait waits event-driven for a delegated task to complete and keeps notFound sibling.
    let parent_run_id = orch
        .get_thread_shell(&parent_thread_id)
        .expect("get parent")
        .expect("parent exists")
        .active_run_id
        .expect("parent active run");
    let (delegated, _) = orch
        .create_delegated_task(cgear_core::CreateDelegatedTaskInput {
            command_id: None,
            task_id: None,
            parent_thread_id: parent_thread_id.clone(),
            parent_run_id,
            title: "Background Child".to_owned(),
            task: "finish soon".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "mock-model".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
        })
        .await
        .expect("create delegated task");
    let child_thread_id = delegated.child_thread_id.clone();
    let child_run_id = delegated.child_run_id.clone().expect("child run");
    let orch_task_bg = orch.clone();
    let task_settler = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = orch_task_bg
            .ingest_provider_event(ProviderEvent::TurnSettled {
                thread_id: child_thread_id,
                run_id: child_run_id,
                native_turn_id: None,
                summary: Some("child finished cleanly".to_owned()),
                usage: None,
                completed_at: IsoDateTime::now(),
            })
            .await;
    });
    let bg_wait = tool_call(
        addr,
        &token,
        54,
        "cgear_background_wait",
        json!({
            "taskIds": [delegated.task_id, "missing_task_id"],
            "timeoutMs": 5000
        }),
    )
    .await;
    task_settler.await.expect("task settler joined");
    assert_eq!(bg_wait["isError"], false, "{bg_wait}");
    assert_eq!(bg_wait["structuredContent"]["timedOut"], false);
    let tasks = bg_wait["structuredContent"]["tasks"]
        .as_array()
        .expect("tasks array");
    assert_eq!(tasks.len(), 2);
    assert_eq!(tasks[0]["taskId"], delegated.task_id.to_string());
    assert_eq!(tasks[0]["status"], "completed");
    assert_eq!(tasks[0]["summary"], "child finished cleanly");
    assert_eq!(tasks[1]["taskId"], "missing_task_id");
    assert_eq!(tasks[1]["notFound"], true);

    // cgear_thread_force_stop rejects stale runId, then stops the active run cleanly.
    let stale_stop = tool_call(
        addr,
        &token,
        55,
        "cgear_thread_force_stop",
        json!({ "threadId": parent_thread_id, "runId": "run_stale_guard" }),
    )
    .await;
    assert_eq!(stale_stop["isError"], true, "{stale_stop}");

    let force_stop = tool_call(
        addr,
        &token,
        56,
        "cgear_thread_force_stop",
        json!({ "threadId": parent_thread_id }),
    )
    .await;
    assert_eq!(force_stop["isError"], false, "{force_stop}");
    assert_eq!(force_stop["structuredContent"]["status"], "accepted");
    let stopped_shell = orch
        .get_thread_shell(&parent_thread_id)
        .expect("get parent")
        .expect("parent exists");
    assert!(stopped_shell.active_run_id.is_none());
    assert!(stopped_shell.queue_held);
    let _ = mock_state;

    worker_handle.abort();
    server_handle.abort();
}
