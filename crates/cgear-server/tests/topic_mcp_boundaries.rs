use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderEvent,
    ProviderInstanceId, RequestId, RunId, RuntimeMode, RuntimeRequestKind, ThreadId, TopicId,
    TopicProjectLinkInput,
};
use cgear_core::{Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::{AppState, build_router};
use serde_json::{Value, json};
use tower::ServiceExt;

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-mcp-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

async fn mcp_call(
    app: &axum::Router,
    mcp_token: &str,
    tool_name: &str,
    arguments: Value,
) -> (StatusCode, Value) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        }
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {mcp_token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
    (status, payload)
}

fn is_mcp_tool_error(payload: &Value) -> bool {
    payload.get("error").is_some()
        || payload
            .pointer("/result/isError")
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

#[tokio::test]
async fn topic_mcp_bidirectional_boundaries_worker_restrictions_and_inline_secret_block() {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_scratch_root(tmp.path().join("topic-scratch"));

    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let state = AppState::new(orch.clone(), registry, "127.0.0.1:0".parse().unwrap());
    let app = build_router(state.clone());

    let user_proj = ProjectId::new("proj_user_repo");
    let user_root = tmp.path().join("user-repo");
    std::fs::create_dir_all(&user_root).unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: user_proj.clone(),
            title: "User Repo".to_owned(),
            workspace_root: user_root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let topic_id = TopicId::new("topic_mcp_bounds");
    let lead_tid = ThreadId::new("thread_lead_mcp_bounds");
    let scratch_pid = ProjectId::new("proj_scratch_mcp_bounds");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "mcp-bounds".to_owned(),
            title: "MCP Bounds".to_owned(),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            scratch_project_id: scratch_pid,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
            projects: vec![TopicProjectLinkInput {
                project_id: user_proj.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Seed active auth_session for sess_human_1 (fail-closed revocation check).
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
                 VALUES ('sess_human_1', 'hash_sess_human_1', 'test', '[\"orchestration:read\",\"orchestration:operate\"]', 'full-access', '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL)",
                [],
            )
            .unwrap();
    }

    // Start human turn on Lead so Lead has a DelegationGrant.
    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: lead_run.clone(),
                text: "Delegate work".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                model_selection: None,
                queue_if_running: true,
                fresh_context: false,
                restart_active: false,
                attachments: Vec::new(),
                output_schema: None,
            },
            RuntimeMode::FullAccess,
            Some("sess_human_1".to_owned()),
        )
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Delegate a Topic Worker in user_proj.
    let worker_tid = ThreadId::generate();
    let worker_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Topic Worker".to_owned(),
            task: "do work".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Create an external normal thread in the SAME user_proj.
    let external_tid = ThreadId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: external_tid.clone(),
            project_id: user_proj,
            title: "External Agent".to_owned(),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("hello".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let external_run = orch
        .get_thread_shell(&external_tid)
        .unwrap()
        .unwrap()
        .active_run_id
        .unwrap();

    // Issue MCP credentials for Lead, Worker, and External normal agent.
    let lead_inj = state
        .mcp_registry
        .prepare_run(&lead_tid, &lead_run)
        .await
        .unwrap();
    let worker_inj = state
        .mcp_registry
        .prepare_run(&worker_tid, &worker_run)
        .await
        .unwrap();
    let ext_inj = state
        .mcp_registry
        .prepare_run(&external_tid, &external_run)
        .await
        .unwrap();
    let lead_token = lead_inj
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("lead mcp token")
        .clone();
    let worker_token = worker_inj
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("worker mcp token")
        .clone();
    let ext_token = ext_inj
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("ext mcp token")
        .clone();

    // 1. Lead CAN cross-project read its own Topic Worker despite being in topic_scratch.
    let (_, lead_read) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_read",
        json!({ "threadId": worker_tid }),
    )
    .await;
    assert!(!is_mcp_tool_error(&lead_read), "Lead must read own worker: {lead_read}");

    // 2. External normal agent in SAME user_proj CANNOT read, list, search, schedule, or steer the Topic Worker!
    let (_, ext_read) = mcp_call(
        &app,
        &ext_token,
        "cgear_thread_read",
        json!({ "threadId": worker_tid }),
    )
    .await;
    assert!(is_mcp_tool_error(&ext_read), "External agent must not read Topic Worker: {ext_read}");

    let (_, ext_list) = mcp_call(
        &app,
        &ext_token,
        "cgear_thread_list",
        json!({}),
    )
    .await;
    assert!(!ext_list.to_string().contains(worker_tid.as_str()), "External thread_list must hide Topic Worker: {ext_list}");

    let (_, ext_search) = mcp_call(
        &app,
        &ext_token,
        "cgear_thread_search",
        json!({ "query": "do work" }),
    )
    .await;
    assert!(!ext_search.to_string().contains(worker_tid.as_str()), "External thread_search must hide Topic Worker: {ext_search}");

    let (_, ext_schedule) = mcp_call(
        &app,
        &ext_token,
        "schedule_task",
        json!({
            "prompt": "hijack worker",
            "threadId": worker_tid,
            "runAt": "2027-01-01T00:00:00Z"
        }),
    )
    .await;
    assert!(is_mcp_tool_error(&ext_schedule), "External agent must not schedule task on Topic Worker: {ext_schedule}");

    let (_, ext_send) = mcp_call(
        &app,
        &ext_token,
        "cgear_thread_send",
        json!({ "threadId": worker_tid, "text": "hijack", "mode": "steer" }),
    )
    .await;
    assert!(is_mcp_tool_error(&ext_send), "External agent must not steer Topic Worker: {ext_send}");

    // 3. Topic Worker CANNOT call delegate_task, schedule_task, create_threads, or cgear_topic_memory_upsert;
    //    CAN call cgear_topic_get.
    let (_, worker_delegate) = mcp_call(
        &app,
        &worker_token,
        "delegate_task",
        json!({ "task": "nested" }),
    )
    .await;
    assert!(is_mcp_tool_error(&worker_delegate), "Topic Worker nested delegate_task must be blocked");

    let (_, worker_schedule) = mcp_call(
        &app,
        &worker_token,
        "schedule_task",
        json!({ "prompt": "escape", "threadStrategy": "new_thread", "runAt": "2027-01-01T00:00:00Z" }),
    )
    .await;
    assert!(is_mcp_tool_error(&worker_schedule), "Topic Worker schedule_task must be blocked");

    let (_, worker_fork) = mcp_call(
        &app,
        &worker_token,
        "cgear_thread_fork",
        json!({ "title": "escape fork" }),
    )
    .await;
    assert!(is_mcp_tool_error(&worker_fork), "Topic Worker cgear_thread_fork must be blocked");

    let (_, lead_remote_delegate) = mcp_call(
        &app,
        &lead_token,
        "delegate_task",
        json!({ "task": "remote bypass", "environmentId": "env_remote_1" }),
    )
    .await;
    assert!(is_mcp_tool_error(&lead_remote_delegate), "Topic Lead remote delegation must be blocked in PR-2A");

    let (_, lead_restart_ext) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_send",
        json!({ "threadId": external_tid, "text": "hijack", "mode": "restart" }),
    )
    .await;
    assert!(is_mcp_tool_error(&lead_restart_ext), "Topic Lead must not send/restart unrelated regular threads");

    // Lead cgear_thread_send(mode="auto") to running Topic Worker must be rejected (only mode="steer" allowed).
    let (_, lead_auto_running) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_send",
        json!({ "threadId": worker_tid, "text": "queue plain run", "mode": "auto" }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_auto_running),
        "Lead cgear_thread_send(mode=auto) to running Topic Worker must be rejected: {lead_auto_running}"
    );

    let (_, worker_mem_write) = mcp_call(
        &app,
        &worker_token,
        "cgear_topic_memory_upsert",
        json!({ "slug": "x", "kind": "fact", "content": "nope" }),
    )
    .await;
    assert!(is_mcp_tool_error(&worker_mem_write), "Topic Worker memory write must be blocked");

    let (_, worker_topic_get) = mcp_call(
        &app,
        &worker_token,
        "cgear_topic_get",
        json!({}),
    )
    .await;
    assert!(!is_mcp_tool_error(&worker_topic_get), "Topic Worker read cgear_topic_get should succeed: {worker_topic_get}");

    // 4. Topic Worker CANNOT request_secret with delivery="inline".
    let (_, worker_inline_secret) = mcp_call(
        &app,
        &worker_token,
        "request_secret",
        json!({
            "label": "API Key",
            "reason": "test",
            "delivery": "inline"
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&worker_inline_secret),
        "Topic Worker inline secret delivery must be forbidden: {worker_inline_secret}"
    );

    // 5. Lead CANNOT approve high-risk Command runtime request on Worker via cgear_pending_request_respond.
    let req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("nat_1".to_owned()),
        kind: RuntimeRequestKind::Command,
        prompt: Some("deploy".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let (_, lead_accept) = mcp_call(
        &app,
        &lead_token,
        "cgear_pending_request_respond",
        json!({
            "threadId": worker_tid,
            "requestId": req_id,
            "decision": "accept"
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_accept),
        "Lead must not approve high-risk Command request: {lead_accept}"
    );

    // 6. Once Worker settles (idle), Lead calling cgear_thread_send on Worker is rejected with targetThreadId hint.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: worker_run,
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let (_, lead_send_idle) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_send",
        json!({ "threadId": worker_tid, "text": "do another thing" }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_send_idle),
        "Lead cgear_thread_send to idle Worker must be rejected: {lead_send_idle}"
    );

    // 6b. Targeted cgear_topic_thread_read supports exact itemId, query, maxBytes pagination,
    // and enforces strict Topic boundary (forbids external thread).
    let (_, lead_topic_read_worker) = mcp_call(
        &app,
        &lead_token,
        "cgear_topic_thread_read",
        json!({ "threadId": worker_tid, "maxBytes": 4096 }),
    )
    .await;
    assert!(
        !is_mcp_tool_error(&lead_topic_read_worker),
        "Lead cgear_topic_thread_read on own Worker should succeed: {lead_topic_read_worker}"
    );
    let (_, lead_topic_read_external) = mcp_call(
        &app,
        &lead_token,
        "cgear_topic_thread_read",
        json!({ "threadId": external_tid }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_topic_read_external),
        "Lead cgear_topic_thread_read must reject unrelated thread: {lead_topic_read_external}"
    );
    let (_, worker_topic_read_lead) = mcp_call(
        &app,
        &worker_token,
        "cgear_topic_thread_read",
        json!({ "threadId": lead_tid }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&worker_topic_read_lead),
        "Topic Worker must not call cgear_topic_thread_read: {worker_topic_read_lead}"
    );

    // 7. After unlinking user_proj from Topic, Lead can no longer read the former Worker.
    let unlink = orch
        .dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: ProjectId::new("proj_user_repo"),
        })
        .await
        .unwrap();
    assert_eq!(unlink.status, CommandReceiptStatus::Accepted);

    let (_, lead_read_after_unlink) = mcp_call(
        &app,
        &lead_token,
        "cgear_thread_read",
        json!({ "threadId": worker_tid }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_read_after_unlink),
        "Lead must not read former Worker after project unlink: {lead_read_after_unlink}"
    );
    let (_, lead_topic_read_after_unlink) = mcp_call(
        &app,
        &lead_token,
        "cgear_topic_thread_read",
        json!({ "threadId": worker_tid }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&lead_topic_read_after_unlink),
        "Lead cgear_topic_thread_read must not read former Worker after project unlink: {lead_topic_read_after_unlink}"
    );
}
