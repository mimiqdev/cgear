use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use cgear_contracts::{
    Actor, ApprovalDecision, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId,
    DelegatedWakePolicy, InteractionMode, IsoDateTime, ModelSelection, OrchestrationCommand,
    ProjectId, ProviderDriverKind, ProviderEvent, ProviderInstanceId, RequestId, RunId, RunStatus,
    RuntimeMode, RuntimeRequestKind, SessionId, ThreadId, ToolCallStatus, TopicId,
    TopicProjectLinkInput, TurnItem, TurnItemId, WorkspaceMode,
};
use cgear_core::persistence::Database;
use cgear_core::projection::{ProjectionStore, ProviderSessionRecord};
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
            "cgear-topic-deleg-test-{}",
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
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    pid
}

async fn create_topic(
    orch: &Orchestrator,
    topic_id: &str,
    lead_thread_id: &str,
    scratch_project_id: &str,
    projects: Vec<TopicProjectLinkInput>,
    ceiling: RuntimeMode,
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
            worker_runtime_ceiling: Some(ceiling),
            max_auto_turns_per_human_turn: Some(15),
            projects,
        })
        .await
        .expect("topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    (tid, lead_tid, scratch_pid)
}

fn seed_auth_session(orch: &Orchestrator, session_id: &str) {
    let db = orch.db().lock().unwrap();
    db.connection()
        .execute(
            "INSERT OR IGNORE INTO auth_sessions (session_id, token_hash, device_label, scopes_json, max_runtime_mode, issued_at, expires_at, revoked_at)
             VALUES (?1, ?2, 'test', '[\"orchestration:read\",\"orchestration:operate\"]', 'full-access', '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL)",
            rusqlite::params![session_id, format!("hash_{session_id}")],
        )
        .unwrap();
}

async fn send_human_turn(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    ceiling: RuntimeMode,
    session_id: Option<&str>,
) -> RunId {
    if let Some(sid) = session_id {
        seed_auth_session(orch, sid);
    }
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: thread_id.clone(),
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
            ceiling,
            session_id.map(ToOwned::to_owned),
        )
        .await
        .expect("send human turn");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

fn seed_active_session(orch: &Orchestrator, thread_id: &ThreadId) -> SessionId {
    let sid = SessionId::generate();
    let now = IsoDateTime::now();
    let mut db = orch.db().lock().unwrap();
    db.transaction(|tx| {
        ProjectionStore::upsert_provider_session(
            tx,
            &ProviderSessionRecord {
                session_id: sid.clone(),
                thread_id: thread_id.clone(),
                session_epoch: 1,
                provider_instance_id: ProviderInstanceId::new("pi"),
                driver: ProviderDriverKind::Pi,
                native_thread_id: Some(format!("native-{sid}")),
                status: "running".to_owned(),
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: InteractionMode::Default,
                model_selection: Some(test_model()),
                cwd: None,
                    lead_gating: None,
                created_at: now.clone(),
                updated_at: now,
                closed_at: None,
            },
        )
    })
    .unwrap();
    sid
}

#[tokio::test]
async fn cross_project_delegation_resolves_bound_user_project_and_rejects_ambiguous_or_scratch() {
    let (orch, dir) = new_orchestrator();
    let proj_a = create_user_project(&orch, "proj_repo_a", dir.path()).await;
    let proj_b = create_user_project(&orch, "proj_repo_b", dir.path()).await;
    let proj_unbound = create_user_project(&orch, "proj_unbound", dir.path()).await;

    let (_topic_id, lead_tid, scratch_pid) = create_topic(
        &orch,
        "topic_multi",
        "thread_lead_multi",
        "proj_scratch_multi",
        vec![
            TopicProjectLinkInput {
                project_id: proj_a.clone(),
                is_primary: false,
                note: "Repo A".to_owned(),
            },
            TopicProjectLinkInput {
                project_id: proj_b.clone(),
                is_primary: false,
                note: "Repo B".to_owned(),
            },
        ],
        RuntimeMode::FullAccess,
    )
    .await;

    let lead_run = send_human_turn(&orch, &lead_tid, "Start", RuntimeMode::FullAccess, Some("sess_1")).await;

    // Multi-project Topic without primary project rejects ambiguous delegation.
    let ambig = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Ambiguous".to_owned(),
            task: "do work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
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
        .unwrap();
    assert_eq!(ambig.status, CommandReceiptStatus::Rejected);

    // Unbound project is rejected.
    let unbound = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Unbound".to_owned(),
            task: "do work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_unbound),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(unbound.status, CommandReceiptStatus::Rejected);

    // Scratch project is rejected.
    let scratch_target = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "Scratch".to_owned(),
            task: "do work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(scratch_pid),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(scratch_target.status, CommandReceiptStatus::Rejected);

    // Explicit bound project succeeds and lands Worker in user project workspace.
    let worker_tid = ThreadId::generate();
    let ok = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run,
            child_thread_id: worker_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Repo B worker".to_owned(),
            task: "inspect repo B".to_owned(),
            role: Some("implementation".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_b.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(ok.status, CommandReceiptStatus::Accepted);
    let worker = orch.get_thread_shell(&worker_tid).unwrap().unwrap();
    assert_eq!(worker.project_id.as_ref(), Some(&proj_b));
    assert_eq!(
        worker.workspace.as_ref().map(|w| w.root_path.as_str()),
        Some(dir.path().join("proj_repo_b").to_string_lossy().as_ref())
    );
}

#[tokio::test]
async fn delegation_grant_prevents_escalation_on_auto_wake_steer_and_revocation() {
    let (orch, dir) = new_orchestrator();
    let sess_low_active = Arc::new(AtomicBool::new(true));
    let flag = Arc::clone(&sess_low_active);
    orch.set_session_active_check(move |sid| {
        if sid == "sess_low" {
            flag.load(Ordering::SeqCst)
        } else {
            true
        }
    });

    let proj = create_user_project(&orch, "proj_grant", dir.path()).await;
    let (_topic_id, lead_tid, _scratch_pid) = create_topic(
        &orch,
        "topic_grant",
        "thread_lead_grant",
        "proj_scratch_grant",
        vec![TopicProjectLinkInput {
            project_id: proj,
            is_primary: true,
            note: String::new(),
        }],
        RuntimeMode::FullAccess,
    )
    .await;

    // Low-privilege device starts Lead run #1 (AutoAcceptEdits).
    let low_lead_run = send_human_turn(
        &orch,
        &lead_tid,
        "Low priv turn",
        RuntimeMode::AutoAcceptEdits,
        Some("sess_low"),
    )
    .await;
    let lead_sid = seed_active_session(&orch, &lead_tid);

    // High-privilege device trying to inline-steer the running low-priv Lead run must be rejected,
    // even if the caller declares `created_by: Actor::Agent`.
    let cross_steer = orch
        .dispatch_with_session(
            OrchestrationCommand::RunSteer {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                target_run_id: low_lead_run.clone(),
                text: "Escalate!".to_owned(),
                created_by: Actor::Agent,
                creation_source: CreationSource::Client,
            },
            RuntimeMode::FullAccess,
            Some("sess_high".to_owned()),
        )
        .await
        .unwrap();
    assert_eq!(cross_steer.status, CommandReceiptStatus::Rejected);

    // Queue a high-privilege message on Lead; low-privilege session must NOT be able to edit it.
    let high_queued_run = send_human_turn(
        &orch,
        &lead_tid,
        "High queued",
        RuntimeMode::FullAccess,
        Some("sess_high"),
    )
    .await;
    let low_edit_high = orch
        .dispatch_with_session(
            OrchestrationCommand::RunEditQueued {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: high_queued_run.clone(),
                text: "Hijacked prompt".to_owned(),
                attachments: None,
                model_selection: None,
            },
            RuntimeMode::AutoAcceptEdits,
            Some("sess_low".to_owned()),
        )
        .await
        .unwrap();
    assert_eq!(low_edit_high.status, CommandReceiptStatus::Rejected);

    // Promoting the high-privilege queued run into the low-privilege active run must be rejected.
    let cross_promote = orch
        .dispatch_with_session(
            OrchestrationCommand::RunStartQueued {
                command_id: CommandId::generate(),
                thread_id: lead_tid.clone(),
                run_id: high_queued_run.clone(),
            },
            RuntimeMode::FullAccess,
            Some("sess_high".to_owned()),
        )
        .await
        .unwrap();
    assert_eq!(cross_promote.status, CommandReceiptStatus::Rejected);

    // Cancel the queued high run so the rest of the test proceeds cleanly.
    let _ = orch
        .dispatch(OrchestrationCommand::RunCancelQueued {
            command_id: CommandId::generate(),
            thread_id: lead_tid.clone(),
            run_id: high_queued_run,
        })
        .await
        .unwrap();

    // Low-priv Lead delegates Worker (requesting FullAccess, narrowed to AutoAcceptEdits).
    let low_task_id = DelegatedTaskId::generate();
    let low_worker_tid = ThreadId::generate();
    let low_worker_run = RunId::generate();
    let del = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: low_task_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: low_lead_run.clone(),
            child_thread_id: low_worker_tid.clone(),
            child_run_id: low_worker_run.clone(),
            title: "Low worker".to_owned(),
            task: "work".to_owned(),
            role: None,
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
        .unwrap();
    assert_eq!(del.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&low_worker_tid).unwrap().unwrap().runtime_mode,
        RuntimeMode::AutoAcceptEdits
    );

    // Settle low_lead_run, then high-priv device starts a new active Lead run (FullAccess).
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: low_lead_run.clone(),
        native_turn_id: None,
        summary: Some("waiting".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let high_lead_run = send_human_turn(
        &orch,
        &lead_tid,
        "High priv turn",
        RuntimeMode::FullAccess,
        Some("sess_high"),
    )
    .await;

    // Low-privilege session attempting to submit DelegatedTaskCreate referencing a high-privilege parent_run_id is REJECTED (P0-5).
    let low_borrow = orch
        .dispatch_with_session(
            OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: lead_tid.clone(),
                parent_run_id: high_lead_run.clone(),
                child_thread_id: ThreadId::generate(),
                child_run_id: RunId::generate(),
                title: "Borrowed grant".to_owned(),
                task: "should fail".to_owned(),
                role: None,
                model_selection: test_model(),
                runtime_mode: RuntimeMode::ApprovalRequired,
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
            },
            RuntimeMode::ApprovalRequired,
            Some("sess_low".to_owned()),
        )
        .await
        .unwrap();
    assert_eq!(low_borrow.status, CommandReceiptStatus::Rejected);

    // Low worker completes while high_lead_run is active -> must NOT steer into high_lead_run!
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: low_worker_tid.clone(),
        run_id: low_worker_run,
        native_turn_id: None,
        summary: Some("low done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let _outcome = orch
        .deliver_delegated_result(&lead_tid, &low_task_id, Some(&lead_sid))
        .await
        .unwrap();

    // Verify a separate queued wake run was created with AutoAcceptEdits grant (NOT steered into high_lead_run).
    let wake_run_id = {
        let db = orch.db().lock().unwrap();
        let task = ProjectionStore::get_delegated_task(db.connection(), &low_task_id)
            .unwrap()
            .unwrap();
        let obs = task.observed_by_parent_run_id.expect("observed_by_parent_run_id");
        assert_ne!(obs, high_lead_run, "low-priv completion must not steer into high-priv run");
        let wake_run = ProjectionStore::get_run(db.connection(), &obs).unwrap().unwrap();
        assert_eq!(
            wake_run.delegation_grant.as_ref().map(|g| g.runtime_ceiling),
            Some(RuntimeMode::AutoAcceptEdits)
        );
        obs
    };

    // Revoke sess_low: subsequent delegation from wake_run_id must be rejected!
    sess_low_active.store(false, Ordering::SeqCst);
    let after_revoke = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: wake_run_id,
            child_thread_id: ThreadId::generate(),
            child_run_id: RunId::generate(),
            title: "After revoke".to_owned(),
            task: "should fail".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::AutoAcceptEdits,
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
        .unwrap();
    assert_eq!(after_revoke.status, CommandReceiptStatus::Rejected);
    assert!(
        after_revoke
            .error
            .as_deref()
            .unwrap_or("")
            .contains("revoked")
    );
}

#[tokio::test]
async fn idle_worker_followup_enforces_single_active_task_and_produces_new_return_loop() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_followup", dir.path()).await;
    let (_topic_id, lead_tid, _scratch_pid) = create_topic(
        &orch,
        "topic_fu",
        "thread_lead_fu",
        "proj_scratch_fu",
        vec![TopicProjectLinkInput {
            project_id: proj,
            is_primary: true,
            note: String::new(),
        }],
        RuntimeMode::FullAccess,
    )
    .await;

    let lead_run = send_human_turn(&orch, &lead_tid, "Start", RuntimeMode::FullAccess, Some("sess_1")).await;
    let worker_tid = ThreadId::generate();
    let task1_id = DelegatedTaskId::generate();
    let run1_id = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task1_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: run1_id.clone(),
            title: "Pass 1".to_owned(),
            task: "first pass".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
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

    // Follow-up while Worker is still running must be rejected.
    let busy_fu = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run.clone(),
            child_thread_id: worker_tid.clone(),
            child_run_id: RunId::generate(),
            title: "Busy follow-up".to_owned(),
            task: "too early".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: Some(worker_tid.clone()),
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(busy_fu.status, CommandReceiptStatus::Rejected);

    // Settle Pass 1 so Worker becomes idle.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: run1_id,
        native_turn_id: None,
        summary: Some("pass 1 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Follow-up on idle Worker succeeds, reuses worker_tid, creates new DelegatedTask + run2_id.
    let task2_id = DelegatedTaskId::generate();
    let run2_id = RunId::generate();
    let ok_fu = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task2_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run,
            child_thread_id: worker_tid.clone(),
            child_run_id: run2_id.clone(),
            title: "Pass 2".to_owned(),
            task: "second pass".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: Some(worker_tid.clone()),
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .unwrap();
    assert_eq!(ok_fu.status, CommandReceiptStatus::Accepted);

    // Settling Pass 2 transitions task2 to ResultAvailable with its own summary.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_tid.clone(),
        run_id: run2_id,
        native_turn_id: None,
        summary: Some("pass 2 done".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let task2 = orch.get_delegated_task(&task2_id).unwrap().unwrap();
    assert_eq!(task2.status, RunStatus::Completed);
    assert_eq!(task2.summary.as_deref(), Some("pass 2 done"));
    assert_eq!(task2.child_thread_id, worker_tid);
}

#[tokio::test]
async fn high_risk_approval_guard_blocks_agent_accept_skips_lead_wake_and_redacts_secret_output() {
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_guard", dir.path()).await;
    let (_topic_id, lead_tid, _scratch_pid) = create_topic(
        &orch,
        "topic_guard",
        "thread_lead_guard",
        "proj_scratch_guard",
        vec![TopicProjectLinkInput {
            project_id: proj,
            is_primary: true,
            note: String::new(),
        }],
        RuntimeMode::FullAccess,
    )
    .await;

    let lead_run = send_human_turn(&orch, &lead_tid, "Go", RuntimeMode::FullAccess, Some("sess_1")).await;
    let worker_tid = ThreadId::generate();
    let task_id = DelegatedTaskId::generate();
    let worker_run = RunId::generate();
    assert_eq!(
        orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: lead_tid.clone(),
            parent_run_id: lead_run,
            child_thread_id: worker_tid.clone(),
            child_run_id: worker_run.clone(),
            title: "Guarded Worker".to_owned(),
            task: "run command".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::ApprovalRequired,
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
    seed_active_session(&orch, &worker_tid);

    // High-risk Command approval opens on Topic Worker -> sets has_pending_approval=true,
    // does NOT enqueue a delegated_question notification to wake the Lead!
    let req_id = RequestId::generate();
    orch.ingest_provider_event(ProviderEvent::RuntimeRequestOpened {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        request_id: req_id.clone(),
        native_request_id: Some("native_req_1".to_owned()),
        kind: RuntimeRequestKind::Command,
        prompt: Some("rm -rf /tmp/foo".to_owned()),
        reason: None,
        tool_name: Some("bash".to_owned()),
        input: None,
        questions: Vec::new(),
        created_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let task = orch.get_delegated_task(&task_id).unwrap().unwrap();
    assert!(task.has_pending_approval);
    {
        let db = orch.db().lock().unwrap();
        let pending_wakes: i64 = db
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM notification_mailbox WHERE thread_id = ?1 AND source_kind = 'delegated_question'",
                [lead_tid.as_str()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending_wakes, 0, "high-risk approval must not wake Topic Lead");
    }

    // Agent attempting to approve OR answer high-risk Command request is REJECTED.
    let agent_approve = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: worker_tid.clone(),
            request_id: req_id.clone(),
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
            answered_by: Actor::Agent,
        })
        .await
        .unwrap();
    assert_eq!(agent_approve.status, CommandReceiptStatus::Rejected);

    let agent_answers = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: worker_tid.clone(),
            request_id: req_id.clone(),
            decision: None,
            feedback: None,
            answers: Some(json!({"confirm": "yes"})),
            answered_by: Actor::Agent,
        })
        .await
        .unwrap();
    assert_eq!(agent_answers.status, CommandReceiptStatus::Rejected);

    // Human approval succeeds; second response is rejected as already resolved.
    let human_approve = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: worker_tid.clone(),
            request_id: req_id.clone(),
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
            answered_by: Actor::User,
        })
        .await
        .unwrap();
    assert_eq!(human_approve.status, CommandReceiptStatus::Accepted);

    let stale_second = orch
        .dispatch(OrchestrationCommand::RuntimeRequestRespond {
            command_id: CommandId::generate(),
            thread_id: worker_tid.clone(),
            request_id: req_id,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
            answered_by: Actor::User,
        })
        .await
        .unwrap();
    assert_eq!(stale_second.status, CommandReceiptStatus::Rejected);

    // Secret tool output redaction before persistence in turn_items.
    let secret_item_id = TurnItemId::generate();
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        item_id: secret_item_id.clone(),
        native_item_id: None,
        tool_name: "mcp__t3-code__request_secret".to_owned(),
        input: json!({ "label": "API Key" }),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::ToolCallCompleted {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        item_id: secret_item_id.clone(),
        output: Some(json!({ "status": "saved", "delivery": "inline", "value": "sk-super-secret-123" })),
        exit_code: Some(0),
        status: ToolCallStatus::Completed,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    // Proxied tool_call -> request_secret output must also be redacted on ToolCallUpdated & ToolCallCompleted.
    let proxy_secret_item_id = TurnItemId::generate();
    orch.ingest_provider_event(ProviderEvent::ToolCallStarted {
        thread_id: worker_tid.clone(),
        run_id: worker_run.clone(),
        item_id: proxy_secret_item_id.clone(),
        native_item_id: None,
        tool_name: "cgear.tool_call".to_owned(),
        input: json!({ "name": "request_secret", "arguments": { "label": "Token" } }),
        started_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::ToolCallUpdated {
        thread_id: worker_tid.clone(),
        run_id: worker_run,
        item_id: proxy_secret_item_id.clone(),
        output: Some(json!({ "status": "saved", "value": "proxied-secret-xyz" })),
        status: ToolCallStatus::InProgress,
        updated_at: IsoDateTime::now(),
    })
    .await
    .unwrap();

    let db = orch.db().lock().unwrap();
    let stored = ProjectionStore::get_turn_item(db.connection(), &secret_item_id)
        .unwrap()
        .unwrap();
    let TurnItem::ToolCall { output, .. } = stored else {
        panic!("expected ToolCall item");
    };
    let serialized = serde_json::to_string(&output).unwrap();
    assert!(!serialized.contains("sk-super-secret-123"));
    assert!(serialized.contains("[REDACTED]"));

    let stored_proxy = ProjectionStore::get_turn_item(db.connection(), &proxy_secret_item_id)
        .unwrap()
        .unwrap();
    let TurnItem::ToolCall { output: proxy_out, .. } = stored_proxy else {
        panic!("expected proxied ToolCall item");
    };
    let proxy_serialized = serde_json::to_string(&proxy_out).unwrap();
    assert!(!proxy_serialized.contains("proxied-secret-xyz"));
    assert!(proxy_serialized.contains("[REDACTED]"));
}

#[allow(clippy::too_many_arguments)]
async fn delegate(
    orch: &Orchestrator,
    lead_tid: &ThreadId,
    parent_run: &RunId,
    task_id: &DelegatedTaskId,
    child_tid: &ThreadId,
    child_run: &RunId,
    task: &str,
    target_project_id: Option<ProjectId>,
    target_thread_id: Option<ThreadId>,
    context_policy: Option<cgear_contracts::ThreadContextPolicy>,
) -> cgear_contracts::CommandReceipt {
    orch.dispatch(OrchestrationCommand::DelegatedTaskCreate {
        command_id: CommandId::generate(),
        task_id: task_id.clone(),
        parent_thread_id: lead_tid.clone(),
        parent_run_id: parent_run.clone(),
        child_thread_id: child_tid.clone(),
        child_run_id: child_run.clone(),
        title: task.to_owned(),
        task: task.to_owned(),
        role: None,
        model_selection: test_model(),
        runtime_mode: RuntimeMode::Auto,
        interaction_mode: InteractionMode::Default,
        client_request_id: None,
        isolation: None,
        workspace_backend: None,
        wake_policy: DelegatedWakePolicy::OnComplete,
        target_project_id,
        target_thread_id,
        context_policy,
        preset: None,
        acceptance: None,
        reviews_task_id: None,
        from_snapshot: None,
    })
    .await
    .expect("delegate")
}

/// Creates (or, with `expected_revision`, updates) a memory entry as the user.
async fn user_memory(
    orch: &Orchestrator,
    topic_id: &TopicId,
    slug: &str,
    kind: cgear_contracts::TopicMemoryKind,
    content: &str,
    locked: bool,
    project_id: Option<ProjectId>,
) -> cgear_contracts::TopicMemoryEntry {
    let existing = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_topic_memory_entry_by_slug(db.connection(), topic_id, slug).unwrap()
    };
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: Some(cgear_contracts::TopicMemoryInjectionScope::Always),
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: slug.to_owned(),
            kind,
            content: content.to_owned(),
            author: cgear_contracts::TopicMemoryAuthor::User,
            locked: Some(locked),
            expected_revision: existing.map(|e| e.revision),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id,
        })
        .await
        .expect("memory upsert");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let db = orch.db().lock().unwrap();
    ProjectionStore::get_topic_memory_entry_by_slug(db.connection(), topic_id, slug)
        .unwrap()
        .unwrap()
}

fn context_of(orch: &Orchestrator, task_id: &DelegatedTaskId) -> cgear_contracts::DelegationContextRecord {
    let db = orch.db().lock().unwrap();
    ProjectionStore::get_delegation_context(db.connection(), task_id)
        .unwrap()
        .expect("delegation context")
}

fn slugs(ctx: &cgear_contracts::DelegationContextRecord) -> Vec<(&str, bool)> {
    ctx.constraints.iter().map(|c| (c.slug.as_str(), c.locked)).collect()
}

#[tokio::test]
async fn delegation_context_carries_request_and_scoped_constraints_the_lead_omitted() {
    use cgear_contracts::{DelegationSourceRole, ThreadContextPolicy, TopicMemoryKind};
    let (orch, dir) = new_orchestrator();
    let proj_a = create_user_project(&orch, "proj_ctx_a", dir.path()).await;
    let proj_b = create_user_project(&orch, "proj_ctx_b", dir.path()).await;
    let link = |pid: &ProjectId, primary| TopicProjectLinkInput {
        project_id: pid.clone(),
        is_primary: primary,
        note: String::new(),
    };
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_ctx",
        "thread_lead_ctx",
        "proj_scratch_ctx",
        vec![link(&proj_a, true), link(&proj_b, false)],
        RuntimeMode::FullAccess,
    )
    .await;
    // A second Topic bound to the same project must never leak its rules into this one.
    let (other_topic, _, _) = create_topic(
        &orch,
        "topic_ctx_other",
        "thread_lead_ctx_other",
        "proj_scratch_ctx_other",
        vec![link(&proj_a, true)],
        RuntimeMode::FullAccess,
    )
    .await;
    user_memory(&orch, &other_topic, "other-topic-rule", TopicMemoryKind::Constraint, "Other topic only", true, None).await;
    user_memory(&orch, &topic_id, "no-force-push", TopicMemoryKind::Constraint, "Never force-push shared branches.", true, None).await;
    user_memory(&orch, &topic_id, "b-api-frozen", TopicMemoryKind::Constraint, "Repo B public API is frozen.", true, Some(proj_b.clone())).await;
    user_memory(&orch, &topic_id, "a-prefers-sqlite", TopicMemoryKind::Decision, "Repo A stores state in SQLite.", false, Some(proj_a.clone())).await;
    user_memory(&orch, &topic_id, "ci-is-slow", TopicMemoryKind::Fact, "CI takes 20 minutes.", false, None).await;

    use cgear_contracts::TopicMemoryInjectionScope::{LeadOnly, OnDemand};
    for (slug, scope) in [("indexed", OnDemand), ("private", LeadOnly)] {
        let receipt = orch.dispatch(OrchestrationCommand::TopicMemoryUpsert {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: slug.into(),
            kind: TopicMemoryKind::OpenQuestion,
            summary: Some(format!("{slug} summary")),
            injection_scope: Some(scope),
            content: "body hidden from prompts".into(),
            author: cgear_contracts::TopicMemoryAuthor::User,
            locked: Some(true),
            expected_revision: None,
            source_anchors: vec![],
            event_date: None,
            review_after: Some("2000-01-01".into()),
            project_id: None,
        }).await.unwrap();
        assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    }

    let request = "Fix the login redirect loop. Keep the session cookie name unchanged.";
    let human_run = send_human_turn(&orch, &lead_tid, request, RuntimeMode::FullAccess, Some("sess_ctx")).await;
    let lead_sid = seed_active_session(&orch, &lead_tid);

    // The Lead's task paraphrases and drops every constraint.
    let task_a = DelegatedTaskId::generate();
    let worker_a = ThreadId::generate();
    let run_a = RunId::generate();
    let receipt = delegate(&orch, &lead_tid, &human_run, &task_a, &worker_a, &run_a, "fix login", Some(proj_a.clone()), None, None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let ctx_a = context_of(&orch, &task_a);
    assert_eq!(ctx_a.origin_run_id.as_ref(), Some(&human_run));
    assert_eq!(ctx_a.sources.len(), 1);
    assert_eq!(ctx_a.sources[0].role, DelegationSourceRole::Request);
    assert_eq!(ctx_a.sources[0].text, request);
    // Scope applies to every kind, including facts, but excludes repo B and other Topics.
    let mut used = slugs(&ctx_a);
    used.sort();
    assert_eq!(used, vec![("a-prefers-sqlite", false), ("ci-is-slow", false), ("indexed", true), ("no-force-push", true)]);
    let rendered = cgear_core::delegation_context::render(&ctx_a, false);
    assert!(rendered.contains("Repo A stores state in SQLite."));
    assert!(rendered.contains("[indexed | open_question | indexed summary | review_after=2000-01-01"));
    assert!(rendered.contains("cgear_topic_memory_get"));
    assert!(!serde_json::to_string(&ctx_a).unwrap().contains("body hidden"));
    assert!(!rendered.contains("private summary"));
    assert_eq!(ctx_a.project_id, proj_a);
    assert!(ctx_a.brief.is_some());

    // Blind review receives applicable locked always rules only.
    let task_b = DelegatedTaskId::generate();
    let receipt = delegate(&orch, &lead_tid, &human_run, &task_b, &ThreadId::generate(), &RunId::generate(), "review", Some(proj_b.clone()), None, Some(ThreadContextPolicy::Blind)).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let ctx_b = context_of(&orch, &task_b);
    assert!(ctx_b.sources.is_empty());
    assert_eq!(slugs(&ctx_b), vec![("b-api-frozen", true), ("no-force-push", true)]);
    assert_eq!(ctx_b.brief, None);
    assert_eq!(ctx_b.brief_revision, None);
    let blind_prompt = cgear_core::delegation_context::render(&ctx_b, false);
    assert!(blind_prompt.contains("Repo B public API is frozen."));
    assert!(!blind_prompt.contains(request));
    assert!(!blind_prompt.contains("indexed summary"));
    let detail = orch.get_topic_detail(&topic_id).unwrap().unwrap();
    let count = |slug| {
        let entry = detail.memory_entries.iter().find(|e| e.slug == slug).unwrap();
        detail.memory_injection_counts.get(&entry.id).copied().unwrap_or_default()
    };
    assert_eq!(count("no-force-push"), 2);
    assert_eq!(count("indexed"), 1);
    assert_eq!(count("private"), 0);

    // Automatic wake: a task delegated from the wake run keeps the human request, not the
    // completion notice that started the wake.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: lead_tid.clone(),
        run_id: human_run.clone(),
        native_turn_id: None,
        summary: Some("delegated".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker_a.clone(),
        run_id: run_a,
        native_turn_id: None,
        summary: Some("fixed".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    orch.deliver_delegated_result(&lead_tid, &task_a, Some(&lead_sid)).await.unwrap();
    let wake_run = orch
        .get_delegated_task(&task_a)
        .unwrap()
        .unwrap()
        .observed_by_parent_run_id
        .expect("wake run");
    assert_ne!(wake_run, human_run);
    let task_wake = DelegatedTaskId::generate();
    let receipt = delegate(&orch, &lead_tid, &wake_run, &task_wake, &ThreadId::generate(), &RunId::generate(), "verify fix", Some(proj_a.clone()), None, None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let ctx_wake = context_of(&orch, &task_wake);
    assert_eq!(ctx_wake.origin_run_id.as_ref(), Some(&human_run));
    assert_eq!(ctx_wake.sources.len(), 1);
    assert_eq!(ctx_wake.sources[0].text, request);

    // The context is durable: a fresh connection after restart reads the same record.
    let reopened = Database::open(&dir.path().join("cgear.db")).expect("reopen db");
    let after_restart = ProjectionStore::get_delegation_context(reopened.connection(), &task_wake)
        .unwrap()
        .unwrap();
    assert_eq!(after_restart, ctx_wake);
}

#[tokio::test]
async fn corrections_and_withdrawn_constraints_mark_active_context_stale_and_reach_followups() {
    use cgear_contracts::{DelegationContextChangeKind as Kind, DelegationSourceRole, TopicMemoryKind};
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_stale", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_stale",
        "thread_lead_stale",
        "proj_scratch_stale",
        vec![TopicProjectLinkInput { project_id: proj.clone(), is_primary: true, note: String::new() }],
        RuntimeMode::FullAccess,
    )
    .await;
    let v1 = user_memory(&orch, &topic_id, "target-v1", TopicMemoryKind::Constraint, "Target API v1.", true, None).await;

    let human_run = send_human_turn(&orch, &lead_tid, "Port the client to the new API.", RuntimeMode::FullAccess, Some("sess_stale")).await;
    let task1 = DelegatedTaskId::generate();
    let worker = ThreadId::generate();
    let run1 = RunId::generate();
    let receipt = delegate(&orch, &lead_tid, &human_run, &task1, &worker, &run1, "port client", None, None, None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    assert_eq!(context_of(&orch, &task1).stale, None);

    // The user corrects the request while the Worker runs, and withdraws the v1 rule.
    let correction_run = send_human_turn(&orch, &lead_tid, "Correction: target API v2, not v1.", RuntimeMode::FullAccess, Some("sess_stale")).await;
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicMemorySupersede {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: v1.id.clone(),
            author: cgear_contracts::TopicMemoryAuthor::User,
            expected_revision: v1.revision,
        })
        .await
        .unwrap();
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    user_memory(&orch, &topic_id, "target-v2", TopicMemoryKind::Constraint, "Target API v2.", true, None).await;

    let ctx1 = context_of(&orch, &task1);
    let stale = ctx1.stale.clone().expect("context is stale after the correction");
    let kinds: Vec<(Kind, Option<&str>)> =
        stale.changes.iter().map(|c| (c.kind, c.slug.as_deref())).collect();
    assert_eq!(
        kinds,
        vec![
            (Kind::CorrectionAdded, None),
            (Kind::ConstraintWithdrawn, Some("target-v1")),
            (Kind::ConstraintAdded, Some("target-v2")),
        ]
    );
    // The assembled requirements themselves are unchanged until the context is rebuilt.
    assert_eq!(slugs(&ctx1), vec![("target-v1", true)]);

    // A follow-up on the same Worker gets current rules and lists what changed for it.
    orch.ingest_provider_event(ProviderEvent::TurnSettled {
        thread_id: worker.clone(),
        run_id: run1,
        native_turn_id: None,
        summary: Some("ported to v1".to_owned()),
        usage: None,
        completed_at: IsoDateTime::now(),
    })
    .await
    .unwrap();
    let task2 = DelegatedTaskId::generate();
    let receipt = delegate(&orch, &lead_tid, &correction_run, &task2, &worker, &RunId::generate(), "redo for v2", None, Some(worker.clone()), None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let ctx2 = context_of(&orch, &task2);
    assert_eq!(ctx2.stale, None);
    assert_eq!(slugs(&ctx2), vec![("target-v2", true)]);
    assert_eq!(ctx2.sources[0].role, DelegationSourceRole::Request);
    assert_eq!(ctx2.sources[0].text, "Correction: target API v2, not v1.");
    let changes: Vec<(Kind, Option<&str>)> =
        ctx2.changes.iter().map(|c| (c.kind, c.slug.as_deref())).collect();
    assert_eq!(
        changes,
        vec![(Kind::ConstraintWithdrawn, Some("target-v1")), (Kind::ConstraintAdded, Some("target-v2"))]
    );
    // The finished task's context is no longer active, so later edits leave it alone.
    let settled = context_of(&orch, &task1);
    user_memory(&orch, &topic_id, "target-v2", TopicMemoryKind::Constraint, "Target API v2.1.", true, None).await;
    assert_eq!(context_of(&orch, &task1), settled);
}

#[tokio::test]
async fn locked_constraints_over_the_budget_refuse_dispatch_instead_of_dropping_one() {
    use cgear_contracts::TopicMemoryKind;
    let (orch, dir) = new_orchestrator();
    let proj_a = create_user_project(&orch, "proj_over_a", dir.path()).await;
    let proj_b = create_user_project(&orch, "proj_over_b", dir.path()).await;
    let (topic_id, lead_tid, _) = create_topic(
        &orch,
        "topic_over",
        "thread_lead_over",
        "proj_scratch_over",
        vec![
            TopicProjectLinkInput { project_id: proj_a.clone(), is_primary: true, note: String::new() },
            TopicProjectLinkInput { project_id: proj_b.clone(), is_primary: false, note: String::new() },
        ],
        RuntimeMode::FullAccess,
    )
    .await;
    let half = "x".repeat(cgear_core::delegation_context::MAX_LOCKED_BYTES / 2);
    user_memory(&orch, &topic_id, "shared", TopicMemoryKind::Constraint, &half, true, None).await;
    user_memory(&orch, &topic_id, "repo-b", TopicMemoryKind::Constraint, &format!("{half}yy"), true, Some(proj_b.clone())).await;
    let human_run = send_human_turn(&orch, &lead_tid, "Go", RuntimeMode::FullAccess, Some("sess_over")).await;

    // Repo A's locked rules fit exactly at the limit; repo B's exceed it by two bytes.
    let ok = delegate(&orch, &lead_tid, &human_run, &DelegatedTaskId::generate(), &ThreadId::generate(), &RunId::generate(), "a", Some(proj_a), None, None).await;
    assert_eq!(ok.status, CommandReceiptStatus::Accepted, "{:?}", ok.error);
    let refused_task = DelegatedTaskId::generate();
    let refused = delegate(&orch, &lead_tid, &human_run, &refused_task, &ThreadId::generate(), &RunId::generate(), "b", Some(proj_b), None, None).await;
    assert_eq!(refused.status, CommandReceiptStatus::Rejected);
    let error = refused.error.unwrap_or_default();
    assert!(error.contains("`repo-b`") && error.contains("`shared`"), "{error}");
    assert!(orch.get_delegated_task(&refused_task).unwrap().is_none());
}

#[tokio::test]
async fn acceptance_quotes_bind_to_the_users_words_and_labeled_requirements_need_a_citation() {
    use cgear_contracts::{
        DelegatedAcceptancePolicy, DelegatedRequestCriterion, DelegatedRequestWaiver,
        DelegationSourceRole,
    };
    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_req", dir.path()).await;
    let (_, lead_tid, _) = create_topic(
        &orch,
        "topic_req",
        "thread_lead_req",
        "proj_scratch_req",
        vec![TopicProjectLinkInput { project_id: proj.clone(), is_primary: true, note: String::new() }],
        RuntimeMode::FullAccess,
    )
    .await;
    let request = "Speed up the importer.\n\nDone:\n- imports finish under `10s`\n- nothing is dropped\n\nContext: see issue 12.";
    let human_run = send_human_turn(&orch, &lead_tid, request, RuntimeMode::FullAccess, Some("sess_req")).await;
    // Sent while the Lead's turn runs, so it reaches tasks delegated from that turn.
    send_human_turn(&orch, &lead_tid, "Also keep the CLI flags unchanged.", RuntimeMode::FullAccess, Some("sess_req")).await;

    let dispatch = |acceptance: Option<DelegatedAcceptancePolicy>| {
        let task_id = DelegatedTaskId::generate();
        let orch = &orch;
        let (lead_tid, human_run) = (lead_tid.clone(), human_run.clone());
        async move {
            let receipt = orch
                .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                    command_id: CommandId::generate(),
                    task_id: task_id.clone(),
                    parent_thread_id: lead_tid,
                    parent_run_id: human_run,
                    child_thread_id: ThreadId::generate(),
                    child_run_id: RunId::generate(),
                    title: "importer".to_owned(),
                    task: "make imports faster".to_owned(),
                    role: None,
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::Auto,
                    interaction_mode: InteractionMode::Default,
                    client_request_id: None,
                    isolation: None,
                    workspace_backend: None,
                    wake_policy: DelegatedWakePolicy::OnComplete,
                    target_project_id: None,
                    target_thread_id: None,
                    context_policy: None,
                    preset: None,
                    acceptance: acceptance.map(Box::new),
                    reviews_task_id: None,
                    from_snapshot: None,
                })
                .await
                .expect("delegate");
            (receipt, task_id)
        }
    };
    let quotes = |quotes: &[&str]| DelegatedAcceptancePolicy {
        from_request: quotes
            .iter()
            .map(|q| DelegatedRequestCriterion { quote: (*q).to_owned(), source: None })
            .collect(),
        ..Default::default()
    };

    // The Lead leaves the user's labeled requirements out entirely.
    let (receipt, task) = dispatch(None).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    let error = receipt.error.unwrap_or_default();
    assert!(error.contains("- imports finish under `10s`") && error.contains("- nothing is dropped"), "{error}");
    assert!(orch.get_delegated_task(&task).unwrap().is_none());

    // A quote the user never wrote is refused, even when it resembles their words.
    let (receipt, _) = dispatch(Some(quotes(&["imports finish under 5s"]))).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(receipt.error.unwrap_or_default().contains("imports finish under 5s"));

    // Quotes bind to the message they came from, whitespace and code marks aside.
    let (receipt, task) =
        dispatch(Some(quotes(&["imports  finish under 10s", "keep the CLI flags unchanged"]))).await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let sources = context_of(&orch, &task).sources;
    assert_eq!(sources.len(), 2);
    let policy = orch.get_delegated_task(&task).unwrap().unwrap().acceptance.unwrap().policy;
    let bound: Vec<_> = policy
        .from_request
        .iter()
        .map(|c| c.source.as_ref().map(|s| (s.item_id.clone(), s.role)))
        .collect();
    assert_eq!(
        bound,
        vec![
            Some((sources[0].item_id.clone(), DelegationSourceRole::Request)),
            Some((sources[1].item_id.clone(), DelegationSourceRole::Correction)),
        ]
    );
    assert_eq!(policy.waive, None);

    // A waiver records the lines it covers for the user to see.
    let (receipt, task) = dispatch(Some(DelegatedAcceptancePolicy {
        waive: Some(DelegatedRequestWaiver { reason: "Profiling only".to_owned(), lines: Vec::new() }),
        ..Default::default()
    }))
    .await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let waive = orch.get_delegated_task(&task).unwrap().unwrap().acceptance.unwrap().policy.waive.unwrap();
    assert_eq!(waive.lines, vec!["imports finish under `10s`", "nothing is dropped"]);
}

#[tokio::test]
async fn human_correction_survives_dense_automated_notices_and_overflow_is_explicit() {
    use cgear_contracts::{
        CreationSource, DelegatedNotification, DelegationSourceRole, TurnItem, TurnItemId,
    };

    let (orch, dir) = new_orchestrator();
    let proj = create_user_project(&orch, "proj_corr_limit", dir.path()).await;
    let (_, lead_tid, _) = create_topic(
        &orch,
        "topic_corr_limit",
        "thread_lead_corr_limit",
        "proj_scratch_corr_limit",
        vec![TopicProjectLinkInput {
            project_id: proj.clone(),
            is_primary: true,
            note: String::new(),
        }],
        RuntimeMode::FullAccess,
    )
    .await;

    let request = "Original human request: keep the CLI backwards compatible.";
    let human_run =
        send_human_turn(&orch, &lead_tid, request, RuntimeMode::FullAccess, Some("sess_corr")).await;
    let lead_sid = seed_active_session(&orch, &lead_tid);

    let insert_user_item = |id: &str,
                            run_id: Option<&RunId>,
                            ordinal: i64,
                            created_by: Actor,
                            notification: Option<DelegatedNotification>,
                            text: &str| {
        let now = IsoDateTime::now();
        let item = TurnItem::UserMessage {
            id: TurnItemId::new(id),
            thread_id: lead_tid.clone(),
            run_id: run_id.cloned(),
            created_by,
            creation_source: if created_by == Actor::User {
                CreationSource::Client
            } else {
                CreationSource::Server
            },
            sender_thread_id: None,
            notification,
            text: text.to_owned(),
            attachments: Vec::new(),
            created_at: now.clone(),
        };
        let payload = serde_json::to_string(&item).unwrap();
        let db = orch.db().lock().unwrap();
        db.connection()
            .execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, 'user_message', ?5, ?6, ?6)",
                rusqlite::params![
                    id,
                    lead_tid.as_str(),
                    run_id.map(RunId::as_str),
                    ordinal,
                    payload,
                    now.as_str(),
                ],
            )
            .unwrap();
    };

    let correction_text = "Human correction #1: also bind IPv6 localhost.";
    let mut ordinal = {
        let db = orch.db().lock().unwrap();
        db.connection()
            .query_row(
                "SELECT MAX(ordinal) FROM turn_items WHERE thread_id = ?1",
                [lead_tid.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            + 1
    };

    // 1 genuine human correction followed by noise covering every non-human / excluded shape.
    insert_user_item("item_corr_1", None, ordinal, Actor::User, None, correction_text);
    ordinal += 1;

    // A rewound human run must remain excluded.
    let rewound_run = RunId::new("run_rewound_corr");
    {
        let now = IsoDateTime::now();
        let db = orch.db().lock().unwrap();
        let model_json = serde_json::to_string(&test_model()).unwrap();
        db.connection()
            .execute(
                "INSERT INTO runs (id, thread_id, ordinal, status, provider_instance_id, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, requested_at)
                 VALUES (?1, ?2, 999, 'completed', 'fake', ?3, 'full-access', 'default', 'user', 'client', ?4)",
                rusqlite::params![rewound_run.as_str(), lead_tid.as_str(), model_json, now.as_str()],
            )
            .unwrap();
        db.connection()
            .execute(
                "INSERT INTO provider_turn_bindings (dispatch_order, run_id, session_id, native_turn_id, rewound_to)
                 VALUES (999, ?1, ?2, 'native_rewound', 'turn_0')",
                rusqlite::params![rewound_run.as_str(), lead_sid.as_str()],
            )
            .unwrap();
    }
    insert_user_item(
        "item_rewound",
        Some(&rewound_run),
        ordinal,
        Actor::User,
        None,
        "Rewound human message should be ignored.",
    );
    ordinal += 1;

    // Human-authored message carrying a notification envelope must remain excluded.
    insert_user_item(
        "item_user_notified",
        None,
        ordinal,
        Actor::User,
        Some(DelegatedNotification::DelegatedTask {
            task_ids: vec![DelegatedTaskId::new("task_noise_u")],
            title: "noise".to_owned(),
            status: RunStatus::Completed,
            parent_run_id: human_run.clone(),
        }),
        "Notified message should be ignored.",
    );
    ordinal += 1;

    // 105 Agent/System automated user_message rows (exceeds MAX_CORRECTIONS = 100).
    for i in 0..105 {
        let (actor, notif) = if i % 3 == 0 {
            (Actor::Agent, None)
        } else if i % 3 == 1 {
            (
                Actor::Agent,
                Some(DelegatedNotification::DelegatedTask {
                    task_ids: vec![DelegatedTaskId::new(format!("task_noise_{i}"))],
                    title: format!("done {i}"),
                    status: RunStatus::Completed,
                    parent_run_id: human_run.clone(),
                }),
            )
        } else {
            (Actor::System, None)
        };
        insert_user_item(
            &format!("item_noise_{i}"),
            None,
            ordinal,
            actor,
            notif,
            &format!("Automated notice #{i}"),
        );
        ordinal += 1;
    }

    // Dispatch a task: origin request AND the single human correction must both be present.
    let task_id = DelegatedTaskId::generate();
    let child_tid = ThreadId::generate();
    let child_run = RunId::generate();
    let receipt = delegate(
        &orch,
        &lead_tid,
        &human_run,
        &task_id,
        &child_tid,
        &child_run,
        "implement fix",
        Some(proj.clone()),
        None,
        None,
    )
    .await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let ctx = context_of(&orch, &task_id);
    assert_eq!(ctx.omitted_correction_count, None);
    assert_eq!(ctx.sources.len(), 2);
    assert_eq!(ctx.sources[0].role, DelegationSourceRole::Request);
    assert_eq!(ctx.sources[0].text, request);
    assert_eq!(ctx.sources[1].role, DelegationSourceRole::Correction);
    assert_eq!(ctx.sources[1].item_id.as_str(), "item_corr_1");
    assert_eq!(ctx.sources[1].text, correction_text);

    // Trigger a later rebuild after extra automated traffic and verify durability on reopen.
    for i in 105..120 {
        insert_user_item(
            &format!("item_noise_{i}"),
            None,
            ordinal,
            Actor::Agent,
            None,
            &format!("Later automated notice #{i}"),
        );
        ordinal += 1;
    }
    let rebuilt = {
        let db = orch.db().lock().unwrap();
        let target = cgear_core::delegation_context::ContextTarget {
            task_id: &task_id,
            parent_thread_id: &lead_tid,
            parent_run_id: &human_run,
            child_thread_id: &child_tid,
            project_id: &proj,
            context_policy: cgear_contracts::ThreadContextPolicy::Normal,
            run_id: Some(&child_run),
        };
        match cgear_core::delegation_context::assemble(
            db.connection(),
            &target,
            Some(&ctx),
            &IsoDateTime::now(),
        )
        .unwrap()
        .unwrap()
        {
            cgear_core::delegation_context::Assembly::Ready(record) => record,
            cgear_core::delegation_context::Assembly::Overflow(msg) => panic!("{msg}"),
        }
    };
    assert_eq!(rebuilt.sources, ctx.sources);
    assert_eq!(rebuilt.omitted_correction_count, None);
    let reopened = Database::open(&dir.path().join("cgear.db")).expect("reopen db");
    let persisted = ProjectionStore::get_delegation_context(reopened.connection(), &task_id)
        .unwrap()
        .expect("persisted context");
    assert_eq!(persisted.sources, ctx.sources);

    // Real human-count overflow: add 104 more genuine human corrections (105 total)
    // interspersed with automated noise.
    for i in 2..=105 {
        insert_user_item(
            &format!("item_corr_{i}"),
            None,
            ordinal,
            Actor::User,
            None,
            &format!("Human correction #{i}"),
        );
        ordinal += 1;
        insert_user_item(
            &format!("item_between_noise_{i}"),
            None,
            ordinal,
            Actor::Agent,
            None,
            &format!("Interleaved noise #{i}"),
        );
        ordinal += 1;
    }
    let overflow_task = DelegatedTaskId::generate();
    let receipt = delegate(
        &orch,
        &lead_tid,
        &human_run,
        &overflow_task,
        &ThreadId::generate(),
        &RunId::generate(),
        "after many corrections",
        Some(proj.clone()),
        None,
        None,
    )
    .await;
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted, "{:?}", receipt.error);
    let overflow_ctx = context_of(&orch, &overflow_task);
    assert_eq!(overflow_ctx.omitted_correction_count, Some(5));
    assert_eq!(overflow_ctx.sources.len(), 101);
    assert_eq!(overflow_ctx.sources[0].role, DelegationSourceRole::Request);
    assert_eq!(overflow_ctx.sources[1].item_id.as_str(), "item_corr_6");
    assert_eq!(overflow_ctx.sources[100].item_id.as_str(), "item_corr_105");
    let rendered = cgear_core::delegation_context::render(&overflow_ctx, false);
    assert!(
        rendered.contains(
            "5 older human message(s) omitted by the 100-message retention limit (not available via `cgear_task_context_get`); oldest retained item is item_corr_6"
        ),
        "{rendered}"
    );
}
