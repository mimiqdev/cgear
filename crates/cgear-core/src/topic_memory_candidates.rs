//! Proposal, confirmation, and discard logic for Topic Memory candidates (Issue #181).
//!
//! Pending candidates live in `topic_memory_candidates` and never enter
//! `topic_memory_entries` or bump `topic.revision` until explicitly confirmed by a user.

use anyhow::Result;
use cgear_contracts::{
    AggregateKind, CommandId, IsoDateTime, LinkOrigin, OrchestrationEvent, ProjectId,
    ThreadContextPolicy, ThreadId, TopicId, TopicMemoryAuthor, TopicMemoryCandidate,
    TopicMemoryCandidateId, TopicMemoryCandidateStatus, TopicMemoryEntry, TopicMemoryEntryId,
    TopicMemoryHistoryAction, TopicMemoryHistoryId, TopicMemoryHistoryRecord, TopicMemoryKind,
    TopicMemorySourceAnchor, TopicMemoryStatus, TurnItem, TurnItemId,
};
use rusqlite::{OptionalExtension, Transaction};

use crate::event_sink::{CommandCommit, CommandDecision, PendingEvent};
use crate::projection::ProjectionStore;
use crate::topic_prompt::utf8_safe_truncate;

pub const CANDIDATE_CONTENT_MAX_BYTES: usize = 4_000;
const CANDIDATE_SLUG_MAX_LEN: usize = 48;

fn topic_event(topic_id: &TopicId, event: OrchestrationEvent) -> PendingEvent {
    PendingEvent {
        aggregate_kind: AggregateKind::Topic,
        stream_id: topic_id.to_string(),
        event,
    }
}

fn reject(topic_id: &TopicId, command_type: String, error: impl Into<String>) -> CommandDecision {
    CommandDecision::Reject {
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type,
        error: error.into(),
    }
}

/// Infer a candidate `TopicMemoryKind` from an assistant message (with optional preceding user prompt).
pub fn infer_candidate_kind(assistant_text: &str) -> TopicMemoryKind {
    let lower = assistant_text.to_ascii_lowercase();
    let trimmed = assistant_text.trim();

    if trimmed.ends_with('?')
        || trimmed.ends_with('？')
        || lower.contains("open question")
        || lower.contains("needs decision")
        || lower.contains("to be decided")
        || lower.contains("tbd")
        || assistant_text.contains("待确认")
        || assistant_text.contains("待定")
        || assistant_text.contains("开放问题")
    {
        return TopicMemoryKind::OpenQuestion;
    }

    if lower.contains("must not")
        || lower.contains("do not ")
        || lower.contains("don't ")
        || lower.contains("never ")
        || lower.contains("forbidden")
        || lower.contains("constraint:")
        || assistant_text.contains("禁止")
        || assistant_text.contains("不得")
        || assistant_text.contains("不能")
        || assistant_text.contains("必须")
        || assistant_text.contains("约束")
    {
        return TopicMemoryKind::Constraint;
    }

    if lower.contains("decided")
        || lower.contains("decision:")
        || lower.contains("we will ")
        || lower.contains("we'll ")
        || lower.contains("chosen ")
        || lower.contains("agreed ")
        || lower.contains("let's use")
        || lower.contains("switch to")
        || assistant_text.contains("决定")
        || assistant_text.contains("采用")
        || assistant_text.contains("确认使用")
        || assistant_text.contains("方案定为")
    {
        return TopicMemoryKind::Decision;
    }

    TopicMemoryKind::Fact
}

/// Derive a normalized kebab-case slug from assistant text, falling back to the message ID.
pub fn infer_candidate_slug(assistant_text: &str, message_id: &str) -> String {
    let first_line = assistant_text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");

    let stripped = first_line
        .trim_start_matches(|c: char| matches!(c, '#' | '-' | '*' | '>' | ' ' | '\t'))
        .trim();

    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in stripped.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if matches!(ch, ' ' | '\t' | '-' | '_' | '/' | ':' | '.') && !slug.is_empty() && !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= CANDIDATE_SLUG_MAX_LEN {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_owned();
    if !slug.is_empty() {
        return slug;
    }

    let safe_suffix: String = message_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let tail = if safe_suffix.len() > 8 {
        &safe_suffix[safe_suffix.len() - 8..]
    } else if safe_suffix.is_empty() {
        "entry"
    } else {
        safe_suffix.as_str()
    };
    format!("note-{tail}")
}

/// Trim and bound candidate content so large replies remain reviewable.
pub fn synthesize_candidate_content(assistant_text: &str) -> String {
    let mut lines = Vec::new();
    let mut blank_run = 0usize;
    for line in assistant_text.trim().lines() {
        if line.trim().is_empty() {
            blank_run += 1;
            if blank_run <= 1 {
                lines.push("");
            }
        } else {
            blank_run = 0;
            lines.push(line);
        }
    }
    let cleaned = lines.join("\n");
    let (sliced, truncated) = utf8_safe_truncate(&cleaned, CANDIDATE_CONTENT_MAX_BYTES);
    if truncated {
        format!("{}\n\n…(truncated)", sliced.trim_end())
    } else {
        sliced.to_owned()
    }
}

fn load_source_assistant_message(
    tx: &Transaction<'_>,
    source_thread_id: &ThreadId,
    source_message_id: &TurnItemId,
) -> Result<Option<(String, IsoDateTime)>> {
    let row: Option<(String, String, String)> = tx
        .query_row(
            "SELECT thread_id, item_type, payload_json
             FROM turn_items
             WHERE id = ?1",
            [source_message_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;

    let Some((item_thread_id, item_type, payload_json)) = row else {
        return Ok(None);
    };
    if item_thread_id != source_thread_id.as_str() || item_type != "assistant_message" {
        return Ok(None);
    }
    let item: TurnItem = serde_json::from_str(&payload_json)?;
    match item {
        TurnItem::AssistantMessage {
            text, created_at, ..
        } => Ok(Some((text, created_at))),
        _ => Ok(None),
    }
}

fn merge_source_anchors(
    existing: Vec<TopicMemorySourceAnchor>,
    incoming: &[TopicMemorySourceAnchor],
) -> Vec<TopicMemorySourceAnchor> {
    let mut out = existing;
    for anchor in incoming {
        let already = out.iter().any(|cur| {
            cur.thread_id == anchor.thread_id && cur.message_id == anchor.message_id
        });
        if !already {
            out.push(anchor.clone());
        }
    }
    out
}

pub(crate) fn handle_propose_candidate(
    tx: &Transaction<'_>,
    command_id: CommandId,
    candidate_id: TopicMemoryCandidateId,
    topic_id: TopicId,
    source_thread_id: ThreadId,
    source_message_id: TurnItemId,
    fencing_origin: Option<&LinkOrigin>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let command_type = "topicMemoryCandidatePropose".to_owned();
    if let Some(origin) = fencing_origin {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "fenced link origin ({}/{}) cannot propose topic memory candidates",
                origin.source_environment_id, origin.link_id
            ),
        ));
    }
    if candidate_id.as_str().trim().is_empty() {
        return Ok(reject(
            &topic_id,
            command_type,
            "candidate id cannot be empty",
        ));
    }
    if ProjectionStore::get_topic_shell(tx, &topic_id)?.is_none() {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("topic {topic_id} not found"),
        ));
    }
    if ProjectionStore::get_topic_memory_candidate(tx, &candidate_id)?.is_some() {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory candidate {candidate_id} already exists"),
        ));
    }
    let Some(source_thread) = ProjectionStore::get_thread_shell(tx, &source_thread_id)? else {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("source thread {source_thread_id} not found"),
        ));
    };
    if !ProjectionStore::is_thread_member_of_topic(tx, &source_thread_id, &topic_id)? {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "thread {source_thread_id} does not belong to topic {topic_id}; cross-topic memory candidates are forbidden"
            ),
        ));
    }
    if source_thread.context_policy == ThreadContextPolicy::Blind {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "blind worker thread {source_thread_id} cannot propose topic memory candidates"
            ),
        ));
    }
    let Some((assistant_text, sent_at)) =
        load_source_assistant_message(tx, &source_thread_id, &source_message_id)?
    else {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "assistant message {source_message_id} not found in thread {source_thread_id}"
            ),
        ));
    };
    if assistant_text.trim().is_empty() {
        return Ok(reject(
            &topic_id,
            command_type,
            "cannot propose topic memory from an empty assistant message",
        ));
    }

    let slug = infer_candidate_slug(&assistant_text, source_message_id.as_str());
    let kind = infer_candidate_kind(&assistant_text);
    let content = synthesize_candidate_content(&assistant_text);
    let source_anchors = vec![TopicMemorySourceAnchor {
        thread_id: source_thread_id.clone(),
        message_id: Some(source_message_id.to_string()),
        sent_at,
        time_zone: None,
    }];

    let existing = ProjectionStore::get_topic_memory_entry_by_slug(tx, &topic_id, &slug)?;
    let injection_scope = existing.as_ref().map(|e| e.injection_scope).unwrap_or_default();
    let (
        default_project_id,
        existing_entry_id,
        expected_revision,
        existing_content,
        existing_kind,
        existing_locked,
    ) = match existing {
        Some(entry) => (
            entry.project_id,
            Some(entry.id),
            Some(entry.revision),
            Some(entry.content),
            Some(entry.kind),
            entry.locked,
        ),
        None => (None, None, None, None, None, false),
    };

    let candidate = TopicMemoryCandidate {
        candidate_id,
        topic_id: topic_id.clone(),
        source_thread_id,
        source_message_id: source_message_id.to_string(),
        slug,
        kind,
        summary: crate::topic_prompt::memory_summary(None, &content),
        injection_scope,
        content,
        project_id: default_project_id,
        source_anchors,
        existing_entry_id,
        expected_revision,
        existing_content,
        existing_kind,
        existing_locked,
        status: TopicMemoryCandidateStatus::Pending,
        created_at: now.clone(),
        updated_at: now,
    };

    // Pending candidates MUST NOT touch `topic_memory_entries` or bump `topic.revision`.
    Ok(CommandDecision::Commit(CommandCommit {
        command_id,
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type,
        events: vec![topic_event(
            &topic_id,
            OrchestrationEvent::TopicMemoryCandidateChanged {
                topic_id: topic_id.clone(),
                candidate,
            },
        )],
        effects: Vec::new(),
        notifications: Vec::new(),
    }))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_confirm_candidate(
    tx: &Transaction<'_>,
    command_id: CommandId,
    topic_id: TopicId,
    candidate_id: TopicMemoryCandidateId,
    slug: Option<String>,
    kind: Option<TopicMemoryKind>,
    content: Option<String>,
    project_id: Option<ProjectId>,
    clear_project_id: bool,
    locked: Option<bool>,
    expected_revision: Option<u64>,
    fencing_origin: Option<&LinkOrigin>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let command_type = "topicMemoryCandidateConfirm".to_owned();
    if let Some(origin) = fencing_origin {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "fenced link origin ({}/{}) cannot confirm topic memory candidates",
                origin.source_environment_id, origin.link_id
            ),
        ));
    }
    let Some(mut topic) = ProjectionStore::get_topic_shell(tx, &topic_id)? else {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("topic {topic_id} not found"),
        ));
    };
    let Some(mut candidate) = ProjectionStore::get_topic_memory_candidate(tx, &candidate_id)? else {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory candidate {candidate_id} not found"),
        ));
    };
    if candidate.topic_id != topic_id {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory candidate {candidate_id} does not belong to topic {topic_id}"),
        ));
    }
    if candidate.status != TopicMemoryCandidateStatus::Pending {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "memory candidate {candidate_id} is already {}",
                candidate.status.as_str()
            ),
        ));
    }

    let final_slug = slug.unwrap_or_else(|| candidate.slug.clone()).trim().to_owned();
    if final_slug.is_empty() {
        return Ok(reject(
            &topic_id,
            command_type,
            "memory entry slug cannot be empty",
        ));
    }
    let final_kind = kind.unwrap_or(candidate.kind);
    let final_content = content
        .unwrap_or_else(|| candidate.content.clone())
        .trim()
        .to_owned();
    if final_content.is_empty() {
        return Ok(reject(
            &topic_id,
            command_type,
            "memory entry content cannot be empty",
        ));
    }
    let final_project_id = if clear_project_id {
        None
    } else {
        project_id.or_else(|| candidate.project_id.clone())
    };
    if let Some(ref pid) = final_project_id
        && !topic.projects.iter().any(|binding| &binding.project_id == pid)
    {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory entry project {pid} is not bound to topic {topic_id}"),
        ));
    }

    let effective_expected_revision = if final_slug == candidate.slug {
        expected_revision.or(candidate.expected_revision)
    } else {
        expected_revision
    };

    let existing = ProjectionStore::get_topic_memory_entry_by_slug(tx, &topic_id, &final_slug)?;
    let new_topic_revision = topic.revision + 1;
    let (entry, action) = if let Some(existing) = existing {
        match effective_expected_revision {
            Some(exp) if exp == existing.revision => {}
            Some(exp) => {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{final_slug}` revision conflict: expected {exp}, actual {}",
                        existing.revision
                    ),
                ));
            }
            None => {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{final_slug}` already exists at revision {}; expectedRevision is required",
                        existing.revision
                    ),
                ));
            }
        }
        let updated_project_id = if clear_project_id {
            None
        } else {
            final_project_id.or(existing.project_id)
        };
        // User confirmation explicitly authorizes overwriting even `locked: true` entries.
        let merged_anchors = merge_source_anchors(existing.source_anchors, &candidate.source_anchors);
        let updated = TopicMemoryEntry {
            id: existing.id,
            topic_id: topic_id.clone(),
            slug: final_slug,
            kind: final_kind,
            summary: crate::topic_prompt::memory_summary(None, &final_content),
            injection_scope: existing.injection_scope,
            content: final_content,
            status: TopicMemoryStatus::Active,
            locked: locked.unwrap_or(existing.locked),
            author: TopicMemoryAuthor::User,
            revision: existing.revision + 1,
            source_anchors: merged_anchors,
            event_date: existing.event_date,
            review_after: existing.review_after,
            project_id: updated_project_id,
            created_at: existing.created_at,
            updated_at: now.clone(),
        };
        (updated, TopicMemoryHistoryAction::Update)
    } else {
        if let Some(exp) = effective_expected_revision {
            return Ok(reject(
                &topic_id,
                command_type,
                format!(
                    "memory entry `{final_slug}` revision conflict: expected {exp}, entry no longer exists"
                ),
            ));
        }
        let created = TopicMemoryEntry {
            id: TopicMemoryEntryId::generate(),
            topic_id: topic_id.clone(),
            slug: final_slug,
            kind: final_kind,
            summary: crate::topic_prompt::memory_summary(None, &final_content),
            injection_scope: candidate.injection_scope,
            content: final_content,
            status: TopicMemoryStatus::Active,
            locked: locked.unwrap_or(false),
            author: TopicMemoryAuthor::User,
            revision: 1,
            source_anchors: candidate.source_anchors.clone(),
            event_date: None,
            review_after: None,
            project_id: final_project_id,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        (created, TopicMemoryHistoryAction::Create)
    };

    let history = TopicMemoryHistoryRecord {
        id: TopicMemoryHistoryId::generate(),
        entry_id: entry.id.clone(),
        revision: entry.revision,
        topic_revision: new_topic_revision,
        action,
        snapshot: entry.clone(),
        author: TopicMemoryAuthor::User,
        created_at: now.clone(),
    };
    candidate.status = TopicMemoryCandidateStatus::Confirmed;
    candidate.updated_at = now.clone();
    topic.revision = new_topic_revision;
    topic.updated_at = now;

    Ok(CommandDecision::Commit(CommandCommit {
        command_id,
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type,
        events: vec![
            topic_event(
                &topic_id,
                OrchestrationEvent::TopicMemoryChanged {
                    topic_id: topic_id.clone(),
                    topic_revision: new_topic_revision,
                    entry,
                    history,
                },
            ),
            topic_event(
                &topic_id,
                OrchestrationEvent::TopicMemoryCandidateChanged {
                    topic_id: topic_id.clone(),
                    candidate,
                },
            ),
            topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic }),
        ],
        effects: Vec::new(),
        notifications: Vec::new(),
    }))
}

pub(crate) fn handle_discard_candidate(
    tx: &Transaction<'_>,
    command_id: CommandId,
    topic_id: TopicId,
    candidate_id: TopicMemoryCandidateId,
    fencing_origin: Option<&LinkOrigin>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let command_type = "topicMemoryCandidateDiscard".to_owned();
    if let Some(origin) = fencing_origin {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "fenced link origin ({}/{}) cannot discard topic memory candidates",
                origin.source_environment_id, origin.link_id
            ),
        ));
    }
    let Some(mut candidate) = ProjectionStore::get_topic_memory_candidate(tx, &candidate_id)? else {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory candidate {candidate_id} not found"),
        ));
    };
    if candidate.topic_id != topic_id {
        return Ok(reject(
            &topic_id,
            command_type,
            format!("memory candidate {candidate_id} does not belong to topic {topic_id}"),
        ));
    }
    if candidate.status != TopicMemoryCandidateStatus::Pending {
        return Ok(reject(
            &topic_id,
            command_type,
            format!(
                "memory candidate {candidate_id} is already {}",
                candidate.status.as_str()
            ),
        ));
    }
    candidate.status = TopicMemoryCandidateStatus::Discarded;
    candidate.updated_at = now;

    // Discarding never touches `topic_memory_entries` or bumps `topic.revision`.
    Ok(CommandDecision::Commit(CommandCommit {
        command_id,
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: topic_id.to_string(),
        command_type,
        events: vec![topic_event(
            &topic_id,
            OrchestrationEvent::TopicMemoryCandidateChanged {
                topic_id: topic_id.clone(),
                candidate,
            },
        )],
        effects: Vec::new(),
        notifications: Vec::new(),
    }))
}
