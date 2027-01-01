//! Topic-scoped single-winner comparisons. Each entry is an ordinary delegated task.
use super::*;
use crate::projection::enum_to_str;
use cgear_contracts::{CandidateGroup, CandidateGroupStatus, CandidatePromotionPolicy};

mod promote;
pub use promote::PromotionActor;
mod read;
mod verify;

pub struct CandidateSpec {
    pub task: String,
    pub title: String,
    pub role: Option<String>,
    pub model_selection: ModelSelection,
}

pub struct DelegateCandidates {
    pub project_id: Option<ProjectId>,
    pub from_snapshot: Option<WorkspaceSnapshotRef>,
    pub promotion_policy: CandidatePromotionPolicy,
    pub verify_command: Option<String>,
    pub candidates: Vec<CandidateSpec>,
}

fn require_v2(conn: &Connection) -> Result<cgear_contracts::ServerSettings> {
    let settings = SettingsStore::get_server_settings(conn)?;
    anyhow::ensure!(
        settings.orchestrator_mode == OrchestratorMode::V2,
        "Arena requires Orchestrator v2 with LayerFS enabled in Settings"
    );
    Ok(settings)
}

impl Orchestrator {
    pub async fn delegate_candidates(
        &self,
        lead: &ThreadId,
        run: &RunId,
        mut request: DelegateCandidates,
    ) -> Result<CandidateGroup> {
        let (topic, project, source, ceiling) = self.with_read_transaction(|conn| {
            require_v2(conn)?;
            anyhow::ensure!(
                (2..=6).contains(&request.candidates.len()),
                "Expected 2–6 candidates"
            );
            anyhow::ensure!(
                request.candidates.iter().all(|c| !c.task.trim().is_empty()),
                "Each candidate requires a task"
            );
            let topic = ProjectionStore::get_topic_by_lead_thread_id(conn, lead)?
                .context("Arena requires a Topic Lead")?;
            let parent =
                ProjectionStore::get_thread_shell(conn, lead)?.context("Lead not found")?;
            let grant = ProjectionStore::get_run(conn, run)?
                .filter(|r| r.thread_id == *lead)
                .and_then(|r| r.delegation_grant)
                .context("Topic Lead run has no delegation grant")?;
            let ceiling = renarrow_grant_ceiling_in_tx(
                conn,
                &grant,
                self.config.host_max_runtime_mode,
                topic.worker_runtime_ceiling,
                None,
            )?;
            anyhow::ensure!(
                request.verify_command.is_none() || ceiling == RuntimeMode::FullAccess,
                "verifyCommand requires a full-access Worker grant"
            );

            let project_id = resolve_topic_delegation_project(&topic, request.project_id.as_ref())
                .map_err(anyhow::Error::msg)?;
            let project = ProjectionStore::get_project_shell(conn, &project_id)?
                .context("Project not found")?;
            let source = if let Some(snapshot) = request.from_snapshot.as_mut() {
                let (binding, commit, _) = resolve_from_snapshot_fork(
                    conn,
                    &parent,
                    Some(&topic),
                    lead,
                    snapshot,
                    &project_id,
                )
                .map_err(anyhow::Error::msg)?;
                snapshot.layerfs_commit_id = commit.clone();
                Some((binding, commit.unwrap()))
            } else if let Some(ws) = parent
                .workspace
                .as_ref()
                .filter(|ws| ws.backend == WorkspaceBackendKind::Layerfs)
                && ProjectionStore::resolve_effective_project(conn, &parent)?
                    .is_some_and(|p| p.id == project_id)
            {
                let meta = ws.layerfs.as_ref().context("No LayerFS metadata")?;
                Some((
                    ws.clone(),
                    meta.last_commit_id
                        .clone()
                        .or_else(|| meta.base_layerfs_commit.clone())
                        .context("No LayerFS base commit")?,
                ))
            } else {
                None
            };
            Ok((topic, project, source, ceiling))
        })?;
        let backend = self
            .workspace_backend()
            .context("LayerFS backend unavailable")?;
        let group_id = format!("arena_{}", Uuid::new_v4());
        let mut prepared = Vec::new();
        let base = prepare_candidates(
            backend.as_ref(),
            &project.workspace_root,
            &topic.id,
            source,
            request.candidates.len(),
            &mut prepared,
        )
        .await;

        // Publish no runnable tasks until every fork and every ordinary delegation
        // has succeeded. On rejection the event sink rolls back the entire group.
        let mut setups = Vec::new();
        let result = match base {
            Err(error) => Err(error),
            Ok(base) => {
                let _guard = self.command_lock.global().await;
                self.sink.write_internal_with(|tx| {
                    require_v2(tx)?;
                    let current = ProjectionStore::get_topic_by_lead_thread_id(tx, lead)?
                        .context("Topic Lead no longer available")?;
                    let bound = ProjectionStore::get_project_shell(tx, &project.id)?;
                    anyhow::ensure!(current.id == topic.id && bound.is_some_and(|p| p.workspace_root == project.workspace_root),
                        "Arena project changed");
                    tx.execute(
                        "INSERT INTO candidate_groups(group_id, topic_id, base_layerfs_commit_id,
                         promotion_policy, verify_command, created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                        params![group_id, topic.id.as_str(), base, enum_to_str(&request.promotion_policy)?,
                            request.verify_command, IsoDateTime::now().as_str()],
                    )?;
                    let mut write = InternalWrite::default();
                    for (position, (candidate, (thread, ws))) in request.candidates.into_iter().zip(&prepared).enumerate() {
                        let task_id = DelegatedTaskId::generate();
                        let command = candidate.command(
                            task_id.clone(), lead, run, thread, &project.id, request.from_snapshot.clone(), ceiling,
                        );
                        let commit = match plan_command(
                            tx, command, ceiling, None, Some(ws.clone()), &mut vec![], None, None,
                            None, self.session_active_check().as_deref(), None, &mut None,
                        )? {
                            CommandDecision::Commit(c) => c,
                            CommandDecision::Reject { error, .. } => anyhow::bail!(error),
                            CommandDecision::ReturnExisting { .. } => unreachable!("new candidate"),
                        };
                        if request.verify_command.is_some() {
                            let full = commit.events.iter().any(|e| matches!(&e.event,
                                OrchestrationEvent::RunUpdated { run } if run.runtime_mode == RuntimeMode::FullAccess));
                            anyhow::ensure!(full, "verifyCommand requires a full-access Worker grant");
                        }
                        if let Some(owner) = register_worktree_setup(tx, &commit, ceiling)? {
                            setups.push(owner);
                        }
                        tx.execute(
                            "INSERT INTO candidate_group_entries(group_id, position, task_id, workspace_handle)
                             VALUES(?1,?2,?3,?4)",
                            params![group_id, position, task_id.as_str(), ws.layerfs.as_ref().unwrap().workspace_handle],
                        )?;
                        write.events.extend(commit.events);
                        write.effects.extend(commit.effects);
                        write.notifications.extend(commit.notifications);
                    }
                    Ok(write)
                })
            }
        };
        if let Err(error) = result {
            for (_, ws) in prepared.into_iter().rev() {
                self.cleanup_unused_prepared_workspace(&ws).await;
            }
            return Err(error);
        }
        for owner in setups {
            self.start_worktree_setup(owner);
        }
        self.with_read_transaction(|conn| ProjectionStore::candidate_group(conn, &group_id))
    }
}

async fn prepare_candidates(
    backend: &dyn WorkspaceBackend,
    root: &str,
    topic: &TopicId,
    mut source: Option<(WorkspaceBinding, String)>,
    count: usize,
    prepared: &mut Vec<(ThreadId, WorkspaceBinding)>,
) -> Result<String> {
    let topic = crate::projection::sanitize_layerfs_caller_segment(topic.as_str());
    let kind = WorkspaceBackendKind::Layerfs;
    for _ in 0..count {
        let id = ThreadId::generate();
        let ws = if let Some((binding, base)) = &source {
            let caller = format!("topic:{topic}:worker:{id}");
            backend
                .prepare_child_from_parent_for(kind, binding, &id, Some(base), &caller, None)
                .await?
        } else {
            backend
                .prepare_worktree_for(kind, root, &id, None, None)
                .await?
        };
        prepared.push((id, ws));
        let ws = &prepared.last().unwrap().1;
        let base = ws
            .layerfs
            .as_ref()
            .and_then(|m| m.base_layerfs_commit.as_ref())
            .context("LayerFS base commit unavailable")?;
        if let Some((_, expected)) = &source {
            anyhow::ensure!(
                expected == base,
                "Candidate fork differs from the pinned base"
            );
        } else {
            // A scratch Lead has no LayerFS binding. Pin the first prepared checkout
            // before starting any Worker, so later siblings cannot observe host drift.
            source = Some((ws.clone(), base.clone()));
        }
    }
    Ok(source.unwrap().1)
}

impl CandidateSpec {
    fn command(
        self,
        task_id: DelegatedTaskId,
        lead: &ThreadId,
        run: &RunId,
        thread: &ThreadId,
        project: &ProjectId,
        from_snapshot: Option<WorkspaceSnapshotRef>,
        runtime_mode: RuntimeMode,
    ) -> OrchestrationCommand {
        OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id,
            parent_thread_id: lead.clone(),
            parent_run_id: run.clone(),
            child_thread_id: thread.clone(),
            child_run_id: RunId::generate(),
            task: self.task,
            title: self.title,
            role: self.role,
            model_selection: self.model_selection,
            runtime_mode,
            interaction_mode: InteractionMode::Default,
            client_request_id: None,
            isolation: Some(WorkspaceMode::Worktree),
            workspace_backend: Some(WorkspaceBackendKind::Layerfs),
            wake_policy: DelegatedWakePolicy::OnComplete,
            target_project_id: Some(project.clone()),
            target_thread_id: None,
            context_policy: None,
            preset: None,
            acceptance: None,
            reviews_task_id: None,
            from_snapshot,
        }
    }
}
