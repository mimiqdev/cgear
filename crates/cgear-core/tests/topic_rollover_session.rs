use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, DelegatedWakePolicy,
    InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderDriverKind, ProviderEvent, ProviderInstanceId, RequestId, RunId, RuntimeMode,
    RuntimeRequestKind, SessionId, ThreadId, TopicId, TopicProjectLinkInput, WorkspaceMode,
};
use cgear_core::orchestrator::DelegatedResultDeliveryOutcome;
use cgear_core::persistence::Database;
use cgear_core::projection::{ProjectionStore, ProviderSessionRecord};
use cgear_core::{Orchestrator, OrchestratorConfig};

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-rollover-test-{}",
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

fn codex_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("codex"),
        model: "gpt-6.3-astra".to_owned(),
        options: Vec::new(),
    }
}

fn new_orchestrator(db_path: &std::path::Path, scratch_root: &std::path::Path) -> Orchestrator {
    let db = Database::open(db_path).expect("open db");
    let orch = Orchestrator::new(
        db,
        OrchestratorConfig {
            display_name: "test-host".to_owned(),
            host_max_runtime_mode: RuntimeMode::FullAccess,
            ..Default::default()
        },
    );
    orch.set_topic_scratch_root(scratch_root.to_path_buf());
    orch
}

#[tokio::test]
async fn topic_lead_rollover_rejects_while_busy_succeeds_with_running_worker_and_survives_restart() {
    let dir = TestTempDir::new();
    let db_path = dir.path().join("cgear.db");
    let scratch_root = dir.path().join("topic-scratch");
    let orch = new_orchestrator(&db_path, &scratch_root);

    let proj_id = ProjectId::new("proj_roll");
    let proj_root = dir.path().join("proj_roll");
    std::fs::create_dir_all(&proj_root).unwrap();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: proj_id.clone(),
            title: "Roll Repo".to_owned(),
            workspace_root: proj_root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let topic_id = TopicId::new("topic_roll");
    let lead_tid = ThreadId::new("th_lead_roll");
    assert_eq!(
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "rollover-test".to_owned(),
            title: "Rollover Test".to_owned(),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            scratch_project_id: Some(ProjectId::new("proj_scratch_roll")),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: pi_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(15),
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

    // Seed an active epoch-1 native session for the Lead thread.
    let old_sid = SessionId::new("sess_epoch_1");
    {
        let now = IsoDateTime::now();
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| {
            ProjectionStore::upsert_provider_session(
                tx,
                &ProviderSessionRecord {
                    session_id: old_sid.clone(),
                    thread_id: lead_tid.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: Some("native_old_1".to_owned()),
                    status: "ready".to_owned(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(pi_model()),
                    cwd: None,
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now,
                    closed_at: None,
                },
            )
        })
        .unwrap();
    }

    // Start Lead run and spawn a running Worker.
    let lead_run = RunId::generate();
    assert_eq!(
        orch.dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: lead_run.clone(),
                text: "Kick off worker".to_owned(),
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
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    let task_id = DelegatedTaskId::generate();
    let worker_tid = ThreadId::generate();
    let worker_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Long Worker".to_owned(),
            task: "work across rollover".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: pi_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
        })
        .await
        .unwrap()
        .status,
        CommandReceiptStatus::Accepted
    );

    // 1. Rollover MUST be rejected while Lead itself is Running!
    let busy_reject = orch
        .dispatch(OrchestrationCommand::TopicLeadRolloverSession {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            model_selection: Some(codex_model()),
            reason: Some("switch to codex".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(busy_reject.status, CommandReceiptStatus::Rejected);

    // Settle Lead run so Lead is Idle while Worker is STILL Running!
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run.clone(),
        native_turn_id: None,
        summary: Some("Waiting on worker".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Also verify pending RuntimeRequest on Lead blocks rollover.
    let req_id = RequestId::new("req_lead_block");
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: lead_tid.clone(),
        run_id: lead_run.clone(),
        request_id: req_id.clone(),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("approve?".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let req_reject = orch
        .dispatch(OrchestrationCommand::TopicLeadRolloverSession {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            model_selection: Some(codex_model()),
            reason: None,
        })
        .await
        .unwrap();
    assert_eq!(req_reject.status, CommandReceiptStatus::Rejected);

    // Clear the pending request so Lead is cleanly Idle (while Worker is STILL Running).
    {
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "UPDATE runtime_requests SET status = 'cancelled' WHERE id = ?1",
                [req_id.as_str()],
            )
            .unwrap();
        db.connection()
            .execute(
                "UPDATE threads SET pending_request_count = 0, status = 'idle' WHERE id = ?1",
                [lead_tid.as_str()],
            )
            .unwrap();
    }

    // 2. Rollover SUCCEEDS while Worker is actively Running!
    // Verify camelCase wire JSON deserialization (matching TypeScript TopicOverviewPage.tsx).
    let wire_json = serde_json::json!({
        "type": "topicLeadRolloverSession",
        "commandId": CommandId::generate().as_str(),
        "topicId": topic_id.as_str(),
        "modelSelection": codex_model(),
        "reason": "switch provider mid-delegation",
    });
    let rollover_cmd: OrchestrationCommand =
        serde_json::from_value(wire_json).expect("deserialize camelCase topicLeadRolloverSession");
    let ok = orch.dispatch(rollover_cmd).await.unwrap();
    assert_eq!(
        ok.status,
        CommandReceiptStatus::Accepted,
        "rollover failed: {:?}",
        ok.error
    );

    // Verify ForceStopSession outbox effect was enqueued for old_sid.
    let stop_effects: i64 = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT COUNT(*) FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'forceStopSession'",
                [lead_tid.as_str()],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(stop_effects, 1, "expected async ForceStopSession for old epoch");

    // 3. Simulate immediate crash & restart by reopening Orchestrator AND running real
    // recover_on_startup(&restarted) on the SAME SQLite DB!
    drop(orch);
    let restarted = new_orchestrator(&db_path, &scratch_root);
    let recovery =
        cgear_core::effect_worker::ProviderRuntimeRecoveryService::recover_on_startup(&restarted)
            .await
            .expect("recover_on_startup");
    assert_eq!(recovery.interrupted_tasks, 1);

    {
        let db = restarted.db().lock().unwrap();
        let lead = ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap();
        assert_eq!(lead.session_epoch, 2);
        assert_eq!(lead.active_provider_thread_id, None);
        assert_eq!(lead.provider_instance_id.as_str(), "codex");
        assert_eq!(lead.model_selection.model, "gpt-6.3-astra");
        // Must NEVER resume the old epoch-1 native session!
        let active_sess = ProjectionStore::get_active_provider_session(db.connection(), &lead_tid)
            .unwrap();
        assert!(
            active_sess.is_none(),
            "old epoch-1 session must not be active after rollover + restart"
        );
    }

    // 4. recover_on_startup automatically resumed the interrupted Worker thread with a
    // new active run; settle that resumed run and verify its result delivers cleanly to
    // Lead on epoch 2!
    let resumed_worker_run = {
        let db = restarted.db().lock().unwrap();
        let worker_shell = ProjectionStore::get_thread_shell(db.connection(), &worker_tid)
            .unwrap()
            .unwrap();
        worker_shell
            .active_run_id
            .expect("recover_on_startup should auto-continue the interrupted Worker")
    };

    restarted
        .ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: worker_tid,
            run_id: resumed_worker_run,
            native_turn_id: None,
            summary: Some("Worker finished after rollover + restart".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .unwrap();

    let delivered = restarted
        .deliver_delegated_result(&lead_tid, &task_id, None)
        .await
        .unwrap();
    assert_eq!(delivered, DelegatedResultDeliveryOutcome::Delivered);
}
