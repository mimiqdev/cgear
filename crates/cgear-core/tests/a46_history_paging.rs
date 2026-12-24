use std::collections::HashSet;
use std::path::PathBuf;

use cgear_contracts::{
    Actor, CreationSource, InteractionMode, IsoDateTime, ModelSelection, ProjectId, ProjectShell,
    ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode, SystemNoteLevel, ThreadId,
    ThreadLineage, ThreadShell, ThreadStatus, ToolCallStatus, TurnItem, TurnItemId,
};
use cgear_core::{
    Database, INITIAL_THREAD_HISTORY_POLICY, OLDER_THREAD_HISTORY_MAX_RAW_TURNS,
    OLDER_THREAD_HISTORY_POLICY, ProjectionStore, THREAD_HISTORY_MAX_RAW_TURNS,
    ThreadHistoryPagePolicy,
};
use serde_json::json;

struct TempDb {
    path: PathBuf,
    dir: PathBuf,
}

impl TempDb {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear_a46_{name}_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("cgear.db");
        Self { path, dir }
    }

    fn open(&self) -> Database {
        Database::open(&self.path).expect("open temp sqlite db")
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn model_selection() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("pi"),
        model: "test-model".to_owned(),
        options: Vec::new(),
    }
}

fn seed_project_and_thread(db: &mut Database, project_id: &str, thread_id: &str) {
    let now = IsoDateTime::new("2026-12-23T00:00:00.000Z");
    let pid = ProjectId::new(project_id);
    let tid = ThreadId::new(thread_id);
    db.transaction(|tx| -> anyhow::Result<()> {
        ProjectionStore::upsert_project(
            tx,
            &ProjectShell {
                id: pid.clone(),
                title: "A46 Test Project".to_owned(),
                workspace_root: "/tmp/a46-test".to_owned(),
                default_model_selection: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
            },
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &ThreadShell {
                id: tid.clone(),
                project_id: pid,
                title: "A46 Test Thread".to_owned(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: model_selection(),
                runtime_mode: RuntimeMode::Auto,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage::root(tid.clone()),
                status: ThreadStatus::Idle,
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
                workspace: None,
                link_origin: None,
                handoff: None,
                goal: None,
                queue_held: false,
            },
        )?;
        Ok(())
    })
    .expect("seed project and thread");
}

fn insert_run(
    tx: &rusqlite::Transaction<'_>,
    thread_id: &ThreadId,
    run_id: &str,
    ordinal: u64,
    created_by: Actor,
) {
    let ts = IsoDateTime::new(format!("2026-12-23T00:{:02}:00.000Z", ordinal % 60));
    ProjectionStore::upsert_run(
        tx,
        &RunRecord {
            id: RunId::new(run_id),
            thread_id: thread_id.clone(),
            ordinal,
            status: RunStatus::Completed,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model_selection(),
            runtime_mode: RuntimeMode::Auto,
            interaction_mode: InteractionMode::Default,
            created_by,
            creation_source: match created_by {
                Actor::User => CreationSource::Client,
                Actor::Agent | Actor::System => CreationSource::Server,
            },
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: ts.clone(),
            started_at: Some(ts.clone()),
            completed_at: Some(ts),
            error: None,
            attachments: Vec::new(),
            usage: None,
            queue_order: None,
        },
    )
    .expect("insert run");
}

fn user_msg(
    thread_id: &ThreadId,
    id: &str,
    run_id: Option<&str>,
    created_by: Actor,
    text: &str,
    ts: &str,
) -> TurnItem {
    TurnItem::UserMessage {
        notification: None,
        id: TurnItemId::new(id),
        thread_id: thread_id.clone(),
        run_id: run_id.map(RunId::new),
        created_by,
        creation_source: match created_by {
            Actor::User => CreationSource::Client,
            Actor::Agent | Actor::System => CreationSource::Server,
        },
        sender_thread_id: None,
        text: text.to_owned(),
        attachments: Vec::new(),
        created_at: IsoDateTime::new(ts),
    }
}

fn assistant_msg(
    thread_id: &ThreadId,
    id: &str,
    run_id: Option<&str>,
    text: &str,
    ts: &str,
) -> TurnItem {
    TurnItem::AssistantMessage {
        id: TurnItemId::new(id),
        thread_id: thread_id.clone(),
        run_id: run_id.map(RunId::new),
        text: text.to_owned(),
        streaming: false,
        created_at: IsoDateTime::new(ts),
        updated_at: IsoDateTime::new(ts),
    }
}

fn system_note(
    thread_id: &ThreadId,
    id: &str,
    run_id: Option<&str>,
    message: &str,
    ts: &str,
) -> TurnItem {
    TurnItem::SystemNote {
        id: TurnItemId::new(id),
        thread_id: thread_id.clone(),
        run_id: run_id.map(RunId::new),
        message: message.to_owned(),
        level: SystemNoteLevel::Info,
        created_at: IsoDateTime::new(ts),
    }
}

fn tool_call(
    thread_id: &ThreadId,
    id: &str,
    run_id: Option<&str>,
    output_text: &str,
    ts: &str,
) -> TurnItem {
    TurnItem::ToolCall {
        id: TurnItemId::new(id),
        thread_id: thread_id.clone(),
        run_id: run_id.map(RunId::new),
        native_item_id: None,
        tool_name: "shell".to_owned(),
        input: json!({"cmd": "echo"}),
        output: Some(json!({"stdout": output_text})),
        status: ToolCallStatus::Completed,
        exit_code: Some(0),
        started_at: Some(IsoDateTime::new(ts)),
        completed_at: Some(IsoDateTime::new(ts)),
        updated_at: IsoDateTime::new(ts),
    }
}

fn item_id_str(item: &TurnItem) -> &str {
    match item {
        TurnItem::UserMessage { id, .. }
        | TurnItem::AssistantMessage { id, .. }
        | TurnItem::Reasoning { id, .. }
        | TurnItem::ToolCall { id, .. }
        | TurnItem::RuntimeRequest { id, .. }
        | TurnItem::Error { id, .. }
        | TurnItem::SystemNote { id, .. } => id.as_str(),
    }
}

fn sum_serialized_bytes(items: &[TurnItem]) -> usize {
    items
        .iter()
        .map(|item| serde_json::to_string(item).unwrap().len())
        .sum()
}

fn paginate_all(
    conn: &rusqlite::Connection,
    thread_id: &ThreadId,
    initial_policy: ThreadHistoryPagePolicy,
    older_policy: ThreadHistoryPagePolicy,
) -> (Vec<TurnItem>, Vec<(Option<String>, usize, usize, bool)>) {
    let mut cursor: Option<String> = None;
    let mut pages_oldest_first: Vec<Vec<TurnItem>> = Vec::new();
    let mut seen_cursors: HashSet<String> = HashSet::new();
    let mut meta = Vec::new();

    for step in 0..10_000 {
        let policy = if step == 0 {
            initial_policy
        } else {
            older_policy
        };
        let page = ProjectionStore::list_turn_items_with_policy(
            conn,
            thread_id,
            cursor.as_deref(),
            policy,
        )
        .expect("page query");
        assert_eq!(
            page.encoded_bytes,
            sum_serialized_bytes(&page.items),
            "encoded_bytes must match exact sum of retained serialized items"
        );
        let next_cursor = page.earliest_loaded_item_id.as_ref().map(|id| id.to_string());
        meta.push((
            next_cursor.clone(),
            page.items.len(),
            page.user_turn_count,
            page.has_earlier_items,
        ));
        if page.has_earlier_items {
            let next = next_cursor.expect("has_earlier_items requires cursor");
            assert!(
                cursor.as_deref() != Some(next.as_str()),
                "cursor must strictly advance"
            );
            assert!(
                seen_cursors.insert(next.clone()),
                "cursor must never repeat: {next}"
            );
            cursor = Some(next);
            pages_oldest_first.push(page.items);
        } else {
            pages_oldest_first.push(page.items);
            break;
        }
    }

    pages_oldest_first.reverse();
    let combined: Vec<TurnItem> = pages_oldest_first.into_iter().flatten().collect();
    (combined, meta)
}

#[test]
fn steers_and_mid_run_system_notes_do_not_inflate_user_turns_or_split_turn() {
    let tmp = TempDb::new("steers");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_steers");
    seed_project_and_thread(&mut db, "p_steers", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        // Turn 1: ordinary human turn.
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r1_u", Some("r1"), Actor::User, "turn 1", "2026-12-23T00:01:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "r1_a", Some("r1"), "reply 1", "2026-12-23T00:01:05.000Z"),
        )?;

        // Turn 2: human turn with 12 steers, 4 mid-run system notes, and 12 replies.
        insert_run(tx, &tid, "r2", 2, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r2_u", Some("r2"), Actor::User, "turn 2 start", "2026-12-23T00:02:00.000Z"),
        )?;
        for i in 1..=12 {
            let ts = format!("2026-12-23T00:02:{i:02}.000Z");
            ProjectionStore::upsert_turn_item(
                tx,
                &user_msg(&tid, &format!("r2_steer_{i:02}"), Some("r2"), Actor::User, "steer", &ts),
            )?;
            if i % 3 == 0 {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &system_note(&tid, &format!("r2_note_{i:02}"), Some("r2"), "mid-run note", &ts),
                )?;
            }
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(&tid, &format!("r2_a_{i:02}"), Some("r2"), "steer reply", &ts),
            )?;
        }
        Ok(())
    })
    .unwrap();

    let policy = ThreadHistoryPagePolicy {
        max_user_turns: 1,
        max_items: 50,
        max_turn_items: 100,
        max_encoded_bytes: 1_048_576,
        max_raw_turns: 150,
        trim_unmatched_turn: true,
    };

    let page1 = ProjectionStore::list_turn_items_with_policy(db.connection(), &tid, None, policy).unwrap();
    assert_eq!(page1.user_turn_count, 1, "steers and mid-run notes must not count as extra user turns");
    let fixed = ProjectionStore::list_turn_items_page(db.connection(), &tid, None, 28).unwrap();
    assert_eq!(fixed.user_turn_count, 0, "the opening item precedes the page");
    let older = ProjectionStore::list_turn_items_page(db.connection(), &tid, Some("r2_u"), 8).unwrap();
    assert_eq!(older.user_turn_count, 1);
    assert_eq!(page1.items.len(), 1 + 12 + 4 + 12, "entire turn 2 including steers must remain intact");
    assert_eq!(item_id_str(&page1.items[0]), "r2_u");
    assert!(page1.has_earlier_items);

    let page2 = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        page1.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
        policy,
    )
    .unwrap();
    assert_eq!(page2.user_turn_count, 1);
    assert_eq!(page2.items.len(), 2);
    assert_eq!(item_id_str(&page2.items[0]), "r1_u");
    assert_eq!(item_id_str(&page2.items[1]), "r1_a");
    assert!(!page2.has_earlier_items);
}

#[test]
fn cross_page_steer_is_not_misclassified_as_human_turn_start() {
    let tmp = TempDb::new("cross_page_steer");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_cross_steer");
    seed_project_and_thread(&mut db, "p_cross_steer", tid.as_str());

    let pad = "x".repeat(2_000);
    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r1_u", Some("r1"), Actor::User, &format!("start {pad}"), "2026-12-23T00:01:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &tool_call(&tid, "r1_tool", Some("r1"), &pad, "2026-12-23T00:01:10.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r1_steer", Some("r1"), Actor::User, "late steer", "2026-12-23T00:01:20.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "r1_a", Some("r1"), "final", "2026-12-23T00:01:30.000Z"),
        )?;
        Ok(())
    })
    .unwrap();

    // Byte budget admits r1_a + r1_steer only, leaving r1_u in an earlier page.
    let policy = ThreadHistoryPagePolicy {
        max_user_turns: 10,
        max_items: 1,
        max_turn_items: 10,
        max_encoded_bytes: 1_500,
        max_raw_turns: 300,
        trim_unmatched_turn: false,
    };
    let page1 = ProjectionStore::list_turn_items_with_policy(db.connection(), &tid, None, policy).unwrap();
    let ids1: Vec<&str> = page1.items.iter().map(item_id_str).collect();
    assert_eq!(ids1, vec!["r1_steer", "r1_a"]);
    assert_eq!(page1.user_turn_count, 0, "steer whose run started earlier must not count as a user turn");
    assert!(page1.has_earlier_items);

    let (all, _) = paginate_all(db.connection(), &tid, policy, policy);
    let all_ids: Vec<&str> = all.iter().map(item_id_str).collect();
    assert_eq!(all_ids, vec!["r1_u", "r1_tool", "r1_steer", "r1_a"]);
}

#[test]
fn agent_only_thread_uses_max_items_not_max_turn_items() {
    let tmp = TempDb::new("agent_only");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_agent_only");
    seed_project_and_thread(&mut db, "p_agent_only", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        for run_idx in 1..=60 {
            let rid = format!("wake_{run_idx:03}");
            let ts = format!("2026-12-23T00:{:02}:00.000Z", run_idx % 60);
            insert_run(tx, &tid, &rid, run_idx, Actor::Agent);
            if run_idx % 2 == 0 {
                // Notification-started wake turn (SystemNote is the run's first input).
                ProjectionStore::upsert_turn_item(
                    tx,
                    &system_note(&tid, &format!("n_{run_idx:03}"), Some(&rid), "wake notice", &ts),
                )?;
            } else {
                // Agent-authored wake UserMessage.
                ProjectionStore::upsert_turn_item(
                    tx,
                    &user_msg(&tid, &format!("au_{run_idx:03}"), Some(&rid), Actor::Agent, "wake prompt", &ts),
                )?;
            }
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(&tid, &format!("aa_{run_idx:03}"), Some(&rid), "wake reply", &ts),
            )?;
        }
        Ok(())
    })
    .unwrap();

    let fixed = ProjectionStore::list_turn_items_page(db.connection(), &tid, None, 120).unwrap();
    assert_eq!(fixed.user_turn_count, 0);
    // 120 items total, 0 human user turns: INITIAL max_items=75 (not max_turn_items=500).
    let page1 = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        None,
        INITIAL_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    assert_eq!(page1.user_turn_count, 0);
    assert_eq!(page1.items.len(), INITIAL_THREAD_HISTORY_POLICY.max_items);
    assert!(page1.has_earlier_items);

    let (all, _) = paginate_all(
        db.connection(),
        &tid,
        INITIAL_THREAD_HISTORY_POLICY,
        OLDER_THREAD_HISTORY_POLICY,
    );
    assert_eq!(all.len(), 120);
}

#[test]
fn raw_turn_budget_counts_agent_wakes_and_first_system_note_only() {
    let tmp = TempDb::new("raw_turns");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_raw_turns");
    seed_project_and_thread(&mut db, "p_raw_turns", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        // Opening human turn at ordinal 1 so turn_limit is enabled (matching upstream).
        insert_run(tx, &tid, "r_human", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "u_human", Some("r_human"), Actor::User, "hi", "2026-12-23T00:00:01.000Z"),
        )?;
        // Standalone system notes (run_id = None) must NOT count toward raw turns.
        for i in 1..=5 {
            ProjectionStore::upsert_turn_item(
                tx,
                &system_note(&tid, &format!("standalone_{i}"), None, "info", "2026-12-23T00:00:02.000Z"),
            )?;
        }
        // 4 wake runs: 2 started by Agent UserMessage, 2 started by SystemNote (plus mid-run SystemNote).
        for i in 1..=4 {
            let rid = format!("wake_{i}");
            insert_run(tx, &tid, &rid, (i + 1) as u64, Actor::Agent);
            let ts = format!("2026-12-23T00:0{i}:00.000Z");
            if i % 2 == 1 {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &user_msg(&tid, &format!("wake_u_{i}"), Some(&rid), Actor::Agent, "wake", &ts),
                )?;
            } else {
                ProjectionStore::upsert_turn_item(
                    tx,
                    &system_note(&tid, &format!("wake_n_{i}"), Some(&rid), "wake note", &ts),
                )?;
            }
            ProjectionStore::upsert_turn_item(
                tx,
                &system_note(&tid, &format!("wake_mid_{i}"), Some(&rid), "mid note", &ts),
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(&tid, &format!("wake_a_{i}"), Some(&rid), "ok", &ts),
            )?;
        }
        Ok(())
    })
    .unwrap();

    // Explicit raw-turn cap of 2 stops right after wake_3 (wake_4 + wake_3 = 2 raw turns).
    let policy = ThreadHistoryPagePolicy {
        max_user_turns: 10,
        max_items: 50,
        max_turn_items: 50,
        max_encoded_bytes: 1_048_576,
        max_raw_turns: 2,
        trim_unmatched_turn: false,
    };
    let page = ProjectionStore::list_turn_items_with_policy(db.connection(), &tid, None, policy)
        .unwrap();
    let ids: Vec<&str> = page.items.iter().map(item_id_str).collect();
    assert_eq!(
        ids,
        vec![
            "wake_u_3",
            "wake_mid_3",
            "wake_a_3",
            "wake_n_4",
            "wake_mid_4",
            "wake_a_4",
        ]
    );
    assert_eq!(page.user_turn_count, 0);
    assert!(page.has_earlier_items);

    // Default constants match upstream 150 / 300.
    assert_eq!(THREAD_HISTORY_MAX_RAW_TURNS, 150);
    assert_eq!(OLDER_THREAD_HISTORY_MAX_RAW_TURNS, 300);
}

#[test]
fn initial_policy_stops_at_150_raw_turns_and_trims_while_older_policy_allows_300() {
    let tmp = TempDb::new("raw_turn_defaults");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_raw_defaults");
    seed_project_and_thread(&mut db, "p_raw_defaults", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r_human", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "u_human", Some("r_human"), Actor::User, "origin", "2026-12-23T00:00:00.000Z"),
        )?;
        for i in 1..=180 {
            let rid = format!("w_{i:03}");
            insert_run(tx, &tid, &rid, (i + 1) as u64, Actor::Agent);
            ProjectionStore::upsert_turn_item(
                tx,
                &system_note(&tid, &format!("wn_{i:03}"), Some(&rid), "wake", "2026-12-23T00:01:00.000Z"),
            )?;
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(&tid, &format!("wa_{i:03}"), Some(&rid), "done", "2026-12-23T00:01:01.000Z"),
            )?;
        }
        Ok(())
    })
    .unwrap();

    // 180 wake turns > INITIAL max_raw_turns (150), so user_turn_count == 0 and trim_unmatched_turn trims to 75.
    let initial = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        None,
        INITIAL_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    assert_eq!(initial.user_turn_count, 0);
    assert_eq!(initial.items.len(), INITIAL_THREAD_HISTORY_POLICY.max_items);
    assert_eq!(initial.encoded_bytes, sum_serialized_bytes(&initial.items));
    assert!(initial.has_earlier_items);

    // Remaining 142.5 wake turns + u_human fit under OLDER max_raw_turns (300).
    let older = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        initial.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
        OLDER_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    assert_eq!(older.user_turn_count, 1);
    assert_eq!(item_id_str(&older.items[0]), "u_human");
    assert!(!older.has_earlier_items);
    assert_eq!(initial.items.len() + older.items.len(), 1 + 180 * 2);
}

#[test]
fn oversized_items_advance_without_deadlock_gap_or_duplication() {
    let tmp = TempDb::new("oversized");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_oversized");
    seed_project_and_thread(&mut db, "p_oversized", tid.as_str());

    let huge = "H".repeat(20_000);
    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "i_1_small", Some("r1"), Actor::User, "old small", "2026-12-23T00:01:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &tool_call(&tid, "i_2_huge", Some("r1"), &huge, "2026-12-23T00:01:01.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "i_3_huge", Some("r1"), Actor::User, &huge, "2026-12-23T00:01:02.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "i_4_small", Some("r1"), "new small", "2026-12-23T00:01:03.000Z"),
        )?;
        Ok(())
    })
    .unwrap();

    let policy = ThreadHistoryPagePolicy {
        max_user_turns: 10,
        max_items: 50,
        max_turn_items: 50,
        max_encoded_bytes: 2_048,
        max_raw_turns: 150,
        trim_unmatched_turn: true,
    };

    let (all, meta) = paginate_all(db.connection(), &tid, policy, policy);
    assert_eq!(meta.len(), 4, "expected 4 single-item pages");
    let ids: Vec<&str> = all.iter().map(item_id_str).collect();
    assert_eq!(ids, vec!["i_1_small", "i_2_huge", "i_3_huge", "i_4_small"]);

    // Thread-scoped single-item hydration returns the omitted huge item for the owning thread only.
    let other_tid = ThreadId::new("t_other");
    seed_project_and_thread(&mut db, "p_other", other_tid.as_str());
    let hydrated =
        ProjectionStore::get_turn_item_for_thread(db.connection(), &tid, &TurnItemId::new("i_2_huge"))
            .unwrap();
    assert!(hydrated.is_some());
    assert_eq!(item_id_str(&hydrated.unwrap()), "i_2_huge");
    let cross_thread = ProjectionStore::get_turn_item_for_thread(
        db.connection(),
        &other_tid,
        &TurnItemId::new("i_2_huge"),
    )
    .unwrap();
    assert!(cross_thread.is_none());
}

#[test]
fn long_single_human_turn_trims_cold_open_then_loads_rest_with_max_turn_items() {
    let tmp = TempDb::new("long_single_turn");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_long_turn");
    seed_project_and_thread(&mut db, "p_long_turn", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "u_000", Some("r1"), Actor::User, "big task", "2026-12-23T00:00:00.000Z"),
        )?;
        for i in 1..=600 {
            ProjectionStore::upsert_turn_item(
                tx,
                &tool_call(
                    &tid,
                    &format!("tc_{i:03}"),
                    Some("r1"),
                    "ok",
                    "2026-12-23T00:00:01.000Z",
                ),
            )?;
        }
        Ok(())
    })
    .unwrap();

    let initial = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        None,
        INITIAL_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    assert_eq!(initial.items.len(), INITIAL_THREAD_HISTORY_POLICY.max_items);
    assert_eq!(initial.user_turn_count, 0);
    assert_eq!(initial.encoded_bytes, sum_serialized_bytes(&initial.items));
    assert!(initial.has_earlier_items);

    let older = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        initial.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
        OLDER_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    assert_eq!(older.items.len(), 526);
    assert_eq!(older.user_turn_count, 1);
    assert_eq!(item_id_str(&older.items[0]), "u_000");
    assert!(!older.has_earlier_items);
}

#[test]
fn jump_until_item_keeps_human_turn_whole_and_stops_at_standalone_target() {
    let tmp = TempDb::new("jump");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_jump");
    seed_project_and_thread(&mut db, "p_jump", tid.as_str());

    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r1_u", Some("r1"), Actor::User, "first", "2026-12-23T00:01:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "r1_a", Some("r1"), "reply 1", "2026-12-23T00:01:05.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &system_note(&tid, "n_standalone", None, "between", "2026-12-23T00:01:10.000Z"),
        )?;
        insert_run(tx, &tid, "r2", 2, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r2_u", Some("r2"), Actor::User, "second", "2026-12-23T00:02:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &tool_call(&tid, "r2_tool", Some("r2"), "done", "2026-12-23T00:02:05.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r2_steer", Some("r2"), Actor::User, "steer", "2026-12-23T00:02:06.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "r2_a", Some("r2"), "reply 2", "2026-12-23T00:02:10.000Z"),
        )?;
        Ok(())
    })
    .unwrap();

    // Jumping to r2_tool includes the opening human UserMessage r2_u (but not n_standalone or r1).
    let jumped_turn =
        ProjectionStore::list_turn_items_until_item(db.connection(), &tid, None, "r2_tool").unwrap();
    let turn_ids: Vec<&str> = jumped_turn.items.iter().map(item_id_str).collect();
    assert_eq!(turn_ids, vec!["r2_u", "r2_tool", "r2_steer", "r2_a"]);
    assert_eq!(jumped_turn.user_turn_count, 1, "steer must not inflate jump user_turn_count");
    assert!(jumped_turn.has_earlier_items);

    // Jumping to a standalone SystemNote stops right at that note.
    let jumped_note =
        ProjectionStore::list_turn_items_until_item(db.connection(), &tid, None, "n_standalone").unwrap();
    let note_ids: Vec<&str> = jumped_note.items.iter().map(item_id_str).collect();
    assert_eq!(
        note_ids,
        vec!["n_standalone", "r2_u", "r2_tool", "r2_steer", "r2_a"]
    );
    assert!(jumped_note.has_earlier_items);

    // Cross-thread before_item_id returns empty safely.
    let other_tid = ThreadId::new("t_jump_other");
    seed_project_and_thread(&mut db, "p_jump_other", other_tid.as_str());
    let bad_cursor =
        ProjectionStore::list_turn_items_until_item(db.connection(), &other_tid, Some("r2_a"), "r2_tool")
            .unwrap();
    assert!(bad_cursor.items.is_empty());
    assert!(!bad_cursor.has_earlier_items);
}

#[test]
fn jump_until_item_retains_target_when_turn_start_exceeds_jump_byte_budget() {
    let tmp = TempDb::new("jump_oversized");
    let mut db = tmp.open();
    let tid = ThreadId::new("t_jump_oversized");
    seed_project_and_thread(&mut db, "p_jump_oversized", tid.as_str());

    let huge_prompt = "P".repeat(9 * 1_048_576);
    db.transaction(|tx| -> anyhow::Result<()> {
        insert_run(tx, &tid, "r1", 1, Actor::User);
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(&tid, "r1_huge_u", Some("r1"), Actor::User, &huge_prompt, "2026-12-23T00:01:00.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &tool_call(&tid, "r1_target", Some("r1"), "ok", "2026-12-23T00:01:05.000Z"),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(&tid, "r1_a", Some("r1"), "final", "2026-12-23T00:01:10.000Z"),
        )?;
        Ok(())
    })
    .unwrap();

    let jumped =
        ProjectionStore::list_turn_items_until_item(db.connection(), &tid, None, "r1_target").unwrap();
    let ids: Vec<&str> = jumped.items.iter().map(item_id_str).collect();
    assert_eq!(ids, vec!["r1_target", "r1_a"]);
    assert!(jumped.has_earlier_items, "oversized opening prompt remains on next page");

    let next = ProjectionStore::list_turn_items_with_policy(
        db.connection(),
        &tid,
        jumped.earliest_loaded_item_id.as_ref().map(TurnItemId::as_str),
        OLDER_THREAD_HISTORY_POLICY,
    )
    .unwrap();
    let next_ids: Vec<&str> = next.items.iter().map(item_id_str).collect();
    assert_eq!(next_ids, vec!["r1_huge_u"]);
    assert!(!next.has_earlier_items);
}

#[test]
fn pagination_is_complete_and_stable_across_database_restart() {
    let tmp = TempDb::new("restart");
    let tid = ThreadId::new("t_restart");

    {
        let mut db = tmp.open();
        seed_project_and_thread(&mut db, "p_restart", tid.as_str());
        db.transaction(|tx| -> anyhow::Result<()> {
            for turn in 1..=6 {
                let rid = format!("r{turn}");
                let ts = format!("2026-12-23T00:{turn:02}:00.000Z");
                insert_run(tx, &tid, &rid, turn as u64, Actor::User);
                ProjectionStore::upsert_turn_item(
                    tx,
                    &user_msg(&tid, &format!("u_{turn}"), Some(&rid), Actor::User, "prompt", &ts),
                )?;
                if turn % 2 == 0 {
                    ProjectionStore::upsert_turn_item(
                        tx,
                        &user_msg(&tid, &format!("s_{turn}"), Some(&rid), Actor::User, "steer", &ts),
                    )?;
                }
                ProjectionStore::upsert_turn_item(
                    tx,
                    &system_note(&tid, &format!("n_{turn}"), Some(&rid), "note", &ts),
                )?;
                ProjectionStore::upsert_turn_item(
                    tx,
                    &assistant_msg(&tid, &format!("a_{turn}"), Some(&rid), "reply", &ts),
                )?;
            }
            // In-place update must preserve original ordinal across restart.
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(&tid, "a_2", Some("r2"), "reply updated", "2026-12-23T00:09:00.000Z"),
            )?;
            Ok(())
        })
        .unwrap();
    }

    let policy = ThreadHistoryPagePolicy {
        max_user_turns: 2,
        max_items: 20,
        max_turn_items: 20,
        max_encoded_bytes: 1_048_576,
        max_raw_turns: 150,
        trim_unmatched_turn: true,
    };

    let (before_items, before_meta) = {
        let db = tmp.open();
        let expected = ProjectionStore::list_turn_items(db.connection(), &tid).unwrap();
        let (all, meta) = paginate_all(db.connection(), &tid, policy, policy);
        assert_eq!(all, expected);
        (all, meta)
    };

    // Reopen the SQLite file from disk to verify restart determinism.
    let (after_items, after_meta) = {
        let db = tmp.open();
        let (all, meta) = paginate_all(db.connection(), &tid, policy, policy);
        (all, meta)
    };

    assert_eq!(before_items, after_items);
    assert_eq!(before_meta, after_meta);
}
