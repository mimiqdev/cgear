//! Bounded 60Hz outbound coalescing for high-frequency WebSocket streaming frames.
//!
//! Coalesces contiguous `TextDelta` (`ThreadEvent` / `PeerThreadEvent`) and
//! `TerminalOutput` (`!replace`) frames while strictly preserving:
//! - Immediate first-byte / isolated-delta flush (no artificial 16 ms latency).
//! - Exact concatenation of payloads and monotonic sequence invariants.
//! - Global FIFO barrier ordering around all non-mergeable control/lifecycle frames.
//! - Per-thread / per-terminal ordering when a stream's sub-key changes.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::ws::Message;
use cgear_contracts::{
    PeerLinkId, RpcError, RunId, TerminalId, ThreadId, ThreadStreamMessage, TurnItemId,
    WsServerFrame,
};
use tokio::sync::mpsc;
use tokio::time::Instant;

/// Target 60Hz coalescing window for contiguous bursts after the immediate first frame.
pub const WS_COALESCE_INTERVAL: Duration = Duration::from_millis(16);

/// Flush a coalesced entry immediately once its buffered payload reaches this size.
pub const WS_COALESCE_MAX_BYTES: usize = 64 * 1024;

/// Maximum distinct concurrent coalesced stream entries buffered at once.
pub const WS_COALESCE_MAX_PENDING: usize = 64;

/// Maximum tracked cooldown timestamps (pruned when stale or over capacity).
const WS_COALESCE_MAX_COOLDOWNS: usize = 256;

/// Unified outbound item sent into a WebSocket connection's single ordered queue.
#[derive(Debug)]
pub enum WsOutItem {
    /// Structured server frame eligible for coalescing before JSON serialization/encryption.
    Frame(Box<WsServerFrame>),
    /// Raw WebSocket control frame (e.g. `Message::Pong`). Always acts as a barrier.
    Raw(Message),
}

pub type WsOutTx = mpsc::UnboundedSender<WsOutItem>;

pub(crate) fn queue_frame(out_tx: &WsOutTx, frame: &WsServerFrame) -> bool {
    out_tx.send(WsOutItem::Frame(Box::new(frame.clone()))).is_ok()
}

pub(crate) fn queue_error(
    out_tx: &WsOutTx,
    request_id: Option<String>,
    code: impl Into<String>,
    message: impl Into<String>,
    retryable: bool,
) {
    let _ = queue_frame(
        out_tx,
        &WsServerFrame::Error {
            request_id,
            error: RpcError {
                code: code.into(),
                message: message.into(),
                retryable,
                details: None,
            },
        },
    );
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum CoalesceScope {
    Thread(ThreadId),
    PeerThread {
        link_id: PeerLinkId,
        remote_thread_id: ThreadId,
    },
    Terminal(TerminalId),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum CoalesceKey {
    ThreadTextDelta {
        outer_thread_id: ThreadId,
        inner_thread_id: ThreadId,
        run_id: Option<RunId>,
        item_id: TurnItemId,
        is_reasoning: bool,
    },
    PeerThreadTextDelta {
        link_id: PeerLinkId,
        remote_thread_id: ThreadId,
        inner_thread_id: ThreadId,
        run_id: Option<RunId>,
        item_id: TurnItemId,
        is_reasoning: bool,
    },
    TerminalOutput {
        terminal_id: TerminalId,
        session_generation: String,
    },
}

impl CoalesceKey {
    fn scope(&self) -> CoalesceScope {
        match self {
            Self::ThreadTextDelta {
                outer_thread_id, ..
            } => CoalesceScope::Thread(outer_thread_id.clone()),
            Self::PeerThreadTextDelta {
                link_id,
                remote_thread_id,
                ..
            } => CoalesceScope::PeerThread {
                link_id: link_id.clone(),
                remote_thread_id: remote_thread_id.clone(),
            },
            Self::TerminalOutput { terminal_id, .. } => {
                CoalesceScope::Terminal(terminal_id.clone())
            }
        }
    }
}

struct PendingEntry {
    key: CoalesceKey,
    scope: CoalesceScope,
    frame: WsServerFrame,
    payload_bytes: usize,
    flush_at: Instant,
}

fn coalesce_info(frame: &WsServerFrame) -> Option<(CoalesceKey, usize)> {
    match frame {
        WsServerFrame::ThreadEvent {
            thread_id,
            message:
                ThreadStreamMessage::TextDelta {
                    thread_id: inner_thread_id,
                    run_id,
                    item_id,
                    delta,
                    is_reasoning,
                    ..
                },
        } => Some((
            CoalesceKey::ThreadTextDelta {
                outer_thread_id: thread_id.clone(),
                inner_thread_id: inner_thread_id.clone(),
                run_id: run_id.clone(),
                item_id: item_id.clone(),
                is_reasoning: *is_reasoning,
            },
            delta.len(),
        )),
        WsServerFrame::PeerThreadEvent {
            link_id,
            remote_thread_id,
            message:
                ThreadStreamMessage::TextDelta {
                    thread_id: inner_thread_id,
                    run_id,
                    item_id,
                    delta,
                    is_reasoning,
                    ..
                },
        } => Some((
            CoalesceKey::PeerThreadTextDelta {
                link_id: link_id.clone(),
                remote_thread_id: remote_thread_id.clone(),
                inner_thread_id: inner_thread_id.clone(),
                run_id: run_id.clone(),
                item_id: item_id.clone(),
                is_reasoning: *is_reasoning,
            },
            delta.len(),
        )),
        WsServerFrame::TerminalOutput {
            terminal_id,
            session_generation,
            replace,
            continuation,
            alternate_screen,
            private_modes,
            data,
            ..
        } if !*replace
            && continuation.is_none()
            && alternate_screen.is_none()
            && private_modes.is_none() =>
        {
            Some((
                CoalesceKey::TerminalOutput {
                    terminal_id: terminal_id.clone(),
                    session_generation: session_generation.clone(),
                },
                data.len(),
            ))
        }
        _ => None,
    }
}

/// Attempts to merge `next` into `pending` (both already known to share the same `CoalesceKey`).
/// Returns `Ok(new_payload_bytes)` on merge, or `Err(next)` if sequence invariants prevent merging.
fn try_merge(pending: &mut WsServerFrame, next: WsServerFrame) -> Result<usize, WsServerFrame> {
    match (pending, next) {
        (
            WsServerFrame::ThreadEvent {
                message:
                    ThreadStreamMessage::TextDelta {
                        seq: prev_seq,
                        delta: prev_delta,
                        ..
                    },
                ..
            },
            next_frame @ WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { seq: next_seq, .. },
                ..
            },
        )
        | (
            WsServerFrame::PeerThreadEvent {
                message:
                    ThreadStreamMessage::TextDelta {
                        seq: prev_seq,
                        delta: prev_delta,
                        ..
                    },
                ..
            },
            next_frame @ WsServerFrame::PeerThreadEvent {
                message: ThreadStreamMessage::TextDelta { seq: next_seq, .. },
                ..
            },
        ) => {
            if next_seq < *prev_seq {
                return Err(next_frame);
            }
            let delta = match next_frame {
                WsServerFrame::ThreadEvent {
                    message: ThreadStreamMessage::TextDelta { delta, .. },
                    ..
                }
                | WsServerFrame::PeerThreadEvent {
                    message: ThreadStreamMessage::TextDelta { delta, .. },
                    ..
                } => delta,
                _ => unreachable!(),
            };
            prev_delta.push_str(&delta);
            *prev_seq = next_seq;
            Ok(prev_delta.len())
        }
        (
            WsServerFrame::TerminalOutput {
                sequence: prev_seq,
                data: prev_data,
                ..
            },
            WsServerFrame::TerminalOutput {
                sequence: next_seq,
                data: next_data,
                terminal_id,
                session_generation,
                replace,
                continuation,
                alternate_screen,
                private_modes,
            },
        ) => {
            // Preserve gap detection: only merge strictly contiguous byte ranges.
            let expected = prev_seq.checked_add(next_data.len() as u64);
            if expected != Some(next_seq) {
                return Err(WsServerFrame::TerminalOutput {
                    terminal_id,
                    session_generation,
                    sequence: next_seq,
                    replace,
                    continuation,
                    alternate_screen,
                    private_modes,
                    data: next_data,
                });
            }
            prev_data.push_str(&next_data);
            *prev_seq = next_seq;
            Ok(prev_data.len())
        }
        (_, other) => Err(other),
    }
}

/// Outbound per-connection coalescer.
///
/// Typical usage inside `ws_loop`:
/// 1. Pass every popped/drained `WsOutItem` into `push(item, now, &mut out)`.
/// 2. Flush `out` immediately over the WebSocket.
/// 3. Arm a sleep timer to `next_deadline()` when `Some`.
/// 4. On timer wake, call `flush_due(now, &mut out)` and send `out`.
pub struct WsFrameCoalescer {
    interval: Duration,
    max_bytes: usize,
    max_pending: usize,
    pending: Vec<PendingEntry>,
    last_sent: HashMap<CoalesceKey, Instant>,
}

impl Default for WsFrameCoalescer {
    fn default() -> Self {
        Self::new(
            WS_COALESCE_INTERVAL,
            WS_COALESCE_MAX_BYTES,
            WS_COALESCE_MAX_PENDING,
        )
    }
}

impl WsFrameCoalescer {
    pub fn new(interval: Duration, max_bytes: usize, max_pending: usize) -> Self {
        Self {
            interval,
            max_bytes,
            max_pending: max_pending.max(1),
            pending: Vec::new(),
            last_sent: HashMap::new(),
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending.iter().map(|entry| entry.flush_at).min()
    }

    #[cfg(test)]
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// Processes an outbound item, appending any frames that must be sent immediately to `out`.
    pub fn push(&mut self, item: WsOutItem, now: Instant, out: &mut Vec<WsOutItem>) {
        match item {
            WsOutItem::Raw(msg) => {
                self.flush_all(now, out);
                out.push(WsOutItem::Raw(msg));
            }
            WsOutItem::Frame(frame) => {
                let frame = *frame;
                let Some((key, payload_bytes)) = coalesce_info(&frame) else {
                    self.flush_all(now, out);
                    out.push(WsOutItem::Frame(Box::new(frame)));
                    return;
                };

                // If we already have a pending entry for this exact key, try to merge.
                if let Some(pos) = self.pending.iter().position(|e| e.key == key) {
                    match try_merge(&mut self.pending[pos].frame, frame) {
                        Ok(new_bytes) => {
                            self.pending[pos].payload_bytes = new_bytes;
                            if new_bytes >= self.max_bytes {
                                let entry = self.pending.remove(pos);
                                self.emit_now(entry.key, entry.frame, now, out);
                            }
                            return;
                        }
                        Err(unmerged) => {
                            // Emit both the previous pending chunk and the out-of-order/gap frame immediately
                            // so clients recover from gaps or stale seqs without waiting for the coalesce timer.
                            let entry = self.pending.remove(pos);
                            self.emit_now(entry.key, entry.frame, now, out);
                            self.emit_now(key, unmerged, now, out);
                            return;
                        }
                    }
                }

                // Different sub-key on the same thread/terminal scope: flush that scope first
                // so ordering within a single thread or terminal is strictly preserved.
                let scope = key.scope();
                self.flush_scope(&scope, now, out);

                self.emit_or_buffer(key, frame, payload_bytes, now, out);
            }
        }
    }

    /// Flushes all pending entries whose coalescing deadline has elapsed.
    pub fn flush_due(&mut self, now: Instant, out: &mut Vec<WsOutItem>) {
        let mut idx = 0;
        while idx < self.pending.len() {
            if self.pending[idx].flush_at <= now {
                let entry = self.pending.remove(idx);
                self.emit_now(entry.key, entry.frame, now, out);
            } else {
                idx += 1;
            }
        }
        self.prune_cooldowns(now);
    }

    /// Flushes all pending entries in FIFO order (used before barrier frames).
    pub fn flush_all(&mut self, now: Instant, out: &mut Vec<WsOutItem>) {
        if self.pending.is_empty() {
            return;
        }
        let entries = std::mem::take(&mut self.pending);
        for entry in entries {
            self.emit_now(entry.key, entry.frame, now, out);
        }
    }

    fn flush_scope(&mut self, scope: &CoalesceScope, now: Instant, out: &mut Vec<WsOutItem>) {
        let mut idx = 0;
        while idx < self.pending.len() {
            if &self.pending[idx].scope == scope {
                let entry = self.pending.remove(idx);
                self.emit_now(entry.key, entry.frame, now, out);
            } else {
                idx += 1;
            }
        }
    }

    fn emit_or_buffer(
        &mut self,
        key: CoalesceKey,
        frame: WsServerFrame,
        payload_bytes: usize,
        now: Instant,
        out: &mut Vec<WsOutItem>,
    ) {
        let in_window = self
            .last_sent
            .get(&key)
            .copied()
            .and_then(|prev| prev.checked_add(self.interval))
            .filter(|&deadline| now < deadline);

        // Immediate flush for first frame, isolated frames after cooldown, or oversized frames.
        let Some(flush_at) = in_window else {
            self.emit_now(key, frame, now, out);
            return;
        };
        if payload_bytes >= self.max_bytes {
            self.emit_now(key, frame, now, out);
            return;
        }

        if self.pending.len() >= self.max_pending {
            let oldest = self.pending.remove(0);
            self.emit_now(oldest.key, oldest.frame, now, out);
        }

        let scope = key.scope();
        self.pending.push(PendingEntry {
            key,
            scope,
            frame,
            payload_bytes,
            flush_at,
        });
    }

    fn emit_now(
        &mut self,
        key: CoalesceKey,
        frame: WsServerFrame,
        now: Instant,
        out: &mut Vec<WsOutItem>,
    ) {
        self.record_sent(key, now);
        out.push(WsOutItem::Frame(Box::new(frame)));
    }

    fn record_sent(&mut self, key: CoalesceKey, now: Instant) {
        if self.last_sent.len() >= WS_COALESCE_MAX_COOLDOWNS && !self.last_sent.contains_key(&key) {
            self.prune_cooldowns(now);
            if self.last_sent.len() >= WS_COALESCE_MAX_COOLDOWNS
                && let Some(stale_key) = self
                    .last_sent
                    .iter()
                    .min_by_key(|(_, ts)| **ts)
                    .map(|(k, _)| k.clone())
            {
                self.last_sent.remove(&stale_key);
            }
        }
        self.last_sent.insert(key, now);
    }

    fn prune_cooldowns(&mut self, now: Instant) {
        let cutoff = now.checked_sub(self.interval);
        if let Some(cutoff) = cutoff {
            self.last_sent.retain(|_, ts| *ts > cutoff);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::IsoDateTime;

    fn text_delta(
        thread_id: &str,
        item_id: &str,
        seq: u64,
        delta: &str,
        is_reasoning: bool,
    ) -> WsOutItem {
        WsOutItem::Frame(Box::new(WsServerFrame::ThreadEvent {
            thread_id: ThreadId::new(thread_id),
            message: ThreadStreamMessage::TextDelta {
                seq,
                thread_id: ThreadId::new(thread_id),
                run_id: Some(RunId::new("run-1")),
                item_id: TurnItemId::new(item_id),
                delta: delta.to_owned(),
                is_reasoning,
            },
        }))
    }

    fn peer_text_delta(
        link_id: &str,
        remote_thread_id: &str,
        item_id: &str,
        seq: u64,
        delta: &str,
    ) -> WsOutItem {
        WsOutItem::Frame(Box::new(WsServerFrame::PeerThreadEvent {
            link_id: PeerLinkId::new(link_id),
            remote_thread_id: ThreadId::new(remote_thread_id),
            message: ThreadStreamMessage::TextDelta {
                seq,
                thread_id: ThreadId::new(remote_thread_id),
                run_id: Some(RunId::new("run-1")),
                item_id: TurnItemId::new(item_id),
                delta: delta.to_owned(),
                is_reasoning: false,
            },
        }))
    }

    fn pty_chunk(terminal_id: &str, generation: &str, seq: u64, data: &str) -> WsOutItem {
        WsOutItem::Frame(Box::new(WsServerFrame::TerminalOutput {
            terminal_id: TerminalId::new(terminal_id),
            session_generation: generation.to_owned(),
            sequence: seq,
            replace: false,
            continuation: None,
            alternate_screen: None,
            private_modes: None,
            data: data.to_owned(),
        }))
    }

    fn unwrap_frame(item: WsOutItem) -> WsServerFrame {
        match item {
            WsOutItem::Frame(f) => *f,
            WsOutItem::Raw(m) => panic!("expected frame, got raw {m:?}"),
        }
    }

    #[test]
    fn isolated_single_delta_flushes_immediately_without_delay() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(text_delta("t1", "item-1", 5, "hello", false), t0, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(coalescer.pending_len(), 0);
        assert!(coalescer.next_deadline().is_none());

        // Another isolated delta after the 16ms window also flushes immediately.
        out.clear();
        let t1 = t0 + WS_COALESCE_INTERVAL;
        coalescer.push(text_delta("t1", "item-1", 5, " world", false), t1, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(coalescer.pending_len(), 0);
        assert!(coalescer.next_deadline().is_none());
    }

    #[test]
    fn burst_of_200_text_deltas_coalesces_with_exact_payload() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut emitted = Vec::new();
        let t0 = Instant::now();
        let mut expected = String::new();

        for i in 0..200u32 {
            let chunk = format!("tok{i} ");
            expected.push_str(&chunk);
            let now = t0 + Duration::from_micros(u64::from(i) * 50); // 10ms total burst
            coalescer.push(text_delta("t1", "item-1", 10, &chunk, false), now, &mut emitted);
        }

        // Only the very first frame should have been sent during the burst.
        assert_eq!(emitted.len(), 1);
        assert_eq!(coalescer.pending_len(), 1);
        assert_eq!(coalescer.next_deadline(), Some(t0 + WS_COALESCE_INTERVAL));

        // Flushing at the 16ms deadline emits the single coalesced remainder.
        coalescer.flush_due(t0 + WS_COALESCE_INTERVAL, &mut emitted);
        assert_eq!(emitted.len(), 2);
        assert_eq!(coalescer.pending_len(), 0);

        let mut actual = String::new();
        for item in emitted {
            match unwrap_frame(item) {
                WsServerFrame::ThreadEvent {
                    message: ThreadStreamMessage::TextDelta { delta, seq, .. },
                    ..
                } => {
                    assert_eq!(seq, 10);
                    actual.push_str(&delta);
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert_eq!(actual, expected);
    }

    #[test]
    fn burst_of_200_pty_chunks_coalesces_with_exact_payload_and_sequence() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut emitted = Vec::new();
        let t0 = Instant::now();
        let mut expected = String::new();
        let mut seq = 0u64;

        for i in 0..200u32 {
            let chunk = format!("line-{i:03}\r\n");
            expected.push_str(&chunk);
            seq += chunk.len() as u64;
            let now = t0 + Duration::from_micros(u64::from(i) * 40);
            coalescer.push(pty_chunk("term-1", "gen-1", seq, &chunk), now, &mut emitted);
        }

        assert_eq!(emitted.len(), 1);
        coalescer.flush_due(t0 + WS_COALESCE_INTERVAL, &mut emitted);
        assert_eq!(emitted.len(), 2);

        let mut actual = String::new();
        let mut last_seq = 0u64;
        for item in emitted {
            match unwrap_frame(item) {
                WsServerFrame::TerminalOutput {
                    sequence,
                    data,
                    replace,
                    ..
                } => {
                    assert!(!replace);
                    assert_eq!(sequence - last_seq, data.len() as u64);
                    last_seq = sequence;
                    actual.push_str(&data);
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert_eq!(actual, expected);
        assert_eq!(last_seq, seq);
    }

    #[test]
    fn non_mergeable_barrier_flushes_pending_before_control_frame() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(text_delta("t1", "item-1", 1, "a", false), t0, &mut out);
        coalescer.push(
            text_delta("t1", "item-1", 1, "b", false),
            t0 + Duration::from_millis(1),
            &mut out,
        );
        coalescer.push(
            text_delta("t1", "item-1", 1, "c", false),
            t0 + Duration::from_millis(2),
            &mut out,
        );
        assert_eq!(out.len(), 1);

        // TerminalExit / Error / Pong / Synchronized / RequestUpdated must flush pending first.
        coalescer.push(
            WsOutItem::Frame(Box::new(WsServerFrame::TerminalExit {
                terminal_id: TerminalId::new("term-1"),
                exit_code: Some(0),
            })),
            t0 + Duration::from_millis(3),
            &mut out,
        );
        assert_eq!(out.len(), 3);
        match unwrap_frame(out.remove(0)) {
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { delta, .. },
                ..
            } => assert_eq!(delta, "a"),
            other => panic!("expected first delta, got {other:?}"),
        }
        match unwrap_frame(out.remove(0)) {
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { delta, .. },
                ..
            } => assert_eq!(delta, "bc"),
            other => panic!("expected coalesced bc before exit, got {other:?}"),
        }
        assert!(matches!(
            unwrap_frame(out.remove(0)),
            WsServerFrame::TerminalExit { exit_code: Some(0), .. }
        ));
    }

    #[test]
    fn same_thread_different_item_flushes_previous_item_first() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(text_delta("t1", "reason-1", 1, "think1", true), t0, &mut out);
        coalescer.push(
            text_delta("t1", "reason-1", 1, " think2", true),
            t0 + Duration::from_millis(1),
            &mut out,
        );
        // Switching to assistant item on same thread flushes reason-1 pending before msg-1.
        coalescer.push(
            text_delta("t1", "msg-1", 1, "answer", false),
            t0 + Duration::from_millis(2),
            &mut out,
        );
        assert_eq!(out.len(), 3);
        assert!(matches!(
            unwrap_frame(out.remove(0)),
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { ref delta, is_reasoning: true, .. },
                ..
            } if delta == "think1"
        ));
        assert!(matches!(
            unwrap_frame(out.remove(0)),
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { ref delta, is_reasoning: true, .. },
                ..
            } if delta == " think2"
        ));
        assert!(matches!(
            unwrap_frame(out.remove(0)),
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::TextDelta { ref delta, is_reasoning: false, .. },
                ..
            } if delta == "answer"
        ));
    }

    #[test]
    fn multi_agent_interleaved_streams_coalesce_independently() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        for i in 0..10u32 {
            let t = t0 + Duration::from_micros(u64::from(i) * 100);
            coalescer.push(text_delta("t1", "i1", 1, "A", false), t, &mut out);
            coalescer.push(text_delta("t2", "i2", 1, "B", false), t, &mut out);
        }
        // First delta of each thread flushed immediately.
        assert_eq!(out.len(), 2);
        assert_eq!(coalescer.pending_len(), 2);

        coalescer.flush_due(t0 + WS_COALESCE_INTERVAL, &mut out);
        assert_eq!(out.len(), 4);
    }

    #[test]
    fn size_cap_flushes_immediately() {
        let mut coalescer = WsFrameCoalescer::new(WS_COALESCE_INTERVAL, 1024, 16);
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(text_delta("t1", "i1", 1, "start", false), t0, &mut out);
        assert_eq!(out.len(), 1);

        let big = "x".repeat(1024);
        coalescer.push(
            text_delta("t1", "i1", 1, &big, false),
            t0 + Duration::from_millis(1),
            &mut out,
        );
        // Should flush immediately instead of waiting for 16ms.
        assert_eq!(out.len(), 2);
        assert_eq!(coalescer.pending_len(), 0);
    }

    #[test]
    fn terminal_gap_and_replace_are_never_merged() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(pty_chunk("term", "g1", 3, "abc"), t0, &mut out);
        coalescer.push(pty_chunk("term", "g1", 6, "def"), t0 + Duration::from_millis(1), &mut out);
        // Intentional gap: seq jumps from 6 to 20 despite 3-byte payload.
        coalescer.push(pty_chunk("term", "g1", 20, "xyz"), t0 + Duration::from_millis(2), &mut out);
        assert_eq!(out.len(), 3);
        assert!(matches!(
            unwrap_frame(out[1].clone_for_test()),
            WsServerFrame::TerminalOutput { sequence: 6, ref data, .. } if data == "def"
        ));
        assert!(matches!(
            unwrap_frame(out[2].clone_for_test()),
            WsServerFrame::TerminalOutput { sequence: 20, ref data, .. } if data == "xyz"
        ));

        // replace: true acts as a barrier and is never merged.
        out.clear();
        coalescer.push(pty_chunk("term", "g1", 23, "111"), t0 + Duration::from_millis(3), &mut out);
        coalescer.push(
            WsOutItem::Frame(Box::new(WsServerFrame::TerminalOutput {
                terminal_id: TerminalId::new("term"),
                session_generation: "g2".to_owned(),
                sequence: 5,
                replace: true,
                continuation: None,
                alternate_screen: None,
                private_modes: None,
                data: "reset".to_owned(),
            })),
            t0 + Duration::from_millis(4),
            &mut out,
        );
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn peer_thread_text_deltas_coalesce() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(peer_text_delta("link-1", "rt-1", "item-1", 2, "hi "), t0, &mut out);
        coalescer.push(
            peer_text_delta("link-1", "rt-1", "item-1", 2, "there"),
            t0 + Duration::from_millis(1),
            &mut out,
        );
        coalescer.push(
            peer_text_delta("link-1", "rt-1", "item-1", 3, "!"),
            t0 + Duration::from_millis(2),
            &mut out,
        );
        coalescer.flush_due(t0 + WS_COALESCE_INTERVAL, &mut out);
        assert_eq!(out.len(), 2);
        match unwrap_frame(out.remove(1)) {
            WsServerFrame::PeerThreadEvent {
                message: ThreadStreamMessage::TextDelta { seq, delta, .. },
                ..
            } => {
                assert_eq!(seq, 3);
                assert_eq!(delta, "there!");
            }
            other => panic!("unexpected frame: {other:?}"),
        }
    }

    #[test]
    fn non_mergeable_thread_synchronized_and_preview_flush_in_order() {
        let mut coalescer = WsFrameCoalescer::default();
        let mut out = Vec::new();
        let t0 = Instant::now();

        coalescer.push(text_delta("t1", "i1", 1, "first", false), t0, &mut out);
        coalescer.push(
            text_delta("t1", "i1", 1, " second", false),
            t0 + Duration::from_millis(1),
            &mut out,
        );
        coalescer.push(
            WsOutItem::Frame(Box::new(WsServerFrame::ThreadEvent {
                thread_id: ThreadId::new("t1"),
                message: ThreadStreamMessage::Synchronized { seq: 1 },
            })),
            t0 + Duration::from_millis(2),
            &mut out,
        );
        let _ = IsoDateTime::now();
        assert_eq!(out.len(), 3);
        assert!(matches!(
            unwrap_frame(out.remove(2)),
            WsServerFrame::ThreadEvent {
                message: ThreadStreamMessage::Synchronized { seq: 1 },
                ..
            }
        ));
    }

    impl WsOutItem {
        fn clone_for_test(&self) -> Self {
            match self {
                Self::Frame(f) => Self::Frame(f.clone()),
                Self::Raw(m) => Self::Raw(m.clone()),
            }
        }
    }
}
