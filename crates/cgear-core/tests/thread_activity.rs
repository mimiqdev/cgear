use cgear_contracts::{
    Actor, CommandId, CreationSource, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderEvent, ProviderInstanceId, RunId, RuntimeMode,
    ShellStreamMessage, ThreadActivityKind, ThreadId, ThreadStatus, ToolCallStatus, TurnItemId,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore};
use serde_json::json;

async fn orchestrator_complete_item(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    run_id: &RunId,
    item_id: TurnItemId,
) {
    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id,
        output: Some(json!({ "exit_code": 0 })),
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("tool complete");
}

#[tokio::test]
async fn shell_stream_projects_activity_transitions_without_leaking_command_args() {
    let db = Database::open_in_memory().expect("in-memory db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    let mut shell_sub = orch.subscribe_shell(None).expect("subscribe shell");

    // Drain initial empty snapshot.
    match shell_sub.recv().await.expect("initial snapshot") {
        ShellStreamMessage::Snapshot { threads, .. } => assert!(threads.is_empty()),
        other => panic!("expected Snapshot, got {other:?}"),
    }

    let project_id = ProjectId::new("proj-act");
    let thread_id = ThreadId::new("thread-act");
    let run_id = RunId::new("run-act");
    let model = ModelSelection {
        instance_id: ProviderInstanceId::new("pi-test"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    };

    orch.dispatch(OrchestrationCommand::ProjectCreate {
        command_id: CommandId::new("cmd-proj"),
        project_id: project_id.clone(),
        title: "Activity Test".to_owned(),
        workspace_root: "/tmp/act".to_owned(),
        default_model_selection: None,
    })
    .await
    .expect("project create");

    orch.dispatch(OrchestrationCommand::ThreadCreate {
        command_id: CommandId::new("cmd-thread"),
        thread_id: thread_id.clone(),
        project_id: Some(project_id),
        title: "Background Run".to_owned(),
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
        workspace_mode: None,
        workspace_backend: None,
        link_origin: None,
        output_schema: None,
    })
    .await
    .expect("thread create");

    orch.dispatch(OrchestrationCommand::RunSendMessage {
        command_id: CommandId::new("cmd-run"),
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        text: "run commands".to_owned(),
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
    .expect("run send");

    async fn drain_thread_updates(
        sub: &mut cgear_core::ShellSubscription,
        thread_id: &ThreadId,
    ) -> Vec<(ThreadStatus, Option<ThreadActivityKind>)> {
        let mut out = Vec::new();
        while let Ok(Some(msg)) =
            tokio::time::timeout(std::time::Duration::from_millis(20), sub.recv()).await
        {
            if let ShellStreamMessage::ThreadUpserted { thread, .. } = msg
                && thread.id == *thread_id
            {
                let wire = serde_json::to_string(&thread).expect("serialize thread shell");
                assert!(
                    !wire.contains("TOP_SECRET_TOKEN"),
                    "must never leak command args: {wire}"
                );
                assert!(
                    !wire.contains("secret_script.py"),
                    "must never leak script name: {wire}"
                );
                out.push((thread.status, thread.active_activity));
            }
        }
        out
    }
    let _ = drain_thread_updates(&mut shell_sub, &thread_id).await;

    let item_shell = TurnItemId::new("item-shell");
    let item_py = TurnItemId::new("item-py");

    // 1. Start Cargo command -> Cargo (not Terminal)
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_shell.clone(),
        native_item_id: None,
        tool_name: "bash".to_owned(),
        input: json!({ "command": "cargo test --offline --token=TOP_SECRET_TOKEN | tail -n 20" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("tool start cargo");
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(
        updates.last(),
        Some(&(ThreadStatus::Running, Some(ThreadActivityKind::Cargo)))
    );

    // 2. Shell snapshot hydrates active_activity for unselected background threads.
    let snapshot = {
        let db = orch.db().lock().expect("db lock");
        ProjectionStore::get_shell_snapshot(db.connection()).expect("snapshot")
    };
    let snap_thread = snapshot
        .threads
        .iter()
        .find(|t| t.id == thread_id)
        .expect("thread in snapshot");
    assert_eq!(snap_thread.active_activity, Some(ThreadActivityKind::Cargo));
    let snap_wire = serde_json::to_string(snap_thread).expect("serialize");
    assert!(!snap_wire.contains("TOP_SECRET_TOKEN"));

    // 3. Start concurrent Python command -> Python
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_py.clone(),
        native_item_id: None,
        tool_name: "bash".to_owned(),
        input: json!({ "command": "cd /tmp && python3 secret_script.py --token=TOP_SECRET_TOKEN" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("tool start python");
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(
        updates.last(),
        Some(&(ThreadStatus::Running, Some(ThreadActivityKind::Python)))
    );

    // 4. Complete Python command while Cargo is still running -> falls back to Cargo
    orchestrator_complete_item(&orch, &thread_id, &run_id, item_py).await;
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(
        updates.last(),
        Some(&(ThreadStatus::Running, Some(ThreadActivityKind::Cargo)))
    );

    // 5. Complete remaining Cargo command -> clears to None (default loading ring)
    orchestrator_complete_item(&orch, &thread_id, &run_id, item_shell).await;
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(updates.last(), Some(&(ThreadStatus::Running, None)));

    // 5b. False positive guard: `echo "cargo test"` remains Terminal.
    let item_echo = TurnItemId::new("item-echo");
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: item_echo.clone(),
        native_item_id: None,
        tool_name: "bash".to_owned(),
        input: json!({ "command": "echo \"cargo test\"" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("tool start echo");
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(
        updates.last(),
        Some(&(ThreadStatus::Running, Some(ThreadActivityKind::Terminal)))
    );
    orchestrator_complete_item(&orch, &thread_id, &run_id, item_echo).await;

    // 6. Start a tool and then turn settles -> activity cleared when status leaves Running
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        item_id: TurnItemId::new("item-dangling"),
        native_item_id: None,
        tool_name: "read_file".to_owned(),
        input: json!({ "Path": "/tmp/a.txt" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .expect("tool start read");
    let _ = drain_thread_updates(&mut shell_sub, &thread_id).await;

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("turn settled");
    let updates = drain_thread_updates(&mut shell_sub, &thread_id).await;
    assert_eq!(
        updates.last().map(|(s, a)| (*s, *a)),
        Some((ThreadStatus::Idle, None))
    );

    let post_shell = {
        let db = orch.db().lock().expect("db lock");
        ProjectionStore::get_thread_shell(db.connection(), &thread_id)
            .expect("get shell")
            .expect("thread exists")
    };
    assert_eq!(post_shell.status, ThreadStatus::Idle);
    assert_eq!(post_shell.active_activity, None);
}
