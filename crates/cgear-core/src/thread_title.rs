use anyhow::{Context, Result};
use cgear_contracts::{
    Actor, ChatAttachment, CreationSource, IsoDateTime, ThreadId, ThreadRelationship, ThreadShell,
    TurnItem,
};
use rusqlite::{Connection, OptionalExtension, params};

/// Exact bootstrap prompt matching upstream `@t3tools/shared/composerContextReferences.ts`.
pub const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

/// Maximum character length (Unicode scalar values) for heuristic auto-derived thread titles.
pub const MAX_DERIVED_TITLE_CHARS: usize = 60;

pub(crate) const TITLE_ORIGIN_KEY_PREFIX: &str = "thread_title_origin:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitleOrigin {
    Auto,
    Manual,
}

impl TitleOrigin {
    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual => "manual",
        }
    }

    fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "auto" => Some(Self::Auto),
            "manual" => Some(Self::Manual),
            _ => None,
        }
    }
}

fn title_origin_key(thread_id: &ThreadId) -> String {
    format!("{TITLE_ORIGIN_KEY_PREFIX}{thread_id}")
}

/// Reads the persisted title provenance for a thread from `environment_meta`.
/// Stored alongside `peer_store.rs` metadata so batch 1 avoids changing `schema.sql`.
pub fn get_title_origin(conn: &Connection, thread_id: &ThreadId) -> Result<Option<TitleOrigin>> {
    let key = title_origin_key(thread_id);
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM environment_meta WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .context("failed to query thread title origin")?;
    Ok(raw.as_deref().and_then(TitleOrigin::from_str))
}

pub fn set_title_origin(
    conn: &Connection,
    thread_id: &ThreadId,
    origin: TitleOrigin,
    updated_at: &IsoDateTime,
) -> Result<()> {
    let key = title_origin_key(thread_id);
    conn.execute(
        "INSERT INTO environment_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at",
        params![key, origin.as_str(), updated_at.as_str()],
    )
    .context("failed to persist thread title origin")?;
    Ok(())
}

pub fn delete_title_origin(conn: &Connection, thread_id: &ThreadId) -> Result<()> {
    let key = title_origin_key(thread_id);
    conn.execute("DELETE FROM environment_meta WHERE key = ?1", [key])
        .context("failed to delete thread title origin")?;
    Ok(())
}

/// Strips a leading `Ultrathink:` prefix followed by whitespace (ASCII case-insensitive),
/// matching upstream Claude ultrathink prompt injection.
pub fn strip_ultrathink_prefix(text: &str) -> &str {
    const PREFIX: &str = "ultrathink:";
    let bytes = text.as_bytes();
    if bytes.len() <= PREFIX.len() {
        return text;
    }
    let Some(head) = text.get(..PREFIX.len()) else {
        return text;
    };
    if !head.eq_ignore_ascii_case(PREFIX) {
        return text;
    }
    let rest = &text[PREFIX.len()..];
    if rest.chars().next().is_some_and(char::is_whitespace) {
        rest.trim_start()
    } else {
        text
    }
}

pub fn is_attachment_only_bootstrap_prompt(text: &str) -> bool {
    strip_ultrathink_prefix(text.trim()) == ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
}

/// Matches default/placeholder titles eligible for automatic replacement:
/// empty/whitespace, `"New thread"`, `"Untitled"`, or `<prefix> thread <digits>`
/// (upstream `placeholderThreadTitle.ts`).
pub fn is_placeholder_thread_title(title: &str) -> bool {
    let trimmed = title.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("New thread")
        || trimmed.eq_ignore_ascii_case("Untitled")
    {
        return true;
    }
    is_agent_numbered_placeholder(trimmed)
}

fn is_agent_numbered_placeholder(trimmed: &str) -> bool {
    const MARKER: &str = " thread ";
    let Some(idx) = trimmed.rfind(MARKER) else {
        return false;
    };
    let prefix = trimmed[..idx].trim_end();
    let suffix = &trimmed[idx + MARKER.len()..];
    !prefix.is_empty() && !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
}

/// Mirrors upstream `isAutomatedNotice`: server-authored agent messages must neither
/// trigger auto-titling nor suppress titling on the first real user message.
pub fn is_automated_notice(created_by: Actor, creation_source: CreationSource) -> bool {
    created_by == Actor::Agent && creation_source == CreationSource::Server
}

pub fn is_substantive_message(
    text: &str,
    attachments: &[ChatAttachment],
    created_by: Actor,
    creation_source: CreationSource,
) -> bool {
    if is_automated_notice(created_by, creation_source) {
        return false;
    }
    if !attachments.is_empty() {
        return true;
    }
    let prose = strip_ultrathink_prefix(text.trim());
    !prose.is_empty() && !is_attachment_only_bootstrap_prompt(prose)
}

/// Returns whether the thread already contains a substantive message of its own.
///
/// - For forks (`relationship_to_parent == Some(Fork)`), copied history items have
///   `run_id == None` and do not count as the fork's own messages.
/// - `SystemNote`, `Reasoning`, `ToolCall`, `Error`, and `RuntimeRequest` items do not
///   count (so `/goal show|pause|resume|clear` and `/compact` never block auto-titling).
/// - Automated server-authored user messages do not count.
pub fn has_prior_substantive_message(items: &[TurnItem], is_fork: bool) -> bool {
    items.iter().any(|item| match item {
        TurnItem::UserMessage {
            run_id,
            created_by,
            creation_source,
            text,
            attachments,
            ..
        } => {
            if is_fork && run_id.is_none() {
                return false;
            }
            is_substantive_message(text, attachments, *created_by, *creation_source)
        }
        TurnItem::AssistantMessage { run_id, .. } => {
            if is_fork {
                run_id.is_some()
            } else {
                true
            }
        }
        TurnItem::Reasoning { .. }
        | TurnItem::ToolCall { .. }
        | TurnItem::RuntimeRequest { .. }
        | TurnItem::Error { .. }
        | TurnItem::SystemNote { .. }
        | TurnItem::SecretRequest { .. } => false,
    })
}

pub fn is_fork_thread(thread: &ThreadShell) -> bool {
    thread.lineage.relationship_to_parent == Some(ThreadRelationship::Fork)
}

pub fn should_auto_title_on_create(
    title: &str,
    auto_title_enabled: bool,
    created_by: Actor,
    creation_source: CreationSource,
) -> bool {
    auto_title_enabled
        && is_placeholder_thread_title(title)
        && !is_automated_notice(created_by, creation_source)
}

pub fn should_auto_title_on_message(
    conn: &Connection,
    thread: &ThreadShell,
    created_by: Actor,
    creation_source: CreationSource,
) -> Result<bool> {
    let fork = is_fork_thread(thread);
    if (!fork && !is_placeholder_thread_title(&thread.title))
        || is_automated_notice(created_by, creation_source)
        || get_title_origin(conn, &thread.id)?.is_some()
        || !crate::SettingsStore::get_server_settings(conn)?.auto_title_enabled
    {
        return Ok(false);
    }

    // Skip copied history in SQL and stop at the first qualifying item.
    let mut stmt = conn.prepare(
        "SELECT i.payload_json FROM turn_items i
         LEFT JOIN provider_turn_bindings b ON b.run_id = i.run_id
         WHERE i.thread_id = ?1 AND b.rewound_to IS NULL
           AND i.item_type IN ('user_message', 'assistant_message')
           AND (?2 = 0 OR i.run_id IS NOT NULL)",
    )?;
    let mut rows = stmt.query(params![thread.id.as_str(), fork])?;
    while let Some(row) = rows.next()? {
        let item = serde_json::from_str(&row.get::<_, String>(0)?)?;
        if has_prior_substantive_message(&[item], fork) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Derives a concise single-line title from message prose, falling back to sanitized
/// attachment display names (or MIME labels) for attachment-only messages.
pub fn derive_auto_title(text: &str, attachments: &[ChatAttachment]) -> Option<String> {
    if let Some(prose_title) = derive_title_from_prose(text) {
        return Some(prose_title);
    }
    derive_title_from_attachments(attachments)
}

fn derive_title_from_prose(text: &str) -> Option<String> {
    let trimmed = strip_ultrathink_prefix(text.trim());
    if trimmed.is_empty() || is_attachment_only_bootstrap_prompt(trimmed) {
        return None;
    }

    for raw_line in trimmed.lines() {
        let line = raw_line.trim();
        if line.is_empty() || is_code_fence_line(line) {
            continue;
        }
        let without_goal = strip_goal_command_prefix(line);
        let without_heading = strip_markdown_heading_prefix(without_goal);
        let clean = normalize_whitespace(without_heading);
        if clean.is_empty() {
            continue;
        }
        return Some(cap_title(&clean, MAX_DERIVED_TITLE_CHARS));
    }
    None
}

fn is_code_fence_line(line: &str) -> bool {
    let rest = if let Some(r) = line.strip_prefix("```") {
        r
    } else if let Some(r) = line.strip_prefix("~~~") {
        r
    } else {
        return false;
    };
    // Only skip fence lines like ``` or ```rust (not inline code starting a sentence).
    rest.split_whitespace().count() <= 1 && !rest.contains('`')
}

fn strip_goal_command_prefix(line: &str) -> &str {
    if let Some(rest) = line.strip_prefix("/goal")
        && (rest.is_empty() || rest.chars().next().is_some_and(char::is_whitespace))
    {
        return rest.trim();
    }
    line
}

fn strip_markdown_heading_prefix(line: &str) -> &str {
    let hash_count = line.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hash_count) {
        let rest = &line[hash_count..];
        if rest.chars().next().is_some_and(char::is_whitespace) {
            return rest.trim_start();
        }
    }
    line
}

fn normalize_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_ws = true; // trim leading whitespace
    for ch in input.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn cap_title(clean: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let char_count = clean.chars().count();
    if char_count <= max_chars {
        return clean.to_owned();
    }
    let prefix: String = clean.chars().take(max_chars).collect();
    // If the next character is whitespace, we already ended cleanly at a word boundary.
    if clean
        .chars()
        .nth(max_chars)
        .is_some_and(char::is_whitespace)
    {
        return prefix.trim_end().to_owned();
    }
    // Prefer breaking at the last space when it preserves at least half the budget.
    let min_break = max_chars / 2;
    if let Some(last_space) = prefix.rfind(' ')
        && prefix[..last_space].chars().count() >= min_break
    {
        return prefix[..last_space].trim_end().to_owned();
    }
    prefix.trim_end().to_owned()
}

fn derive_title_from_attachments(attachments: &[ChatAttachment]) -> Option<String> {
    if attachments.is_empty() {
        return None;
    }
    let labels: Vec<String> = attachments.iter().map(attachment_display_label).collect();
    if labels.len() == 1 {
        return Some(cap_title(&labels[0], MAX_DERIVED_TITLE_CHARS));
    }

    let mut joined = String::new();
    let mut included = 0usize;
    for (idx, label) in labels.iter().enumerate() {
        let remaining_after_this = labels.len() - (idx + 1);
        let suffix = if remaining_after_this > 0 {
            format!(" (+{remaining_after_this} more)")
        } else {
            String::new()
        };
        let sep = if joined.is_empty() { "" } else { ", " };
        let candidate_len =
            joined.chars().count() + sep.chars().count() + label.chars().count() + suffix.chars().count();
        if candidate_len <= MAX_DERIVED_TITLE_CHARS {
            joined.push_str(sep);
            joined.push_str(label);
            included += 1;
        } else {
            break;
        }
    }

    if included == 0 {
        let suffix = format!(" (+{} more)", labels.len() - 1);
        let suffix_len = suffix.chars().count();
        let name_budget = MAX_DERIVED_TITLE_CHARS.saturating_sub(suffix_len);
        let head = cap_title(&labels[0], name_budget);
        return Some(format!("{head}{suffix}"));
    }

    let remaining = labels.len() - included;
    if remaining > 0 {
        joined.push_str(&format!(" (+{remaining} more)"));
    }
    Some(joined)
}

fn attachment_display_label(attachment: &ChatAttachment) -> String {
    let trimmed = attachment.name.trim();
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .map(normalize_whitespace)
        .unwrap_or_default();
    if !base.is_empty() {
        return base;
    }
    mime_fallback_label(&attachment.mime_type).to_owned()
}

fn mime_fallback_label(mime_type: &str) -> &'static str {
    let lower = mime_type.trim().to_ascii_lowercase();
    if lower.starts_with("image/") {
        "Image"
    } else if lower.starts_with("audio/") {
        "Audio"
    } else if lower.starts_with("video/") {
        "Video"
    } else if lower == "application/pdf" {
        "PDF document"
    } else if lower.starts_with("text/") {
        "Text file"
    } else {
        "Attachment"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{ThreadId, TurnItemId};

    fn att(name: &str, mime_type: &str) -> ChatAttachment {
        ChatAttachment {
            id: format!("att-{name}"),
            name: name.to_owned(),
            mime_type: mime_type.to_owned(),
            data_base64: None,
            file_path: None,
            size_bytes: None,
        }
    }

    #[test]
    fn placeholder_detection_matches_defaults_and_agent_numbered_titles() {
        assert!(is_placeholder_thread_title(""));
        assert!(is_placeholder_thread_title("   "));
        assert!(is_placeholder_thread_title("New thread"));
        assert!(is_placeholder_thread_title("new THREAD"));
        assert!(is_placeholder_thread_title("Untitled"));
        assert!(is_placeholder_thread_title("Parent thread 1"));
        assert!(is_placeholder_thread_title("Build thread 42"));
        assert!(!is_placeholder_thread_title("thread 1"));
        assert!(!is_placeholder_thread_title("Parent thread 1 notes"));
        assert!(!is_placeholder_thread_title("Auth refactor (fork)"));
        assert!(!is_placeholder_thread_title("Fix race condition"));
    }

    #[test]
    fn bootstrap_prompt_and_ultrathink_prefix_are_handled() {
        assert!(is_attachment_only_bootstrap_prompt(
            ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
        ));
        assert!(is_attachment_only_bootstrap_prompt(&format!(
            "Ultrathink:\n{ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}"
        )));
        assert!(is_attachment_only_bootstrap_prompt(&format!(
            "ultrathink: {ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}"
        )));
        assert!(!is_attachment_only_bootstrap_prompt(
            "Please review this attachment."
        ));

        assert_eq!(
            derive_auto_title("Ultrathink:\n\nFix login race", &[]),
            Some("Fix login race".to_owned())
        );
        assert_eq!(
            derive_auto_title("Ultrathink:Explain caching", &[]),
            Some("Ultrathink:Explain caching".to_owned())
        );
        assert_eq!(
            derive_auto_title("Ultrathink:\nFix token expiry", &[]),
            Some("Fix token expiry".to_owned())
        );
    }

    #[test]
    fn prose_derivation_handles_goal_headings_fences_unicode_and_word_bounds() {
        assert_eq!(
            derive_auto_title("  First line title\nSecond line", &[]),
            Some("First line title".to_owned())
        );
        assert_eq!(
            derive_auto_title("/goal Ship release 2.0", &[]),
            Some("Ship release 2.0".to_owned())
        );
        assert_eq!(
            derive_auto_title("/goal-oriented task", &[]),
            Some("/goal-oriented task".to_owned())
        );
        assert_eq!(
            derive_auto_title("## Debug SQLite lock\nDetails", &[]),
            Some("Debug SQLite lock".to_owned())
        );
        assert_eq!(
            derive_auto_title("```rust\nfn main() {}\n```", &[]),
            Some("fn main() {}".to_owned())
        );
        assert_eq!(
            derive_auto_title("你好\t世界\n第二行", &[]),
            Some("你好 世界".to_owned())
        );

        let long = "Investigate the authentication token expiration vulnerability across mobile clients";
        let derived = derive_auto_title(long, &[]).unwrap();
        assert!(derived.chars().count() <= MAX_DERIVED_TITLE_CHARS);
        assert_eq!(
            derived,
            "Investigate the authentication token expiration"
        );

        let unspaced_cjk = "测".repeat(80);
        let derived_cjk = derive_auto_title(&unspaced_cjk, &[]).unwrap();
        assert_eq!(derived_cjk.chars().count(), MAX_DERIVED_TITLE_CHARS);
    }

    #[test]
    fn attachment_fallback_sanitizes_paths_uses_mime_and_counts_overflow() {
        assert_eq!(
            derive_auto_title(
                ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
                &[att("/tmp/uploads/crash-log.txt", "text/plain")]
            ),
            Some("crash-log.txt".to_owned())
        );
        assert_eq!(
            derive_auto_title(
                "",
                &[
                    att("shot.png", "image/png"),
                    att("report.pdf", "application/pdf"),
                ]
            ),
            Some("shot.png, report.pdf".to_owned())
        );
        assert_eq!(
            derive_auto_title("", &[att("   ", "image/png")]),
            Some("Image".to_owned())
        );
        assert_eq!(
            derive_auto_title("", &[att("", "application/pdf")]),
            Some("PDF document".to_owned())
        );
        assert_eq!(
            derive_auto_title(
                "",
                &[
                    att("very-long-architecture-diagram-v1.png", "image/png"),
                    att("very-long-sequence-diagram-v2.png", "image/png"),
                    att("notes.md", "text/markdown"),
                ]
            ),
            Some("very-long-architecture-diagram-v1.png (+2 more)".to_owned())
        );
        assert_eq!(
            derive_auto_title(
                "",
                &[
                    att(&format!("{}.txt", "a".repeat(80)), "text/plain"),
                    att("second.txt", "text/plain"),
                ]
            )
            .unwrap()
            .chars()
            .count(),
            MAX_DERIVED_TITLE_CHARS
        );
        assert_eq!(derive_auto_title("", &[]), None);
        assert_eq!(derive_auto_title("   \n\t", &[]), None);
    }

    #[test]
    fn prior_substantive_message_ignores_notes_automated_and_fork_copied_items() {
        let tid = ThreadId::generate();
        let now = IsoDateTime::now();
        let system_note = TurnItem::SystemNote {
            id: TurnItemId::generate(),
            thread_id: tid.clone(),
            run_id: None,
            message: "No goal is set.".to_owned(),
            level: cgear_contracts::SystemNoteLevel::Info,
            created_at: now.clone(),
        };
        let automated = TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: tid.clone(),
            run_id: Some(cgear_contracts::RunId::generate()),
            created_by: Actor::Agent,
            creation_source: CreationSource::Server,
            notification: None,
            sender_thread_id: None,
            text: "Delegated task finished".to_owned(),
            attachments: Vec::new(),
            created_at: now.clone(),
        };
        let empty_user = TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: tid.clone(),
            run_id: Some(cgear_contracts::RunId::generate()),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            notification: None,
            sender_thread_id: None,
            text: "   ".to_owned(),
            attachments: Vec::new(),
            created_at: now.clone(),
        };
        assert!(!has_prior_substantive_message(
            &[system_note.clone(), automated.clone(), empty_user],
            false
        ));

        let copied_user = TurnItem::UserMessage {
            id: TurnItemId::generate(),
            thread_id: tid.clone(),
            run_id: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            notification: None,
            sender_thread_id: None,
            text: "Source prompt".to_owned(),
            attachments: Vec::new(),
            created_at: now.clone(),
        };
        let copied_assistant = TurnItem::AssistantMessage {
            id: TurnItemId::generate(),
            thread_id: tid,
            run_id: None,
            text: "Source answer".to_owned(),
            streaming: false,
            created_at: now.clone(),
            updated_at: now,
        };
        assert!(!has_prior_substantive_message(
            &[copied_user.clone(), copied_assistant.clone()],
            true
        ));
        assert!(has_prior_substantive_message(&[copied_user], false));
    }
}
