use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId, ProviderEvent,
    ProviderInstanceId, RequestId, RunId, RuntimeMode, RuntimeRequestKind, ThreadId, TopicId,
    TopicProjectLinkInput, WorkspaceMode,
};
use cgear_core::{
    Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProjectionStore,
    ProviderRegistry,
};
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
    orch.set_topic_cwd_root(tmp.path().join("topic-scratch"));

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
    let _scratch_pid = ProjectId::new("proj_scratch_mcp_bounds");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "mcp-bounds".to_owned(),
            title: "MCP Bounds".to_owned(),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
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
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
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
            project_id: Some(user_proj),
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
            workspace_backend: None,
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

    // The Lead and Worker can discover the same Worker. The unrelated thread
    // shares its project, which does not make it a Topic member.
    for token in [&lead_token, &worker_token] {
        let (_, listed) = mcp_call(&app, token, "cgear_topic_thread_find", json!({})).await;
        let cards = listed["result"]["structuredContent"]["threads"]
            .as_array()
            .unwrap_or_else(|| panic!("{listed}"));
        assert!(
            cards
                .iter()
                .any(|card| card["threadId"] == json!(worker_tid))
        );
        assert!(
            !cards
                .iter()
                .any(|card| card["threadId"] == json!(external_tid))
        );
        assert_eq!(
            cards.iter().any(|card| card["threadId"] == json!(lead_tid)),
            token == &lead_token
        );
    }
    let (_, external) = mcp_call(&app, &ext_token, "cgear_topic_thread_find", json!({})).await;
    assert!(is_mcp_tool_error(&external), "{external}");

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

    // Both readers see the same candidate, but only the Lead sees its check log.
    {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        let mut settings = cgear_core::SettingsStore::get_server_settings(conn).unwrap();
        settings.orchestrator_mode = cgear_contracts::OrchestratorMode::V2;
        cgear_core::SettingsStore::save_server_settings(conn, &settings).unwrap();
        conn.execute(
            "INSERT INTO candidate_groups(group_id, topic_id, base_layerfs_commit_id,
                 promotion_policy, verify_command, created_at) VALUES('arena', ?1, 'base', 'manual', 'check', ?2)",
            [topic_id.as_str(), IsoDateTime::now().as_str()],
        ).unwrap();
        conn.execute(
            "INSERT INTO candidate_group_entries(group_id, position, task_id, workspace_handle, verify_result_json)
             SELECT 'arena', 0, task_id, 'mount', ?1 FROM delegated_tasks WHERE child_thread_id=?2",
            [json!({"passed": false, "exitCode": 17, "output": "private-check-log"}).to_string(),
             worker_tid.to_string()],
        ).unwrap();
    }
    let result_path = "/result/structuredContent/candidateGroups/0/entries/0/verifyResult";
    let (_, lead_topic_get) = mcp_call(&app, &lead_token, "cgear_topic_get", json!({})).await;
    assert_eq!(lead_topic_get.pointer(result_path).unwrap()["output"], "private-check-log");
    let (_, worker_topic_get) = mcp_call(
        &app,
        &worker_token,
        "cgear_topic_get",
        json!({}),
    )
    .await;
    assert!(!is_mcp_tool_error(&worker_topic_get), "Topic Worker read cgear_topic_get should succeed: {worker_topic_get}");

    assert_eq!(
        worker_topic_get.pointer(result_path).unwrap(),
        &json!({"passed": false, "exitCode": 17})
    );
    assert!(!worker_topic_get.to_string().contains("private-check-log"));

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

    // Topic Worker MAY still use delivery="secret_ref" (opaque handle, no plaintext in context/DB).
    let (_, worker_ref_secret) = mcp_call(
        &app,
        &worker_token,
        "request_secret",
        json!({
            "label": "API Key",
            "reason": "test ref",
            "delivery": "secret_ref",
            "ttlSeconds": 1
        }),
    )
    .await;
    assert!(
        !is_mcp_tool_error(&worker_ref_secret),
        "Topic Worker secret_ref delivery must be permitted: {worker_ref_secret}"
    );
    assert_eq!(
        worker_ref_secret["result"]["structuredContent"]["status"],
        "expired"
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

    let (_, found) = mcp_call(&app, &lead_token, "cgear_topic_thread_find", json!({})).await;
    assert!(!is_mcp_tool_error(&found) && !found.to_string().contains(worker_tid.as_str()));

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

#[tokio::test]
async fn blind_context_policy_worker_enforces_default_deny_mcp_allowlist_and_blocks_non_blind_reuse() {
    let dir = TestTempDir::new();
    let db = Database::open(&dir.path().join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    orch.set_topic_cwd_root(dir.path().join("topic-scratch"));

    let proj_root = dir.path().join("proj_blind");
    std::fs::create_dir_all(&proj_root).unwrap();
    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::generate(),
        project_id: ProjectId::new("proj_blind"),
        title: "Blind Repo".to_owned(),
        workspace_root: proj_root.to_string_lossy().to_string(),
        default_model_selection: None,
    })
    .await
    .unwrap();

    let topic_id = TopicId::new("topic_blind");
    let lead_tid = ThreadId::new("th_lead_blind");
    orch.dispatch(OrchestrationCommand::TopicCreate {
        command_id: CommandId::generate(),
        topic_id: topic_id.clone(),
        slug: "blind-test".to_owned(),
        title: "Blind Test".to_owned(),
        brief_md: "Brief".to_owned(),
        lead_thread_id: lead_tid.clone(),
        provider_instance_id: ProviderInstanceId::new("pi"),
        model_selection: test_model(),
        lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
        strict_enforcement: false,
        worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
        max_auto_turns_per_human_turn: Some(15),
        projects: vec![TopicProjectLinkInput {
            project_id: ProjectId::new("proj_blind"),
            note: "main".to_owned(),
            is_primary: true,
        }],
    })
    .await
    .unwrap();

    let lead_run = RunId::generate();
    orch.dispatch_with_session(
        OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: lead_run.clone(),
            text: "Start blind review".to_owned(),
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
        None,
    )
    .await
    .unwrap();

    // 1. Spawn a normal Worker and verify reusing it with contextPolicy=blind is REJECTED.
    let normal_tid = ThreadId::new("th_normal_w");
    let normal_run = RunId::generate();
    let r_norm = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: normal_tid.clone(),
            child_run_id: normal_run.clone(),
            title: "Normal".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_norm.status, CommandReceiptStatus::Accepted);

    let r_reuse_blind = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: normal_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Invalid Blind Reuse".to_owned(),
            task: "review".to_owned(),
            role: Some("review".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: Some(normal_tid.clone()),
            context_policy: Some(cgear_contracts::ThreadContextPolicy::Blind),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_reuse_blind.status, CommandReceiptStatus::Rejected);

    // 2. Spawn a genuine blind Worker and verify persisted ThreadContextPolicy::Blind + fresh_context.
    let blind_tid = ThreadId::new("th_blind_reviewer");
    let blind_run = RunId::generate();
    let r_blind = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: blind_tid.clone(),
            child_run_id: blind_run.clone(),
            title: "Blind Reviewer".to_owned(),
            task: "independent audit".to_owned(),
            role: Some("review".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: None,
            context_policy: Some(cgear_contracts::ThreadContextPolicy::Blind),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_blind.status, CommandReceiptStatus::Accepted);

    {
        let db = orch.db().lock().unwrap();
        let shell = ProjectionStore::get_thread_shell(db.connection(), &blind_tid)
            .unwrap()
            .unwrap();
        assert_eq!(shell.context_policy, cgear_contracts::ThreadContextPolicy::Blind);
        let run = ProjectionStore::get_run(db.connection(), &blind_run)
            .unwrap()
            .unwrap();
        assert!(run.fresh_context);
    }

    // Reusing an existing blind Worker via targetThreadId must also be rejected.
    let r_reuse_existing_blind = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: blind_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Invalid Blind Reuse Followup".to_owned(),
            task: "second review".to_owned(),
            role: Some("review".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: Some(blind_tid.clone()),
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_reuse_existing_blind.status, CommandReceiptStatus::Rejected);

    // 3. Verify default-deny MCP allowlist on blind Worker across tools/list, tool_search,
    //    direct tools/call, and tool_call proxy.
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
    let blind_token = state
        .mcp_registry
        .prepare_run(&blind_tid, &blind_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();

    // tools/list must only expose allowlisted blind tools (never thread/topic/project/delegate tools).
    let list_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/list",
        "params": {}
    });
    let list_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {blind_token}"))
                .body(Body::from(list_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_bytes = axum::body::to_bytes(list_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let list_payload: Value = serde_json::from_slice(&list_bytes).unwrap();
    let exposed_names: Vec<&str> = list_payload
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str))
        .collect();
    assert!(
        exposed_names.contains(&"tool_search")
            && exposed_names.contains(&"tool_call")
            && exposed_names.contains(&"cgear_submit_output"),
        "blind worker must eagerly expose allowlisted tool_search/tool_call/cgear_submit_output: {exposed_names:?}"
    );
    for name in &exposed_names {
        assert!(
            matches!(*name, "cgear_submit_output" | "tool_search" | "tool_call"),
            "unexpected tool exposed to blind worker in tools/list: {name}"
        );
    }

    // tool_search must not return any non-allowlisted tools.
    let (_, search_res) = mcp_call(&app, &blind_token, "tool_search", json!({ "query": "thread" })).await;
    assert!(!is_mcp_tool_error(&search_res), "tool_search failed: {search_res}");
    let search_text = search_res
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .unwrap_or("");
    assert!(
        !search_text.contains("cgear_thread_read")
            && !search_text.contains("cgear_topic_thread_find")
            && !search_text.contains("cgear_topic_get"),
        "tool_search leaked non-allowlisted tools to blind worker: {search_text}"
    );

    for blocked in [
        ("cgear_thread_list", json!({})),
        ("cgear_thread_search", json!({ "query": "brief" })),
        ("cgear_thread_read", json!({ "threadId": lead_tid })),
        ("cgear_thread_wait", json!({ "threadId": lead_tid })),
        ("cgear_topic_get", json!({})),
        ("cgear_topic_memory_list", json!({ "query": "secret" })),
        ("cgear_topic_thread_find", json!({ "query": "secret" })),
        ("cgear_topic_thread_read", json!({ "threadId": lead_tid })),
        ("delegate_task", json!({ "task": "nested" })),
        ("create_threads", json!({ "threads": [] })),
        ("cgear_project_list", json!({})),
        ("cgear_pending_request_list", json!({})),
    ] {
        let (_, direct) = mcp_call(&app, &blind_token, blocked.0, blocked.1.clone()).await;
        assert!(
            is_mcp_tool_error(&direct),
            "blind worker must be denied `{}` directly: {direct}",
            blocked.0
        );
        let (_, proxied) = mcp_call(
            &app,
            &blind_token,
            "tool_call",
            json!({ "name": blocked.0, "arguments": blocked.1 }),
        )
        .await;
        assert!(
            is_mcp_tool_error(&proxied),
            "blind worker must be denied `{}` via tool_call proxy: {proxied}",
            blocked.0
        );
    }

    // 4. Blind Worker MUST NOT submit structured output to any other thread/run (direct or via tool_call).
    let other_tid = ThreadId::new("th_other_structured");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: other_tid.clone(),
            project_id: Some(ProjectId::new("proj_blind")),
            title: "Other Structured".to_owned(),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: Some("grade".to_owned()),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: Some(json!({
                "type": "object",
                "properties": { "score": { "type": "integer" } },
                "required": ["score"]
            })),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let other_run = orch
        .get_thread_shell(&other_tid)
        .unwrap()
        .unwrap()
        .active_run_id
        .unwrap();
    let (_, cross_direct) = mcp_call(
        &app,
        &blind_token,
        "cgear_submit_output",
        json!({ "threadId": other_tid, "runId": other_run, "output": { "score": 1 } }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&cross_direct),
        "blind worker must be denied cross-thread cgear_submit_output: {cross_direct}"
    );
    let (_, cross_proxied) = mcp_call(
        &app,
        &blind_token,
        "tool_call",
        json!({
            "name": "cgear_submit_output",
            "arguments": { "threadId": other_tid, "runId": other_run, "output": { "score": 2 } }
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&cross_proxied),
        "blind worker must be denied cross-thread cgear_submit_output via tool_call: {cross_proxied}"
    );
    {
        let db = orch.db().lock().unwrap();
        let other_run_rec = ProjectionStore::get_run(db.connection(), &other_run)
            .unwrap()
            .unwrap();
        assert!(other_run_rec.structured_output.is_none());
    }

    // 5. Normal sibling Topic Worker MUST NOT inject messages or mutate queue on a blind Worker.
    let normal_token = state
        .mcp_registry
        .prepare_run(&normal_tid, &normal_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();
    let (_, send_to_blind) = mcp_call(
        &app,
        &normal_token,
        "cgear_thread_send",
        json!({ "threadId": blind_tid, "text": "leaked brief", "mode": "queue" }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&send_to_blind),
        "normal worker must be denied sending messages to blind worker: {send_to_blind}"
    );
    let (_, queue_on_blind) = mcp_call(
        &app,
        &normal_token,
        "cgear_queue",
        json!({ "action": "list", "threadId": blind_tid }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&queue_on_blind),
        "normal worker must be denied queue operations on blind worker: {queue_on_blind}"
    );

    // 6. Idempotent clientRequestId with mismatched contextPolicy MUST be rejected.
    let req_id = "idemp-policy-conflict".to_owned();
    let r_idemp_norm = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "First Normal".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some(req_id.clone()),
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_idemp_norm.status, CommandReceiptStatus::Accepted);
    let r_idemp_blind = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Conflicting Blind Replay".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: Some(req_id.clone()),
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(ProjectId::new("proj_blind")),
            target_thread_id: None,
            context_policy: Some(cgear_contracts::ThreadContextPolicy::Blind),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(r_idemp_blind.status, CommandReceiptStatus::Rejected);

    // Also verify MCP delegate_task fast-path idempotency rejects contextPolicy conflicts.
    let lead_token = state
        .mcp_registry
        .prepare_run(&lead_tid, &lead_run)
        .await
        .unwrap()
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .cloned()
        .unwrap();
    let (_, mcp_conflict) = mcp_call(
        &app,
        &lead_token,
        "delegate_task",
        json!({
            "task": "conflicting replay via mcp",
            "clientRequestId": req_id,
            "contextPolicy": "blind"
        }),
    )
    .await;
    assert!(
        is_mcp_tool_error(&mcp_conflict),
        "MCP delegate_task must reject conflicting clientRequestId contextPolicy: {mcp_conflict}"
    );
}
