use cgear_contracts::{
    Actor, CommandId, CommandReceiptStatus, CreationSource, DelegatedTaskId, InteractionMode,
    IsoDateTime, LeadEnforcementLevel, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, ShellStreamMessage, ThreadContextPolicy, ThreadId,
    TopicId, TopicLeadMode, TopicMemoryAuthor, TopicMemoryCandidateId, TopicMemoryCandidateStatus,
    TopicMemoryHistoryAction, TopicMemoryKind, TopicProjectLinkInput, TurnItem, TurnItemId,
};
use cgear_core::topic_prompt::{LeadPromptBudgets, LeadPromptFacts, assemble_lead_prompt};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProjectionStore};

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
        let dir =
            std::env::temp_dir().join(format!("cgear-mem-cand-test-{}", uuid::Uuid::new_v4()));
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

fn setup() -> (Orchestrator, TestTempDir) {
    let tmp = TestTempDir::new();
    let db = Database::open_in_memory().expect("in-memory db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    orch.set_topic_cwd_root(tmp.path().join("topic-cwd"));
    (orch, tmp)
}

async fn create_project(orch: &Orchestrator, id: &str, title: &str, root: &str) -> ProjectId {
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
        .expect("project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_topic(
    orch: &Orchestrator,
    topic_id: &str,
    slug: &str,
    lead_thread_id: &str,
    project_id: ProjectId,
) -> (TopicId, ThreadId) {
    let tid = TopicId::new(topic_id);
    let lead = ThreadId::new(lead_thread_id);
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: tid.clone(),
            slug: slug.to_owned(),
            title: format!("Topic {slug}"),
            brief_md: "Brief".to_owned(),
            lead_thread_id: lead.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: test_model(),
            lead_mode: TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::FullAccess),
            max_auto_turns_per_human_turn: Some(10),
            projects: vec![TopicProjectLinkInput {
                project_id,
                is_primary: true,
                note: String::new(),
            }],
        })
        .await
        .expect("topic create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    (tid, lead)
}

async fn seed_lead_run(orch: &Orchestrator, lead: &ThreadId) -> RunId {
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: lead.clone(),
            run_id: run_id.clone(),
            text: "Coordinate work".to_owned(),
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
        .expect("send lead message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    run_id
}

async fn create_worker(
    orch: &Orchestrator,
    lead: &ThreadId,
    parent_run: &RunId,
    project_id: &ProjectId,
    context_policy: ThreadContextPolicy,
) -> ThreadId {
    let child_thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: DelegatedTaskId::generate(),
            parent_thread_id: lead.clone(),
            parent_run_id: parent_run.clone(),
            child_thread_id: child_thread_id.clone(),
            child_run_id: RunId::generate(),
            title: "Worker Task".to_owned(),
            task: "Investigate design".to_owned(),
            role: Some("worker".to_owned()),
            model_selection: test_model(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: None,
            workspace_backend: None,
            wake_policy: Default::default(),
            target_project_id: Some(project_id.clone()),
            target_thread_id: None,
            context_policy: Some(context_policy),
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot: None,
        })
        .await
        .expect("delegate task");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    child_thread_id
}

fn insert_assistant_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    sent_at: &str,
) -> TurnItemId {
    let item_id = TurnItemId::generate();
    let item = TurnItem::AssistantMessage {
        id: item_id.clone(),
        thread_id: thread_id.clone(),
        run_id: None,
        text: text.to_owned(),
        streaming: false,
        created_at: IsoDateTime::new(sent_at),
        updated_at: IsoDateTime::new(sent_at),
    };
    let db = orch.db().lock().expect("db lock");
    let tx = db.connection().unchecked_transaction().expect("tx");
    ProjectionStore::upsert_turn_item(&tx, &item).expect("insert item");
    tx.commit().expect("commit");
    item_id
}

#[tokio::test]
async fn propose_from_worker_stays_isolated_until_confirmed_and_preserves_anchors() {
    let (orch, tmp) = setup();
    let proj = create_project(
        &orch,
        "proj_cand_1",
        "Repo",
        &tmp.path().join("repo").to_string_lossy(),
    )
    .await;
    let (topic_id, lead_id) =
        create_topic(&orch, "topic_cand_1", "cand-one", "thread_lead_1", proj.clone()).await;
    let parent_run = seed_lead_run(&orch, &lead_id).await;
    let worker_id = create_worker(
        &orch,
        &lead_id,
        &parent_run,
        &proj,
        ThreadContextPolicy::Normal,
    )
    .await;

    let sent_at = "2026-12-31T09:00:00.000Z";
    let msg_id = insert_assistant_message(
        &orch,
        &worker_id,
        "Decision: We will use SQLite WAL mode for local persistence.",
        sent_at,
    );

    let initial_rev = orch
        .get_topic_detail(&topic_id)
        .expect("get detail")
        .expect("topic exists")
        .topic
        .revision;

    let mut shell_sub = orch.subscribe_shell(None).expect("subscribe shell");
    let _ = shell_sub.recv().await.expect("snap");
    let _ = shell_sub.recv().await.expect("sync");

    let candidate_id = TopicMemoryCandidateId::new("tmemc_worker_1");
    let receipt = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: candidate_id.clone(),
            topic_id: topic_id.clone(),
            source_thread_id: worker_id.clone(),
            source_message_id: msg_id.clone(),
        })
        .await
        .expect("propose");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let stream_msg = shell_sub.recv().await.expect("candidate stream msg");
    assert!(matches!(
        stream_msg,
        ShellStreamMessage::TopicMemoryCandidateUpdated { ref candidate, .. }
            if candidate.candidate_id == candidate_id
                && candidate.status == TopicMemoryCandidateStatus::Pending
    ));

    // Pending candidate is exposed in TopicDetail, NOT in memory_entries, and does NOT bump topic.revision.
    let detail = orch
        .get_topic_detail(&topic_id)
        .expect("detail")
        .expect("exists");
    assert_eq!(detail.topic.revision, initial_rev);
    assert!(detail.memory_entries.is_empty());
    assert_eq!(detail.memory_candidates.len(), 1);
    let cand = &detail.memory_candidates[0];
    assert_eq!(cand.kind, TopicMemoryKind::Decision);
    assert_eq!(cand.injection_scope, cgear_contracts::TopicMemoryInjectionScope::OnDemand);
    assert_eq!(cand.summary, cand.content.lines().next().unwrap());
    assert_eq!(cand.project_id, None);
    assert_eq!(cand.source_anchors.len(), 1);
    assert_eq!(cand.source_anchors[0].thread_id, worker_id);
    assert_eq!(
        cand.source_anchors[0].message_id.as_deref(),
        Some(msg_id.as_str())
    );
    assert_eq!(cand.source_anchors[0].sent_at.as_str(), sent_at);
    assert!(cand.existing_entry_id.is_none());
    assert!(cand.expected_revision.is_none());

    // Authoritative Lead memory snapshot MUST NOT include the unconfirmed candidate.
    let assembled = assemble_lead_prompt(&LeadPromptFacts {
        topic_id: topic_id.clone(),
        topic_title: detail.topic.title.clone(),
        topic_revision: detail.topic.revision,
        lead_mode: detail.topic.lead_mode,
        strict_enforcement: false,
        enforcement_level: LeadEnforcementLevel::Advisory,
        brief_markdown: detail.topic.brief_md.clone(),
        bound_projects: Vec::new(),
        memory_entries: detail.memory_entries.clone(),
        custom_instructions: None,
        budgets: LeadPromptBudgets::default(),
    });
    assert!(!assembled.authoritative_snapshot.contains("SQLite WAL mode"));

    // User confirms with edited slug/content and scoped project_id.
    let confirm = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: candidate_id.clone(),
            slug: Some("sqlite-wal-storage".to_owned()),
            kind: Some(TopicMemoryKind::Decision),
            content: Some("Use SQLite WAL mode for all local persistence.".to_owned()),
            project_id: Some(proj.clone()),
            clear_project_id: false,
            locked: Some(false),
            expected_revision: None,
        })
        .await
        .expect("confirm");
    assert_eq!(confirm.status, CommandReceiptStatus::Accepted);

    let after = orch
        .get_topic_detail(&topic_id)
        .expect("detail after")
        .expect("exists");
    assert_eq!(after.topic.revision, initial_rev + 1);
    assert!(after.memory_candidates.is_empty());
    assert_eq!(after.memory_entries.len(), 1);
    let entry = &after.memory_entries[0];
    assert_eq!(entry.slug, "sqlite-wal-storage");
    assert_eq!(entry.summary, "Use SQLite WAL mode for all local persistence.");
    assert_eq!(entry.injection_scope, cand.injection_scope);
    assert_eq!(entry.author, TopicMemoryAuthor::User);
    assert_eq!(entry.project_id.as_ref(), Some(&proj));
    assert_eq!(entry.source_anchors.len(), 1);
    assert_eq!(entry.source_anchors[0].thread_id, worker_id);
    assert_eq!(
        entry.source_anchors[0].message_id.as_deref(),
        Some(msg_id.as_str())
    );

    // Second confirm on already-confirmed candidate is rejected.
    let duplicate = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id,
            candidate_id,
            slug: None,
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: false,
            locked: None,
            expected_revision: None,
        })
        .await
        .expect("duplicate confirm");
    assert_eq!(duplicate.status, CommandReceiptStatus::Rejected);
}

#[tokio::test]
async fn conflict_detection_optimistic_lock_and_locked_overwrite_rules() {
    let (orch, tmp) = setup();
    let proj = create_project(
        &orch,
        "proj_cand_2",
        "Repo",
        &tmp.path().join("repo2").to_string_lossy(),
    )
    .await;
    let (topic_id, lead_id) =
        create_topic(&orch, "topic_cand_2", "cand-two", "thread_lead_2", proj.clone()).await;

    // Seed a locked entry at revision 1.
    let seed = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "api-auth-rule".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Original locked auth invariant.".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(true),
            expected_revision: None,
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .expect("seed locked memory");
    assert_eq!(seed.status, CommandReceiptStatus::Accepted);

    // Lead CANNOT overwrite locked entry.
    let lead_write = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "api-auth-rule".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Lead attempted overwrite".to_owned(),
            author: TopicMemoryAuthor::Lead,
            locked: None,
            expected_revision: Some(1),
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: None,
        })
        .await
        .expect("lead write");
    assert_eq!(lead_write.status, CommandReceiptStatus::Rejected);
    assert!(
        lead_write
            .error
            .as_deref()
            .is_some_and(|msg| msg.to_ascii_lowercase().contains("locked"))
    );

    // Propose a candidate whose inferred slug collides with `api-auth-rule`.
    let msg_id = insert_assistant_message(
        &orch,
        &lead_id,
        "api-auth-rule\nMust require bearer auth token on every endpoint.",
        "2026-12-31T09:05:00.000Z",
    );
    let cand_id = TopicMemoryCandidateId::new("tmemc_conflict_1");
    let propose = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: cand_id.clone(),
            topic_id: topic_id.clone(),
            source_thread_id: lead_id.clone(),
            source_message_id: msg_id.clone(),
        })
        .await
        .expect("propose conflict");
    assert_eq!(propose.status, CommandReceiptStatus::Accepted);

    let detail = orch
        .get_topic_detail(&topic_id)
        .expect("detail")
        .expect("exists");
    let cand = &detail.memory_candidates[0];
    assert_eq!(cand.slug, "api-auth-rule");
    assert_eq!(cand.expected_revision, Some(1));
    assert!(cand.existing_entry_id.is_some());
    assert_eq!(
        cand.existing_content.as_deref(),
        Some("Original locked auth invariant.")
    );
    assert!(cand.existing_locked);
    let existing_entry_id = cand.existing_entry_id.clone().expect("existing entry id");

    // Stale expected_revision MUST be rejected.
    let stale_confirm = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: cand_id.clone(),
            slug: None,
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: false,
            locked: None,
            expected_revision: Some(99),
        })
        .await
        .expect("stale confirm");
    assert_eq!(stale_confirm.status, CommandReceiptStatus::Rejected);
    assert!(
        stale_confirm
            .error
            .as_deref()
            .is_some_and(|msg| msg.to_ascii_lowercase().contains("conflict"))
    );

    // Explicit user confirmation CAN overwrite the locked entry with author = user and revision history.
    let confirm = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: cand_id,
            slug: None,
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: false,
            locked: None,
            expected_revision: Some(1),
        })
        .await
        .expect("confirm locked overwrite");
    assert_eq!(confirm.status, CommandReceiptStatus::Accepted);

    let after = orch
        .get_topic_detail(&topic_id)
        .expect("after")
        .expect("exists");
    let entry = after
        .memory_entries
        .iter()
        .find(|e| e.id == existing_entry_id)
        .expect("entry");
    assert_eq!(entry.revision, 2);
    assert_eq!(entry.author, TopicMemoryAuthor::User);
    assert!(entry.locked);
    assert!(entry.content.contains("bearer auth token"));
    assert_eq!(entry.source_anchors.len(), 1);
    assert_eq!(
        entry.source_anchors[0].message_id.as_deref(),
        Some(msg_id.as_str())
    );

    let history = orch
        .list_topic_memory_history(&existing_entry_id)
        .expect("history");
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].action, TopicMemoryHistoryAction::Create);
    assert_eq!(history[0].revision, 1);
    assert_eq!(history[1].action, TopicMemoryHistoryAction::Update);
    assert_eq!(history[1].revision, 2);
    assert_eq!(history[1].author, TopicMemoryAuthor::User);
}

#[tokio::test]
async fn discard_leaves_memory_unchanged_and_blind_or_cross_topic_are_rejected() {
    let (orch, tmp) = setup();
    let proj = create_project(
        &orch,
        "proj_cand_3",
        "Repo",
        &tmp.path().join("repo3").to_string_lossy(),
    )
    .await;
    let (topic_a, lead_a) =
        create_topic(&orch, "topic_a", "topic-a", "thread_lead_a", proj.clone()).await;
    let (topic_b, lead_b) =
        create_topic(&orch, "topic_b", "topic-b", "thread_lead_b", proj.clone()).await;

    let run_a = seed_lead_run(&orch, &lead_a).await;
    let blind_worker = create_worker(
        &orch,
        &lead_a,
        &run_a,
        &proj,
        ThreadContextPolicy::Blind,
    )
    .await;
    let normal_worker_a = create_worker(
        &orch,
        &lead_a,
        &run_a,
        &proj,
        ThreadContextPolicy::Normal,
    )
    .await;

    let blind_msg = insert_assistant_message(
        &orch,
        &blind_worker,
        "Blind review finding that must never enter Topic memory candidates.",
        "2026-12-31T09:10:00.000Z",
    );
    let blind_res = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: TopicMemoryCandidateId::new("tmemc_blind_1"),
            topic_id: topic_a.clone(),
            source_thread_id: blind_worker,
            source_message_id: blind_msg,
        })
        .await
        .expect("blind propose");
    assert_eq!(blind_res.status, CommandReceiptStatus::Rejected);
    assert!(
        blind_res
            .error
            .as_deref()
            .is_some_and(|msg| msg.to_ascii_lowercase().contains("blind"))
    );

    let msg_b = insert_assistant_message(
        &orch,
        &lead_b,
        "Cross-topic conclusion from topic B.",
        "2026-12-31T09:11:00.000Z",
    );
    let cross_res = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: TopicMemoryCandidateId::new("tmemc_cross_1"),
            topic_id: topic_a.clone(),
            source_thread_id: lead_b,
            source_message_id: msg_b,
        })
        .await
        .expect("cross-topic propose");
    assert_eq!(cross_res.status, CommandReceiptStatus::Rejected);
    assert!(
        cross_res
            .error
            .as_deref()
            .is_some_and(|msg| msg.to_ascii_lowercase().contains("cross-topic"))
    );

    // Propose a valid candidate then discard it.
    let msg_a = insert_assistant_message(
        &orch,
        &normal_worker_a,
        "Temporary note that will be discarded.",
        "2026-12-31T09:12:00.000Z",
    );
    let rev_before = orch
        .get_topic_detail(&topic_a)
        .expect("detail")
        .expect("exists")
        .topic
        .revision;
    let discard_id = TopicMemoryCandidateId::new("tmemc_discard_1");
    let prop_ok = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: discard_id.clone(),
            topic_id: topic_a.clone(),
            source_thread_id: normal_worker_a,
            source_message_id: msg_a,
        })
        .await
        .expect("propose ok");
    assert_eq!(prop_ok.status, CommandReceiptStatus::Accepted);

    let discard_ok = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateDiscard {
            command_id: CommandId::generate(),
            topic_id: topic_a.clone(),
            candidate_id: discard_id,
        })
        .await
        .expect("discard ok");
    assert_eq!(discard_ok.status, CommandReceiptStatus::Accepted);

    let after = orch
        .get_topic_detail(&topic_a)
        .expect("after")
        .expect("exists");
    assert_eq!(after.topic.revision, rev_before);
    assert!(after.memory_entries.is_empty());
    assert!(after.memory_candidates.is_empty());
    assert!(
        orch.get_topic_detail(&topic_b)
            .expect("topic b")
            .expect("exists")
            .memory_candidates
            .is_empty()
    );
}

#[tokio::test]
async fn collision_preserves_existing_project_scope_unless_cleared() {
    let (orch, tmp) = setup();
    let proj = create_project(
        &orch,
        "proj_scope_1",
        "ScopedRepo",
        &tmp.path().join("repo-scope").to_string_lossy(),
    )
    .await;
    let (topic_id, lead_id) =
        create_topic(&orch, "topic_scope_1", "scope-one", "thread_lead_s1", proj.clone()).await;

    // Seed a project-scoped entry.
    let seed = orch
        .dispatch(OrchestrationCommand::TopicMemoryUpsert {
            summary: None,
            injection_scope: None,
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            slug: "scoped-deploy-rule".to_owned(),
            kind: TopicMemoryKind::Constraint,
            content: "Run migrations before deploy.".to_owned(),
            author: TopicMemoryAuthor::User,
            locked: Some(false),
            expected_revision: None,
            source_anchors: Vec::new(),
            event_date: None,
            review_after: None,
            project_id: Some(proj.clone()),
        })
        .await
        .expect("seed scoped memory");
    assert_eq!(seed.status, CommandReceiptStatus::Accepted);

    // Propose a colliding candidate — it should inherit the existing entry's project_id.
    let msg_1 = insert_assistant_message(
        &orch,
        &lead_id,
        "scoped-deploy-rule\nAlways run migrations before deploying API.",
        "2026-12-31T09:20:00.000Z",
    );
    let cand_1 = TopicMemoryCandidateId::new("tmemc_scope_1");
    let propose_1 = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
            command_id: CommandId::generate(),
            candidate_id: cand_1.clone(),
            topic_id: topic_id.clone(),
            source_thread_id: lead_id.clone(),
            source_message_id: msg_1,
        })
        .await
        .expect("propose colliding");
    assert_eq!(propose_1.status, CommandReceiptStatus::Accepted);

    let detail = orch
        .get_topic_detail(&topic_id)
        .expect("detail")
        .expect("exists");
    let cand = &detail.memory_candidates[0];
    assert_eq!(cand.slug, "scoped-deploy-rule");
    assert_eq!(cand.project_id.as_ref(), Some(&proj));

    // Confirm without specifying project_id or clear_project_id — existing project_id is preserved.
    let confirm_1 = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: cand_1,
            slug: None,
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: false,
            locked: None,
            expected_revision: Some(1),
        })
        .await
        .expect("confirm preserve");
    assert_eq!(confirm_1.status, CommandReceiptStatus::Accepted);

    let after_1 = orch
        .get_topic_detail(&topic_id)
        .expect("after 1")
        .expect("exists");
    assert_eq!(after_1.memory_entries[0].project_id.as_ref(), Some(&proj));

    // A candidate proposed with a non-colliding slug (project_id: None) that is renamed on confirm
    // to collide with the project-scoped entry also preserves existing.project_id when clear_project_id is false.
    let msg_2 = insert_assistant_message(
        &orch,
        &lead_id,
        "unrelated-note\nUpdated deploy rule text.",
        "2026-12-31T09:21:00.000Z",
    );
    let cand_2 = TopicMemoryCandidateId::new("tmemc_scope_2");
    orch.dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
        command_id: CommandId::generate(),
        candidate_id: cand_2.clone(),
        topic_id: topic_id.clone(),
        source_thread_id: lead_id.clone(),
        source_message_id: msg_2,
    })
    .await
    .expect("propose non-colliding");

    let confirm_2 = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: cand_2,
            slug: Some("scoped-deploy-rule".to_owned()),
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: false,
            locked: None,
            expected_revision: Some(2),
        })
        .await
        .expect("confirm renamed collide");
    assert_eq!(confirm_2.status, CommandReceiptStatus::Accepted);

    let after_2 = orch
        .get_topic_detail(&topic_id)
        .expect("after 2")
        .expect("exists");
    assert_eq!(after_2.memory_entries[0].project_id.as_ref(), Some(&proj));

    // Explicit clear_project_id: true still widens to Topic-wide (None).
    let msg_3 = insert_assistant_message(
        &orch,
        &lead_id,
        "scoped-deploy-rule\nTopic-wide deploy rule.",
        "2026-12-31T09:22:00.000Z",
    );
    let cand_3 = TopicMemoryCandidateId::new("tmemc_scope_3");
    orch.dispatch(OrchestrationCommand::TopicMemoryCandidatePropose {
        command_id: CommandId::generate(),
        candidate_id: cand_3.clone(),
        topic_id: topic_id.clone(),
        source_thread_id: lead_id,
        source_message_id: msg_3,
    })
    .await
    .expect("propose clear");

    let confirm_3 = orch
        .dispatch(OrchestrationCommand::TopicMemoryCandidateConfirm {
            command_id: CommandId::generate(),
            topic_id: topic_id.clone(),
            candidate_id: cand_3,
            slug: None,
            kind: None,
            content: None,
            project_id: None,
            clear_project_id: true,
            locked: None,
            expected_revision: Some(3),
        })
        .await
        .expect("confirm clear");
    assert_eq!(confirm_3.status, CommandReceiptStatus::Accepted);

    let after_3 = orch
        .get_topic_detail(&topic_id)
        .expect("after 3")
        .expect("exists");
    assert_eq!(after_3.memory_entries[0].project_id, None);
}
