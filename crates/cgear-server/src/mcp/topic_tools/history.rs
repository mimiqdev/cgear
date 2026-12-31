//! Bounded, position-cursored thread history reads behind `cgear_topic_thread_read`.
//!
//! Positions are `turn_items.history_seq`: assigned once per thread in insertion order,
//! preserved across item updates and queued-message display-order promotions (`ordinal`
//! moves to `MAX(ordinal) + 1`), and only ever appended. A cursor is therefore a boundary
//! position plus the newest position that existed when pagination started (the snapshot),
//! so neither appends nor queued-message promotions shift a page. Rewound items are
//! filtered on every call.
//!
//! Persisted items have no size limit, and matching needs an item's whole text. So each
//! payload's size is checked before it is loaded: a page holds at most
//! [`PAYLOAD_ALLOWANCE_BYTES`] or one larger item on its own, and a window holds its anchor
//! plus at most that allowance of neighbors.

use super::*;
use cgear_contracts::{Actor, TurnItem};
use rusqlite::{Connection, OptionalExtension, params};

/// `turn_items.item_type` values the reader returns. Each is fetched through the
/// `(thread_id, item_type, history_seq)` index, so tool calls and reasoning never use up a scan.
const READABLE_TYPES: [&str; 4] = [
    "user_message",
    "assistant_message",
    "error",
    "secret_request",
];
/// Most readable items one call examines.
const SCAN_MAX_ITEMS: usize = 500;
/// Payload one call may load beyond its first item (page) or its anchor (window).
const PAYLOAD_ALLOWANCE_BYTES: usize = 2 * 1024 * 1024;
/// Largest `before` / `after` window around an exact item.
const MAX_ADJACENT: u64 = 10;
/// A neighbor is only included whole or with at least this much of its serialized text.
const MIN_ADJACENT_TEXT_BYTES: usize = 200;
const DEFAULT_MAX_BYTES: u64 = 16_000;
const ELISION: &str = "\n... [truncated] ...\n";
/// Stands in for [`ELISION`] when the budget is too tight for it.
const SHORT_ELISION: &str = "…";
/// `toolSummary` is display-only; Antigravity adds it to every call.
const ARGUMENTS: [&str; 8] = [
    "threadId",
    "itemId",
    "before",
    "after",
    "query",
    "cursor",
    "maxBytes",
    "toolSummary",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Older,
    Newer,
}

impl Direction {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Older => "older",
            Self::Newer => "newer",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PageCursor {
    direction: Direction,
    /// Exclusive: the next page starts strictly beyond this position.
    boundary: i64,
    /// Inclusive upper bound of the history being paged.
    snapshot: i64,
}

impl PageCursor {
    fn encode(self, thread_id: &ThreadId) -> String {
        format!(
            "{}:{}:{}:{thread_id}",
            self.direction.as_str(),
            self.boundary,
            self.snapshot
        )
    }

    fn parse(raw: &str, thread_id: &ThreadId) -> Result<Self, McpToolError> {
        let invalid = || {
            McpToolError::invalid(
                "Invalid `cursor`: pass a nextCursor, olderCursor or newerCursor returned for this threadId.",
            )
        };
        let mut parts = raw.splitn(4, ':');
        let direction = match parts.next() {
            Some("older") => Direction::Older,
            Some("newer") => Direction::Newer,
            _ => return Err(invalid()),
        };
        let mut position = || {
            parts
                .next()
                .and_then(|p| p.parse::<i64>().ok())
                .ok_or_else(invalid)
        };
        let boundary = position()?;
        let snapshot = position()?;
        let cursor = Self {
            direction,
            boundary,
            snapshot,
        };
        // Only the exact form a response carries: a real position within its snapshot.
        if parts.next() != Some(thread_id.as_str())
            || boundary < 1
            || boundary > snapshot
            || cursor.encode(thread_id) != raw
        {
            return Err(invalid());
        }
        Ok(cursor)
    }
}

fn db_error(e: impl std::fmt::Display) -> McpToolError {
    McpToolError::internal(e.to_string())
}

fn budget_too_small() -> McpToolError {
    McpToolError::invalid(
        "`maxBytes` is too small for this item's metadata; retry with a larger value.",
    )
}

/// Up to `limit` readable, non-rewound positions beyond `boundary`, nearest first.
fn readable_positions(
    conn: &Connection,
    thread_id: &ThreadId,
    cursor: PageCursor,
    limit: usize,
) -> Result<Vec<i64>, McpToolError> {
    let (comparison, order) = match cursor.direction {
        Direction::Older => ("<", "DESC"),
        Direction::Newer => (">", "ASC"),
    };
    let mut stmt = conn
        .prepare(&format!(
            "SELECT i.history_seq FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
             WHERE i.thread_id = ?1 AND i.item_type = ?2
               AND i.history_seq {comparison} ?3 AND i.history_seq <= ?4
               AND b.rewound_to IS NULL
             ORDER BY i.history_seq {order}
             LIMIT ?5"
        ))
        .map_err(db_error)?;
    let mut positions = Vec::new();
    for item_type in READABLE_TYPES {
        let rows = stmt
            .query_map(
                params![
                    thread_id.as_str(),
                    item_type,
                    cursor.boundary,
                    cursor.snapshot,
                    limit as i64
                ],
                |row| row.get::<_, i64>(0),
            )
            .map_err(db_error)?;
        for row in rows {
            positions.push(row.map_err(db_error)?);
        }
    }
    positions.sort_unstable();
    if cursor.direction == Direction::Older {
        positions.reverse();
    }
    positions.truncate(limit);
    Ok(positions)
}

fn payload_size(
    conn: &Connection,
    thread_id: &ThreadId,
    position: i64,
) -> Result<usize, McpToolError> {
    // `octet_length` reads the record header, not the payload itself.
    conn.prepare_cached(
        "SELECT octet_length(payload_json) FROM turn_items WHERE thread_id = ?1 AND history_seq = ?2",
    )
    .and_then(|mut stmt| {
        stmt.query_row(params![thread_id.as_str(), position], |row| {
            row.get::<_, i64>(0)
        })
    })
    .map(|bytes| bytes as usize)
    .map_err(db_error)
}

fn load_payload(
    conn: &Connection,
    thread_id: &ThreadId,
    position: i64,
) -> Result<String, McpToolError> {
    conn.prepare_cached("SELECT payload_json FROM turn_items WHERE thread_id = ?1 AND history_seq = ?2")
        .and_then(|mut stmt| {
            stmt.query_row(params![thread_id.as_str(), position], |row| row.get(0))
        })
        .map_err(db_error)
}

/// The reader's projection of an item. Only message text, error messages and secret-request
/// metadata are exposed.
fn render(payload: &str, position: i64) -> Result<Option<Value>, McpToolError> {
    let item: TurnItem = serde_json::from_str(payload).map_err(db_error)?;
    let (id, kind, role, text, created_at) = match item {
        TurnItem::UserMessage {
            id,
            created_by,
            text,
            created_at,
            ..
        } => {
            let role = if created_by == Actor::User {
                "user"
            } else {
                "agent"
            };
            (id, "user_message", role, text, created_at)
        }
        TurnItem::AssistantMessage {
            id,
            text,
            created_at,
            ..
        } => (id, "assistant_message", "assistant", text, created_at),
        TurnItem::Error {
            id,
            message,
            created_at,
            ..
        } => (id, "error", "system", message, created_at),
        TurnItem::SecretRequest {
            id,
            label,
            reason,
            status,
            created_at,
            ..
        } => (
            id,
            "secret_request",
            "system",
            format!("[secret request: {label} ({status:?}) — {reason}]"),
            created_at,
        ),
        _ => return Ok(None),
    };
    Ok(Some(json!({
        "itemId": id.as_str(),
        "position": position,
        "kind": kind,
        "role": role,
        "text": text,
        "createdAt": created_at.as_str(),
    })))
}

/// Length of `entry` as serialized JSON, measured without building the string.
fn serialized_len(entry: &Value) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    serde_json::to_writer(&mut count, entry).expect("a JSON value always serializes");
    count.0
}

/// Bytes `c` occupies inside a serialized JSON string.
fn json_cost(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        c if c < ' ' => 6,
        c => c.len_utf8(),
    }
}

fn json_len(text: &str) -> usize {
    text.chars().map(json_cost).sum()
}

/// UTF-8 length of the leading `chars` that fit in `budget` bytes once escaped.
fn fitting_bytes(chars: impl Iterator<Item = char>, budget: usize) -> usize {
    let mut used = 0;
    chars
        .take_while(|&c| {
            used += json_cost(c);
            used <= budget
        })
        .map(char::len_utf8)
        .sum()
}

/// The start (a third) and end of `text`, escaping to at most `budget` bytes. `None` when not
/// a single character of it would survive. `text` must escape to more than `budget`.
fn excerpt(text: &str, budget: usize) -> Option<String> {
    let elision = if budget >= 2 * json_len(ELISION) {
        ELISION
    } else {
        SHORT_ELISION
    };
    let available = budget.checked_sub(json_len(elision))?;
    let head = &text[..fitting_bytes(text.chars(), available / 3)];
    let tail_budget = available - json_len(head);
    let tail = &text[text.len() - fitting_bytes(text.chars().rev(), tail_budget)..];
    if head.is_empty() && tail.is_empty() {
        return None;
    }
    Some(format!("{head}{elision}{tail}"))
}

/// Serialized length of `entry` with its text clipped away.
fn bare_len(entry: &mut Value) -> usize {
    let text = std::mem::replace(&mut entry["text"], json!(""));
    let marked = entry.get("truncated").is_some();
    entry["truncated"] = json!(true);
    let len = serialized_len(entry);
    entry["text"] = text;
    if !marked && let Some(map) = entry.as_object_mut() {
        map.remove("truncated");
    }
    len
}

/// Clips `entry.text` until the serialized entry is at most `target` bytes and returns the
/// resulting length, or `None` when no part of the text fits beside the metadata.
fn clip_entry(entry: &mut Value, target: usize) -> Option<usize> {
    let len = serialized_len(entry);
    if len <= target {
        return Some(len);
    }
    let budget = target.checked_sub(bare_len(entry))?;
    let clipped = excerpt(entry["text"].as_str()?, budget)?;
    entry["text"] = Value::String(clipped);
    entry["truncated"] = json!(true);
    Some(serialized_len(entry))
}

/// One page of matching items in `cursor.direction`, returned in chronological order.
fn read_page(
    conn: &Connection,
    thread_id: &ThreadId,
    cursor: PageCursor,
    query_lower: Option<&str>,
    max_bytes: usize,
) -> Result<Value, McpToolError> {
    let positions = readable_positions(conn, thread_id, cursor, SCAN_MAX_ITEMS + 1)?;
    let mut returned: Vec<Value> = Vec::new();
    let mut used_bytes = 2usize; // `[]` JSON array overhead
    let mut loaded_bytes = 0usize;
    let mut scanned = 0usize;

    for &position in positions.iter().take(SCAN_MAX_ITEMS) {
        let size = payload_size(conn, thread_id, position)?;
        // The first item is always examined, so an oversized one cannot stall the cursor.
        if scanned > 0 && loaded_bytes + size > PAYLOAD_ALLOWANCE_BYTES {
            break;
        }
        let payload = load_payload(conn, thread_id, position)?;
        let matching = render(&payload, position)?.filter(|entry| {
            query_lower.is_none_or(|q| {
                entry["text"]
                    .as_str()
                    .is_some_and(|text| text.to_lowercase().contains(q))
            })
        });
        if let Some(mut entry) = matching {
            let comma = usize::from(!returned.is_empty());
            let mut len = serialized_len(&entry);
            if used_bytes + comma + len > max_bytes {
                if !returned.is_empty() {
                    break;
                }
                len =
                    clip_entry(&mut entry, max_bytes - used_bytes).ok_or_else(budget_too_small)?;
            }
            used_bytes += comma + len;
            returned.push(entry);
        }
        loaded_bytes += size;
        scanned += 1;
    }

    let has_more = scanned < positions.len();
    let examined = &positions[..scanned];
    let next_cursor = examined
        .last()
        .filter(|_| has_more)
        .map(|&boundary| PageCursor { boundary, ..cursor }.encode(thread_id));
    if cursor.direction == Direction::Older {
        returned.reverse();
    }

    Ok(json!({
        "threadId": thread_id,
        "returnedCount": returned.len(),
        "direction": cursor.direction.as_str(),
        "hasMore": has_more,
        "nextCursor": next_cursor,
        "scanned": {
            "itemCount": scanned,
            "oldestPosition": examined.iter().min(),
            "newestPosition": examined.iter().max(),
        },
        "snapshotPosition": cursor.snapshot,
        "items": returned,
    }))
}

/// Shortest serialization of `entry` worth including as context.
fn minimum_len(entry: &mut Value) -> usize {
    serialized_len(entry).min(bare_len(entry) + MIN_ADJACENT_TEXT_BYTES)
}

/// Fits the selected items into `max_bytes`. Each gets its minimum and the rest is shared
/// evenly, short items passing what they do not need on to long ones.
fn share_budget(selected: &mut [(i64, Value)], max_bytes: usize) -> Result<(), McpToolError> {
    let available = max_bytes - 2 - selected.len().saturating_sub(1);
    if let [(_, anchor)] = selected {
        clip_entry(anchor, available).ok_or_else(budget_too_small)?;
        return Ok(());
    }
    // (wanted beyond the minimum, minimum, index)
    let mut wants: Vec<(usize, usize, usize)> = selected
        .iter_mut()
        .enumerate()
        .map(|(index, (_, entry))| {
            let minimum = minimum_len(entry);
            (serialized_len(entry) - minimum, minimum, index)
        })
        .collect();
    wants.sort_unstable();
    let minimums: usize = wants.iter().map(|&(_, minimum, _)| minimum).sum();
    let mut spare = available
        .checked_sub(minimums)
        .ok_or_else(budget_too_small)?;
    let count = wants.len();
    for (done, (want, minimum, index)) in wants.into_iter().enumerate() {
        let extra = want.min(spare / (count - done));
        let len =
            clip_entry(&mut selected[index].1, minimum + extra).ok_or_else(budget_too_small)?;
        spare -= len.saturating_sub(minimum);
    }
    Ok(())
}

/// An exact item plus up to `before` / `after` readable neighbors. Neighbors are admitted
/// nearest first (the following item before the preceding one) and share the byte budget,
/// so a long proposal cannot push out the reply that rejected it. A neighbor that does not
/// fit the output budget or the payload allowance stays behind that side's cursor.
fn read_window(
    conn: &Connection,
    thread_id: &ThreadId,
    item_id: &str,
    before: usize,
    after: usize,
    snapshot: i64,
    max_bytes: usize,
) -> Result<Value, McpToolError> {
    let anchor = conn
        .query_row(
            "SELECT i.history_seq, i.payload_json FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
             WHERE i.thread_id = ?1 AND i.id = ?2 AND b.rewound_to IS NULL",
            params![thread_id.as_str(), item_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    let anchor = match anchor {
        Some((position, payload)) => render(&payload, position)?.map(|entry| (position, entry)),
        None => None,
    };

    let mut selected: Vec<(i64, Value)> = Vec::new();
    let mut older_cursor = None;
    let mut newer_cursor = None;

    if let Some((anchor_position, mut anchor_entry)) = anchor {
        let from_anchor = |direction| PageCursor {
            direction,
            boundary: anchor_position,
            snapshot,
        };
        let older = readable_positions(conn, thread_id, from_anchor(Direction::Older), before + 1)?;
        let newer = readable_positions(conn, thread_id, from_anchor(Direction::Newer), after + 1)?;

        let mut minimum_bytes = 2 + minimum_len(&mut anchor_entry);
        let mut neighbor_payload_bytes = 0usize;
        selected.push((anchor_position, anchor_entry));
        let (mut older_taken, mut newer_taken) = (0usize, 0usize);
        let (mut older_open, mut newer_open) = (true, true);
        for distance in 0..before.max(after) {
            for (direction, positions, wanted, taken, open) in [
                (
                    Direction::Newer,
                    &newer,
                    after,
                    &mut newer_taken,
                    &mut newer_open,
                ),
                (
                    Direction::Older,
                    &older,
                    before,
                    &mut older_taken,
                    &mut older_open,
                ),
            ] {
                if !*open || distance >= wanted {
                    continue;
                }
                let Some(&position) = positions.get(distance) else {
                    continue;
                };
                // A side closes at its first item that does not fit, which keeps the
                // window contiguous; that side's cursor resumes there.
                let size = payload_size(conn, thread_id, position)?;
                if neighbor_payload_bytes + size > PAYLOAD_ALLOWANCE_BYTES {
                    *open = false;
                    continue;
                }
                let payload = load_payload(conn, thread_id, position)?;
                // Loading spends the allowance, whether or not the item fits the output.
                neighbor_payload_bytes += size;
                let Some(mut entry) = render(&payload, position)? else {
                    continue;
                };
                let cost = 1 + minimum_len(&mut entry);
                if minimum_bytes + cost > max_bytes {
                    *open = false;
                    continue;
                }
                minimum_bytes += cost;
                *taken += 1;
                match direction {
                    Direction::Older => selected.insert(0, (position, entry)),
                    Direction::Newer => selected.push((position, entry)),
                }
            }
        }

        share_budget(&mut selected, max_bytes)?;

        let edge_cursor = |direction, edge: Option<&(i64, Value)>| {
            edge.map(|&(boundary, _)| {
                PageCursor {
                    direction,
                    boundary,
                    snapshot,
                }
                .encode(thread_id)
            })
        };
        if older.len() > older_taken {
            older_cursor = edge_cursor(Direction::Older, selected.first());
        }
        if newer.len() > newer_taken {
            newer_cursor = edge_cursor(Direction::Newer, selected.last());
        }
    }

    let items: Vec<Value> = selected.into_iter().map(|(_, entry)| entry).collect();
    Ok(json!({
        "threadId": thread_id,
        "anchorItemId": item_id,
        "returnedCount": items.len(),
        "olderCursor": older_cursor,
        "newerCursor": newer_cursor,
        "snapshotPosition": snapshot,
        "items": items,
    }))
}

/// A present argument must be a non-blank string; nothing is reinterpreted as absent.
fn optional_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, McpToolError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Some)
        .ok_or_else(|| McpToolError::invalid(format!("`{key}` must be a non-blank string")))
}

fn optional_int(
    args: &Value,
    key: &str,
    range: std::ops::RangeInclusive<u64>,
) -> Result<Option<u64>, McpToolError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    value
        .as_u64()
        .filter(|n| range.contains(n))
        .map(Some)
        .ok_or_else(|| {
            McpToolError::invalid(format!(
                "`{key}` must be an integer from {} to {}",
                range.start(),
                range.end()
            ))
        })
}

impl OrchestratorMcpService {
    pub(in crate::mcp) fn cgear_topic_thread_read(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_lead_topic_id(access)?;
        if let Some(unknown) = args
            .as_object()
            .and_then(|map| map.keys().find(|key| !ARGUMENTS.contains(&key.as_str())))
        {
            return Err(McpToolError::invalid(format!(
                "Unknown argument `{unknown}`."
            )));
        }
        let thread_id_str = optional_str(args, "threadId")?
            .ok_or_else(|| McpToolError::invalid("`threadId` is required"))?;
        let target_tid = ThreadId::new(thread_id_str.to_owned());
        let item_id = optional_str(args, "itemId")?;
        let query_lower = optional_str(args, "query")?.map(str::to_lowercase);
        let cursor = optional_str(args, "cursor")?;
        let before = optional_int(args, "before", 0..=MAX_ADJACENT)?.unwrap_or(0) as usize;
        let after = optional_int(args, "after", 0..=MAX_ADJACENT)?.unwrap_or(0) as usize;
        if item_id.is_some() && (query_lower.is_some() || cursor.is_some()) {
            return Err(McpToolError::invalid(
                "`itemId` cannot be combined with `query` or `cursor`.",
            ));
        }
        if item_id.is_none() && (before > 0 || after > 0) {
            return Err(McpToolError::invalid(
                "`before` and `after` require `itemId`.",
            ));
        }
        let max_bytes =
            optional_int(args, "maxBytes", 256..=24_000)?.unwrap_or(DEFAULT_MAX_BYTES) as usize;

        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();

        let target_thread = ProjectionStore::get_thread_shell(conn, &target_tid)
            .map_err(db_error)?
            .ok_or_else(|| {
                McpToolError::new("not_found", format!("Thread `{target_tid}` not found"))
            })?;
        let caller_thread = ProjectionStore::get_thread_shell(conn, &self.scope.parent_thread_id)
            .map_err(db_error)?
            .ok_or_else(|| McpToolError::new("not_found", "Caller thread not found"))?;
        // Reuse the authoritative bidirectional visibility check (also blocks unlinked projects!).
        if !self.is_thread_visible_to_caller(conn, &caller_thread, &target_thread)? {
            return Err(McpToolError::new(
                "forbidden",
                format!("Thread `{target_tid}` is not accessible to Topic `{topic_id}`."),
            ));
        }

        let cursor = cursor
            .map(|raw| PageCursor::parse(raw, &target_tid))
            .transpose()?;
        let latest_position = || -> Result<i64, McpToolError> {
            conn.query_row(
                "SELECT COALESCE(MAX(history_seq), 0) FROM turn_items WHERE thread_id = ?1",
                [target_tid.as_str()],
                |row| row.get(0),
            )
            .map_err(db_error)
        };

        if let Some(item_id) = item_id {
            let snapshot = latest_position()?;
            return read_window(
                conn,
                &target_tid,
                item_id,
                before,
                after,
                snapshot,
                max_bytes,
            );
        }
        let cursor = match cursor {
            Some(cursor) if cursor.snapshot > latest_position()? => {
                return Err(McpToolError::invalid(
                    "Invalid `cursor`: its snapshot is beyond this thread's history.",
                ));
            }
            Some(cursor) => cursor,
            None => PageCursor {
                direction: Direction::Older,
                boundary: i64::MAX,
                snapshot: latest_position()?,
            },
        };
        read_page(conn, &target_tid, cursor, query_lower.as_deref(), max_bytes)
    }
}
