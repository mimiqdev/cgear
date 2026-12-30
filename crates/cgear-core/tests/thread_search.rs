use cgear_contracts::{
    Actor, CreationSource, InteractionMode, IsoDateTime, ModelSelection, ProjectId, ProjectShell,
    ProviderInstanceId, RuntimeMode, ThreadId, ThreadLineage, ThreadShell, ThreadStatus, TurnItem,
    TurnItemId,
};
use cgear_core::{Database, ProjectionStore};

fn make_project(id: &str, root: &str, ts: &str) -> ProjectShell {
    ProjectShell {
        id: ProjectId::new(id),
        title: format!("Project {id}"),
        workspace_root: root.to_owned(),
        project_kind: cgear_contracts::ProjectKind::User,
        default_model_selection: None,
        created_at: IsoDateTime::new(ts),
        updated_at: IsoDateTime::new(ts),
        archived_at: None,
    }
}

fn make_thread(id: &str, project_id: &str, title: &str, updated_at: &str) -> ThreadShell {
    let tid = ThreadId::new(id);
    ThreadShell {
        id: tid.clone(),
        project_id: Some(ProjectId::new(project_id)),
        title: title.to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        provider_instance_id: ProviderInstanceId::new("pi"),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "test-model".to_owned(),
            options: Vec::new(),
        },
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
        lineage: ThreadLineage::root(tid),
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
        created_at: IsoDateTime::new(updated_at),
        updated_at: IsoDateTime::new(updated_at),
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
        context_policy: cgear_contracts::ThreadContextPolicy::Normal,
    }
}

#[test]
fn search_threads_matches_messages_and_titles_dedupes_filters_and_truncates() {
    let mut db = Database::open_in_memory().expect("in-memory db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "/tmp/p1", "2026-01-01T00:00:00Z"),
        )?;
        ProjectionStore::upsert_project(
            tx,
            &make_project("p2", "/tmp/p2", "2026-01-01T00:00:00Z"),
        )?;

        // Thread 1: matches on two messages; latest should win, deduped to 1 hit.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("t1", "p1", "General chat", "2026-01-03T00:00:00Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &TurnItem::UserMessage {
                id: TurnItemId::new("i1"),
                thread_id: ThreadId::new("t1"),
                run_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                notification: None,
                sender_thread_id: None,
                text: "First mention of QuantumWidget in user prompt".to_owned(),
                attachments: Vec::new(),
                created_at: IsoDateTime::new("2026-01-01T00:01:00Z"),
            },
        )?;
        let long_prefix = "prefix ".repeat(20);
        let long_suffix = " suffix".repeat(20);
        ProjectionStore::upsert_turn_item(
            tx,
            &TurnItem::AssistantMessage {
                id: TurnItemId::new("i2"),
                thread_id: ThreadId::new("t1"),
                run_id: None,
                text: format!("{long_prefix}quantumwidget fix completed{long_suffix}"),
                streaming: false,
                created_at: IsoDateTime::new("2026-01-03T00:00:00Z"),
                updated_at: IsoDateTime::new("2026-01-03T00:00:00Z"),
            },
        )?;

        // Thread 2: matches on title only, in project p2, older timestamp.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread(
                "t2",
                "p2",
                "Investigate QuantumWidget latency",
                "2026-01-02T00:00:00Z",
            ),
        )?;

        // Thread 3: archived thread should never appear.
        let mut archived =
            make_thread("t3", "p1", "Archived QuantumWidget", "2026-01-04T00:00:00Z");
        archived.archived_at = Some(IsoDateTime::new("2026-01-04T00:00:00Z"));
        ProjectionStore::upsert_thread(tx, &archived)?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    let all = ProjectionStore::search_threads(db.connection(), "QUANTUMWIDGET", None, 30)
        .expect("search all");
    assert_eq!(all.hits.len(), 2);
    assert_eq!(all.hits[0].thread_id.as_str(), "t1");
    assert_eq!(all.hits[0].item_id.as_ref().map(|id| id.as_str()), Some("i2"));
    assert!(all.hits[0].snippet.contains("quantumwidget fix completed"));
    assert!(all.hits[0].snippet.chars().count() <= 142);

    assert_eq!(all.hits[1].thread_id.as_str(), "t2");
    assert_eq!(all.hits[1].item_id, None);
    assert_eq!(all.hits[1].snippet, "Investigate QuantumWidget latency");

    // Project filter.
    let p2_only = ProjectionStore::search_threads(db.connection(), "quantumwidget", Some("p2"), 30)
        .expect("search p2");
    assert_eq!(p2_only.hits.len(), 1);
    assert_eq!(p2_only.hits[0].thread_id.as_str(), "t2");

    // Limit cap.
    let limited = ProjectionStore::search_threads(db.connection(), "quantumwidget", None, 1)
        .expect("search limited");
    assert_eq!(limited.hits.len(), 1);
    assert_eq!(limited.hits[0].thread_id.as_str(), "t1");

    // Empty query returns empty hits.
    let empty = ProjectionStore::search_threads(db.connection(), "   ", None, 30).expect("empty");
    assert!(empty.hits.is_empty());
}

#[test]
fn search_finds_topic_lead_with_null_project_id() {
    let mut db = Database::open_in_memory().expect("in-memory db");
    db.transaction(|tx| {
        let mut lead = make_thread("t_lead", "ignored", "Roadmap Lead", "2026-01-05T00:00:00Z");
        lead.project_id = None;
        ProjectionStore::upsert_thread(tx, &lead)?;
        ProjectionStore::upsert_turn_item(
            tx,
            &TurnItem::UserMessage {
                id: TurnItemId::new("i_lead"),
                thread_id: ThreadId::new("t_lead"),
                run_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                notification: None,
                sender_thread_id: None,
                text: "Check hyperionbeacon rollout notes".to_owned(),
                attachments: Vec::new(),
                created_at: IsoDateTime::new("2026-01-05T00:00:00Z"),
            },
        )?;
        Ok::<_, anyhow::Error>(())
    })
    .expect("seed lead thread");

    let by_title = ProjectionStore::search_threads(db.connection(), "Roadmap Lead", None, 10)
        .expect("search by title");
    assert_eq!(by_title.hits.len(), 1);
    assert_eq!(by_title.hits[0].thread_id.as_str(), "t_lead");
    assert_eq!(by_title.hits[0].project_id, None);

    let by_msg = ProjectionStore::search_threads(db.connection(), "hyperionbeacon", None, 10)
        .expect("search by message");
    assert_eq!(by_msg.hits.len(), 1);
    assert_eq!(by_msg.hits[0].thread_id.as_str(), "t_lead");
    assert_eq!(by_msg.hits[0].project_id, None);
    assert_eq!(by_msg.hits[0].item_id.as_ref().map(|id| id.as_str()), Some("i_lead"));
}
