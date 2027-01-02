use axum::body::Body;
use axum::http::{Request, StatusCode};
use cgear_contracts::{
    Actor, AuthScope, CommandId, CommandReceiptStatus, CreationSource, EnvironmentDescriptor,
    InteractionMode, ModelSelection, OrchestrationCommand, PairingExchangeRequest, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, ThreadId, TopicDetail, TopicId, TopicMemoryAuthor,
    TopicMemoryHistoryRecord, TopicMemoryKind, TopicProjectLinkInput, TopicShell,
};
use cgear_core::{Database, McpSessionFactory, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::{AppState, build_router, create_invite, exchange_invite};
use serde_json::json;
use tower::ServiceExt;

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-http-test-{}",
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

#[tokio::test]
async fn topic_http_endpoints_and_scratch_direct_access_guards() {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    orchestrator.set_topic_cwd_root(tmp.path().join("topic-cwd"));
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        std::sync::Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    let state = AppState::new(
        orchestrator.clone(),
        registry,
        "127.0.0.1:0".parse().unwrap(),
    );
    let app = build_router(state.clone());

    let meta = orchestrator.get_or_init_environment_meta().unwrap();
    let env_desc = EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        server_public_key: None,
        providers: vec![],
    };
    let token = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let invite = create_invite(
            &mut db,
            Some("test-client".to_owned()),
            vec![
                AuthScope::OrchestrationRead,
                AuthScope::OrchestrationOperate,
            ],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("invite");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "test-device".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange")
        .access_token
    };

    // Create a normal user project and a Topic bound to it.
    let user_proj = ProjectId::new("proj_http_user");
    let user_repo_dir = tmp.path().join("user-repo");
    std::fs::create_dir_all(&user_repo_dir).unwrap();
    let p_receipt = orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: user_proj.clone(),
            title: "HTTP User Repo".to_owned(),
            workspace_root: user_repo_dir.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(p_receipt.status, CommandReceiptStatus::Accepted);

    let topic_id = TopicId::new("topic_http_1");
    let lead_thread_id = ThreadId::new("thread_lead_http_1");
    let scratch_project_id = ProjectId::new("proj_scratch_http_1");
    let t_receipt = orchestrator
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "http-topic".to_owned(),
            title: "HTTP Topic".to_owned(),
            brief_md: "Coordinate the HTTP security guards and direct-access boundaries across bound repositories.".to_owned(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: vec![TopicProjectLinkInput {
                project_id: user_proj.clone(),
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(t_receipt.status, CommandReceiptStatus::Accepted);

    let m_receipt = orchestrator
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "api-style".to_owned(),
            kind: TopicMemoryKind::Decision,
            content: "Use REST for reads".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(false),
            expected_revision: None,
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .unwrap();
    assert_eq!(m_receipt.status, CommandReceiptStatus::Accepted);

    // 1. GET /api/projects hides topic_scratch.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/projects")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let projects: Vec<cgear_contracts::ProjectShell> = serde_json::from_slice(&body).unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].id, user_proj);

    // 2. GET /api/projects/{scratch_id}/... read endpoints are all forbidden.
    for uri in [
        format!("/api/projects/{scratch_project_id}/folders/scan"),
        format!("/api/projects/{scratch_project_id}/files/read?path=README.md"),
        format!("/api/projects/{scratch_project_id}/pull-request?reference=%231"),
        format!(
            "/api/projects/{scratch_project_id}/pull-request/diff?forge=github&repo=a/b&number=1"
        ),
        format!(
            "/api/projects/{scratch_project_id}/pull-request/activity?number=1&url=https://github.com/a/b/pull/1&headBranch=main&kind=comments&page=1"
        ),
        format!(
            "/api/projects/{scratch_project_id}/pull-request/discussions?number=1&url=https://github.com/a/b/pull/1&headBranch=main"
        ),
        format!("/api/projects/{scratch_project_id}/issues/1"),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&uri)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "uri={uri}");
    }

    // 2b. GET /api/projects/{user_proj}/files/read succeeds for a bound user project.
    std::fs::write(user_repo_dir.join("README.md"), "# User Repo\n").unwrap();
    let user_read_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/projects/{user_proj}/files/read?path=README.md"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(user_read_resp.status(), StatusCode::OK);
    let user_file: cgear_contracts::FileContent = serde_json::from_slice(
        &axum::body::to_bytes(user_read_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(user_file.exists);
    assert_eq!(user_file.content, "# User Repo\n");

    // 3. GET /api/topics returns the created topic.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/topics")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let topics: Vec<TopicShell> = serde_json::from_slice(&body).unwrap();
    assert_eq!(topics.len(), 1);
    assert_eq!(topics[0].id, topic_id);

    // 4. GET /api/topics/{id} returns TopicDetail with memory entries.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/topics/{topic_id}"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let detail: TopicDetail = serde_json::from_slice(&body).unwrap();
    assert_eq!(detail.memory_entries.len(), 1);
    let entry_id = detail.memory_entries[0].id.clone();

    // 5. GET /api/topics/{id}/memory/{entry_id}/history returns full snapshots.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/topics/{topic_id}/memory/{entry_id}/history"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let history: Vec<TopicMemoryHistoryRecord> = serde_json::from_slice(&body).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].snapshot.slug, "api-style");

    // 5b. POST /api/topics/{id}/starter-suggestions with a non-trivial Brief exercises the
    //     unavailable-provider fallback path and returns 200 OK with generic starters.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/topics/{topic_id}/starter-suggestions"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let starters: cgear_contracts::TopicStarterSuggestionsResponse =
        serde_json::from_slice(&body).unwrap();
    assert_eq!(
        starters.source,
        cgear_contracts::TopicStarterSuggestionsSource::Fallback
    );
    assert_eq!(starters.suggestions.len(), 3);
    assert_eq!(
        starters.suggestions[1],
        "Inspect bound repositories and map key files"
    );

    // 6. MCP cgear_project_read on scratch_project_id:
    //    - Allowed for owning Topic's Lead thread
    //    - Forbidden for an unrelated thread
    let unrelated_thread_id = ThreadId::new("thread_unrelated_1");
    let ut_receipt = orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: unrelated_thread_id.clone(),
            project_id: Some(user_proj.clone()),
            title: "Unrelated".to_owned(),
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
            workspace_mode: None,
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(ut_receipt.status, CommandReceiptStatus::Accepted);

    // Start an active run on both threads so MCP session tokens validate.
    let lead_run_id = RunId::generate();
    let r_lead = orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_thread_id.clone(),
            run_id: lead_run_id.clone(),
            text: "hi lead".to_owned(),
            attachments: Vec::new(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            model_selection: None,
            sender_thread_id: None,
            queue_if_running: false,
            restart_active: false,
            fresh_context: false,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(r_lead.status, CommandReceiptStatus::Accepted, "r_lead={r_lead:?}");

    let other_run_id = RunId::generate();
    let r_other = orchestrator
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: unrelated_thread_id.clone(),
            run_id: other_run_id.clone(),
            text: "hi other".to_owned(),
            attachments: Vec::new(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            model_selection: None,
            sender_thread_id: None,
            queue_if_running: false,
            restart_active: false,
            fresh_context: false,
            output_schema: None,
        })
        .await
        .unwrap();
    assert_eq!(r_other.status, CommandReceiptStatus::Accepted);

    let lead_inj = state
        .mcp_registry
        .prepare_run(&lead_thread_id, &lead_run_id)
        .await
        .unwrap();
    let other_inj = state
        .mcp_registry
        .prepare_run(&unrelated_thread_id, &other_run_id)
        .await
        .unwrap();
    let lead_token = lead_inj
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("lead mcp token")
        .clone();
    let other_token = other_inj
        .env
        .get(cgear_provider_pi::mcp_extension::CGEAR_MCP_BEARER_TOKEN_ENV)
        .expect("other mcp token")
        .clone();

    let mcp_call = |bearer: &str, project_id: &ProjectId| {
        let req_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "cgear_project_read",
                "arguments": { "projectId": project_id.as_str() }
            }
        });
        Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("authorization", format!("Bearer {bearer}"))
            .header("content-type", "application/json")
            .body(Body::from(req_body.to_string()))
            .unwrap()
    };

    let lead_resp = app
        .clone()
        .oneshot(mcp_call(&lead_token, &scratch_project_id))
        .await
        .unwrap();
    assert_eq!(lead_resp.status(), StatusCode::OK);
    let lead_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(lead_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        lead_json["result"]["isError"],
        json!(true),
        "no fake topic_scratch project row should exist, got {lead_json}"
    );

    let other_resp = app
        .clone()
        .oneshot(mcp_call(&other_token, &scratch_project_id))
        .await
        .unwrap();
    assert_eq!(other_resp.status(), StatusCode::OK);
    let other_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(other_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        other_json["result"]["isError"],
        json!(true),
        "expected unrelated thread to be forbidden from reading scratch project, got {other_json}"
    );

    // 7. POST /api/threads/{lead_thread_id}/create-project on a bound Topic Lead resolves to the bound project (200 OK).
    let create_proj_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{lead_thread_id}/create-project"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(create_proj_resp.status(), StatusCode::OK);
    let create_proj_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(create_proj_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        create_proj_json["project"]["id"],
        json!(user_proj.as_str())
    );

    // 8. MCP create_threads targeting scratch_project_id MUST be forbidden.
    let launch_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "create_threads",
            "arguments": {
                "projectId": scratch_project_id.as_str(),
                "threads": [{ "title": "Sneaky", "prompt": "hi" }]
            }
        }
    });
    let launch_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("authorization", format!("Bearer {other_token}"))
                .header("content-type", "application/json")
                .body(Body::from(launch_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(launch_resp.status(), StatusCode::OK);
    let launch_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(launch_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        launch_json["result"]["isError"],
        json!(true),
        "expected MCP create_threads on scratch project to fail, got {launch_json}"
    );

    // 9. Global inbox endpoints return 404 for nonexistent scratch_project_id.
    for uri in [
        format!("/api/issues?projectId={scratch_project_id}"),
        format!("/api/pull-requests?projectId={scratch_project_id}"),
    ] {
        let inbox_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&uri)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(inbox_resp.status(), StatusCode::NOT_FOUND, "uri={uri}");
    }

    // 10. Read-only thread endpoints on a bound Topic Lead resolve to the bound
    // primary user project (never exposing runtime cwd files), while unbound Topic
    // Leads return 409 topic_no_bound_project.
    let scratch_root = orchestrator
        .topic_runtime_cwd(&topic_id)
        .to_string_lossy()
        .into_owned();
    std::fs::create_dir_all(&scratch_root).unwrap();
    let secret_scratch_file = std::path::Path::new(&scratch_root).join("private.txt");
    std::fs::write(&secret_scratch_file, "private scratch content").unwrap();

    let lead_files_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{lead_thread_id}/files"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lead_files_resp.status(), StatusCode::OK);
    let lead_entries: Vec<cgear_contracts::FileEntry> = serde_json::from_slice(
        &axum::body::to_bytes(lead_files_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        lead_entries.iter().any(|e| e.name == "README.md"),
        "bound lead /files should list user repo: {lead_entries:?}"
    );
    assert!(
        !lead_entries.iter().any(|e| e.name == "private.txt"),
        "bound lead /files must never expose scratch files: {lead_entries:?}"
    );

    let lead_read_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{lead_thread_id}/files/read?path=README.md"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lead_read_resp.status(), StatusCode::OK);
    let lead_file: cgear_contracts::FileContent = serde_json::from_slice(
        &axum::body::to_bytes(lead_read_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(lead_file.exists);
    assert_eq!(lead_file.content, "# User Repo\n");

    let lead_pr_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{lead_thread_id}/pull-request"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lead_pr_resp.status(), StatusCode::OK);

    // Bound Topic Lead succeeds on project scripts, raw non-raster file read, create-project, and terminal creation.
    let lead_scripts_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{lead_thread_id}/scripts"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        lead_scripts_resp.status(),
        StatusCode::OK,
        "bound lead /scripts must resolve via bound primary project"
    );

    let lead_raw_md_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{lead_thread_id}/files/raw?path=README.md"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        lead_raw_md_resp.status(),
        StatusCode::OK,
        "bound lead /files/raw?path=README.md must resolve to bound project workspace"
    );

    let lead_term_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{lead_thread_id}/terminals"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from("{\"cols\":80,\"rows\":24}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        lead_term_resp.status(),
        StatusCode::OK,
        "bound lead POST /terminals must open a shell in the bound project"
    );
    let lead_term_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(lead_term_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    if let (Some(term_id), Some(session_gen)) = (
        lead_term_json["id"].as_str(),
        lead_term_json["sessionGeneration"].as_str(),
    ) {
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!(
                        "/api/threads/{lead_thread_id}/terminals/{term_id}?sessionGeneration={session_gen}"
                    ))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
    }

    // Other read-only PR/Issue/File/VCS endpoints on a bound Lead must resolve via primary project.
    for uri in [
        format!(
            "/api/threads/{lead_thread_id}/pull-request/diff?forge=github&repo=a/b&number=1"
        ),
        format!(
            "/api/threads/{lead_thread_id}/pull-request/activity?number=1&url=https://github.com/a/b/pull/1&headBranch=main&kind=comments&page=1"
        ),
        format!(
            "/api/threads/{lead_thread_id}/pull-request/discussions?number=1&url=https://github.com/a/b/pull/1&headBranch=main"
        ),
        format!("/api/threads/{lead_thread_id}/pull-request/ci-logs"),
        format!("/api/threads/{lead_thread_id}/issues/1"),
        format!("/api/threads/{lead_thread_id}/files/entries?query=README"),
        format!("/api/threads/{lead_thread_id}/files/search?q=User"),
        format!("/api/threads/{lead_thread_id}/files/ignored"),
        format!("/api/threads/{lead_thread_id}/vcs/status"),
        format!("/api/threads/{lead_thread_id}/vcs/branches"),
        format!("/api/threads/{lead_thread_id}/vcs/commits"),
        format!("/api/threads/{lead_thread_id}/vcs/diff"),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&uri)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            assert_ne!(
                json.get("code"),
                Some(&json!("topic_scratch_private")),
                "bound lead uri={uri} must not return topic_scratch_private: {json}"
            );
        }
    }

    // Bound Topic Lead still cannot read private scratch files via absolute path.
    let lead_abs_scratch_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{lead_thread_id}/files/read?path={}",
                    secret_scratch_file.to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lead_abs_scratch_resp.status(), StatusCode::FORBIDDEN);

    // Unbound Topic Lead MUST still reject read-only thread endpoints with 409 topic_no_bound_project.
    let unbound_lead_id = ThreadId::new("thread_lead_unbound_http");
    let unbound_receipt = orchestrator
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: TopicId::new("topic_unbound_http"),
            slug: "unbound-http-topic".to_owned(),
            title: "Unbound HTTP Topic".to_owned(),
            brief_md: "Verify unbound Topic Lead rejects project-scoped thread reads.".to_owned(),
            lead_thread_id: unbound_lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(unbound_receipt.status, CommandReceiptStatus::Accepted);

    for uri in [
        format!("/api/threads/{unbound_lead_id}/scripts"),
        format!("/api/threads/{unbound_lead_id}/files"),
        format!("/api/threads/{unbound_lead_id}/files/read?path=README.md"),
        format!("/api/threads/{unbound_lead_id}/pull-request"),
        format!(
            "/api/threads/{unbound_lead_id}/pull-request/diff?forge=github&repo=a/b&number=1"
        ),
        format!(
            "/api/threads/{unbound_lead_id}/pull-request/activity?number=1&url=https://github.com/a/b/pull/1&headBranch=main&kind=comments&page=1"
        ),
        format!(
            "/api/threads/{unbound_lead_id}/pull-request/discussions?number=1&url=https://github.com/a/b/pull/1&headBranch=main"
        ),
        format!("/api/threads/{unbound_lead_id}/pull-request/ci-logs"),
        format!("/api/threads/{unbound_lead_id}/issues/1"),
        format!("/api/threads/{unbound_lead_id}/vcs/status"),
        format!("/api/threads/{unbound_lead_id}/vcs/branches"),
        format!("/api/threads/{unbound_lead_id}/vcs/commits"),
        format!("/api/threads/{unbound_lead_id}/vcs/diff"),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&uri)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CONFLICT, "uri={uri}");
        let err: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            err["code"],
            json!("topic_no_bound_project"),
            "unbound lead uri={uri} must emit topic_no_bound_project: {err}"
        );
    }

    let abs_read_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{unrelated_thread_id}/files/read?path={}",
                    secret_scratch_file.to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(abs_read_resp.status(), StatusCode::FORBIDDEN);

    // 11. GET /api/fs/browse on both topic-cwd and legacy topic-scratch roots must be 403 Forbidden.
    for blocked_dir in [
        tmp.path().join("topic-cwd"),
        tmp.path().join("topic-scratch"),
    ] {
        std::fs::create_dir_all(&blocked_dir).unwrap();
        let browse_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/fs/browse?path={}",
                        blocked_dir.to_string_lossy()
                    ))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            browse_resp.status(),
            StatusCode::FORBIDDEN,
            "browse must block {}",
            blocked_dir.display()
        );
    }

    // Legacy on-disk `<data_dir>/topic-scratch` files stay blocked on files/read and files/raw.
    let legacy_scratch_file = tmp.path().join("topic-scratch").join("legacy-note.txt");
    std::fs::write(&legacy_scratch_file, "legacy secret").unwrap();
    let legacy_read_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{unrelated_thread_id}/files/read?path={}",
                    legacy_scratch_file.to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(legacy_read_resp.status(), StatusCode::FORBIDDEN);
    let legacy_scratch_img = tmp.path().join("topic-scratch").join("legacy.png");
    std::fs::write(&legacy_scratch_img, b"secret").unwrap();
    let legacy_raw_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{lead_thread_id}/files/raw?path={}",
                    legacy_scratch_img.to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(legacy_raw_resp.status(), StatusCode::FORBIDDEN);

    let term_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{unbound_lead_id}/terminals"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from("{\"cols\":80,\"rows\":24}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(term_resp.status(), StatusCode::CONFLICT);
    let term_err: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(term_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        term_err["code"],
        json!("topic_no_bound_project"),
        "unbound lead terminal rejection must emit topic_no_bound_project: {term_err}"
    );

    let unbound_create_proj_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{unbound_lead_id}/create-project"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unbound_create_proj_resp.status(), StatusCode::CONFLICT);
    let unbound_create_proj_err: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(unbound_create_proj_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        unbound_create_proj_err["code"],
        json!("topic_no_bound_project"),
        "unbound lead create-project rejection must emit topic_no_bound_project: {unbound_create_proj_err}"
    );

    // 12. MCP cgear_project_create with createWorkspaceRootIfMissing=true inside scratch MUST fail WITHOUT creating the directory.
    let sneaky_dir = std::path::Path::new(&scratch_root).join("sneaky-subdir");
    let create_body = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "cgear_project_create",
            "arguments": {
                "title": "Sneaky",
                "workspaceRoot": sneaky_dir.to_string_lossy(),
                "createWorkspaceRootIfMissing": true
            }
        }
    });
    let mcp_create_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("authorization", format!("Bearer {other_token}"))
                .header("content-type", "application/json")
                .body(Body::from(create_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mcp_create_resp.status(), StatusCode::OK);
    let mcp_create_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(mcp_create_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(mcp_create_json["result"]["isError"], json!(true));
    assert!(!sneaky_dir.exists(), "rejected cgear_project_create must not leave directory on disk");

    // 13. HTTP POST /api/projects/clone into scratch MUST return 403 Forbidden without cloning.
    let clone_target = std::path::Path::new(&scratch_root).join("cloned-repo");
    let clone_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/projects/clone")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "url": "https://github.com/example/repo.git",
                        "destinationDir": clone_target.to_string_lossy()
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(clone_resp.status(), StatusCode::FORBIDDEN);
    assert!(!clone_target.exists(), "rejected clone must not write into scratch");

    // 14. Unbound Topic Lead threads may read safe absolute local raster images (e.g. provider
    //     artifact directories like `.../brain/<id>/render.jpg`), while relative paths,
    //     non-images, sensitive paths, internal paths, and symlinks remain forbidden.
    let brain_dir = tmp
        .path()
        .join("providers")
        .join("antigravity")
        .join("brain")
        .join("conv-123");
    std::fs::create_dir_all(&brain_dir).unwrap();
    let brain_jpg = brain_dir.join("mockup.jpg");
    let jpg_bytes = b"\xff\xd8\xff\xe0MOCKUP";
    std::fs::write(&brain_jpg, jpg_bytes).unwrap();

    let raw_jpg_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{unbound_lead_id}/files/raw?path={}",
                    brain_jpg.to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(raw_jpg_resp.status(), StatusCode::OK);
    assert_eq!(
        raw_jpg_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    let raw_jpg_body = axum::body::to_bytes(raw_jpg_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    assert_eq!(raw_jpg_body.as_ref(), jpg_bytes);

    // Relative path on unbound Topic Lead is rejected with 409 topic_no_bound_project.
    let rel_png_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/threads/{unbound_lead_id}/files/raw?path=private.txt"))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rel_png_resp.status(), StatusCode::CONFLICT);
    let rel_err: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(rel_png_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(rel_err["code"], json!("topic_no_bound_project"));

    // Non-image files, secrets dirs, internal scratch images, and symlinks to sensitive files are 403 on unbound Lead.
    let blocked_files = [
        tmp.path().join("cgear.db"),
        tmp.path().join("data.sqlite"),
        tmp.path().join("auth.json"),
        tmp.path().join(".env"),
        tmp.path().join("secrets").join("token.png"),
        std::path::Path::new(&scratch_root).join("scratch.png"),
    ];
    for path in &blocked_files {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, b"secret").unwrap();
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/threads/{unbound_lead_id}/files/raw?path={}",
                        path.to_string_lossy()
                    ))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "unbound lead raw fetch must block {}",
            path.display()
        );
    }
    // Bound Topic Lead still cannot fetch internal topic-cwd images directly.
    let bound_scratch_img_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/threads/{lead_thread_id}/files/raw?path={}",
                    std::path::Path::new(&scratch_root).join("scratch.png").to_string_lossy()
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bound_scratch_img_resp.status(), StatusCode::FORBIDDEN);
    #[cfg(unix)]
    {
        let symlink_png = brain_dir.join("evil.png");
        std::os::unix::fs::symlink(tmp.path().join("auth.json"), &symlink_png).unwrap();
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/threads/{unbound_lead_id}/files/raw?path={}",
                        symlink_png.to_string_lossy()
                    ))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    // 14b. Leading `~/` expands to HOME before UnboundLeadRasterOnly validation,
    //      allowing safe raster images while keeping non-raster, sensitive, internal,
    //      symlink, traversal, and malformed `~//` paths forbidden.
    {
        struct EnvGuard {
            key: &'static str,
            prev: Option<std::ffi::OsString>,
        }
        impl EnvGuard {
            fn set(key: &'static str, val: &std::ffi::OsStr) -> Self {
                let prev = std::env::var_os(key);
                unsafe {
                    std::env::set_var(key, val);
                }
                Self { key, prev }
            }
        }
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                unsafe {
                    match self.prev.take() {
                        Some(v) => std::env::set_var(self.key, v),
                        None => std::env::remove_var(self.key),
                    }
                }
            }
        }

        let _home_guard = EnvGuard::set("HOME", tmp.path().as_os_str());
        for target_tid in [lead_thread_id.clone(), unbound_lead_id.clone()] {
            let tilde_jpg_resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!(
                            "/api/threads/{target_tid}/files/raw?path=~/providers/antigravity/brain/conv-123/mockup.jpg"
                        ))
                        .header("authorization", format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                tilde_jpg_resp.status(),
                StatusCode::OK,
                "tilde raster preview must succeed for {target_tid}"
            );
            assert_eq!(
                tilde_jpg_resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("image/jpeg")
            );
            let tilde_jpg_body = axum::body::to_bytes(tilde_jpg_resp.into_body(), 1024 * 1024)
                .await
                .unwrap();
            assert_eq!(tilde_jpg_body.as_ref(), jpg_bytes);
        }

        let scratch_rel = std::path::Path::new(&scratch_root)
            .strip_prefix(tmp.path())
            .expect("scratch under tmp");
        let scratch_tilde_path = format!("~/{}/scratch.png", scratch_rel.to_string_lossy());
        let mut blocked_tilde_paths = vec![
            "~/cgear.db".to_owned(),
            "~/data.sqlite".to_owned(),
            "~/auth.json".to_owned(),
            "~/.env".to_owned(),
            "~/secrets/token.png".to_owned(),
            scratch_tilde_path,
            "~/../outside.png".to_owned(),
            "~//etc/passwd.png".to_owned(),
            "~/".to_owned(),
        ];
        #[cfg(unix)]
        blocked_tilde_paths.push(
            "~/providers/antigravity/brain/conv-123/evil.png".to_owned(),
        );
        for target_tid in [lead_thread_id.clone(), unbound_lead_id.clone()] {
            for tilde_path in &blocked_tilde_paths {
                let resp = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .uri(format!(
                                "/api/threads/{target_tid}/files/raw?path={tilde_path}"
                            ))
                            .header("authorization", format!("Bearer {token}"))
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    resp.status(),
                    StatusCode::FORBIDDEN,
                    "raw fetch for {target_tid} must block {tilde_path}"
                );
            }
        }
    }

    // 15. Topic Lead MCP sessions are allowed to call visual/attachment tools:
    //     html_preview, html_render, cgear_attachment_prepare_upload,
    //     cgear_attachment_discard, cgear_thread_send_attachments.
    let lead_mcp_call = |id: u64, name: &str, arguments: serde_json::Value| {
        let req_body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": arguments
            }
        });
        Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("authorization", format!("Bearer {lead_token}"))
            .header("content-type", "application/json")
            .body(Body::from(req_body.to_string()))
            .unwrap()
    };

    let html_resp = app
        .clone()
        .oneshot(lead_mcp_call(
            10,
            "html_preview",
            json!({ "title": "Mockup", "html": "<h1>Hello</h1>" }),
        ))
        .await
        .unwrap();
    assert_eq!(html_resp.status(), StatusCode::OK);
    let html_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(html_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_ne!(
        html_json["result"]["isError"],
        json!(true),
        "expected html_preview to succeed for Topic Lead, got {html_json}"
    );

    let render_resp = app
        .clone()
        .oneshot(lead_mcp_call(
            11,
            "html_render",
            json!({ "html": "<h1>Hello</h1>" }),
        ))
        .await
        .unwrap();
    assert_eq!(render_resp.status(), StatusCode::OK);
    let render_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(render_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    let render_text = render_json.to_string();
    assert!(
        !render_text.contains("blocked for Topic Lead"),
        "expected html_render not to be blocked by Topic Lead allowlist, got {render_json}"
    );

    let upload_resp = app
        .clone()
        .oneshot(lead_mcp_call(
            12,
            "cgear_attachment_prepare_upload",
            json!({
                "name": "diagram.png",
                "mimeType": "image/png",
                "dataBase64": cgear_core::attachments::base64_encode(b"\x89PNG\r\n\x1a\n")
            }),
        ))
        .await
        .unwrap();
    assert_eq!(upload_resp.status(), StatusCode::OK);
    let upload_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(upload_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_ne!(
        upload_json["result"]["isError"],
        json!(true),
        "expected cgear_attachment_prepare_upload to succeed for Topic Lead, got {upload_json}"
    );
    let uploaded_meta: serde_json::Value = serde_json::from_str(
        upload_json["result"]["content"][0]["text"]
            .as_str()
            .expect("upload response text"),
    )
    .unwrap();
    let att_id = uploaded_meta["attachmentId"].as_str().expect("attachmentId");

    let discard_resp = app
        .clone()
        .oneshot(lead_mcp_call(
            13,
            "cgear_attachment_discard",
            json!({ "attachmentId": att_id }),
        ))
        .await
        .unwrap();
    assert_eq!(discard_resp.status(), StatusCode::OK);
    let discard_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(discard_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_ne!(
        discard_json["result"]["isError"],
        json!(true),
        "expected cgear_attachment_discard to succeed for Topic Lead, got {discard_json}"
    );

    let send_att_resp = app
        .clone()
        .oneshot(lead_mcp_call(
            14,
            "cgear_thread_send_attachments",
            json!({ "attachments": [] }),
        ))
        .await
        .unwrap();
    assert_eq!(send_att_resp.status(), StatusCode::OK);
    let send_att_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(send_att_resp.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        !send_att_json.to_string().contains("blocked for Topic Lead"),
        "expected cgear_thread_send_attachments not to be blocked by Topic Lead allowlist, got {send_att_json}"
    );
}

#[tokio::test]
async fn starter_suggestions_http_cases_404_409_fallback_and_generated() {
    use async_trait::async_trait;
    use cgear_contracts::{
        IsoDateTime, LeadEnforcementLevel, ProviderAdapter, ProviderAdapterError,
        ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind, ProviderEvent,
        ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionInput,
        ProviderOpenSessionOutput, ProviderRespondRequestInput, ProviderSessionCapabilities,
        ProviderStartTurnInput, ProviderSteerTurnInput, ProviderStreamingCapabilities,
        ProviderToolCapabilities, ProviderTurnCapabilities, RuntimePolicyEnforcement, SessionId,
        TurnItemId,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::{Mutex, mpsc};

    #[derive(Clone)]
    struct FakeAdapter {
        id: ProviderInstanceId,
        open_count: Arc<AtomicUsize>,
        tx: Arc<Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
    }
    #[async_trait]
    impl ProviderAdapter for FakeAdapter {
        fn instance_id(&self) -> &ProviderInstanceId {
            &self.id
        }
        fn driver(&self) -> ProviderDriverKind {
            ProviderDriverKind::Pi
        }
        fn capabilities(&self) -> ProviderCapabilities {
            ProviderCapabilities {
                sessions: ProviderSessionCapabilities {
                    supports_model_switch_in_session: true,
                    supports_runtime_mode_switch_in_session: true,
                    can_resume_after_restart: true,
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
                    supports_command_approval: true,
                    supports_file_change_approval: true,
                    supports_structured_questions: false,
                },
                runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
                lead_enforcement: LeadEnforcementLevel::Enforced,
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
                id: "deepseek-flash".to_owned(),
                label: None,
                description: None,
                options: Vec::new(),
                context_window: None,
                is_default: Some(true),
            }])
        }
        async fn open_session(
            &self,
            _: ProviderOpenSessionInput,
            events: mpsc::UnboundedSender<ProviderEvent>,
        ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
            self.open_count.fetch_add(1, Ordering::SeqCst);
            *self.tx.lock().await = Some(events);
            Ok(ProviderOpenSessionOutput::created("fake"))
        }
        async fn start_turn(
            &self,
            input: ProviderStartTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            let tx = self.tx.lock().await.clone().expect("events tx");
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: TurnItemId::new("i1"),
                delta: r#"{"orientation":"Ready.","suggestions":["Map repo","Plan work"]}"#
                    .to_owned(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: None,
                usage: None,
                completed_at: IsoDateTime::now(),
            });
            Ok(())
        }
        async fn steer_turn(&self, _: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn interrupt_turn(
            &self,
            _: ProviderInterruptTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn respond_to_request(
            &self,
            _: ProviderRespondRequestInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
        async fn close_session(&self, _: &SessionId) -> Result<(), ProviderAdapterError> {
            Ok(())
        }
    }

    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("db");
    let orchestrator = Orchestrator::new(db, OrchestratorConfig::default());
    orchestrator.set_topic_cwd_root(tmp.path().join("topic-cwd"));
    let fake = FakeAdapter {
        id: ProviderInstanceId::new("pi"),
        open_count: Arc::new(AtomicUsize::new(0)),
        tx: Arc::new(Mutex::new(None)),
    };
    let registry = ProviderRegistry::new();
    registry.register(Arc::new(fake.clone()), "Pi", true);
    registry.warm_descriptors().await;

    let state = AppState::new(
        orchestrator.clone(),
        registry,
        "127.0.0.1:0".parse().unwrap(),
    );
    let app = build_router(state.clone());
    let meta = orchestrator.get_or_init_environment_meta().unwrap();
    let env_desc = EnvironmentDescriptor {
        environment_id: meta.environment_id,
        name: meta.display_name,
        version: state.version.clone(),
        protocol_version: cgear_contracts::PROTOCOL_VERSION,
        listen_addr: state.listen_addr.clone(),
        requires_pairing: true,
        server_public_key: None,
        providers: vec![],
    };
    let token = {
        let mut db = state.orchestrator.db().lock().expect("db lock");
        let invite = create_invite(
            &mut db,
            Some("test".to_owned()),
            vec![AuthScope::OrchestrationRead, AuthScope::OrchestrationOperate],
            RuntimeMode::FullAccess,
            300,
        )
        .expect("invite");
        exchange_invite(
            &mut db,
            &PairingExchangeRequest {
                code: invite.code,
                device_label: "test-device".to_owned(),
                device_os: None,
                device_type: None,
            },
            env_desc,
        )
        .expect("exchange")
        .access_token
    };

    let call = |topic_id: &str| {
        let app = app.clone();
        let token = token.clone();
        let uri = format!("/api/topics/{topic_id}/starter-suggestions");
        async move {
            app.oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap()
        }
    };

    // 1. Missing topic returns 404.
    assert_eq!(call("missing_topic").await.status(), StatusCode::NOT_FOUND);

    // 2. Empty brief returns fallback with zero opens.
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "deepseek-flash".to_owned(),
        options: Vec::new(),
    };
    let create_topic = |id: &str, brief: &str| {
        orchestrator.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: TopicId::new(id),
            slug: id.to_owned(),
            title: id.to_owned(),
            brief_md: brief.to_owned(),
            lead_thread_id: ThreadId::new(format!("lead_{id}")),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: Vec::new(),
        })
    };
    assert_eq!(
        create_topic("topic_short", "").await.unwrap().status,
        CommandReceiptStatus::Accepted
    );
    let resp = call("topic_short").await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body: cgear_contracts::TopicStarterSuggestionsResponse =
        serde_json::from_slice(&axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(body.source, cgear_contracts::TopicStarterSuggestionsSource::Fallback);
    assert_eq!(fake.open_count.load(Ordering::SeqCst), 0);

    // 3. Valid empty Lead with sufficient brief returns generated response.
    assert_eq!(
        create_topic("topic_gen", "Migrate pairing auth tokens cleanly.")
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    let resp = call("topic_gen").await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body: cgear_contracts::TopicStarterSuggestionsResponse =
        serde_json::from_slice(&axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(body.source, cgear_contracts::TopicStarterSuggestionsSource::Generated);
    assert_eq!(body.suggestions, vec!["Map repo", "Plan work"]);
    assert_eq!(fake.open_count.load(Ordering::SeqCst), 1);

    // 4. Ineligible Lead thread (wrong project) returns 409 Conflict.
    assert_eq!(
        create_topic("topic_bad_lead", "Migrate pairing auth tokens cleanly.")
            .await
            .unwrap()
            .status,
        CommandReceiptStatus::Accepted
    );
    {
        let db = state.orchestrator.db().lock().expect("db lock");
        db.connection()
            .execute(
                "INSERT INTO projects (id, title, workspace_root, created_at, updated_at)
                 VALUES ('proj_wrong_lead', 'Wrong', '/tmp/wrong-lead', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .expect("insert wrong project");
        db.connection()
            .execute(
                "UPDATE threads SET project_id = 'proj_wrong_lead' WHERE id = 'lead_topic_bad_lead'",
                [],
            )
            .expect("corrupt lead project_id");
    }
    assert_eq!(call("topic_bad_lead").await.status(), StatusCode::CONFLICT);
}
