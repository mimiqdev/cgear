use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use cgear_contracts::{ShellStreamMessage, ThreadId, ThreadStreamMessage};
use tokio::sync::broadcast;

use crate::event_sink::StreamHub;
use crate::persistence::Database;
use crate::projection::{
    ProjectionStore, shell_message_from_event, thread_message_from_event,
};

pub const MAX_SHELL_REPLAY_GAP: u64 = 1_000;
pub const MAX_THREAD_REPLAY_GAP: u64 = 256;

/// Live shell stream subscription that replays missed events (or falls back to an
/// authoritative snapshot) before delivering live deltas with sequence deduplication.
pub struct ShellSubscription {
    db: Arc<Mutex<Database>>,
    initial: VecDeque<ShellStreamMessage>,
    live: broadcast::Receiver<ShellStreamMessage>,
    head_seq: u64,
}

impl ShellSubscription {
    fn resync_snapshot(&mut self) -> Option<ShellStreamMessage> {
        let db = self.db.lock().expect("database mutex poisoned");
        let snap = ProjectionStore::get_shell_snapshot(db.connection()).ok()?;
        self.head_seq = snap.seq;
        Some(ShellStreamMessage::Snapshot {
            seq: snap.seq,
            projects: snap.projects,
            threads: snap.threads,
        })
    }

    pub async fn recv(&mut self) -> Option<ShellStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        loop {
            match self.live.recv().await {
                Ok(msg) => {
                    let seq = shell_msg_seq(&msg);
                    if seq <= self.head_seq {
                        continue;
                    }
                    self.head_seq = seq;
                    return Some(msg);
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(snap) = self.resync_snapshot() {
                        return Some(snap);
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    pub fn try_recv(&mut self) -> Option<ShellStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        loop {
            match self.live.try_recv() {
                Ok(msg) => {
                    let seq = shell_msg_seq(&msg);
                    if seq <= self.head_seq {
                        continue;
                    }
                    self.head_seq = seq;
                    return Some(msg);
                }
                Err(broadcast::error::TryRecvError::Lagged(_)) => {
                    if let Some(snap) = self.resync_snapshot() {
                        return Some(snap);
                    }
                }
                Err(_) => return None,
            }
        }
    }
}

/// Live thread stream subscription with snapshot-or-replay catch-up and ephemeral
/// `TextDelta` forwarding.
pub struct ThreadSubscription {
    db: Arc<Mutex<Database>>,
    thread_id: ThreadId,
    initial: VecDeque<ThreadStreamMessage>,
    live: broadcast::Receiver<ThreadStreamMessage>,
    head_seq: u64,
}

impl ThreadSubscription {
    pub fn thread_id(&self) -> &ThreadId {
        &self.thread_id
    }

    fn resync_snapshot(&mut self) -> Option<ThreadStreamMessage> {
        let db = self.db.lock().expect("database mutex poisoned");
        let detail = ProjectionStore::get_thread_detail(db.connection(), &self.thread_id).ok()??;
        let seq = detail.seq;
        self.head_seq = seq;
        Some(ThreadStreamMessage::Snapshot { seq, detail })
    }

    pub async fn recv(&mut self) -> Option<ThreadStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        loop {
            match self.live.recv().await {
                Ok(msg) => {
                    if !self.should_forward(&msg) {
                        continue;
                    }
                    return Some(msg);
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(snap) = self.resync_snapshot() {
                        return Some(snap);
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    pub fn try_recv(&mut self) -> Option<ThreadStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        loop {
            match self.live.try_recv() {
                Ok(msg) => {
                    if !self.should_forward(&msg) {
                        continue;
                    }
                    return Some(msg);
                }
                Err(broadcast::error::TryRecvError::Lagged(_)) => {
                    if let Some(snap) = self.resync_snapshot() {
                        return Some(snap);
                    }
                }
                Err(_) => return None,
            }
        }
    }

    fn should_forward(&mut self, msg: &ThreadStreamMessage) -> bool {
        match msg {
            // Ephemeral streaming deltas share the latest persisted seq and must always flow.
            ThreadStreamMessage::TextDelta { seq, .. } => *seq >= self.head_seq,
            other => {
                let seq = thread_msg_seq(other);
                if seq <= self.head_seq {
                    false
                } else {
                    self.head_seq = seq;
                    true
                }
            }
        }
    }
}

#[derive(Clone)]
pub struct ShellStream {
    db: Arc<Mutex<Database>>,
    hub: Arc<StreamHub>,
}

impl ShellStream {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        Self { db, hub }
    }

    /// Subscribes to shell events. Subscribes to the live broadcast channel *before*
    /// reading SQLite so no committed event can slip through the gap.
    pub fn subscribe(&self, after_seq: Option<i64>) -> Result<ShellSubscription> {
        let live = self.hub.subscribe_shell_raw();
        let (initial, head_seq) = {
            let db = self.db.lock().expect("database mutex poisoned");
            let conn = db.connection();
            let head = ProjectionStore::latest_seq(conn)?;
            let pruned = ProjectionStore::pruned_through_seq(conn)?;

            let can_replay = after_seq
                .and_then(|s| u64::try_from(s).ok())
                .filter(|&s| s <= head && s >= pruned && head.saturating_sub(s) <= MAX_SHELL_REPLAY_GAP);

            let mut queue = VecDeque::new();
            if let Some(cursor) = can_replay {
                let events = ProjectionStore::read_events_range(conn, cursor, head, None)?;
                for ev in &events {
                    if let Some(msg) = shell_message_from_event(ev) {
                        queue.push_back(msg);
                    }
                }
                queue.push_back(ShellStreamMessage::Synchronized { seq: head });
            } else {
                let snap = ProjectionStore::get_shell_snapshot(conn)?;
                queue.push_back(ShellStreamMessage::Snapshot {
                    seq: snap.seq,
                    projects: snap.projects,
                    threads: snap.threads,
                });
                queue.push_back(ShellStreamMessage::Synchronized { seq: snap.seq });
            }
            (queue, head)
        };

        Ok(ShellSubscription {
            db: Arc::clone(&self.db),
            initial,
            live,
            head_seq,
        })
    }
}

#[derive(Clone)]
pub struct ThreadStream {
    db: Arc<Mutex<Database>>,
    hub: Arc<StreamHub>,
}

impl ThreadStream {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        Self { db, hub }
    }

    /// Subscribes to a single thread's updates and ephemeral text/reasoning deltas.
    /// Returns `Ok(None)` if the thread does not exist.
    pub fn subscribe(
        &self,
        thread_id: &ThreadId,
        after_seq: Option<i64>,
    ) -> Result<Option<ThreadSubscription>> {
        let live = self.hub.subscribe_thread_raw(thread_id);
        let (initial, head_seq) = {
            let db = self.db.lock().expect("database mutex poisoned");
            let conn = db.connection();
            let head = ProjectionStore::latest_seq(conn)?;
            let pruned = ProjectionStore::pruned_through_seq(conn)?;

            let can_replay = after_seq
                .and_then(|s| u64::try_from(s).ok())
                .filter(|&s| s <= head && s >= pruned && head.saturating_sub(s) <= MAX_THREAD_REPLAY_GAP);

            let mut queue = VecDeque::new();
            if let Some(cursor) = can_replay {
                // Verify thread still exists before replaying.
                if ProjectionStore::get_thread_shell(conn, thread_id)?.is_none() {
                    return Ok(None);
                }
                let events =
                    ProjectionStore::read_events_range(conn, cursor, head, Some(thread_id))?;
                for ev in &events {
                    if let Some((_, msg)) = thread_message_from_event(ev) {
                        queue.push_back(msg);
                    }
                }
                queue.push_back(ThreadStreamMessage::Synchronized { seq: head });
            } else {
                let Some(detail) = ProjectionStore::get_thread_detail(conn, thread_id)? else {
                    return Ok(None);
                };
                let seq = detail.seq;
                queue.push_back(ThreadStreamMessage::Snapshot { seq, detail });
                queue.push_back(ThreadStreamMessage::Synchronized { seq });
            }
            (queue, head)
        };

        Ok(Some(ThreadSubscription {
            db: Arc::clone(&self.db),
            thread_id: thread_id.clone(),
            initial,
            live,
            head_seq,
        }))
    }
}

fn shell_msg_seq(msg: &ShellStreamMessage) -> u64 {
    match msg {
        ShellStreamMessage::Snapshot { seq, .. }
        | ShellStreamMessage::ProjectUpserted { seq, .. }
        | ShellStreamMessage::ProjectRemoved { seq, .. }
        | ShellStreamMessage::ThreadUpserted { seq, .. }
        | ShellStreamMessage::ThreadRemoved { seq, .. }
        | ShellStreamMessage::Synchronized { seq } => *seq,
    }
}

fn thread_msg_seq(msg: &ThreadStreamMessage) -> u64 {
    match msg {
        ThreadStreamMessage::Snapshot { seq, .. }
        | ThreadStreamMessage::ThreadUpdated { seq, .. }
        | ThreadStreamMessage::RunUpdated { seq, .. }
        | ThreadStreamMessage::ItemUpserted { seq, .. }
        | ThreadStreamMessage::TextDelta { seq, .. }
        | ThreadStreamMessage::RequestUpdated { seq, .. }
        | ThreadStreamMessage::DelegatedTaskUpdated { seq, .. }
        | ThreadStreamMessage::Synchronized { seq } => *seq,
    }
}
