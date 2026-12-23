use std::path::PathBuf;

use cgear_contracts::{
    Actor, ChatAttachment, CommandId, CommandReceiptStatus, CreationSource, InteractionMode,
    ModelSelection, OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, RuntimeMode,
    ShellStreamMessage, ThreadId, ThreadRelationship, ThreadStatus,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, SettingsStore};
use uuid::Uuid;

const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

fn temp_db_path() -> PathBuf {
    std::env::temp_dir().join(format!("cgear-a44-{}.db", Uuid::new_v4()))
}

fn make_orchestrator() -> Orchestrator {
    let db = Database::open_in_memory().expect("open in-memory db");
    Orchestrator::new(db, OrchestratorConfig::default())
}

fn make_file_orchestrator(path: &PathBuf) -> Orchestrator {
    let db = Database::open(path).expect("open file db");
    Orchestrator::new(db, OrchestratorConfig::default())
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi-mock"),
        model: "mock-model".to_owned(),
        options: Default::default(),
    }
}

fn set_auto_title_enabled(orch: &Orchestrator, enabled: bool) {
    let db = orch.db().lock().expect("db lock");
    let mut settings = SettingsStore::get_server_settings(db.connection()).expect("get settings");
    settings.auto_title_enabled = enabled;
    SettingsStore::save_server_settings(db.connection(), &settings).expect("save settings");
}

fn title_origin_meta(orch: &Orchestrator, thread_id: &ThreadId) -> Option<String> {
    let db = orch.db().lock().expect("db lock");
    let key = format!("thread_title_origin:{thread_id}");
    db.connection()
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .ok()
}

fn att(name: &str, mime_type: &str) -> ChatAttachment {
    ChatAttachment {
        id: format!("att-{}", Uuid::new_v4()),
        name: name.to_owned(),
        mime_type: mime_type.to_owned(),
        data_base64: None,
        file_path: None,
        size_bytes: Some(128),
    }
}

async fn create_project(orch: &Orchestrator) -> ProjectId {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "A44 Project".to_owned(),
            workspace_root: "/tmp/cgear-a44-project".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("dispatch project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    project_id
}

async fn create_thread(
    orch: &Orchestrator,
    project_id: &ProjectId,
    title: &str,
    initial_text: Option<&str>,
) -> ThreadId {
    let thread_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: project_id.clone(),
            title: title.to_owned(),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: initial_text.map(ToOwned::to_owned),
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: None,
            link_origin: None,
        })
        .await
        .expect("dispatch thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    thread_id
}

async fn send_message(
    orch: &Orchestrator,
    thread_id: &ThreadId,
    text: &str,
    attachments: Vec<ChatAttachment>,
    created_by: Actor,
    creation_source: CreationSource,
    queue_if_running: bool,
) -> (RunId, CommandReceiptStatus) {
    let run_id = RunId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            text: text.to_owned(),
            created_by,
            creation_source,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running,
            attachments,
        })
        .await
        .expect("dispatch send message");
    (run_id, receipt.status)
}

async fn rename_thread(orch: &Orchestrator, thread_id: &ThreadId, new_title: &str) {
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            title: Some(new_title.to_owned()),
            pinned: None,
            model_selection: None,
            runtime_mode: None,
            interaction_mode: None,
        })
        .await
        .expect("dispatch rename");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
}

async fn fork_thread(
    orch: &Orchestrator,
    source_thread_id: &ThreadId,
    title: Option<&str>,
) -> ThreadId {
    let fork_id = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: source_thread_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: title.map(ToOwned::to_owned),
            workspace_mode: None,
        })
        .await
        .expect("dispatch fork");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    fork_id
}

#[tokio::test]
async fn auto_title_on_create_placeholders_and_explicit_titles() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let mut shell_sub = orch.subscribe_shell(None).expect("subscribe shell");

    // 1. Placeholder title with initial_text auto-titles on ThreadCreate and emits derived title.
    let t_new = create_thread(
        &orch,
        &project_id,
        "New thread",
        Some("  Fix auth token refresh\nExtra detail"),
    )
    .await;
    assert_eq!(
        orch.get_thread_shell(&t_new).unwrap().unwrap().title,
        "Fix auth token refresh"
    );
    assert_eq!(title_origin_meta(&orch, &t_new).as_deref(), Some("auto"));

    let mut saw_created_with_title = false;
    while let Some(msg) = shell_sub.try_recv() {
        if let ShellStreamMessage::ThreadUpserted { thread, .. } = msg
            && thread.id == t_new
            && thread.title == "Fix auth token refresh"
        {
            saw_created_with_title = true;
        }
    }
    assert!(saw_created_with_title, "ThreadUpserted should carry derived title");

    // 2. Untitled with initial_text also auto-titles.
    let t_untitled = create_thread(
        &orch,
        &project_id,
        "Untitled",
        Some("## Debug SQLite busy timeout"),
    )
    .await;
    assert_eq!(
        orch.get_thread_shell(&t_untitled).unwrap().unwrap().title,
        "Debug SQLite busy timeout"
    );

    // 3. Agent numbered placeholder ("Parent thread 1") is replaced by first user message.
    let t_agent = create_thread(&orch, &project_id, "Parent thread 1", None).await;
    assert_eq!(title_origin_meta(&orch, &t_agent), None);
    let (_, status) = send_message(
        &orch,
        &t_agent,
        "Refactor webhook retry policy",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_agent).unwrap().unwrap().title,
        "Refactor webhook retry policy"
    );
    assert_eq!(title_origin_meta(&orch, &t_agent).as_deref(), Some("auto"));

    // 4. Explicit non-placeholder title on empty ThreadCreate stays protected.
    let t_explicit = create_thread(&orch, &project_id, "Release checklist", None).await;
    assert_eq!(title_origin_meta(&orch, &t_explicit).as_deref(), Some("manual"));
    let (_, status) = send_message(
        &orch,
        &t_explicit,
        "Check migration scripts",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_explicit).unwrap().unwrap().title,
        "Release checklist"
    );

    // 5. Explicit non-placeholder title with initial_text is preserved.
    let t_explicit_init = create_thread(
        &orch,
        &project_id,
        "Worktree thread",
        Some("hello worktree"),
    )
    .await;
    assert_eq!(
        orch.get_thread_shell(&t_explicit_init).unwrap().unwrap().title,
        "Worktree thread"
    );
    assert_eq!(
        title_origin_meta(&orch, &t_explicit_init).as_deref(),
        Some("manual")
    );

    // 6. Auto-title disabled at ThreadCreate preserves placeholder and blocks message #2 later.
    set_auto_title_enabled(&orch, false);
    let t_disabled = create_thread(
        &orch,
        &project_id,
        "New thread",
        Some("Initial prompt while disabled"),
    )
    .await;
    assert_eq!(
        orch.get_thread_shell(&t_disabled).unwrap().unwrap().title,
        "New thread"
    );
    set_auto_title_enabled(&orch, true);
    let (_, status) = send_message(
        &orch,
        &t_disabled,
        "Second message should not hijack title",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_disabled).unwrap().unwrap().title,
        "New thread"
    );
}

#[tokio::test]
async fn maintenance_commands_and_automated_notices_do_not_block_auto_title() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. /goal (show/edit/pause/resume/clear) and /compact emit SystemNotes without blocking first message.
    let t_maint = create_thread(&orch, &project_id, "New thread", None).await;
    for cmd in ["/goal", "/goal edit", "/goal pause", "/goal resume", "/goal clear", "/compact"] {
        let (_, status) = send_message(
            &orch,
            &t_maint,
            cmd,
            Vec::new(),
            Actor::User,
            CreationSource::Client,
            false,
        )
        .await;
        assert_eq!(status, CommandReceiptStatus::Accepted);
    }
    let detail = orch.get_thread_detail(&t_maint).unwrap().unwrap();
    assert!(detail.thread.item_count >= 4);
    assert_eq!(detail.thread.title, "New thread");

    let (_, status) = send_message(
        &orch,
        &t_maint,
        "/goal Ship billing dashboard",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_maint).unwrap().unwrap().title,
        "Ship billing dashboard"
    );

    // 2. Automated server-authored user message does not auto-title and does not block first real message.
    let t_auto = create_thread(&orch, &project_id, "New thread", None).await;
    let (_, status) = send_message(
        &orch,
        &t_auto,
        "Delegated task finished",
        Vec::new(),
        Actor::Agent,
        CreationSource::Server,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_auto).unwrap().unwrap().title,
        "New thread"
    );
    assert_eq!(title_origin_meta(&orch, &t_auto), None);

    let (_, status) = send_message(
        &orch,
        &t_auto,
        "Summarize the delegated report",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_auto).unwrap().unwrap().title,
        "Summarize the delegated report"
    );
    assert_eq!(title_origin_meta(&orch, &t_auto).as_deref(), Some("auto"));
}

#[tokio::test]
async fn attachment_only_bootstrap_and_ultrathink_titles() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. Bootstrap prompt + single attachment derives from sanitized filename.
    let t_att = create_thread(&orch, &project_id, "New thread", None).await;
    let (_, status) = send_message(
        &orch,
        &t_att,
        ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        vec![att("/uploads/crash-log.txt", "text/plain")],
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_att).unwrap().unwrap().title,
        "crash-log.txt"
    );

    // 2. Empty text + Ultrathink bootstrap prompt + multiple attachments.
    let t_multi = create_thread(&orch, &project_id, "New thread", None).await;
    let (_, status) = send_message(
        &orch,
        &t_multi,
        &format!("Ultrathink:\n{ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}"),
        vec![
            att("diagram.png", "image/png"),
            att("", "application/pdf"),
        ],
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_multi).unwrap().unwrap().title,
        "diagram.png, PDF document"
    );

    // 3. Prose with Ultrathink prefix + attachment prefers prose with prefix stripped.
    let t_prose = create_thread(&orch, &project_id, "New thread", None).await;
    let (_, status) = send_message(
        &orch,
        &t_prose,
        "Ultrathink:\nInspect memory spike in worker\nMore context",
        vec![att("heap.prof", "application/octet-stream")],
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t_prose).unwrap().unwrap().title,
        "Inspect memory spike in worker"
    );
}

#[tokio::test]
async fn manual_rename_protection_persists_across_restart_and_cleans_up_on_delete() {
    let db_path = temp_db_path();
    let project_id;
    let t_renamed_new;
    let t_renamed_agent;
    let t_pinned_only;

    {
        let orch = make_file_orchestrator(&db_path);
        project_id = create_project(&orch).await;

        // Explicitly renaming back to placeholder "New thread" must lock against auto-title.
        t_renamed_new = create_thread(&orch, &project_id, "New thread", None).await;
        rename_thread(&orch, &t_renamed_new, "New thread").await;
        assert_eq!(
            title_origin_meta(&orch, &t_renamed_new).as_deref(),
            Some("manual")
        );

        // Explicitly renaming to an agent-style placeholder locks too.
        t_renamed_agent = create_thread(&orch, &project_id, "New thread", None).await;
        rename_thread(&orch, &t_renamed_agent, "Alpha thread 2").await;
        assert_eq!(
            title_origin_meta(&orch, &t_renamed_agent).as_deref(),
            Some("manual")
        );

        // Pinning without passing a title must NOT lock an untitled thread.
        t_pinned_only = create_thread(&orch, &project_id, "New thread", None).await;
        let pin_receipt = orch
            .dispatch(OrchestrationCommand::ThreadUpdate {
                command_id: CommandId::generate(),
                thread_id: t_pinned_only.clone(),
                title: None,
                pinned: Some(true),
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
            })
            .await
            .unwrap();
        assert_eq!(pin_receipt.status, CommandReceiptStatus::Accepted);
        assert_eq!(title_origin_meta(&orch, &t_pinned_only), None);
    }

    // Reopen from disk to prove manual rename lock survives restart.
    {
        let orch = make_file_orchestrator(&db_path);
        for tid in [&t_renamed_new, &t_renamed_agent] {
            let (_, status) = send_message(
                &orch,
                tid,
                "Should never overwrite manual rename",
                Vec::new(),
                Actor::User,
                CreationSource::Client,
                false,
            )
            .await;
            assert_eq!(status, CommandReceiptStatus::Accepted);
        }
        assert_eq!(
            orch.get_thread_shell(&t_renamed_new).unwrap().unwrap().title,
            "New thread"
        );
        assert_eq!(
            orch.get_thread_shell(&t_renamed_agent)
                .unwrap()
                .unwrap()
                .title,
            "Alpha thread 2"
        );

        let (_, status) = send_message(
            &orch,
            &t_pinned_only,
            "Pinned thread gets titled on first prompt",
            Vec::new(),
            Actor::User,
            CreationSource::Client,
            false,
        )
        .await;
        assert_eq!(status, CommandReceiptStatus::Accepted);
        assert_eq!(
            orch.get_thread_shell(&t_pinned_only).unwrap().unwrap().title,
            "Pinned thread gets titled on first prompt"
        );

        // Renaming an auto-titled thread upgrades provenance to manual.
        rename_thread(&orch, &t_pinned_only, "User final title").await;
        assert_eq!(
            title_origin_meta(&orch, &t_pinned_only).as_deref(),
            Some("manual")
        );

        // Deleting removes title origin metadata from environment_meta.
        let del = orch
            .dispatch(OrchestrationCommand::ThreadDelete {
                command_id: CommandId::generate(),
                thread_id: t_renamed_new.clone(),
            })
            .await
            .unwrap();
        assert_eq!(del.status, CommandReceiptStatus::Accepted);
        assert_eq!(title_origin_meta(&orch, &t_renamed_new), None);
    }

    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(db_path.with_extension("db-wal"));
    let _ = std::fs::remove_file(db_path.with_extension("db-shm"));
}

#[tokio::test]
async fn fork_auto_title_inheritance_manual_lock_and_deleted_source() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // Source has a manual title and one user message.
    let source = create_thread(&orch, &project_id, "Auth architecture", Some("Initial design")).await;
    assert_eq!(title_origin_meta(&orch, &source).as_deref(), Some("manual"));

    // 1. Fork with title=None starts as "<source> (fork)" without inheriting source's manual lock.
    let fork_auto = fork_thread(&orch, &source, None).await;
    let shell = orch.get_thread_shell(&fork_auto).unwrap().unwrap();
    assert_eq!(shell.title, "Auth architecture (fork)");
    assert_eq!(
        shell.lineage.relationship_to_parent,
        Some(ThreadRelationship::Fork)
    );
    assert_eq!(title_origin_meta(&orch, &fork_auto), None);

    // First own message replaces default fork title even though copied history items exist.
    let (_, status) = send_message(
        &orch,
        &fork_auto,
        "Explore OAuth device flow",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_auto).unwrap().unwrap().title,
        "Explore OAuth device flow"
    );
    assert_eq!(title_origin_meta(&orch, &fork_auto).as_deref(), Some("auto"));

    // Second own message (queued) does not overwrite the fork's derived title.
    let (_, status) = send_message(
        &orch,
        &fork_auto,
        "Second message on fork",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_auto).unwrap().unwrap().title,
        "Explore OAuth device flow"
    );

    // 2. Fork with title=None manually renamed before its first message stays protected.
    let fork_manual = fork_thread(&orch, &source, None).await;
    rename_thread(&orch, &fork_manual, "Custom fork name").await;
    let (_, status) = send_message(
        &orch,
        &fork_manual,
        "Should keep custom fork name",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_manual).unwrap().unwrap().title,
        "Custom fork name"
    );

    // 3. Fork with explicit non-placeholder title stays protected.
    let fork_explicit = fork_thread(&orch, &source, Some("Investigation Fork")).await;
    assert_eq!(
        title_origin_meta(&orch, &fork_explicit).as_deref(),
        Some("manual")
    );
    let (_, status) = send_message(
        &orch,
        &fork_explicit,
        "Do not overwrite explicit fork title",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_explicit).unwrap().unwrap().title,
        "Investigation Fork"
    );

    // 4. Fork with explicit placeholder title auto-titles on first own message.
    let fork_placeholder = fork_thread(&orch, &source, Some("New thread")).await;
    assert_eq!(title_origin_meta(&orch, &fork_placeholder), None);
    let (_, status) = send_message(
        &orch,
        &fork_placeholder,
        "Placeholder fork gets titled",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_placeholder)
            .unwrap()
            .unwrap()
            .title,
        "Placeholder fork gets titled"
    );

    // 5. Fork whose source is deleted before the fork's first own message still auto-titles.
    let fork_orphan = fork_thread(&orch, &source, None).await;
    let del_source = orch
        .dispatch(OrchestrationCommand::ThreadDelete {
            command_id: CommandId::generate(),
            thread_id: source,
        })
        .await
        .unwrap();
    assert_eq!(del_source.status, CommandReceiptStatus::Accepted);
    let orphan_shell = orch.get_thread_shell(&fork_orphan).unwrap().unwrap();
    assert!(orphan_shell.lineage.parent_thread_id.is_none());
    assert_eq!(
        orphan_shell.lineage.relationship_to_parent,
        Some(ThreadRelationship::Fork)
    );
    let (_, status) = send_message(
        &orch,
        &fork_orphan,
        "Orphan fork first own prompt",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&fork_orphan).unwrap().unwrap().title,
        "Orphan fork first own prompt"
    );
}

#[tokio::test]
async fn queued_runs_preserve_first_title_and_support_first_substantive_queued_message() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;

    // 1. Active run #1 auto-titles; queued run #2 and RunEditQueued on #2 do not overwrite it.
    let t1 = create_thread(&orch, &project_id, "New thread", None).await;
    let (_, s1) = send_message(
        &orch,
        &t1,
        "First active task",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(s1, CommandReceiptStatus::Accepted);
    assert_eq!(orch.get_thread_shell(&t1).unwrap().unwrap().status, ThreadStatus::Running);
    assert_eq!(
        orch.get_thread_shell(&t1).unwrap().unwrap().title,
        "First active task"
    );

    let (run2, s2) = send_message(
        &orch,
        &t1,
        "Second queued task",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(s2, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t1).unwrap().unwrap().title,
        "First active task"
    );

    let edit = orch
        .dispatch(OrchestrationCommand::RunEditQueued {
            command_id: CommandId::generate(),
            thread_id: t1.clone(),
            run_id: run2,
            text: "Edited queued task".to_owned(),
            attachments: None,
        })
        .await
        .unwrap();
    assert_eq!(edit.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t1).unwrap().unwrap().title,
        "First active task"
    );

    // 2. Manual rename during active run stays protected against subsequent queued messages.
    rename_thread(&orch, &t1, "Manually locked title").await;
    let (_, s3) = send_message(
        &orch,
        &t1,
        "Third queued task",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(s3, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t1).unwrap().unwrap().title,
        "Manually locked title"
    );

    // 3. When run #1 is non-substantive (empty text, no attachments), the first substantive
    // queued run (#2) auto-titles the thread and broadcasts ThreadUpdated; run #3 does not overwrite.
    let t2 = create_thread(&orch, &project_id, "New thread", None).await;
    let mut shell_sub = orch.subscribe_shell(None).expect("subscribe shell");
    let (_, r1s) = send_message(
        &orch,
        &t2,
        "   ",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        false,
    )
    .await;
    assert_eq!(r1s, CommandReceiptStatus::Accepted);
    assert_eq!(orch.get_thread_shell(&t2).unwrap().unwrap().title, "New thread");

    let (_, r2s) = send_message(
        &orch,
        &t2,
        "Queued substantive prompt",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(r2s, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t2).unwrap().unwrap().title,
        "Queued substantive prompt"
    );

    let mut saw_updated = false;
    while let Some(msg) = shell_sub.try_recv() {
        if let ShellStreamMessage::ThreadUpserted { thread, .. } = msg
            && thread.id == t2
            && thread.title == "Queued substantive prompt"
        {
            saw_updated = true;
        }
    }
    assert!(saw_updated, "ThreadUpserted should publish queued auto-title");

    let (_, r3s) = send_message(
        &orch,
        &t2,
        "Later queued prompt",
        Vec::new(),
        Actor::User,
        CreationSource::Client,
        true,
    )
    .await;
    assert_eq!(r3s, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&t2).unwrap().unwrap().title,
        "Queued substantive prompt"
    );
}

#[tokio::test]
async fn rejected_update_and_project_delete_do_not_leave_title_locks() {
    let orch = make_orchestrator();
    let project_id = create_project(&orch).await;
    let thread_id = create_thread(&orch, &project_id, "New thread", None).await;
    let manual = create_thread(&orch, &project_id, "Manual", None).await;
    let archive = orch.dispatch(OrchestrationCommand::ThreadArchive {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
    }).await.unwrap();
    assert_eq!(archive.status, CommandReceiptStatus::Accepted);
    let rejected = orch.dispatch(OrchestrationCommand::ThreadUpdate {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        title: Some("Rejected title".into()),
        pinned: Some(true),
        model_selection: None,
        runtime_mode: None,
        interaction_mode: None,
    }).await.unwrap();
    assert_eq!(rejected.status, CommandReceiptStatus::Rejected);
    assert_eq!(title_origin_meta(&orch, &thread_id), None);
    assert_eq!(title_origin_meta(&orch, &manual).as_deref(), Some("manual"));
    let deletion = orch.dispatch(OrchestrationCommand::ProjectDelete {
        command_id: CommandId::generate(),
        project_id,
    }).await.unwrap();
    assert_eq!(deletion.status, CommandReceiptStatus::Accepted);
    assert_eq!(title_origin_meta(&orch, &manual), None);
}
