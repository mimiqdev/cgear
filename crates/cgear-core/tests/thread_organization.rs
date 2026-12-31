use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::{
    Actor, AggregateKind, CommandId, CommandReceiptStatus, CreationSource, InteractionMode,
    IsoDateTime, ModelSelection, OrchestrationCommand, OrchestrationEvent, ProjectId,
    ProviderInstanceId, RunId, RuntimeMode, ShellStreamMessage, ThreadGroup, ThreadId,
    ThreadShell, ThreadStatus,
};
use cgear_core::{Database, InternalWrite, Orchestrator, OrchestratorConfig, PendingEvent};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDbPath {
    dir: PathBuf,
    db: PathBuf,
}

impl TempDbPath {
    fn new(prefix: &str) -> Self {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let db = dir.join("cgear.db");
        Self { dir, db }
    }
}

impl Drop for TempDbPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn make_orchestrator(db: Database) -> Orchestrator {
    Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "thread-org-test".to_owned(),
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

async fn setup_thread(orch: &Orchestrator, title: &str) -> (ProjectId, ThreadId) {
    let project_id = ProjectId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Org Test Project".to_owned(),
            workspace_root: "/tmp/org-test-workspace".to_owned(),
            default_model_selection: Some(model_selection()),
        })
        .await
        .expect("project create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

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
        .expect("thread create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    (project_id, thread_id)
}

#[tokio::test]
async fn snooze_unsnooze_and_auto_unsnooze_on_user_message_and_reopen() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Snooze Thread").await;

    let mut sub = orch.subscribe_shell(None).expect("subscribe shell");
    while let Some(msg) = tokio::time::timeout(std::time::Duration::from_secs(1), sub.recv())
        .await
        .expect("drain initial shell stream")
    {
        if matches!(msg, ShellStreamMessage::Synchronized { .. }) {
            break;
        }
    }

    // Invalid timestamp rejected.
    let bad = orch
        .dispatch(OrchestrationCommand::ThreadSnooze {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            until: IsoDateTime::new("not-a-timestamp"),
        })
        .await
        .expect("dispatch invalid snooze");
    assert_eq!(bad.status, CommandReceiptStatus::Rejected);

    // Valid snooze updates shell and emits ThreadUpserted on shell stream.
    let wake_at = "2099-07-25T09:00:00.000Z";
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadSnooze {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            until: IsoDateTime::new(wake_at),
        })
        .await
        .expect("dispatch snooze");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let thread = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert_eq!(thread.snoozed_until.as_ref().map(IsoDateTime::as_str), Some(wake_at));

    let msg = tokio::time::timeout(std::time::Duration::from_secs(1), sub.recv())
        .await
        .expect("shell broadcast timeout")
        .expect("shell broadcast");
    match msg {
        ShellStreamMessage::ThreadUpserted { thread, .. } => {
            assert_eq!(thread.id, thread_id);
            assert_eq!(thread.snoozed_until.as_ref().map(IsoDateTime::as_str), Some(wake_at));
        }
        other => panic!("expected ThreadUpserted, got {other:?}"),
    }

    // Explicit unsnooze clears snoozed_until.
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadUnsnooze {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("dispatch unsnooze");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().snoozed_until.is_none());

    // Re-snooze and send a user message -> auto-unsnooze.
    orch.dispatch(OrchestrationCommand::ThreadSnooze {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        until: IsoDateTime::new(wake_at),
    })
    .await
    .expect("re-snooze");
    let receipt = orch
        .dispatch(OrchestrationCommand::RunSendMessage {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            run_id: RunId::generate(),
            text: "Wake up!".to_owned(),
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
        .expect("send message");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().snoozed_until.is_none());

    // Interrupt active run so we can snooze -> settle/unsettle.
    orch.dispatch(OrchestrationCommand::RunInterrupt {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        run_id: None,
        reason: Some("test".to_owned()),
        hold_queue: None,
    })
    .await
    .expect("interrupt");
    orch.dispatch(OrchestrationCommand::ThreadSnooze {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
        until: IsoDateTime::new(wake_at),
    })
    .await
    .expect("snooze before unsettle");
    orch.dispatch(OrchestrationCommand::ThreadUnsettle {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
    })
    .await
    .expect("unsettle");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().snoozed_until.is_none());
}

#[tokio::test]
async fn snooze_rejected_for_archived_thread() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Archived Thread").await;

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("archive");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadSnooze {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            until: IsoDateTime::new("2099-01-01T00:00:00.000Z"),
        })
        .await
        .expect("snooze archived");
    assert_eq!(receipt.status, CommandReceiptStatus::Rejected);
}

#[tokio::test]
async fn visit_and_mark_unread_update_shell() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Unread Thread").await;

    let initial = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(initial.last_visited_at.is_none());
    assert!(!initial.unread_override);

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadMarkUnread {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("mark unread");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().unread_override);

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadVisit {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("visit");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    let visited = orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(visited.last_visited_at.is_some());
    assert!(!visited.unread_override);
}

fn write_shell(orch: &Orchestrator, thread: ThreadShell) {
    orch.event_sink()
        .write_internal_with(|_| {
            Ok(InternalWrite {
                events: vec![PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: thread.id.to_string(),
                    event: OrchestrationEvent::ThreadUpdated { thread },
                }],
                ..Default::default()
            })
        })
        .expect("write thread shell");
}

async fn rename(orch: &Orchestrator, thread_id: &ThreadId, title: &str, pinned: Option<bool>) {
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadUpdate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            title: Some(title.to_owned()),
            pinned,
            model_selection: None,
            runtime_mode: None,
            interaction_mode: None,
        })
        .await
        .expect("thread update");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
}

#[tokio::test]
async fn last_activity_tracks_new_items_and_settled_runs_only() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Activity Thread").await;
    let shell = || orch.get_thread_shell(&thread_id).unwrap().unwrap();
    assert!(shell().last_activity_at.is_none());

    // Starting a run is not activity; settling it is.
    let mut running = shell();
    running.status = ThreadStatus::Running;
    write_shell(&orch, running);
    assert!(shell().last_activity_at.is_none());
    let mut settled = shell();
    settled.status = ThreadStatus::Idle;
    write_shell(&orch, settled);
    let settled_at = shell().last_activity_at.expect("settle stamps activity");

    // Visiting marks it seen without touching the activity stamp or sort order.
    let before_visit = shell();
    orch.dispatch(OrchestrationCommand::ThreadVisit {
        command_id: CommandId::generate(),
        thread_id: thread_id.clone(),
    })
    .await
    .expect("visit");
    let visited = shell();
    assert_eq!(visited.updated_at, before_visit.updated_at);
    assert_eq!(visited.last_activity_at.as_ref(), Some(&settled_at));
    let visited_at = visited.last_visited_at.clone().expect("visited");
    assert!(visited_at >= settled_at);

    // Rename and pin are not activity, even when the caller's shell omits the stamp.
    rename(&orch, &thread_id, "Renamed", Some(true)).await;
    let mut stale = shell();
    stale.last_activity_at = None;
    stale.title = "Stale writer".to_owned();
    write_shell(&orch, stale);
    assert_eq!(shell().last_activity_at.as_ref(), Some(&settled_at));

    // New items are activity newer than the visit, and the snapshot carries it.
    std::thread::sleep(std::time::Duration::from_millis(5));
    let mut grew = shell();
    grew.item_count += 1;
    write_shell(&orch, grew);
    let grew_at = shell().last_activity_at.expect("growth stamps activity");
    assert!(grew_at > visited_at);
    let snapshot = orch.get_shell_snapshot().expect("snapshot");
    let listed = snapshot
        .threads
        .iter()
        .find(|thread| thread.id == thread_id)
        .expect("thread in snapshot");
    assert_eq!(listed.last_activity_at.as_ref(), Some(&grew_at));
}

#[tokio::test]
async fn tag_set_trims_dedupes_and_drops_empty_entries() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Tagged Thread").await;

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadTagSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            tags: vec![
                "  backend ".to_owned(),
                "".to_owned(),
                "urgent".to_owned(),
                "backend".to_owned(),
                "   ".to_owned(),
                "auth  ".to_owned(),
                "urgent".to_owned(),
            ],
        })
        .await
        .expect("set tags");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().tags,
        vec!["backend", "urgent", "auth"]
    );

    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadTagSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            tags: Vec::new(),
        })
        .await
        .expect("clear tags");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().tags.is_empty());
}

#[tokio::test]
async fn group_set_enforces_expected_group_id_and_forks_inherit_group() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Grouped Thread").await;

    // Empty name or id rejected.
    let bad = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: Some(ThreadGroup {
                id: "  ".to_owned(),
                name: "Auth".to_owned(),
                icon: None,
                color: None,
            }),
            expected_group_id: None,
        })
        .await
        .expect("empty group id");
    assert_eq!(bad.status, CommandReceiptStatus::Rejected);

    // Setting group trims fields and drops blank optional strings.
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: Some(ThreadGroup {
                id: " grp-1 ".to_owned(),
                name: "  Auth  ".to_owned(),
                icon: Some(" lock ".to_owned()),
                color: Some("   ".to_owned()),
            }),
            expected_group_id: None,
        })
        .await
        .expect("set group");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().group,
        Some(ThreadGroup {
            id: "grp-1".to_owned(),
            name: "Auth".to_owned(),
            icon: Some("lock".to_owned()),
            color: None,
        })
    );

    // Mismatched expected_group_id is rejected with conflict error.
    let conflict = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: Some(ThreadGroup {
                id: "grp-2".to_owned(),
                name: "Billing".to_owned(),
                icon: None,
                color: None,
            }),
            expected_group_id: Some("wrong-id".to_owned()),
        })
        .await
        .expect("conflicting group set");
    assert_eq!(conflict.status, CommandReceiptStatus::Rejected);
    assert!(
        conflict.error.as_deref().unwrap_or("").contains("conflict"),
        "expected conflict error, got {:?}",
        conflict.error
    );
    assert_eq!(
        orch.get_thread_shell(&thread_id).unwrap().unwrap().group.unwrap().id,
        "grp-1"
    );

    // Matching expected_group_id succeeds.
    let ok = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: Some(ThreadGroup {
                id: "grp-2".to_owned(),
                name: "Billing".to_owned(),
                icon: None,
                color: Some("amber".to_owned()),
            }),
            expected_group_id: Some("grp-1".to_owned()),
        })
        .await
        .expect("matching group set");
    assert_eq!(ok.status, CommandReceiptStatus::Accepted);

    // Fork inherits group from source thread.
    let fork_id = ThreadId::generate();
    let fork_receipt = orch
        .dispatch(OrchestrationCommand::ThreadFork {
            command_id: CommandId::generate(),
            source_thread_id: thread_id.clone(),
            new_thread_id: fork_id.clone(),
            up_to_run_id: None,
            title: Some("Forked".to_owned()),
            workspace_mode: None,
            workspace_backend: None,
            side_chat: false,
        })
        .await
        .expect("fork thread");
    assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted);
    let forked = orch.get_thread_shell(&fork_id).unwrap().unwrap();
    assert_eq!(
        forked.group,
        Some(ThreadGroup {
            id: "grp-2".to_owned(),
            name: "Billing".to_owned(),
            icon: None,
            color: Some("amber".to_owned()),
        })
    );

    // Ungroup conflict guard works.
    let bad_ungroup = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: None,
            expected_group_id: Some("grp-1".to_owned()),
        })
        .await
        .expect("bad ungroup");
    assert_eq!(bad_ungroup.status, CommandReceiptStatus::Rejected);
    let good_ungroup = orch
        .dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: None,
            expected_group_id: Some("grp-2".to_owned()),
        })
        .await
        .expect("good ungroup");
    assert_eq!(good_ungroup.status, CommandReceiptStatus::Accepted);
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().group.is_none());
}

#[tokio::test]
async fn organization_fields_persist_across_reopen_and_upgrade_columns() {
    let temp = TempDbPath::new("cgear-thread-org-persist");
    let wake_at = "2099-08-01T12:00:00.000Z";
    let group = ThreadGroup {
        id: "grp-persist".to_owned(),
        name: "Storage".to_owned(),
        icon: Some("database".to_owned()),
        color: Some("teal".to_owned()),
    };

    let thread_id = {
        let orch = make_orchestrator(Database::open(&temp.db).expect("open db"));
        let (_project_id, thread_id) = setup_thread(&orch, "Persisted Thread").await;

        orch.dispatch(OrchestrationCommand::ThreadSnooze {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            until: IsoDateTime::new(wake_at),
        })
        .await
        .unwrap();
        orch.dispatch(OrchestrationCommand::ThreadVisit {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
        orch.dispatch(OrchestrationCommand::ThreadMarkUnread {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .unwrap();
        orch.dispatch(OrchestrationCommand::ThreadTagSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            tags: vec!["sqlite".to_owned(), "persistence".to_owned()],
        })
        .await
        .unwrap();
        orch.dispatch(OrchestrationCommand::ThreadGroupSet {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            group: Some(group.clone()),
            expected_group_id: None,
        })
        .await
        .unwrap();
        thread_id
    };

    let reopened = make_orchestrator(Database::open(&temp.db).expect("reopen db"));
    let shell = reopened.get_thread_shell(&thread_id).unwrap().unwrap();
    assert_eq!(shell.snoozed_until.as_ref().map(IsoDateTime::as_str), Some(wake_at));
    assert!(shell.last_visited_at.is_some());
    assert!(shell.unread_override);
    assert_eq!(shell.tags, vec!["sqlite", "persistence"]);
    assert_eq!(shell.group, Some(group));

    // Verify JSON deserialization without the new fields falls back to defaults.
    let mut value = serde_json::to_value(&shell).unwrap();
    let obj = value.as_object_mut().unwrap();
    obj.remove("snoozedUntil");
    obj.remove("lastVisitedAt");
    obj.remove("unreadOverride");
    obj.remove("tags");
    obj.remove("group");
    let decoded: ThreadShell = serde_json::from_value(value).expect("deserialize defaults");
    assert!(decoded.snoozed_until.is_none());
    assert!(decoded.last_visited_at.is_none());
    assert!(!decoded.unread_override);
    assert!(decoded.tags.is_empty());
    assert!(decoded.group.is_none());
}

#[tokio::test]
async fn shell_snapshot_retains_archived_threads_for_restore() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open memory db"));
    let (_project_id, thread_id) = setup_thread(&orch, "Archive test").await;

    let archive_receipt = orch
        .dispatch(OrchestrationCommand::ThreadArchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("archive dispatch");
    assert_eq!(archive_receipt.status, CommandReceiptStatus::Accepted);

    let snap = orch.get_shell_snapshot().expect("shell snapshot after archive");
    let archived = snap
        .threads
        .iter()
        .find(|t| t.id == thread_id)
        .expect("archived thread must remain in shell snapshot for UI restore");
    assert!(archived.archived_at.is_some());

    let unarchive_receipt = orch
        .dispatch(OrchestrationCommand::ThreadUnarchive {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
        })
        .await
        .expect("unarchive dispatch");
    assert_eq!(unarchive_receipt.status, CommandReceiptStatus::Accepted);

    let restored_snap = orch.get_shell_snapshot().expect("shell snapshot after unarchive");
    let restored = restored_snap
        .threads
        .iter()
        .find(|t| t.id == thread_id)
        .expect("restored thread present");
    assert!(restored.archived_at.is_none());
}

#[tokio::test]
async fn shell_snapshot_hydrates_thread_pull_requests_isolated_per_thread() {
    let orch = make_orchestrator(Database::open_in_memory().expect("open memory db"));
    let (project_id, thread_a) = setup_thread(&orch, "Thread A with PR").await;
    let thread_b = ThreadId::generate();
    let receipt = orch
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_b.clone(),
            project_id: Some(project_id),
            title: "Thread B without PR".to_owned(),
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
        .expect("thread B create");
    assert_eq!(receipt.status, CommandReceiptStatus::Accepted);

    let now = IsoDateTime::new("2026-12-26T00:00:00Z");
    {
        let db = orch.db().lock().expect("db lock");
        cgear_core::ProjectionStore::upsert_thread_pull_request(
            db.connection(),
            &thread_a,
            "github.com",
            "mimiqdev/cgear",
            100,
            "https://github.com/mimiqdev/cgear/pull/100",
            cgear_contracts::PullRequestLinkSource::Created,
            &now,
            None,
        )
        .expect("upsert PR on thread A");
        cgear_core::ProjectionStore::upsert_thread_pull_request(
            db.connection(),
            &thread_a,
            "github.com",
            "mimiqdev/cgear",
            101,
            "https://github.com/mimiqdev/cgear/pull/101",
            cgear_contracts::PullRequestLinkSource::Stack,
            &now,
            None,
        )
        .expect("upsert stack PR on thread A");
        cgear_core::ProjectionStore::unlink_thread_pull_request(
            db.connection(),
            &thread_a,
            "github.com",
            "mimiqdev/cgear",
            101,
        )
        .expect("dismiss stack PR 101");
    }

    let snap = orch.get_shell_snapshot().expect("shell snapshot");
    let shell_a = snap.threads.iter().find(|t| t.id == thread_a).expect("thread A");
    let shell_b = snap.threads.iter().find(|t| t.id == thread_b).expect("thread B");

    assert_eq!(shell_a.pull_requests.len(), 1);
    assert_eq!(shell_a.pull_requests[0].number, 100);
    assert!(shell_b.pull_requests.is_empty());
}
