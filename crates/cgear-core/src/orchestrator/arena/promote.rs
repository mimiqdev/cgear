use super::*;

pub enum PromotionActor<'a> {
    Human,
    Lead(&'a ThreadId),
}

fn choose_winner(
    tx: &Transaction<'_>,
    id: &str,
    winner: &DelegatedTaskId,
    actor: PromotionActor<'_>,
) -> Result<CandidateGroup> {
    let group = ProjectionStore::candidate_group(tx, id)?;
    if let PromotionActor::Lead(lead) = actor {
        let topic =
            ProjectionStore::get_topic_shell(tx, &group.topic_id)?.context("Topic not found")?;
        anyhow::ensure!(
            topic.lead_thread_id == *lead,
            "Only this Topic's Lead can promote candidates"
        );
        anyhow::ensure!(
            group.promotion_policy == CandidatePromotionPolicy::Lead,
            "Manual promotion required. Recommend a winner and ask the user to click Promote Winner in Topic Overview."
        );
    }
    if let Some(chosen) = &group.winner_task_id {
        anyhow::ensure!(
            winner == chosen,
            "A different winner has already been promoted"
        );
        return Ok(group);
    }
    anyhow::ensure!(
        group.status == CandidateGroupStatus::Ready,
        "Candidate group is not ready"
    );
    let entry = group
        .entries
        .iter()
        .find(|e| e.task_id == *winner)
        .context("Winner must belong to this group")?;
    anyhow::ensure!(
        entry.status == RunStatus::Completed,
        "Only completed candidates can win"
    );
    let snapshot = entry
        .workspace_snapshot
        .as_ref()
        .context("Winner has no captured LayerFS snapshot")?;
    if matches!(actor, PromotionActor::Lead(_)) && group.verify_command.is_some() {
        anyhow::ensure!(
            entry.verify_result.as_ref().is_some_and(|r| r.passed),
            "Winner must pass verification. Only the user may override this in Topic Overview."
        );
    }
    let thread = ProjectionStore::get_thread_shell(tx, &entry.thread_id)?
        .context("Winner thread missing")?;
    let meta = thread.workspace.as_ref().and_then(|w| w.layerfs.as_ref());
    anyhow::ensure!(
        meta.is_some_and(|m| m.workspace_handle == snapshot.workspace_handle),
        "Winner workspace was handed off or replaced"
    );
    tx.execute(
        "UPDATE candidate_groups SET winner_task_id=?1,workspace_snapshot_json=?2 WHERE group_id=?3",
        params![winner.as_str(), serde_json::to_string(snapshot)?, id],
    )?;
    tx.execute(
        "UPDATE candidate_group_entries SET eliminated=1 WHERE group_id=?1 AND task_id<>?2",
        params![id, winner.as_str()],
    )?;
    ProjectionStore::candidate_group(tx, id)
}

impl Orchestrator {
    pub async fn promote_candidate(
        &self,
        id: &str,
        winner: &DelegatedTaskId,
        actor: PromotionActor<'_>,
    ) -> Result<CandidateGroup> {
        let group = self.db.lock().unwrap().transaction(|tx| {
            require_v2(tx)?;
            anyhow::ensure!(
                self.workspace_backend()
                    .is_some_and(|b| b.has_backend(WorkspaceBackendKind::Layerfs)),
                "LayerFS backend unavailable"
            );
            choose_winner(tx, id, winner, actor)
        })?;
        // A mount may be in use or the server may restart after the winner was
        // recorded. The normal lifecycle sweep retries any outstanding removals.
        if let Err(error) = self.reap_eliminated_candidates(Some(id)).await {
            tracing::warn!(%error, group = id, "could not sweep eliminated candidates");
        }
        Ok(group)
    }

    pub async fn reap_eliminated_candidates(&self, group: Option<&str>) -> Result<()> {
        let pending = self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT e.task_id, t.id, COALESCE(e.retiring_workspace_json, t.workspace_json)
                 FROM candidate_group_entries e JOIN delegated_tasks d USING(task_id)
                 JOIN threads t ON t.id=d.child_thread_id
                 WHERE e.eliminated=1 AND (?1 IS NULL OR e.group_id=?1)
                   AND (e.retiring_workspace_json IS NOT NULL OR
                     (t.latest_run_id=d.child_run_id AND
                      json_extract(t.workspace_json, '$.layerfs.workspaceHandle')=e.workspace_handle))"
            )?;
            let rows = stmt.query_map([group], |r| {
                Ok((r.get::<_, String>(0)?, ThreadId::new(r.get::<_, String>(1)?), r.get::<_,String>(2)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })?;
        for (task, id, json) in pending {
            let ws = serde_json::from_str(&json)?;
            if let Err(error) = self.reap_eliminated_candidate(&task, &id, &ws).await {
                tracing::warn!(%error, %task, "failed to reap eliminated candidate");
            }
        }
        Ok(())
    }

    async fn reap_eliminated_candidate(
        &self,
        task: &str,
        id: &ThreadId,
        ws: &WorkspaceBinding,
    ) -> Result<()> {
        if !owns_layerfs_workspace(id, ws) {
            return Ok(());
        }
        let mount = self.lock_layerfs_mount(&ws.root_path).await;
        if self.layerfs_terminal_busy(ws) {
            return Ok(());
        }

        let mut detached = false;
        self.sink.write_internal_with(|tx| {
            let mut write = InternalWrite::default();
            let Some(mut thread) = ProjectionStore::get_thread_shell(tx, id)? else { return Ok(write) };
            if thread.active_run_id.is_some() || thread.handoff.is_some() || thread.pending_request_count > 0
                || ProjectionStore::mount_work_pending(tx, id)? || Self::layerfs_referenced(tx, ws, Some(id))? {
                return Ok(write)
            }
            if thread.workspace.is_none() {
                detached = tx.query_row(
                    "SELECT retiring_workspace_json IS NOT NULL FROM candidate_group_entries WHERE task_id=?1",
                    [task], |r| r.get(0),
                )?;
            } else if thread.workspace.as_ref() == Some(ws) {
                detached = tx.execute(
                    "UPDATE candidate_group_entries SET retiring_workspace_json=?1
                     WHERE task_id=?2 AND workspace_handle=?3 AND eliminated=1 AND
                       (SELECT child_run_id FROM delegated_tasks WHERE task_id=?2)=?4",
                    params![serde_json::to_string(ws)?, task, ws.layerfs.as_ref().unwrap().workspace_handle,
                        thread.latest_run_id.as_ref().map(RunId::as_str)],
                )? == 1;
                if detached {
                    thread.workspace = None;
                    thread.updated_at = IsoDateTime::now();
                    thread.archived_at = Some(thread.updated_at.clone());
                    write.events.push(thread_event(id, OrchestrationEvent::ThreadUpdated { thread }));
                }
            }
            Ok(write)
        })?;
        if detached {
            self.release_idle_layerfs_sessions(&[id.clone()].into_iter().collect())
                .await;
            if self.reap_locked_layerfs_workspace(ws, &mount).await? {
                self.db.lock().unwrap().connection().execute(
                    "UPDATE candidate_group_entries SET retiring_workspace_json=NULL WHERE task_id=?1", [task],
                )?;
            }
        }
        Ok(())
    }
}
