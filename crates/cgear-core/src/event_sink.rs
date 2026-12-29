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
    shell_tx: broadcast::Sender<ShellStreamMessage>,
    thread_txs: Mutex<HashMap<ThreadId, broadcast::Sender<ThreadStreamMessage>>>,
    turn_start_notify: Arc<Notify>,
    control_notify: Arc<Notify>,
    notification_notify: Arc<Notify>,
}

impl StreamHub {
    pub fn new() -> Self {
        let (shell_tx, _) = broadcast::channel(SHELL_CHANNEL_CAPACITY);
        Self {
            shell_tx,
            thread_txs: Mutex::new(HashMap::new()),
            turn_start_notify: Arc::new(Notify::new()),
            control_notify: Arc::new(Notify::new()),
            notification_notify: Arc::new(Notify::new()),
        }
    }

    pub fn subscribe_shell_raw(&self) -> broadcast::Receiver<ShellStreamMessage> {
        self.shell_tx.subscribe()
    }

    pub fn subscribe_thread_raw(
        &self,
        thread_id: &ThreadId,
    ) -> broadcast::Receiver<ThreadStreamMessage> {
        let mut map = self.thread_txs.lock().expect("thread_txs mutex poisoned");
        if let Some(tx) = map.get(thread_id) {
            return tx.subscribe();
        }
        let (tx, rx) = broadcast::channel(THREAD_CHANNEL_CAPACITY);
        map.insert(thread_id.clone(), tx);
        rx
    }

    pub fn publish_shell(&self, msg: ShellStreamMessage) {
        let _ = self.shell_tx.send(msg);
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
        let _ = tx.send(msg);
    }

    pub fn publish_events(&self, events: &[StoredEvent]) {
        for stored in events {
            if let Some(shell_msg) = shell_message_from_event(stored) {
                self.publish_shell(shell_msg);
            }
            if let Some((thread_id, thread_msg)) = thread_message_from_event(stored) {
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
    hub: Arc<StreamHub>,
    event_retention: i64,
}

impl EventSink {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        let (read_pool, initial_seq) = {
            let guard = db.lock().expect("database mutex poisoned");
            let pool = guard.read_pool();
            let seq = ProjectionStore::latest_seq(guard.connection()).unwrap_or(0);
            (pool, seq)
        };
        Self {
            db,
            read_pool,
            latest_seq: Arc::new(AtomicU64::new(initial_seq)),
            hub,
            event_retention: DEFAULT_EVENT_RETENTION,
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

        let (outcome, lanes_to_wake, attention_update) = {
            let mut db = self.db.lock().expect("database mutex poisoned");
            let res = db.transaction(
                |tx| -> Result<(
                    CommitOutcome,
                    Vec<EffectLane>,
                    Option<(u64, Vec<cgear_contracts::PendingAttentionItem>)>,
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
                            None,
                        ));
                    }

                    match build(tx)? {
                        CommandDecision::Commit(mut commit) => {
                            let (stored_events, last_seq) = append_and_apply(
                                tx,
                                Some(&commit.command_id),
                                &mut commit.events,
                                &now,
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
                            if !stored_events.is_empty() && last_seq as i64 > retention {
                                ProjectionStore::prune_old_events(tx, retention, &now)?;
                            }
                            let attention = if events_may_change_attention(&stored_events) {
                                Some((last_seq, ProjectionStore::list_pending_attention(tx)?))
                            } else {
                                None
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
                                None,
                            ))
                        }
                        CommandDecision::ReturnExisting { receipt } => Ok((
                            CommitOutcome {
                                receipt,
                                stored_events: Vec::new(),
                                already_applied: true,
                            },
                            Vec::new(),
                            None,
                        )),
                    }
                },
            )?;
            if let Some(last) = res.0.stored_events.last() {
                self.latest_seq.fetch_max(last.seq, Ordering::Release);
            }
            res
        };

        // Publish and wake strictly after commit and mutex release.
        if !outcome.stored_events.is_empty() {
            self.hub.publish_events(&outcome.stored_events);
        }
        if let Some((seq, items)) = attention_update {
            self.hub
                .publish_shell(ShellStreamMessage::AttentionUpdated { seq, items });
        }
        for lane in lanes_to_wake {
            self.hub.notify_lane(lane);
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
        let now = IsoDateTime::now();
        let retention = self.event_retention;
        let synthetic_cmd = CommandId::generate();

        let (stored_events, lanes_to_wake, attention_update) = {
            let mut db = self.db.lock().expect("database mutex poisoned");
            let res = db.transaction(
                |tx| -> Result<(
                    Vec<StoredEvent>,
                    Vec<EffectLane>,
                    Option<(u64, Vec<cgear_contracts::PendingAttentionItem>)>,
                )> {
                    let mut write = build(tx)?;
                    if write.events.is_empty()
                        && write.effects.is_empty()
                        && write.notifications.is_empty()
                    {
                        return Ok((Vec::new(), Vec::new(), None));
                    }
                    let (stored, last_seq) =
                        append_and_apply(tx, write.command_id.as_ref(), &mut write.events, &now)?;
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
                    if !stored.is_empty() && last_seq as i64 > retention {
                        ProjectionStore::prune_old_events(tx, retention, &now)?;
                    }
                    let attention = if events_may_change_attention(&stored) {
                        Some((last_seq, ProjectionStore::list_pending_attention(tx)?))
                    } else {
                        None
                    };
                    Ok((stored, lanes, attention))
                },
            )?;
            if let Some(last) = res.0.last() {
                self.latest_seq.fetch_max(last.seq, Ordering::Release);
            }
            res
        };

        if !stored_events.is_empty() {
            self.hub.publish_events(&stored_events);
        }
        if let Some((seq, items)) = attention_update {
            self.hub
                .publish_shell(ShellStreamMessage::AttentionUpdated { seq, items });
        }
        for lane in lanes_to_wake {
            self.hub.notify_lane(lane);
        }
        Ok(stored_events)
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

fn append_and_apply(
    tx: &Transaction<'_>,
    command_id: Option<&CommandId>,
    events: &mut [PendingEvent],
    now: &IsoDateTime,
) -> Result<(Vec<StoredEvent>, u64)> {
    if events.is_empty() {
        return Ok((Vec::new(), ProjectionStore::latest_seq(tx)?));
    }
    let mut stored = Vec::with_capacity(events.len());
    for pending in events.iter_mut() {
        if let OrchestrationEvent::ThreadUpdated { thread } = &mut pending.event {
            ProjectionStore::stamp_thread_activity(tx, thread, now)?;
        }
        let (saved, promoted_item) = append_and_apply_one(tx, command_id, pending, now)?;
        stored.push(saved);
        // Emit the moved user_message separately so live clients with paginated
        // snapshots receive it at the tail, without feeding it into stale_updates.
        if let Some(item) = promoted_item {
            let item_event = PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: pending.stream_id.clone(),
                event: OrchestrationEvent::TurnItemUpserted { item },
            };
            let (item_saved, _) = append_and_apply_one(tx, command_id, &item_event, now)?;
            stored.push(item_saved);
        }
    }
    // Contexts this commit's own events made stale follow them in the same transaction.
    for pending in &crate::delegation_context::stale_updates(tx, events)? {
        let (saved, _) = append_and_apply_one(tx, command_id, pending, now)?;
        stored.push(saved);
    }
    let last_seq = stored.last().map_or(0, |event| event.seq);
    Ok((stored, last_seq))
}

fn append_and_apply_one(
    tx: &Transaction<'_>,
    command_id: Option<&CommandId>,
    pending: &PendingEvent,
    now: &IsoDateTime,
) -> Result<(StoredEvent, Option<TurnItem>)> {
    let event_id = format!("evt_{}", Uuid::new_v4());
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
                | OrchestrationEvent::ThreadUpdated { .. }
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
