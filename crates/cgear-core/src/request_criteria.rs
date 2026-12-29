//! Acceptance requirements taken from the user's own words (see `docs/topic-lead.md` §4.4).
//!
//! A Topic Lead cites the requirements a task must meet as quotes in
//! `acceptance.fromRequest`. The server binds each quote to the human message it appears in,
//! word for word, from the same messages the delegation context stores, so a quote can never
//! put words in the user's mouth. When the request has an explicitly labeled requirements
//! section ("Done:", "Acceptance criteria:", a `- [ ]` checklist, …), a task must cite at
//! least one of its lines or waive them with a reason. Requests without one are unaffected.

use cgear_contracts::{
    DelegatedAcceptancePolicy, DelegatedCriterionSource, DelegationSourceMessage,
};

/// Labeled lines read per request, and characters kept per line.
const MAX_LINES: usize = 50;
const MAX_LINE_CHARS: usize = 300;

const LABELS: &[&str] = &[
    "done",
    "definition of done",
    "acceptance",
    "acceptance criteria",
    "success criteria",
    "deliverable",
    "deliverables",
    "requirements",
    "checks",
    "验收",
    "验收标准",
    "交付物",
    "完成标准",
    "完成条件",
];

/// Binds `policy`'s quotes to `sources` and enforces the labeled-section check. Returns the
/// policy to record, or a rejection message for the Lead.
pub fn bind(
    policy: Option<DelegatedAcceptancePolicy>,
    sources: &[DelegationSourceMessage],
) -> Result<Option<DelegatedAcceptancePolicy>, String> {
    let labeled = labeled_requirements(sources);
    let Some(mut policy) = policy else {
        return if labeled.is_empty() { Ok(None) } else { Err(uncited_message(&labeled)) };
    };
    if !policy.from_request.is_empty() && sources.is_empty() {
        return Err(
            "acceptance.fromRequest needs the user's request, which only Topic Lead delegations started by a human message have. Use acceptance.criteria instead."
                .to_owned(),
        );
    }
    for criterion in &mut policy.from_request {
        let quote = normalize(&criterion.quote);
        let Some(source) = sources.iter().find(|s| normalize(&s.text).contains(&quote)) else {
            return Err(format!(
                "acceptance.fromRequest quote \"{}\" is not in the user's request or later messages. Copy the user's words exactly, or put your own wording in acceptance.criteria.",
                criterion.quote.trim()
            ));
        };
        criterion.source = Some(DelegatedCriterionSource {
            item_id: source.item_id.clone(),
            role: source.role,
            sent_at: source.sent_at.clone(),
        });
    }
    let uncited: Vec<String> = labeled
        .iter()
        .filter(|line| !policy.from_request.iter().any(|c| overlaps(line, &c.quote)))
        .cloned()
        .collect();
    match &mut policy.waive {
        Some(waive) => waive.lines = uncited,
        None if !labeled.is_empty() && uncited.len() == labeled.len() => {
            return Err(uncited_message(&labeled));
        }
        None => {}
    }
    Ok(Some(policy))
}

fn uncited_message(lines: &[String]) -> String {
    let list: Vec<String> = lines.iter().map(|l| format!("- {l}")).collect();
    format!(
        "The user's request lists requirements this task does not cite:\n{}\nPass the ones this task covers as acceptance.fromRequest: [{{\"quote\": \"...\"}}], copied word for word, or pass acceptance.waive: {{\"reason\": \"...\"}} when it covers none of them.",
        list.join("\n")
    )
}

/// Whether a cited quote covers a labeled line.
fn overlaps(line: &str, quote: &str) -> bool {
    let (line, quote) = (normalize(line), normalize(quote));
    !quote.is_empty() && (line.contains(&quote) || quote.contains(&line))
}

/// Collapses whitespace and drops Markdown emphasis and code marks, which are not words.
fn normalize(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !matches!(c, '`' | '*'))
        .collect()
}

/// Lines under labeled requirement sections and checklist items in `sources`, deduplicated.
fn labeled_requirements(sources: &[DelegationSourceMessage]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for source in sources {
        for line in labeled_lines(&source.text) {
            if out.len() >= MAX_LINES {
                return out;
            }
            if !out.contains(&line) {
                out.push(line);
            }
        }
    }
    out
}

fn labeled_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_fence = false;
    // Inside a labeled section; `true` until its first content line, so a blank line right
    // after a heading does not end it.
    let mut section: Option<bool> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with("```") {
            in_fence = !in_fence;
            section = None;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(rest) = label_rest(line) {
            if rest.is_empty() {
                section = Some(true);
            } else {
                out.push(clip(rest));
                section = Some(false);
            }
            continue;
        }
        if line.is_empty() {
            if section != Some(true) {
                section = None;
            }
            continue;
        }
        if line.starts_with('#') || starts_new_label(line) {
            section = None;
        }
        let (entry, checklist) = strip_bullet(line);
        if (section.is_some() || checklist) && !entry.is_empty() {
            out.push(clip(entry));
            if section.is_some() {
                section = Some(false);
            }
        }
    }
    out
}

/// For a requirement label line such as `Done: …`, `**Acceptance criteria:**` or
/// `## Deliverables`, the text after the label.
fn label_rest(line: &str) -> Option<&str> {
    let heading = line.starts_with('#');
    let body = line.trim_start_matches('#').trim_start();
    let body = body.strip_prefix("**").unwrap_or(body);
    let colon = body.char_indices().find(|(_, c)| matches!(c, ':' | '：'));
    let (head, rest) = match colon {
        Some((idx, c)) => (&body[..idx], &body[idx + c.len_utf8()..]),
        None if heading => (body, ""),
        None => return None,
    };
    let head = head.trim().trim_end_matches("**").trim().to_lowercase();
    if !LABELS.contains(&head.as_str()) {
        return None;
    }
    let rest = rest.trim();
    Some(rest.strip_prefix("**").unwrap_or(rest).trim())
}

/// A line such as `Context: …` that opens another, unrelated labeled paragraph.
fn starts_new_label(line: &str) -> bool {
    if line.starts_with(['-', '*', '+']) || line.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    let Some(idx) = line.find(':') else { return false };
    let head = &line[..idx];
    head.starts_with(|c: char| c.is_uppercase())
        && head.split_whitespace().count() <= 3
        && !head.contains(['`', '(', '/'])
}

/// The line without its list marker, and whether it is a checklist item.
fn strip_bullet(line: &str) -> (&str, bool) {
    let mut rest = line;
    if let Some(r) = rest.strip_prefix(['-', '*', '+']).filter(|r| r.starts_with(' ')) {
        rest = r.trim_start();
    } else {
        let digits = rest.chars().take_while(char::is_ascii_digit).count();
        if digits > 0
            && let Some(r) = rest[digits..].strip_prefix(['.', ')']).filter(|r| r.starts_with(' '))
        {
            rest = r.trim_start();
        }
    }
    for mark in ["[ ]", "[x]", "[X]"] {
        if let Some(r) = rest.strip_prefix(mark) {
            return (r.trim(), true);
        }
    }
    (rest.trim(), false)
}

fn clip(text: &str) -> String {
    text.chars().take(MAX_LINE_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::labeled_lines;

    #[test]
    fn labeled_sections_and_checklists() {
        let text = "Please fix the importer.\n\nDone: imports finish under `10s` and nothing is dropped.\n\nContext: see #12.\n\n## Acceptance criteria\n\n- CSV with BOM parses\n1. Errors name the row\nNotes: later\n\nTodo elsewhere:\n- [ ] add a changelog entry\n```\nChecks: inside a fence\n```\n**Deliverables:** `docs/import.md`";
        assert_eq!(
            labeled_lines(text),
            vec![
                "imports finish under `10s` and nothing is dropped.",
                "CSV with BOM parses",
                "Errors name the row",
                "add a changelog entry",
                "`docs/import.md`",
            ]
        );
    }

    #[test]
    fn free_text_has_no_labeled_lines() {
        assert!(
            labeled_lines("Make the sidebar faster. It is done when it feels snappy: no jank.")
                .is_empty()
        );
    }
}
