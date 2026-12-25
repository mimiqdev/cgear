//! Side chat first-turn context framing and parent digest formatting.
//!
//! Matches upstream T3 Code (`apps/server/src/orchestration-v2/ContextHandoffService.ts`,
//! commit `739704f1`), using C-Gear's `cgear_thread_read` MCP tool name.

use cgear_contracts::{ThreadId, TurnItem};

pub const SIDE_CHAT_CONTEXT_MAX_CHARS: usize = 8_000;
const COMPACT_TEXT_MAX_CHARS: usize = 240;

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn compact_text(text: &str, max_chars: usize) -> String {
    let mut compacted = String::new();
    let mut prev_ws = false;
    for ch in text.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                compacted.push(' ');
                prev_ws = true;
            }
        } else {
            compacted.push(ch);
            prev_ws = false;
        }
    }
    if utf16_len(&compacted) <= max_chars {
        return compacted;
    }
    let limit = max_chars.saturating_sub(3);
    let mut used = 0;
    let mut out = String::new();
    for ch in compacted.chars() {
        let len = ch.len_utf16();
        if used + len > limit {
            break;
        }
        out.push(ch);
        used += len;
    }
    out.push_str("...");
    out
}

pub fn summarize_delta_item(item: &TurnItem) -> Option<String> {
    match item {
        TurnItem::UserMessage { text, .. } => {
            Some(format!("- User: {}", compact_text(text, COMPACT_TEXT_MAX_CHARS)))
        }
        TurnItem::AssistantMessage { text, .. } => Some(format!(
            "- Assistant: {}",
            compact_text(text, COMPACT_TEXT_MAX_CHARS)
        )),
        TurnItem::ToolCall {
            tool_name, input, ..
        } => {
            let input_text = match input {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Object(map) => map
                    .get("command")
                    .or_else(|| map.get("cmd"))
                    .or_else(|| map.get("input"))
                    .or_else(|| map.get("path"))
                    .or_else(|| map.get("file_path"))
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| input.to_string()),
                other => other.to_string(),
            };
            let label = if matches!(
                tool_name.to_ascii_lowercase().as_str(),
                "bash" | "shell" | "command" | "command_execution" | "exec"
            ) {
                "Command".to_owned()
            } else {
                format!("Tool ({tool_name})")
            };
            Some(format!(
                "- {label}: {}",
                compact_text(&input_text, COMPACT_TEXT_MAX_CHARS)
            ))
        }
        TurnItem::SystemNote { message, .. } => {
            let trimmed = message.trim();
            if trimmed.starts_with("Context handoff")
                || trimmed.starts_with("Merged fork")
                || trimmed.starts_with("Handoff")
            {
                Some(format!(
                    "- Handoff: {}",
                    compact_text(trimmed, COMPACT_TEXT_MAX_CHARS)
                ))
            } else {
                None
            }
        }
        TurnItem::Reasoning { .. }
        | TurnItem::RuntimeRequest { .. }
        | TurnItem::Error { .. }
        | TurnItem::SecretRequest { .. } => None,
    }
}

/// Formats the side chat framing note, bounded parent activity digest (newest items kept
/// when truncating to `SIDE_CHAT_CONTEXT_MAX_CHARS`), and `cgear_thread_read` footer.
pub fn make_side_chat_context(parent_thread_id: &ThreadId, parent_items: &[TurnItem]) -> String {
    let framing = "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
    let header = "Main thread activity since this side chat's starting point:";
    let truncated = "- Earlier items truncated.";
    let footer = format!(
        "Use cgear_thread_read on thread {parent_thread_id} to see the main thread's live state."
    );

    let reserved = [framing, "", header, truncated, "", footer.as_str()]
        .join("\n");
    let mut remaining = SIDE_CHAT_CONTEXT_MAX_CHARS.saturating_sub(utf16_len(&reserved));

    let mut kept: Vec<String> = Vec::new();
    let mut omitted = false;
    for item in parent_items.iter().rev() {
        let Some(line) = summarize_delta_item(item) else {
            continue;
        };
        let needed = utf16_len(&line) + 1;
        if needed > remaining {
            omitted = true;
            break;
        }
        remaining -= needed;
        kept.push(line);
    }
    kept.reverse();

    let mut lines = vec![framing.to_owned()];
    if !kept.is_empty() {
        lines.push(String::new());
        lines.push(header.to_owned());
        if omitted {
            lines.push(truncated.to_owned());
        }
        lines.extend(kept);
    }
    lines.push(String::new());
    lines.push(footer);
    lines.join("\n")
}

/// Returns true for bare slash commands like `/help` or `/status` so side chat context
/// framing is not prepended to command invocations. Paths like `/etc/hosts` return false.
pub fn is_bare_slash_command(prompt: &str) -> bool {
    let trimmed = prompt.trim();
    let Some(rest) = trimmed.strip_prefix('/') else {
        return false;
    };
    !rest.is_empty() && !rest.contains('/') && !rest.contains(char::is_whitespace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{Actor, IsoDateTime, TurnItemId};

    fn user_item(text: &str) -> TurnItem {
        TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: ThreadId::new("parent"),
            run_id: None,
            text: text.to_owned(),
            created_by: Actor::User,
            creation_source: cgear_contracts::CreationSource::Client,
            sender_thread_id: None,
            attachments: Vec::new(),
            notification: None,
            created_at: IsoDateTime::now(),
        }
    }

    fn assistant_item(text: &str) -> TurnItem {
        TurnItem::AssistantMessage {
            id: TurnItemId::generate(),
            thread_id: ThreadId::new("parent"),
            run_id: None,
            text: text.to_owned(),
            streaming: false,
            created_at: IsoDateTime::now(),
            updated_at: IsoDateTime::now(),
        }
    }

    #[test]
    fn bare_slash_command_detection() {
        assert!(is_bare_slash_command("/help"));
        assert!(is_bare_slash_command("  /status  "));
        assert!(!is_bare_slash_command("/etc/hosts"));
        assert!(!is_bare_slash_command("/help me with this"));
        assert!(!is_bare_slash_command("explain /help"));
        assert!(!is_bare_slash_command("/"));
    }

    #[test]
    fn formats_empty_and_truncated_side_chat_context() {
        let parent_id = ThreadId::new("parent-123");
        let empty = make_side_chat_context(&parent_id, &[]);
        assert!(empty.contains("You are in a side chat beside the main thread."));
        assert!(!empty.contains("Main thread activity since"));
        assert!(empty.contains("Use cgear_thread_read on thread parent-123 to see the main thread's live state."));

        let mut many = Vec::new();
        for i in 0..80 {
            many.push(user_item(&format!("question {i} {}", "x".repeat(160))));
            many.push(assistant_item(&format!("answer {i} {}", "y".repeat(160))));
        }
        let ctx = make_side_chat_context(&parent_id, &many);
        assert!(ctx.encode_utf16().count() <= SIDE_CHAT_CONTEXT_MAX_CHARS);
        assert!(ctx.contains("Main thread activity since this side chat's starting point:"));
        assert!(ctx.contains("- Earlier items truncated."));
        assert!(ctx.contains("answer 79 "));
        assert!(!ctx.contains("question 0 "));
    }
}

