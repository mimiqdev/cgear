use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use cgear_contracts::{
    AggregateKind, CommandId, CommandReceipt, CommandReceiptStatus, EffectLane, IsoDateTime,
    OrchestrationEvent, OutboxEffect, ShellStreamMessage, ThreadId, ThreadStreamMessage, TurnItem,
};
use rusqlite::{Connection, Transaction};
use tokio::sync::{Notify, broadcast};
use uuid::Uuid;

use crate::persistence::{Database, ReadPool};
use crate::projection::{
    DEFAULT_EVENT_RETENTION, NotificationMailboxEntry, ProjectionStore, StoredEvent,
    shell_message_from_event, thread_message_from_event,
};

const SHELL_CHANNEL_CAPACITY: usize = 1_024;
const THREAD_CHANNEL_CAPACITY: usize = 1_024;
const PRUNE_INTERVAL_COMMITS: u64 = 256;
const PRUNE_SLACK_EVENTS: i64 = 500;

#[derive(Debug, Clone)]
pub struct PendingEvent {
    pub aggregate_kind: AggregateKind,
    pub stream_id: String,
    pub event: OrchestrationEvent,
}

#[derive(Debug, Clone)]
pub struct PendingEffect {
    pub effect_id: String,
    pub thread_id: ThreadId,
    pub effect: OutboxEffect,
    pub available_at: Option<IsoDateTime>,
}

impl PendingEffect {
    pub fn new(thread_id: ThreadId, effect: OutboxEffect) -> Self {
        Self {
            effect_id: format!("eff_{}", Uuid::new_v4()),
            thread_id,
            effect,
            available_at: None,
        }
    }

    pub fn with_available_at(
        thread_id: ThreadId,
        effect: OutboxEffect,
        available_at: IsoDateTime,
    ) -> Self {
        Self {
            effect_id: format!("eff_{}", Uuid::new_v4()),
            thread_id,
            effect,
            available_at: Some(available_at),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommandCommit {
    pub command_id: CommandId,
    pub aggregate_kind: AggregateKind,
    pub aggregate_id: String,
    pub command_type: String,
    pub events: Vec<PendingEvent>,
    pub effects: Vec<PendingEffect>,
    pub notifications: Vec<NotificationMailboxEntry>,
}

#[derive(Debug, Clone)]
pub struct CommitOutcome {
    pub receipt: CommandReceipt,
    pub stored_events: Vec<StoredEvent>,
    pub already_applied: bool,
}

/// Holds in-process broadcast channels for streams and per-lane wakeup notifications
/// for the `EffectWorker`. Publishing always happens after SQLite commit.
pub struct StreamHub {
    last_attention: Mutex<Option<Arc<ShellStreamMessage>>>,
    shell_tx: broadcast::Sender<Arc<ShellStreamMessage>>,
    thread_txs: Mutex<HashMap<ThreadId, broadcast::Sender<Arc<ThreadStreamMessage>>>>,
    turn_start_notify: Arc<Notify>,
    control_notify: Arc<Notify>,
    notification_notify: Arc<Notify>,
}

impl StreamHub {
    pub fn new() -> Self {
        let (shell_tx, _) = broadcast::channel(SHELL_CHANNEL_CAPACITY);
        Self {
            last_attention: Mutex::new(None),
            shell_tx,
            thread_txs: Mutex::new(HashMap::new()),
            turn_start_notify: Arc::new(Notify::new()),
            control_notify: Arc::new(Notify::new()),
            notification_notify: Arc::new(Notify::new()),
        }
    }

    pub fn subscribe_shell_raw(&self) -> broadcast::Receiver<Arc<ShellStreamMessage>> {
        // A joining client gets its own DB snapshot, possibly between two refreshes.
        let mut last = self.last_attention.lock().expect("attention cache poisoned");
        *last = None;
        self.shell_tx.subscribe()
    }

    pub fn subscribe_thread_raw(
        &self,
        thread_id: &ThreadId,
    ) -> broadcast::Receiver<Arc<ThreadStreamMessage>> {
        let mut map = self.thread_txs.lock().expect("thread_txs mutex poisoned");
        if let Some(tx) = map.get(thread_id) {
            return tx.subscribe();
        }
        let (tx, rx) = broadcast::channel(THREAD_CHANNEL_CAPACITY);
        map.insert(thread_id.clone(), tx);
        rx
    }

    pub fn publish_shell(&self, msg: ShellStreamMessage) {
        if self.shell_tx.receiver_count() == 0 {
            return;
        }
        if let ShellStreamMessage::AttentionUpdated { items, .. } = &msg {
            let mut last = self.last_attention.lock().expect("attention cache poisoned");
            if let Some(ShellStreamMessage::AttentionUpdated { items: previous, .. }) = last.as_deref()
                && items == previous
            {
                return;
            }
            let msg = Arc::new(msg);
            *last = Some(Arc::clone(&msg));
            let _ = self.shell_tx.send(msg);
        } else {
            let _ = self.shell_tx.send(Arc::new(msg));
        }
    }

    pub fn publish_thread(&self, thread_id: &ThreadId, msg: ThreadStreamMessage) {
        let tx = {
            let mut map = self.thread_txs.lock().expect("thread_txs mutex poisoned");
            if let Some(existing) = map.get(thread_id) {
                if existing.receiver_count() == 0 {
                    map.remove(thread_id);
                    return;
                }
                existing.clone()
            } else {
                return;
            }
        };
        let _ = tx.send(Arc::new(msg));
    }

    pub fn publish_events(&self, events: &[StoredEvent]) {
        let has_shell = self.shell_tx.receiver_count() > 0;
        let has_any_thread = {
            let map = self.thread_txs.lock().expect("thread_txs mutex poisoned");
            !map.is_empty()
        };
        if !has_shell && !has_any_thread {
            return;
        }
        for stored in events {
            if has_shell && let Some(shell_msg) = shell_message_from_event(stored) {
                self.publish_shell(shell_msg);
            }
            if has_any_thread && let Some((thread_id, thread_msg)) = thread_message_from_event(stored)
            {
                self.publish_thread(&thread_id, thread_msg);
            }
        }
    }

    pub fn notify_lane(&self, lane: EffectLane) {
        match lane {
            EffectLane::TurnStart => self.turn_start_notify.notify_waiters(),
            EffectLane::Control => self.control_notify.notify_waiters(),
            EffectLane::Notification => self.notification_notify.notify_waiters(),
        }
    }

    pub fn notify_all_lanes(&self) {
        self.turn_start_notify.notify_waiters();
        self.control_notify.notify_waiters();
        self.notification_notify.notify_waiters();
    }

    pub fn lane_notifier(&self, lane: EffectLane) -> Arc<Notify> {
        match lane {
            EffectLane::TurnStart => Arc::clone(&self.turn_start_notify),
            EffectLane::Control => Arc::clone(&self.control_notify),
            EffectLane::Notification => Arc::clone(&self.notification_notify),
        }
    }
}

impl Default for StreamHub {
    fn default() -> Self {
        Self::new()
    }
}

/// Atomic event-log + projection + outbox + receipt committer.
///
/// Every commit executes in one SQLite transaction while holding the synchronous
/// DB mutex (never across `.await`). Live stream broadcasts and worker wakeups
/// happen strictly after the transaction commits and the mutex is released.
#[derive(Clone)]
pub struct EventSink {
    db: Arc<Mutex<Database>>,
    read_pool: ReadPool,
    latest_seq: Arc<AtomicU64>,
    publish_order: Arc<Mutex<u64>>,
    attention_refresh: Arc<Mutex<()>>,
    pruned_through_seq: Arc<AtomicU64>,
    commits_since_prune: Arc<AtomicU64>,
    hub: Arc<StreamHub>,
    event_retention: i64,
}

impl EventSink {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        let (read_pool, initial_seq, initial_pruned) = {
            let guard = db.lock().expect("database mutex poisoned");
            let pool = guard.read_pool();
            let seq = ProjectionStore::latest_seq(guard.connection()).unwrap_or(0);
            let pruned = ProjectionStore::pruned_through_seq(guard.connection()).unwrap_or(0);
            (pool, seq, pruned)
        };
        Self {
            db,
            read_pool,
            latest_seq: Arc::new(AtomicU64::new(initial_seq)),
            publish_order: Arc::new(Mutex::new(initial_seq)),
            attention_refresh: Arc::new(Mutex::new(())),
            pruned_through_seq: Arc::new(AtomicU64::new(initial_pruned)),
            commits_since_prune: Arc::new(AtomicU64::new(0)),
            hub,
            event_retention: DEFAULT_EVENT_RETENTION,
        }
    }

    fn should_prune_events(&self, last_seq: u64, retention: i64) -> bool {
        if last_seq as i64 <= retention {
            return false;
        }
        let pruned_through = self.pruned_through_seq.load(Ordering::Acquire);
        let slack_exceeded = (last_seq.saturating_sub(pruned_through) as i64)
            > retention.saturating_add(PRUNE_SLACK_EVENTS);
        let pending_commits = self.commits_since_prune.load(Ordering::Relaxed).saturating_add(1);
        slack_exceeded || pending_commits >= PRUNE_INTERVAL_COMMITS
    }

    fn record_prune_result(&self, has_events: bool, last_seq: u64, retention: i64, outcome: PruneOutcome) {
        if !has_events || last_seq as i64 <= retention {
            return;
        }
        match outcome {
            PruneOutcome::Skipped => {
                self.commits_since_prune.fetch_add(1, Ordering::Relaxed);
            }
            PruneOutcome::Ran(new_cutoff) => {
                self.commits_since_prune.store(0, Ordering::Relaxed);
                if let Some(cutoff) = new_cutoff {
                    self.pruned_through_seq.fetch_max(cutoff, Ordering::Release);
                }
            }
        }
    }

    pub fn with_retention(mut self, event_retention: i64) -> Self {
        self.event_retention = event_retention.max(1);
        self
    }

    pub fn db(&self) -> &Arc<Mutex<Database>> {
        &self.db
    }

    pub fn read_pool(&self) -> &ReadPool {
        &self.read_pool
    }

    pub fn with_read_connection<T, F>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        self.read_pool.with_connection(&self.db, f)
    }

    pub fn hub(&self) -> &Arc<StreamHub> {
        &self.hub
    }

    /// Commits a command using a closure that inspects current SQLite state and
    /// builds the exact `CommandCommit` inside the same atomic transaction.
    ///
    /// Guarantees `command_id` idempotency, monotonic sequences, and atomic
    /// projection + outbox + receipt writes.
    pub fn commit_command_with<F>(&self, command_id: &CommandId, build: F) -> Result<CommitOutcome>
    where
        F: FnOnce(&Transaction<'_>) -> Result<CommandDecision>,
    {
        self.commit_command_checked(command_id, |_, _| Ok(()), build)
    }

    /// Commits a command like `commit_command_with`, but validates any existing
    /// receipt for `command_id` inside the same transaction before returning it.
    /// Returning `Err` from `verify_existing` rolls back without modifying the
    /// stored receipt or broadcasting events.
    pub fn commit_command_checked<V, F>(
        &self,
        command_id: &CommandId,
        verify_existing: V,
        build: F,
    ) -> Result<CommitOutcome>
    where
        V: FnOnce(&Transaction<'_>, &CommandReceipt) -> Result<()>,
        F: FnOnce(&Transaction<'_>) -> Result<CommandDecision>,
    {
        let now = IsoDateTime::now();
        let retention = self.event_retention;

        let (outcome, lanes_to_wake, attention_update, prune_outcome, last_seq_written) = {
            let mut db = self.db.lock().expect("database mutex poisoned");
            let res = db.transaction(
                |tx| -> Result<(
                    CommitOutcome,
                    Vec<EffectLane>,
                    bool,
                    PruneOutcome,
                    u64,
                )> {
                    if let Some(existing) = ProjectionStore::get_command_receipt(tx, command_id)? {
                        verify_existing(tx, &existing)?;
                        return Ok((
                            CommitOutcome {
                                receipt: existing,
                                stored_events: Vec::new(),
                                already_applied: true,
                            },
                            Vec::new(),
                            false,
                            PruneOutcome::Skipped,
                            0,
                        ));
                    }

                    match build(tx)? {
                        CommandDecision::Commit(mut commit) => {
                            let (stored_events, last_seq, attention) = append_and_apply(
                                tx,
                                Some(&commit.command_id),
                                &mut commit.events,
                                &now,
                                ProjectedItems::default(),
                            )?;
                            for entry in &commit.notifications {
                                ProjectionStore::insert_notification_mailbox(tx, entry)?;
                            }
                            let mut lanes = Vec::new();
                            for eff in &commit.effects {
                                let avail = eff.available_at.as_ref().unwrap_or(&now);
                                ProjectionStore::enqueue_outbox_effect_at(
                                    tx,
                                    &eff.effect_id,
                                    &commit.command_id,
                                    &eff.thread_id,
                                    &eff.effect,
                                    avail,
                                    &now,
                                )?;
                                let lane = eff.effect.lane();
                                if !lanes.contains(&lane) {
                                    lanes.push(lane);
                                }
                            }
                            let prune_outcome =
                                if !stored_events.is_empty() && self.should_prune_events(last_seq, retention)
                                {
                                    let cutoff =
                                        ProjectionStore::prune_old_events(tx, last_seq, retention, &now)?;
                                    PruneOutcome::Ran(cutoff)
                                } else {
                                    PruneOutcome::Skipped
                                };
                            let receipt = CommandReceipt {
                                command_id: commit.command_id,
                                aggregate_kind: commit.aggregate_kind,
                                aggregate_id: commit.aggregate_id,
                                command_type: commit.command_type,
                                accepted_at: now.clone(),
                                result_sequence: last_seq,
                                status: CommandReceiptStatus::Accepted,
                                error: None,
                            };
                            ProjectionStore::insert_command_receipt(tx, &receipt)?;
                            Ok((
                                CommitOutcome {
                                    receipt,
                                    stored_events,
                                    already_applied: false,
                                },
                                lanes,
                                attention,
                                prune_outcome,
                                last_seq,
                            ))
                        }
                        CommandDecision::Reject {
                            aggregate_kind,
                            aggregate_id,
                            command_type,
                            error,
                        } => {
                            let seq = ProjectionStore::latest_seq(tx)?;
                            let receipt = CommandReceipt {
                                command_id: command_id.clone(),
                                aggregate_kind,
                                aggregate_id,
                                command_type,
                                accepted_at: now.clone(),
                                result_sequence: seq,
                                status: CommandReceiptStatus::Rejected,
                                error: Some(error),
                            };
                            ProjectionStore::insert_command_receipt(tx, &receipt)?;
                            Ok((
                                CommitOutcome {
                                    receipt,
                                    stored_events: Vec::new(),
                                    already_applied: false,
                                },
                                Vec::new(),
                                false,
                                PruneOutcome::Skipped,
                                0,
                            ))
                        }
                        CommandDecision::ReturnExisting { receipt } => Ok((
                            CommitOutcome {
                                receipt,
                                stored_events: Vec::new(),
                                already_applied: true,
                            },
                            Vec::new(),
                            false,
                            PruneOutcome::Skipped,
                            0,
                        )),
                    }
                },
            )?;
            self.publish_committed(db, &res.0.stored_events);
            res
        };
        self.record_prune_result(
            !outcome.stored_events.is_empty(),
            last_seq_written,
            retention,
            prune_outcome,
        );

        // Publish and wake strictly after commit and mutex release.
        for lane in lanes_to_wake {
            self.hub.notify_lane(lane);
        }
        if attention_update {
            self.publish_attention_snapshot();
        }
        Ok(outcome)
    }

    /// Writes internal events/effects/notifications (such as provider event ingestion
    /// or startup recovery) in a single atomic transaction without a client command receipt.
    pub fn write_internal_with<F>(&self, build: F) -> Result<Vec<StoredEvent>>
    where
        F: FnOnce(&Transaction<'_>) -> Result<InternalWrite>,
    {
        self.write_internal_and_record(None, build)
    }

    /// A mailbox delivery determines its command ID inside the transaction.
    /// Record it after the events receive their actual sequence numbers.
    pub(crate) fn write_internal_and_record<F>(
        &self,
        receipt: Option<(AggregateKind, &str, &str)>,
        build: F,
    ) -> Result<Vec<StoredEvent>>
    where
        F: FnOnce(&Transaction<'_>) -> Result<InternalWrite>,
    {
        self.write_internal(receipt, |tx, _| build(tx))
    }

    pub(crate) fn write_provider_with<F>(&self, build: F) -> Result<Vec<StoredEvent>>
    where
        F: FnOnce(&Transaction<'_>, &mut ProjectedItems) -> Result<InternalWrite>,
    {
        self.write_internal(None, build)
    }

    fn write_internal<F>(
        &self,
        receipt: Option<(AggregateKind, &str, &str)>,
        build: F,
    ) -> Result<Vec<StoredEvent>>
    where
        F: FnOnce(&Transaction<'_>, &mut ProjectedItems) -> Result<InternalWrite>,
    {
        let now = IsoDateTime::now();
        let retention = self.event_retention;
        let synthetic_cmd = CommandId::generate();

        let (stored_events, lanes_to_wake, attention_update, prune_outcome, last_seq_written) = {
            let mut db = self.db.lock().expect("database mutex poisoned");
            let res = db.transaction(
                |tx| -> Result<(
                    Vec<StoredEvent>,
                    Vec<EffectLane>,
                    bool,
                    PruneOutcome,
                    u64,
                )> {
                    let mut projected = ProjectedItems::default();
                    let mut write = build(tx, &mut projected)?;
                    if write.events.is_empty()
                        && write.effects.is_empty()
                        && write.notifications.is_empty()
                    {
                        return Ok((Vec::new(), Vec::new(), false, PruneOutcome::Skipped, 0));
                    }
                    let (stored, last_seq, attention) =
                        append_and_apply(tx, write.command_id.as_ref(), &mut write.events, &now, projected)?;
                    if let (Some((kind, id, command_type)), Some(command_id)) =
                        (receipt, &write.command_id)
                    {
                        ProjectionStore::insert_command_receipt(
                            tx,
                            &CommandReceipt {
                                command_id: command_id.clone(),
                                aggregate_kind: kind,
                                aggregate_id: id.to_owned(),
                                command_type: command_type.to_owned(),
                                accepted_at: now.clone(),
                                result_sequence: last_seq,
                                status: CommandReceiptStatus::Accepted,
                                error: None,
                            },
                        )?;
                    }
                    for entry in &write.notifications {
                        ProjectionStore::insert_notification_mailbox(tx, entry)?;
                    }
                    let cmd_id = write.command_id.as_ref().unwrap_or(&synthetic_cmd);
                    let mut lanes = Vec::new();
                    for eff in &write.effects {
                        let avail = eff.available_at.as_ref().unwrap_or(&now);
                        ProjectionStore::enqueue_outbox_effect_at(
                            tx,
                            &eff.effect_id,
                            cmd_id,
                            &eff.thread_id,
                            &eff.effect,
                            avail,
                            &now,
                        )?;
                        let lane = eff.effect.lane();
                        if !lanes.contains(&lane) {
                            lanes.push(lane);
                        }
                    }
                    let prune_outcome =
                        if !stored.is_empty() && self.should_prune_events(last_seq, retention) {
                            let cutoff =
                                ProjectionStore::prune_old_events(tx, last_seq, retention, &now)?;
                            PruneOutcome::Ran(cutoff)
                        } else {
                            PruneOutcome::Skipped
                        };
                    Ok((stored, lanes, attention, prune_outcome, last_seq))
                },
            )?;
            self.publish_committed(db, &res.0);
            res
        };
        self.record_prune_result(
            !stored_events.is_empty(),
            last_seq_written,
            retention,
            prune_outcome,
        );

        for lane in lanes_to_wake {
            self.hub.notify_lane(lane);
        }
        if attention_update {
            self.publish_attention_snapshot();
        }
        Ok(stored_events)
    }

    fn publish_committed(&self, db: std::sync::MutexGuard<'_, Database>, events: &[StoredEvent]) {
        let Some(last) = events.last() else { return };
        // Reserve the publication slot in commit order, release SQLite before
        // waking subscribers, then advance the cursor used by attention frames.
        let mut published = self.publish_order.lock().expect("publication lock poisoned");
        drop(db);
        self.latest_seq.store(last.seq, Ordering::Release);
        self.hub.publish_events(events);
        *published = last.seq;
        // A settling sibling can advance existing delivery deadlines without
        // enqueuing a new effect (including cancellation and thread deletion).
        if events.iter().any(|e| matches!(&e.event,
            OrchestrationEvent::DelegatedTaskUpdated { task } if task.status.is_terminal()
        )) {
            self.hub.notify_lane(EffectLane::Notification);
        }
    }

    pub(crate) fn publish_attention_snapshot(&self) {
        if self.hub.shell_tx.receiver_count() == 0 {
            return;
        }
        // Serialize refreshes, never writers. A later unrelated commit can publish
        // during the read. Use the published cursor so live dedup keeps this frame
        // without advancing past a durable event that has not been broadcast yet.
        let _refresh = self.attention_refresh.lock().expect("attention refresh poisoned");
        match self.read_pool.with_read_transaction(&self.db, |tx| {
            ProjectionStore::list_pending_attention(tx)
        }) {
            Ok(items) => {
                let published = self.publish_order.lock().expect("publication lock poisoned");
                self.hub.publish_shell(ShellStreamMessage::AttentionUpdated {
                    seq: *published,
                    items,
                });
            }
            Err(error) => tracing::warn!(%error, "failed to refresh attention after commit"),
        }
    }

    /// Broadcasts an ephemeral streaming chunk (e.g. token delta) without persisting
    /// to the `events` table or acquiring the SQLite writer lock.
    pub fn emit_ephemeral_delta(
        &self,
        thread_id: &ThreadId,
        run_id: Option<cgear_contracts::RunId>,
        item_id: cgear_contracts::TurnItemId,
        delta: String,
        is_reasoning: bool,
    ) {
        let seq = self.latest_seq.load(Ordering::Acquire);
        self.hub.publish_thread(
            thread_id,
            ThreadStreamMessage::TextDelta {
                seq,
                thread_id: thread_id.clone(),
                run_id,
                item_id,
                delta,
                is_reasoning,
            },
        );
    }
}

#[derive(Debug, Clone, Copy)]
enum PruneOutcome {
    Skipped,
    Ran(Option<u64>),
}

pub enum CommandDecision {
    Commit(CommandCommit),
    Reject {
        aggregate_kind: AggregateKind,
        aggregate_id: String,
        command_type: String,
        error: String,
    },
    ReturnExisting {
        receipt: CommandReceipt,
    },
}

#[derive(Debug, Default)]
pub struct InternalWrite {
    pub command_id: Option<CommandId>,
    pub events: Vec<PendingEvent>,
    pub effects: Vec<PendingEffect>,
    pub notifications: Vec<NotificationMailboxEntry>,
}

/// Provider settlement reads its own writes (summaries, compaction and
/// continuation prompts). Keep the encoded item at its event position so the
/// append pass can log it without applying it or serializing it again.
#[derive(Default)]
pub(crate) struct ProjectedItems(HashMap<usize, String>);

impl ProjectedItems {
    pub(crate) fn push(
        &mut self,
        tx: &Transaction<'_>,
        events: &mut Vec<PendingEvent>,
        thread: &mut cgear_contracts::ThreadShell,
        item: TurnItem,
    ) -> Result<()> {
        let json = serde_json::to_string(&item)?;
        if ProjectionStore::upsert_turn_item_json(tx, &item, &json)? {
            thread.item_count += 1;
        }
        self.0.insert(events.len(), json);
        events.push(PendingEvent {
            aggregate_kind: AggregateKind::Thread,
            stream_id: thread.id.to_string(),
            event: OrchestrationEvent::TurnItemUpserted { item },
        });
        Ok(())
    }
}

fn append_and_apply(
    tx: &Transaction<'_>,
    command_id: Option<&CommandId>,
    events: &mut [PendingEvent],
    now: &IsoDateTime,
    projected: ProjectedItems,
) -> Result<(Vec<StoredEvent>, u64, bool)> {
    if events.is_empty() {
        return Ok((Vec::new(), ProjectionStore::latest_seq(tx)?, false));
    }
    let mut attention = false;
    let mut stored = Vec::with_capacity(events.len());
    for (index, pending) in events.iter_mut().enumerate() {
        if let OrchestrationEvent::ThreadUpdated { thread } = &mut pending.event {
            attention |= ProjectionStore::stamp_thread_activity(tx, thread, now)?;
        }
        let (saved, promoted_item) =
            append_and_apply_one(tx, command_id, pending, now, projected.0.get(&index).map(String::as_str))?;
        stored.push(saved);
        // Emit the moved user_message separately so live clients with paginated
        // snapshots receive it at the tail, without feeding it into stale_updates.
        if let Some(item) = promoted_item {
            let item_event = PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: pending.stream_id.clone(),
                event: OrchestrationEvent::TurnItemUpserted { item },
            };
            let (item_saved, _) = append_and_apply_one(tx, command_id, &item_event, now, None)?;
            stored.push(item_saved);
        }
    }
    // Contexts this commit's own events made stale follow them in the same transaction.
    for pending in &crate::delegation_context::stale_updates(tx, events)? {
        let (saved, _) = append_and_apply_one(tx, command_id, pending, now, None)?;
        stored.push(saved);
    }
    let last_seq = stored.last().map_or(0, |event| event.seq);
    attention |= events_may_change_attention(&stored);
    Ok((stored, last_seq, attention))
}

fn append_and_apply_one(
    tx: &Transaction<'_>,
    command_id: Option<&CommandId>,
    pending: &PendingEvent,
    now: &IsoDateTime,
    projected: Option<&str>,
) -> Result<(StoredEvent, Option<TurnItem>)> {
    let event_id = format!("evt_{}", Uuid::new_v4());
    if let OrchestrationEvent::TurnItemUpserted { item } = &pending.event {
        let encoded;
        let json = if let Some(json) = projected {
            json
        } else {
            encoded = serde_json::to_string(item)?;
            &encoded
        };
        let payload = format!(r#"{{"type":"turnItemUpserted","item":{json}}}"#);
        let saved = ProjectionStore::append_encoded_event(
            tx, &event_id, pending.aggregate_kind, &pending.stream_id, &pending.event,
            command_id, now, &payload,
        )?;
        if projected.is_none() {
            ProjectionStore::upsert_turn_item_json(tx, item, json)?;
        }
        return Ok((saved, None));
    }
    let saved = ProjectionStore::append_event(
        tx,
        &event_id,
        pending.aggregate_kind,
        &pending.stream_id,
        &pending.event,
        command_id,
        now,
    )?;
    let promoted_item = ProjectionStore::apply_event(tx, &pending.event)?;
    Ok((saved, promoted_item))
}

fn events_may_change_attention(events: &[StoredEvent]) -> bool {
    events.iter().any(|ev| {
        matches!(
            &ev.event,
            OrchestrationEvent::RuntimeRequestUpdated { .. }
                | OrchestrationEvent::TopicCreated { .. }
                | OrchestrationEvent::TopicUpdated { .. }
                | OrchestrationEvent::DelegatedTaskUpdated { .. }
                | OrchestrationEvent::ProjectDeleted { .. }
                | OrchestrationEvent::ThreadDeleted { .. }
                | OrchestrationEvent::TopicThreadAttachmentChanged { .. }
                | OrchestrationEvent::TurnItemUpserted {
                    item: TurnItem::UserMessage {
                        notification: Some(cgear_contracts::DelegatedNotification::ResultRecovery { .. }),
                        ..
                    }
                }
                | OrchestrationEvent::TurnItemUpserted {
                    item: cgear_contracts::TurnItem::SecretRequest { .. }
                }
                | OrchestrationEvent::RunUpdated {
                    run: cgear_contracts::RunRecord {
                        status: cgear_contracts::RunStatus::Completed
                            | cgear_contracts::RunStatus::Failed
                            | cgear_contracts::RunStatus::Interrupted
                            | cgear_contracts::RunStatus::Cancelled,
                        ..
                    }
                }
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{ProjectId, ProjectShell};

    fn make_project_event(id: &str, title: &str) -> PendingEvent {
        let now = IsoDateTime::new("2026-12-31T00:00:00.000Z");
        PendingEvent {
            aggregate_kind: AggregateKind::Project,
            stream_id: id.to_owned(),
            event: OrchestrationEvent::ProjectUpserted {
                project: ProjectShell {
                    id: ProjectId::new(id),
                    title: title.to_owned(),
                    workspace_root: format!("/tmp/{id}"),
                    default_model_selection: None,
                    created_at: now.clone(),
                    updated_at: now,
                    archived_at: None,
                },
            },
        }
    }

    #[test]
    fn batched_prune_respects_commit_interval_and_slack_threshold() {
        let db = Arc::new(Mutex::new(Database::open_in_memory().expect("open db")));
        let hub = Arc::new(StreamHub::new());
        let sink = EventSink::new(Arc::clone(&db), Arc::clone(&hub)).with_retention(10);

        // Under retention + slack and under commit interval: no pruning yet.
        for i in 1..=25u64 {
            let id = format!("proj-{i}");
            let cmd = CommandId::new(format!("cmd-{i}"));
            sink.commit_command_with(&cmd, |_| {
                Ok(CommandDecision::Commit(CommandCommit {
                    command_id: cmd.clone(),
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: id.clone(),
                    command_type: "projectCreate".to_owned(),
                    events: vec![make_project_event(&id, &id)],
                    effects: Vec::new(),
                    notifications: Vec::new(),
                }))
            })
            .expect("commit");
        }
        {
            let guard = db.lock().expect("lock");
            assert_eq!(ProjectionStore::pruned_through_seq(guard.connection()).unwrap(), 0);
        }

        // Cross PRUNE_INTERVAL_COMMITS (256 commits past retention=10 -> 266 total): prune runs.
        for i in 26..=266u64 {
            let id = format!("proj-{i}");
            let cmd = CommandId::new(format!("cmd-{i}"));
            sink.commit_command_with(&cmd, |_| {
                Ok(CommandDecision::Commit(CommandCommit {
                    command_id: cmd.clone(),
                    aggregate_kind: AggregateKind::Project,
                    aggregate_id: id.clone(),
                    command_type: "projectCreate".to_owned(),
                    events: vec![make_project_event(&id, &id)],
                    effects: Vec::new(),
                    notifications: Vec::new(),
                }))
            })
            .expect("commit");
        }
        {
            let guard = db.lock().expect("lock");
            let pruned = ProjectionStore::pruned_through_seq(guard.connection()).unwrap();
            assert_eq!(pruned, 256, "expected prune through 266 - 10");
            let remaining: i64 = guard
                .connection()
                .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
                .unwrap();
            assert_eq!(remaining, 10);
        }

        // A single large commit exceeding retention + PRUNE_SLACK_EVENTS triggers prune immediately.
        let burst: Vec<PendingEvent> = (267..=780u64)
            .map(|i| make_project_event(&format!("proj-{i}"), &format!("proj-{i}")))
            .collect();
        let cmd = CommandId::new("cmd-burst");
        sink.commit_command_with(&cmd, |_| {
            Ok(CommandDecision::Commit(CommandCommit {
                command_id: cmd.clone(),
                aggregate_kind: AggregateKind::Project,
                aggregate_id: "proj-burst".to_owned(),
                command_type: "projectCreate".to_owned(),
                events: burst,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        })
        .expect("burst commit");
        {
            let guard = db.lock().expect("lock");
            let pruned = ProjectionStore::pruned_through_seq(guard.connection()).unwrap();
            assert_eq!(pruned, 770, "expected slack-triggered prune through 780 - 10");
            let remaining: i64 = guard
                .connection()
                .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
                .unwrap();
            assert_eq!(remaining, 10);
        }
    }

    #[test]
    fn stream_hub_broadcasts_shared_arc_to_multiple_subscribers() {
        let hub = StreamHub::new();
        let mut s1 = hub.subscribe_shell_raw();
        let mut s2 = hub.subscribe_shell_raw();
        hub.publish_shell(ShellStreamMessage::Synchronized { seq: 42 });
        let m1 = s1.try_recv().expect("s1 msg");
        let m2 = s2.try_recv().expect("s2 msg");
        assert!(Arc::ptr_eq(&m1, &m2));

        let tid = ThreadId::new("t-shared");
        let mut t1 = hub.subscribe_thread_raw(&tid);
        let mut t2 = hub.subscribe_thread_raw(&tid);
        hub.publish_thread(&tid, ThreadStreamMessage::Synchronized { seq: 43 });
        let tm1 = t1.try_recv().expect("t1 msg");
        let tm2 = t2.try_recv().expect("t2 msg");
        assert!(Arc::ptr_eq(&tm1, &tm2));
    }
}
