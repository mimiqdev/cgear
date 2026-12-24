use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use cgear_contracts::{
    Actor, AggregateKind, CommandId, CreationSource, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationEvent, ProjectId, ProjectShell, ProviderInstanceId, RunId, RuntimeMode,
    ShellStreamMessage, ThreadId, ThreadLineage, ThreadShell, ThreadStatus, ThreadStreamMessage,
    TurnItem, TurnItemId,
};
use cgear_core::streams::MAX_THREAD_REPLAY_RAW_BYTES;
use cgear_core::{
    CommandCommit, CommandDecision, Database, EventSink, MAX_THREAD_REPLAY_GAP, PendingEvent,
    ProjectionStore, ShellStream, StreamHub, ThreadStream,
};

struct TempDb {
    path: PathBuf,
    dir: PathBuf,
}

impl TempDb {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "cgear_a48_{name}_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("cgear.db");
        Self { path, dir }
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn make_project(id: &str, title: &str) -> ProjectShell {
    let now = IsoDateTime::now();
    ProjectShell {
        id: ProjectId::new(id),
        title: title.to_owned(),
        workspace_root: format!("/tmp/{id}"),
        default_model_selection: None,
        created_at: now.clone(),
        updated_at: now,
        archived_at: None,
    }
}

fn make_thread(project_id: &str, thread_id: &str, title: &str) -> ThreadShell {
    let now = IsoDateTime::now();
    ThreadShell {
        id: ThreadId::new(thread_id),
        project_id: ProjectId::new(project_id),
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
        lineage: ThreadLineage {
            parent_thread_id: None,
            relationship_to_parent: None,
            root_thread_id: ThreadId::new(thread_id),
        },
        status: ThreadStatus::Idle,
        active_run_id: None,
        latest_run_id: None,
        active_provider_thread_id: None,
        pending_request_count: 0,
        item_count: 0,
        last_error: None,
        latest_message_preview: None,
        created_at: now.clone(),
        updated_at: now,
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
    }
}

fn make_user_item(thread_id: &str, item_id: &str, text: &str) -> TurnItem {
    TurnItem::UserMessage {
        id: TurnItemId::new(item_id),
        thread_id: ThreadId::new(thread_id),
        run_id: None,
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        notification: None,
        sender_thread_id: None,
        text: text.to_owned(),
        attachments: Vec::new(),
        created_at: IsoDateTime::now(),
    }
}

fn commit_event(
    sink: &EventSink,
    aggregate_kind: AggregateKind,
    stream_id: &str,
    command_type: &str,
    event: OrchestrationEvent,
) -> u64 {
    let cmd_id = CommandId::generate();
    let outcome = sink
        .commit_command_with(&cmd_id, |_| {
            Ok(CommandDecision::Commit(CommandCommit {
                command_id: cmd_id.clone(),
                aggregate_kind,
                aggregate_id: stream_id.to_owned(),
                command_type: command_type.to_owned(),
                events: vec![PendingEvent {
                    aggregate_kind,
                    stream_id: stream_id.to_owned(),
                    event,
                }],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        })
        .expect("commit event");
    outcome.receipt.result_sequence
}

fn new_in_memory_harness(
    retention: i64,
) -> (
    Arc<Mutex<Database>>,
    Arc<StreamHub>,
    EventSink,
    ShellStream,
    ThreadStream,
) {
    let db = Arc::new(Mutex::new(Database::open_in_memory().expect("open db")));
    let hub = Arc::new(StreamHub::new());
    let sink = EventSink::new(Arc::clone(&db), Arc::clone(&hub)).with_retention(retention);
    let shell_stream = ShellStream::new(Arc::clone(&db), Arc::clone(&hub));
    let thread_stream = ThreadStream::new(Arc::clone(&db), Arc::clone(&hub));
    (db, hub, sink, shell_stream, thread_stream)
}

#[tokio::test]
async fn fresh_empty_log_handles_cursors_and_pruned_empty_log() {
    let (db, _hub, _sink, shell_stream, thread_stream) = new_in_memory_harness(100);

    // No cursor -> empty snapshot + synchronized(0).
    let mut sub_none = shell_stream.subscribe(None).expect("subscribe none");
    assert!(matches!(
        sub_none.try_recv(),
        Some(ShellStreamMessage::Snapshot { seq: 0, projects, threads }) if projects.is_empty() && threads.is_empty()
    ));
    assert!(matches!(
        sub_none.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 0 })
    ));
    assert!(sub_none.try_recv().is_none());

    // Cursor 0 on fresh empty log -> up-to-date synchronized(0) with no snapshot.
    let mut sub_zero = shell_stream.subscribe(Some(0)).expect("subscribe zero");
    assert!(matches!(
        sub_zero.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 0 })
    ));
    assert!(sub_zero.try_recv().is_none());

    // Future cursor or negative cursor -> snapshot(0) + synchronized(0).
    for cursor in [Some(5), Some(-1)] {
        let mut sub = shell_stream.subscribe(cursor).expect("subscribe stale");
        assert!(matches!(
            sub.try_recv(),
            Some(ShellStreamMessage::Snapshot { seq: 0, .. })
        ));
        assert!(matches!(
            sub.try_recv(),
            Some(ShellStreamMessage::Synchronized { seq: 0 })
        ));
    }

    // Missing thread always returns None regardless of cursor.
    let missing = ThreadId::new("thr_missing");
    for cursor in [None, Some(0), Some(5), Some(-1)] {
        assert!(
            thread_stream
                .subscribe(&missing, cursor)
                .expect("subscribe missing")
                .is_none()
        );
    }

    // If pruned_through_seq advances past 0 on an empty log, cursor 0 must resync via snapshot.
    {
        let mut guard = db.lock().expect("lock db");
        let now = IsoDateTime::now();
        guard
            .transaction(|tx| ProjectionStore::set_pruned_through_seq(tx, 10, &now))
            .expect("set pruned");
    }
    let mut sub_after_prune = shell_stream.subscribe(Some(0)).expect("subscribe after prune");
    assert!(matches!(
        sub_after_prune.try_recv(),
        Some(ShellStreamMessage::Snapshot { seq: 0, .. })
    ));
    assert!(matches!(
        sub_after_prune.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 0 })
    ));
}

#[tokio::test]
async fn stale_cursor_resyncs_snapshot_and_boundary_cursor_replays_cleanly() {
    let (_db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(4);
    let project = make_project("proj_1", "Project 1");
    let seq_p = commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted { project },
    );
    assert_eq!(seq_p, 1);

    let thread = make_thread("proj_1", "thr_1", "t-0");
    commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_1",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: thread.clone(),
        },
    );

    let mut last_seq = 0;
    for i in 1..=6 {
        last_seq = commit_event(
            &sink,
            AggregateKind::Thread,
            "thr_1",
            "item.upsert",
            OrchestrationEvent::TurnItemUpserted {
                item: make_user_item("thr_1", &format!("item_{i}"), &format!("msg {i}")),
            },
        );
    }
    assert_eq!(last_seq, 8);
    // Retention = 4 -> events 1..=4 pruned, events 5..=8 retained.
    let pruned = ProjectionStore::pruned_through_seq(sink.db().lock().unwrap().connection())
        .expect("read pruned");
    assert_eq!(pruned, 4);

    // Stale cursor (< pruned) -> snapshot + synchronized for both shell and thread.
    let mut shell_stale = shell_stream.subscribe(Some(3)).expect("shell stale");
    match shell_stale.try_recv() {
        Some(ShellStreamMessage::Snapshot { seq, projects, threads }) => {
            assert_eq!(seq, 8);
            assert_eq!(projects.len(), 1);
            assert_eq!(threads.len(), 1);
        }
        other => panic!("expected shell snapshot, got {other:?}"),
    }
    assert!(matches!(
        shell_stale.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 8 })
    ));

    let mut thr_stale = thread_stream
        .subscribe(&ThreadId::new("thr_1"), Some(3))
        .expect("thread stale")
        .expect("thread exists");
    match thr_stale.try_recv() {
        Some(ThreadStreamMessage::Snapshot { seq, detail }) => {
            assert_eq!(seq, 8);
            assert_eq!(detail.items.len(), 6);
        }
        other => panic!("expected thread snapshot, got {other:?}"),
    }
    assert!(matches!(
        thr_stale.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq: 8 })
    ));

    // Boundary cursor (== pruned) -> exact replay of (4, 8] + synchronized(8).
    let mut thr_boundary = thread_stream
        .subscribe(&ThreadId::new("thr_1"), Some(4))
        .expect("thread boundary")
        .expect("thread exists");
    let mut replayed_seqs = Vec::new();
    while let Some(msg) = thr_boundary.try_recv() {
        match msg {
            ThreadStreamMessage::ItemUpserted { seq, .. } => replayed_seqs.push(seq),
            ThreadStreamMessage::Synchronized { seq } => {
                assert_eq!(seq, 8);
                break;
            }
            other => panic!("unexpected thread replay msg: {other:?}"),
        }
    }
    assert_eq!(replayed_seqs, vec![5, 6, 7, 8]);

    // Shell boundary replay skips non-shell item events cleanly.
    let mut shell_boundary = shell_stream.subscribe(Some(4)).expect("shell boundary");
    assert!(matches!(
        shell_boundary.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 8 })
    ));
    assert!(shell_boundary.try_recv().is_none());
}

#[tokio::test]
async fn cursor_at_positive_head_skips_snapshot_even_when_pruned_passed_head() {
    let (db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(100);
    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "P1"),
        },
    );
    let head = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_1",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_1", "T1"),
        },
    );
    assert_eq!(head, 2);

    // Simulate pruned_through_seq ahead of head (matches upstream ws.test.ts:3587).
    {
        let mut guard = db.lock().expect("lock db");
        let now = IsoDateTime::now();
        guard
            .transaction(|tx| ProjectionStore::set_pruned_through_seq(tx, head + 10, &now))
            .expect("advance pruned");
    }

    let mut shell_sub = shell_stream.subscribe(Some(head as i64)).expect("shell sub");
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq }) if seq == head
    ));
    assert!(shell_sub.try_recv().is_none());

    let mut thr_sub = thread_stream
        .subscribe(&ThreadId::new("thr_1"), Some(head as i64))
        .expect("thread sub")
        .expect("exists");
    assert!(matches!(
        thr_sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == head
    ));
    assert!(thr_sub.try_recv().is_none());

    // One step behind head still falls back to snapshot because pruned > cursor.
    let mut thr_behind = thread_stream
        .subscribe(&ThreadId::new("thr_1"), Some((head - 1) as i64))
        .expect("thread behind")
        .expect("exists");
    assert!(matches!(
        thr_behind.try_recv(),
        Some(ThreadStreamMessage::Snapshot { seq, .. }) if seq == head
    ));
}

#[tokio::test]
async fn full_prune_preserves_monotonic_latest_seq_and_same_seq_text_deltas() {
    let (db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(100);
    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "P1"),
        },
    );
    let head = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_1",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_1", "T1"),
        },
    );

    // Negative retention must never advance pruned_through_seq past head.
    {
        let mut guard = db.lock().expect("lock db");
        let now = IsoDateTime::now();
        let deleted = guard
            .transaction(|tx| ProjectionStore::prune_old_events(tx, -5, &now))
            .expect("prune negative retention");
        assert_eq!(deleted, head);
        let latest = ProjectionStore::latest_seq(guard.connection()).expect("latest");
        let pruned = ProjectionStore::pruned_through_seq(guard.connection()).expect("pruned");
        assert_eq!(latest, head);
        assert_eq!(pruned, head);
    }

    // Subscribing at the pre-prune cursor falls back to Snapshot with preserved head seq (not 0).
    let mut shell_sub = shell_stream.subscribe(Some(1)).expect("shell sub");
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Snapshot { seq, .. }) if seq == head
    ));
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq }) if seq == head
    ));

    // Thread subscription at head stays up-to-date and receives multiple same-seq TextDeltas.
    let mut thr_sub = thread_stream
        .subscribe(&ThreadId::new("thr_1"), Some(head as i64))
        .expect("thread sub")
        .expect("exists");
    assert!(matches!(
        thr_sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == head
    ));

    for chunk in ["hel", "lo", "!"] {
        sink.emit_ephemeral_delta(
            &ThreadId::new("thr_1"),
            Some(RunId::new("run_1")),
            TurnItemId::new("item_stream"),
            chunk.to_owned(),
            false,
        );
    }
    let mut deltas = Vec::new();
    while let Some(msg) = thr_sub.try_recv() {
        match msg {
            ThreadStreamMessage::TextDelta { seq, delta, .. } => {
                assert_eq!(seq, head);
                deltas.push(delta);
            }
            other => panic!("expected TextDelta, got {other:?}"),
        }
    }
    assert_eq!(deltas, vec!["hel", "lo", "!"]);

    // Subsequent event advances monotonically to head + 1.
    let next_seq = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_1",
        "item.upsert",
        OrchestrationEvent::TurnItemUpserted {
            item: make_user_item("thr_1", "item_after", "after full prune"),
        },
    );
    assert_eq!(next_seq, head + 1);
}

#[tokio::test]
async fn mid_subscription_prune_and_lag_recovery_stay_bounded_and_independent() {
    let (_db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(10);
    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "P1"),
        },
    );
    commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_a",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_a", "A"),
        },
    );
    commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_b",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_b", "B"),
        },
    );

    // Subscribe to thread A at cursor 2 (replaying thr_a's create event at seq 2 is skipped; cursor 2 is caught up with thr_a).
    let mut sub_a = thread_stream
        .subscribe(&ThreadId::new("thr_a"), Some(2))
        .expect("sub a")
        .expect("exists");
    let mut shell_sub = shell_stream.subscribe(Some(3)).expect("shell sub");
    assert!(matches!(
        sub_a.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq: 3 })
    ));
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq: 3 })
    ));

    // Add one item on thr_a and one on thr_b to confirm independent filtering before lag.
    let seq_a1 = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_a",
        "item.upsert",
        OrchestrationEvent::TurnItemUpserted {
            item: make_user_item("thr_a", "item_a1", "hello a"),
        },
    );
    let _seq_b1 = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_b",
        "item.upsert",
        OrchestrationEvent::TurnItemUpserted {
            item: make_user_item("thr_b", "item_b1", "hello b"),
        },
    );
    assert!(matches!(
        sub_a.try_recv(),
        Some(ThreadStreamMessage::ItemUpserted { seq, .. }) if seq == seq_a1
    ));
    // Thread A must not receive thread B's item; shell must not receive either item.
    assert!(sub_a.try_recv().is_none());
    assert!(shell_sub.try_recv().is_none());

    // Overflow broadcast buffers (> 1024) while retention = 10 continuously prunes old events.
    let mut last_seq = 0;
    for i in 0..1_200 {
        last_seq = commit_event(
            &sink,
            AggregateKind::Thread,
            "thr_a",
            "item.upsert",
            OrchestrationEvent::TurnItemUpserted {
                item: make_user_item("thr_a", &format!("burst_a_{i}"), "burst"),
            },
        );
    }
    let mut last_shell_seq = last_seq;
    for i in 0..1_100 {
        last_shell_seq = commit_event(
            &sink,
            AggregateKind::Thread,
            "thr_b",
            "thread.update",
            OrchestrationEvent::ThreadUpdated {
                thread: make_thread("proj_1", "thr_b", &format!("B-{i}")),
            },
        );
    }

    // Both subscriptions recover via authoritative snapshot from projections despite pruning.
    match sub_a.try_recv() {
        Some(ThreadStreamMessage::Snapshot { seq, detail }) => {
            assert_eq!(seq, last_shell_seq);
            assert_eq!(detail.thread.id, ThreadId::new("thr_a"));
        }
        other => panic!("expected thr_a lag recovery snapshot, got {other:?}"),
    }
    assert!(sub_a.try_recv().is_none(), "stale buffered thr_a messages should be skipped");

    match shell_sub.try_recv() {
        Some(ShellStreamMessage::Snapshot { seq, threads, .. }) => {
            assert_eq!(seq, last_shell_seq);
            let b = threads
                .iter()
                .find(|t| t.id == ThreadId::new("thr_b"))
                .expect("thr_b present");
            assert_eq!(b.title, "B-1099");
        }
        other => panic!("expected shell lag recovery snapshot, got {other:?}"),
    }
    assert!(
        shell_sub.try_recv().is_none(),
        "stale buffered shell messages should be skipped"
    );

    // Live events and same-seq TextDelta continue flowing after lag recovery.
    sink.emit_ephemeral_delta(
        &ThreadId::new("thr_a"),
        None,
        TurnItemId::new("live_item"),
        "post-resync".to_owned(),
        false,
    );
    assert!(matches!(
        sub_a.try_recv(),
        Some(ThreadStreamMessage::TextDelta { seq, delta, .. })
            if seq == last_shell_seq && delta == "post-resync"
    ));

    let live_seq = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_a",
        "item.upsert",
        OrchestrationEvent::TurnItemUpserted {
            item: make_user_item("thr_a", "after_resync", "ok"),
        },
    );
    assert_eq!(live_seq, last_shell_seq + 1);
    assert!(matches!(
        sub_a.try_recv(),
        Some(ThreadStreamMessage::ItemUpserted { seq, .. }) if seq == live_seq
    ));
}

#[tokio::test]
async fn deleted_thread_during_replay_and_lag_respects_a43_semantics() {
    let (_db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(100);
    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "P1"),
        },
    );
    let create_seq = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_del",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_del", "To Delete"),
        },
    );

    // Live thread subscription established before deletion.
    let mut thr_sub = thread_stream
        .subscribe(&ThreadId::new("thr_del"), Some(create_seq as i64))
        .expect("sub")
        .expect("exists");
    assert!(matches!(
        thr_sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == create_seq
    ));

    // Delete thread, then flood >1024 events so the subscription lags.
    let delete_seq = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_del",
        "thread.delete",
        OrchestrationEvent::ThreadDeleted {
            thread_id: ThreadId::new("thr_del"),
        },
    );

    // Shell replay from create_seq delivers ThreadRemoved.
    let mut shell_replay = shell_stream
        .subscribe(Some(create_seq as i64))
        .expect("shell replay");
    assert!(matches!(
        shell_replay.try_recv(),
        Some(ShellStreamMessage::ThreadRemoved { seq, thread_id })
            if seq == delete_seq && thread_id == ThreadId::new("thr_del")
    ));
    assert!(matches!(
        shell_replay.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq }) if seq == delete_seq
    ));

    // Subscribing to the deleted thread returns None for all cursor forms.
    for cursor in [None, Some(0), Some(create_seq as i64), Some(delete_seq as i64)] {
        assert!(
            thread_stream
                .subscribe(&ThreadId::new("thr_del"), cursor)
                .expect("sub deleted")
                .is_none()
        );
    }

    // Flood thr_del's broadcast channel via emit_ephemeral_delta to force Lagged on thr_sub.
    for _ in 0..1_200 {
        sink.emit_ephemeral_delta(
            &ThreadId::new("thr_del"),
            None,
            TurnItemId::new("gone"),
            "x".to_owned(),
            false,
        );
    }
    // Lag recovery detects the thread is deleted and terminates cleanly (returns None).
    assert!(thr_sub.recv().await.is_none());
}

#[tokio::test]
async fn replay_raw_byte_budget_bounds_thread_replay_without_false_shell_snapshot() {
    let (_db, _hub, sink, shell_stream, thread_stream) = new_in_memory_harness(1_000);
    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "P1"),
        },
    );
    let base_seq = commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_big",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_big", "Big"),
        },
    );

    // Emit 4 items totaling > MAX_THREAD_REPLAY_RAW_BYTES (1 MiB), well below MAX_THREAD_REPLAY_GAP (256).
    let chunk = "a".repeat((MAX_THREAD_REPLAY_RAW_BYTES as usize / 4) + 1_024);
    let mut head_seq = base_seq;
    for i in 0..4 {
        head_seq = commit_event(
            &sink,
            AggregateKind::Thread,
            "thr_big",
            "item.upsert",
            OrchestrationEvent::TurnItemUpserted {
                item: make_user_item("thr_big", &format!("big_{i}"), &chunk),
            },
        );
    }
    assert!(head_seq - base_seq <= MAX_THREAD_REPLAY_GAP);

    // Thread stream must fall back to Snapshot instead of replaying > 1 MiB of events.
    let mut thr_sub = thread_stream
        .subscribe(&ThreadId::new("thr_big"), Some(base_seq as i64))
        .expect("thread big")
        .expect("exists");
    assert!(matches!(
        thr_sub.try_recv(),
        Some(ThreadStreamMessage::Snapshot { seq, .. }) if seq == head_seq
    ));
    assert!(matches!(
        thr_sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == head_seq
    ));

    // Shell stream filters out turnItemUpserted in SQL, so it replays only Synchronized without a snapshot.
    let mut shell_sub = shell_stream
        .subscribe(Some(base_seq as i64))
        .expect("shell big");
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Synchronized { seq }) if seq == head_seq
    ));
    assert!(shell_sub.try_recv().is_none());
}

#[tokio::test]
async fn materialized_replay_survives_prune_and_wal_concurrent_prune_stays_consistent() {
    let temp = TempDb::new("wal_recovery");
    let db_path = temp.path.clone();
    let db = Arc::new(Mutex::new(Database::open(&db_path).expect("open wal db")));
    let hub = Arc::new(StreamHub::new());
    let sink = EventSink::new(Arc::clone(&db), Arc::clone(&hub)).with_retention(100);
    let shell_stream = ShellStream::new(Arc::clone(&db), Arc::clone(&hub));
    let thread_stream = ThreadStream::new(Arc::clone(&db), Arc::clone(&hub));

    commit_event(
        &sink,
        AggregateKind::Project,
        "proj_1",
        "project.upsert",
        OrchestrationEvent::ProjectUpserted {
            project: make_project("proj_1", "WAL"),
        },
    );
    commit_event(
        &sink,
        AggregateKind::Thread,
        "thr_wal",
        "thread.create",
        OrchestrationEvent::ThreadCreated {
            thread: make_thread("proj_1", "thr_wal", "WAL Thread"),
        },
    );
    for i in 1..=20 {
        commit_event(
            &sink,
            AggregateKind::Thread,
            "thr_wal",
            "item.upsert",
            OrchestrationEvent::TurnItemUpserted {
                item: make_user_item("thr_wal", &format!("wal_{i}"), "data"),
            },
        );
    }

    // Subscribe to replay (5, 22], then prune events <= 12 before draining the subscription.
    let mut sub = thread_stream
        .subscribe(&ThreadId::new("thr_wal"), Some(5))
        .expect("sub")
        .expect("exists");
    {
        let mut guard = db.lock().expect("lock db");
        let now = IsoDateTime::now();
        let deleted = guard
            .transaction(|tx| ProjectionStore::prune_old_events(tx, 10, &now))
            .expect("prune");
        assert!(deleted > 0);
    }

    let mut replayed = 0;
    while let Some(msg) = sub.try_recv() {
        match msg {
            ThreadStreamMessage::ItemUpserted { .. } => replayed += 1,
            ThreadStreamMessage::Synchronized { seq } => {
                assert_eq!(seq, 22);
                break;
            }
            other => panic!("unexpected msg: {other:?}"),
        }
    }
    assert_eq!(replayed, 17);

    // Concurrent WAL prune from a second connection while subscribing repeatedly.
    let pruner_path = db_path.clone();
    let pruner = std::thread::spawn(move || {
        let mut conn = Database::open(&pruner_path).expect("open pruner");
        for retention in [9, 8, 7, 6, 5, 4, 3, 2, 1] {
            let now = IsoDateTime::now();
            let _ = conn.transaction(|tx| ProjectionStore::prune_old_events(tx, retention, &now));
            std::thread::yield_now();
        }
    });

    for _ in 0..20 {
        let mut s = shell_stream.subscribe(Some(1)).expect("shell sub");
        let first = s.try_recv().expect("first shell msg");
        let second = s.try_recv().expect("second shell msg");
        match (first, second) {
            (
                ShellStreamMessage::Snapshot { seq: s1, .. },
                ShellStreamMessage::Synchronized { seq: s2 },
            ) => assert_eq!(s1, s2),
            other => panic!("expected consistent snapshot+synchronized pair, got {other:?}"),
        }
        let mut t = thread_stream
            .subscribe(&ThreadId::new("thr_wal"), Some(1))
            .expect("thread sub")
            .expect("exists");
        let t1 = t.try_recv().expect("first thread msg");
        let t2 = t.try_recv().expect("second thread msg");
        match (t1, t2) {
            (
                ThreadStreamMessage::Snapshot { seq: s1, .. },
                ThreadStreamMessage::Synchronized { seq: s2 },
            ) => assert_eq!(s1, s2),
            other => panic!("expected consistent thread snapshot+synchronized pair, got {other:?}"),
        }
    }
    pruner.join().expect("pruner join");
}

#[tokio::test]
async fn shell_replay_counts_utf8_bytes_and_returns_only_the_current_project() {
    let (_, _, sink, shell, _) = new_in_memory_harness(100);
    let update = |title: &str| {
        commit_event(&sink, AggregateKind::Project, "p", "project.upsert",
            OrchestrationEvent::ProjectUpserted { project: make_project("p", title) })
    };
    let cursor = update("original");
    // Fewer than 8 Mi characters but more than 8 MiB on the wire.
    let title = "界".repeat(1_048_576);
    for _ in 0..3 {
        update(&title);
    }
    let head = update("current");
    let mut sub = shell.subscribe(Some(cursor as i64)).unwrap();
    let Some(ShellStreamMessage::Snapshot { seq, projects, .. }) = sub.try_recv() else {
        panic!("oversize shell replay must fall back to a snapshot");
    };
    assert_eq!(seq, head);
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].title, "current");
    assert!(matches!(sub.try_recv(), Some(ShellStreamMessage::Synchronized { seq }) if seq == head));
    assert!(sub.try_recv().is_none());
}

#[tokio::test]
async fn idle_streams_retry_failed_resync_without_waiting_for_another_event() {
    use tokio::time::{Duration, timeout};
    let (db, hub, sink, shell, threads) = new_in_memory_harness(100);
    commit_event(&sink, AggregateKind::Project, "p", "project.upsert",
        OrchestrationEvent::ProjectUpserted { project: make_project("p", "P") });
    let head = commit_event(&sink, AggregateKind::Thread, "t", "thread.create",
        OrchestrationEvent::ThreadCreated { thread: make_thread("p", "t", "T") });
    let id = ThreadId::new("t");
    let mut shell = shell.subscribe(Some(head as i64)).unwrap();
    let mut thread = threads.subscribe(&id, Some(head as i64)).unwrap().unwrap();
    shell.try_recv().unwrap();
    thread.try_recv().unwrap();
    for _ in 0..2048 {
        hub.publish_shell(ShellStreamMessage::Synchronized { seq: head });
        hub.publish_thread(&id, ThreadStreamMessage::Synchronized { seq: head });
    }
    // An existing transaction temporarily prevents starting the snapshot transaction.
    db.lock().unwrap().connection().execute_batch("BEGIN").unwrap();
    let mut pending = Box::pin(async { tokio::join!(shell.recv(), thread.recv()) });
    assert!(timeout(Duration::from_millis(20), &mut pending).await.is_err());
    db.lock().unwrap().connection().execute_batch("ROLLBACK").unwrap();
    let (shell, thread) = timeout(Duration::from_secs(2), pending).await.expect("idle resync stalled");
    assert!(matches!(shell, Some(ShellStreamMessage::Snapshot { seq, .. }) if seq == head));
    assert!(matches!(thread, Some(ThreadStreamMessage::Snapshot { seq, .. }) if seq == head));
}
