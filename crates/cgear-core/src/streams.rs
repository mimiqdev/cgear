use std::collections::VecDeque;
use std::time::Duration;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use cgear_contracts::{ShellStreamMessage, ThreadId, ThreadStreamMessage};
use tokio::sync::broadcast;

use crate::event_sink::StreamHub;
use crate::persistence::{Database, ReadPool};
use crate::projection::{
    ProjectionStore, shell_message_from_event, thread_message_from_event,
};

pub const MAX_SHELL_REPLAY_GAP: u64 = 1_000;
pub const MAX_THREAD_REPLAY_GAP: u64 = 256;
pub const MAX_SHELL_REPLAY_RAW_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_THREAD_REPLAY_RAW_BYTES: u64 = 1_048_576;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplayDecision {
    UpToDate,
    Replay(u64),
    Snapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThreadResync {
    Ready,
    Deleted,
    RetryLater,
}

fn classify_cursor(after_seq: Option<i64>, head: u64, pruned: u64, max_gap: u64) -> ReplayDecision {
    let Some(cursor) = after_seq.and_then(|s| u64::try_from(s).ok()) else {
        return ReplayDecision::Snapshot;
    };
    if cursor > head {
        return ReplayDecision::Snapshot;
    }
    // A cursor at a positive head missed nothing even if pruning passed head.
    // On an empty log (head == 0), cursor 0 is up to date only if nothing was pruned.
    if cursor == head && (head > 0 || pruned == 0) {
        return ReplayDecision::UpToDate;
    }
    if cursor < pruned || head.saturating_sub(cursor) > max_gap {
        return ReplayDecision::Snapshot;
    }
    ReplayDecision::Replay(cursor)
}

fn should_fallback_after_prune_recheck(cursor: u64, head: u64, pruned_after: u64) -> bool {
    cursor < head && cursor < pruned_after
}

fn unwrap_arc<T: Clone>(msg: Arc<T>) -> T {
    Arc::try_unwrap(msg).unwrap_or_else(|arc| (*arc).clone())
}

/// Live shell stream subscription that replays missed events (or falls back to an
/// authoritative snapshot) before delivering live deltas with sequence deduplication.
pub struct ShellSubscription {
    db: Arc<Mutex<Database>>,
    read_pool: ReadPool,
    initial: VecDeque<ShellStreamMessage>,
    live: broadcast::Receiver<Arc<ShellStreamMessage>>,
    head_seq: u64,
    needs_resync: bool,
}

impl ShellSubscription {
    fn resync_snapshot(&mut self) -> Option<ShellStreamMessage> {
        let snap = self
            .read_pool
            .with_read_transaction(&self.db, |tx| ProjectionStore::get_shell_snapshot(tx))
            .ok()?;
        self.head_seq = self.head_seq.max(snap.seq);
        self.needs_resync = false;
        Some(ShellStreamMessage::Snapshot {
            seq: snap.seq,
            projects: snap.projects,
            threads: snap.threads,
            topics: snap.topics,
            pending_attention: snap.pending_attention,
        })
    }

    pub async fn recv(&mut self) -> Option<ShellStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        let mut retry = Duration::from_millis(50);
        loop {
            if self.needs_resync {
                if let Some(snapshot) = self.resync_snapshot() {
                    return Some(snapshot);
                }
                // The stream can stay idle after a gap. Retry without consuming later frames.
                if self.live.is_closed() {
                    return None;
                }
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(Duration::from_secs(2));
                continue;
            }
            match self.live.recv().await {
                Ok(msg) => {
                    let msg = unwrap_arc(msg);
                    let seq = shell_msg_seq(&msg);
                    let is_attention = matches!(msg, ShellStreamMessage::AttentionUpdated { .. });
                    if if is_attention {
                        seq < self.head_seq
                    } else {
                        seq <= self.head_seq
                    } {
                        continue;
                    }
                    self.head_seq = self.head_seq.max(seq);
                    return Some(msg);
                }
                Err(broadcast::error::RecvError::Lagged(_)) => self.needs_resync = true,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    pub fn try_recv(&mut self) -> Option<ShellStreamMessage> {
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        if self.needs_resync {
            return self.resync_snapshot();
        }
        loop {
            match self.live.try_recv() {
                Ok(msg) => {
                    let msg = unwrap_arc(msg);
                    let seq = shell_msg_seq(&msg);
                    let is_attention = matches!(msg, ShellStreamMessage::AttentionUpdated { .. });
                    if if is_attention {
                        seq < self.head_seq
                    } else {
                        seq <= self.head_seq
                    } {
                        continue;
                    }
                    self.head_seq = self.head_seq.max(seq);
                    return Some(msg);
                }
                Err(broadcast::error::TryRecvError::Lagged(_)) => {
                    self.needs_resync = true;
                    return self.resync_snapshot();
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
    read_pool: ReadPool,
    thread_id: ThreadId,
    initial: VecDeque<ThreadStreamMessage>,
    live: broadcast::Receiver<Arc<ThreadStreamMessage>>,
    head_seq: u64,
    needs_resync: bool,
    closed: bool,
}

impl ThreadSubscription {
    pub fn thread_id(&self) -> &ThreadId {
        &self.thread_id
    }

    fn resync_snapshot(&mut self) -> (ThreadResync, Option<ThreadStreamMessage>) {
        let thread_id = self.thread_id.clone();
        match self
            .read_pool
            .with_read_transaction(&self.db, |tx| ProjectionStore::get_thread_detail(tx, &thread_id))
        {
            Ok(Some(detail)) => {
                let seq = detail.seq;
                self.head_seq = self.head_seq.max(seq);
                self.needs_resync = false;
                (
                    ThreadResync::Ready,
                    Some(ThreadStreamMessage::Snapshot { seq, detail }),
                )
            }
            Ok(None) => {
                self.needs_resync = false;
                self.closed = true;
                (ThreadResync::Deleted, None)
            }
            Err(_) => (ThreadResync::RetryLater, None),
        }
    }

    pub async fn recv(&mut self) -> Option<ThreadStreamMessage> {
        if self.closed {
            return None;
        }
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        let mut retry = Duration::from_millis(50);
        loop {
            if self.needs_resync {
                match self.resync_snapshot() {
                    (ThreadResync::Ready, Some(snapshot)) => return Some(snapshot),
                    (ThreadResync::Deleted, _) => return None,
                    _ => {}
                }
                // The stream can stay idle after a gap. Retry without consuming later frames.
                if self.live.is_closed() {
                    return None;
                }
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(Duration::from_secs(2));
                continue;
            }
            match self.live.recv().await {
                Ok(msg) => {
                    if !self.should_forward(&msg) {
                        continue;
                    }
                    return Some(unwrap_arc(msg));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => self.needs_resync = true,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    pub fn try_recv(&mut self) -> Option<ThreadStreamMessage> {
        if self.closed {
            return None;
        }
        if let Some(msg) = self.initial.pop_front() {
            return Some(msg);
        }
        if self.needs_resync {
            return self.resync_snapshot().1;
        }
        loop {
            match self.live.try_recv() {
                Ok(msg) => {
                    if !self.should_forward(&msg) {
                        continue;
                    }
                    return Some(unwrap_arc(msg));
                }
                Err(broadcast::error::TryRecvError::Lagged(_)) => {
                    self.needs_resync = true;
                    return self.resync_snapshot().1;
                }
                Err(_) => return None,
            }
        }
    }

    fn should_forward(&mut self, msg: &ThreadStreamMessage) -> bool {
        match msg {
            // Ephemeral streaming deltas share the latest persisted seq and must always flow.
            ThreadStreamMessage::TextDelta { seq, .. } => *seq >= self.head_seq,
            ThreadStreamMessage::PreviewStateUpdated { .. } => true,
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
    read_pool: ReadPool,
    hub: Arc<StreamHub>,
}

impl ShellStream {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        let read_pool = db.lock().expect("database mutex poisoned").read_pool();
        Self { db, read_pool, hub }
    }

    /// Subscribes to shell events. Subscribes to the live broadcast channel *before*
    /// reading SQLite so no committed event can slip through the gap.
    pub fn subscribe(&self, after_seq: Option<i64>) -> Result<ShellSubscription> {
        let live = self.hub.subscribe_shell_raw();
        let (initial, head_seq) = self.read_pool.with_read_transaction(&self.db, |tx| {
            let head = ProjectionStore::latest_seq(tx)?;
            let pruned = ProjectionStore::pruned_through_seq(tx)?;

            let mut queue = VecDeque::new();
            let resolved_head = match classify_cursor(after_seq, head, pruned, MAX_SHELL_REPLAY_GAP) {
                ReplayDecision::UpToDate => {
                    let attention = ProjectionStore::list_pending_attention(tx)?;
                    queue.push_back(ShellStreamMessage::AttentionUpdated {
                        seq: head,
                        items: attention,
                    });
                    queue.push_back(ShellStreamMessage::Synchronized { seq: head });
                    head
                }
                ReplayDecision::Replay(cursor) => {
                    let (count, raw_bytes) =
                        ProjectionStore::read_replay_stats(tx, cursor, head, None, true)?;
                    if count <= MAX_SHELL_REPLAY_GAP && raw_bytes <= MAX_SHELL_REPLAY_RAW_BYTES {
                        let events = ProjectionStore::read_shell_events_range(tx, cursor, head)?;
                        let pruned_after = ProjectionStore::pruned_through_seq(tx)?;
                        if should_fallback_after_prune_recheck(cursor, head, pruned_after) {
                            let snap = ProjectionStore::get_shell_snapshot(tx)?;
                            queue.push_back(ShellStreamMessage::Snapshot {
                                seq: snap.seq,
                                projects: snap.projects,
                                threads: snap.threads,
                                topics: snap.topics,
                                pending_attention: snap.pending_attention,
                            });
                            queue.push_back(ShellStreamMessage::Synchronized { seq: snap.seq });
                            snap.seq
                        } else {
                            for ev in &events {
                                if let Some(msg) = shell_message_from_event(ev) {
                                    queue.push_back(msg);
                                }
                            }
                            let attention = ProjectionStore::list_pending_attention(tx)?;
                            queue.push_back(ShellStreamMessage::AttentionUpdated {
                                seq: head,
                                items: attention,
                            });
                            queue.push_back(ShellStreamMessage::Synchronized { seq: head });
                            head
                        }
                    } else {
                        let snap = ProjectionStore::get_shell_snapshot(tx)?;
                        queue.push_back(ShellStreamMessage::Snapshot {
                            seq: snap.seq,
                            projects: snap.projects,
                            threads: snap.threads,
                            topics: snap.topics,
                            pending_attention: snap.pending_attention,
                        });
                        queue.push_back(ShellStreamMessage::Synchronized { seq: snap.seq });
                        snap.seq
                    }
                }
                ReplayDecision::Snapshot => {
                    let snap = ProjectionStore::get_shell_snapshot(tx)?;
                    queue.push_back(ShellStreamMessage::Snapshot {
                        seq: snap.seq,
                        projects: snap.projects,
                        threads: snap.threads,
                        topics: snap.topics,
                        pending_attention: snap.pending_attention,
                    });
                    queue.push_back(ShellStreamMessage::Synchronized { seq: snap.seq });
                    snap.seq
                }
            };
            Ok((queue, resolved_head))
        })?;

        Ok(ShellSubscription {
            db: Arc::clone(&self.db),
            read_pool: self.read_pool.clone(),
            initial,
            live,
            head_seq,
            needs_resync: false,
        })
    }
}

#[derive(Clone)]
pub struct ThreadStream {
    db: Arc<Mutex<Database>>,
    read_pool: ReadPool,
    hub: Arc<StreamHub>,
}

impl ThreadStream {
    pub fn new(db: Arc<Mutex<Database>>, hub: Arc<StreamHub>) -> Self {
        let read_pool = db.lock().expect("database mutex poisoned").read_pool();
        Self { db, read_pool, hub }
    }

    /// Subscribes to a single thread's updates and ephemeral text/reasoning deltas.
    /// Returns `Ok(None)` if the thread does not exist.
    pub fn subscribe(
        &self,
        thread_id: &ThreadId,
        after_seq: Option<i64>,
    ) -> Result<Option<ThreadSubscription>> {
        let live = self.hub.subscribe_thread_raw(thread_id);
        let Some((initial, head_seq)) =
            self.read_pool.with_read_transaction(&self.db, |tx| {
                let head = ProjectionStore::latest_seq(tx)?;
                let pruned = ProjectionStore::pruned_through_seq(tx)?;

                let mut queue = VecDeque::new();
                let resolved_head =
                    match classify_cursor(after_seq, head, pruned, MAX_THREAD_REPLAY_GAP) {
                        ReplayDecision::UpToDate => {
                            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                                return Ok(None);
                            }
                            queue.push_back(ThreadStreamMessage::Synchronized { seq: head });
                            head
                        }
                        ReplayDecision::Replay(cursor) => {
                            // Verify thread still exists before replaying.
                            if ProjectionStore::get_thread_shell(tx, thread_id)?.is_none() {
                                return Ok(None);
                            }
                            let (count, raw_bytes) = ProjectionStore::read_replay_stats(
                                tx,
                                cursor,
                                head,
                                Some(thread_id),
                                false,
                            )?;
                            if count <= MAX_THREAD_REPLAY_GAP
                                && raw_bytes <= MAX_THREAD_REPLAY_RAW_BYTES
                            {
                                let events = ProjectionStore::read_events_range(
                                    tx,
                                    cursor,
                                    head,
                                    Some(thread_id),
                                )?;
                                let pruned_after = ProjectionStore::pruned_through_seq(tx)?;
                                if should_fallback_after_prune_recheck(cursor, head, pruned_after) {
                                    let Some(detail) =
                                        ProjectionStore::get_thread_detail(tx, thread_id)?
                                    else {
                                        return Ok(None);
                                    };
                                    let seq = detail.seq;
                                    queue.push_back(ThreadStreamMessage::Snapshot { seq, detail });
                                    queue.push_back(ThreadStreamMessage::Synchronized { seq });
                                    seq
                                } else {
                                    for ev in &events {
                                        if let Some((_, msg)) = thread_message_from_event(ev) {
                                            queue.push_back(msg);
                                        }
                                    }
                                    queue.push_back(ThreadStreamMessage::Synchronized { seq: head });
                                    head
                                }
                            } else {
                                let Some(detail) =
                                    ProjectionStore::get_thread_detail(tx, thread_id)?
                                else {
                                    return Ok(None);
                                };
                                let seq = detail.seq;
                                queue.push_back(ThreadStreamMessage::Snapshot { seq, detail });
                                queue.push_back(ThreadStreamMessage::Synchronized { seq });
                                seq
                            }
                        }
                        ReplayDecision::Snapshot => {
                            let Some(detail) = ProjectionStore::get_thread_detail(tx, thread_id)?
                            else {
                                return Ok(None);
                            };
                            let seq = detail.seq;
                            queue.push_back(ThreadStreamMessage::Snapshot { seq, detail });
                            queue.push_back(ThreadStreamMessage::Synchronized { seq });
                            seq
                        }
                    };
                Ok(Some((queue, resolved_head)))
            })?
        else {
            return Ok(None);
        };

        Ok(Some(ThreadSubscription {
            db: Arc::clone(&self.db),
            read_pool: self.read_pool.clone(),
            thread_id: thread_id.clone(),
            initial,
            live,
            head_seq,
            needs_resync: false,
            closed: false,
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
        | ShellStreamMessage::TopicUpserted { seq, .. }
        | ShellStreamMessage::TopicMemoryCandidateUpdated { seq, .. }
        | ShellStreamMessage::AttentionUpdated { seq, .. }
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
        | ThreadStreamMessage::DelegationContextUpdated { seq, .. }
        | ThreadStreamMessage::PreviewStateUpdated { seq, .. }
        | ThreadStreamMessage::Synchronized { seq } => *seq,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_cursor_handles_empty_log_pruned_and_head_cases() {
        // Fresh empty log
        assert_eq!(classify_cursor(None, 0, 0, 256), ReplayDecision::Snapshot);
        assert_eq!(classify_cursor(Some(-1), 0, 0, 256), ReplayDecision::Snapshot);
        assert_eq!(classify_cursor(Some(0), 0, 0, 256), ReplayDecision::UpToDate);
        assert_eq!(classify_cursor(Some(5), 0, 0, 256), ReplayDecision::Snapshot);

        // Empty log where pruned_through advanced past 0
        assert_eq!(classify_cursor(Some(0), 0, 10, 256), ReplayDecision::Snapshot);

        // Partially pruned log
        assert_eq!(classify_cursor(Some(4), 10, 5, 256), ReplayDecision::Snapshot);
        assert_eq!(classify_cursor(Some(5), 10, 5, 256), ReplayDecision::Replay(5));
        assert_eq!(classify_cursor(Some(10), 10, 5, 256), ReplayDecision::UpToDate);
        assert_eq!(classify_cursor(Some(11), 10, 5, 256), ReplayDecision::Snapshot);

        // Cursor at positive head remains up-to-date even when pruned_through > head
        assert_eq!(classify_cursor(Some(10), 10, 15, 256), ReplayDecision::UpToDate);
        assert_eq!(classify_cursor(Some(9), 10, 15, 256), ReplayDecision::Snapshot);

        // Gap bound
        assert_eq!(classify_cursor(Some(44), 300, 0, 256), ReplayDecision::Replay(44));
        assert_eq!(classify_cursor(Some(43), 300, 0, 256), ReplayDecision::Snapshot);
    }

    #[test]
    fn mid_read_prune_recheck_flags_stale_replay_only_when_behind_head() {
        assert!(should_fallback_after_prune_recheck(2, 10, 3));
        assert!(!should_fallback_after_prune_recheck(3, 10, 3));
        assert!(!should_fallback_after_prune_recheck(10, 10, 15));
    }
}
