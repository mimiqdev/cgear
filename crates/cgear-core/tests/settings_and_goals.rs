use std::collections::BTreeMap;

use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, InteractionMode, IsoDateTime,
    McpServerConfig, McpTransport, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderEvent, ProviderInstanceId, RunId, RuntimeMode, ScheduledTaskRecord, ServerSettings,
    ThreadGoalAction, ThreadGoalStatus, ThreadId, TokenUsage, TurnItem,
};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, SettingsStore,
};

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "settings-goals-test".to_owned(),
            ..Default::default()
        },
    )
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
            title: "Settings & Goals Project".to_owned(),
            workspace_root: "/tmp/settings-goals-workspace".to_owned(),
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

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: RunId,
    text: &str,
) -> CommandReceiptStatus {
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id,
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
        .expect("dispatch run send message");
    receipt.status
}

async fn settle_run(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    text: Option<&str>,
    usage: Option<TokenUsage>,
) {
    if let Some(text) = text {
        orch.ingest_provider_event(ProviderEvent::TextDelta {
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            item_id: cgear_contracts::TurnItemId::generate(),
            delta: text.to_owned(),
        })
        .await
        .expect("ingest text delta");
    }
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: None,
        usage,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("ingest turn settled");
}

#[test]
fn settings_store_crud_persists_settings_mcp_and_scheduled_tasks() {
    let db = Database::open_in_memory().expect("open db");

    // Server settings default + save/load round trip.
    let defaults = SettingsStore::get_server_settings(db.connection()).expect("default settings");
    assert_eq!(defaults.default_runtime_mode, RuntimeMode::FullAccess);
    assert_eq!(
        defaults.default_workspace_mode,
        cgear_contracts::WorkspaceMode::Shared
    );
    assert!(defaults.auto_title_enabled);
    assert!(defaults.keep_awake_while_agents_work);
    assert!(defaults.continue_threads_after_server_update);
    assert!(defaults.providers.is_empty());
    assert_eq!(defaults.layerfs_idle_unmount_minutes, Some(45));
    let omitted: ServerSettings = serde_json::from_str("{}").unwrap();
    assert_eq!(omitted.layerfs_idle_unmount_minutes, Some(45));

    let mut providers = BTreeMap::new();
    providers.insert(
        "pi".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            command: Some("/opt/pi".to_owned()),
            ..cgear_contracts::ProviderSettingsEntry::new(cgear_contracts::ProviderDriverKind::Pi)
        },
    );
    providers.insert(
        "codex".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            command: Some("/opt/codex".to_owned()),
            ..cgear_contracts::ProviderSettingsEntry::new(cgear_contracts::ProviderDriverKind::Codex)
        },
    );
    providers.insert(
        "antigravity".to_owned(),
        cgear_contracts::ProviderSettingsEntry {
            options: cgear_contracts::ProviderSpecificOptions {
                gemini_dir: Some("/tmp/agy".to_owned()),
            },
            ..cgear_contracts::ProviderSettingsEntry::new(
                cgear_contracts::ProviderDriverKind::Antigravity,
            )
        },
    );

    let settings = ServerSettings {
        default_runtime_mode: RuntimeMode::Auto,
        default_workspace_mode: cgear_contracts::WorkspaceMode::Worktree,
        default_workspace_backend: cgear_contracts::WorkspaceBackendKind::GitWorktree,
        orchestrator_mode: cgear_contracts::OrchestratorMode::V1,
        auto_title_enabled: false,
        keep_awake_while_agents_work: true,
        continue_threads_after_server_update: false,
        allow_peer_client_pairing: false,
        automatic_git_fetch_interval: 0,
        providers,
        layerfs_bin: None,
        layerfs_root: None,
        layerfs_idle_unmount_minutes: Some(0),
        custom_instructions: Some("Be concise.".to_owned()),
        auto_compact_threshold_tokens: None,
        auto_compact_idle_minutes: None,
    };
    SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
    assert_eq!(
        SettingsStore::get_server_settings(db.connection()).expect("load settings"),
        settings
    );

    // MCP servers CRUD.
    let now = IsoDateTime::now();
    let mut stdio = McpServerConfig {
        id: "mcp_stdio".to_owned(),
        name: "stdio server".to_owned(),
        transport: McpTransport::Stdio {
            command: "npx".to_owned(),
            args: vec!["-y".to_owned(), "server".to_owned()],
            env: BTreeMap::from([("TOKEN".to_owned(), "abc".to_owned())]),
        },
        enabled: true,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    let http = McpServerConfig {
        id: "mcp_http".to_owned(),
        name: "http server".to_owned(),
        transport: McpTransport::Http {
            url: "http://127.0.0.1:9999/mcp".to_owned(),
            headers: BTreeMap::from([("X-Header".to_owned(), "value".to_owned())]),
        },
        enabled: false,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    SettingsStore::upsert_mcp_server(db.connection(), &stdio).expect("insert stdio");
    SettingsStore::upsert_mcp_server(db.connection(), &http).expect("insert http");
    let servers = SettingsStore::list_mcp_servers(db.connection()).expect("list mcp");
    assert_eq!(servers.len(), 2);

    stdio.name = "stdio server updated".to_owned();
    stdio.enabled = false;
    stdio.updated_at = IsoDateTime::now();
    SettingsStore::upsert_mcp_server(db.connection(), &stdio).expect("update stdio");
    let servers = SettingsStore::list_mcp_servers(db.connection()).expect("list mcp");
    let loaded = servers
        .iter()
        .find(|server| server.id == "mcp_stdio")
        .expect("stdio present");
    assert_eq!(loaded.name, "stdio server updated");
    assert!(!loaded.enabled);
    assert!(SettingsStore::delete_mcp_server(db.connection(), "mcp_http").expect("delete http"));
    assert!(!SettingsStore::delete_mcp_server(db.connection(), "missing").expect("delete missing"));
    assert_eq!(
        SettingsStore::list_mcp_servers(db.connection())
            .expect("list after delete")
            .len(),
        1
    );

    // Scheduled tasks CRUD.
    let task = ScheduledTaskRecord {
        id: "sched_1".to_owned(),
        project_id: Some(ProjectId::new("proj_test")),
        thread_id: Some(ThreadId::new("thread_test")),
        name: "Nightly".to_owned(),
        cron_expression: Some("0 3 * * *".to_owned()),
        run_at: None,
        prompt: "Do the thing".to_owned(),
        enabled: true,
        thread_strategy: cgear_contracts::ScheduledThreadStrategy::Reuse,
        model_selection: None,
        runtime_mode: None,
        workspace_mode: None,
        last_run_at: None,
        next_run_at: None,
        last_error: None,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    SettingsStore::upsert_scheduled_task(db.connection(), &task).expect("insert task");
    let loaded = SettingsStore::get_scheduled_task(db.connection(), "sched_1")
        .expect("get task")
        .expect("task present");
    assert_eq!(loaded, task);

    let mut updated = loaded;
    updated.enabled = false;
    updated.last_error = Some("boom".to_owned());
    updated.updated_at = IsoDateTime::now();
    SettingsStore::upsert_scheduled_task(db.connection(), &updated).expect("update task");
    assert_eq!(
        SettingsStore::list_scheduled_tasks(db.connection()).expect("list tasks"),
        vec![updated]
    );
    assert!(SettingsStore::delete_scheduled_task(db.connection(), "sched_1").expect("delete task"));
    assert!(
        SettingsStore::get_scheduled_task(db.connection(), "sched_1")
            .expect("get deleted")
            .is_none()
    );
}

#[tokio::test]
async fn auto_title_goal_compact_and_token_usage_flow() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // Ensure auto-title is enabled in settings.
    let mut settings = SettingsStore::get_server_settings(
        orch.db().lock().expect("db lock").connection(),
    )
    .expect("get settings");
    settings.auto_title_enabled = true;
    SettingsStore::save_server_settings(
        orch.db().lock().expect("db lock").connection(),
        &settings,
    )
    .expect("save settings");

    let thread_id = create_thread(&orch, &project_id, "New thread").await;

    // 1. Auto-title on first message + TokenUsage persistence.
    let run1 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run1.clone(), "  First line title\nSecond line").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.title, "First line title");
    assert_eq!(detail.runs.len(), 1);
    assert_eq!(detail.runs[0].id, run1);

    let usage1 = TokenUsage {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_tokens: 3,
        cache_write_tokens: 2,
        total_tokens: 23,
        context_tokens: None,
    };
    settle_run(&orch, &thread_id, &run1, Some("Hello there"), Some(usage1)).await;
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let stored_run = detail.runs.iter().find(|run| run.id == run1).unwrap();
    assert_eq!(stored_run.usage, Some(usage1));
    assert_eq!(detail.thread.status, cgear_contracts::ThreadStatus::Idle);

    // 2. `/goal <objective>` sets goal active and runs a turn.
    let run2 = RunId::generate();
    assert_eq!(
        send_message(&orch, &thread_id, run2.clone(), "/goal Ship the feature").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let goal = detail.thread.goal.as_ref().expect("goal should be set");
    assert_eq!(goal.objective, "Ship the feature");
    assert_eq!(goal.status, ThreadGoalStatus::Active);
    assert_eq!(goal.iterations, 0);
    assert!(
        detail
            .items
            .iter()
            .any(|item| matches!(item, TurnItem::SystemNote { message, .. } if message.contains("Ship the feature")))
    );
    assert_eq!(detail.runs.len(), 2);

    // Settling without marker increments iterations and enqueues a server continuation run.
    settle_run(&orch, &thread_id, &run2, Some("Working on it"), None).await;
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let goal = detail.thread.goal.as_ref().expect("goal should persist");
    assert_eq!(goal.status, ThreadGoalStatus::Active);
    assert_eq!(goal.iterations, 1);
    assert_eq!(detail.runs.len(), 3);
    let continuation = detail
        .runs
        .iter()
        .find(|run| run.status == cgear_contracts::RunStatus::Queued)
        .expect("continuation run should be queued");
    assert_eq!(continuation.created_by, Actor::Agent);
    assert_eq!(continuation.creation_source, CreationSource::Server);
    assert!(
        detail.items.iter().any(|item| matches!(
            item,
            TurnItem::UserMessage { run_id: Some(rid), text, .. }
                if rid == &continuation.id
                    && text.contains("Ship the feature")
                    && text.contains("<!-- GOAL_COMPLETE -->")
        )),
        "continuation prompt should remind the agent to finish the goal"
    );

    // A continuation that emits the completion marker marks the goal Completed with no further run.
    settle_run(
        &orch,
        &thread_id,
        &continuation.id,
        Some("Verified everything <!-- GOAL_COMPLETE -->"),
        None,
    )
    .await;
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    let goal = detail.thread.goal.as_ref().expect("goal should persist");
    assert_eq!(goal.status, ThreadGoalStatus::Completed);
    assert_eq!(goal.iterations, 1);
    assert_eq!(detail.runs.len(), 3);

    // 3. `/goal pause`, `/goal resume`, `/goal clear` update goal and record SystemNotes without new runs.
    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "/goal pause").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        detail.thread.goal.as_ref().unwrap().status,
        ThreadGoalStatus::Paused
    );
    assert_eq!(detail.runs.len(), 3);

    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "/goal resume").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(
        detail.thread.goal.as_ref().unwrap().status,
        ThreadGoalStatus::Active
    );
    assert_eq!(detail.runs.len(), 3);

    assert_eq!(
        send_message(&orch, &thread_id, RunId::generate(), "/goal clear").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert!(detail.thread.goal.is_none());
    assert_eq!(detail.runs.len(), 3);
    assert!(
        detail
            .items
            .iter()
            .filter(|item| matches!(item, TurnItem::SystemNote { .. }))
            .count()
            >= 4
    );

    // 4. Direct ThreadGoalUpdate command controls lifecycle.
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            action: ThreadGoalAction::Set {
                objective: "Command objective".to_owned(),
            },
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let detail = orch.get_thread_detail(&thread_id).unwrap().unwrap();
    assert_eq!(detail.thread.goal.as_ref().unwrap().objective, "Command objective");
    let _ = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            action: ThreadGoalAction::Pause,
        })
        .await
        .unwrap();
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().goal.unwrap().status,
        ThreadGoalStatus::Paused
    );
    let _ = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            action: ThreadGoalAction::Resume,
        })
        .await
        .unwrap();
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().goal.unwrap().status,
        ThreadGoalStatus::Active
    );
    let _ = orch
        .dispatch(OrchestrationCommand::ThreadGoalUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            action: ThreadGoalAction::Clear,
        })
        .await
        .unwrap();
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().goal.is_none());

    // 5. `/compact` appends a SystemNote, resets active provider thread, and creates no run.
    let compact_thread = create_thread(&orch, &project_id, "Compact Thread").await;
    let run_before = RunId::generate();
    assert_eq!(
        send_message(&orch, &compact_thread, run_before.clone(), "initial message").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(&orch, &compact_thread, &run_before, Some("initial answer"), None).await;

    let runs_before = orch.get_thread_detail(&compact_thread).unwrap().unwrap().runs.len();
    assert_eq!(
        send_message(&orch, &compact_thread, RunId::generate(), "/compact keep the decisions").await,
        CommandReceiptStatus::Accepted
    );
    let detail = orch.get_thread_detail(&compact_thread).unwrap().unwrap();
    assert_eq!(detail.runs.len(), runs_before);
    assert!(detail.thread.active_provider_thread_id.is_none());
    assert!(
        detail.items.iter().any(|item| matches!(
            item,
            TurnItem::SystemNote { message, .. }
                if message.to_lowercase().contains("compact")
                    && message.contains("keep the decisions")
        )),
        "compaction note should mention the summary"
    );

    // native_turn_id must NOT pollute threads.active_provider_thread_id, and
    // direct ThreadCompact still emits a compaction summary note and keeps it cleared.
    let compact_cmd_thread = create_thread(&orch, &project_id, "Compact Command Thread").await;
    let run_cmd = RunId::generate();
    assert_eq!(
        send_message(&orch, &compact_cmd_thread, run_cmd.clone(), "seed").await,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnStarted {
        thread_id: compact_cmd_thread.clone(),
        run_id: run_cmd.clone(),
        native_turn_id: Some("turn-id-not-thread-42".to_owned()),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    settle_run(&orch, &compact_cmd_thread, &run_cmd, Some("done"), None).await;
    let detail = orch.get_thread_detail(&compact_cmd_thread).unwrap().unwrap();
    assert!(
        detail.thread.active_provider_thread_id.is_none(),
        "native_turn_id must not populate active_provider_thread_id"
    );
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCompact {
            command_id: CommandId::generate(),
            thread_id: compact_cmd_thread.clone(),
            summary: Some("condensed digest".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let detail = orch.get_thread_detail(&compact_cmd_thread).unwrap().unwrap();
    assert!(detail.thread.active_provider_thread_id.is_none());
    assert!(
        detail.items.iter().any(|item| matches!(
            item,
            TurnItem::SystemNote { message, .. } if message.contains("condensed digest")
        ))
    );
}

#[tokio::test]
async fn active_goal_threads_auto_resume_after_restart_recovery() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. Thread with an active /goal that is mid-run when the server restarts.
    let active_thread = create_thread(&orch, &project_id, "Active Goal").await;
    let active_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &active_thread, active_run.clone(), "/goal Finish the migration").await,
        CommandReceiptStatus::Accepted
    );

    // 2. Thread with a paused /goal (must NOT auto-resume).
    let paused_thread = create_thread(&orch, &project_id, "Paused Goal").await;
    let paused_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &paused_thread, paused_run.clone(), "/goal Paused work").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(&orch, &paused_thread, &paused_run, Some("progress"), None).await;
    orch.dispatch(OrchestrationCommand::ThreadGoalUpdate {
        command_id: CommandId::generate(),
        thread_id: paused_thread.clone(),
        action: ThreadGoalAction::Pause,
    })
    .await
    .unwrap();

    // 3. Thread with a completed /goal (must NOT auto-resume).
    let done_thread = create_thread(&orch, &project_id, "Done Goal").await;
    let done_run = RunId::generate();
    assert_eq!(
        send_message(&orch, &done_thread, done_run.clone(), "/goal Ship feature").await,
        CommandReceiptStatus::Accepted
    );
    settle_run(
        &orch,
        &done_thread,
        &done_run,
        Some("All done <!-- GOAL_COMPLETE -->"),
        None,
    )
    .await;

    // Simulate restart: recover_on_startup interrupts the in-flight active_run and
    // automatically enqueues a continuation for the active /goal thread.
    let recovery = cgear_core::ProviderRuntimeRecoveryService::recover_on_startup(&orch)
        .await
        .expect("recover_on_startup");
    assert!(recovery.interrupted_runs >= 1);
    assert_eq!(
        recovery.continued_threads, 1,
        "only the active /goal thread should auto-continue"
    );

    let paused_runs_before = orch.get_thread_detail(&paused_thread).unwrap().unwrap().runs.len();
    let done_runs_before = orch.get_thread_detail(&done_thread).unwrap().unwrap().runs.len();

    let active_detail = orch.get_thread_detail(&active_thread).unwrap().unwrap();
    assert!(active_detail.thread.active_run_id.is_some());
    assert_eq!(active_detail.thread.status, cgear_contracts::ThreadStatus::Running);
    assert_eq!(active_detail.runs.len(), 2);
    assert_eq!(active_detail.runs[0].status, cgear_contracts::RunStatus::Interrupted);
    assert_eq!(
        active_detail.runs[0].error.as_deref(),
        Some("interrupted by server restart")
    );
    assert_eq!(active_detail.runs[1].created_by, Actor::Agent);
    assert_eq!(active_detail.runs[1].creation_source, CreationSource::Server);
    assert!(active_detail.items.iter().any(|item| matches!(
        item,
        TurnItem::UserMessage { text, .. }
            if text.contains("Note: cgear-server restarted")
                && text.contains("Finish the migration")
                && text.contains("<!-- GOAL_COMPLETE -->")
    )));

    // Paused & completed threads remain untouched.
    assert_eq!(
        orch.get_thread_detail(&paused_thread).unwrap().unwrap().runs.len(),
        paused_runs_before
    );
    assert_eq!(
        orch.get_thread_detail(&done_thread).unwrap().unwrap().runs.len(),
        done_runs_before
    );
}
