use std::collections::HashMap;
use std::fmt::Write as _;

use cgear_contracts::{
    DelegatedTaskRecord, ProjectId, ProjectShell, TopicDetail, TopicMemoryStatus,
};

/// Validates and normalizes a Topic slug for safe `.cgear/topics/<slug>.md` export.
/// Rejects empty slugs, path separators, or traversal segments.
pub fn sanitize_export_slug(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("topic slug cannot be empty".to_owned());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err(format!("topic slug `{trimmed}` contains forbidden path characters"));
    }
    let normalized: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let compact = normalized.trim_matches('-').to_owned();
    if compact.is_empty() || compact == "." || compact == ".." {
        return Err(format!("topic slug `{trimmed}` produces an invalid filename"));
    }
    Ok(compact)
}

/// Renders a deterministic, one-way Markdown snapshot of a Topic suitable for
/// writing to `.cgear/topics/<slug>.md`.
pub fn render_topic_markdown_export(
    detail: &TopicDetail,
    projects: &[ProjectShell],
    workers: &[DelegatedTaskRecord],
) -> String {
    let topic = &detail.topic;
    let project_by_id: HashMap<&ProjectId, &ProjectShell> =
        projects.iter().map(|p| (&p.id, p)).collect();

    let mut out = String::new();
    let _ = writeln!(out, "# {}\n", topic.title);
    let _ = writeln!(out, "- **Topic ID**: `{}`", topic.id);
    let _ = writeln!(out, "- **Slug**: `{}`", topic.slug);
    let _ = writeln!(out, "- **Status**: `{:?}`", topic.status);
    let _ = writeln!(out, "- **Revision**: {}", topic.revision);
    let _ = writeln!(out, "- **Updated At**: {}", topic.updated_at.as_str());
    let _ = writeln!(
        out,
        "- **Worker Runtime Ceiling**: `{:?}`",
        topic.worker_runtime_ceiling
    );
    let _ = writeln!(out, "- **Lead Mode**: `{}`", topic.lead_mode.as_str());
    let _ = writeln!(
        out,
        "- **Strict Lead Enforcement**: {}",
        topic.strict_enforcement
    );
    let _ = writeln!(out, "- **Automation Paused**: {}\n", topic.automation_paused);

    let _ = writeln!(out, "## Bound Projects\n");
    if topic.projects.is_empty() {
        let _ = writeln!(out, "_No user projects bound (scratch-only Topic)._\n");
    } else {
        for binding in &topic.projects {
            let title = project_by_id
                .get(&binding.project_id)
                .map(|p| p.title.as_str())
                .unwrap_or(binding.project_id.as_str());
            let primary = if binding.is_primary { " *(Primary)*" } else { "" };
            let note = binding.note.trim();
            if note.is_empty() {
                let _ = writeln!(out, "- **{title}** (`{}`){primary}", binding.project_id);
            } else {
                let _ = writeln!(
                    out,
                    "- **{title}** (`{}`){primary} — {note}",
                    binding.project_id
                );
            }
        }
        let _ = writeln!(out);
    }

    let _ = writeln!(out, "## Brief (rev {})\n", topic.brief_revision);
    let brief = topic.brief_md.trim();
    if brief.is_empty() {
        let _ = writeln!(out, "_No brief written yet._\n");
    } else {
        let _ = writeln!(out, "{brief}\n");
    }

    let active_mem: Vec<_> = detail
        .memory_entries
        .iter()
        .filter(|e| e.status == TopicMemoryStatus::Active)
        .collect();
    let superseded_mem: Vec<_> = detail
        .memory_entries
        .iter()
        .filter(|e| e.status == TopicMemoryStatus::Superseded)
        .collect();

    let _ = writeln!(out, "## Memory ({} active)\n", active_mem.len());
    if active_mem.is_empty() {
        let _ = writeln!(out, "_No active memory entries._\n");
    } else {
        for entry in active_mem {
            let lock_tag = if entry.locked { " [LOCKED]" } else { "" };
            let _ = writeln!(
                out,
                "### `{}` ({:?}, rev {}){lock_tag}\n",
                entry.slug, entry.kind, entry.revision
            );
            let _ = writeln!(out, "{}\n", entry.content.trim());
        }
    }

    if !superseded_mem.is_empty() {
        let _ = writeln!(out, "### Superseded Memory ({})\n", superseded_mem.len());
        for entry in superseded_mem {
            let _ = writeln!(
                out,
                "- `{}` ({:?}, rev {}) — superseded",
                entry.slug, entry.kind, entry.revision
            );
        }
        let _ = writeln!(out);
    }

    let _ = writeln!(out, "## Delegated Workers ({})\n", workers.len());
    if workers.is_empty() {
        let _ = writeln!(out, "_No delegated workers recorded._\n");
    } else {
        for w in workers {
            let role = w.role.as_deref().unwrap_or("worker");
            let _ = writeln!(
                out,
                "- **{}** (`{}`) — role: `{}`, status: `{:?}`, workState: `{:?}`",
                w.title, w.child_thread_id, role, w.status, w.work_state
            );
        }
        let _ = writeln!(out);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_export_slug_rejects_traversal_and_normalizes_valid_slugs() {
        assert_eq!(sanitize_export_slug("Auth-Migration_2").unwrap(), "auth-migration_2");
        assert_eq!(sanitize_export_slug("hello world").unwrap(), "hello-world");
        assert!(sanitize_export_slug("").is_err());
        assert!(sanitize_export_slug("../secret").is_err());
        assert!(sanitize_export_slug("a/b").is_err());
        assert!(sanitize_export_slug("a\\b").is_err());
        assert!(sanitize_export_slug("---").is_err());
    }
}
