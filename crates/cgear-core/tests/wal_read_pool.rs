use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use cgear_contracts::{
    Actor, AggregateKind, CreationSource, InteractionMode, IsoDateTime, ModelSelection,
    OrchestrationEvent, ProjectId, ProjectShell, ProviderInstanceId, RunId, RunRecord, RunStatus,
    RuntimeMode, ShellStreamMessage, ThreadId, ThreadLineage, ThreadShell, ThreadStatus,
    ThreadStreamMessage, TurnItem, TurnItemId,
};
use cgear_core::{
    DEFAULT_READ_POOL_SIZE, Database, InternalWrite, Orchestrator, OrchestratorConfig, PendingEvent,
};

struct TempDir {
    path: std::path::PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn test_model() -> ModelSelection {
    ModelSelection {
        instance_id: ProviderInstanceId::new("inst_wal"),
        model: "wal-model".to_owned(),
        options: Vec::new(),
    }
}

fn seed_thread(orch: &Orchestrator, project_id: &str, thread_id: &str, run_id: &str, text: &str) {
    let now = IsoDateTime::now();
    let pid = ProjectId::new(project_id);
    let tid = ThreadId::new(thread_id);
    let rid = RunId::new(run_id);
    orch.event_sink()
        .write_internal_with(|_| {
            Ok(InternalWrite {
                events: vec![
                    PendingEvent {
                        aggregate_kind: AggregateKind::Project,
                        stream_id: pid.to_string(),
                        event: OrchestrationEvent::ProjectUpserted {
                            project: ProjectShell {
                                id: pid.clone(),
                                title: "WAL Test Project".to_owned(),
                                workspace_root: "/tmp/wal-test".to_owned(),
                                project_kind: cgear_contracts::ProjectKind::User,
                                default_model_selection: Some(test_model()),
                                created_at: now.clone(),
                                updated_at: now.clone(),
                                archived_at: None,
                            },
                        },
                    },
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: tid.to_string(),
                        event: OrchestrationEvent::ThreadCreated {
                            thread: ThreadShell {
                                id: tid.clone(),
                                project_id: Some(pid.clone()),
                                title: "WAL concurrency thread".to_owned(),
                                created_by: Actor::User,
                                creation_source: CreationSource::Client,
                                provider_instance_id: ProviderInstanceId::new("inst_wal"),
                                model_selection: test_model(),
                                runtime_mode: RuntimeMode::FullAccess,
                                interaction_mode: InteractionMode::Default,
                                lineage: ThreadLineage::root(tid.clone()),
                                status: ThreadStatus::Idle,
                                active_activity: None,
                                active_run_id: None,
                                latest_run_id: Some(rid.clone()),
                                active_provider_thread_id: None,
                                pending_request_count: 0,
                                item_count: 1,
                                last_error: None,
                                latest_message_preview: Some(text.to_owned()),
                                created_at: now.clone(),
                                updated_at: now.clone(),
                                archived_at: None,
                                workspace: None,
                                link_origin: None,
                                handoff: None,
                                pinned_at: None,
                                goal: None,
                                queue_held: false,
                                limit_recovery: None,
                                settled_override: None,
                                settled_at: None,
                                unsettled_at: None,
                                snoozed_until: None,
                                last_visited_at: None,
                                last_activity_at: None,
                                unread_override: false,
                                tags: Vec::new(),
                                group: None,
                                side_chat: false,
                                forked_from_thread_id: None,
                                forked_from_run_id: None,
                                issues: Vec::new(),
                                pull_requests: Vec::new(),
                                session_epoch: 1,
                                attached_topic_id: None,
                                context_policy: cgear_contracts::ThreadContextPolicy::Normal,
                            },
                        },
                    },
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: tid.to_string(),
                        event: OrchestrationEvent::RunUpdated {
                            run: RunRecord {
                                id: rid.clone(),
                                thread_id: tid.clone(),
                                ordinal: 1,
                                status: RunStatus::Completed,
                                provider_instance_id: ProviderInstanceId::new("inst_wal"),
                                model_selection: test_model(),
                                runtime_mode: RuntimeMode::FullAccess,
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
                                output_schema: None,
                                structured_output: None,
                                fresh_context: false,
                                delegation_grant: None,
                            },
                        },
                    },
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: tid.to_string(),
                        event: OrchestrationEvent::TurnItemUpserted {
                            item: TurnItem::AssistantMessage {
                                id: TurnItemId::new(format!("itm_{thread_id}_1")),
                                thread_id: tid.clone(),
                                run_id: Some(rid),
                                text: text.to_owned(),
                                streaming: false,
                                created_at: now.clone(),
                                updated_at: now,
                            },
                        },
                    },
                ],
                ..Default::default()
            })
        })
        .expect("seed thread");
}

#[test]
fn file_backed_reader_pool_configures_read_only_wal_pragmas() {
    let dir = TempDir::new("cgear-wal-pragmas");
    let db = Database::open(dir.path.join("cgear.db")).expect("open file db");
    assert!(db.read_pool().is_pooled());

    db.with_read_connection(|conn| {
        let query_only: i64 = conn.pragma_query_value(None, "query_only", |r| r.get(0))?;
        let busy_timeout: i64 = conn.pragma_query_value(None, "busy_timeout", |r| r.get(0))?;
        let cache_size: i64 = conn.pragma_query_value(None, "cache_size", |r| r.get(0))?;
        let temp_store: i64 = conn.pragma_query_value(None, "temp_store", |r| r.get(0))?;
        assert_eq!(query_only, 1, "read connection must enable query_only=ON");
        assert_eq!(busy_timeout, 5_000, "read connection must set busy_timeout=5000");
        assert_eq!(cache_size, -16_000, "read connection must set cache_size=-16000");
        assert_eq!(temp_store, 2, "read connection must set temp_store=MEMORY");

        let write_attempt = conn.execute(
            "INSERT INTO environment_meta (key, value, updated_at) VALUES ('k', 'v', '2026-12-26T00:00:00.000Z')",
            [],
        );
        assert!(write_attempt.is_err(), "read-only connection must reject writes");
        Ok(())
    })
    .expect("verify reader pragmas");
}

#[test]
fn concurrent_readers_and_delta_emission_do_not_block_on_active_write_transaction() {
    let dir = TempDir::new("cgear-wal-concurrent");
    let db = Database::open(dir.path.join("cgear.db")).expect("open file db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    seed_thread(&orch, "proj_1", "thr_1", "run_1", "initial committed message");

    let tid = ThreadId::new("thr_1");
    let committed_seq = orch
        .get_shell_snapshot()
        .expect("initial shell snapshot")
        .seq;
    assert!(committed_seq > 0);

    // Deterministic barrier: writer enters an active write transaction and waits until
    // all readers and the ephemeral delta emitter have ALREADY completed their work.
    // If any reader or emit_ephemeral_delta tried to lock the writer mutex, this would deadlock.
    let writer_in_tx = Arc::new(Barrier::new(2));
    let readers_finished = Arc::new(Barrier::new(2));

    let writer_orch = orch.clone();
    let w_entered = Arc::clone(&writer_in_tx);
    let w_release = Arc::clone(&readers_finished);
    let writer = thread::spawn(move || {
        let mut guard = writer_orch.db().lock().expect("lock writer");
        let tx = guard
            .connection_mut()
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .expect("begin immediate write tx");
        tx.execute(
            "UPDATE threads SET title = 'uncommitted title' WHERE id = 'thr_1'",
            [],
        )
        .expect("uncommitted update");
        w_entered.wait();
        // Hold write lock open until readers prove they finished without blocking.
        w_release.wait();
        tx.commit().expect("commit write tx");
    });

    // Wait until writer definitely holds BOTH the Rust Mutex<Database> and SQLite write lock.
    writer_in_tx.wait();

    // Subscribe to live deltas before emitting.
    let mut sub = orch
        .subscribe_thread(&tid, Some(committed_seq as i64))
        .expect("subscribe thread while writer holds lock")
        .expect("thread exists");
    assert!(matches!(
        sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == committed_seq
    ));

    // All read APIs must succeed while the writer holds the active transaction,
    // and must observe the last COMMITTED state (never the uncommitted update).
    let snap = orch.get_shell_snapshot().expect("shell snapshot during write tx");
    assert_eq!(snap.threads.len(), 1);
    assert_eq!(snap.threads[0].title, "WAL concurrency thread");

    let detail = orch
        .get_thread_detail(&tid)
        .expect("thread detail during write tx")
        .expect("thread detail present");
    assert_eq!(detail.thread.title, "WAL concurrency thread");
    assert_eq!(detail.items.len(), 1);

    let page = orch
        .get_thread_items_page(&tid, None, 20)
        .expect("items page during write tx")
        .expect("items page present");
    assert_eq!(page.items.len(), 1);

    let search = orch
        .search_threads("initial committed", None, 10)
        .expect("search during write tx");
    assert_eq!(search.hits.len(), 1);

    let mut shell_sub = orch
        .subscribe_shell(None)
        .expect("shell stream subscribe during write tx");
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Snapshot { threads, .. }) if threads[0].title == "WAL concurrency thread"
    ));

    // Ephemeral delta emission must also succeed without acquiring the writer lock.
    orch.event_sink().emit_ephemeral_delta(
        &tid,
        Some(RunId::new("run_1")),
        TurnItemId::new("itm_stream"),
        "hello".to_owned(),
        false,
    );
    assert!(matches!(
        sub.try_recv(),
        Some(ThreadStreamMessage::TextDelta { seq, delta, .. })
            if seq == committed_seq && delta == "hello"
    ));

    // Release the writer so it commits.
    readers_finished.wait();
    writer.join().expect("writer join");

    // Read-after-write visibility must immediately observe the committed update.
    let updated = orch
        .get_thread_shell(&tid)
        .expect("read after commit")
        .expect("thread exists");
    assert_eq!(updated.title, "uncommitted title");
}

#[test]
fn read_pool_handles_more_concurrent_readers_than_pool_size() {
    let dir = TempDir::new("cgear-wal-pool-bound");
    let db = Database::open(dir.path.join("cgear.db")).expect("open file db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    seed_thread(&orch, "proj_p", "thr_p", "run_p", "bounded pool payload");

    let reader_count = DEFAULT_READ_POOL_SIZE * 2;
    let start = Arc::new(Barrier::new(reader_count));
    let mut handles = Vec::with_capacity(reader_count);

    for _ in 0..reader_count {
        let o = orch.clone();
        let b = Arc::clone(&start);
        handles.push(thread::spawn(move || {
            b.wait();
            for _ in 0..25 {
                let snap = o.get_shell_snapshot().expect("snapshot");
                assert_eq!(snap.threads.len(), 1);
                let detail = o
                    .get_thread_detail(&ThreadId::new("thr_p"))
                    .expect("detail")
                    .expect("exists");
                assert_eq!(detail.items.len(), 1);
            }
        }));
    }

    for h in handles {
        h.join().expect("reader thread");
    }
}

#[test]
fn read_after_write_visibility_via_event_sink_updates_delta_seq() {
    let dir = TempDir::new("cgear-wal-raw");
    let db = Database::open(dir.path.join("cgear.db")).expect("open file db");
    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    seed_thread(&orch, "proj_r", "thr_r", "run_r", "first");

    let tid = ThreadId::new("thr_r");
    let seq1 = orch.get_shell_snapshot().expect("snap 1").seq;
    let now = IsoDateTime::now();
    orch.event_sink()
        .write_internal_with(|_| {
            Ok(InternalWrite {
                events: vec![PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: tid.to_string(),
                    event: OrchestrationEvent::TurnItemUpserted {
                        item: TurnItem::AssistantMessage {
                            id: TurnItemId::new("itm_r_2"),
                            thread_id: tid.clone(),
                            run_id: Some(RunId::new("run_r")),
                            text: "second committed item".to_owned(),
                            streaming: false,
                            created_at: now.clone(),
                            updated_at: now,
                        },
                    },
                }],
                ..Default::default()
            })
        })
        .expect("commit second item");

    let detail = orch
        .get_thread_detail(&tid)
        .expect("detail after commit")
        .expect("exists");
    assert!(detail.seq > seq1);
    assert_eq!(detail.items.len(), 2);

    let mut sub = orch
        .subscribe_thread(&tid, Some(detail.seq as i64))
        .expect("subscribe")
        .expect("exists");
    assert!(matches!(
        sub.try_recv(),
        Some(ThreadStreamMessage::Synchronized { seq }) if seq == detail.seq
    ));
    orch.event_sink().emit_ephemeral_delta(
        &tid,
        Some(RunId::new("run_r")),
        TurnItemId::new("itm_r_delta"),
        "tok".to_owned(),
        false,
    );
    assert!(matches!(
        sub.try_recv(),
        Some(ThreadStreamMessage::TextDelta { seq, .. }) if seq == detail.seq
    ));
}

#[test]
fn in_memory_database_falls_back_transparently() {
    let db = Database::open_in_memory().expect("open in-memory db");
    assert!(!db.read_pool().is_pooled());

    let orch = Orchestrator::new(db, OrchestratorConfig::default());
    seed_thread(&orch, "proj_m", "thr_m", "run_m", "memory payload");

    let tid = ThreadId::new("thr_m");
    let snap = orch.get_shell_snapshot().expect("memory shell snapshot");
    assert_eq!(snap.projects.len(), 1);
    assert_eq!(snap.threads.len(), 1);

    let detail = orch
        .get_thread_detail(&tid)
        .expect("memory thread detail")
        .expect("exists");
    assert_eq!(detail.items.len(), 1);

    let page = orch
        .get_thread_items_page(&tid, None, 10)
        .expect("memory items page")
        .expect("exists");
    assert_eq!(page.items.len(), 1);

    let search = orch
        .search_threads("memory payload", None, 10)
        .expect("memory search");
    assert_eq!(search.hits.len(), 1);

    let mut shell_sub = orch.subscribe_shell(None).expect("memory shell sub");
    assert!(matches!(
        shell_sub.try_recv(),
        Some(ShellStreamMessage::Snapshot { .. })
    ));

    let mut thread_sub = orch
        .subscribe_thread(&tid, None)
        .expect("memory thread sub")
        .expect("exists");
    assert!(matches!(
        thread_sub.try_recv(),
        Some(ThreadStreamMessage::Snapshot { .. })
    ));

    // Also confirm Database::with_read_connection works directly on :memory:.
    orch.db()
        .lock()
        .expect("lock db")
        .with_read_connection(|conn| {
            let count: i64 = conn.query_row("SELECT COUNT(*) FROM threads", [], |r| r.get(0))?;
            assert_eq!(count, 1);
            Ok(())
        })
        .expect("direct in-memory read");

    // Ensure no hang or unexpected latency on sequential delta emit.
    thread::sleep(Duration::from_millis(1));
    orch.event_sink().emit_ephemeral_delta(
        &tid,
        Some(RunId::new("run_m")),
        TurnItemId::new("itm_m_delta"),
        "ok".to_owned(),
        false,
    );
}
