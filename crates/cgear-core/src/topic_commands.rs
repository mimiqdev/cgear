use std::collections::HashSet;
use std::path::Path;

use anyhow::Result;
use cgear_contracts::{
    Actor, AggregateKind, CreationSource, InteractionMode, IsoDateTime, LinkOrigin,
    OrchestrationCommand, OrchestrationEvent, ProjectKind, ProjectShell, RuntimeMode,
    ThreadContextPolicy, ThreadId, ThreadLineage, ThreadShell, ThreadStatus, TopicId,
    TopicMemoryAuthor,
    TopicMemoryEntry, TopicMemoryEntryId, TopicMemoryHistoryAction, TopicMemoryHistoryId,
    TopicMemoryHistoryRecord, TopicMemoryStatus, TopicProjectBinding, TopicShell, TopicStatus,
};
use rusqlite::Transaction;

use serde::{Deserialize, Serialize};
use crate::event_sink::{CommandCommit, CommandDecision, PendingEvent};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeadArchiveCascadeSnapshot {
    archived_at: IsoDateTime,
    archived_lead: bool,
    cascaded_worker_ids: Vec<ThreadId>,
}

fn cascade_archive_topic_threads(
    tx: &Transaction<'_>,
    topic: &TopicShell,
    now: &IsoDateTime,
) -> Result<Vec<PendingEvent>> {
    let mut events = Vec::new();
    let mut cascaded_worker_ids = Vec::new();
    let mut archived_lead = false;

    // Collect non-archived direct Worker threads and archive only idle ones;
    // running / waiting_approval / active-task Workers are skipped.
    let worker_ids: Vec<ThreadId> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM threads
             WHERE parent_thread_id = ?1
               AND id != ?1
               AND archived_at IS NULL",
        )?;
        stmt.query_map([topic.lead_thread_id.as_str()], |row| {
            Ok(ThreadId::new(row.get::<_, String>(0)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for wid in worker_ids {
        let Some(mut worker) = ProjectionStore::get_thread_shell(tx, &wid)? else {
            continue;
        };
        let is_active = worker.active_run_id.is_some()
            || matches!(
                worker.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            )
            || ProjectionStore::has_active_delegated_task_for_child_thread(tx, &wid)?;
        if is_active {
            continue;
        }
        worker.archived_at = Some(now.clone());
        worker.updated_at = now.clone();
        cascaded_worker_ids.push(wid.clone());
        events.push(PendingEvent {
            aggregate_kind: AggregateKind::Thread,
            stream_id: wid.to_string(),
            event: OrchestrationEvent::ThreadUpdated { thread: worker },
        });
    }

    if let Some(mut lead) = ProjectionStore::get_thread_shell(tx, &topic.lead_thread_id)?
        && lead.archived_at.is_none()
        && lead.active_run_id.is_none()
        && !matches!(
            lead.status,
            ThreadStatus::Running | ThreadStatus::WaitingApproval
        )
    {
        lead.archived_at = Some(now.clone());
        lead.updated_at = now.clone();
        archived_lead = true;
        events.push(PendingEvent {
            aggregate_kind: AggregateKind::Thread,
            stream_id: topic.lead_thread_id.to_string(),
            event: OrchestrationEvent::ThreadUpdated { thread: lead },
        });
    }

    let snapshot = LeadArchiveCascadeSnapshot {
        archived_at: now.clone(),
        archived_lead,
        cascaded_worker_ids,
    };
    let snapshot_json = serde_json::to_string(&snapshot)?;
    tx.execute(
        "UPDATE threads SET lead_status_cascade_json = ?1 WHERE id = ?2",
        rusqlite::params![snapshot_json, topic.lead_thread_id.as_str()],
    )?;
    crate::topic_asks::cancel_queued_asks_for_target_tx(tx, &topic.id, now, &mut events)?;
    Ok(events)
}

fn restore_cascaded_topic_threads(
    tx: &Transaction<'_>,
    topic: &TopicShell,
    now: &IsoDateTime,
) -> Result<Vec<PendingEvent>> {
    let mut events = Vec::new();
    let raw_json: Option<String> = tx
        .query_row(
            "SELECT lead_status_cascade_json FROM threads WHERE id = ?1",
            [topic.lead_thread_id.as_str()],
            |row| row.get(0),
        )
        .ok()
        .flatten();
    if let Some(json_str) = raw_json
        && let Ok(snapshot) = serde_json::from_str::<LeadArchiveCascadeSnapshot>(&json_str)
    {
        if snapshot.archived_lead
            && let Some(mut lead) = ProjectionStore::get_thread_shell(tx, &topic.lead_thread_id)?
            && lead.archived_at.as_ref() == Some(&snapshot.archived_at)
        {
            lead.archived_at = None;
            lead.updated_at = now.clone();
            events.push(PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: topic.lead_thread_id.to_string(),
                event: OrchestrationEvent::ThreadUpdated { thread: lead },
            });
        }
        for wid in snapshot.cascaded_worker_ids {
            if let Some(mut worker) = ProjectionStore::get_thread_shell(tx, &wid)?
                && worker.archived_at.as_ref() == Some(&snapshot.archived_at)
            {
                worker.archived_at = None;
                worker.updated_at = now.clone();
                events.push(PendingEvent {
                    aggregate_kind: AggregateKind::Thread,
                    stream_id: wid.to_string(),
                    event: OrchestrationEvent::ThreadUpdated { thread: worker },
                });
            }
        }
    }
    tx.execute(
        "UPDATE threads SET lead_status_cascade_json = NULL WHERE id = ?1",
        [topic.lead_thread_id.as_str()],
    )?;
    Ok(events)
}
use crate::projection::ProjectionStore;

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

pub(crate) fn build_topic_command(
    tx: &Transaction<'_>,
    command: OrchestrationCommand,
    fencing_origin: Option<&LinkOrigin>,
    topic_scratch_root: Option<&Path>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let command_type = command.command_type().to_owned();
    match command {
        OrchestrationCommand::TopicCreate {
            command_id,
            topic_id,
            slug,
            title,
            brief_md,
            lead_thread_id,
            scratch_project_id,
            provider_instance_id,
            model_selection,
            lead_mode,
            strict_enforcement,
            worker_runtime_ceiling,
            max_auto_turns_per_human_turn,
            projects,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot create topics",
                        origin.source_environment_id, origin.link_id
                    ),
                ));
            }
            let slug = slug.trim().to_owned();
            let title = title.trim().to_owned();
            if topic_id.as_str().trim().is_empty()
                || topic_id.as_str().contains('/')
                || topic_id.as_str().contains('\\')
                || topic_id.as_str().contains("..")
                || topic_id.as_str().contains('\0')
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "topic id must be a non-empty single path-safe identifier",
                ));
            }
            if slug.is_empty() {
                return Ok(reject(&topic_id, command_type, "topic slug cannot be empty"));
            }
            if title.is_empty() {
                return Ok(reject(&topic_id, command_type, "topic title cannot be empty"));
            }
            if ProjectionStore::get_topic_shell(tx, &topic_id)?.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic {topic_id} already exists"),
                ));
            }
            if ProjectionStore::get_topic_by_slug(tx, &slug)?.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic slug `{slug}` is already in use"),
                ));
            }
            if ProjectionStore::get_project_shell(tx, &scratch_project_id)?.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("scratch project {scratch_project_id} already exists"),
                ));
            }
            if ProjectionStore::get_thread_shell(tx, &lead_thread_id)?.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("lead thread {lead_thread_id} already exists"),
                ));
            }
            if provider_instance_id != model_selection.instance_id {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "lead provider instance '{}' does not match model selection instance '{}'",
                        provider_instance_id, model_selection.instance_id
                    ),
                ));
            }

            let mut seen_projects = HashSet::new();
            let mut primary_count = 0usize;
            let mut bindings = Vec::with_capacity(projects.len());
            for link in projects {
                if !seen_projects.insert(link.project_id.clone()) {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        format!("duplicate project binding {}", link.project_id),
                    ));
                }
                if link.is_primary {
                    primary_count += 1;
                }
                let Some(proj) = ProjectionStore::get_project_shell(tx, &link.project_id)? else {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        format!("project {} not found", link.project_id),
                    ));
                };
                if proj.project_kind != ProjectKind::User {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        format!("cannot bind topic_scratch project {} to topic", link.project_id),
                    ));
                }
                bindings.push(TopicProjectBinding {
                    topic_id: topic_id.clone(),
                    project_id: link.project_id,
                    is_primary: link.is_primary,
                    note: link.note,
                    added_at: now.clone(),
                });
            }
            if primary_count > 1 {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "a topic may have at most one primary project",
                ));
            }

            let scratch_base = topic_scratch_root
                .map(Path::to_path_buf)
                .unwrap_or_else(|| std::env::temp_dir().join("cgear-topic-scratch"));
            std::fs::create_dir_all(&scratch_base)?;
            let canonical_base =
                std::fs::canonicalize(&scratch_base).unwrap_or_else(|_| scratch_base.clone());
            // Server-owned UUID directory name guarantees physical exclusivity regardless of caller-supplied TopicId.
            let scratch_dir = canonical_base.join(format!("scratch-{}", uuid::Uuid::new_v4()));
            if scratch_dir.exists() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "allocated scratch directory already exists",
                ));
            }
            std::fs::create_dir(&scratch_dir)?;
            let canonical_scratch =
                std::fs::canonicalize(&scratch_dir).unwrap_or_else(|_| scratch_dir.clone());
            if !canonical_scratch.starts_with(&canonical_base) {
                let _ = std::fs::remove_dir(&scratch_dir);
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "allocated scratch directory escaped scratch root",
                ));
            }
            let scratch_root_str = canonical_scratch.to_string_lossy().into_owned();
            if ProjectionStore::has_user_project_overlapping_path(tx, &scratch_root_str)? {
                let _ = std::fs::remove_dir(&scratch_dir);
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "allocated scratch directory overlaps an existing user project workspace",
                ));
            }

            let scratch_project = ProjectShell {
                id: scratch_project_id.clone(),
                title: format!("Topic Scratch: {title}"),
                workspace_root: scratch_root_str,
                project_kind: ProjectKind::TopicScratch,
                default_model_selection: Some(model_selection.clone()),
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
            };

            let lead_thread = ThreadShell {
                id: lead_thread_id.clone(),
                project_id: scratch_project_id.clone(),
                title: format!("{title} — Lead"),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                provider_instance_id,
                model_selection: model_selection.clone(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                lineage: ThreadLineage::root(lead_thread_id.clone()),
                forked_from_thread_id: None,
                forked_from_run_id: None,
                status: ThreadStatus::Idle,
                active_activity: None,
                active_run_id: None,
                latest_run_id: None,
                active_provider_thread_id: None,
                pending_request_count: 0,
                item_count: 0,
                last_error: None,
                latest_message_preview: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
                pinned_at: None,
                settled_override: None,
                settled_at: None,
                unsettled_at: None,
                snoozed_until: None,
                last_visited_at: None,
                last_activity_at: None,
                unread_override: false,
                tags: Vec::new(),
                group: None,
                workspace: None,
                link_origin: None,
                handoff: None,
                goal: None,
                side_chat: false,
                queue_held: false,
                limit_recovery: None,
                issues: Vec::new(),
                pull_requests: Vec::new(),
                session_epoch: 1,
                attached_topic_id: None,
                context_policy: ThreadContextPolicy::Normal,
            };

            let topic = TopicShell {
                id: topic_id.clone(),
                slug,
                title,
                brief_md,
                brief_revision: 1,
                lead_thread_id,
                scratch_project_id,
                lead_mode,
                strict_enforcement,
                worker_runtime_ceiling: worker_runtime_ceiling.unwrap_or(RuntimeMode::FullAccess),
                automation_paused: false,
                automation_pause_reason: None,
                max_auto_turns_per_human_turn: max_auto_turns_per_human_turn.unwrap_or(15),
                default_model_selection: Some(model_selection),
                status: TopicStatus::Active,
                revision: 1,
                projects: bindings,
                created_at: now.clone(),
                updated_at: now,
                archived_at: None,
            };

            let scratch_id = scratch_project.id.clone();
            let lead_id = lead_thread.id.clone();
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![
                    PendingEvent {
                        aggregate_kind: AggregateKind::Project,
                        stream_id: scratch_id.to_string(),
                        event: OrchestrationEvent::ProjectUpserted {
                            project: scratch_project,
                        },
                    },
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: lead_id.to_string(),
                        event: OrchestrationEvent::ThreadCreated {
                            thread: lead_thread,
                        },
                    },
                    topic_event(&topic_id, OrchestrationEvent::TopicCreated { topic }),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicUpdate {
            command_id,
            topic_id,
            expected_revision,
            title,
            lead_mode,
            strict_enforcement,
            worker_runtime_ceiling,
            automation_paused,
            max_auto_turns_per_human_turn,
            default_model_selection,
            clear_default_model,
            status,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot update topics",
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
            if let Some(expected) = expected_revision
                && expected != topic.revision
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "topic revision conflict: expected {expected}, actual {}",
                        topic.revision
                    ),
                ));
            }
            if let Some(new_title) = title {
                let trimmed = new_title.trim();
                if trimmed.is_empty() {
                    return Ok(reject(&topic_id, command_type, "topic title cannot be empty"));
                }
                topic.title = trimmed.to_owned();
            }
            if let Some(mode) = lead_mode {
                topic.lead_mode = mode;
            }
            if let Some(strict) = strict_enforcement {
                topic.strict_enforcement = strict;
            }
            if let Some(ceiling) = worker_runtime_ceiling {
                topic.worker_runtime_ceiling = ceiling;
            }
            let was_paused = topic.automation_paused;
            if let Some(paused) = automation_paused
                && paused != topic.automation_paused
            {
                topic.automation_paused = paused;
                topic.automation_pause_reason =
                    paused.then_some(cgear_contracts::AutomationPauseReason::Manual);
            }
            if let Some(max_turns) = max_auto_turns_per_human_turn {
                topic.max_auto_turns_per_human_turn = max_turns;
            }
            if clear_default_model {
                topic.default_model_selection = None;
            } else if let Some(sel) = default_model_selection {
                topic.default_model_selection = Some(sel);
            }
            let was_archived = topic.status == TopicStatus::Archived;
            if let Some(new_status) = status {
                topic.status = new_status;
                if new_status == TopicStatus::Archived {
                    if topic.archived_at.is_none() {
                        topic.archived_at = Some(now.clone());
                    }
                } else {
                    topic.archived_at = None;
                }
            }
            topic.revision += 1;
            topic.updated_at = now.clone();
            let mut events = Vec::new();
            if !was_archived && topic.status == TopicStatus::Archived {
                events.extend(cascade_archive_topic_threads(tx, &topic, &now)?);
            } else if was_archived && topic.status == TopicStatus::Active {
                events.extend(restore_cascaded_topic_threads(tx, &topic, &now)?);
            }
            events.push(topic_event(
                &topic_id,
                OrchestrationEvent::TopicUpdated {
                    topic: topic.clone(),
                },
            ));
            // When resuming a paused Topic, reset the auto-turn budget counter and re-enqueue
            // delivery for any pending delegated completions that accumulated while paused.
            let mut effects = Vec::new();
            if was_paused && !topic.automation_paused && topic.status == TopicStatus::Active {
                let used_key = format!("topic_auto_turns_used:{}", topic.id);
                tx.execute(
                    "INSERT INTO environment_meta (key, value, updated_at)
                     VALUES (?1, '0', ?2)
                     ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = excluded.updated_at",
                    rusqlite::params![used_key, now.as_str()],
                )?;
                let pending_tasks: Vec<(String, String)> = {
                    let mut stmt = tx.prepare(
                        "SELECT nm.source_id, dt.parent_run_id
                         FROM notification_mailbox nm
                         JOIN delegated_tasks dt ON dt.task_id = nm.source_id
                         WHERE nm.thread_id = ?1
                           AND nm.source_kind = 'delegated_task'
                           AND nm.status = 'pending'
                           AND dt.parent_thread_id = ?1
                         ORDER BY nm.created_at ASC",
                    )?;
                    stmt.query_map([topic.lead_thread_id.as_str()], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                };
                for (task_id, parent_run_id) in pending_tasks {
                    let has_active_siblings: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM delegated_tasks
                         WHERE parent_thread_id = ?1
                           AND parent_run_id = ?2
                           AND task_id != ?3
                           AND work_state IN ('working', 'waiting_for_children')
                           AND status IN ('queued', 'running')",
                        rusqlite::params![topic.lead_thread_id.as_str(), parent_run_id.as_str(), task_id.as_str()],
                        |row| row.get(0),
                    )?;
                    let effect = cgear_contracts::OutboxEffect::DeliverDelegatedResult {
                        parent_thread_id: topic.lead_thread_id.clone(),
                        parent_run_id: cgear_contracts::RunId::new(parent_run_id),
                        task_id: cgear_contracts::DelegatedTaskId::new(task_id),
                    };
                    if has_active_siblings > 0 {
                        let base_dt = chrono::DateTime::parse_from_rfc3339(now.as_str())
                            .map(|dt| dt.with_timezone(&chrono::Utc))
                            .unwrap_or_else(|_| chrono::Utc::now());
                        let delayed = (base_dt
                            + chrono::Duration::seconds(
                                crate::wake_budget::TOPIC_COMPLETION_COALESCE_SECS,
                            ))
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                        effects.push(crate::event_sink::PendingEffect::with_available_at(
                            topic.lead_thread_id.clone(),
                            effect,
                            IsoDateTime::new(delayed),
                        ));
                    } else {
                        effects.push(crate::event_sink::PendingEffect::new(
                            topic.lead_thread_id.clone(),
                            effect,
                        ));
                    }
                }
                // Dispatch any cross-Topic asks queued while this Topic was paused.
                crate::topic_asks::enqueue_queued_asks_for_target_tx(
                    tx,
                    &topic,
                    &now,
                    &mut events,
                    &mut effects,
                )?;
            }
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicArchive {
            command_id,
            topic_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot archive topics",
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
            if topic.status == TopicStatus::Archived {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic {topic_id} is already archived"),
                ));
            }
            topic.status = TopicStatus::Archived;
            topic.archived_at = Some(now.clone());
            topic.revision += 1;
            topic.updated_at = now.clone();
            let mut events = cascade_archive_topic_threads(tx, &topic, &now)?;
            events.push(topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic }));
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events,
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicBriefUpdate {
            command_id,
            topic_id,
            brief_md,
            expected_brief_revision,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot update topic brief",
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
            if expected_brief_revision != topic.brief_revision {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "topic brief revision conflict: expected {expected_brief_revision}, actual {}",
                        topic.brief_revision
                    ),
                ));
            }
            topic.brief_md = brief_md;
            topic.brief_revision += 1;
            topic.revision += 1;
            topic.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic })],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicLinkProject {
            command_id,
            topic_id,
            project_id,
            is_primary,
            note,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot link projects to topics",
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
            let Some(project) = ProjectionStore::get_project_shell(tx, &project_id)? else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("project {project_id} not found"),
                ));
            };
            if project.project_kind != ProjectKind::User {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("cannot bind topic_scratch project {project_id} to topic"),
                ));
            }
            if is_primary {
                for existing in &mut topic.projects {
                    existing.is_primary = false;
                }
            }
            let binding = if let Some(existing) =
                topic.projects.iter_mut().find(|b| b.project_id == project_id)
            {
                existing.is_primary = is_primary;
                existing.note = note;
                existing.clone()
            } else {
                let created = TopicProjectBinding {
                    topic_id: topic_id.clone(),
                    project_id: project_id.clone(),
                    is_primary,
                    note,
                    added_at: now.clone(),
                };
                topic.projects.push(created.clone());
                created
            };
            topic.revision += 1;
            topic.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![topic_event(
                    &topic_id,
                    OrchestrationEvent::TopicProjectLinked { topic, binding },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicUnlinkProject {
            command_id,
            topic_id,
            project_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot unlink projects from topics",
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
            if !topic.projects.iter().any(|b| b.project_id == project_id) {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("project {project_id} is not linked to topic {topic_id}"),
                ));
            }
            if ProjectionStore::has_active_topic_workers_in_project(
                tx,
                &topic.lead_thread_id,
                &project_id,
            )? {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "cannot unlink project {project_id} while topic workers are active in it"
                    ),
                ));
            }
            topic.projects.retain(|b| b.project_id != project_id);
            topic.revision += 1;
            topic.updated_at = now;
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![topic_event(
                    &topic_id,
                    OrchestrationEvent::TopicProjectUnlinked { topic, project_id },
                )],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicMemoryUpsert {
            command_id,
            topic_id,
            slug,
            kind,
            content,
            author,
            locked,
            expected_revision,
            source_anchors,
            event_date,
            review_after,
            project_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot modify topic memory",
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
            let slug = slug.trim().to_owned();
            if slug.is_empty() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "memory entry slug cannot be empty",
                ));
            }
            if let Some(ref pid) = project_id
                && !topic.projects.iter().any(|binding| &binding.project_id == pid)
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("memory entry project {pid} is not bound to topic {topic_id}"),
                ));
            }

            let existing = ProjectionStore::get_topic_memory_entry_by_slug(tx, &topic_id, &slug)?;
            let new_topic_revision = topic.revision + 1;
            let (entry, action) = if let Some(existing) = existing {
                match expected_revision {
                    Some(exp) if exp == existing.revision => {}
                    Some(exp) => {
                        return Ok(reject(
                            &topic_id,
                            command_type,
                            format!(
                                "memory entry `{slug}` revision conflict: expected {exp}, actual {}",
                                existing.revision
                            ),
                        ));
                    }
                    None => {
                        return Ok(reject(
                            &topic_id,
                            command_type,
                            format!(
                                "memory entry `{slug}` already exists at revision {}; expectedRevision is required",
                                existing.revision
                            ),
                        ));
                    }
                }
                if existing.locked && author == TopicMemoryAuthor::Lead {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        format!("memory entry `{slug}` is locked and cannot be modified by lead"),
                    ));
                }
                if locked.is_some() && author == TopicMemoryAuthor::Lead {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        "lead cannot change the locked flag on memory entries",
                    ));
                }
                let updated = TopicMemoryEntry {
                    id: existing.id,
                    topic_id: topic_id.clone(),
                    slug,
                    kind,
                    content,
                    status: existing.status,
                    locked: locked.unwrap_or(existing.locked),
                    author,
                    revision: existing.revision + 1,
                    source_anchors,
                    event_date,
                    review_after,
                    project_id,
                    created_at: existing.created_at,
                    updated_at: now.clone(),
                };
                (updated, TopicMemoryHistoryAction::Update)
            } else {
                if expected_revision.is_some() {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        format!(
                            "memory entry `{slug}` does not exist; omit expectedRevision to create"
                        ),
                    ));
                }
                if locked == Some(true) && author == TopicMemoryAuthor::Lead {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        "lead cannot create a locked memory entry",
                    ));
                }
                let created = TopicMemoryEntry {
                    id: TopicMemoryEntryId::generate(),
                    topic_id: topic_id.clone(),
                    slug,
                    kind,
                    content,
                    status: TopicMemoryStatus::Active,
                    locked: locked.unwrap_or(false),
                    author,
                    revision: 1,
                    source_anchors,
                    event_date,
                    review_after,
                    project_id,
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
                author,
                created_at: now.clone(),
            };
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
                    topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic }),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicMemorySupersede {
            command_id,
            topic_id,
            entry_id,
            author,
            expected_revision,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot supersede topic memory",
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
            let Some(mut entry) = ProjectionStore::get_topic_memory_entry(tx, &entry_id)? else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("memory entry {entry_id} not found"),
                ));
            };
            if entry.topic_id != topic_id {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("memory entry {entry_id} does not belong to topic {topic_id}"),
                ));
            }
            if expected_revision != entry.revision {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{}` revision conflict: expected {expected_revision}, actual {}",
                        entry.slug, entry.revision
                    ),
                ));
            }
            if entry.locked && author == TopicMemoryAuthor::Lead {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{}` is locked and cannot be superseded by lead",
                        entry.slug
                    ),
                ));
            }
            let new_topic_revision = topic.revision + 1;
            entry.status = TopicMemoryStatus::Superseded;
            entry.author = author;
            entry.revision += 1;
            entry.updated_at = now.clone();
            let history = TopicMemoryHistoryRecord {
                id: TopicMemoryHistoryId::generate(),
                entry_id: entry.id.clone(),
                revision: entry.revision,
                topic_revision: new_topic_revision,
                action: TopicMemoryHistoryAction::Supersede,
                snapshot: entry.clone(),
                author,
                created_at: now.clone(),
            };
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
                    topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic }),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicMemoryRestore {
            command_id,
            topic_id,
            entry_id,
            author,
            expected_revision,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot restore topic memory",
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
            let Some(mut entry) = ProjectionStore::get_topic_memory_entry(tx, &entry_id)? else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("memory entry {entry_id} not found"),
                ));
            };
            if entry.topic_id != topic_id {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("memory entry {entry_id} does not belong to topic {topic_id}"),
                ));
            }
            if expected_revision != entry.revision {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{}` revision conflict: expected {expected_revision}, actual {}",
                        entry.slug, entry.revision
                    ),
                ));
            }
            if entry.locked && author == TopicMemoryAuthor::Lead {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "memory entry `{}` is locked and cannot be restored by lead",
                        entry.slug
                    ),
                ));
            }
            let new_topic_revision = topic.revision + 1;
            entry.status = TopicMemoryStatus::Active;
            entry.author = author;
            entry.revision += 1;
            entry.updated_at = now.clone();
            let history = TopicMemoryHistoryRecord {
                id: TopicMemoryHistoryId::generate(),
                entry_id: entry.id.clone(),
                revision: entry.revision,
                topic_revision: new_topic_revision,
                action: TopicMemoryHistoryAction::Restore,
                snapshot: entry.clone(),
                author,
                created_at: now.clone(),
            };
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
                    topic_event(&topic_id, OrchestrationEvent::TopicUpdated { topic }),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicAttachThread {
            command_id,
            topic_id,
            thread_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot attach threads to topics",
                        origin.source_environment_id, origin.link_id
                    ),
                ));
            }
            if ProjectionStore::get_topic_shell(tx, &topic_id)?.is_none() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic {topic_id} not found"),
                ));
            }
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("thread {thread_id} not found"),
                ));
            };
            if ProjectionStore::get_topic_by_lead_thread_id(tx, &thread_id)?.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("lead thread {thread_id} cannot be attached to another topic"),
                ));
            }
            if ProjectionStore::get_project_shell(tx, &thread.project_id)?
                .is_some_and(|p| p.project_kind == ProjectKind::TopicScratch)
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "thread {thread_id} lives in a private topic scratch workspace and cannot be attached to another topic"
                    ),
                ));
            }
            if let Some(task) =
                ProjectionStore::find_delegated_task_by_child_thread(tx, &thread_id)?
                && let Some(owner_topic) =
                    ProjectionStore::get_topic_by_lead_thread_id(tx, &task.parent_thread_id)?
                && owner_topic.id != topic_id
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "thread {thread_id} is a delegated worker of topic {} and cannot be attached to topic {topic_id}",
                        owner_topic.id
                    ),
                ));
            }
            thread.attached_topic_id = Some(topic_id.clone());
            thread.updated_at = now;
            let tid_str = thread.id.to_string();
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: tid_str,
                        event: OrchestrationEvent::ThreadUpdated {
                            thread: thread.clone(),
                        },
                    },
                    topic_event(
                        &topic_id,
                        OrchestrationEvent::TopicThreadAttachmentChanged {
                            topic_id: topic_id.clone(),
                            thread,
                        },
                    ),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicDetachThread {
            command_id,
            topic_id,
            thread_id,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot detach threads from topics",
                        origin.source_environment_id, origin.link_id
                    ),
                ));
            }
            if ProjectionStore::get_topic_shell(tx, &topic_id)?.is_none() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic {topic_id} not found"),
                ));
            }
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, &thread_id)? else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("thread {thread_id} not found"),
                ));
            };
            if thread.attached_topic_id.as_ref() != Some(&topic_id) {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("thread {thread_id} is not attached to topic {topic_id}"),
                ));
            }
            thread.attached_topic_id = None;
            thread.updated_at = now;
            let tid_str = thread.id.to_string();
            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events: vec![
                    PendingEvent {
                        aggregate_kind: AggregateKind::Thread,
                        stream_id: tid_str,
                        event: OrchestrationEvent::ThreadUpdated {
                            thread: thread.clone(),
                        },
                    },
                    topic_event(
                        &topic_id,
                        OrchestrationEvent::TopicThreadAttachmentChanged {
                            topic_id: topic_id.clone(),
                            thread,
                        },
                    ),
                ],
                effects: Vec::new(),
                notifications: Vec::new(),
            }))
        }
        OrchestrationCommand::TopicLeadRolloverSession {
            command_id,
            topic_id,
            model_selection,
            reason: _,
        } => {
            if let Some(origin) = fencing_origin {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!(
                        "fenced link origin ({}/{}) cannot roll over topic lead sessions",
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
            if topic.status == TopicStatus::Archived {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("cannot roll over archived topic {topic_id}"),
                ));
            }
            let Some(mut lead_thread) =
                ProjectionStore::get_thread_shell(tx, &topic.lead_thread_id)?
            else {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic lead thread {} not found", topic.lead_thread_id),
                ));
            };
            if lead_thread.archived_at.is_some() {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    format!("topic lead thread {} is archived", lead_thread.id),
                ));
            }
            let pending_reqs: i64 = tx.query_row(
                "SELECT COUNT(*) FROM runtime_requests
                 WHERE thread_id = ?1 AND status = 'pending'",
                [lead_thread.id.as_str()],
                |row| row.get(0),
            )?;
            if lead_thread.active_run_id.is_some()
                || matches!(
                    lead_thread.status,
                    ThreadStatus::Running | ThreadStatus::WaitingApproval
                )
                || lead_thread.pending_request_count > 0
                || pending_reqs > 0
            {
                return Ok(reject(
                    &topic_id,
                    command_type,
                    "cannot roll over Topic Lead session while Lead is running or awaiting approval",
                ));
            }

            let mut events = Vec::new();
            let mut effects = Vec::new();
            let new_epoch = lead_thread.session_epoch.saturating_add(1).max(2);

            if let Some(sel) = model_selection {
                if sel.instance_id.as_str().trim().is_empty() || sel.model.trim().is_empty() {
                    return Ok(reject(
                        &topic_id,
                        command_type,
                        "modelSelection must specify non-empty instanceId and model",
                    ));
                }
                lead_thread.provider_instance_id = sel.instance_id.clone();
                lead_thread.model_selection = sel.clone();
                topic.default_model_selection = Some(sel);
                topic.revision += 1;
                topic.updated_at = now.clone();
                events.push(topic_event(
                    &topic_id,
                    OrchestrationEvent::TopicUpdated { topic },
                ));
            }

            // Collect any active old-epoch provider sessions to stop asynchronously, AND
            // immediately mark all old-epoch sessions stopped in SQLite so a crash/restart
            // right after rollover can never resume an old-epoch native session.
            let old_active_sessions: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT session_id FROM provider_sessions
                     WHERE thread_id = ?1 AND session_epoch < ?2 AND status != 'stopped'",
                )?;
                stmt.query_map(
                    rusqlite::params![lead_thread.id.as_str(), new_epoch as i64],
                    |row| row.get::<_, String>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?
            };
            tx.execute(
                "UPDATE provider_sessions
                 SET status = 'stopped', closed_at = ?1, updated_at = ?1
                 WHERE thread_id = ?2 AND session_epoch < ?3 AND status != 'stopped'",
                rusqlite::params![now.as_str(), lead_thread.id.as_str(), new_epoch as i64],
            )?;
            for sid in old_active_sessions {
                effects.push(crate::event_sink::PendingEffect::new(
                    lead_thread.id.clone(),
                    cgear_contracts::OutboxEffect::ForceStopSession {
                        session_id: cgear_contracts::SessionId::new(sid),
                        thread_id: lead_thread.id.clone(),
                    },
                ));
            }

            lead_thread.session_epoch = new_epoch;
            lead_thread.active_provider_thread_id = None;
            lead_thread.updated_at = now;
            let lead_id_str = lead_thread.id.to_string();
            events.push(PendingEvent {
                aggregate_kind: AggregateKind::Thread,
                stream_id: lead_id_str,
                event: OrchestrationEvent::ThreadUpdated {
                    thread: lead_thread,
                },
            });

            Ok(CommandDecision::Commit(CommandCommit {
                command_id,
                aggregate_kind: AggregateKind::Topic,
                aggregate_id: topic_id.to_string(),
                command_type,
                events,
                effects,
                notifications: Vec::new(),
            }))
        }
        _ => unreachable!("build_topic_command only handles Topic* commands"),
    }
}
