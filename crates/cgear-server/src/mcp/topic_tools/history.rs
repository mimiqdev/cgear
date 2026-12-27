//! Bounded, position-cursored thread history reads behind `cgear_topic_thread_read`.
//!
//! Positions are `turn_items.ordinal`: assigned once per thread, preserved when an item is
//! updated, and only ever appended. A cursor is therefore a boundary position plus the
//! newest position that existed when pagination started (the snapshot), so appends never
//! shift a page. Rewound items are filtered on every call.

use super::*;
use cgear_contracts::{Actor, TurnItem};
use rusqlite::{Connection, OptionalExtension, params};

/// `turn_items.item_type` values the reader returns. Each is fetched through the
/// `(thread_id, item_type, ordinal)` index, so tool calls and reasoning never use up a scan.
const READABLE_TYPES: [&str; 4] = [
    "user_message",
    "assistant_message",
    "error",
    "secret_request",
];
/// Most readable items one call examines.
const SCAN_MAX_ITEMS: usize = 500;
/// One call stops examining further items once it has loaded this much payload.
const SCAN_MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
/// Largest `before` / `after` window around an exact item.
const MAX_ADJACENT: u64 = 10;
/// A neighbor is only included when at least this much of its text fits.
const MIN_ADJACENT_TEXT_BYTES: usize = 200;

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
        if parts.next() != Some(thread_id.as_str()) {
            return Err(invalid());
        }
        Ok(Self {
            direction,
            boundary,
            snapshot,
        })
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
            "SELECT i.ordinal FROM turn_items i
             LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
             WHERE i.thread_id = ?1 AND i.item_type = ?2
               AND i.ordinal {comparison} ?3 AND i.ordinal <= ?4
               AND b.rewound_to IS NULL
             ORDER BY i.ordinal {order}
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

fn load_payload(
    conn: &Connection,
    thread_id: &ThreadId,
    position: i64,
) -> Result<String, McpToolError> {
    conn.prepare_cached("SELECT payload_json FROM turn_items WHERE thread_id = ?1 AND ordinal = ?2")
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

fn serialized_len(entry: &Value) -> usize {
    entry.to_string().len()
}

/// Clips `entry.text` until the serialized entry is at most `target` bytes, and returns the
/// resulting length. The length exceeds `target` only when the metadata alone does.
fn clip_entry(entry: &mut Value, target: usize) -> usize {
    let mut len = serialized_len(entry);
    if len <= target {
        return len;
    }
    let original = entry["text"].as_str().unwrap_or_default().to_owned();
    let mut budget = target.saturating_sub(128).min(original.len());
    entry["truncated"] = json!(true);
    loop {
        entry["text"] = json!(cgear_core::wake_budget::clip_ends_utf8(&original, budget));
        len = serialized_len(entry);
        if len <= target || budget == 0 {
            return len;
        }
        budget = budget.saturating_sub((len - target).max(16));
    }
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
    let mut scanned_payload_bytes = 0usize;
    let mut scanned = 0usize;

    for &position in positions.iter().take(SCAN_MAX_ITEMS) {
        if scanned_payload_bytes >= SCAN_MAX_PAYLOAD_BYTES {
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
                len = clip_entry(&mut entry, max_bytes - used_bytes);
                if used_bytes + len > max_bytes {
                    return Err(budget_too_small());
                }
            }
            used_bytes += comma + len;
            returned.push(entry);
        }
        scanned_payload_bytes += payload.len();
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
fn minimum_len(entry: &Value) -> usize {
    let mut bare = entry.clone();
    bare["text"] = json!("");
    bare["truncated"] = json!(true);
    serialized_len(entry).min(serialized_len(&bare) + MIN_ADJACENT_TEXT_BYTES)
}

/// An exact item plus up to `before` / `after` readable neighbors. Neighbors are admitted
/// nearest first (the following item before the preceding one) and share the byte budget,
/// so a long proposal cannot push out the reply that rejected it.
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
            "SELECT i.ordinal, i.payload_json FROM turn_items i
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

    if let Some((anchor_position, anchor_entry)) = anchor {
        let from_anchor = |direction| PageCursor {
            direction,
            boundary: anchor_position,
            snapshot,
        };
        let older = readable_positions(conn, thread_id, from_anchor(Direction::Older), before + 1)?;
        let newer = readable_positions(conn, thread_id, from_anchor(Direction::Newer), after + 1)?;

        let mut minimum_bytes = 2 + minimum_len(&anchor_entry);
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
                let payload = load_payload(conn, thread_id, position)?;
                let Some(entry) = render(&payload, position)? else {
                    continue;
                };
                let cost = 1 + minimum_len(&entry);
                if minimum_bytes + cost > max_bytes {
                    // Keep the window contiguous; the cursor on this side resumes here.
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

        // Short items keep their full text and leave the rest of the budget to long ones.
        let mut by_length: Vec<usize> = (0..selected.len()).collect();
        by_length.sort_by_key(|&i| serialized_len(&selected[i].1));
        let mut available = max_bytes - 2 - (selected.len() - 1);
        for (done, &index) in by_length.iter().enumerate() {
            let share = available / (by_length.len() - done);
            let len = clip_entry(&mut selected[index].1, share);
            available = available.checked_sub(len).ok_or_else(budget_too_small)?;
        }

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

fn optional_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, McpToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.trim()).filter(|s| !s.is_empty())),
        Some(_) => Err(McpToolError::invalid(format!("`{key}` must be a string"))),
    }
}

fn adjacent_count(args: &Value, key: &str) -> Result<usize, McpToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(0),
        Some(value) => value
            .as_u64()
            .map(|n| n.min(MAX_ADJACENT) as usize)
            .ok_or_else(|| {
                McpToolError::invalid(format!("`{key}` must be a non-negative integer"))
            }),
    }
}

impl OrchestratorMcpService {
    pub(in crate::mcp) fn cgear_topic_thread_read(
        &self,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        let topic_id = require_lead_topic_id(access)?;
        let thread_id_str = optional_str(args, "threadId")?
            .ok_or_else(|| McpToolError::invalid("`threadId` is required"))?;
        let target_tid = ThreadId::new(thread_id_str.to_owned());
        let item_id = optional_str(args, "itemId")?;
        let query_lower = optional_str(args, "query")?.map(str::to_lowercase);
        let cursor = optional_str(args, "cursor")?;
        let before = adjacent_count(args, "before")?;
        let after = adjacent_count(args, "after")?;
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
        let max_bytes = args
            .get("maxBytes")
            .and_then(Value::as_u64)
            .unwrap_or(16_000)
            .clamp(256, 24_000) as usize;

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
                "SELECT COALESCE(MAX(ordinal), 0) FROM turn_items WHERE thread_id = ?1",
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
