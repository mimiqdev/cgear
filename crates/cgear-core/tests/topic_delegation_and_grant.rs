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
    orch.set_topic_scratch_root(dir.path().join("topic-scratch"));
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
            scratch_project_id: scratch_pid.clone(),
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_unbound),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(scratch_pid),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(proj_b.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
        })
        .await
        .unwrap();
    assert_eq!(ok.status, CommandReceiptStatus::Accepted);
    let worker = orch.get_thread_shell(&worker_tid).unwrap().unwrap();
    assert_eq!(worker.project_id, proj_b);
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
                wake_policy: DelegatedWakePolicy::OnComplete,
                target_project_id: None,
                target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: Some(worker_tid.clone()),
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
            target_thread_id: Some(worker_tid.clone()),
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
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
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: None,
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
