use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderAdapter, ProviderAdapterError,
    ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
    ProviderInstanceId, ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderSessionCapabilities, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderStreamingCapabilities, ProviderToolCapabilities,
    ProviderTurnCapabilities, RunId, RuntimeMode, RuntimePolicyEnforcement, SessionId, ThreadId,
    WorkspaceMode,
};
use cgear_core::{Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry};
use cgear_provider_pi::CGEAR_MCP_BEARER_TOKEN_ENV;
use cgear_server::mcp::EAGER_TOOL_NAMES;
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
        Ok(cgear_contracts::ProviderOpenSessionOutput::created("native_launch_test".to_owned()))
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

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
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
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let body_bytes = body.unwrap_or("").as_bytes();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.expect("write head");
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes).await.expect("write body");
    }
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read response");
    let raw = String::from_utf8_lossy(&buf).into_owned();
    let (head, rest) = raw.split_once("\r\n\r\n").expect("split HTTP response");
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .expect("parse status");
    (status, rest.to_owned())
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
    std::fs::write(dir.join("README.md"), "# launch test repo\n").expect("write readme");
    run(&["add", "."]);
    run(&["commit", "-m", "initial"]);
}

async fn setup_server(
    dir: &TempDir,
    repo_dir: &Path,
) -> (
    SocketAddr,
    Orchestrator,
    ProjectId,
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    let db = Database::open(dir.path().join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "launch-test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..OrchestratorConfig::default()
        },
    );
    let registry = ProviderRegistry::new();
    let mock_state = Arc::new(Mutex::new(MockState::default()));
    registry.register(
        Arc::new(MockAdapter {
            instance_id: ProviderInstanceId::new("pi"),
            state: mock_state.clone(),
        }),
        "Pi Mock",
        true,
    );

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
    let server_handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });
    let worker = EffectWorker::start(orch.clone(), registry);
    let worker_handle = tokio::spawn(async move {
        let _keep = worker;
        std::future::pending::<()>().await;
    });

    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Launch Test Project".to_owned(),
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
            title: "Parent Launch Thread".to_owned(),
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

    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id,
            run_id: RunId::generate(),
            text: "start active session".to_owned(),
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
        .expect("start run");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    wait_until(Duration::from_secs(5), || {
        mock_state.lock().expect("mock lock").mcp_token.is_some()
    })
    .await;
    let token = mock_state
        .lock()
        .expect("mock lock")
        .mcp_token
        .clone()
        .expect("mcp token");
    (addr, orch, project_id, token, server_handle, worker_handle)
}

#[tokio::test]
async fn create_threads_launch_and_submit_output_round_trip() {
    let dir = TempDir::new("cgear-mcp-launch-output");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    init_git_repo(&repo_dir);

    let (addr, orch, project_id, token, server_handle, worker_handle) =
        setup_server(&dir, &repo_dir).await;

    // Eager list stays strictly at 5 tools.
    assert_eq!(EAGER_TOOL_NAMES.len(), 5);

    // Deferred catalog discovery finds all 3 tools via tool_search.
    let search = mcp_call_tool(
        addr,
        &token,
        1,
        "tool_search",
        json!({ "query": "launch submit output create_threads" }),
    )
    .await;
    let found_text = search.to_string();
    for expected in ["create_threads", "cgear_thread_launch", "cgear_submit_output"] {
        assert!(
            found_text.contains(expected),
            "expected tool_search to discover `{expected}`, got: {found_text}"
        );
    }

    // create_threads rejects empty and >20 entries.
    let too_many: Vec<Value> = (0..21).map(|i| json!({ "title": format!("T-{i}") })).collect();
    let over_cap = tool_call(
        addr,
        &token,
        2,
        "create_threads",
        json!({ "threads": too_many }),
    )
    .await;
    assert_eq!(over_cap["isError"], true, "expected >20 cap rejection: {over_cap}");

    // create_threads succeeds for valid entries (with and without prompts/schemas).
    let schema = json!({
        "type": "object",
        "required": ["ok", "count"],
        "properties": {
            "ok": { "type": "boolean" },
            "count": { "type": "integer" }
        }
    });
    let created_res = tool_call(
        addr,
        &token,
        3,
        "create_threads",
        json!({
            "projectId": project_id,
            "threads": [
                { "title": "Idle Thread" },
                { "title": "Prompted Thread", "prompt": "say hello" },
                { "title": "Schema Thread", "prompt": "count items", "outputSchema": schema }
            ]
        }),
    )
    .await;
    assert_ne!(created_res["isError"], true, "create_threads failed: {created_res}");
    let created_json: Value = serde_json::from_str(
        created_res["content"][0]["text"].as_str().expect("text"),
    )
    .expect("parse create_threads result");
    let entries = created_json["threads"].as_array().expect("threads array");
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0]["title"], "Idle Thread");
    assert!(entries[0].get("runId").is_none());
    assert!(entries[1]["runId"].as_str().is_some());
    assert!(entries[2]["runId"].as_str().is_some());

    // cgear_thread_launch with root strategy returns workspaceMode = "shared".
    let root_launch = tool_call(
        addr,
        &token,
        4,
        "cgear_thread_launch",
        json!({
            "title": "Root Launch",
            "prompt": "inspect root",
            "workspaceStrategy": "root",
            "outputSchema": schema
        }),
    )
    .await;
    assert_ne!(root_launch["isError"], true, "root launch failed: {root_launch}");
    let root_json: Value = serde_json::from_str(
        root_launch["content"][0]["text"].as_str().expect("text"),
    )
    .expect("parse root launch");
    assert_eq!(root_json["workspaceMode"], "shared");
    let launched_thread_id = ThreadId::new(root_json["threadId"].as_str().expect("threadId"));
    let launched_run_id = RunId::new(root_json["runId"].as_str().expect("runId"));

    // cgear_thread_launch rejects baseRef on root strategy.
    let bad_root = tool_call(
        addr,
        &token,
        5,
        "cgear_thread_launch",
        json!({
            "workspaceStrategy": "root",
            "baseRef": "main"
        }),
    )
    .await;
    assert_eq!(bad_root["isError"], true);

    // cgear_thread_launch with worktree strategy creates a real git worktree.
    let wt_launch = tool_call(
        addr,
        &token,
        6,
        "cgear_thread_launch",
        json!({
            "title": "Worktree Launch",
            "workspaceStrategy": "worktree",
            "baseRef": "main",
            "branch": "feat/launched-worktree"
        }),
    )
    .await;
    assert_ne!(wt_launch["isError"], true, "worktree launch failed: {wt_launch}");
    let wt_json: Value = serde_json::from_str(
        wt_launch["content"][0]["text"].as_str().expect("text"),
    )
    .expect("parse worktree launch");
    assert_eq!(wt_json["workspaceMode"], "worktree");
    let wt_thread_id = ThreadId::new(wt_json["threadId"].as_str().expect("threadId"));
    let wt_shell = orch
        .get_thread_shell(&wt_thread_id)
        .expect("get wt shell")
        .expect("wt shell exists");
    let ws = wt_shell.workspace.expect("worktree binding");
    assert_eq!(ws.mode, WorkspaceMode::Worktree);
    assert!(Path::new(&ws.root_path).exists(), "worktree path must exist");

    // cgear_submit_output rejects schema mismatch and accepts valid structured output.
    let bad_submit = tool_call(
        addr,
        &token,
        7,
        "cgear_submit_output",
        json!({
            "threadId": launched_thread_id,
            "runId": launched_run_id,
            "output": { "ok": "yes", "count": 3 }
        }),
    )
    .await;
    assert_eq!(bad_submit["isError"], true, "expected mismatch rejection: {bad_submit}");

    let good_submit = tool_call(
        addr,
        &token,
        8,
        "cgear_submit_output",
        json!({
            "threadId": launched_thread_id,
            "runId": launched_run_id,
            "output": { "ok": true, "count": 3 }
        }),
    )
    .await;
    assert_ne!(good_submit["isError"], true, "submit failed: {good_submit}");
    let persisted = {
        let db = orch.db().lock().expect("db lock");
        ProjectionStore::get_run(db.connection(), &launched_run_id)
            .expect("get run")
            .expect("run exists")
    };
    assert_eq!(
        persisted.structured_output,
        Some(json!({ "ok": true, "count": 3 }))
    );

    worker_handle.abort();
    server_handle.abort();
}
