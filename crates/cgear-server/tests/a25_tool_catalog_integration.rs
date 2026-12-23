//! Isolated integration tests for A25 MCP tool catalog consistency, live instance
//! capability gating, refresh consistency, subagent visibility, DB-backed scope
//! re-validation, and cross-project/thread isolation.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderAdapter, ProviderAdapterError, ProviderApprovalCapabilities,
    ProviderCapabilities, ProviderDriverKind, ProviderInstanceId, ProviderInterruptTurnInput,
    ProviderModelInfo, ProviderOpenSessionInput, ProviderRespondRequestInput,
    ProviderSessionCapabilities, ProviderStartTurnInput, ProviderSteerTurnInput,
    ProviderStreamingCapabilities, ProviderToolCapabilities, ProviderTurnCapabilities, RunId,
    RuntimeMode, RuntimePolicyEnforcement, SessionId, ThreadId, WorkspaceMode,
};
use cgear_core::{Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_provider_pi::CGEAR_MCP_BEARER_TOKEN_ENV;
use cgear_server::mcp::{MAX_PROXY_SCHEMA_BYTES, MAX_TOOL_SEARCH_RESULTS};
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

#[derive(Clone)]
struct MockProvider {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    supports_mcp_tools: bool,
}

impl MockProvider {
    fn new(instance_id: &str, driver: ProviderDriverKind, supports_mcp_tools: bool) -> Self {
        Self {
            instance_id: ProviderInstanceId::new(instance_id),
            driver,
            supports_mcp_tools,
        }
    }
}

#[async_trait]
impl ProviderAdapter for MockProvider {
    fn instance_id(&self) -> &ProviderInstanceId {
        &self.instance_id
    }

    fn driver(&self) -> ProviderDriverKind {
        self.driver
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
                supports_mcp_tools: self.supports_mcp_tools,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: false,
                supports_file_change_approval: false,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::ClientBoundary,
        }
    }

    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        Ok(vec![ProviderModelInfo {
            id: "mock-model".to_owned(),
            label: Some("Mock model".to_owned()),
            description: None,
            options: Vec::new(),
            context_window: Some(128_000),
            is_default: Some(true),
        }])
    }

    async fn open_session(
        &self,
        _input: ProviderOpenSessionInput,
        _events: tokio::sync::mpsc::UnboundedSender<cgear_contracts::ProviderEvent>,
    ) -> Result<String, ProviderAdapterError> {
        Ok("mock-native".to_owned())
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

    async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        Ok(())
    }
}

struct Harness {
    _dir: TempDir,
    addr: SocketAddr,
    state: AppState,
    server: tokio::task::JoinHandle<()>,
}

impl Harness {
    async fn start(prefix: &str) -> Self {
        let dir = TempDir::new(prefix);
        let db = Database::open(dir.path().join("cgear.db")).expect("open temp db");
        let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
        let registry = ProviderRegistry::new();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let state = AppState::new(orchestrator, registry, addr);
        let server_state = state.clone();
        let server = tokio::spawn(async move {
            let _ = start_server(listener, server_state).await;
        });
        Self {
            _dir: dir,
            addr,
            state,
            server,
        }
    }

    fn workspace_dir(&self, name: &str) -> PathBuf {
        let path = self._dir.path().join(name);
        std::fs::create_dir_all(&path).expect("mkdir workspace");
        path
    }

    async fn create_project(&self, id: &str, title: &str, root: &Path) -> ProjectId {
        let project_id = ProjectId::new(id);
        let receipt = self
            .state
            .orchestrator
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: title.to_owned(),
                workspace_root: root.to_string_lossy().into_owned(),
                default_model_selection: None,
            })
            .await
            .expect("create project");
        assert_eq!(receipt.status, cgear_contracts::CommandReceiptStatus::Accepted);
        project_id
    }

    async fn create_thread_with_run(
        &self,
        project_id: &ProjectId,
        thread_id: &str,
        instance_id: &str,
        runtime_mode: RuntimeMode,
    ) -> (ThreadId, RunId, String) {
        let tid = ThreadId::new(thread_id);
        let run_id = RunId::generate();
        let create = self
            .state
            .orchestrator
            .dispatch(OrchestrationCommand::ThreadCreate {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                project_id: project_id.clone(),
                title: format!("Thread {thread_id}"),
                model_selection: ModelSelection {
                    instance_id: ProviderInstanceId::new(instance_id),
                    model: "mock-model".to_owned(),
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
                link_origin: None,
            })
            .await
            .expect("create thread");
        assert_eq!(create.status, cgear_contracts::CommandReceiptStatus::Accepted);

        let send = self
            .state
            .orchestrator
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: tid.clone(),
                run_id: run_id.clone(),
                text: "Start run".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: false,
                attachments: Vec::new(),
            })
            .await
            .expect("send message");
        assert_eq!(send.status, cgear_contracts::CommandReceiptStatus::Accepted);

        let env = self
            .state
            .mcp_registry
            .prepare_run(&tid, &run_id)
            .await
            .expect("prepare mcp run");
        let token = env.env[CGEAR_MCP_BEARER_TOKEN_ENV].clone();
        (tid, run_id, token)
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn mcp_post(addr: SocketAddr, token: Option<&str>, payload: &Value) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let body = payload.to_string();
    let mut req = format!(
        "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    if let Some(tok) = token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(&body);
    stream.write_all(req.as_bytes()).await.expect("write");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read");
    let raw = String::from_utf8_lossy(&buf);
    let (head, rest) = raw.split_once("\r\n\r\n").expect("http framing");
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .expect("status");
    let json = serde_json::from_str(rest).unwrap_or_else(|_| json!({ "raw": rest }));
    (status, json)
}

async fn mcp_list(addr: SocketAddr, token: &str) -> Vec<String> {
    let (status, body) = mcp_post(
        addr,
        Some(token),
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    assert_eq!(status, 200, "tools/list failed: {body}");
    body["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str().map(str::to_owned))
        .collect()
}

async fn mcp_call(addr: SocketAddr, token: &str, name: &str, args: Value) -> Value {
    let (status, body) = mcp_post(
        addr,
        Some(token),
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": name, "arguments": args }
        }),
    )
    .await;
    assert_eq!(status, 200, "tools/call({name}) HTTP failed: {body}");
    body["result"].clone()
}

#[tokio::test]
async fn instance_capability_gating_and_refresh_consistency() {
    let h = Harness::start("cgear-a25-cap").await;
    h.state.registry.register(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );
    h.state.registry.register(
        Arc::new(MockProvider::new("codex", ProviderDriverKind::Codex, false)),
        "Codex",
        true,
    );

    let ws = h.workspace_dir("proj");
    let proj = h.create_project("proj_a", "Proj A", &ws).await;
    let (_t_pi, _r_pi, tok_pi) = h
        .create_thread_with_run(&proj, "thread_pi", "pi", RuntimeMode::Auto)
        .await;
    let (_t_codex, _r_codex, tok_codex) = h
        .create_thread_with_run(&proj, "thread_codex", "codex", RuntimeMode::Auto)
        .await;

    let (_, _, unknown) = h
        .create_thread_with_run(&proj, "thread_missing", "missing", RuntimeMode::Auto)
        .await;
    assert_eq!(mcp_list(h.addr, &unknown).await, vec!["orchestrator_capabilities"]);
    let blocked = mcp_call(h.addr, &unknown, "cgear_thread_list", json!({})).await;
    assert_eq!(blocked["isError"], true, "{blocked}");

    // Healthy Pi instance exposes full eager & deferred catalog.
    let mut pi_listed = mcp_list(h.addr, &tok_pi).await;
    pi_listed.sort();
    assert_eq!(
        pi_listed,
        vec![
            "delegate_task",
            "orchestrator_capabilities",
            "task_status",
            "tool_call",
            "tool_search",
        ]
    );
    let pi_cap = mcp_call(h.addr, &tok_pi, "orchestrator_capabilities", json!({})).await;
    assert_eq!(pi_cap["isError"], false, "{pi_cap}");
    assert_eq!(pi_cap["structuredContent"]["toolCatalog"]["instanceStatus"], "ready");
    assert_eq!(
        pi_cap["structuredContent"]["toolCatalog"]["toolOverridesSupported"],
        false
    );
    let pi_list_call = mcp_call(h.addr, &tok_pi, "cgear_thread_list", json!({})).await;
    assert_eq!(pi_list_call["isError"], false, "{pi_list_call}");

    // Codex instance with supports_mcp_tools=false only lists orchestrator_capabilities
    // and rejects all other tools consistently (direct & via tool_call).
    let codex_listed = mcp_list(h.addr, &tok_codex).await;
    assert_eq!(codex_listed, vec!["orchestrator_capabilities"]);
    let codex_cap = mcp_call(h.addr, &tok_codex, "orchestrator_capabilities", json!({})).await;
    assert_eq!(codex_cap["isError"], false, "{codex_cap}");
    assert_eq!(
        codex_cap["structuredContent"]["toolCatalog"]["instanceStatus"],
        "mcp_unsupported"
    );
    assert_eq!(
        codex_cap["structuredContent"]["toolCatalog"]["eagerTools"],
        json!(["orchestrator_capabilities"])
    );
    assert_eq!(
        codex_cap["structuredContent"]["toolCatalog"]["deferredTools"],
        json!([])
    );
    assert_eq!(
        codex_cap["structuredContent"]["toolCatalog"]["unavailableTools"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
    for blocked in ["tool_search", "tool_call", "delegate_task", "cgear_thread_list", "cgear_thread_import"] {
        let res = mcp_call(h.addr, &tok_codex, blocked, json!({})).await;
        assert_eq!(res["isError"], true, "{blocked} should be blocked: {res}");
        assert_eq!(res["structuredContent"]["error"]["code"], "tool_unavailable");
    }

    // Refresh Pi to disabled: Thread Pi loses callable tools immediately without token rotation.
    h.state.registry.replace(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        false,
    );
    assert_eq!(mcp_list(h.addr, &tok_pi).await, vec!["orchestrator_capabilities"]);
    let pi_disabled_cap = mcp_call(h.addr, &tok_pi, "orchestrator_capabilities", json!({})).await;
    assert_eq!(
        pi_disabled_cap["structuredContent"]["toolCatalog"]["instanceStatus"],
        "disabled"
    );
    let pi_blocked = mcp_call(
        h.addr,
        &tok_pi,
        "tool_call",
        json!({ "name": "cgear_thread_list", "arguments": {} }),
    )
    .await;
    assert_eq!(pi_blocked["isError"], true, "{pi_blocked}");
    assert_eq!(
        pi_blocked["structuredContent"]["error"]["code"],
        "tool_unavailable"
    );

    // Refresh Pi back to enabled+MCP: Pi recovers immediately while Codex stays isolated.
    h.state.registry.replace(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );
    assert_eq!(mcp_list(h.addr, &tok_pi).await.len(), 5);
    assert_eq!(
        mcp_call(h.addr, &tok_pi, "cgear_thread_list", json!({}))
            .await["isError"],
        false
    );
    assert_eq!(
        mcp_list(h.addr, &tok_codex).await,
        vec!["orchestrator_capabilities"]
    );

    // Unknown tool still returns JSON-RPC -32602.
    let (status, unknown) = mcp_post(
        h.addr,
        Some(&tok_pi),
        &json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": { "name": "nonexistent_tool", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(unknown["error"]["code"], -32602);
}

#[tokio::test]
async fn subagent_scope_hides_and_blocks_watch_tool_while_preserving_delegation() {
    let h = Harness::start("cgear-a25-subagent").await;
    h.state.registry.register(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );

    let ws = h.workspace_dir("proj");
    let proj = h.create_project("proj_a", "Proj A", &ws).await;
    let (_root_tid, _root_run, root_tok) = h
        .create_thread_with_run(&proj, "root_thread", "pi", RuntimeMode::Auto)
        .await;

    // Root thread sees watch_pull_request and can list watches.
    let root_search = mcp_call(h.addr, &root_tok, "tool_search", json!({ "query": "watch" })).await;
    assert_eq!(root_search["isError"], false);
    assert_eq!(
        root_search["structuredContent"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect::<Vec<_>>(),
        vec!["watch_pull_request"]
    );
    let root_watch = mcp_call(
        h.addr,
        &root_tok,
        "watch_pull_request",
        json!({ "action": "list" }),
    )
    .await;
    assert_eq!(root_watch["isError"], false, "{root_watch}");

    // Delegate a child subagent thread using existing C-Gear delegate_task.
    let delegated = mcp_call(
        h.addr,
        &root_tok,
        "delegate_task",
        json!({ "task": "Inspect tool catalog" }),
    )
    .await;
    assert_eq!(delegated["isError"], false, "{delegated}");
    let child_tid = ThreadId::new(
        delegated["structuredContent"]["childThreadId"]
            .as_str()
            .expect("childThreadId"),
    );
    let child_run = RunId::new(
        delegated["structuredContent"]["childRunId"]
            .as_str()
            .expect("childRunId"),
    );
    let child_env = h
        .state
        .mcp_registry
        .prepare_run(&child_tid, &child_run)
        .await
        .expect("prepare child run");
    let child_tok = child_env.env[CGEAR_MCP_BEARER_TOKEN_ENV].clone();

    // Child keeps all 5 eager tools (delegation preserved), but watch_pull_request and cgear_thread_import are hidden and blocked.
    assert_eq!(mcp_list(h.addr, &child_tok).await.len(), 5);
    let child_all = mcp_call(h.addr, &child_tok, "tool_search", json!({})).await;
    let child_deferred: Vec<&str> = child_all["structuredContent"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(child_deferred.len(), 13, "{child_deferred:?}");
    assert!(!child_deferred.contains(&"watch_pull_request"));
    assert!(!child_deferred.contains(&"cgear_thread_import"));
    let blocked = mcp_call(h.addr, &child_tok, "cgear_thread_import", json!({})).await;
    assert_eq!(blocked["isError"], true, "{blocked}");

    let child_watch_search =
        mcp_call(h.addr, &child_tok, "tool_search", json!({ "query": "watch" })).await;
    assert_eq!(child_watch_search["isError"], false);
    assert!(
        child_watch_search["structuredContent"]["tools"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let direct_block = mcp_call(
        h.addr,
        &child_tok,
        "watch_pull_request",
        json!({ "action": "list" }),
    )
    .await;
    assert_eq!(direct_block["isError"], true, "{direct_block}");
    assert_eq!(
        direct_block["structuredContent"]["error"]["code"],
        "tool_unavailable"
    );

    let proxy_block = mcp_call(
        h.addr,
        &child_tok,
        "tool_call",
        json!({ "name": "watch_pull_request", "arguments": { "action": "list" } }),
    )
    .await;
    assert_eq!(proxy_block["isError"], true, "{proxy_block}");
    assert_eq!(
        proxy_block["structuredContent"]["error"]["code"],
        "tool_unavailable"
    );

    let child_cap = mcp_call(h.addr, &child_tok, "orchestrator_capabilities", json!({})).await;
    assert_eq!(child_cap["structuredContent"]["toolCatalog"]["isSubagent"], true);
    let cap_deferred: Vec<&str> = child_cap["structuredContent"]["toolCatalog"]["deferredTools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(cap_deferred, child_deferred);
    assert!(
        child_cap["structuredContent"]["toolCatalog"]["unavailableTools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "watch_pull_request")
    );
}

#[tokio::test]
async fn resolve_enforces_live_db_state_and_runtime_mode_narrowing() {
    let h = Harness::start("cgear-a25-resolve").await;
    h.state.registry.register(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );

    let ws = h.workspace_dir("proj");
    let proj = h.create_project("proj_a", "Proj A", &ws).await;
    let (tid, run_id, token) = h
        .create_thread_with_run(&proj, "thread_live", "pi", RuntimeMode::FullAccess)
        .await;

    let initial = h.state.mcp_registry.resolve(&token).expect("active scope");
    assert_eq!(initial.effective_runtime_mode, RuntimeMode::FullAccess);

    // Narrow thread runtime_mode in DB after prepare_run: resolve() & capabilities must narrow immediately.
    {
        let db = h.state.orchestrator.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE threads SET runtime_mode = 'approval-required' WHERE id = ?1",
                [tid.as_str()],
            )
            .expect("narrow thread mode");
    }
    let narrowed = h.state.mcp_registry.resolve(&token).expect("still active");
    assert_eq!(narrowed.effective_runtime_mode, RuntimeMode::ApprovalRequired);

    let cap = mcp_call(h.addr, &token, "orchestrator_capabilities", json!({})).await;
    assert_eq!(
        cap["structuredContent"]["maxRuntimeMode"],
        "approval-required"
    );
    assert_eq!(
        cap["structuredContent"]["runtimeModes"],
        json!(["approval-required"])
    );

    let delegated = mcp_call(
        h.addr,
        &token,
        "delegate_task",
        json!({ "task": "Child under narrowed mode", "runtimeMode": "full-access" }),
    )
    .await;
    assert_eq!(delegated["isError"], false, "{delegated}");
    assert_eq!(
        delegated["structuredContent"]["runtimeMode"],
        "approval-required"
    );

    // Mark run completed directly in DB (bypassing revoke_run): token must immediately stop working.
    {
        let db = h.state.orchestrator.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE runs SET status = 'completed' WHERE id = ?1",
                [run_id.as_str()],
            )
            .expect("complete run");
        db.connection()
            .execute(
                "UPDATE threads SET active_run_id = NULL WHERE id = ?1",
                [tid.as_str()],
            )
            .expect("clear active run");
    }
    assert!(h.state.mcp_registry.resolve(&token).is_none());
    assert_eq!(h.state.mcp_registry.active_count(), 0);
    let (status, _) = mcp_post(
        h.addr,
        Some(&token),
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await;
    assert_eq!(status, 401);
}

#[tokio::test]
async fn cross_project_and_thread_isolation_for_schedule_and_forge_tools() {
    let h = Harness::start("cgear-a25-iso").await;
    h.state.registry.register(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );

    let ws_a = h.workspace_dir("proj_a");
    let ws_b = h.workspace_dir("proj_b");
    let proj_a = h.create_project("proj_a", "Proj A", &ws_a).await;
    let proj_b = h.create_project("proj_b", "Proj B", &ws_b).await;

    let (t_a, _r_a, tok_a) = h
        .create_thread_with_run(&proj_a, "thread_a", "pi", RuntimeMode::AutoAcceptEdits)
        .await;
    let (t_a_full, _r_a_full, tok_a_full) = h
        .create_thread_with_run(&proj_a, "thread_a_full", "pi", RuntimeMode::FullAccess)
        .await;
    let (t_b, _r_b, _tok_b) = h
        .create_thread_with_run(&proj_b, "thread_b", "pi", RuntimeMode::AutoAcceptEdits)
        .await;

    // schedule_task rejects cross-project and higher-mode targets.
    for args in [
        json!({ "prompt": "x", "projectId": proj_b.as_str() }),
        json!({ "prompt": "x", "threadId": t_b.as_str() }),
        json!({ "prompt": "x", "threadId": t_a_full.as_str() }),
    ] {
        let res = mcp_call(h.addr, &tok_a, "schedule_task", args.clone()).await;
        assert_eq!(res["isError"], true, "expected forbidden for {args}: {res}");
        assert_eq!(res["structuredContent"]["error"]["code"], "forbidden");
    }
    let ok_sched = mcp_call(
        h.addr,
        &tok_a,
        "schedule_task",
        json!({ "prompt": "own task", "threadId": t_a.as_str(), "cronExpression": "0 * * * *" }),
    )
    .await;
    assert_eq!(ok_sched["isError"], false, "{ok_sched}");

    // Forge tools reject cross-project threads (read and write) and higher-mode targets (write).
    for (tool, args) in [
        (
            "pull_request_create",
            json!({ "title": "bad", "threadId": t_b.as_str() }),
        ),
        (
            "pull_request_create",
            json!({ "title": "bad", "threadId": t_a_full.as_str() }),
        ),
        ("ci_logs", json!({ "threadId": t_b.as_str() })),
        ("ci_rerun", json!({ "threadId": t_b.as_str() })),
        ("ci_rerun", json!({ "threadId": t_a_full.as_str() })),
        (
            "watch_pull_request",
            json!({ "action": "start", "threadId": t_b.as_str() }),
        ),
        (
            "watch_pull_request",
            json!({ "action": "start", "threadId": t_a_full.as_str() }),
        ),
        (
            "watch_pull_request",
            json!({ "action": "list", "threadId": t_b.as_str() }),
        ),
    ] {
        let res = mcp_call(h.addr, &tok_a, tool, args.clone()).await;
        assert_eq!(res["isError"], true, "{tool} {args} should fail: {res}");
        assert_eq!(res["structuredContent"]["error"]["code"], "forbidden");
    }

    // watch_pull_request cancel verifies ownership even within the same project.
    let started = mcp_call(
        h.addr,
        &tok_a_full,
        "watch_pull_request",
        json!({ "action": "start", "once": true }),
    )
    .await;
    assert_eq!(started["isError"], false, "{started}");
    let watch_id = started["structuredContent"]["watchId"]
        .as_str()
        .expect("watchId")
        .to_owned();

    let hijack = mcp_call(
        h.addr,
        &tok_a,
        "watch_pull_request",
        json!({ "action": "cancel", "watchId": watch_id }),
    )
    .await;
    assert_eq!(hijack["isError"], true, "{hijack}");
    assert_eq!(hijack["structuredContent"]["error"]["code"], "forbidden");
    assert_eq!(
        h.state.pr_watcher.list_watches(Some(&t_a_full))[0].active,
        true,
        "watch belonging to thread_a_full must remain active"
    );
}

#[tokio::test]
async fn tool_search_query_validation_aliases_and_byte_budget() {
    let h = Harness::start("cgear-a25-search").await;
    h.state.registry.register(
        Arc::new(MockProvider::new("pi", ProviderDriverKind::Pi, true)),
        "Pi",
        true,
    );

    let ws = h.workspace_dir("proj");
    let proj = h.create_project("proj_a", "Proj A", &ws).await;
    let (_tid, _run, tok) = h
        .create_thread_with_run(&proj, "thread_search", "pi", RuntimeMode::Auto)
        .await;

    // Over-length query rejected cleanly.
    let long_q = "a".repeat(501);
    let too_long = mcp_call(h.addr, &tok, "tool_search", json!({ "query": long_q })).await;
    assert_eq!(too_long["isError"], true, "{too_long}");
    assert_eq!(
        too_long["structuredContent"]["error"]["code"],
        "invalid_request"
    );

    // Aliases match target tools.
    let remind = mcp_call(h.addr, &tok, "tool_search", json!({ "query": "reminder" })).await;
    assert_eq!(remind["isError"], false);
    assert!(
        remind["structuredContent"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "schedule_task")
    );

    let pr = mcp_call(h.addr, &tok, "tool_search", json!({ "query": "pr" })).await;
    assert_eq!(pr["isError"], false);
    let pr_names: Vec<&str> = pr["structuredContent"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(pr_names.contains(&"pull_request_create"));
    assert!(pr_names.contains(&"watch_pull_request"));

    // Punctuation-only query returns empty array rather than dumping the full catalog.
    let punct = mcp_call(h.addr, &tok, "tool_search", json!({ "query": "!!!" })).await;
    assert_eq!(punct["isError"], false);
    assert!(
        punct["structuredContent"]["tools"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Broad query stays within upstream MAX_RESULTS and MAX_PROXY_SCHEMA_BYTES.
    let broad = mcp_call(
        h.addr,
        &tok,
        "tool_search",
        json!({ "query": "thread task pull ci schedule" }),
    )
    .await;
    assert_eq!(broad["isError"], false);
    let tools = broad["structuredContent"]["tools"].as_array().unwrap();
    assert!(tools.len() <= MAX_TOOL_SEARCH_RESULTS);
    let bytes = serde_json::to_vec(&broad["structuredContent"]).unwrap().len();
    assert!(
        bytes <= MAX_PROXY_SCHEMA_BYTES,
        "broad search response {bytes} > {MAX_PROXY_SCHEMA_BYTES}"
    );

    // Consistency between tools/list, tool_search({}), and orchestrator_capabilities.toolCatalog.
    let listed = mcp_list(h.addr, &tok).await;
    let deferred: Vec<String> = mcp_call(h.addr, &tok, "tool_search", json!({}))
        .await["structuredContent"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str().map(str::to_owned))
        .collect();
    let cap = mcp_call(h.addr, &tok, "orchestrator_capabilities", json!({})).await;
    let cap_eager: Vec<String> = cap["structuredContent"]["toolCatalog"]["eagerTools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let cap_deferred: Vec<String> = cap["structuredContent"]["toolCatalog"]["deferredTools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    assert_eq!(listed, cap_eager);
    assert_eq!(deferred, cap_deferred);
}
