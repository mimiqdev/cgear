//! Context compaction summary generation, boundary slicing, and auto-compact triggers.
//!
//! Aligned with upstream T3 Code (`BackgroundCompactionService.ts` and
//! `IdleCompactionService.ts` @ `739704f1`).

use cgear_contracts::{Actor, TurnItem};

use crate::context_handoff::{compact_single_line, truncate_chars_with_ellipsis};

/// Prefix used on `TurnItem::SystemNote` rows that establish a compaction boundary.
pub const COMPACTION_NOTE_PREFIX: &str = "Context compacted";

/// Default token threshold for automatic idle compaction when not overridden in settings.
pub const DEFAULT_AUTO_COMPACT_THRESHOLD_TOKENS: u64 = 100_000;

/// Default conversation turn threshold (user/assistant messages since the last boundary)
/// for automatic compaction when token telemetry is unavailable or below the token threshold.
pub const DEFAULT_AUTO_COMPACT_MIN_TURNS: usize = 24;

/// Maximum characters emitted for an automatically generated compaction summary note.
pub const COMPACTION_MAX_SUMMARY_CHARS: usize = 8_000;

/// Number of most recent conversation items kept verbatim at the tail of an automatic summary.
pub const COMPACTION_KEEP_RECENT_ITEMS: usize = 4;

const COMPACTION_LINE_MAX_CHARS: usize = 200;

/// Splits `items` at the latest compaction boundary note.
///
/// Returns `(latest_compaction_message, items_after_boundary)`. When no compaction
/// boundary exists, returns `(None, items)`.
pub fn items_since_compaction_boundary(items: &[TurnItem]) -> (Option<&str>, &[TurnItem]) {
    let boundary = items.iter().rposition(|item| {
        matches!(
            item,
            TurnItem::SystemNote { message, .. } if message.starts_with(COMPACTION_NOTE_PREFIX)
        )
    });
    match boundary {
        Some(idx) => {
            let summary = match &items[idx] {
                TurnItem::SystemNote { message, .. } => Some(message.as_str()),
                _ => None,
            };
            (summary, &items[idx + 1..])
        }
        None => (None, items),
    }
}

/// Counts user and assistant conversation messages since the last compaction boundary.
pub fn conversation_items_since_boundary(items: &[TurnItem]) -> usize {
    let (_, tail) = items_since_compaction_boundary(items);
    tail.iter()
        .filter(|item| {
            matches!(
                item,
                TurnItem::UserMessage { text, .. } | TurnItem::AssistantMessage { text, .. }
                    if !text.trim().is_empty()
            )
        })
        .count()
}

/// Determines whether automatic compaction should trigger for an idle thread.
///
/// Never triggers twice in a row when no new completed conversation messages have
/// arrived since the previous compaction boundary.
pub fn should_auto_compact(
    items: &[TurnItem],
    used_tokens: u64,
    threshold_tokens: u64,
    min_turns: usize,
) -> bool {
    let (boundary_summary, tail) = items_since_compaction_boundary(items);
    let new_messages = tail
        .iter()
        .filter(|item| {
            matches!(
                item,
                TurnItem::UserMessage { text, .. } | TurnItem::AssistantMessage { text, .. }
                    if !text.trim().is_empty()
            )
        })
        .count();
    if boundary_summary.is_some() && new_messages == 0 {
        return false;
    }
    if threshold_tokens > 0 && used_tokens >= threshold_tokens {
        return true;
    }
    min_turns > 0 && new_messages >= min_turns
}

/// Builds a deterministic bounded compaction note body suitable for persisting as a
/// `TurnItem::SystemNote` boundary on the thread.
///
/// When `custom_summary` is provided and non-empty, preserves it verbatim prefixed with
/// `Context compacted: `. Otherwise condenses prior turns (respecting any prior
/// compaction boundary) while keeping the most recent turns concise and intact.
pub fn build_compaction_summary(
    items: &[TurnItem],
    custom_summary: Option<&str>,
    max_chars: usize,
) -> String {
    if let Some(s) = custom_summary.map(str::trim).filter(|s| !s.is_empty()) {
        return truncate_chars_with_ellipsis(&format!("{COMPACTION_NOTE_PREFIX}: {s}"), max_chars);
    }

    let (prior_summary, tail_items) = items_since_compaction_boundary(items);
    let total = items.len();
    let conversation: Vec<(&'static str, &str)> = tail_items
        .iter()
        .filter_map(|item| match item {
            TurnItem::UserMessage {
                created_by, text, ..
            } if !text.trim().is_empty() => {
                let role = match created_by {
                    Actor::User => "user",
                    Actor::Agent => "agent",
                    Actor::System => "system",
                };
                Some((role, text.trim()))
            }
            TurnItem::AssistantMessage { text, .. } if !text.trim().is_empty() => {
                Some(("assistant", text.trim()))
            }
            _ => None,
        })
        .collect();

    if total == 0 && prior_summary.is_none() {
        return format!("{COMPACTION_NOTE_PREFIX} (no prior turns).");
    }
    if conversation.is_empty() {
        return match prior_summary {
            Some(prev) => truncate_chars_with_ellipsis(prev, max_chars),
            None => format!("{COMPACTION_NOTE_PREFIX} ({total} items)."),
        };
    }

    let keep_recent = conversation.len().min(COMPACTION_KEEP_RECENT_ITEMS);
    let split_at = conversation.len() - keep_recent;
    let earlier = &conversation[..split_at];
    let recent = &conversation[split_at..];

    let mut header = format!("{COMPACTION_NOTE_PREFIX} ({total} items):");
    let mut parts: Vec<String> = Vec::new();
    let mut remaining = max_chars.saturating_sub(header.chars().count() + 1);

    if let Some(prev) = prior_summary {
        let stripped = prev
            .strip_prefix(&format!("{COMPACTION_NOTE_PREFIX}: "))
            .unwrap_or(prev);
        let prev_chunk = format!(
            "prior: {}",
            compact_single_line(stripped, (remaining / 3).max(80))
        );
        remaining = remaining.saturating_sub(prev_chunk.chars().count() + 3);
        parts.push(prev_chunk);
    }

    let recent_chunks: Vec<String> = recent
        .iter()
        .map(|(role, text)| {
            format!(
                "{role}: {}",
                compact_single_line(text, COMPACTION_LINE_MAX_CHARS)
            )
        })
        .collect();
    let recent_joined = recent_chunks.join(" | ");
    let recent_cost = recent_joined.chars().count();

    let mut earlier_budget = remaining.saturating_sub(recent_cost + 3);
    let mut earlier_chunks: Vec<String> = Vec::new();
    let mut omitted = 0usize;
    for (role, text) in earlier {
        let chunk = format!("{role}: {}", compact_single_line(text, 100));
        let cost = chunk.chars().count() + if earlier_chunks.is_empty() { 0 } else { 3 };
        if cost > earlier_budget {
            omitted += 1;
            continue;
        }
        earlier_budget -= cost;
        earlier_chunks.push(chunk);
    }

    if !earlier_chunks.is_empty() {
        parts.extend(earlier_chunks);
    }
    if omitted > 0 {
        parts.push(format!("({omitted} earlier omitted)"));
    }
    if !recent_joined.is_empty() {
        parts.push(recent_joined);
    }

    header.push(' ');
    header.push_str(&parts.join(" | "));
    truncate_chars_with_ellipsis(&header, max_chars)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{CreationSource, IsoDateTime, SystemNoteLevel, ThreadId, TurnItemId};

    fn user_msg(text: &str) -> TurnItem {
        TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: ThreadId::new("t-1"),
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

    fn assistant_msg(text: &str) -> TurnItem {
        TurnItem::AssistantMessage {
            id: TurnItemId::generate(),
            thread_id: ThreadId::new("t-1"),
            run_id: None,
            text: text.to_owned(),
            streaming: false,
            created_at: IsoDateTime::now(),
            updated_at: IsoDateTime::now(),
        }
    }

    fn compact_note(message: &str) -> TurnItem {
        TurnItem::SystemNote {
            id: TurnItemId::generate(),
            thread_id: ThreadId::new("t-1"),
            run_id: None,
            message: message.to_owned(),
            level: SystemNoteLevel::Info,
            created_at: IsoDateTime::now(),
        }
    }

    #[test]
    fn custom_summary_preserved_and_empty_handled() {
        assert_eq!(
            build_compaction_summary(&[], None, 8000),
            "Context compacted (no prior turns)."
        );
        assert_eq!(
            build_compaction_summary(&[user_msg("hi")], Some("Keep ALPHA-7"), 8000),
            "Context compacted: Keep ALPHA-7"
        );
    }

    #[test]
    fn auto_compact_prevents_double_compact_and_respects_thresholds() {
        let items = vec![
            user_msg("turn 1"),
            compact_note("Context compacted: earlier"),
        ];
        assert!(!should_auto_compact(&items, 500_000, 100_000, 2));

        let mut with_new = items;
        with_new.push(user_msg("turn 2"));
        assert!(should_auto_compact(&with_new, 100_000, 100_000, 10));
        assert!(!should_auto_compact(&with_new, 1_000, 100_000, 10));

        with_new.push(assistant_msg("reply 2"));
        assert!(should_auto_compact(&with_new, 1_000, 100_000, 2));
    }
}
