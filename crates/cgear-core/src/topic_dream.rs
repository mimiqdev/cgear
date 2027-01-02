//! Topic memory maintenance. The model only sees a snapshot and returns a plan.
//! Claim and commit are short, separate transactions. No lock spans inference.
use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, bail, ensure};
use cgear_contracts::*;
use rusqlite::{Connection, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    Orchestrator, ProjectionStore,
    event_sink::{CommandCommit, CommandDecision, InternalWrite, PendingEvent},
    topic_commands::{build_topic_command, reject, topic_event},
};

fn updated(mut topic: TopicShell, now: IsoDateTime) -> PendingEvent {
    topic.revision += 1;
    topic.updated_at = now;
    topic_event(
        &topic.id.clone(),
        OrchestrationEvent::TopicUpdated { topic },
    )
}

fn commit(
    command_id: CommandId,
    id: &TopicId,
    name: &str,
    events: Vec<PendingEvent>,
) -> CommandDecision {
    CommandDecision::Commit(CommandCommit {
        command_id,
        aggregate_kind: AggregateKind::Topic,
        aggregate_id: id.to_string(),
        command_type: name.to_owned(),
        events,
        effects: vec![],
        notifications: vec![],
    })
}

pub(crate) fn queue(
    tx: &Transaction<'_>,
    command_id: CommandId,
    id: TopicId,
    origin: Option<&LinkOrigin>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let name = "topicDreamNow";
    let Some(mut topic) = ProjectionStore::get_topic_shell(tx, &id)? else {
        return Ok(reject(&id, name.into(), "Topic not found"));
    };
    if origin.is_some() || topic.status == TopicStatus::Archived {
        return Ok(reject(&id, name.into(), "Cannot consolidate this Topic"));
    }
    if matches!(
        topic.dream_state,
        Some(TopicDreamState::Queued | TopicDreamState::Running)
    ) {
        return Ok(reject(
            &id,
            name.into(),
            "Consolidation already in progress",
        ));
    }
    topic.dream_state = Some(TopicDreamState::Queued);
    Ok(commit(command_id, &id, name, vec![updated(topic, now)]))
}

fn promotable(entry: &TopicMemoryEntry) -> bool {
    entry.status == TopicMemoryStatus::Active
        && !entry.locked
        && entry.kind == TopicMemoryKind::Constraint
        && entry.injection_scope == TopicMemoryInjectionScope::OnDemand
}

fn promote(command_id: CommandId, entry: TopicMemoryEntry) -> OrchestrationCommand {
    OrchestrationCommand::TopicMemoryUpsert {
        command_id,
        topic_id: entry.topic_id,
        slug: entry.slug,
        kind: entry.kind,
        content: entry.content,
        summary: Some(entry.summary),
        injection_scope: Some(TopicMemoryInjectionScope::Always),
        author: TopicMemoryAuthor::User,
        locked: Some(true),
        expected_revision: Some(entry.revision),
        source_anchors: entry.source_anchors,
        event_date: entry.event_date,
        review_after: entry.review_after,
        project_id: entry.project_id,
    }
}

pub(crate) fn review(
    tx: &Transaction<'_>,
    command_id: CommandId,
    id: TopicId,
    entry_id: TopicMemoryEntryId,
    revision: u64,
    accept: bool,
    origin: Option<&LinkOrigin>,
    now: IsoDateTime,
) -> Result<CommandDecision> {
    let name = "topicMemoryPromotionReview";
    let stale = || {
        reject(
            &id,
            name.into(),
            "No matching pending promotion for this revision",
        )
    };
    let Some(entry) = ProjectionStore::get_topic_memory_entry(tx, &entry_id)? else {
        return Ok(stale());
    };
    let pending: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM topic_memory_promotions
          WHERE entry_id=?1 AND revision=?2 AND NOT dismissed)",
        params![entry_id.as_str(), revision],
        |r| r.get(0),
    )?;
    if origin.is_some()
        || entry.topic_id != id
        || entry.revision != revision
        || !promotable(&entry)
        || !pending
    {
        return Ok(stale());
    }
    if accept {
        let mut decision = build_topic_command(
            tx,
            promote(command_id, entry),
            None,
            RuntimeMode::ApprovalRequired,
            None,
            now,
        )?;
        if let CommandDecision::Commit(write) = &mut decision {
            write.command_type = name.into();
        }
        return Ok(decision);
    }
    tx.execute(
        "UPDATE topic_memory_promotions SET dismissed=1 WHERE entry_id=?1",
        [entry_id.as_str()],
    )?;
    let topic = ProjectionStore::get_topic_shell(tx, &id)?.context("missing promotion topic")?;
    Ok(commit(command_id, &id, name, vec![updated(topic, now)]))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    #[serde(flatten)]
    anchor: TopicMemorySourceAnchor,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<String>,
}

pub struct Repository {
    pub host: String,
    pub slug: String,
}

#[derive(Serialize)]
struct ClosedLink {
    host: String,
    repository: String,
    number: u64,
    url: String,
}

impl ClosedLink {
    fn matches(&self, token: &str, project_repo: Option<&Repository>) -> bool {
        if token == self.url {
            return true;
        }
        let Some((repo, number)) = token.rsplit_once('#') else {
            return false;
        };
        if number.parse::<u64>().ok() != Some(self.number) {
            return false;
        }
        match project_repo {
            Some(project) if !project.host.eq_ignore_ascii_case(&self.host) => false,
            _ if !repo.is_empty() => repo.eq_ignore_ascii_case(&self.repository),
            Some(project) => project.slug.eq_ignore_ascii_case(&self.repository),
            None => false,
        }
    }
}

/// Private fields bind a completion to the exact snapshot that was claimed.
pub struct Dream {
    topic: TopicShell,
    ordinal: u64,
    settlements: Vec<(String, String)>,
    sources: Vec<Source>,
    entries: Vec<TopicMemoryEntry>,
    closed: Vec<ClosedLink>,
    uses: std::collections::BTreeMap<TopicMemoryEntryId, u64>,
}

impl Dream {
    pub fn input(&self) -> Result<String> {
        let snapshot = json!({
            "today": &self.topic.updated_at.as_str()[..10],
            "sources": self.sources,
            "memory": self.entries,
            "closed": self.closed,
            "injectionsById": self.uses,
        });
        let input = serde_json::to_string(&snapshot)?;
        ensure!(
            input.len() <= 256 * 1024,
            "Topic snapshot exceeds consolidation budget"
        );
        Ok(input)
    }
}

pub fn candidates(orch: &Orchestrator, automatic: bool) -> Result<Vec<TopicId>> {
    orch.with_read_connection(|conn| {
        let mut stmt = conn.prepare_cached(
            if automatic {
                "SELECT id FROM topics WHERE status='active' AND auto_dream_enabled AND NOT automation_paused
                 AND (dream_state IS NULL OR (dream_state='failed' AND julianday(updated_at)<=julianday('now')-1.0/24))
                 AND julianday(coalesce(last_dream_at,created_at))<=julianday('now')-1
                 ORDER BY updated_at"
            } else {
                "SELECT id FROM topics WHERE dream_state='queued' ORDER BY updated_at"
            })?;
        Ok(stmt.query_map([], |r| Ok(TopicId::new(r.get::<_,String>(0)?)))?.collect::<rusqlite::Result<_>>()?)
    })
}

fn idle(conn: &Connection, topic: &TopicShell) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT status='idle' AND active_run_id IS NULL AND pending_request_count=0 AND archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM delegated_tasks WHERE parent_thread_id=?1 AND status IN ('running','queued'))
         AND NOT EXISTS (SELECT 1 FROM threads WHERE (root_thread_id=?1 OR attached_topic_id=?2)
                         AND (active_run_id IS NOT NULL OR status IN ('running','waiting_approval')))
         FROM threads WHERE id=?1",
        params![topic.lead_thread_id.as_str(),topic.id.as_str()],|r| r.get(0))?)
}

fn snapshot(
    tx: &Transaction<'_>,
    mut topic: TopicShell,
    now: &IsoDateTime,
) -> Result<Option<Dream>> {
    let manual = topic.dream_state == Some(TopicDreamState::Queued);
    let lead = topic.lead_thread_id.as_str();
    if !manual {
        let since = topic.last_dream_at.as_ref().unwrap_or(&topic.created_at);
        if topic.dream_state == Some(TopicDreamState::Running)
            || !topic.auto_dream_enabled
            || topic.automation_paused
            || topic.status != TopicStatus::Active
            || chrono::DateTime::parse_from_rfc3339(now.as_str())?
                - chrono::DateTime::parse_from_rfc3339(since.as_str())?
                < chrono::Duration::hours(24)
            || !idle(tx, &topic)?
        {
            return Ok(None);
        }
    }

    let mut sources = Vec::new();
    let mut ordinal = topic.last_dream_run_ordinal;
    let mut turns = tx.prepare_cached(
        "SELECT r.ordinal,i.id,i.created_at,substr(i.payload_json->>'text',1,1500)
         FROM runs r JOIN turn_items i ON i.run_id=r.id AND i.thread_id=r.thread_id
         WHERE r.thread_id=?1 AND r.ordinal>?2 AND r.created_by='user'
           AND i.item_type='user_message' AND i.payload_json->>'createdBy'='user'
         GROUP BY r.ordinal ORDER BY r.ordinal LIMIT 32",
    )?;
    let mut rows = turns.query(params![lead, ordinal])?;
    while let Some(row) = rows.next()? {
        ordinal = row.get(0)?;
        sources.push(Source {
            anchor: TopicMemorySourceAnchor {
                thread_id: topic.lead_thread_id.clone(),
                message_id: Some(row.get(1)?),
                sent_at: IsoDateTime::new(row.get::<_, String>(2)?),
                time_zone: None,
            },
            text: row.get(3)?,
            outcome: None,
        });
    }
    if sources.len() < 32 {
        ordinal = tx.query_row(
            "SELECT max(?2,coalesce(max(ordinal),0)) FROM runs WHERE thread_id=?1",
            params![lead, ordinal],
            |r| r.get(0),
        )?;
    }
    let humans = sources.len();
    let mut settlements = vec![];
    let mut workers = tx.prepare_cached(
        "SELECT d.task_id,d.child_thread_id,d.completed_at,d.status,substr(d.title || ' ' || coalesce(d.summary,''),1,1200)
         FROM delegated_tasks d LEFT JOIN topic_dream_settlements s ON s.task_id=d.task_id AND s.completed_at=d.completed_at
         WHERE d.parent_thread_id=?1 AND d.completed_at IS NOT NULL AND s.task_id IS NULL
           AND d.status NOT IN ('queued','running') ORDER BY d.completed_at,d.task_id LIMIT 24")?;
    let mut rows = workers.query([lead])?;
    while let Some(row) = rows.next()? {
        let completed: String = row.get(2)?;
        settlements.push((row.get(0)?, completed.clone()));
        sources.push(Source {
            anchor: TopicMemorySourceAnchor {
                thread_id: ThreadId::new(row.get::<_, String>(1)?),
                message_id: None,
                sent_at: IsoDateTime::new(completed),
                time_zone: None,
            },
            text: row.get(4)?,
            outcome: Some(row.get(3)?),
        });
    }
    if !manual && humans < 10 && settlements.len() < 5 {
        return Ok(None);
    }

    let closed = tx.prepare_cached(
        "WITH members AS (SELECT id FROM threads WHERE root_thread_id=?1 OR attached_topic_id=?2)
         SELECT host, repository, number, url FROM thread_issues
         WHERE state='closed' AND thread_id IN members
         UNION SELECT host, repository, number, url FROM thread_pull_requests
         WHERE snapshot_json->>'$.pullRequest.state' IN ('closed','merged')
           AND thread_id IN members LIMIT 100")?
        .query_map(params![lead, topic.id.as_str()], |row| Ok(ClosedLink {
            host: row.get(0)?,
            repository: row.get(1)?,
            number: row.get(2)?,
            url: row.get(3)?,
        }))?.collect::<rusqlite::Result<_>>()?;
    let uses = ProjectionStore::memory_injection_counts(tx, &topic.lead_thread_id)?;
    let entries = ProjectionStore::list_topic_memory_entries(tx, &topic.id, false)?;
    topic.dream_state = Some(TopicDreamState::Running);
    topic.updated_at = now.clone();
    Ok(Some(Dream {
        topic,
        ordinal,
        settlements,
        sources,
        entries,
        closed,
        uses,
    }))
}

/// Recheck both gates under the same writer transaction as the single-flight claim.
pub fn claim(orch: &Orchestrator, id: &TopicId) -> Result<Option<Dream>> {
    let mut job = None;
    orch.event_sink().write_internal_with(|tx| {
        let mut write = InternalWrite::default();
        if let Some(topic) = ProjectionStore::get_topic_shell(tx, id)? {
            let now = IsoDateTime::now();
            if topic.status == TopicStatus::Archived
                && topic.dream_state == Some(TopicDreamState::Queued)
            {
                write.events.push(failed(topic));
            } else if let Some(dream) = snapshot(tx, topic, &now)? {
                write.events.push(updated(dream.topic.clone(), now));
                job = Some(dream);
            }
        }
        Ok(write)
    })?;
    Ok(job)
}

fn failed(mut topic: TopicShell) -> PendingEvent {
    topic.dream_state = Some(TopicDreamState::Failed);
    updated(topic, IsoDateTime::now())
}

/// On startup the server owns the exclusive data-dir lock, so all running jobs were interrupted.
pub fn mark_failed(orch: &Orchestrator, id: Option<&TopicId>) -> Result<()> {
    orch.event_sink().write_internal_with(|tx| {
        let ids = tx
            .prepare("SELECT id FROM topics WHERE dream_state='running' AND (?1 IS NULL OR id=?1)")?
            .query_map([id.map(TopicId::as_str)], |r| {
                Ok(TopicId::new(r.get::<_, String>(0)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut write = InternalWrite::default();
        for id in ids {
            write.events.push(failed(
                ProjectionStore::get_topic_shell(tx, &id)?.context("missing running topic")?,
            ));
        }
        Ok(write)
    })?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    extract: Vec<Edit>,
    consolidate: Vec<Edit>,
    prune: Vec<String>,
    promote: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    slug: String,
    kind: TopicMemoryKind,
    content: String,
    summary: String,
    sources: Vec<usize>,
    #[serde(default)]
    merge: Vec<String>,
}

impl Dream {
    fn entry(&self, slug: &str) -> Option<&TopicMemoryEntry> {
        self.entries.iter().find(|e| e.slug == slug)
    }

    fn project_for(&self, entry: &TopicMemoryEntry) -> Option<&ProjectId> {
        match (&entry.project_id, self.topic.projects.as_slice()) {
            (Some(id), bindings) => bindings
                .iter()
                .find(|b| b.project_id == *id)
                .map(|b| &b.project_id),
            (None, [only]) => Some(&only.project_id),
            _ => None,
        }
    }

    fn commands(
        &self,
        plan: Plan,
        repositories: &HashMap<&ProjectId, Repository>,
    ) -> Result<(Vec<OrchestrationCommand>, Vec<&TopicMemoryEntry>)> {
        let mut commands = vec![];
        let mut changed = HashSet::new();
        let mut retire = vec![];
        for edit in plan.extract.into_iter().chain(plan.consolidate) {
            let old = self.entry(&edit.slug);
            if old.is_some_and(|e| e.locked) {
                continue;
            }
            ensure!(
                !edit.slug.trim().is_empty()
                    && edit.slug.trim() == edit.slug
                    && !edit.summary.trim().is_empty()
                    && !edit.content.trim().is_empty(),
                "Invalid memory edit"
            );
            ensure!(changed.insert(edit.slug.clone()), "Duplicate memory edit");
            let mut anchors = old.map(|e| e.source_anchors.clone()).unwrap_or_default();
            for index in edit.sources {
                let source = self.sources.get(index).context("Unknown source index")?;
                if !anchors.contains(&source.anchor) {
                    anchors.push(source.anchor.clone());
                }
            }
            ensure!(
                old.is_some() || !anchors.is_empty(),
                "New memory needs evidence"
            );
            for slug in edit.merge {
                let other = self.entry(&slug).context("Unknown merge source")?;
                if other.locked {
                    continue;
                }
                ensure!(
                    other.project_id.as_ref() == old.and_then(|e| e.project_id.as_ref())
                        && other.injection_scope
                            == old.map(|e| e.injection_scope).unwrap_or_default(),
                    "Cannot merge across projects or injection scopes"
                );
                for anchor in &other.source_anchors {
                    if !anchors.contains(anchor) {
                        anchors.push(anchor.clone());
                    }
                }
                retire.push(other);
            }
            commands.push(OrchestrationCommand::TopicMemoryUpsert {
                command_id: CommandId::generate(),
                topic_id: self.topic.id.clone(),
                slug: edit.slug,
                kind: edit.kind,
                content: edit.content,
                summary: Some(edit.summary),
                injection_scope: None,
                author: TopicMemoryAuthor::Lead,
                locked: None,
                expected_revision: old.map(|e| e.revision),
                event_date: old.and_then(|e| e.event_date.clone()).or_else(|| {
                    anchors
                        .first()
                        .map(|a| a.sent_at.as_str().chars().take(10).collect())
                }),
                source_anchors: anchors,
                review_after: old.and_then(|e| e.review_after.clone()),
                project_id: old.and_then(|e| e.project_id.clone()),
            });
        }

        let now = chrono::Utc::now();
        for slug in plan.prune {
            let entry = self.entry(&slug).context("Unknown prune target")?;
            if entry.locked {
                continue;
            }
            let expired = entry
                .review_after
                .as_deref()
                .is_some_and(|date| crate::topic_prompt::needs_review(date, now));
            let project_repo = self.project_for(entry).and_then(|id| repositories.get(id));
            let closed = entry
                .content
                .split(|c: char| c.is_whitespace() || "()[]{}<>,;`".contains(c))
                .map(|token| token.trim_end_matches('.'))
                .any(|token| {
                    self.closed
                        .iter()
                        .any(|link| link.matches(token, project_repo))
                });
            if expired || closed {
                retire.push(entry);
            }
        }
        for entry in retire {
            ensure!(
                changed.insert(entry.slug.clone()),
                "Conflicting memory operations"
            );
            commands.push(OrchestrationCommand::TopicMemorySupersede {
                command_id: CommandId::generate(),
                topic_id: self.topic.id.clone(),
                entry_id: entry.id.clone(),
                author: TopicMemoryAuthor::Lead,
                expected_revision: entry.revision,
            });
        }
        let suggestions = plan
            .promote
            .iter()
            .filter_map(|slug| self.entry(slug))
            .filter(|e| {
                promotable(e)
                    && !changed.contains(&e.slug)
                    && self.uses.get(&e.id).copied().unwrap_or(0) >= 2
            })
            .collect();
        Ok((commands, suggestions))
    }
}

/// Plan distinct entry writes against the same Topic revision. Only the final
/// TopicUpdated event is emitted, alongside all individual history snapshots.
pub fn complete(
    orch: &Orchestrator,
    dream: Dream,
    output: &str,
    detect_repo: impl Fn(&str) -> Option<Repository>,
) -> Result<()> {
    let plan: Plan = serde_json::from_str(output)?;
    // A member thread may link to any repository. Resolve the remote of each
    // relevant project once, before the write transaction and outside the model.
    let mut repositories = HashMap::new();
    if !dream.closed.is_empty() {
        let projects: HashSet<_> = plan
            .prune
            .iter()
            .filter_map(|slug| dream.entry(slug))
            .filter(|entry| !entry.locked && entry.content.contains('#'))
            .filter_map(|entry| dream.project_for(entry))
            .collect();
        for id in projects {
            if let Some(project) = orch.get_project_shell(id)?
                && let Some(remote) = detect_repo(&project.workspace_root)
            {
                repositories.insert(id, remote);
            }
        }
    }
    let (commands, suggestions) = dream.commands(plan, &repositories)?;
    let id = &dream.topic.id;
    orch.event_sink().write_internal_with(|tx| {
        let mut topic = ProjectionStore::get_topic_shell(tx, id)?.context("Missing Topic")?;
        ensure!(
            topic.dream_state == Some(TopicDreamState::Running)
                && topic.revision == dream.topic.revision + 1,
            "Topic changed during consolidation"
        );
        let now = IsoDateTime::now();
        let mut write = InternalWrite::default();
        for command in commands {
            match build_topic_command(tx, command, None, RuntimeMode::ApprovalRequired, None, now.clone())? {
                CommandDecision::Commit(commit) => write.events.extend(commit.events.into_iter()
                    .filter(|e| matches!(e.event, OrchestrationEvent::TopicMemoryChanged { .. }))),
                CommandDecision::Reject { error, .. } => bail!("{error}"),
                CommandDecision::ReturnExisting { .. } => unreachable!(),
            }
        }
        for entry in suggestions {
            tx.execute("INSERT INTO topic_memory_promotions(entry_id,revision) VALUES(?1,?2)
                        ON CONFLICT(entry_id) DO UPDATE SET revision=excluded.revision,dismissed=0
                        WHERE revision!=excluded.revision",params![entry.id.as_str(), entry.revision])?;
        }
        for (task, at) in &dream.settlements {
            tx.execute("INSERT OR REPLACE INTO topic_dream_settlements(task_id,completed_at)
                        SELECT task_id,completed_at FROM delegated_tasks WHERE task_id=?1 AND completed_at=?2", params![task, at])?;
        }
        topic.last_dream_run_ordinal = dream.ordinal;
        topic.last_dream_at = Some(now.clone());
        topic.dream_state = None;
        write.events.push(updated(topic, now));
        Ok(write)
    })?;
    Ok(())
}
