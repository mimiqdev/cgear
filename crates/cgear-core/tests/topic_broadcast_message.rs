use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderEvent, ProviderInstanceId, RunId, RunStatus, RuntimeMode, ThreadContextPolicy,
    ThreadId, TopicId, TopicLeadMode, TopicProjectLinkInput, TurnItem, WorkspaceMode,
};
use cgear_core::persistence::Database;
use cgear_core::projection::ProjectionStore;
use cgear_core::{Orchestrator, OrchestratorConfig};

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-broadcast-test-{}",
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

fn pi_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

fn new_orchestrator(dir: &std::path::Path) -> Orchestrator {
    let db = Database::open(&dir.join("cgear.db")).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    orch.set_topic_cwd_root(dir.join("topic-scratch"));
    orch
}

fn read_auto_turns_used(orch: &Orchestrator, topic_id: &TopicId) -> u64 {
    let key = format!("topic_auto_turns_used:{topic_id}");
    let db = orch.db().lock().unwrap();
    db.connection()
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [key.as_str()],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0)
}

fn user_message_texts(orch: &Orchestrator, thread_id: &ThreadId) -> Vec<String> {
    let db = orch.db().lock().unwrap();
    ProjectionStore::list_turn_items(db.connection(), thread_id)
        .expect("list turn items")
        .into_iter()
        .filter_map(|item| match item {
            TurnItem::UserMessage { text, .. } => Some(text),
            _ => None,
        })
        .collect()
}

async fn setup_topic_with_workers(
    orch: &Orchestrator,
    dir: &std::path::Path,
    max_auto_turns: u32,
) -> (TopicId, ThreadId, ThreadId, ThreadId, ThreadId, ThreadId, ThreadId) {
    let proj_id = ProjectId::new("proj_bc");
    let proj_root = dir.join("proj_bc");
    std::fs::create_dir_all(&proj_root).unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: proj_id.clone(),
            title: "Broadcast Repo".to_owned(),
            workspace_root: proj_root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let topic_id = TopicId::new("topic_bc");
    let lead_tid = ThreadId::new("th_lead_bc");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "topic-bc".to_owned(),
            title: "Broadcast Topic".to_owned(),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: pi_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(max_auto_turns),
            projects: vec![TopicProjectLinkInput {
                project_id: proj_id.clone(),
                note: "main".to_owned(),
                is_primary: true,
            }],
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Start and settle an initial human turn on Lead so delegated tasks have a parent_run_id.
    let lead_init_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: lead_init_run.clone(),
            text: "Start work".to_owned(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let spawn = |child_id: &str, role: &str, policy: ThreadContextPolicy, side_chat: bool| {
        let orch = orch.clone();
        let proj_id = proj_id.clone();
        let lead_tid = lead_tid.clone();
        let lead_init_run = lead_init_run.clone();
        let child_tid = ThreadId::new(child_id);
        let role = role.to_owned();
        async move {
            assert_eq!(
                orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
                    command_id: CommandId::generate(),
                    task_id: DelegatedTaskId::generate(),
                    parent_thread_id: lead_tid,
                    parent_run_id: lead_init_run,
                    child_thread_id: child_tid.clone(),
                    child_run_id: RunId::generate(),
                    title: format!("Worker {role}"),
                    task: format!("Do {role}"),
                    role: Some(role),
                    model_selection: pi_model(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    client_request_id: None,
                    isolation: Some(WorkspaceMode::Shared),
                    wake_policy: DelegatedWakePolicy::OnComplete,
                    target_project_id: Some(proj_id),
                    target_thread_id: None,
                    context_policy: Some(policy),
                    preset: None,
                    acceptance: None,
                    reviews_task_id: None,
                })
                .await
                .unwrap()
                .status,
                CommandReceiptStatus::Accepted
            );
            if side_chat {
                let db = orch.db().lock().unwrap();
                db.connection()
                    .execute(
                        "UPDATE threads SET side_chat = 1 WHERE id = ?1",
                        [child_tid.as_str()],
                    )
                    .unwrap();
            }
            child_tid
        }
    };

    let w_idle = spawn("th_w_idle", "backend", ThreadContextPolicy::Normal, false).await;
    let w_busy = spawn("th_w_busy", "frontend", ThreadContextPolicy::Normal, false).await;
    let w_blind = spawn("th_w_blind", "reviewer", ThreadContextPolicy::Blind, false).await;
    let w_archived = spawn("th_w_archived", "old", ThreadContextPolicy::Normal, false).await;
    let w_side = spawn("th_w_side", "side", ThreadContextPolicy::Normal, true).await;

    // Settle lead and w_idle; keep w_busy running; archive w_archived.
    let w_idle_run = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &w_idle)
            .unwrap()
            .unwrap()
            .active_run_id
            .unwrap()
    };
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w_idle.clone(),
        run_id: w_idle_run,
        native_turn_id: None,
        summary: Some("ready".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_init_run,
        native_turn_id: None,
        summary: Some("dispatched".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let w_arch_run = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &w_archived)
            .unwrap()
            .unwrap()
            .active_run_id
            .unwrap()
    };
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w_archived.clone(),
        run_id: w_arch_run,
        native_turn_id: None,
        summary: Some("done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: w_archived.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    (topic_id, lead_tid, w_idle, w_busy, w_blind, w_archived, w_side)
}

#[tokio::test]
async fn topic_broadcast_routes_to_non_blind_workers_excludes_blind_and_charges_budget() {
    let dir = TestTempDir::new();
    let orch = new_orchestrator(dir.path());
    let (topic_id, lead_tid, w_idle, w_busy, w_blind, w_archived, w_side) =
        setup_topic_with_workers(&orch, dir.path(), 3).await;

    assert_eq!(read_auto_turns_used(&orch, &topic_id), 0);

    let receipt = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "Sync: pause refactors".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .expect("broadcast dispatch");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "broadcast failed: {:?}",
        receipt.error
    );

    // Lead, idle non-blind worker, and busy non-blind worker (queued) received the broadcast.
    assert!(user_message_texts(&orch, &lead_tid).contains(&"Sync: pause refactors".to_owned()));
    assert!(user_message_texts(&orch, &w_idle).contains(&"Sync: pause refactors".to_owned()));
    assert!(user_message_texts(&orch, &w_busy).contains(&"Sync: pause refactors".to_owned()));

    // Busy worker keeps its active run and receives the broadcast as a queued run.
    {
        let db = orch.db().lock().unwrap();
        let busy_runs = ProjectionStore::list_runs(db.connection(), &w_busy).unwrap();
        assert_eq!(busy_runs.len(), 2);
        assert!(busy_runs.iter().any(|r| r.status == RunStatus::Queued));
    }

    // Blind reviewer, archived worker, and side-chat thread MUST be excluded.
    assert!(!user_message_texts(&orch, &w_blind).contains(&"Sync: pause refactors".to_owned()));
    assert!(!user_message_texts(&orch, &w_archived).contains(&"Sync: pause refactors".to_owned()));
    assert!(!user_message_texts(&orch, &w_side).contains(&"Sync: pause refactors".to_owned()));

    // Budget incremented by the 2 eligible non-blind workers (NOT reset to 0 by Lead turn).
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);

    // Second broadcast to 2 workers needs 2 more turns (2 + 2 = 4 > 3) -> rejected atomically.
    let rejected = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "Second sync should exceed budget".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .expect("second broadcast dispatch");
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert!(
        rejected
            .error
            .as_deref()
            .unwrap_or("")
            .contains("auto-turn budget"),
        "expected budget error, got: {:?}",
        rejected.error
    );
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);
    assert!(!user_message_texts(&orch, &lead_tid)
        .contains(&"Second sync should exceed budget".to_owned()));
    assert!(!user_message_texts(&orch, &w_idle)
        .contains(&"Second sync should exceed budget".to_owned()));
    assert!(!user_message_texts(&orch, &w_blind)
        .contains(&"Second sync should exceed budget".to_owned()));
}

#[tokio::test]
async fn topic_broadcast_rejects_empty_and_respects_queue_if_running_false() {
    let dir = TestTempDir::new();
    let orch = new_orchestrator(dir.path());
    let (topic_id, _lead_tid, _w_idle, _w_busy, _w_blind, _w_archived, _w_side) =
        setup_topic_with_workers(&orch, dir.path(), 10).await;

    let empty = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "   ".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(empty.status, CommandReceiptStatus::Rejected);

    // w_busy is currently running, so queue_if_running: false rejects atomically.
    let busy_reject = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "Hello".to_owned(),
            queue_if_running: false,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(busy_reject.status, CommandReceiptStatus::Rejected);
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 0);
}

#[test]
fn topic_broadcast_command_deserializes_camelcase_wire_json() {
    let wire_json = serde_json::json!({
        "type": "topicBroadcastMessage",
        "commandId": "cmd_123",
        "topicId": "topic_abc",
        "runId": "run_xyz",
        "text": "Heads up team",
        "queueIfRunning": true
    });
    let cmd: OrchestrationCommand =
        serde_json::from_value(wire_json).expect("deserialize topicBroadcastMessage");
    assert_eq!(cmd.command_type(), "topicBroadcastMessage");
    assert_eq!(cmd.command_id().as_str(), "cmd_123");
}

#[tokio::test]
async fn topic_broadcast_excludes_workers_from_unbound_projects() {
    let dir = TestTempDir::new();
    let orch = new_orchestrator(dir.path());
    let (topic_id, lead_tid, w_idle, w_busy, _w_blind, _w_archived, _w_side) =
        setup_topic_with_workers(&orch, dir.path(), 5).await;

    // Bind a second project and attach an idle worker to it.
    let proj_b = ProjectId::new("proj_unbound");
    let proj_b_root = dir.path().join("proj_unbound");
    std::fs::create_dir_all(&proj_b_root).unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: proj_b.clone(),
            title: "Project B".to_owned(),
            workspace_root: proj_b_root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicLinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: proj_b.clone(),
            note: "secondary".to_owned(),
            is_primary: false,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: lead_run.clone(),
            text: "Dispatch worker B".to_owned(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let w_unbound = ThreadId::new("th_w_unbound");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: w_unbound.clone(),
            child_run_id: RunId::generate(),
            title: "Worker B".to_owned(),
            task: "Work in project B".to_owned(),
            role: Some("infra".to_owned()),
            model_selection: pi_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_b.clone()),
            target_thread_id: None,
            context_policy: Some(ThreadContextPolicy::Normal),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    let w_unbound_run = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &w_unbound)
            .unwrap()
            .unwrap()
            .active_run_id
            .unwrap()
    };
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w_unbound.clone(),
        run_id: w_unbound_run,
        native_turn_id: None,
        summary: Some("done (unaccepted)".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run,
        native_turn_id: None,
        summary: Some("idle".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Unbind project B from the Topic.
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: proj_b.clone(),
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Broadcast must reach Lead + bound workers (w_idle, w_busy), NOT w_unbound,
    // and charge only 2 turns.
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "Bound only broadcast".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(user_message_texts(&orch, &lead_tid).contains(&"Bound only broadcast".to_owned()));
    assert!(user_message_texts(&orch, &w_idle).contains(&"Bound only broadcast".to_owned()));
    assert!(user_message_texts(&orch, &w_busy).contains(&"Bound only broadcast".to_owned()));
    assert!(!user_message_texts(&orch, &w_unbound).contains(&"Bound only broadcast".to_owned()));
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);
}

#[tokio::test]
async fn topic_broadcast_preserves_auto_turn_budget_when_queued_lead_run_is_promoted() {
    let dir = TestTempDir::new();
    let orch = new_orchestrator(dir.path());
    let (topic_id, lead_tid, _w_idle, _w_busy, _w_blind, _w_archived, _w_side) =
        setup_topic_with_workers(&orch, dir.path(), 3).await;

    // Make Lead busy with an active human turn.
    let active_lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: active_lead_run.clone(),
            text: "Lead working".to_owned(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // Broadcast while Lead is busy: charges 2/3 and queues Lead's broadcast run.
    let broadcast_lead_run = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: broadcast_lead_run.clone(),
            text: "Queued broadcast while lead busy".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);

    // Settle the active Lead run so the queued broadcast Lead run is promoted.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: active_lead_run,
        native_turn_id: None,
        summary: Some("finished".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Verify the broadcast Lead run was promoted as active AND budget was NOT reset to 0.
    {
        let db = orch.db().lock().unwrap();
        let lead = ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap();
        assert_eq!(lead.active_run_id.as_ref(), Some(&broadcast_lead_run));
    }
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);

    // A second broadcast to 2 workers (2 + 2 = 4 > 3) MUST still be rejected.
    let rejected = orch
        .dispatch(OrchestrationCommand::TopicBroadcastMessage {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            run_id: RunId::generate(),
            text: "Second broadcast should fail".to_owned(),
            queue_if_running: true,
            attachments: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert!(
        rejected
            .error
            .as_deref()
            .unwrap_or("")
            .contains("auto-turn budget"),
        "expected budget rejection, got {:?}",
        rejected.error
    );
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 2);

    // Queue an ordinary human turn behind the promoted broadcast run, settle the broadcast
    // run, and verify the ordinary human turn DOES still reset the budget to 0 when promoted.
    let ordinary_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: ordinary_run.clone(),
            text: "Ordinary follow-up".to_owned(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: broadcast_lead_run,
        native_turn_id: None,
        summary: Some("broadcast handled".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    {
        let db = orch.db().lock().unwrap();
        let lead = ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap();
        assert_eq!(lead.active_run_id.as_ref(), Some(&ordinary_run));
    }
    assert_eq!(read_auto_turns_used(&orch, &topic_id), 0);
}
