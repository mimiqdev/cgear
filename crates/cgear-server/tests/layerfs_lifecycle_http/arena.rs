use super::*;
use cgear_contracts::{
    CandidateGroupStatus, IsoDateTime, OrchestratorMode, ProviderEvent, RunId, TopicId,
};
use cgear_core::EffectWorker;
use cgear_provider_pi::{PiAdapterConfig, PiProviderAdapter};
use cgear_server::mcp::{McpRunScope, OrchestratorMcpService};
use std::sync::Arc;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires LayerFS 2.0.2, FUSE and a supported SQLite filesystem under ~/.cache"]
async fn real_layerfs_arena_promotes_over_http() {
    let temp = TempDir(
        PathBuf::from(std::env::var_os("HOME").unwrap())
            .join(".cache")
            .join(format!("cgear-arena-{}", uuid::Uuid::new_v4())),
    );
    let repo = temp.path().join("repo");
    init_git_repo(&repo);
    let _mounts = Mounts(temp.path().join("layerfs"));
    let orch = Orchestrator::new(
        Database::open(temp.path().join("cgear.db")).unwrap(),
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    let registry = ProviderRegistry::new();
    let state = AppState::new_with_worktrees_root(
        orch.clone(),
        registry.clone(),
        "127.0.0.1:0".parse().unwrap(),
        temp.path().join("worktrees"),
    );
    let project = ProjectId::generate();
    let topic = TopicId::generate();
    let lead = ThreadId::generate();
    let lead_run = RunId::generate();
    {
        let db = orch.db().lock().unwrap();
        let mut settings = SettingsStore::get_server_settings(db.connection()).unwrap();
        settings.orchestrator_mode = OrchestratorMode::V2;
        SettingsStore::save_server_settings(db.connection(), &settings).unwrap();
    }
    for cmd in [
        OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project.clone(),
            title: "Test".into(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: Some(model_selection()),
        },
        OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic.clone(),
            slug: "test".into(),
            title: "Arena".into(),
            brief_md: String::new(),
            lead_thread_id: lead.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model_selection(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: None,
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id: project,
                is_primary: true,
                note: String::new(),
            }],
        },
        OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: lead_run.clone(),
            text: "Compare".into(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: vec![],
            output_schema: None,
        },
    ] {
        assert_eq!(orch.dispatch(cmd).await.unwrap().error, None);
    }
    // The MCP caller needs a registered provider. Never launch a real agent or load user models.
    let tools = ProviderRegistry::new();
    let config = PiAdapterConfig::new(ProviderInstanceId::new("pi")).with_binary_path("/bin/false");
    tools.register(Arc::new(PiProviderAdapter::new(config)), "Pi", true);
    let mcp = OrchestratorMcpService::new(
        orch.clone(),
        tools,
        McpRunScope {
            parent_thread_id: lead,
            parent_run_id: lead_run,
            session_epoch: 1,
            effective_runtime_mode: RuntimeMode::FullAccess,
            active: true,
        },
    );
    let group: cgear_contracts::CandidateGroup = serde_json::from_value(
        mcp.call_tool("delegate_candidates", &json!({
            "task":"Implement", "modelSelection": model_selection(),
            "verifyCommand":"grep candidate README.md",
            "candidates":[{"title":"Small patch"}, {"title":"Refactor", "task":"Replace parser", "role":"engineer"}]
        })).await.unwrap()
    ).unwrap();
    assert_eq!(group.entries[1].role.as_deref(), Some("engineer"));
    let denied = mcp
        .call_tool(
            "promote_candidate",
            &json!({
                "groupId":group.group_id, "winnerTaskId":group.entries[0].task_id
            }),
        )
        .await
        .unwrap_err();
    assert!(denied.message.contains("Promote Winner"));
    let mut roots = vec![];
    for (index, entry) in group.entries.iter().enumerate() {
        let root = PathBuf::from(
            orch.get_thread_shell(&entry.thread_id)
                .unwrap()
                .unwrap()
                .workspace
                .unwrap()
                .root_path,
        );
        assert_eq!(
            std::fs::read_to_string(root.join("README.md")).unwrap(),
            "hello\n"
        );
        std::fs::write(root.join("README.md"), format!("candidate {index}\n")).unwrap();
        roots.push(root);
        let run = orch
            .get_delegated_task(&entry.task_id)
            .unwrap()
            .unwrap()
            .child_run_id
            .unwrap();
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: entry.thread_id.clone(),
            run_id: run,
            native_turn_id: None,
            summary: None,
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();
    }
    let worker = EffectWorker::start(orch.clone(), registry);
    let ready = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let group = orch
                .get_topic_detail(&topic)
                .unwrap()
                .unwrap()
                .candidate_groups
                .remove(0);
            if group.status == CandidateGroupStatus::Ready {
                break group;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    for entry in &ready.entries {
        assert!(entry.verify_result.as_ref().unwrap().passed, "{entry:?}");
        let stats = entry.diff_stats.as_ref().unwrap();
        assert_eq!(
            (stats.files_changed, stats.insertions, stats.deletions),
            (1, 1, 1)
        );
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(start_server(listener, state));
    let path = format!("/api/candidate-groups/{}/promote", group.group_id);
    let body = json!({"winnerTaskId":group.entries[0].task_id});
    let peer = exchange_token(addr, &orch, default_scopes(), Some(PEER_SERVER_DEVICE_TYPE)).await;
    assert_eq!(
        http_request(addr, "POST", &path, Some(&peer), Some(&body))
            .await
            .0,
        403
    );
    let token = exchange_token(addr, &orch, default_scopes(), None).await;
    let (code, result) = http_request(addr, "POST", &path, Some(&token), Some(&body)).await;
    assert_eq!(code, 200, "{result}");
    assert_eq!(
        result["workspaceSnapshot"],
        json!(ready.entries[0].workspace_snapshot)
    );
    assert!(roots[0].join("README.md").exists());
    assert!(!roots[1].join("README.md").exists());
    server.abort();
    worker.shutdown().await;
}
