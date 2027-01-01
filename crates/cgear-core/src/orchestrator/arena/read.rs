use super::*;
use crate::projection::enum_from_str;
use cgear_contracts::{CandidateEntry, CandidateGroupStatus::*};

fn json_field<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    index: usize,
) -> Result<Option<T>> {
    Ok(row
        .get::<_, Option<String>>(index)?
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?)
}

impl ProjectionStore {
    pub(crate) fn candidate_groups(
        conn: &Connection,
        lead: &ThreadId,
    ) -> Result<Vec<CandidateGroup>> {
        let mut stmt = conn.prepare_cached(
            "SELECT group_id FROM candidate_groups g JOIN topics t ON t.id=g.topic_id
             WHERE t.lead_thread_id=?1 ORDER BY g.created_at DESC",
        )?;
        let mut ids = stmt.query([lead.as_str()])?;
        let mut groups = vec![];
        while let Some(row) = ids.next()? {
            if groups.is_empty()
                && SettingsStore::get_server_settings(conn)?.orchestrator_mode
                    != OrchestratorMode::V2
            {
                break;
            }
            groups.push(Self::candidate_group(conn, &row.get::<_, String>(0)?)?);
        }
        Ok(groups)
    }

    // Readiness follows the delegated runs and their durable capture effects. This also
    // covers cancellation, failed capture and restart recovery without a second state machine.
    pub(super) fn candidate_group(conn: &Connection, id: &str) -> Result<CandidateGroup> {
        let mut stmt = conn.prepare_cached(
            "SELECT topic_id, base_layerfs_commit_id, promotion_policy, verify_command,
                    winner_task_id, workspace_snapshot_json, created_at
             FROM candidate_groups WHERE group_id=?1",
        )?;
        let mut rows = stmt.query([id])?;
        let row = rows.next()?.context("Candidate group not found")?;
        let mut group = CandidateGroup {
            group_id: id.into(),
            topic_id: TopicId::new(row.get::<_, String>(0)?),
            base_layerfs_commit_id: row.get(1)?,
            promotion_policy: enum_from_str(&row.get::<_, String>(2)?)?,
            verify_command: row.get(3)?,
            winner_task_id: row.get::<_, Option<String>>(4)?.map(DelegatedTaskId::new),
            workspace_snapshot: json_field(row, 5)?,
            created_at: IsoDateTime::new(row.get::<_, String>(6)?),
            entries: vec![],
            status: Ready,
        };
        let mut stmt = conn.prepare_cached(
            "SELECT task_id, child_thread_id, title, role, model_selection_json, status, summary,
                    diff_stats_json, verify_result_json, snapshot_json, eliminated, child_run_id
             FROM candidate_group_entries JOIN delegated_tasks USING(task_id)
             WHERE group_id=?1 ORDER BY position",
        )?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            let entry = CandidateEntry {
                task_id: DelegatedTaskId::new(row.get::<_, String>(0)?),
                thread_id: ThreadId::new(row.get::<_, String>(1)?),
                title: row.get(2)?,
                role: row.get(3)?,
                model_selection: serde_json::from_str(&row.get::<_, String>(4)?)?,
                status: enum_from_str(&row.get::<_, String>(5)?)?,
                summary: row
                    .get::<_, Option<String>>(6)?
                    .map(|s| truncate_utf8_bytes(s, 512)),
                diff_stats: json_field(row, 7)?,
                verify_result: json_field(row, 8)?,
                workspace_snapshot: json_field(row, 9)?,
                eliminated: row.get(10)?,
            };
            if group.winner_task_id.is_none() && group.status == Ready {
                let pending = match row.get::<_, Option<String>>(11)? {
                    Some(run) if entry.status == RunStatus::Completed => {
                        Self::is_run_layerfs_capture_pending(
                            conn,
                            &entry.thread_id,
                            &RunId::new(run),
                        )?
                    }
                    _ => false,
                };
                if !entry.status.is_terminal() || pending {
                    group.status = Running;
                }
            }
            group.entries.push(entry);
        }
        if group.winner_task_id.is_some() {
            group.status = Promoted;
        } else if group
            .entries
            .iter()
            .all(|e| e.status == RunStatus::Cancelled)
        {
            group.status = Cancelled;
        }
        Ok(group)
    }
}
