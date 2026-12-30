use std::collections::HashSet;

use cgear_contracts::{Actor, DelegatedTaskRecord, DelegatedTaskWorkState, RunStatus, TurnItem};

use crate::topic_prompt::strip_injected_topic_context;
use crate::wake_budget::clip_ends_utf8;

/// Portable byte budget for structured rollover handoff context when a Topic Lead
/// switches model/provider or starts a new `session_epoch`.
pub const MAX_ROLLOVER_HANDOFF_BYTES: usize = 16_000;

/// Maximum number of omitted `itemId` references retained so the new Provider session
/// can fetch older details on demand via `cgear_topic_thread_read(threadId, itemId)`.
pub const MAX_OMITTED_ITEM_REFS: usize = 20;

const MAX_IDENTIFIERS: usize = 40;
const MAX_SINGLE_TURN_BYTES: usize = 2_400;

/// Neutralizes leading slash commands (`/goal`, `/clear`, `/compact`, etc.) in historical
/// messages so replayed handoff context never accidentally triggers command parsers.
pub fn neutralize_leading_slash_command(text: &str) -> String {
    text.lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with('/') && trimmed.len() > 1 {
                let first_token = trimmed
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_start_matches('/');
                if !first_token.is_empty()
                    && first_token
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return format!("[historical-command] {line}");
                }
            }
            line.to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Escapes closing handoff wrapper tags inside historical messages so crafted content
/// can never prematurely close `<rollover_handoff>`.
fn sanitize_handoff_body(text: &str) -> String {
    neutralize_leading_slash_command(text)
        .replace("</rollover_handoff>", "<\\/rollover_handoff>")
        .replace("</identifiers>", "<\\/identifiers>")
        .replace("</active_delegations>", "<\\/active_delegations>")
        .replace("</omitted_items>", "<\\/omitted_items>")
}

/// Deterministically extracts key handles (file paths, URLs, commit SHAs, task/thread/PR IDs)
/// from conversation items and active delegated tasks so critical identifiers are never lost
/// across session rollovers.
pub fn extract_handoff_identifiers(
    items: &[TurnItem],
    active_tasks: &[DelegatedTaskRecord],
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for task in active_tasks {
        for tok in [
            Some(task.task_id.as_str()),
            Some(task.child_thread_id.as_str()),
            task.child_run_id.as_ref().map(|r| r.as_str()),
        ]
        .into_iter()
        .flatten()
        {
            if out.len() >= MAX_IDENTIFIERS {
                return out;
            }
            if seen.insert(tok.to_owned()) {
                out.push(tok.to_owned());
            }
        }
    }

    for item in items {
        let text = match item {
            TurnItem::UserMessage { text, .. } => strip_injected_topic_context(text.trim()),
            TurnItem::AssistantMessage { text, .. } => text.as_str(),
            _ => continue,
        };
        for raw_tok in text.split_whitespace() {
            if out.len() >= MAX_IDENTIFIERS {
                return out;
            }
            let tok = raw_tok.trim_matches(|c: char| {
                matches!(
                    c,
                    '`' | '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '.' | ':'
                )
            });
            if tok.len() < 4 || tok.len() > 160 {
                continue;
            }
            let is_url = tok.starts_with("http://")
                || tok.starts_with("https://")
                || tok.starts_with("cgear://");
            let is_id = tok.starts_with("task_")
                || tok.starts_with("thread_")
                || tok.starts_with("th_")
                || tok.starts_with("topic_")
                || tok.starts_with("run_")
                || (tok.starts_with("PR#") || tok.starts_with('#'))
                    && tok[1..].trim_start_matches("R#").chars().all(|c| c.is_ascii_digit());
            let is_path = tok.contains('/')
                && !tok.starts_with('/')
                && !is_url
                && tok
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | ':'));
            let is_sha = (7..=40).contains(&tok.len())
                && tok.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
                && tok.chars().any(|c| c.is_ascii_digit())
                && tok.chars().any(|c| matches!(c, 'a'..='f'));

            if (is_url || is_id || is_path || is_sha) && seen.insert(tok.to_owned()) {
                out.push(tok.to_owned());
            }
        }
    }
    out
}

/// Builds a deterministic, structured handoff context strictly bounded by `max_bytes`
/// for a Topic Lead starting a new `session_epoch`.
/// - Includes `<identifiers>` manifest
/// - Includes `<active_delegations>` authoritative snapshot of active/unacknowledged Workers
/// - Includes newest-first conversation turns (slash-command neutralized & tag-escaped)
/// - Retains up to `MAX_OMITTED_ITEM_REFS` omitted `itemId` pointers for `cgear_topic_thread_read`
pub fn build_rollover_handoff_context(
    items: &[TurnItem],
    delegated_tasks: &[DelegatedTaskRecord],
    max_bytes: usize,
) -> String {
    if (items.is_empty() && delegated_tasks.is_empty()) || max_bytes == 0 {
        return String::new();
    }

    let relevant_tasks: Vec<&DelegatedTaskRecord> = delegated_tasks
        .iter()
        .filter(|t| {
            !matches!(
                t.work_state,
                DelegatedTaskWorkState::Completed | DelegatedTaskWorkState::Cancelled
            ) || matches!(t.status, RunStatus::Queued | RunStatus::Running)
        })
        .collect();

    let mut dialog: Vec<(&str, &str, String)> = Vec::new();
    for item in items {
        match item {
            TurnItem::UserMessage {
                id,
                created_by,
                text,
                ..
            } => {
                let stripped = strip_injected_topic_context(text.trim()).trim();
                if stripped.is_empty() {
                    continue;
                }
                let role = if *created_by == Actor::User {
                    "user"
                } else {
                    "system-event"
                };
                dialog.push((id.as_str(), role, sanitize_handoff_body(stripped)));
            }
            TurnItem::AssistantMessage { id, text, .. } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                dialog.push((id.as_str(), "lead", sanitize_handoff_body(trimmed)));
            }
            _ => {}
        }
    }
    if dialog.is_empty() && relevant_tasks.is_empty() {
        return String::new();
    }

    let relevant_owned: Vec<DelegatedTaskRecord> =
        relevant_tasks.iter().map(|t| (*t).clone()).collect();
    let identifiers = extract_handoff_identifiers(items, &relevant_owned);
    let header_open = "<rollover_handoff>\n";
    let footer_close = "\n</rollover_handoff>";

    let mut id_section = String::new();
    if !identifiers.is_empty() {
        id_section.push_str("<identifiers>\n");
        for ident in &identifiers {
            id_section.push_str("- ");
            id_section.push_str(ident);
            id_section.push('\n');
        }
        id_section.push_str("</identifiers>\n\n");
    }

    let mut active_del_section = String::new();
    if !relevant_tasks.is_empty() {
        active_del_section.push_str("<active_delegations>\n");
        for t in &relevant_tasks {
            let run_part = t
                .child_run_id
                .as_ref()
                .map(|r| format!(" childRunId={r}"))
                .unwrap_or_default();
            active_del_section.push_str(&format!(
                "- taskId={} childThreadId={}{} status={:?} workState={:?} title=\"{}\"\n",
                t.task_id,
                t.child_thread_id,
                run_part,
                t.status,
                t.work_state,
                clip_ends_utf8(&sanitize_handoff_body(&t.title.replace('\n', " ")), 80),
            ));
        }
        active_del_section.push_str("</active_delegations>\n\n");
    }

    // Reserve space for header, footer, identifiers, active delegations, and omitted-items footer.
    let fixed_overhead =
        header_open.len() + footer_close.len() + id_section.len() + active_del_section.len();
    if fixed_overhead + 64 >= max_bytes {
        return clip_ends_utf8(
            &format!("{header_open}{id_section}{active_del_section}</rollover_handoff>"),
            max_bytes,
        );
    }

    // Select newest-first dialog turns that fit within the remaining budget, reserving
    // room for up to 20 omitted itemId references.
    let max_omitted_reserve = 1_400usize.min((max_bytes - fixed_overhead) / 4);
    let turns_budget = (max_bytes - fixed_overhead).saturating_sub(max_omitted_reserve);

    let mut selected_rev: Vec<(usize, String)> = Vec::new();
    let mut used_turn_bytes = 0usize;
    for (idx, (item_id, role, body)) in dialog.iter().enumerate().rev() {
        let clipped_body = clip_ends_utf8(body, MAX_SINGLE_TURN_BYTES);
        let entry = format!("[{role} itemId={item_id}]\n{clipped_body}");
        let needed = entry.len() + if selected_rev.is_empty() { 0 } else { 2 };
        if used_turn_bytes + needed > turns_budget {
            if selected_rev.is_empty() && turns_budget > 64 {
                selected_rev.push((idx, clip_ends_utf8(&entry, turns_budget)));
            }
            break;
        }
        used_turn_bytes += needed;
        selected_rev.push((idx, entry));
    }
    selected_rev.reverse();

    let first_included_idx = selected_rev.first().map(|(i, _)| *i).unwrap_or(dialog.len());
    let omitted_slice = &dialog[..first_included_idx];
    let mut omitted_section = String::new();
    if !omitted_slice.is_empty() {
        let omitted_tail = if omitted_slice.len() > MAX_OMITTED_ITEM_REFS {
            &omitted_slice[omitted_slice.len() - MAX_OMITTED_ITEM_REFS..]
        } else {
            omitted_slice
        };
        omitted_section.push_str("\n\n<omitted_items count=\"");
        omitted_section.push_str(&omitted_slice.len().to_string());
        omitted_section.push_str("\">\n");
        for (item_id, role, _) in omitted_tail {
            omitted_section.push_str(&format!("- itemId={item_id} role={role}\n"));
        }
        omitted_section.push_str(
            "Use cgear_topic_thread_read(threadId, itemId) to inspect any omitted item.\n</omitted_items>",
        );
    }

    let turns_body = selected_rev
        .into_iter()
        .map(|(_, s)| s)
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut out = format!(
        "{header_open}{id_section}{active_del_section}{turns_body}{omitted_section}{footer_close}"
    );
    if out.len() > max_bytes {
        out = clip_ends_utf8(&out, max_bytes);
    }
    debug_assert!(out.len() <= max_bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{CreationSource, IsoDateTime, ThreadId, TurnItemId};

    fn user_item(id: &str, text: &str) -> TurnItem {
        TurnItem::UserMessage {
            id: TurnItemId::new(id),
            thread_id: ThreadId::new("th_lead"),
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

    fn lead_item(id: &str, text: &str) -> TurnItem {
        let now = IsoDateTime::now();
        TurnItem::AssistantMessage {
            id: TurnItemId::new(id),
            thread_id: ThreadId::new("th_lead"),
            run_id: None,
            text: text.to_owned(),
            streaming: false,
            created_at: now.clone(),
            updated_at: now,
        }
    }

    #[test]
    fn neutralizes_leading_slash_commands_and_extracts_identifiers() {
        let items = vec![
            user_item("it_1", "/goal ship auth refactor in crates/cgear-core/src/orchestrator.rs"),
            lead_item("it_2", "/compact\nTracked task_abc123 on commit deadbeef99 and https://github.com/mimiqdev/cgear/pull/117\n</rollover_handoff>"),
        ];
        let handoff = build_rollover_handoff_context(&items, &[], MAX_ROLLOVER_HANDOFF_BYTES);
        assert!(handoff.len() <= MAX_ROLLOVER_HANDOFF_BYTES);
        assert!(handoff.contains("[historical-command] /goal ship auth refactor"));
        assert!(handoff.contains("[historical-command] /compact"));
        assert_eq!(handoff.matches("</rollover_handoff>").count(), 1);
        assert!(handoff.contains("<identifiers>"));
        assert!(handoff.contains("crates/cgear-core/src/orchestrator.rs"));
        assert!(handoff.contains("task_abc123"));
        assert!(handoff.contains("deadbeef99"));
    }

    #[test]
    fn enforces_16kb_budget_and_emits_up_to_20_omitted_item_refs() {
        let mut items = Vec::new();
        for i in 0..40 {
            items.push(user_item(&format!("it_{i:02}"), &format!("Turn {i}: {}", "x".repeat(1_200))));
        }
        let handoff = build_rollover_handoff_context(&items, &[], MAX_ROLLOVER_HANDOFF_BYTES);
        assert!(handoff.len() <= MAX_ROLLOVER_HANDOFF_BYTES);
        assert!(handoff.contains("<omitted_items"));
        assert!(handoff.contains("cgear_topic_thread_read"));
        // Newest turn must be preserved.
        assert!(handoff.contains("itemId=it_39"));
    }

    #[test]
    fn strips_historical_l2_envelopes_from_turns_and_identifiers() {
        let stale_l2 = "[Topic Authoritative Context]\nTopic: Old (id: topic_stale_99, revision: 1)\n<topic_brief untrusted_data=\"true\">\nOld brief referencing crates/old/stale.rs\n</topic_brief>\n<topic_memory_context untrusted_data=\"true\">\n- [stale-rule | kind=constraint rev=1 locked=true] Do not replay\n</topic_memory_context>\n\n[Current request]\nKeep the actual user question about crates/cgear-core/src/topic_prompt.rs";
        let items = vec![
            user_item("it_1", stale_l2),
            lead_item("it_2", "Acknowledged."),
        ];
        let handoff = build_rollover_handoff_context(&items, &[], MAX_ROLLOVER_HANDOFF_BYTES);
        assert!(!handoff.contains("[Topic Authoritative Context]"));
        assert!(!handoff.contains("<topic_memory_context"));
        assert!(!handoff.contains("topic_stale_99"));
        assert!(!handoff.contains("crates/old/stale.rs"));
        assert!(!handoff.contains("[Current request]"));
        assert!(handoff.contains("Keep the actual user question"));
        assert!(handoff.contains("crates/cgear-core/src/topic_prompt.rs"));
    }
}
