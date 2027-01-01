use super::*;

/// The Git checkpoint remains useful for diffs on LayerFS, but only its paired
/// filesystem commit can restore a complete mount.
pub(super) enum CheckpointRestore {
    Git {
        engine: Arc<dyn CheckpointEngine>,
        root: String,
    },
    Layerfs {
        backend: Arc<dyn WorkspaceBackend>,
        project: String,
        binding: WorkspaceBinding,
        commit: String,
        caller: String,
    },
}

impl CheckpointRestore {
    pub(super) fn plan(
        orch: &Orchestrator,
        conn: &Connection,
        thread: &ThreadShell,
        checkpoint: &CheckpointRecord,
    ) -> Result<Self> {
        let project = match &thread.project_id {
            Some(pid) => ProjectionStore::get_project_shell(conn, pid)?.map(|p| p.workspace_root),
            None => None,
        };
        let Some(ws) = thread
            .workspace
            .as_ref()
            .filter(|ws| ws.backend == WorkspaceBackendKind::Layerfs)
        else {
            let root = thread
                .workspace
                .as_ref()
                .map(|ws| ws.root_path.clone())
                .filter(|p| !p.trim().is_empty())
                .or(project)
                .with_context(|| format!("no workspace root path for thread {}", thread.id))?;
            let engine = orch
                .checkpoint_engine()
                .context("no CheckpointEngine registered")?;
            return Ok(Self::Git { engine, root });
        };

        anyhow::ensure!(
            !ProjectionStore::has_pending_layerfs_capture(conn, &thread.id)?,
            "LayerFS snapshot capture still pending. Retry shortly."
        );
        let commit = checkpoint
            .layerfs_commit_id
            .as_ref()
            .filter(|id| !id.trim().is_empty())
            .with_context(|| missing_layerfs_snapshot(&checkpoint.run_id))?;
        let meta = ws
            .layerfs
            .as_ref()
            .context("LayerFS workspace metadata missing")?;
        let shared: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM threads WHERE id <> ?1 AND (
                json_extract(workspace_json, '$.rootPath') = ?2 OR
                json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?3))",
            params![thread.id.as_str(), ws.root_path, meta.workspace_handle],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            !shared,
            "LayerFS rollback requires an isolated mount. Delete shared side chats or fork this checkpoint."
        );
        Ok(Self::Layerfs {
            backend: orch
                .workspace_backend()
                .context("LayerFS backend unavailable")?,
            project: project.context("LayerFS project missing")?,
            binding: ws.clone(),
            commit: commit.clone(),
            caller: ProjectionStore::layerfs_caller_for_thread(conn, thread)?,
        })
    }

    pub(super) async fn prepare(
        &self,
        orch: &Orchestrator,
        checkpoint: &CheckpointRecord,
    ) -> Result<Option<tokio::sync::OwnedRwLockWriteGuard<()>>> {
        match self {
            Self::Layerfs {
                backend,
                project,
                binding,
                ..
            } => {
                let reserve = orch.rollback_reservation.read().unwrap().clone();
                let (backend, project, ws) = (backend.clone(), project.clone(), binding.clone());
                let id = checkpoint.thread_id.clone();
                tokio::task::spawn_blocking(move || {
                    let permit = reserve.map(|f| f(&id)).transpose()?;
                    backend.validate_managed_workspace(std::path::Path::new(&project), &id, &ws)?;
                    Ok(permit)
                })
                .await?
            }
            Self::Git { engine, root } => {
                let safety = engine
                    .check_rollback_safety(root, &checkpoint.git_ref)
                    .await?;
                if !safety.safe {
                    let reason = safety
                        .reason
                        .unwrap_or_else(|| "rollback safety check failed".to_owned());
                    if safety.dirty_files.is_empty() {
                        anyhow::bail!("checkpoint rollback refused: {reason}");
                    }
                    anyhow::bail!(
                        "checkpoint rollback refused: {reason} (dirty files: {})",
                        safety.dirty_files.join(", ")
                    );
                }
                Ok(None)
            }
        }
    }

    pub(super) async fn restore(
        &self,
        checkpoint: &CheckpointRecord,
    ) -> Result<Option<WorkspaceBinding>> {
        match self {
            Self::Git { engine, root } => {
                engine.rollback(root, &checkpoint.git_ref).await?;
                Ok(None)
            }
            Self::Layerfs { backend, binding, commit, caller, .. } => {
                backend.restore_workspace_snapshot(binding, &checkpoint.thread_id, commit, caller)
                    .await.map(Some).map_err(|err| anyhow::anyhow!(
                        "LayerFS rollback failed: {err}. Remount the original workspace if needed and retry."
                    ))
            }
        }
    }

    pub(super) async fn retire_branch(&self, orch: &Orchestrator) -> Result<()> {
        let Self::Layerfs {
            backend,
            binding,
            caller,
            ..
        } = self
        else {
            return Ok(());
        };
        let meta = binding.layerfs.as_ref().expect("validated LayerFS binding");
        let referenced: bool = orch.with_read_connection(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM threads
                 WHERE json_extract(workspace_json, '$.layerfs.project') = ?1
                   AND json_extract(workspace_json, '$.layerfs.branch') = ?2)",
                params![meta.project, meta.branch],
                |row| row.get(0),
            )?)
        })?;
        if meta.parent_branch.is_some() && !referenced {
            backend.retire_workspace_branch(binding, caller).await?;
        }
        Ok(())
    }
}
