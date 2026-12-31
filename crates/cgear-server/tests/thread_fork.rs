use std::net::SocketAddr;
use std::sync::Arc;

use cgear_contracts::{
    Actor, AuthScope, CommandId, CreationSource, EnvironmentDescriptor, EnvironmentId,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, PROTOCOL_VERSION,
    PairingExchangeRequest, ProjectId, ProviderInstanceId, RunId, RunRecord, RunStatus,
    RuntimeMode, ThreadId, ThreadRelationship, TurnItem, TurnItemId, WorkspaceMode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::auth::{create_invite, exchange_invite};
use cgear_server::mcp::{DEFERRED_TOOL_NAMES, EAGER_TOOL_NAMES};
use cgear_server::{AppState, McpRunScope, OrchestratorMcpService, start_server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn make_registry() -> ProviderRegistry {
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    registry
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

async fn seed_source_thread(orch: &Orchestrator) -> (ProjectId, ThreadId, RunId, RunId, RunId) {
    let project_id = ProjectId::generate();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: project_id.clone(),
        title: "Fork Test Project".to_owned(),
        workspace_root: "/tmp/fork-test-workspace".to_owned(),
        default_model_selection: Some(test_model()),
    })
    .await
    .expect("create project");

    let source_id = ThreadId::generate();
    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::generate(),
        thread_id: source_id.clone(),
        project_id: Some(project_id.clone()),
        title: "Source Thread".to_owned(),
        model_selection: test_model(),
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

    let run1 = RunId::generate();
    let run2 = RunId::generate();
    let run3_running = RunId::generate();

    let t1 = IsoDateTime::new("2026-12-25T10:00:00Z");
    let t2 = IsoDateTime::new("2026-12-25T10:01:00Z");
    let t3 = IsoDateTime::new("2026-12-25T10:02:00Z");
    let t4 = IsoDateTime::new("2026-12-25T10:03:00Z");

    {
        let db = orch.db();
        let mut guard = db.lock().expect("db lock");
        guard
            .transaction(|tx| -> anyhow::Result<()> {
                let make_run = |id: &RunId, ord: u64, status: RunStatus, ts: &IsoDateTime| {
                    RunRecord {
                        id: id.clone(),
                        thread_id: source_id.clone(),
                        ordinal: ord,
                        status,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        model_selection: test_model(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        parent_run_id: None,
                        delegated_task_id: None,
                        requested_at: ts.clone(),
                        started_at: Some(ts.clone()),
                        completed_at: if status == RunStatus::Completed {
                            Some(ts.clone())
                        } else {
                            None
                        },
                        error: None,
                        attachments: Vec::new(),
                        usage: None,
                        queue_order: None,
                        follows_thread_selection: false,
                        fresh_context: false,
                        output_schema: None,
                        structured_output: None,
                        delegation_grant: None,
                    }
                };
                ProjectionStore::upsert_run(tx, &make_run(&run1, 1, RunStatus::Completed, &t1))?;
                ProjectionStore::upsert_run(tx, &make_run(&run2, 2, RunStatus::Completed, &t2))?;
                ProjectionStore::upsert_run(
                    tx,
                    &make_run(&run3_running, 3, RunStatus::Running, &t3),
                )?;

                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::new("u1"),
                        thread_id: source_id.clone(),
                        run_id: Some(run1.clone()),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        sender_thread_id: None,
                        notification: None,
                        text: "First prompt".to_owned(),
                        attachments: Vec::new(),
                        created_at: t1.clone(),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::AssistantMessage {
                        id: TurnItemId::new("a1"),
                        thread_id: source_id.clone(),
                        run_id: Some(run1.clone()),
                        text: "First answer".to_owned(),
                        streaming: false,
                        created_at: t1.clone(),
                        updated_at: t1.clone(),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::new("u2"),
                        thread_id: source_id.clone(),
                        run_id: Some(run2.clone()),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        sender_thread_id: None,
                        notification: None,
                        text: "Second prompt".to_owned(),
                        attachments: Vec::new(),
                        created_at: t2.clone(),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::AssistantMessage {
                        id: TurnItemId::new("a2"),
                        thread_id: source_id.clone(),
                        run_id: Some(run2.clone()),
                        text: "Second answer".to_owned(),
                        streaming: false,
                        created_at: t2.clone(),
                        updated_at: t2.clone(),
                    },
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::UserMessage {
                        id: TurnItemId::new("u3"),
                        thread_id: source_id.clone(),
                        run_id: Some(run3_running.clone()),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        sender_thread_id: None,
                        notification: None,
                        text: "In-flight prompt".to_owned(),
                        attachments: Vec::new(),
                        created_at: t4.clone(),
                    },
                )?;

                let mut shell = ProjectionStore::get_thread_shell(tx, &source_id)?
                    .expect("source shell");
                shell.active_provider_thread_id = Some("native-provider-session-99".to_owned());
                shell.latest_run_id = Some(run3_running.clone());
                shell.item_count = 5;
                ProjectionStore::upsert_thread(tx, &shell)?;
                Ok(())
            })
            .expect("seed runs and items");
    }

    (project_id, source_id, run1, run2, run3_running)
}

async fn start_test_server(
    orch: Orchestrator,
    registry: ProviderRegistry,
) -> (SocketAddr, String, String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(orch.clone(), registry, addr);
    let env = EnvironmentDescriptor {
        environment_id: EnvironmentId::new("env-fork-test"),
        name: "fork-test".to_owned(),
        version: "0.1.0".to_owned(),
        protocol_version: PROTOCOL_VERSION,
        listen_addr: addr.to_string(),
        requires_pairing: true,
        server_public_key: None,
        providers: Vec::new(),
    };
    let (operate_token, read_token) = {
        let db = orch.db();
        let mut guard = db.lock().expect("db lock");
        let operate_invite = create_invite(
            &mut guard,
            Some("operate".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("create operate invite");
        let operate_session = exchange_invite(
            &mut guard,
            &PairingExchangeRequest {
                code: operate_invite.code,
                device_label: "operate-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env.clone(),
        )
        .expect("exchange operate invite");

        let read_invite = create_invite(
            &mut guard,
            Some("read-only".to_owned()),
            vec![AuthScope::OrchestrationRead],
            RuntimeMode::ApprovalRequired,
            300,
        )
        .expect("create read invite");
        let read_session = exchange_invite(
            &mut guard,
            &PairingExchangeRequest {
                code: read_invite.code,
                device_label: "read-client".to_owned(),
                device_os: None,
                device_type: None,
            },
            env,
        )
        .expect("exchange read invite");

        (operate_session.access_token, read_session.access_token)
    };

    let handle = tokio::spawn(async move {
        let _ = start_server(listener, state).await;
    });
    (addr, operate_token, read_token, handle)
}

async fn http_post_json(addr: SocketAddr, path: &str, token: &str, body: &Value) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    let payload = serde_json::to_string(body).expect("serialize body");
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.expect("read");
    let raw = String::from_utf8_lossy(&resp);
    let (head, body_str) = raw.split_once("\r\n\r\n").expect("split http response");
    let status: u16 = head
        .lines()
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("parse status");
    let parsed: Value = serde_json::from_str(body_str).unwrap_or(Value::Null);
    (status, parsed)
}

#[tokio::test]
async fn http_fork_supports_full_partial_auth_and_session_isolation() {
    let db = Database::open_in_memory().expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "fork-http-test".to_owned(),
            ..Default::default()
        },
    );
    let registry = make_registry();
    let (project_id, source_id, run1, run2, run3_running) = seed_source_thread(&orch).await;
    let (addr, operate_token, read_token, server) = start_test_server(orch.clone(), registry).await;

    // Read-only scope must be rejected with 403 Forbidden.
    let (status, _) = http_post_json(
        addr,
        &format!("/api/threads/{source_id}/fork"),
        &read_token,
        &json!({}),
    )
    .await;
    assert_eq!(status, 403, "read-only token must not fork threads");

    // In-progress run boundary must be rejected.
    let (status, err_body) = http_post_json(
        addr,
        &format!("/api/threads/{source_id}/fork"),
        &operate_token,
        &json!({ "upToRunId": run3_running }),
    )
    .await;
    assert_eq!(status, 400);
    assert!(
        err_body["message"]
            .as_str()
            .unwrap_or_default()
            .contains("running"),
        "expected running-run error, got {err_body}"
    );

    // Full thread fork defaults to latest completed run (run2), excludes in-flight run3.
    let (status, full_body) = http_post_json(
        addr,
        &format!("/api/threads/{source_id}/fork"),
        &operate_token,
        &json!({ "title": "Full Fork" }),
    )
    .await;
    assert_eq!(status, 200, "full fork failed: {full_body}");
    let full_fork_id = ThreadId::new(full_body["threadId"].as_str().expect("threadId"));
    assert_ne!(full_fork_id, source_id);
    assert_eq!(
        full_body["thread"]["forkedFromThreadId"].as_str(),
        Some(source_id.as_str())
    );
    assert_eq!(
        full_body["thread"]["forkedFromRunId"].as_str(),
        Some(run2.as_str())
    );
    assert!(
        full_body["thread"]["activeProviderThreadId"].is_null(),
        "fork must start with clean provider session"
    );

    let full_detail = orch
        .get_thread_detail(&full_fork_id)
        .expect("detail")
        .expect("exists");
    assert_eq!(full_detail.thread.project_id.as_ref(), Some(&project_id));
    assert_eq!(full_detail.thread.title, "Full Fork");
    assert_eq!(
        full_detail.thread.lineage.relationship_to_parent,
        Some(ThreadRelationship::Fork)
    );
    assert_eq!(
        full_detail.thread.workspace.as_ref().map(|w| w.mode),
        Some(WorkspaceMode::Shared)
    );
    assert_eq!(full_detail.runs.len(), 2);
    assert_ne!(full_detail.runs[0].id, run1);
    assert_ne!(full_detail.runs[1].id, run2);
    assert_eq!(full_detail.runs[0].ordinal, 1);
    assert_eq!(full_detail.runs[1].ordinal, 2);
    assert_eq!(full_detail.items.len(), 4);
    assert_eq!(
        full_detail.thread.latest_run_id.as_ref(),
        Some(&full_detail.runs[1].id)
    );

    // Partial fork up to run1 clones only run1 and its 2 items.
    let (status, partial_body) = http_post_json(
        addr,
        &format!("/api/threads/{source_id}/fork"),
        &operate_token,
        &json!({ "upToRunId": run1, "title": "Partial Fork" }),
    )
    .await;
    assert_eq!(status, 200, "partial fork failed: {partial_body}");
    let partial_fork_id = ThreadId::new(partial_body["threadId"].as_str().expect("threadId"));
    let partial_detail = orch
        .get_thread_detail(&partial_fork_id)
        .expect("detail")
        .expect("exists");
    assert_eq!(
        partial_detail.thread.forked_from_run_id.as_ref(),
        Some(&run1)
    );
    assert_eq!(partial_detail.runs.len(), 1);
    assert_ne!(partial_detail.runs[0].id, run1);
    assert_eq!(partial_detail.runs[0].requested_at.as_str(), "2026-12-25T10:00:00Z");
    assert_eq!(partial_detail.items.len(), 2);
    match &partial_detail.items[0] {
        TurnItem::UserMessage {
            id,
            thread_id,
            run_id,
            text,
            ..
        } => {
            assert_ne!(id.as_str(), "u1");
            assert_eq!(thread_id, &partial_fork_id);
            assert_eq!(run_id.as_ref(), Some(&partial_detail.runs[0].id));
            assert_eq!(text, "First prompt");
        }
        other => panic!("expected UserMessage, got {other:?}"),
    }

    server.abort();
}

#[tokio::test]
async fn mcp_cgear_thread_fork_is_deferred_and_creates_isolated_fork() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");
    assert!(!EAGER_TOOL_NAMES.contains(&"cgear_thread_fork"));
    assert!(DEFERRED_TOOL_NAMES.contains(&"cgear_thread_fork"));

    let db = Database::open_in_memory().expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "fork-mcp-test".to_owned(),
            ..Default::default()
        },
    );
    let registry = make_registry();
    let (_project_id, source_id, run1, _run2, _run3) = seed_source_thread(&orch).await;

    let mcp = OrchestratorMcpService::new(
        orch.clone(),
        registry,
        McpRunScope {
            parent_thread_id: source_id.clone(),
            parent_run_id: RunId::generate(),
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    );

    let search = mcp
        .call_tool("tool_search", &json!({ "query": "fork" }))
        .await
        .expect("tool_search fork");
    let found: Vec<&str> = search["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(
        found.contains(&"cgear_thread_fork"),
        "expected cgear_thread_fork in tool_search results: {found:?}"
    );

    let result = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_fork",
                "arguments": {
                    "threadId": source_id,
                    "upToRunId": run1,
                    "title": "MCP Fork"
                }
            }),
        )
        .await
        .expect("tool_call cgear_thread_fork");

    let forked_id = ThreadId::new(result["threadId"].as_str().expect("threadId"));
    assert_eq!(result["sourceThreadId"].as_str(), Some(source_id.as_str()));
    assert_eq!(
        result["thread"]["forkedFromThreadId"].as_str(),
        Some(source_id.as_str())
    );
    assert_eq!(
        result["thread"]["forkedFromRunId"].as_str(),
        Some(run1.as_str())
    );
    assert!(result["thread"]["activeProviderThreadId"].is_null());

    let detail = orch
        .get_thread_detail(&forked_id)
        .expect("detail")
        .expect("exists");
    assert_eq!(detail.thread.title, "MCP Fork");
    assert_eq!(detail.runs.len(), 1);
    assert_eq!(detail.items.len(), 2);
}
