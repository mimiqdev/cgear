use std::time::Instant;

use cgear_contracts::{
    Actor, AggregateKind, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId,
    DelegatedTaskRecord, DelegatedTaskWorkState, DelegatedWakePolicy, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderDriverKind,
    ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode, SessionId, ShellStreamMessage,
    ThreadContextPolicy, ThreadId, ThreadLineage, ThreadShell, ThreadStatus, TopicId,
    TopicLeadMode, TopicMemoryAuthor, TopicMemoryHistoryAction, TopicMemoryKind, TopicMemoryStatus,
    TopicProjectLinkInput, TopicStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderSessionRecord,
    projection::INITIAL_THREAD_RUN_LIMIT,
};

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

struct TestTempDir(std::path::PathBuf);

impl TestTempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("cgear-topic-test-{}", uuid::Uuid::new_v4()));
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

fn setup_orchestrator() -> (Orchestrator, TestTempDir) {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("in-memory db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-cwd"));
    (orch, tmp)
}

async fn create_user_project(orch: &Orchestrator, id: &str, title: &str, root: &str) -> ProjectId {
    let project_id = ProjectId::new(id);
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: title.to_owned(),
            workspace_root: root.to_owned(),
            default_model_selection: None,
        })
        .await
        .expect("dispatch project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

#[tokio::test]
async fn topic_create_brief_and_memory_optimistic_locking_and_locked_guard() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_user_1",
        "User Repo",
        &tmp.path().join("repo-1").to_string_lossy(),
    )
    .await;

    let mut shell_sub = orch.subscribe_shell(None).expect("subscribe shell");
    let _initial_snap = shell_sub.recv().await.expect("initial snapshot");
    let _initial_sync = shell_sub.recv().await.expect("initial sync");

    let topic_id = TopicId::new("topic_alpha");
    let lead_thread_id = ThreadId::new("thread_lead_alpha");
    let scratch_project_id = ProjectId::new("proj_scratch_alpha");

    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "alpha-launch".to_owned(),
            title: "Alpha Launch".to_owned(),
            brief_md: "# Initial Brief".to_owned(),
            lead_thread_id: lead_thread_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: true,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(12),
            projects: vec![TopicProjectLinkInput {
                project_id: user_proj.clone(),
                is_primary: true,
                note: "Primary repo".to_owned(),
            }],
        })
        .await
        .expect("dispatch topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(receipt.aggregate_kind, AggregateKind::Topic);

    // Shell stream emits ThreadUpserted (lead) + TopicUpserted, NEVER ProjectUpserted for scratch.
    let msg1 = shell_sub.recv().await.expect("msg1");
    let msg2 = shell_sub.recv().await.expect("msg2");
    assert!(matches!(msg1, ShellStreamMessage::ThreadUpserted { ref thread, .. } if thread.id == lead_thread_id));
    assert!(matches!(msg2, ShellStreamMessage::TopicUpserted { ref topic, .. } if topic.id == topic_id));

    // New Topics do not create a pseudo-project; Lead thread has project_id: None.
    assert!(
        orch.get_project_shell(&scratch_project_id)
            .expect("get scratch")
            .is_none(),
        "TopicCreate must not create a pseudo-project row"
    );

    let lead_thread = orch
        .get_thread_shell(&lead_thread_id)
        .expect("get lead")
        .expect("lead exists");
    assert_eq!(lead_thread.project_id, None);
    assert_eq!(lead_thread.session_epoch, 1);

    // Brief optimistic locking: stale revision rejected, matching revision accepted.
    let stale_brief = orch
        .dispatch(OrchestrationCommand::TopicBriefUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            brief_md: "stale".to_owned(),
            expected_brief_revision: 99,
        })
        .await
        .expect("dispatch stale brief");
    assert_eq!(stale_brief.status, CommandReceiptStatus::Rejected);

    let ok_brief = orch
        .dispatch(OrchestrationCommand::TopicBriefUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            brief_md: "# Updated Brief v2".to_owned(),
            expected_brief_revision: 1,
        })
        .await
        .expect("dispatch brief v2");
    assert_eq!(ok_brief.status, CommandReceiptStatus::Accepted);
    let topic_after_brief = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(topic_after_brief.brief_revision, 2);
    assert_eq!(topic_after_brief.revision, 2);

    // Lead CANNOT create a locked memory entry.
    let lead_locked_create = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "no-force-push".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Never force push main".to_owned(),
            author: TopicMemoryAuthor::Lead,
            locked: Some(true),
            expected_revision: None,
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .expect("lead locked create");
    assert_eq!(lead_locked_create.status, CommandReceiptStatus::Rejected);

    // User creates a locked memory entry.
    let user_locked_create = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "no-force-push".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Never force push main".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(true),
            expected_revision: None,
            source_anchors: Vec::new(),
            event_date: Some("2026-12-26".to_owned()),
            review_after: None,
            project_id: None,
        })
        .await
        .expect("user locked create");
    assert_eq!(user_locked_create.status, CommandReceiptStatus::Accepted);

    let detail = orch.get_topic_detail(&topic_id).unwrap().unwrap();
    assert_eq!(detail.topic.revision, 3);
    assert_eq!(detail.memory_entries.len(), 1);
    let entry = &detail.memory_entries[0];
    assert_eq!(entry.revision, 1);
    assert!(entry.locked);

    // Lead CANNOT update, supersede, or restore a locked entry.
    let lead_update_locked = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "no-force-push".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Bypassed".to_owned(),
            author: TopicMemoryAuthor::Lead,
            locked: None,
            expected_revision: Some(1),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .unwrap();
    assert_eq!(lead_update_locked.status, CommandReceiptStatus::Rejected);

    let lead_supersede_locked = orch
        .dispatch(OrchestrationCommand::TopicMemorySupersede {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: entry.id.clone(),
            author: TopicMemoryAuthor::Lead,
            expected_revision: 1,
        })
        .await
        .unwrap();
    assert_eq!(lead_supersede_locked.status, CommandReceiptStatus::Rejected);

    // Stale expected_revision is rejected even for User.
    let stale_mem = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "no-force-push".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Stale update".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(true),
            expected_revision: Some(99),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .unwrap();
    assert_eq!(stale_mem.status, CommandReceiptStatus::Rejected);

    // User updates, supersedes, and restores with matching revision; full history snapshots recorded.
    let u1 = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "no-force-push".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Never force push main or release/*".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(true),
            expected_revision: Some(1),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .unwrap();
    assert_eq!(u1.status, CommandReceiptStatus::Accepted);

    let s1 = orch
        .dispatch(OrchestrationCommand::TopicMemorySupersede {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: entry.id.clone(),
            author: TopicMemoryAuthor::User,
            expected_revision: 2,
        })
        .await
        .unwrap();
    assert_eq!(s1.status, CommandReceiptStatus::Accepted);

    // Lead still cannot restore a locked superseded entry.
    let lead_restore_locked = orch
        .dispatch(OrchestrationCommand::TopicMemoryRestore {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: entry.id.clone(),
            author: TopicMemoryAuthor::Lead,
            expected_revision: 3,
        })
        .await
        .unwrap();
    assert_eq!(lead_restore_locked.status, CommandReceiptStatus::Rejected);

    let r1 = orch
        .dispatch(OrchestrationCommand::TopicMemoryRestore {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            entry_id: entry.id.clone(),
            author: TopicMemoryAuthor::User,
            expected_revision: 3,
        })
        .await
        .unwrap();
    assert_eq!(r1.status, CommandReceiptStatus::Accepted);

    let history = orch.list_topic_memory_history(&entry.id).unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(history[0].action, TopicMemoryHistoryAction::Create);
    assert_eq!(history[1].action, TopicMemoryHistoryAction::Update);
    assert_eq!(history[2].action, TopicMemoryHistoryAction::Supersede);
    assert_eq!(history[2].snapshot.status, TopicMemoryStatus::Superseded);
    assert_eq!(history[3].action, TopicMemoryHistoryAction::Restore);
    assert_eq!(history[3].snapshot.status, TopicMemoryStatus::Active);
    // Monotonic topic_revision in history
    assert!(history.windows(2).all(|w| w[0].topic_revision < w[1].topic_revision));
}

#[tokio::test]
async fn topic_delete_guards_and_sqlite_triggers() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_user_guard",
        "Guarded Repo",
        &tmp.path().join("repo-guard").to_string_lossy(),
    )
    .await;

    let topic_id = TopicId::new("topic_guard");
    let lead_thread_id = ThreadId::new("thread_lead_guard");

    let create = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "guard-topic".to_owned(),
            title: "Guard Topic".to_owned(),
            brief_md: String::new(),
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
    assert_eq!(create.status, CommandReceiptStatus::Accepted);

    // 1. Only real user projects exist in `projects`.
    let listed = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::list_projects(db.connection(), true).unwrap()
    };
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, user_proj);

    // 2. Direct delete of lead thread is rejected.
    let del_lead = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: lead_thread_id.clone(),
            only_if_unused: false,
        })
        .await
        .unwrap();
    assert_eq!(del_lead.status, CommandReceiptStatus::Rejected);

    // 3. Direct delete of bound user project is rejected, listing the bound topic.
    let del_bound = orch
        .dispatch(OrchestrationCommand::ProjectDelete {
            command_id: CommandId::generate(),
            project_id: user_proj.clone(),
        })
        .await
        .unwrap();
    assert_eq!(del_bound.status, CommandReceiptStatus::Rejected);
    assert!(del_bound.error.as_deref().unwrap_or("").contains("Guard Topic"));

    // 4. Attaching lead thread to a topic is rejected.
    let attach_lead = orch
        .dispatch(OrchestrationCommand::TopicAttachThread {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            thread_id: lead_thread_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(attach_lead.status, CommandReceiptStatus::Rejected);

    // 5. SQLite triggers enforce DB-level invariants directly.
    {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        let fk_violations: Vec<String> = conn
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(fk_violations.is_empty());

        let del_active_topic = conn.execute("DELETE FROM topics WHERE id = ?1", [topic_id.as_str()]);
        assert!(del_active_topic.is_err());

        let attach_lead_sql = conn.execute(
            "UPDATE threads SET attached_topic_id = ?1 WHERE id = ?2",
            rusqlite::params![topic_id.as_str(), lead_thread_id.as_str()],
        );
        assert!(attach_lead_sql.is_err());
    }

    // 8. After unlinking user project, ProjectDelete succeeds.
    let unlink = orch
        .dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: user_proj.clone(),
        })
        .await
        .unwrap();
    assert_eq!(unlink.status, CommandReceiptStatus::Accepted);

    let del_after_unlink = orch
        .dispatch(OrchestrationCommand::ProjectDelete {
            command_id: CommandId::generate(),
            project_id: user_proj.clone(),
        })
        .await
        .unwrap();
    assert_eq!(del_after_unlink.status, CommandReceiptStatus::Accepted);

    // 9. TopicArchive sets status = archived.
    let archive = orch
        .dispatch(OrchestrationCommand::TopicArchive {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(archive.status, CommandReceiptStatus::Accepted);
    let archived = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(archived.status, TopicStatus::Archived);
    assert!(archived.archived_at.is_some());
}

#[tokio::test]
async fn topic_unlink_blocks_active_worker_and_ten_thousand_turn_hot_path_is_bounded() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_perf",
        "Perf Repo",
        &tmp.path().join("repo-perf").to_string_lossy(),
    )
    .await;

    let topic_id = TopicId::new("topic_perf");
    let lead_thread_id = ThreadId::new("thread_lead_perf");

    let create = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "perf-topic".to_owned(),
            title: "Perf Topic".to_owned(),
            brief_md: String::new(),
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
    assert_eq!(create.status, CommandReceiptStatus::Accepted);

    // Seed an active Worker delegated from Lead into user_proj.
    let worker_thread_id = ThreadId::new("thread_worker_active");
    let parent_run_id = RunId::new("run_lead_parent_1");
    let task_id = DelegatedTaskId::new("task_worker_1");
    let now = IsoDateTime::now();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    id: parent_run_id.clone(),
                    thread_id: lead_thread_id.clone(),
                    ordinal: 1,
                    status: RunStatus::Completed,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    parent_run_id: None,
                    delegated_task_id: None,
                    requested_at: now.clone(),
                    started_at: Some(now.clone()),
                    completed_at: Some(now.clone()),
                    error: None,
                    attachments: Vec::new(),
                    usage: None,
                    queue_order: None,
                    follows_thread_selection: false,
                    fresh_context: false,
                    output_schema: None,
                    structured_output: None,
                    delegation_grant: None,
                },
            )?;
            ProjectionStore::upsert_thread(
                tx,
                &ThreadShell {
                    id: worker_thread_id.clone(),
                    project_id: Some(user_proj.clone()),
                    title: "Active Worker".to_owned(),
                    created_by: Actor::Agent,
                    creation_source: CreationSource::Mcp,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    lineage: ThreadLineage {
                        parent_thread_id: Some(lead_thread_id.clone()),
                        relationship_to_parent: Some(cgear_contracts::ThreadRelationship::Subagent),
                        root_thread_id: lead_thread_id.clone(),
                        side_chat_context_thread_id: None,
                    },
                    forked_from_thread_id: None,
                    forked_from_run_id: None,
                    status: ThreadStatus::Running,
                    active_activity: None,
                    active_run_id: None,
                    latest_run_id: None,
                    active_provider_thread_id: None,
                    pending_request_count: 0,
                    item_count: 0,
                    last_error: None,
                    latest_message_preview: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    archived_at: None,
                    pinned_at: None,
                    settled_override: None,
                    settled_at: None,
                    unsettled_at: None,
                    snoozed_until: None,
                    last_visited_at: None,
                    last_activity_at: None,
                    unread_override: false,
                    tags: Vec::new(),
                    group: None,
                    workspace: None,
                    link_origin: None,
                    handoff: None,
                    goal: None,
                    side_chat: false,
                    queue_held: false,
                    limit_recovery: None,
                    issues: Vec::new(),
                    pull_requests: Vec::new(),
                    session_epoch: 1,
                    attached_topic_id: None,
                    context_policy: ThreadContextPolicy::Normal,
                },
            )?;
            ProjectionStore::upsert_delegated_task(
                tx,
                &DelegatedTaskRecord {
                    task_id: task_id.clone(),
                    parent_thread_id: lead_thread_id.clone(),
                    parent_run_id: parent_run_id.clone(),
                    child_thread_id: worker_thread_id.clone(),
                    child_run_id: None,
                    title: "Worker Task".to_owned(),
                    role: None,
                    model_selection: test_model(),
                    runtime_mode: RuntimeMode::FullAccess,
                    interaction_mode: InteractionMode::Default,
                    work_state: DelegatedTaskWorkState::Working,
                    status: RunStatus::Running,
                    summary: None,
                    has_pending_question: false,
                    has_pending_approval: false,
                    client_request_id: None,
                    wake_policy: DelegatedWakePolicy::OnComplete,
                    observed_by_parent_run_id: None,
                    notification_disposed_at: None,
                    acceptance: None,
                    review_target: None,
                    completion_delivery: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    completed_at: None,
                    preset: None,
                },
            )?;
            Ok(())
        })
        .unwrap();
    }

    // Unlink MUST be rejected while Worker is active.
    let blocked_unlink = orch
        .dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: user_proj.clone(),
        })
        .await
        .unwrap();
    assert_eq!(blocked_unlink.status, CommandReceiptStatus::Rejected);

    // Mark worker completed & idle, then unlink succeeds.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            tx.execute(
                "UPDATE delegated_tasks SET status = 'completed', work_state = 'completed' WHERE task_id = ?1",
                [task_id.as_str()],
            )?;
            tx.execute(
                "UPDATE threads SET status = 'idle' WHERE id = ?1",
                [worker_thread_id.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }
    let ok_unlink = orch
        .dispatch(OrchestrationCommand::TopicUnlinkProject {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            project_id: user_proj.clone(),
        })
        .await
        .unwrap();
    assert_eq!(ok_unlink.status, CommandReceiptStatus::Accepted);

    // Session epoch isolation: epoch-1 session is hidden once threads.session_epoch advances to 2.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            ProjectionStore::upsert_provider_session(
                tx,
                &ProviderSessionRecord {
                    session_id: SessionId::new("sess_epoch_1"),
                    thread_id: lead_thread_id.clone(),
                    session_epoch: 1,
                    provider_instance_id: ProviderInstanceId::new("pi"),
                    driver: ProviderDriverKind::Pi,
                    native_thread_id: Some("native_1".to_owned()),
                    status: "stopped".to_owned(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    model_selection: Some(test_model()),
                    cwd: None,
                    lead_gating: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    closed_at: Some(now.clone()),
                },
            )?;
            assert!(
                ProjectionStore::get_latest_provider_session(tx, &lead_thread_id)?
                    .is_some_and(|s| s.session_epoch == 1)
            );
            tx.execute(
                "UPDATE threads SET session_epoch = 2 WHERE id = ?1",
                [lead_thread_id.as_str()],
            )?;
            assert!(ProjectionStore::get_latest_provider_session(tx, &lead_thread_id)?.is_none());
            Ok(())
        })
        .unwrap();
    }

    // 10,000-turn Topic bounded hot-path benchmark.
    {
        let mut db = orch.db().lock().unwrap();
        let model_json = serde_json::to_string(&test_model()).unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let mut run_stmt = tx.prepare(
                "INSERT INTO runs (
                    id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    requested_at, started_at, completed_at, follows_thread_selection, fresh_context
                 ) VALUES (?1, ?2, ?3, 'completed', 'pi', ?4, 'approval-required', 'default', 'user', 'client', ?5, ?5, ?5, 0, 0)",
            )?;
            let mut item_stmt = tx.prepare(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, 'user_message', ?5, ?6, ?6)",
            )?;
            for i in 2..=10_001i64 {
                let rid = format!("run_bulk_{i}");
                let iid = format!("item_bulk_{i}");
                run_stmt.execute(rusqlite::params![
                    rid,
                    lead_thread_id.as_str(),
                    i,
                    model_json,
                    now.as_str(),
                ])?;
                let payload = serde_json::to_string(&TurnItem::UserMessage {
                    id: TurnItemId::new(&iid),
                    thread_id: lead_thread_id.clone(),
                    run_id: Some(RunId::new(&rid)),
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    sender_thread_id: None,
                    notification: None,
                    text: format!("Turn {i}"),
                    attachments: Vec::new(),
                    created_at: now.clone(),
                })?;
                item_stmt.execute(rusqlite::params![
                    iid,
                    lead_thread_id.as_str(),
                    rid,
                    i,
                    payload,
                    now.as_str(),
                ])?;
            }
            Ok(())
        })
        .unwrap();
    }

    let t0 = Instant::now();
    let (detail, has_prior, has_imports) = {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        let detail = ProjectionStore::get_thread_detail(conn, &lead_thread_id)
            .unwrap()
            .unwrap();
        let has_prior = ProjectionStore::has_prior_completed_started_run(
            conn,
            &lead_thread_id,
            &RunId::new("run_new"),
        )
        .unwrap();
        let has_imports =
            ProjectionStore::has_pending_import_items(conn, &lead_thread_id).unwrap();
        (detail, has_prior, has_imports)
    };
    let elapsed = t0.elapsed();

    assert_eq!(detail.runs.len(), INITIAL_THREAD_RUN_LIMIT);
    assert_eq!(detail.runs.last().unwrap().ordinal, 10_001);
    assert!(!has_prior);
    assert!(!has_imports);
    assert!(
        elapsed.as_millis() < 250,
        "10,000-turn hot-path read should stay bounded, took {:?}",
        elapsed
    );
}

#[tokio::test]
async fn topic_runtime_cwd_exclusivity_bypass_guards_and_memory_shell_sync() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_sec_user",
        "Sec Repo",
        &tmp.path().join("repo-sec").to_string_lossy(),
    )
    .await;

    // 1. Path traversal / illegal TopicId rejected.
    for bad_id in ["../escape", "a/b", "a\\b", "   "] {
        let res = orch
            .dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id: TopicId::new(bad_id),
                slug: "bad-id-slug".to_owned(),
                title: "Bad ID".to_owned(),
                brief_md: String::new(),
                lead_thread_id: ThreadId::generate(),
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
        assert_eq!(res.status, CommandReceiptStatus::Rejected, "bad_id={bad_id}");
    }

    // 2. Two Topics get distinct physical runtime cwd directories and insert zero project rows.
    let t1_id = TopicId::new("topic_iso_1");
    let t1_lead = ThreadId::new("thread_lead_iso_1");
    let r1 = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: t1_id.clone(),
            slug: "iso-1".to_owned(),
            title: "Iso 1".to_owned(),
            brief_md: String::new(),
            lead_thread_id: t1_lead.clone(),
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
    assert_eq!(r1.status, CommandReceiptStatus::Accepted);

    let t2_id = TopicId::new("topic_iso_2");
    let r2 = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: t2_id.clone(),
            slug: "iso-2".to_owned(),
            title: "Iso 2".to_owned(),
            brief_md: String::new(),
            lead_thread_id: ThreadId::new("thread_lead_iso_2"),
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
    assert_eq!(r2.status, CommandReceiptStatus::Accepted);

    // TopicCreate allocates distinct runtime cwd dirs without inserting pseudo-project rows.
    let s1_runtime_cwd = orch.topic_runtime_cwd(&t1_id).to_string_lossy().into_owned();
    let s2_runtime_cwd = orch.topic_runtime_cwd(&t2_id).to_string_lossy().into_owned();
    assert_ne!(s1_runtime_cwd, s2_runtime_cwd);
    let s1_root = s1_runtime_cwd.clone();

    // 3. Overlapping ProjectCreate on runtime cwd (exact, trailing space, dotdot) is rejected.
    let dup_scratch_proj = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::generate(),
            title: "Re-registered Runtime Cwd".to_owned(),
            workspace_root: s1_root.clone(),
            default_model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(dup_scratch_proj.status, CommandReceiptStatus::Rejected);

    let trailing_space_proj = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::generate(),
            title: "Trailing Space Runtime Cwd".to_owned(),
            workspace_root: format!("{s1_root}   "),
            default_model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(trailing_space_proj.status, CommandReceiptStatus::Rejected);

    let dotdot_nonexistent = format!("{s1_root}/nonexistent-dir/..");
    let dotdot_proj = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::generate(),
            title: "DotDot Runtime Cwd".to_owned(),
            workspace_root: dotdot_nonexistent,
            default_model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(dotdot_proj.status, CommandReceiptStatus::Rejected);

    // ThreadFork on Lead Thread is rejected.
    let bad_fork = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: t1_lead.clone(),
            new_thread_id: ThreadId::generate(),
            up_to_run_id: None,
            title: Some("Sneaky Fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .unwrap();
    assert_eq!(bad_fork.status, CommandReceiptStatus::Rejected);
    assert!(
        bad_fork
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("cannot fork topic lead thread"),
        "unexpected error: {:?}",
        bad_fork.error
    );

    // DelegatedTaskCreate reusing an existing Lead Thread ID as child_thread_id is rejected.
    let parent_tid = ThreadId::new("thread_normal_parent");
    let p_create = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: parent_tid.clone(),
            project_id: Some(user_proj.clone()),
            title: "Normal Parent".to_owned(),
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
    assert_eq!(p_create.status, CommandReceiptStatus::Accepted);
    let parent_run = RunId::generate();
    let p_msg = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: parent_tid.clone(),
            run_id: parent_run.clone(),
            text: "start".to_owned(),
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
    assert_eq!(p_msg.status, CommandReceiptStatus::Accepted);
    let hijack_lead = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: parent_tid.clone(),
            parent_run_id: parent_run,
            child_thread_id: t1_lead.clone(),
            child_run_id: RunId::generate(),
            title: "Hijack Lead".to_owned(),
            task: "overwrite".to_owned(),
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
    assert_eq!(hijack_lead.status, CommandReceiptStatus::Rejected);

    // A user project enclosing the server-internal `topic-cwd` root is rejected.
    let (orch_overlap, tmp_overlap) = setup_orchestrator();
    let covering_root = tmp_overlap.path().to_string_lossy().into_owned();
    let covering_res = orch_overlap
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: ProjectId::new("proj_cover_all"),
            title: "Covering".to_owned(),
            workspace_root: covering_root,
            default_model_selection: None,
        })
        .await
        .unwrap();
    assert_eq!(covering_res.status, CommandReceiptStatus::Rejected);

    // Sibling user project outside `topic-cwd` is accepted and TopicCreate inserts zero projects.
    let sibling_root = tmp_overlap.path().join("repo-sibling").to_string_lossy().into_owned();
    create_user_project(&orch_overlap, "proj_sibling", "Sibling", &sibling_root).await;
    let overlap_topic = orch_overlap
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: TopicId::new("topic_overlapped"),
            slug: "overlapped".to_owned(),
            title: "Overlapped".to_owned(),
            brief_md: String::new(),
            lead_thread_id: ThreadId::generate(),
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
    assert_eq!(overlap_topic.status, CommandReceiptStatus::Accepted);
    let overlap_proj_count: i64 = orch_overlap
        .db()
        .lock()
        .unwrap()
        .connection()
        .query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
        .unwrap();
    assert_eq!(overlap_proj_count, 1);

    // 5. offer_handoff on Topic Lead is rejected (cannot strand Topic with Released Lead).
    let lead_handoff = orch
        .offer_handoff(
            &t1_lead,
            cgear_contracts::ThreadHandoffMode::ConversationOnly,
            cgear_contracts::EnvironmentId::new("env_remote"),
            None,
            None,
        )
        .await;
    assert!(lead_handoff.is_err(), "offer_handoff on topic lead must fail");

    // 6. Delegated worker of Topic 1 cannot be attached to Topic 2 (prevents dual Topic membership).
    let lead1_run = RunId::generate();
    let l1_msg = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: t1_lead.clone(),
            run_id: lead1_run.clone(),
            text: "delegate".to_owned(),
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
    assert_eq!(l1_msg.status, CommandReceiptStatus::Accepted);
    let worker_tid = ThreadId::new("thread_t1_worker_attach_guard");
    let w_create = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: t1_lead.clone(),
            parent_run_id: lead1_run,
            child_thread_id: worker_tid.clone(),
            child_run_id: RunId::generate(),
            title: "T1 Worker".to_owned(),
            task: "work".to_owned(),
            role: None,
            model_selection: test_model(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(cgear_contracts::WorkspaceMode::Shared),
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
    assert_eq!(w_create.status, CommandReceiptStatus::Accepted);
    // Cross-project Topic delegation must resolve to the bound user project and never leak runtime cwd path.
    let worker_shell = orch.get_thread_shell(&worker_tid).unwrap().unwrap();
    assert_eq!(worker_shell.project_id.as_ref(), Some(&user_proj));
    let cwd_root_str = orch
        .effective_topic_cwd_root()
        .to_string_lossy()
        .to_string();
    assert!(
        worker_shell
            .workspace
            .as_ref()
            .is_none_or(|ws| !ws.root_path.contains(&cwd_root_str)),
        "topic runtime cwd must not leak into worker workspace: {:?}",
        worker_shell.workspace
    );
    let dual_attach = orch
        .dispatch(OrchestrationCommand::TopicAttachThread {
            command_id: CommandId::generate(),
            topic_id: t2_id.clone(),
            thread_id: worker_tid,
        })
        .await
        .unwrap();
    assert_eq!(dual_attach.status, CommandReceiptStatus::Rejected);

    // 4. Memory change updates ShellStream live push, incremental replay, and cold snapshot consistently.
    let mut live_sub = orch.subscribe_shell(None).unwrap();
    let snap_before = live_sub.recv().await.unwrap();
    let seq_before = match snap_before {
        ShellStreamMessage::Snapshot { seq, .. } => seq,
        other => panic!("expected snapshot, got {other:?}"),
    };
    let _ = live_sub.recv().await.unwrap(); // Synchronized

    let mem_res = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: t1_id.clone(),
            slug: "sync-check".to_owned(),
            kind: TopicMemoryKind::Fact,
            content: "ShellStream must receive updated revision".to_owned(),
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
    assert_eq!(mem_res.status, CommandReceiptStatus::Accepted);

    let live_msg = live_sub.recv().await.unwrap();
    let live_rev = match live_msg {
        ShellStreamMessage::TopicUpserted { topic, .. } => {
            assert_eq!(topic.id, t1_id);
            topic.revision
        }
        other => panic!("expected TopicUpserted on live shell stream, got {other:?}"),
    };
    assert_eq!(live_rev, 2);

    // Incremental replay from seq_before also delivers TopicUpserted with revision 2.
    let mut replay_sub = orch.subscribe_shell(Some(seq_before as i64)).unwrap();
    let replay_msg = replay_sub.recv().await.unwrap();
    match replay_msg {
        ShellStreamMessage::TopicUpserted { topic, .. } => {
            assert_eq!(topic.id, t1_id);
            assert_eq!(topic.revision, 2);
        }
        other => panic!("expected TopicUpserted on replay, got {other:?}"),
    }

    // Cold snapshot matches revision 2.
    let cold_snap = orch.get_shell_snapshot().unwrap();
    let cold_topic = cold_snap.topics.iter().find(|t| t.id == t1_id).unwrap();
    assert_eq!(cold_topic.revision, 2);
}

#[tokio::test]
async fn outbox_indexed_fork_check_and_bounded_detail_retain_active_runs() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_bench2",
        "Bench2 Repo",
        &tmp.path().join("repo-bench2").to_string_lossy(),
    )
    .await;

    let src_thread = ThreadId::new("thread_bench_src");
    let fork_thread = ThreadId::new("thread_bench_fork");
    let now = IsoDateTime::now();
    let model_json = serde_json::to_string(&test_model()).unwrap();
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            for tid in [&src_thread, &fork_thread] {
                ProjectionStore::upsert_thread(
                    tx,
                    &ThreadShell {
                        id: tid.clone(),
                        project_id: Some(user_proj.clone()),
                        title: tid.to_string(),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        model_selection: test_model(),
                        runtime_mode: RuntimeMode::FullAccess,
                        interaction_mode: InteractionMode::Default,
                        lineage: ThreadLineage::root(tid.clone()),
                        forked_from_thread_id: None,
                        forked_from_run_id: None,
                        status: ThreadStatus::Idle,
                        active_activity: None,
                        active_run_id: None,
                        latest_run_id: None,
                        active_provider_thread_id: None,
                        pending_request_count: 0,
                        item_count: 0,
                        last_error: None,
                        latest_message_preview: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        archived_at: None,
                        pinned_at: None,
                        settled_override: None,
                        settled_at: None,
                        unsettled_at: None,
                        snoozed_until: None,
                        last_visited_at: None,
                        last_activity_at: None,
                        unread_override: false,
                        tags: Vec::new(),
                        group: None,
                        workspace: None,
                        link_origin: None,
                        handoff: None,
                        goal: None,
                        side_chat: false,
                        queue_held: false,
                        limit_recovery: None,
                        issues: Vec::new(),
                        pull_requests: Vec::new(),
                        session_epoch: 1,
                        attached_topic_id: None,
                        context_policy: ThreadContextPolicy::Normal,
                    },
                )?;
            }

            // Seed 1 older queued run (ordinal 1) + 5,000 completed runs on fork_thread,
            // plus 5,000 succeeded startTurn outbox rows on src_thread, 400 checkpoints, and 400 delegated tasks.
            let mut run_stmt = tx.prepare(
                "INSERT INTO runs (
                    id, thread_id, ordinal, status, provider_instance_id, model_selection_json,
                    runtime_mode, interaction_mode, created_by, creation_source,
                    requested_at, started_at, completed_at, follows_thread_selection, fresh_context
                 ) VALUES (?1, ?2, ?3, ?4, 'pi', ?5, 'full-access', 'default', 'user', 'client', ?6, ?6, ?6, 0, 0)",
            )?;
            let mut outbox_stmt = tx.prepare(
                "INSERT INTO effect_outbox (
                    effect_id, command_id, thread_id, lane, effect_type, payload_json, status,
                    attempt_count, available_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'turnStart', 'startTurn', ?4, 'succeeded', 1, ?5, ?5, ?5)",
            )?;
            let mut cp_stmt = tx.prepare(
                "INSERT INTO checkpoints (id, thread_id, run_id, git_ref, tree_sha, status, created_at)
                 VALUES (?1, ?2, ?3, 'refs/cgear/cp', 'deadbeef', 'captured', ?4)",
            )?;
            let mut task_stmt = tx.prepare(
                "INSERT INTO delegated_tasks (
                    task_id, parent_thread_id, parent_run_id, child_thread_id, title,
                    model_selection_json, runtime_mode, interaction_mode, work_state, status,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, 'Completed worker', ?5, 'full-access', 'default', 'completed', 'completed', ?6, ?6)",
            )?;

            run_stmt.execute(rusqlite::params![
                "run_fork_queued_1",
                fork_thread.as_str(),
                1i64,
                "queued",
                model_json,
                now.as_str(),
            ])?;
            for i in 2..=5_001i64 {
                let frid = format!("run_fork_{i}");
                run_stmt.execute(rusqlite::params![
                    frid,
                    fork_thread.as_str(),
                    i,
                    "completed",
                    model_json,
                    now.as_str(),
                ])?;
                let srid = format!("run_src_{i}");
                outbox_stmt.execute(rusqlite::params![
                    format!("eff_src_{i}"),
                    format!("cmd_src_{i}"),
                    src_thread.as_str(),
                    format!("{{\"type\":\"startTurn\",\"threadId\":\"thread_bench_src\",\"runId\":\"{srid}\",\"prompt\":\"x\"}}"),
                    now.as_str(),
                ])?;
                if i <= 401 {
                    cp_stmt.execute(rusqlite::params![
                        format!("cp_{i}"),
                        fork_thread.as_str(),
                        frid,
                        now.as_str(),
                    ])?;
                    task_stmt.execute(rusqlite::params![
                        format!("task_done_{i}"),
                        fork_thread.as_str(),
                        frid,
                        src_thread.as_str(),
                        model_json,
                        now.as_str(),
                    ])?;
                }
            }
            // Insert a historical compaction note at ordinal 100 that was already consumed by run_fork_5001 (ordinal 5001).
            let compact_payload = serde_json::to_string(&TurnItem::SystemNote {
                id: TurnItemId::new("item_compact_old"),
                thread_id: fork_thread.clone(),
                run_id: None,
                level: cgear_contracts::SystemNoteLevel::Info,
                message: format!("{}old summary", cgear_core::COMPACTION_NOTE_PREFIX),
                created_at: now.clone(),
            })?;
            tx.execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES ('item_compact_old', ?1, NULL, 100, 100, 'system_note', ?2, ?3, ?3)",
                rusqlite::params![fork_thread.as_str(), compact_payload, now.as_str()],
            )?;
            let later_item_payload = serde_json::to_string(&TurnItem::UserMessage {
                id: TurnItemId::new("item_after_compact"),
                thread_id: fork_thread.clone(),
                run_id: Some(RunId::new("run_fork_5001")),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                sender_thread_id: None,
                notification: None,
                text: "after compact".to_owned(),
                attachments: Vec::new(),
                created_at: now.clone(),
            })?;
            tx.execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES ('item_after_compact', ?1, 'run_fork_5001', 5001, 5001, 'user_message', ?2, ?3, ?3)",
                rusqlite::params![fork_thread.as_str(), later_item_payload, now.as_str()],
            )?;
            outbox_stmt.execute(rusqlite::params![
                "eff_fork_5001",
                "cmd_fork_5001",
                fork_thread.as_str(),
                "{\"type\":\"startTurn\",\"threadId\":\"thread_bench_fork\",\"runId\":\"run_fork_5001\",\"prompt\":\"after compact\"}",
                now.as_str(),
            ])?;
            Ok(())
        })
        .unwrap();
    }

    let t0 = Instant::now();
    let (has_prior, has_compaction, detail) = {
        let db = orch.db().lock().unwrap();
        let conn = db.connection();
        let has_prior = ProjectionStore::has_prior_completed_started_run(
            conn,
            &fork_thread,
            &RunId::new("run_fork_5001"),
        )
        .unwrap();
        let has_compaction = ProjectionStore::has_unconsumed_system_note_with_prefix(
            conn,
            &fork_thread,
            cgear_core::COMPACTION_NOTE_PREFIX,
            &RunId::new("run_new"),
        )
        .unwrap();
        let detail = ProjectionStore::get_thread_detail(conn, &fork_thread)
            .unwrap()
            .unwrap();
        (has_prior, has_compaction, detail)
    };
    let elapsed = t0.elapsed();

    assert!(!has_prior);
    assert!(!has_compaction, "consumed historical compaction note must not trigger full-history scan");
    // Bounded runs + older queued run retained!
    assert_eq!(detail.runs.len(), INITIAL_THREAD_RUN_LIMIT + 1);
    assert_eq!(detail.runs[0].id.as_str(), "run_fork_queued_1");
    assert_eq!(detail.checkpoints.len(), INITIAL_THREAD_RUN_LIMIT);
    assert_eq!(detail.delegated_tasks.len(), INITIAL_THREAD_RUN_LIMIT);

    // Unconsumed compaction note MUST still be detected even after 25 unrelated system notes.
    {
        let mut db = orch.db().lock().unwrap();
        db.transaction(|tx| -> anyhow::Result<()> {
            let new_compact = serde_json::to_string(&TurnItem::SystemNote {
                id: TurnItemId::new("item_compact_unconsumed"),
                thread_id: fork_thread.clone(),
                run_id: None,
                level: cgear_contracts::SystemNoteLevel::Info,
                message: format!("{}fresh summary", cgear_core::COMPACTION_NOTE_PREFIX),
                created_at: now.clone(),
            })?;
            tx.execute(
                "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                 VALUES ('item_compact_unconsumed', ?1, NULL, 6000, 6000, 'system_note', ?2, ?3, ?3)",
                rusqlite::params![fork_thread.as_str(), new_compact, now.as_str()],
            )?;
            for k in 1..=25i64 {
                let goal_note = serde_json::to_string(&TurnItem::SystemNote {
                    id: TurnItemId::new(format!("item_goal_{k}")),
                    thread_id: fork_thread.clone(),
                    run_id: None,
                    level: cgear_contracts::SystemNoteLevel::Info,
                    message: format!("Goal status check #{k}"),
                    created_at: now.clone(),
                })?;
                tx.execute(
                    "INSERT INTO turn_items (id, thread_id, run_id, ordinal, history_seq, item_type, payload_json, created_at, updated_at)
                     VALUES (?1, ?2, NULL, ?3, ?3, 'system_note', ?4, ?5, ?5)",
                    rusqlite::params![
                        format!("item_goal_{k}"),
                        fork_thread.as_str(),
                        6000 + k,
                        goal_note,
                        now.as_str(),
                    ],
                )?;
            }
            assert!(ProjectionStore::has_unconsumed_system_note_with_prefix(
                tx,
                &fork_thread,
                cgear_core::COMPACTION_NOTE_PREFIX,
                &RunId::new("run_next"),
            )?);

            // Prove SQLite's query planner actually selects the exact partial/expression indexes.
            let plan_compact: Vec<String> = tx
                .prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT ordinal FROM turn_items
                     WHERE thread_id = ?1
                       AND item_type = 'system_note'
                       AND substr(json_extract(payload_json, '$.message'), 1, 17) = 'Context compacted'
                     ORDER BY ordinal DESC LIMIT 1",
                )?
                .query_map([fork_thread.as_str()], |row| row.get::<_, String>(3))?
                .collect::<Result<_, _>>()?;
            assert!(
                plan_compact.iter().any(|line| line.contains("idx_turn_items_compaction_note")),
                "expected idx_turn_items_compaction_note in query plan, got {plan_compact:?}"
            );

            let plan_merge: Vec<String> = tx
                .prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT ordinal FROM turn_items
                     WHERE thread_id = ?1
                       AND item_type = 'system_note'
                       AND substr(json_extract(payload_json, '$.message'), 1, 12) = 'Merged fork '
                     ORDER BY ordinal DESC LIMIT 1",
                )?
                .query_map([fork_thread.as_str()], |row| row.get::<_, String>(3))?
                .collect::<Result<_, _>>()?;
            assert!(
                plan_merge.iter().any(|line| line.contains("idx_turn_items_merge_fork_note")),
                "expected idx_turn_items_merge_fork_note in query plan, got {plan_merge:?}"
            );

            let plan_outbox: Vec<String> = tx
                .prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT 1 FROM effect_outbox e
                     WHERE e.thread_id = ?1
                       AND e.effect_type = 'startTurn'
                       AND e.status = 'succeeded'
                       AND json_extract(e.payload_json, '$.runId') = 'run_fork_5001'
                     LIMIT 1",
                )?
                .query_map([fork_thread.as_str()], |row| row.get::<_, String>(3))?
                .collect::<Result<_, _>>()?;
            assert!(
                plan_outbox.iter().any(|line| line.contains("idx_effect_outbox_start_turn_run")),
                "expected idx_effect_outbox_start_turn_run in query plan, got {plan_outbox:?}"
            );
            Ok(())
        })
        .unwrap();
    }
    assert!(
        elapsed.as_millis() < 150,
        "outbox-indexed fork check + bounded detail took {:?}",
        elapsed
    );
}

#[tokio::test]
async fn topic_create_rejects_mismatched_lead_provider_and_model_selection() {
    let (orch, _tmp) = setup_orchestrator();
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: TopicId::new("topic_mismatch"),
            slug: "mismatch-topic".to_owned(),
            title: "Mismatch Topic".to_owned(),
            brief_md: "Should be rejected cleanly.".to_owned(),
            lead_thread_id: ThreadId::new("thread_lead_mismatch"),
            provider_instance_id: ProviderInstanceId::new("codex"),
            model_selection: test_model(), // instance_id = "pi"
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: Vec::new(),
        })
        .await
        .expect("dispatch topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
    assert!(
        receipt
            .error
            .as_deref()
            .unwrap_or("")
            .contains("does not match model selection instance"),
        "unexpected error: {:?}",
        receipt.error
    );
}

#[tokio::test]
async fn topic_lead_mode_defaults_to_read_only_and_toggles_with_optimistic_locking() {
    let (orch, tmp) = setup_orchestrator();
    let user_proj = create_user_project(
        &orch,
        "proj_user_mode_toggle",
        "User Repo",
        &tmp.path().join("repo-1").to_string_lossy(),
    )
    .await;

    let topic_id = TopicId::new("topic_mode_toggle");
    let lead_thread_id = ThreadId::new("thread_lead_mode_toggle");

    // Deserializing TopicCreate without leadMode MUST default to ReadOnly.
    let create_json = serde_json::json!({
        "type": "topicCreate",
        "commandId": CommandId::generate(),
        "topicId": topic_id,
        "slug": "mode-toggle",
        "title": "Mode Toggle Topic",
        "leadThreadId": lead_thread_id,
        "providerInstanceId": "pi",
        "modelSelection": test_model(),
        "projects": [{ "projectId": user_proj, "isPrimary": true, "note": "" }]
    });
    let create_cmd: OrchestrationCommand =
        serde_json::from_value(create_json).expect("deserialize topicCreate without leadMode");
    let receipt = orch.dispatch(create_cmd).await.expect("dispatch create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let initial = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(initial.lead_mode, TopicLeadMode::ReadOnly);
    let initial_json = serde_json::to_value(&initial).unwrap();
    assert_eq!(initial_json["leadMode"], "read_only");

    // Switch ReadOnly -> Full with expectedRevision.
    let to_full = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(initial.revision),
            title: None,
            lead_mode: Some(TopicLeadMode::Full),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(to_full.status, CommandReceiptStatus::Accepted);

    let full_topic = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(full_topic.lead_mode, TopicLeadMode::Full);
    assert_eq!(full_topic.revision, initial.revision + 1);
    assert_eq!(serde_json::to_value(&full_topic).unwrap()["leadMode"], "full");

    // Stale expectedRevision is rejected.
    let stale = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(initial.revision),
            title: None,
            lead_mode: Some(TopicLeadMode::ReadOnly),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(stale.status, CommandReceiptStatus::Rejected);

    // Switch Full -> ReadOnly with current revision succeeds and persists.
    let to_ro = orch
        .dispatch(OrchestrationCommand::TopicUpdate {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            expected_revision: Some(full_topic.revision),
            title: None,
            lead_mode: Some(TopicLeadMode::ReadOnly),
            strict_enforcement: None,
            worker_runtime_ceiling: None,
            auto_dream_enabled: None,
            automation_paused: None,
            max_auto_turns_per_human_turn: None,
            default_model_selection: None,
            clear_default_model: false,
            status: None,
        })
        .await
        .unwrap();
    assert_eq!(to_ro.status, CommandReceiptStatus::Accepted);
    let ro_topic = orch.get_topic_shell(&topic_id).unwrap().unwrap();
    assert_eq!(ro_topic.lead_mode, TopicLeadMode::ReadOnly);
    assert_eq!(ro_topic.revision, full_topic.revision + 1);
}

#[tokio::test]
async fn topic_lead_allows_side_chat_without_and_with_bound_project_and_rejects_full_fork() {
    let (orch, tmp) = setup_orchestrator();
    let repo_dir = tmp.path().join("bound-repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    let bound_project = create_user_project(
        &orch,
        "proj_side_chat_topic",
        "Bound Repo",
        repo_dir.to_str().unwrap(),
    )
    .await;

    // 1. Topic Lead WITHOUT any bound project.
    let unbound_topic_id = TopicId::new("topic_side_chat_unbound");
    let unbound_lead_id = ThreadId::new("thread_side_chat_unbound_lead");
    let create_unbound = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: unbound_topic_id.clone(),
            slug: "side-chat-unbound".to_owned(),
            title: "Unbound Topic".to_owned(),
            brief_md: "No bound projects".to_owned(),
            lead_thread_id: unbound_lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(create_unbound.status, CommandReceiptStatus::Accepted);

    // Full fork (side_chat: false) stays rejected.
    let full_fork = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: unbound_lead_id.clone(),
            new_thread_id: ThreadId::generate(),
            up_to_run_id: None,
            title: Some("Full Fork".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .unwrap();
    assert_eq!(full_fork.status, CommandReceiptStatus::Rejected);
    assert!(
        full_fork
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("cannot fork topic lead thread"),
        "unexpected error: {:?}",
        full_fork.error
    );

    // Side chat on unbound Topic Lead succeeds.
    let unbound_side_id = ThreadId::new("thread_side_chat_unbound_side");
    let unbound_side_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: unbound_lead_id.clone(),
            new_thread_id: unbound_side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .unwrap();
    assert_eq!(
        unbound_side_receipt.status,
        CommandReceiptStatus::Accepted,
        "error: {:?}",
        unbound_side_receipt.error
    );
    let unbound_side = orch
        .get_thread_shell(&unbound_side_id)
        .unwrap()
        .expect("unbound side chat shell");
    assert!(unbound_side.side_chat);
    assert_eq!(unbound_side.project_id, None);
    assert_eq!(unbound_side.attached_topic_id, None);
    assert_eq!(
        unbound_side.lineage.parent_thread_id.as_ref(),
        Some(&unbound_lead_id)
    );
    assert_eq!(
        unbound_side.lineage.relationship_to_parent,
        Some(cgear_contracts::ThreadRelationship::Fork)
    );
    assert_eq!(
        orch.list_delegated_tasks(&unbound_lead_id).unwrap().len(),
        0,
        "side chat must not show up as a delegated worker"
    );

    // Sending a message in the unbound Topic Lead's side chat must NOT be rejected
    // as an unbound Topic Worker run or attach a Topic delegation_grant.
    let unbound_side_run = RunId::generate();
    let send_unbound = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: unbound_side_id.clone(),
            run_id: unbound_side_run.clone(),
            text: "Quick side question".to_owned(),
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
    assert_eq!(
        send_unbound.status,
        CommandReceiptStatus::Accepted,
        "error: {:?}",
        send_unbound.error
    );
    let stored_run = {
        let db = orch.db().lock().unwrap();
        ProjectionStore::get_run(db.connection(), &unbound_side_run)
            .unwrap()
            .expect("side chat run")
    };
    assert!(
        stored_run.delegation_grant.is_none(),
        "side chat run must not carry a topic delegation grant"
    );

    // Deleting the side chat is allowed even though its parent is a Topic Lead.
    let del_unbound = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: unbound_side_id.clone(),
            only_if_unused: false,
        })
        .await
        .unwrap();
    assert_eq!(del_unbound.status, CommandReceiptStatus::Accepted);

    // 2. Topic Lead WITH a bound project.
    let bound_topic_id = TopicId::new("topic_side_chat_bound");
    let bound_lead_id = ThreadId::new("thread_side_chat_bound_lead");
    let create_bound = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: bound_topic_id.clone(),
            slug: "side-chat-bound".to_owned(),
            title: "Bound Topic".to_owned(),
            brief_md: "Has a bound project".to_owned(),
            lead_thread_id: bound_lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: None,
            max_auto_turns_per_human_turn: None,
            projects: vec![TopicProjectLinkInput {
                project_id: bound_project.clone(),
                is_primary: true,
                note: "Primary repo".to_owned(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(create_bound.status, CommandReceiptStatus::Accepted);

    let bound_side_id = ThreadId::new("thread_side_chat_bound_side");
    let bound_side_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: bound_lead_id.clone(),
            new_thread_id: bound_side_id.clone(),
            up_to_run_id: None,
            title: Some("Side chat".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: true,
        })
        .await
        .unwrap();
    assert_eq!(
        bound_side_receipt.status,
        CommandReceiptStatus::Accepted,
        "error: {:?}",
        bound_side_receipt.error
    );
    let bound_side = orch
        .get_thread_shell(&bound_side_id)
        .unwrap()
        .expect("bound side chat shell");
    assert!(bound_side.side_chat);
    assert_eq!(bound_side.attached_topic_id, None);
    assert_eq!(
        bound_side.lineage.parent_thread_id.as_ref(),
        Some(&bound_lead_id)
    );
    assert_eq!(
        orch.list_delegated_tasks(&bound_lead_id).unwrap().len(),
        0,
        "side chat must not show up as a delegated worker"
    );

    // Also verify plan_thread_fork directly when source has project_id: Some(...) vs None.
    let mut lead_with_project = orch
        .get_thread_shell(&bound_lead_id)
        .unwrap()
        .expect("lead shell");
    lead_with_project.project_id = Some(bound_project.clone());
    let plan = cgear_core::plan_thread_fork(cgear_core::ThreadForkPlanInput {
        source: &lead_with_project,
        source_runs: &[],
        source_items: &[],
        project_workspace_root: None,
        new_thread_id: ThreadId::generate(),
        up_to_run_id: None,
        title: Some("Side chat".to_owned()),
        workspace_mode: None,
        prepared_workspace: None,
        side_chat: true,
        is_delegated_child: false,
        max_runtime_mode: RuntimeMode::FullAccess,
        link_origin: None,
        now: IsoDateTime::now(),
    })
    .expect("plan side chat for lead with project_id");
    assert!(plan.target_thread.side_chat);
    assert_eq!(plan.target_thread.project_id, Some(bound_project));
    assert_eq!(plan.target_thread.attached_topic_id, None);
    assert!(plan.cloned_runs.is_empty());
    assert!(plan.cloned_items.is_empty());
}
