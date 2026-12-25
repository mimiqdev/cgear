//! Per-item command/tool output subscription over existing thread event streams.
//!
//! Unlike PTY terminals (`terminalAttach`), this module streams output from
//! `TurnItem::ToolCall` entries persisted through `cgear-core`'s thread event log.
//! It never allocates or attaches to a PTY.

use std::time::Duration;

use axum::extract::ws::Message;
use cgear_contracts::{
    CommandOutputKind, RpcError, ThreadId, ThreadStreamMessage, ToolCallStatus, TurnItem,
    TurnItemId, WsServerFrame,
};
use cgear_core::ProjectionStore;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::http_ws::{AppState, queue_error, queue_frame};

/// Bounded UTF-8 tail retained per command output frame/subscription (aligned
/// with upstream `TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024`).
pub(crate) const COMMAND_OUTPUT_TAIL_BYTES: usize = 64 * 1024;
/// Maximum incremental delta sent as `kind: "append"`; larger jumps send `replace`.
const COMMAND_OUTPUT_MAX_APPEND_BYTES: usize = 16 * 1024;
/// Minimum interval between running output frames (aligned with upstream 100ms).
const COMMAND_OUTPUT_FRAME_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone)]
struct PendingUpdate {
    seq: u64,
    text: String,
    running: bool,
}

#[derive(Debug)]
struct CommandOutputEncoder {
    thread_id: ThreadId,
    item_id: TurnItemId,
    max_tail_bytes: usize,
    max_append_bytes: usize,
    has_emitted: bool,
    last_seq: u64,
    last_raw_len: usize,
    last_tail: String,
    last_truncated: bool,
}

impl CommandOutputEncoder {
    fn new(thread_id: ThreadId, item_id: TurnItemId) -> Self {
        Self {
            thread_id,
            item_id,
            max_tail_bytes: COMMAND_OUTPUT_TAIL_BYTES,
            max_append_bytes: COMMAND_OUTPUT_MAX_APPEND_BYTES,
            has_emitted: false,
            last_seq: 0,
            last_raw_len: 0,
            last_tail: String::new(),
            last_truncated: false,
        }
    }

    #[cfg(test)]
    fn with_limits(
        thread_id: ThreadId,
        item_id: TurnItemId,
        max_tail_bytes: usize,
        max_append_bytes: usize,
    ) -> Self {
        Self {
            thread_id,
            item_id,
            max_tail_bytes,
            max_append_bytes,
            has_emitted: false,
            last_seq: 0,
            last_raw_len: 0,
            last_tail: String::new(),
            last_truncated: false,
        }
    }

    /// Seeds state when a client reconnects at the exact current head sequence so
    /// the server avoids duplicating an already-delivered running snapshot.
    fn seed_baseline(&mut self, seq: u64, text: &str) {
        let (tail, truncated) = bounded_tail(text, self.max_tail_bytes);
        self.has_emitted = true;
        self.last_seq = seq;
        self.last_raw_len = text.len();
        self.last_tail = tail.to_owned();
        self.last_truncated = truncated;
    }

    fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Encodes the next snapshot into a `replace` or `append` frame, or `None` if
    /// it is a duplicate running snapshot or stale sequence.
    fn encode(&mut self, seq: u64, text: &str, running: bool) -> Option<WsServerFrame> {
        if self.has_emitted && seq < self.last_seq {
            return None;
        }
        let (tail, truncated) = bounded_tail(text, self.max_tail_bytes);

        // Terminal updates always emit an authoritative bounded `replace`.
        if !running {
            self.has_emitted = true;
            self.last_seq = seq;
            self.last_raw_len = text.len();
            self.last_tail = tail.to_owned();
            self.last_truncated = truncated;
            return Some(WsServerFrame::CommandOutput {
                thread_id: self.thread_id.clone(),
                item_id: self.item_id.clone(),
                seq,
                kind: CommandOutputKind::Replace,
                text: tail.to_owned(),
                truncated,
                running: false,
            });
        }

        if !self.has_emitted {
            self.has_emitted = true;
            self.last_seq = seq;
            self.last_raw_len = text.len();
            self.last_tail = tail.to_owned();
            self.last_truncated = truncated;
            return Some(WsServerFrame::CommandOutput {
                thread_id: self.thread_id.clone(),
                item_id: self.item_id.clone(),
                seq,
                kind: CommandOutputKind::Replace,
                text: tail.to_owned(),
                truncated,
                running: true,
            });
        }

        // Suppress unchanged running snapshots (e.g. non-output metadata updates).
        if text.len() == self.last_raw_len
            && truncated == self.last_truncated
            && tail == self.last_tail
        {
            return None;
        }

        // A sliding tail discards a prefix that append alone cannot represent.
        let can_append = text.len() > self.last_raw_len
            && !truncated
            && (text.len() - self.last_raw_len) <= self.max_append_bytes
            && text.is_char_boundary(self.last_raw_len)
            && bounded_tail(&text[..self.last_raw_len], self.max_tail_bytes).0 == self.last_tail;

        let (kind, payload_text) = if can_append {
            (CommandOutputKind::Append, text[self.last_raw_len..].to_owned())
        } else {
            (CommandOutputKind::Replace, tail.to_owned())
        };

        self.last_seq = seq;
        self.last_raw_len = text.len();
        self.last_tail = tail.to_owned();
        self.last_truncated = truncated;

        Some(WsServerFrame::CommandOutput {
            thread_id: self.thread_id.clone(),
            item_id: self.item_id.clone(),
            seq,
            kind,
            text: payload_text,
            truncated,
            running: true,
        })
    }
}

pub(crate) fn is_tool_call_running(status: ToolCallStatus) -> bool {
    matches!(status, ToolCallStatus::Pending | ToolCallStatus::InProgress)
}

/// Computes a UTF-8-safe bounded tail of `text` up to `max_bytes`.
/// When dropping earlier bytes, prefers starting right after a newline if the
/// remaining suffix still covers at least half of `max_bytes`.
pub(crate) fn bounded_tail(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    let candidate = &text[start..];
    if let Some(nl) = candidate.find('\n') {
        let after_nl = &candidate[nl + 1..];
        if !after_nl.is_empty() && after_nl.len() >= max_bytes / 2 {
            return (after_nl, true);
        }
    }
    (candidate, true)
}

/// Extracts displayable command/tool text from persisted `TurnItem::ToolCall.output`.
/// Handles Codex string outputs, Pi/MCP `{ content: [{ text }] }` blocks,
/// `{ stdout, stderr }` envelopes, ACP content arrays, and arbitrary JSON values.
pub(crate) fn extract_tool_output_text(output: Option<&Value>) -> String {
    let Some(value) = output else {
        return String::new();
    };
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            if let Some(content) = map.get("content").and_then(Value::as_array) {
                let texts: Vec<&str> = content
                    .iter()
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .collect();
                if !texts.is_empty() {
                    return texts.join("\n");
                }
            }
            if map.contains_key("stdout") || map.contains_key("stderr") {
                let stdout = map.get("stdout").and_then(Value::as_str).unwrap_or("");
                let stderr = map.get("stderr").and_then(Value::as_str).unwrap_or("");
                if !stdout.is_empty() || !stderr.is_empty() {
                    return if !stdout.is_empty() && !stderr.is_empty() && !stdout.ends_with('\n') {
                        format!("{stdout}\n{stderr}")
                    } else {
                        format!("{stdout}{stderr}")
                    };
                }
            }
            serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
        }
        Value::Array(items) => {
            let texts: Vec<&str> = items
                .iter()
                .filter_map(|block| {
                    block.get("text").and_then(Value::as_str).or_else(|| {
                        block
                            .get("content")
                            .and_then(|inner| inner.get("text"))
                            .and_then(Value::as_str)
                    })
                })
                .collect();
            if !texts.is_empty() {
                return texts.join("\n");
            }
            serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
        }
        other => other.to_string(),
    }
}

fn rpc_error(code: &str, message: impl Into<String>, retryable: bool) -> RpcError {
    RpcError {
        code: code.to_owned(),
        message: message.into(),
        retryable,
        details: None,
    }
}

fn read_tool_call_state(
    state: &AppState,
    thread_id: &ThreadId,
    item_id: &TurnItemId,
) -> Result<(u64, String, bool), RpcError> {
    let db = state.db();
    let conn = db.connection();
    let head_seq = ProjectionStore::latest_seq(conn)
        .map_err(|err| rpc_error("subscribe_failed", err.to_string(), true))?;
    if ProjectionStore::get_thread_shell(conn, thread_id)
        .map_err(|err| rpc_error("subscribe_failed", err.to_string(), true))?
        .is_none()
    {
        return Err(rpc_error(
            "thread_not_found",
            format!("Thread {thread_id} not found."),
            false,
        ));
    }
    let Some(item) = ProjectionStore::get_turn_item_for_thread(conn, thread_id, item_id)
        .map_err(|err| rpc_error("subscribe_failed", err.to_string(), true))?
    else {
        return Err(rpc_error(
            "command_not_found",
            format!("Command item {item_id} not found on thread {thread_id}."),
            false,
        ));
    };
    match item {
        TurnItem::ToolCall { output, status, .. } => Ok((
            head_seq,
            extract_tool_output_text(output.as_ref()),
            is_tool_call_running(status),
        )),
        _ => Err(rpc_error(
            "invalid_command_item",
            format!("Item {item_id} is not a tool/command execution item."),
            false,
        )),
    }
}

fn turn_item_id(item: &TurnItem) -> &TurnItemId {
    match item {
        TurnItem::UserMessage { id, .. }
        | TurnItem::AssistantMessage { id, .. }
        | TurnItem::Reasoning { id, .. }
        | TurnItem::ToolCall { id, .. }
        | TurnItem::RuntimeRequest { id, .. }
        | TurnItem::Error { id, .. }
        | TurnItem::SystemNote { id, .. }
        | TurnItem::SecretRequest { id, .. } => id,
    }
}

fn extract_matching_update(
    state: &AppState,
    thread_id: &ThreadId,
    item_id: &TurnItemId,
    msg: ThreadStreamMessage,
) -> Result<Option<PendingUpdate>, RpcError> {
    match msg {
        ThreadStreamMessage::ItemUpserted { seq, item } if turn_item_id(&item) == item_id => match item {
            TurnItem::ToolCall { output, status, .. } => Ok(Some(PendingUpdate {
                seq,
                text: extract_tool_output_text(output.as_ref()),
                running: is_tool_call_running(status),
            })),
            _ => Err(rpc_error(
                "invalid_command_item",
                format!("Item {item_id} is not a tool/command execution item."),
                false,
            )),
        },
        ThreadStreamMessage::Snapshot { seq, detail } => {
            if let Some(item) = detail.items.into_iter().find(|it| turn_item_id(it) == item_id) {
                match item {
                    TurnItem::ToolCall { output, status, .. } => Ok(Some(PendingUpdate {
                        seq,
                        text: extract_tool_output_text(output.as_ref()),
                        running: is_tool_call_running(status),
                    })),
                    _ => Err(rpc_error(
                        "invalid_command_item",
                        format!("Item {item_id} is not a tool/command execution item."),
                        false,
                    )),
                }
            } else {
                // Item may be outside the snapshot's paged window; read directly.
                let (_, text, running) = read_tool_call_state(state, thread_id, item_id)?;
                Ok(Some(PendingUpdate { seq, text, running }))
            }
        }
        _ => Ok(None),
    }
}

/// Validates target ownership & type, subscribes to the thread stream before
/// handing off updates, and spawns a bounded, throttled forwarder task.
pub(crate) fn start_command_output_subscription(
    state: &AppState,
    thread_id: ThreadId,
    item_id: TurnItemId,
    after_seq: Option<u64>,
    out_tx: mpsc::UnboundedSender<Message>,
) -> Result<JoinHandle<()>, RpcError> {
    let (head_seq, initial_text, initial_running) =
        read_tool_call_state(state, &thread_id, &item_id)?;

    let mut encoder = CommandOutputEncoder::new(thread_id.clone(), item_id.clone());

    // Terminal items always emit one authoritative bounded `replace` and finish
    // immediately without opening a long-lived thread stream.
    if !initial_running {
        if let Some(frame) = encoder.encode(head_seq, &initial_text, false) {
            let _ = queue_frame(&out_tx, &frame);
        }
        return Ok(tokio::spawn(async {}));
    }

    // Subscribe to the thread stream starting from `head_seq` so updates that
    // commit between the snapshot read above and broadcast attachment are replayed.
    let sub_cursor = i64::try_from(head_seq).ok();
    let mut sub = match state.orchestrator.subscribe_thread(&thread_id, sub_cursor) {
        Ok(Some(sub)) => sub,
        Ok(None) => {
            return Err(rpc_error(
                "thread_not_found",
                format!("Thread {thread_id} not found."),
                false,
            ));
        }
        Err(err) => {
            return Err(rpc_error("subscribe_failed", err.to_string(), true));
        }
    };

    // Reconnect at exact current head sequence: avoid resending an identical
    // snapshot and wait for the next event. Any other cursor (none, behind, or
    // ahead) emits an immediate bounded `replace` to synchronize the client.
    let already_synced = after_seq.is_some_and(|cursor| head_seq > 0 && cursor == head_seq);
    let mut last_sent_at: Option<Instant> = None;
    if already_synced {
        encoder.seed_baseline(head_seq, &initial_text);
    } else if let Some(frame) = encoder.encode(head_seq, &initial_text, true) {
        if !queue_frame(&out_tx, &frame) {
            return Ok(tokio::spawn(async {}));
        }
        last_sent_at = Some(Instant::now());
    }

    let state_clone = state.clone();
    let handle = tokio::spawn(async move {
        let mut pending: Option<PendingUpdate> = None;
        let flush_sleep = tokio::time::sleep(Duration::from_secs(3600));
        tokio::pin!(flush_sleep);

        loop {
            let has_pending = pending.is_some();
            tokio::select! {
                _ = &mut flush_sleep, if has_pending => {
                    if let Some(update) = pending.take() {
                        if let Some(frame) = encoder.encode(update.seq, &update.text, update.running) {
                            if !queue_frame(&out_tx, &frame) {
                                break;
                            }
                            last_sent_at = Some(Instant::now());
                        }
                        if !update.running {
                            break;
                        }
                    }
                }
                maybe_msg = sub.recv() => {
                    let Some(msg) = maybe_msg else {
                        // Stream ended: flush any pending output and check terminal state.
                        if let Some(update) = pending.take() {
                            if let Some(frame) = encoder.encode(update.seq, &update.text, update.running) {
                                let _ = queue_frame(&out_tx, &frame);
                            }
                            if !update.running {
                                break;
                            }
                        }
                        match read_tool_call_state(&state_clone, &thread_id, &item_id) {
                            Ok((seq, text, false)) => {
                                if let Some(frame) = encoder.encode(seq, &text, false) {
                                    let _ = queue_frame(&out_tx, &frame);
                                }
                            }
                            Err(err) => {
                                queue_error(&out_tx, None, err.code, err.message, err.retryable);
                            }
                            Ok(_) => {
                                queue_error(
                                    &out_tx,
                                    None,
                                    "command_stream_lost",
                                    "Lost the thread's event stream.",
                                    true,
                                );
                            }
                        }
                        break;
                    };

                    let update = match extract_matching_update(&state_clone, &thread_id, &item_id, msg) {
                        Ok(Some(update)) => update,
                        Ok(None) => continue,
                        Err(err) => {
                            queue_error(&out_tx, None, err.code, err.message, err.retryable);
                            break;
                        }
                    };

                    if update.seq <= encoder.last_seq() {
                        continue;
                    }

                    // Always flush terminal state immediately without throttle delay.
                    if !update.running {
                        if let Some(frame) = encoder.encode(update.seq, &update.text, false) {
                            let _ = queue_frame(&out_tx, &frame);
                        }
                        break;
                    }

                    let now = Instant::now();
                    let ready_now = match last_sent_at {
                        None => true,
                        Some(prev) => now.saturating_duration_since(prev) >= COMMAND_OUTPUT_FRAME_INTERVAL,
                    };

                    if ready_now {
                        pending = None;
                        if let Some(frame) = encoder.encode(update.seq, &update.text, true) {
                            if !queue_frame(&out_tx, &frame) {
                                break;
                            }
                            last_sent_at = Some(now);
                        }
                    } else {
                        let was_empty = pending.is_none();
                        pending = Some(update);
                        if was_empty {
                            let prev = last_sent_at.unwrap_or(now);
                            flush_sleep.as_mut().reset(prev + COMMAND_OUTPUT_FRAME_INTERVAL);
                        }
                    }
                }
            }
        }
    });

    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extract_handles_provider_output_shapes() {
        assert_eq!(extract_tool_output_text(None), "");
        assert_eq!(extract_tool_output_text(Some(&Value::Null)), "");
        assert_eq!(
            extract_tool_output_text(Some(&json!("hello\nworld"))),
            "hello\nworld"
        );
        assert_eq!(
            extract_tool_output_text(Some(&json!({
                "content": [{ "type": "text", "text": "line 1" }, { "type": "text", "text": "line 2" }],
                "details": { "exitCode": 0 }
            }))),
            "line 1\nline 2"
        );
        assert_eq!(
            extract_tool_output_text(Some(&json!({
                "stdout": "out",
                "stderr": "err"
            }))),
            "out\nerr"
        );
        assert_eq!(
            extract_tool_output_text(Some(&json!([
                { "type": "content", "content": { "type": "text", "text": "acp chunk" } }
            ]))),
            "acp chunk"
        );
        let fallback = extract_tool_output_text(Some(&json!({ "ok": true })));
        assert!(fallback.contains("\"ok\": true"));
    }

    #[test]
    fn bounded_tail_is_utf8_safe_and_prefers_newlines() {
        let short = "abc";
        assert_eq!(bounded_tail(short, 10), ("abc", false));

        // Multi-byte UTF-8 characters near the slice boundary must never panic.
        let utf8 = "前缀🚀".repeat(20);
        let (tail, truncated) = bounded_tail(&utf8, 25);
        assert!(truncated);
        assert!(tail.len() <= 25);
        assert!(utf8.ends_with(tail));

        let lines = "0123456789\nabcdefghij\nklmnopqrst\n";
        let (tail, truncated) = bounded_tail(lines, 24);
        assert!(truncated);
        assert_eq!(tail, "abcdefghij\nklmnopqrst\n");
    }

    #[test]
    fn encoder_emits_replace_append_truncate_and_terminal() {
        let tid = ThreadId::new("thr_1");
        let iid = TurnItemId::new("item_1");
        let mut enc = CommandOutputEncoder::with_limits(tid.clone(), iid.clone(), 16, 8);

        // Initial frame is always `replace`.
        assert_eq!(
            enc.encode(1, "ab", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 1,
                kind: CommandOutputKind::Replace,
                text: "ab".into(),
                truncated: false,
                running: true,
            })
        );

        // Duplicate running snapshot is suppressed.
        assert_eq!(enc.encode(2, "ab", true), None);

        // Small prefix extension emits `append`.
        assert_eq!(
            enc.encode(3, "abcdef", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 3,
                kind: CommandOutputKind::Append,
                text: "cdef".into(),
                truncated: false,
                running: true,
            })
        );

        // Large jump (> max_append_bytes) emits `replace`.
        assert_eq!(
            enc.encode(4, "abcdef0123456789", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 4,
                kind: CommandOutputKind::Replace,
                text: "abcdef0123456789".into(),
                truncated: false,
                running: true,
            })
        );

        // Crossing tail cap emits `replace` with `truncated: true`.
        assert_eq!(
            enc.encode(5, "abcdef0123456789XY", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 5,
                kind: CommandOutputKind::Replace,
                text: "cdef0123456789XY".into(),
                truncated: true,
                running: true,
            })
        );

        // A sliding window replaces the tail even for a small extension.
        assert_eq!(
            enc.encode(6, "abcdef0123456789XYZ!", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 6,
                kind: CommandOutputKind::Replace,
                text: "ef0123456789XYZ!".into(),
                truncated: true,
                running: true,
            })
        );

        // Non-prefix rewrite emits `replace`.
        assert_eq!(
            enc.encode(7, "rewritten", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid.clone(),
                item_id: iid.clone(),
                seq: 7,
                kind: CommandOutputKind::Replace,
                text: "rewritten".into(),
                truncated: false,
                running: true,
            })
        );

        // Terminal frame is always `replace` with `running: false`, even if text matches.
        assert_eq!(
            enc.encode(8, "rewritten", false),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid,
                item_id: iid,
                seq: 8,
                kind: CommandOutputKind::Replace,
                text: "rewritten".into(),
                truncated: false,
                running: false,
            })
        );
    }

    #[test]
    fn encoder_seed_baseline_avoids_duplicate_on_reconnect() {
        let tid = ThreadId::new("thr_1");
        let iid = TurnItemId::new("item_1");
        let mut enc = CommandOutputEncoder::new(tid.clone(), iid.clone());
        enc.seed_baseline(10, "line1\n");

        // Stale or identical updates do not re-emit.
        assert_eq!(enc.encode(9, "line1\n", true), None);
        assert_eq!(enc.encode(10, "line1\n", true), None);

        // Next extension emits only the delta.
        assert_eq!(
            enc.encode(11, "line1\nline2\n", true),
            Some(WsServerFrame::CommandOutput {
                thread_id: tid,
                item_id: iid,
                seq: 11,
                kind: CommandOutputKind::Append,
                text: "line2\n".into(),
                truncated: false,
                running: true,
            })
        );
    }
}
