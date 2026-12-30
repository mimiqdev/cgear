//! Deterministic cross-provider context handoff builder.
//!
//! Aligned with upstream T3 Code (`apps/server/src/orchestration-v2/ContextHandoffService.ts`
//! and `ProviderSwitchService.ts` @ `739704f1`).

use cgear_contracts::{Actor, TurnItem};

use crate::compaction::{COMPACTION_NOTE_PREFIX, items_since_compaction_boundary};
use crate::topic_prompt::strip_injected_topic_context;

/// Default character budget for a cross-provider `full_thread_summary`.
pub const DEFAULT_HANDOFF_MAX_CHARS: usize = 16_000;

/// Prefix used on lifecycle `TurnItem::SystemNote` rows emitted when a turn
/// switches from one provider instance to another.
pub const PROVIDER_SWITCH_NOTE_PREFIX: &str = "Switched provider: ";

/// Marker suffix appended to provider-switch divider notes.
pub const PROVIDER_SWITCH_NOTE_SUFFIX: &str = " · Context handed off";

const SUMMARY_LINE_MAX_CHARS: usize = 200;
const EARLIER_HIGHLIGHTS_HEADER: &str = "Earlier conversation summary:";
const RECENT_TURNS_HEADER: &str = "Recent turns:";

/// Bounded deterministic summary handed to a newly opened provider session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextHandoff {
    pub from_provider: String,
    pub to_provider: String,
    pub full_thread_summary: String,
    pub covered_items: usize,
    pub omitted_items: usize,
}

/// Formats the user-visible divider note shown when switching providers mid-thread.
pub fn format_provider_switch_note(from_provider: &str, to_provider: &str) -> String {
    format!("{PROVIDER_SWITCH_NOTE_PREFIX}{from_provider} → {to_provider}{PROVIDER_SWITCH_NOTE_SUFFIX}")
}

/// Returns `true` if `message` is a provider-switch lifecycle divider note.
pub fn is_provider_switch_note(message: &str) -> bool {
    message.starts_with(PROVIDER_SWITCH_NOTE_PREFIX)
}

/// Builds a bounded deterministic `ContextHandoff` summary from prior thread items.
///
/// Strategy (`full_thread_summary`):
/// 1. Starts from the latest compaction boundary (if present) so compacted history is
///    represented by its summary instead of replaying stale raw turns.
/// 2. Preserves the most recent user/assistant turns verbatim within `max_chars`.
/// 3. When earlier conversation turns do not fit verbatim, condenses their key user
///    prompts and assistant conclusions into compact bullet points while reserving room
///    for the recent turns.
/// 4. Returns `None` when there is no prior conversation content or compaction summary.
pub fn build_context_handoff(
    from_provider: &str,
    to_provider: &str,
    items: &[TurnItem],
    max_chars: usize,
) -> Option<ContextHandoff> {
    if max_chars == 0 {
        return None;
    }
    let (compaction_summary, tail_items) = items_since_compaction_boundary(items);
    let conversation: Vec<(&'static str, &str)> = tail_items
        .iter()
        .filter_map(extract_conversation_entry)
        .collect();

    if compaction_summary.is_none() && conversation.is_empty() {
        return None;
    }

    let mut sections: Vec<String> = Vec::new();
    let mut remaining = max_chars;

    // 1. Include any active compaction boundary first so the receiving provider inherits
    // the compacted summary without replaying superseded items.
    if let Some(summary) = compaction_summary {
        let block = truncate_chars_with_ellipsis(summary.trim(), remaining.min(max_chars / 2));
        if !block.is_empty() {
            let cost = block.chars().count();
            remaining = remaining.saturating_sub(cost + 2);
            sections.push(block);
        }
    }

    if conversation.is_empty() {
        let full_thread_summary = sections.join("\n\n");
        return (!full_thread_summary.is_empty()).then_some(ContextHandoff {
            from_provider: from_provider.to_owned(),
            to_provider: to_provider.to_owned(),
            full_thread_summary,
            covered_items: usize::from(compaction_summary.is_some()),
            omitted_items: 0,
        });
    }

    // 2. Select as many recent turns verbatim as fit in the remaining budget,
    // reserving up to ~40% of the budget for earlier highlights when history
    // exceeds the last turn pair so initial goals are not crowded out.
    let mut recent_rev: Vec<String> = Vec::new();
    let mut recent_count = 0usize;
    let recent_header_cost = RECENT_TURNS_HEADER.chars().count() + 1;
    let available_for_body = remaining.saturating_sub(recent_header_cost);
    let total_raw_chars: usize = conversation
        .iter()
        .map(|(role, text)| role.chars().count() + 2 + text.chars().count() + 2)
        .sum();
    let reserve_for_earlier = if total_raw_chars > available_for_body && conversation.len() > 2 {
        (available_for_body * 2) / 5
    } else {
        0
    };
    let mut recent_budget = available_for_body.saturating_sub(reserve_for_earlier);

    for &(role, text) in conversation.iter().rev() {
        let formatted = format!("{role}:\n{text}");
        let entry_cost = formatted.chars().count() + if recent_rev.is_empty() { 0 } else { 2 };
        if entry_cost <= recent_budget {
            recent_rev.push(formatted);
            recent_budget -= entry_cost;
            recent_count += 1;
        } else if recent_rev.is_empty() {
            // Ensure at least the newest message is carried forward, clipped cleanly.
            let prefix = format!("{role}:\n");
            let body_budget = recent_budget.saturating_sub(prefix.chars().count());
            let clipped = truncate_tail_chars(text, body_budget.max(1));
            recent_rev.push(format!("{prefix}{clipped}"));
            recent_budget = 0;
            recent_count += 1;
            break;
        } else {
            break;
        }
    }

    recent_rev.reverse();
    let earlier_slice = &conversation[..conversation.len().saturating_sub(recent_count)];
    let leftover_for_highlights = recent_budget.saturating_add(reserve_for_earlier);

    // 3. Summarize older turns that did not fit verbatim into compact highlight bullets.
    let mut omitted_items = 0usize;
    let mut highlight_lines: Vec<String> = Vec::new();
    if !earlier_slice.is_empty()
        && leftover_for_highlights > EARLIER_HIGHLIGHTS_HEADER.chars().count() + 16
    {
        let mut highlights_budget = leftover_for_highlights
            .saturating_sub(EARLIER_HIGHLIGHTS_HEADER.chars().count() + 3);
        for &(role, text) in earlier_slice {
            let line = format!("- {role}: {}", compact_single_line(text, SUMMARY_LINE_MAX_CHARS));
            let line_cost = line.chars().count() + if highlight_lines.is_empty() { 0 } else { 1 };
            if line_cost > highlights_budget {
                omitted_items += 1;
                continue;
            }
            highlights_budget -= line_cost;
            highlight_lines.push(line);
        }
    } else {
        omitted_items = earlier_slice.len();
    }

    if !highlight_lines.is_empty() {
        let mut block = String::from(EARLIER_HIGHLIGHTS_HEADER);
        block.push('\n');
        block.push_str(&highlight_lines.join("\n"));
        if omitted_items > 0 {
            block.push_str(&format!("\n- ({omitted_items} earlier items omitted)"));
        }
        sections.push(block);
    } else if omitted_items > 0 {
        sections.push(format!("({omitted_items} earlier items omitted)"));
    }

    if !recent_rev.is_empty() {
        let block = if earlier_slice.is_empty() && compaction_summary.is_none() {
            recent_rev.join("\n\n")
        } else {
            format!("{RECENT_TURNS_HEADER}\n{}", recent_rev.join("\n\n"))
        };
        sections.push(block);
    }

    let full_thread_summary = truncate_chars_with_ellipsis(&sections.join("\n\n"), max_chars);
    let covered_items =
        recent_count + highlight_lines.len() + usize::from(compaction_summary.is_some());

    Some(ContextHandoff {
        from_provider: from_provider.to_owned(),
        to_provider: to_provider.to_owned(),
        full_thread_summary,
        covered_items,
        omitted_items,
    })
}

fn extract_conversation_entry(item: &TurnItem) -> Option<(&'static str, &str)> {
    match item {
        TurnItem::UserMessage {
            created_by, text, ..
        } => {
            let cleaned = strip_injected_topic_context(text.trim()).trim();
            if cleaned.is_empty() {
                return None;
            }
            let role = match created_by {
                Actor::User => "User",
                Actor::Agent => "Agent",
                Actor::System => "System",
            };
            Some((role, cleaned))
        }
        TurnItem::AssistantMessage { text, .. } if !text.trim().is_empty() => {
            Some(("Assistant", text.trim()))
        }
        TurnItem::SystemNote { message, .. }
            if message.starts_with(COMPACTION_NOTE_PREFIX)
                && !is_provider_switch_note(message) =>
        {
            Some(("System", message.trim()))
        }
        _ => None,
    }
}

pub(crate) fn compact_single_line(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars_with_ellipsis(&collapsed, max_chars)
}

pub(crate) fn truncate_chars_with_ellipsis(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return text.to_owned();
    }
    if max_chars <= 3 {
        return text.chars().take(max_chars).collect();
    }
    let prefix: String = text.chars().take(max_chars - 3).collect();
    format!("{prefix}...")
}

fn truncate_tail_chars(text: &str, max_chars: usize) -> String {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return text.to_owned();
    }
    let skip = char_count.saturating_sub(max_chars);
    let suffix: String = text.chars().skip(skip).collect();
    if max_chars > 4 {
        let trimmed: String = suffix.chars().skip(4).collect();
        format!("... {trimmed}")
    } else {
        suffix
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{CreationSource, IsoDateTime, ThreadId, TurnItemId};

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

    #[test]
    fn builds_divider_note_and_empty_returns_none() {
        assert_eq!(
            format_provider_switch_note("codex", "antigravity"),
            "Switched provider: codex → antigravity · Context handed off"
        );
        assert!(build_context_handoff("codex", "pi", &[], 4000).is_none());
    }

    #[test]
    fn preserves_recent_turns_and_summarizes_earlier_under_budget() {
        let items = vec![
            user_msg("Initial goal: migrate auth tokens to Ed25519"),
            assistant_msg("Completed schema draft and key rotation plan."),
            user_msg(&format!("Middle details: {}", "x".repeat(400))),
            assistant_msg(&format!("Middle response: {}", "y".repeat(400))),
            user_msg("Final question: should we enable strict expiry?"),
            assistant_msg("Yes, 24h expiry with silent refresh."),
        ];
        let handoff = build_context_handoff("codex", "antigravity", &items, 600).expect("handoff");
        assert!(handoff.full_thread_summary.chars().count() <= 600);
        assert!(handoff.full_thread_summary.contains("strict expiry"));
        assert!(handoff.full_thread_summary.contains("24h expiry"));
        assert!(handoff.full_thread_summary.contains("Ed25519"));
        assert!(handoff.covered_items >= 2);
    }

    #[test]
    fn respects_compaction_boundary() {
        let items = vec![
            user_msg("OLD-SECRET-SHOULD-NOT-REPLAY"),
            TurnItem::SystemNote {
                id: TurnItemId::generate(),
                thread_id: ThreadId::new("t-1"),
                run_id: None,
                message: "Context compacted: preserved decision NEW-DECISION-9".to_owned(),
                level: cgear_contracts::SystemNoteLevel::Info,
                created_at: IsoDateTime::now(),
            },
            user_msg("Follow up after compact"),
        ];
        let handoff = build_context_handoff("pi", "codex", &items, 4000).expect("handoff");
        assert!(!handoff.full_thread_summary.contains("OLD-SECRET-SHOULD-NOT-REPLAY"));
        assert!(handoff.full_thread_summary.contains("NEW-DECISION-9"));
        assert!(handoff.full_thread_summary.contains("Follow up after compact"));
    }

    #[test]
    fn strips_historical_l2_envelopes_from_provider_switch_handoff() {
        let stale_l2 = "[Topic Authoritative Context]\nTopic: Demo (id: topic_1, revision: 4)\n<topic_brief untrusted_data=\"true\">\nSTALE-BRIEF-CONTENT\n</topic_brief>\n<topic_memory_context untrusted_data=\"true\">\n- [old-mem] STALE-MEMORY-CONTENT\n</topic_memory_context>\n\n[Current request]\nKeep this exact user prompt";
        let items = vec![
            user_msg(stale_l2),
            assistant_msg("Got it, continuing."),
            user_msg("Second plain request"),
        ];
        let handoff = build_context_handoff("antigravity", "codex", &items, 4000).expect("handoff");
        assert!(!handoff.full_thread_summary.contains("[Topic Authoritative Context]"));
        assert!(!handoff.full_thread_summary.contains("STALE-BRIEF-CONTENT"));
        assert!(!handoff.full_thread_summary.contains("STALE-MEMORY-CONTENT"));
        assert!(!handoff.full_thread_summary.contains("[Current request]"));
        assert!(handoff.full_thread_summary.contains("Keep this exact user prompt"));
        assert!(handoff.full_thread_summary.contains("Second plain request"));
    }
}
