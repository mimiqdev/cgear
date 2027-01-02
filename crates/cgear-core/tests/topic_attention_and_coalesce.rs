use cgear_contracts::{
    Actor, AttentionRequestKind, AutomationPauseReason, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderEvent, ProviderInstanceId, RequestId, RunId, RuntimeMode,
    RuntimeRequestKind, SecretDeliveryMode, SecretRequestStatus, ShellStreamMessage, ThreadId,
    TopicId, TopicProjectLinkInput, TurnItem, TurnItemId, WorkspaceMode,
};
use cgear_core::persistence::Database;
use cgear_core::projection::ProjectionStore;
use cgear_core::wake_budget::MAX_DELEGATED_COMPLETION_BYTES;
use cgear_core::orchestrator::DelegatedResultDeliveryOutcome;
use cgear_core::{Orchestrator, OrchestratorConfig};
use serde_json::json;

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear-topic-attn-test-{}",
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

fn new_orchestrator() -> (Orchestrator, TestTempDir) {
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
    (orch, dir)
}

async fn create_user_project(orch: &Orchestrator, id: &str, dir: &std::path::Path) -> ProjectId {
    let pid = ProjectId::new(id);
    let root = dir.join(id);
    std::fs::create_dir_all(&root).expect("mkdir project");
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: pid.clone(),
            title: id.to_owned(),
            workspace_root: root.to_string_lossy().to_string(),
            default_model_selection: None,
        })
        .await
        .expect("project create");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "spawn worker failed: {:?}",
        receipt.error
    );
    pid
}

async fn create_topic(
    orch: &Orchestrator,
    topic_id: &str,
    lead_thread_id: &str,
    scratch_project_id: &str,
    projects: Vec<TopicProjectLinkInput>,
    max_auto_turns: u32,
) -> (TopicId, ThreadId, ProjectId) {
    let tid = TopicId::new(topic_id);
    let lead_tid = ThreadId::new(lead_thread_id);
    let scratch_pid = ProjectId::new(scratch_project_id);
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: tid.clone(),
            slug: topic_id.to_owned(),
            title: format!("Topic {topic_id}"),
            brief_md: "Test brief".to_owned(),
            lead_thread_id: lead_tid.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(max_auto_turns),
            projects,
        })
        .await
        .expect("topic create");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "spawn worker failed: {:?}",
        receipt.error
    );
    (tid, lead_tid, scratch_pid)
}

async fn start_human_lead_run(orch: &Orchestrator, lead_tid: &ThreadId, text: &str) -> RunId {
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: run_id.clone(),
                text: text.to_owned(),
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
        .expect("send lead msg");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "spawn worker failed: {:?}",
        receipt.error
    );
    run_id
}

async fn spawn_worker(
    orch: &Orchestrator,
    lead_tid: &ThreadId,
    lead_run_id: &RunId,
    target_project_id: &ProjectId,
    title: &str,
) -> (DelegatedTaskId, ThreadId, RunId) {
    let task_id = DelegatedTaskId::generate();
    let child_tid = ThreadId::generate();
    let child_run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run_id.clone(),
            child_thread_id: child_tid.clone(),
            child_run_id: child_run_id.clone(),
            title: title.to_owned(),
            task: format!("Do {title}"),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(target_project_id.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("spawn worker");
    assert_eq!(
        receipt.status,
        CommandReceiptStatus::Accepted,
        "spawn worker failed: {:?}",
        receipt.error
    );
    (task_id, child_tid, child_run_id)
}

#[tokio::test]
async fn shell_snapshot_and_live_attention_cover_runtime_secret_paused_and_summary_interrupted() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_attn", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_attn",
        "th_lead_attn",
        "proj_scratch_attn",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        15,
    )
    .await;

    let mut shell_rx = orch.subscribe_shell(None).expect("subscribe shell");
    let lead_run = start_human_lead_run(&orch, &lead_tid, "Start work").await;
    let (_task_id, worker_tid, worker_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Worker A").await;

    // 1. Emit a pending RuntimeRequest on the collapsed Worker thread.
    let req_id = RequestId::new("req_approval_1");
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        request_id: req_id.clone(),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("Run cargo test".to_owned()),
        reason: Some("Verify tests".to_owned()),
        tool_name: Some("bash".to_owned()),
        input: Some(json!({ "command": "cargo test" })),
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("raise runtime request");

    // 2. Insert a pending TurnItem::SecretRequest on the Worker thread (metadata only, zero secret).
    let secret_item_id = TurnItemId::new("item_secret_1");
    {
        let mut db = orch.db().lock().unwrap();
        let item = TurnItem::SecretRequest {
            id: secret_item_id.clone(),
            thread_id: worker_tid.clone(),
            run_id: Some(worker_run.clone()),
            request_id: "sec_req_1".to_owned(),
            label: "API Token".to_owned(),
            reason: "Needed to query API".to_owned(),
            kind: Some("api_key".to_owned()),
            delivery: SecretDeliveryMode::File,
            placeholder: None,
            url: None,
            fields: Vec::new(),
            ttl_seconds: 300,
            status: SecretRequestStatus::Pending,
            created_at: IsoDateTime::now(),
            resolved_at: None,
        };
        db.transaction(|tx| ProjectionStore::upsert_turn_item(tx, &item))
            .expect("upsert secret item");
    }

    // 3. Pause Topic automation -> emits TopicUpdated + live ShellStreamMessage::AttentionUpdated.
    let pause_receipt = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("pause topic");
    assert_eq!(pause_receipt.status, CommandReceiptStatus::Accepted);

    // Verify cold-start ShellSnapshotData::pending_attention includes all 3 items with topic_id.
    let snapshot_items = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_attention(db.connection()).expect("list pending attention")
    };
    assert!(snapshot_items.iter().any(|i| {
        i.request_kind == AttentionRequestKind::Command
            && i.thread_id == worker_tid
            && i.request_id == req_id.as_str()
            && i.topic_id.as_ref() == Some(&topic_id)
    }));
    assert!(snapshot_items.iter().any(|i| {
        i.request_kind == AttentionRequestKind::SecretRequest
            && i.thread_id == worker_tid
            && i.request_id == "sec_req_1"
            && i.topic_id.as_ref() == Some(&topic_id)
            && i.title.contains("API Token")
    }));
    let expected_paused_id = format!("topic-paused:{topic_id}");
    assert!(snapshot_items.iter().any(|i| {
        i.request_kind == AttentionRequestKind::AutomationPaused
            && i.thread_id == lead_tid
            && i.request_id == expected_paused_id
            && i.topic_id.as_ref() == Some(&topic_id)
    }));

    // Verify live ShellStream broadcast received AttentionUpdated with those items.
    let mut saw_live_attention = false;
    while let Some(msg) = shell_rx.try_recv() {
        if let ShellStreamMessage::AttentionUpdated { items, .. } = msg
            && items.iter().any(|i| {
                i.request_kind == AttentionRequestKind::AutomationPaused
                    && i.request_id == expected_paused_id
            })
        {
            saw_live_attention = true;
        }
    }
    assert!(saw_live_attention, "expected live AttentionUpdated broadcast on pause");
}

/// The Topic's pause reason and the reason on its `automation_paused` Needs You item.
fn topic_pause_reasons(
    orch: &Orchestrator,
    topic_id: &TopicId,
) -> (Option<AutomationPauseReason>, Option<AutomationPauseReason>) {
    let db = orch.db().lock().unwrap();
    let topic = ProjectionStore::get_topic_shell(db.connection(), topic_id)
        .unwrap()
        .unwrap();
    let item_reason = ProjectionStore::list_pending_attention(db.connection())
        .unwrap()
        .into_iter()
        .find(|item| item.request_kind == AttentionRequestKind::AutomationPaused)
        .and_then(|item| item.pause_reason);
    (topic.automation_pause_reason, item_reason)
}

#[tokio::test]
async fn topic_automation_paused_blocks_auto_wake_and_allows_human_then_resumes() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_pause", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_pause",
        "th_lead_pause",
        "proj_scratch_pause",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        15,
    )
    .await;

    let lead_run = start_human_lead_run(&orch, &lead_tid, "Launch worker").await;
    let (task_id, worker_tid, worker_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Paused Worker").await;

    // Settle the initial Lead run so Lead is Idle.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run.clone(),
        native_turn_id: None,
        summary: Some("Dispatched worker".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle lead");

    // Pause Topic automation.
    let pause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("pause topic");
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        topic_pause_reasons(&orch, &topic_id),
        (Some(AutomationPauseReason::Manual), Some(AutomationPauseReason::Manual)),
    );

    // Worker completes while Topic is paused.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        native_turn_id: None,
        summary: Some("Worker finished cleanly".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle worker");

    // Delivery attempt while paused must return Skipped (no polling loop) and keep notification pending.
    let outcome = orch
        .deliver_delegated_result(&lead_tid, &task_id, None)
        .await
        .expect("deliver while paused");
    assert_eq!(outcome, DelegatedResultDeliveryOutcome::Skipped);

    // Manual human message on Lead is STILL allowed while automation is paused!
    let manual_run = start_human_lead_run(&orch, &lead_tid, "Manual check-in while paused").await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: manual_run.clone(),
        native_turn_id: None,
        summary: Some("Manual reply".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle manual lead run");

    // Resume Topic automation -> re-enqueues pending DeliverDelegatedResult in effect_outbox.
    let resume = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(false),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("resume topic");
    assert_eq!(resume.status, CommandReceiptStatus::Accepted);

    // Now delivery succeeds!
    let resumed_outcome = orch
        .deliver_delegated_result(&lead_tid, &task_id, None)
        .await
        .expect("deliver after resume");
    assert_eq!(resumed_outcome, DelegatedResultDeliveryOutcome::Delivered);
}

#[tokio::test]
async fn topic_max_auto_turns_auto_pauses_and_resume_grants_fresh_budget() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_budget", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_budget",
        "th_lead_budget",
        "proj_scratch_budget",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        1, // max_auto_turns_per_human_turn = 1
    )
    .await;

    let lead_run = start_human_lead_run(&orch, &lead_tid, "Spawn 2 sequential tasks").await;
    let (task1, w1_tid, w1_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Task 1").await;
    let (task2, w2_tid, w2_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Task 2").await;

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run.clone(),
        native_turn_id: None,
        summary: Some("Dispatched both".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle lead");

    // Task 1 finishes and wakes Lead (auto-turn #1 -> allowed, count becomes 1).
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w1_tid,
        run_id: w1_run,
        native_turn_id: None,
        summary: Some("Task 1 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle w1");
    let out1 = orch
        .deliver_delegated_result(&lead_tid, &task1, None)
        .await
        .expect("deliver task1");
    assert_eq!(out1, DelegatedResultDeliveryOutcome::Delivered);

    // Settle auto-turn #1.
    let auto_run_1 = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap()
            .active_run_id
            .expect("active auto run 1")
    };
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: auto_run_1,
        native_turn_id: None,
        summary: Some("Processed task 1".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle auto run 1");

    // Task 2 finishes -> hits max_auto_turns_per_human_turn == 1 -> auto-pauses Topic!
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w2_tid,
        run_id: w2_run,
        native_turn_id: None,
        summary: Some("Task 2 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle w2");
    let out2 = orch
        .deliver_delegated_result(&lead_tid, &task2, None)
        .await
        .expect("deliver task2");
    assert_eq!(out2, DelegatedResultDeliveryOutcome::Skipped);

    // Verify Topic is now automation_paused = true.
    let paused_topic = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_topic_shell(db.connection(), &topic_id)
            .unwrap()
            .unwrap()
    };
    assert!(paused_topic.automation_paused);
    assert_eq!(
        topic_pause_reasons(&orch, &topic_id),
        (
            Some(AutomationPauseReason::AutoTurnBudget),
            Some(AutomationPauseReason::AutoTurnBudget),
        ),
    );

    // Resuming grants a fresh auto-turn budget so Task 2 delivers cleanly without re-pausing!
    let resume = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(false),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("resume");
    assert_eq!(resume.status, CommandReceiptStatus::Accepted);
    assert_eq!(topic_pause_reasons(&orch, &topic_id), (None, None));

    let out2_after_resume = orch
        .deliver_delegated_result(&lead_tid, &task2, None)
        .await
        .expect("deliver task2 after resume");
    assert_eq!(out2_after_resume, DelegatedResultDeliveryOutcome::Delivered);
}

#[tokio::test]
async fn topic_completion_coalesce_delays_while_siblings_run_and_batches_on_last_sibling() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_coal", dir.path()).await;
    let (_topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_coal",
        "th_lead_coal",
        "proj_scratch_coal",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        15,
    )
    .await;

    let lead_run = start_human_lead_run(&orch, &lead_tid, "Run 2 workers in parallel").await;
    let (task1, w1_tid, w1_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Sibling 1").await;
    let (task2, w2_tid, w2_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Sibling 2").await;

    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run.clone(),
        native_turn_id: None,
        summary: Some("Dispatched siblings".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle lead");

    // Sibling 1 finishes while Sibling 2 is still running -> delayed ~8s in effect_outbox.
    let t1_done = IsoDateTime::now();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w1_tid,
        run_id: w1_run,
        native_turn_id: None,
        summary: Some("Sibling 1 result".to_owned()),
        usage: None,
        completed_at: t1_done.clone(),
    })
    .await
    .expect("settle sibling 1");

    let delayed_available_at: String = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT available_at FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'deliverDelegatedResult' AND status = 'pending'
                 ORDER BY created_at DESC LIMIT 1",
                [lead_tid.as_str()],
                |row| row.get(0),
            )
            .expect("find delayed outbox row")
    };
    assert!(
        delayed_available_at.as_str() > t1_done.as_str(),
        "expected 8s delayed available_at ({delayed_available_at}) > completed_at ({t1_done})"
    );

    // Sibling 2 finishes -> releases Sibling 1's delayed outbox row immediately!
    let t2_done = IsoDateTime::now();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: w2_tid,
        run_id: w2_run,
        native_turn_id: None,
        summary: Some("Sibling 2 result".to_owned()),
        usage: None,
        completed_at: t2_done.clone(),
    })
    .await
    .expect("settle sibling 2");

    let max_available_at: String = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT MAX(available_at) FROM effect_outbox
                 WHERE thread_id = ?1 AND effect_type = 'deliverDelegatedResult' AND status = 'pending'",
                [lead_tid.as_str()],
                |row| row.get(0),
            )
            .expect("check released outbox rows")
    };
    assert!(
        max_available_at.as_str() <= t2_done.as_str(),
        "expected all delayed outbox rows released ({max_available_at} <= {t2_done})"
    );

    // Delivering task1 coalesces BOTH task1 and task2 into ONE wake run!
    let out1 = orch
        .deliver_delegated_result(&lead_tid, &task1, None)
        .await
        .expect("deliver coalesced batch");
    assert_eq!(out1, DelegatedResultDeliveryOutcome::Delivered);

    // Delivering task2 afterwards is a clean no-op (already batched with task1).
    let out2 = orch
        .deliver_delegated_result(&lead_tid, &task2, None)
        .await
        .expect("deliver task2 noop");
    assert_eq!(out2, DelegatedResultDeliveryOutcome::Skipped);

    let items = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_context_items(db.connection(), &lead_tid).expect("list items")
    };
    let batch_msg = items
        .iter()
        .find_map(|item| match item {
            TurnItem::UserMessage {
                text,
                notification: Some(cgear_contracts::DelegatedNotification::DelegatedTask { task_ids, .. }),
                ..
            } => Some((text.clone(), task_ids.clone())),
            _ => None,
        })
        .expect("coalesced wake message");
    assert_eq!(batch_msg.1.len(), 2);
    assert!(batch_msg.0.contains("Sibling 1 result"));
    assert!(batch_msg.0.contains("Sibling 2 result"));
}

#[tokio::test]
async fn merged_and_withdrawn_completions_enforce_24kb_budget_for_large_cohorts() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_24k", dir.path()).await;
    let (_topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_24k",
        "th_lead_24k",
        "proj_scratch_24k",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        15,
    )
    .await;

    // Keep Lead busy (Running) so all 12 completions merge into a single waiting queued wake run.
    let lead_run = start_human_lead_run(&orch, &lead_tid, "Spawn 12 large workers").await;
    let mut workers = Vec::new();
    for i in 0..12 {
        workers.push(
            spawn_worker(&orch, &lead_tid, &lead_run, &proj, &format!("BigWorker {i}")).await,
        );
    }

    for (i, (task_id, w_tid, w_run)) in workers.iter().enumerate() {
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: w_tid.clone(),
            run_id: w_run.clone(),
            native_turn_id: None,
            summary: Some(format!("Worker {i}: {}", "A".repeat(5_000))),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .expect("settle worker");
        let out = orch
            .deliver_delegated_result(&lead_tid, task_id, None)
            .await
            .expect("deliver merged");
        assert_eq!(out, DelegatedResultDeliveryOutcome::Delivered);
    }

    // Check merged waiting completion item is strictly <= 24,000 bytes and tracks all 12 tasks.
    let check_wake = || {
        let db = orch.db().lock().unwrap();
        let items = ProjectionStore::list_context_items(db.connection(), &lead_tid).unwrap();
        items
            .into_iter()
            .find_map(|item| match item {
                TurnItem::UserMessage {
                    text,
                    notification:
                        Some(cgear_contracts::DelegatedNotification::DelegatedTask { task_ids, .. }),
                    ..
                } => Some((text, task_ids)),
                _ => None,
            })
            .expect("waiting completion item")
    };

    let (merged_text, merged_ids) = check_wake();
    assert_eq!(merged_ids.len(), 12);
    assert!(
        merged_text.len() <= MAX_DELEGATED_COMPLETION_BYTES,
        "merged wake exceeded 24KB: {} bytes",
        merged_text.len()
    );

    // Withdraw one task via DelegatedTaskDisposeNotification and verify rebuilt text stays <= 24KB.
    let dispose = orch
        .dispatch(OrchestrationCommand::DelegatedTaskDisposeNotification {
            command_id: CommandId::generate(),
            parent_thread_id: lead_tid.clone(),
            task_id: workers[0].0.clone(),
        })
        .await
        .expect("dispose notification");
    assert_eq!(dispose.status, CommandReceiptStatus::Accepted);

    let (rebuilt_text, rebuilt_ids) = check_wake();
    assert_eq!(rebuilt_ids.len(), 11);
    assert!(
        rebuilt_text.len() <= MAX_DELEGATED_COMPLETION_BYTES,
        "rebuilt wake after withdraw exceeded 24KB: {} bytes",
        rebuilt_text.len()
    );
}

#[tokio::test]
async fn summary_interrupted_after_ack_reconnect_attention_and_project_delete_cleanup() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_sum", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_sum",
        "th_lead_sum",
        "proj_scratch_sum",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        15,
    )
    .await;

    let lead_run = start_human_lead_run(&orch, &lead_tid, "Launch worker").await;
    let (task_id, worker_tid, worker_run) =
        spawn_worker(&orch, &lead_tid, &lead_run, &proj, "Acked Worker").await;

    // Worker completes, Lead explicitly reads & acknowledges the task during lead_run,
    // and then lead_run fails before producing a final summary.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: worker_run,
        native_turn_id: None,
        summary: Some("All tests green".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle worker");

    orch.mark_delegated_task_delivered_by(&task_id, Some(&lead_run))
        .await
        .expect("ack task");

    orch.ingest_provider_event(ProviderEvent::TurnFailed {
        thread_id: lead_tid.clone(),
        run_id: lead_run,
        native_turn_id: None,
        message: "provider disconnected".to_owned(),
        code: None,
        retryable: true,
        failed_at: IsoDateTime::now(),
    })
    .await
    .expect("fail lead");

    // 1. SummaryInterrupted MUST appear even though task was acknowledged!
    let items = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_attention(db.connection()).unwrap()
    };
    assert!(
        items.iter().any(|i| {
            i.request_kind == AttentionRequestKind::SummaryInterrupted
                && i.thread_id == lead_tid
                && i.request_id == task_id.as_str()
                && i.topic_id.as_ref() == Some(&topic_id)
        }),
        "expected SummaryInterrupted after acknowledged task + TurnFailed, got: {items:?}"
    );

    // 2. Reconnecting at exact head seq (UpToDate) MUST emit AttentionUpdated before Synchronized!
    let head_seq = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::latest_seq(db.connection()).unwrap() as i64
    };
    let mut sub = orch.subscribe_shell(Some(head_seq)).expect("reconnect at head");
    let first = sub.try_recv().expect("expected AttentionUpdated on UpToDate reconnect");
    assert!(matches!(first, ShellStreamMessage::AttentionUpdated { .. }));
    let second = sub.try_recv().expect("expected Synchronized");
    assert!(matches!(second, ShellStreamMessage::Synchronized { .. }));

    // 3. An unrelated completed Lead run keeps it (recovery is covered in summary_recovery.rs).
    let recovery_run = start_human_lead_run(&orch, &lead_tid, "Please summarize").await;
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: recovery_run,
        native_turn_id: None,
        summary: Some("Done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle recovery");
    let items_after = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_pending_attention(db.connection()).unwrap()
    };
    assert!(
        items_after
            .iter()
            .any(|i| i.request_kind == AttentionRequestKind::SummaryInterrupted),
        "an unrelated completed Lead run must not clear SummaryInterrupted"
    );

    // 4. Deleting a plain project with a pending RuntimeRequest broadcasts live AttentionUpdated!
    let plain_proj = create_user_project(&orch, "proj_plain_del", dir.path()).await;
    let plain_tid = ThreadId::new("th_plain_del");
    let create_th = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: plain_tid.clone(),
            project_id: Some(plain_proj.clone()),
            title: "Plain".to_owned(),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::ApprovalRequired,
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
        .expect("create plain thread");
    assert_eq!(create_th.status, CommandReceiptStatus::Accepted);
    let plain_run = start_human_lead_run(&orch, &plain_tid, "Run cmd").await;
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: plain_tid.clone(),
        run_id: plain_run,
        request_id: RequestId::new("req_plain_del"),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("ls".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .expect("open req");

    let mut live_sub = orch.subscribe_shell(None).expect("live sub");
    while live_sub.try_recv().is_some() {}

    let del = orch
        .dispatch(OrchestrationCommand::ProjectDelete {
            command_id: CommandId::generate(),
            project_id: plain_proj,
        })
        .await
        .expect("delete project");
    assert_eq!(del.status, CommandReceiptStatus::Accepted);

    let mut saw_cleared = false;
    while let Some(msg) = live_sub.try_recv() {
        if let ShellStreamMessage::AttentionUpdated { items, .. } = msg
            && !items.iter().any(|i| i.request_id == "req_plain_del")
        {
            saw_cleared = true;
        }
    }
    assert!(saw_cleared, "expected live AttentionUpdated clearing deleted project's pending request");
}

#[tokio::test]
async fn paused_topic_blocks_delegation_and_queue_resume_and_unpause_promotes_queued_wake() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_qres", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_qres",
        "th_lead_qres",
        "proj_scratch_qres",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            note: "main".to_owned(),
            is_primary: true,
        }],
        1, // max_auto_turns_per_human_turn = 1
    )
    .await;

    // Lead is running; spawn 2 workers and deliver BOTH while Lead is busy -> they merge into
    // 1 single queued wake run WITHOUT prematurely tripping max_auto_turns == 1!
    let lead_run = start_human_lead_run(&orch, &lead_tid, "Start 2 workers").await;
    let (t1, w1_tid, w1_run) = spawn_worker(&orch, &lead_tid, &lead_run, &proj, "W1").await;
    let (t2, w2_tid, w2_run) = spawn_worker(&orch, &lead_tid, &lead_run, &proj, "W2").await;

    for (tid, rid, tsk) in [(w1_tid, w1_run, &t1), (w2_tid, w2_run, &t2)] {
        orch.ingest_provider_event(ProviderEvent::TurnSettled {
            thread_id: tid,
            run_id: rid,
            native_turn_id: None,
            summary: Some("done".to_owned()),
            usage: None,
            completed_at: IsoDateTime::now(),
        })
        .await
        .expect("settle w");
        let out = orch
            .deliver_delegated_result(&lead_tid, tsk, None)
            .await
            .expect("deliver merged");
        assert_eq!(out, DelegatedResultDeliveryOutcome::Delivered);
    }

    // Topic must NOT be paused after merging two results into one queued wake.
    let topic_now = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_topic_shell(db.connection(), &topic_id)
            .unwrap()
            .unwrap()
    };
    assert!(!topic_now.automation_paused);

    // Pause Topic while Lead is still running and wake run is queued.
    let pause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(true),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("pause");
    assert_eq!(pause.status, CommandReceiptStatus::Accepted);

    // Delegating a new worker while paused MUST be rejected.
    let rejected_deleg = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Blocked while paused".to_owned(),
            task: "nope".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("deleg while paused");
    assert_eq!(rejected_deleg.status, CommandReceiptStatus::Rejected);

    // Settle Lead while paused -> queued automatic wake stays Queued (Lead goes Idle).
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: lead_run,
        native_turn_id: None,
        summary: Some("lead done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .expect("settle lead");

    // QueueResume while paused MUST NOT promote the queued automatic wake run.
    let qres = orch
        .dispatch(OrchestrationCommand::QueueResume {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
        })
        .await
        .expect("queue resume while paused");
    assert_eq!(qres.status, CommandReceiptStatus::Accepted);
    let lead_after_qres = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap()
    };
    assert!(
        lead_after_qres.active_run_id.is_none(),
        "QueueResume must not start automatic wake while Topic is paused"
    );

    // Unpausing Topic MUST immediately promote the already-queued wake run!
    let unpause = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: None,
            title: None,
            lead_mode: None,
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: Some(false),
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .expect("unpause");
    assert_eq!(unpause.status, CommandReceiptStatus::Accepted);

    let lead_after_unpause = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_thread_shell(db.connection(), &lead_tid)
            .unwrap()
            .unwrap()
    };
    assert!(
        lead_after_unpause.active_run_id.is_some(),
        "TopicUpdate unpause must promote already-queued wake run when Lead is idle"
    );
}

#[tokio::test]
async fn attention_tracks_visibility_and_pending_titles_without_duplicate_frames() {
    use cgear_contracts::{AggregateKind, OrchestrationEvent};
    use cgear_core::{InternalWrite, PendingEvent};
    let (orch, _dir) = new_orchestrator();
    let (_, id, _) = create_topic(&orch, "attention", "lead", "scratch", vec![], 15).await;
    let run_id = start_human_lead_run(&orch, &id, "start").await;
    let mut rx = orch.hub().subscribe_shell_raw();
    let mut frames = || {
        let mut frames = Vec::new();
        while let Ok(msg) = rx.try_recv() {
            if let ShellStreamMessage::AttentionUpdated { seq, items } = msg.as_ref() {
                frames.push((*seq, items.clone()));
            }
        }
        frames
    };
    orch.dispatch(OrchestrationCommand::ThreadVisit {
        thread_id: id.clone(),
        command_id: CommandId::generate(),
    })
    .await
    .unwrap();
    assert!(frames().is_empty());
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: id.clone(),
        run_id,
        request_id: RequestId::generate(),
        native_request_id: None,
        kind: RuntimeRequestKind::Command,
        prompt: Some("run?".into()),
        reason: None,
        tool_name: None,
        input: None,
        questions: vec![],
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let first = orch.get_shell_snapshot().unwrap();
    assert_eq!(frames(), vec![(first.seq, first.pending_attention)]);
    orch.publish_attention_snapshot();
    assert!(frames().is_empty());
    for (archived, title, expected) in [(false, "new", 1), (true, "new", 0), (false, "new", 1)] {
        let mut thread = orch.get_thread_shell(&id).unwrap().unwrap();
        thread.archived_at = archived.then(IsoDateTime::now);
        thread.title = title.into();
        orch.event_sink()
            .write_internal_with(|_| {
                Ok(InternalWrite {
                    events: vec![PendingEvent {
                        stream_id: id.to_string(),
                        aggregate_kind: AggregateKind::Thread,
                        event: OrchestrationEvent::ThreadUpdated { thread },
                    }],
                    ..Default::default()
                })
            })
            .unwrap();
        let snap = orch.get_shell_snapshot().unwrap();
        assert_eq!(snap.pending_attention.len(), expected);
        assert_eq!(frames(), vec![(snap.seq, snap.pending_attention)]);
    }
    // File-backed refresh must work while a different writer owns the mutex.
    let writer = orch.db().lock().unwrap();
    let other = orch.clone();
    let (done, rx) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        other.publish_attention_snapshot();
        done.send(()).unwrap();
    });
    let result = rx.recv_timeout(std::time::Duration::from_secs(2));
    drop(writer);
    reader.join().unwrap();
    result.expect("refresh should use the WAL read pool");
    assert!(frames().is_empty());
}
