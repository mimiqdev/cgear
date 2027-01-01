use super::*;
use crate::effect_worker::layerfs_cargo_target_dir;
use crate::projection::LayerfsRemount;

impl Orchestrator {
    pub fn layerfs_sweep_notify(&self) -> Arc<tokio::sync::Notify> {
        self.layerfs_sweep.clone()
    }

    /// Serialize mount changes with provider launch and capture, including shared chats.
    pub async fn lock_layerfs_mount(&self, path: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.layerfs_mount_locks.for_key(path).lock_owned().await
    }

    pub fn set_layerfs_terminal_check(&self, check: impl Fn(&str) -> bool + Send + Sync + 'static) {
        *self.layerfs_terminal_check.write().unwrap() = Some(Arc::new(check));
    }

    /// Called after checking every alias while holding the mount lock.
    pub async fn release_idle_layerfs_sessions(
        &self,
        owners: &std::collections::BTreeSet<ThreadId>,
    ) {
        if let Some(closer) = self.session_closer() {
            for id in owners {
                closer.close_idle(self, id).await;
            }
        }
    }

    pub(crate) async fn ensure_layerfs_turn_ready(
        &self,
        id: &ThreadId,
        binding: &WorkspaceBinding,
        backend: Arc<dyn WorkspaceBackend>,
    ) -> Result<()> {
        let (_mount, ws) = self
            .acquire_layerfs_workspace(id, binding, backend.as_ref(), LayerfsRemount::Rework)
            .await?;
        tokio::task::spawn_blocking(move || backend.ensure_ready(&ws))
            .await?
            .map_err(|err| anyhow::anyhow!("{}: {err}", err.code()))
    }

    /// Hold the mount through readiness validation or PTY registration. An alias
    /// may already have remounted it, so read the live binding under the lock.
    pub async fn acquire_layerfs_workspace(
        &self,
        id: &ThreadId,
        binding: &WorkspaceBinding,
        backend: &dyn WorkspaceBackend,
        purpose: LayerfsRemount,
    ) -> Result<(tokio::sync::OwnedMutexGuard<()>, WorkspaceBinding)> {
        let mount = self.lock_layerfs_mount(&binding.root_path).await;
        let (ws, caller) = self.with_read_connection(|conn| {
            let thread = ProjectionStore::get_thread_shell(conn, id)?.context("thread deleted")?;
            let ws = thread.workspace.as_ref().context("workspace removed")?;
            let meta = ws.layerfs.as_ref().context("missing LayerFS metadata")?;
            anyhow::ensure!(
                ws.root_path == binding.root_path,
                "workspace changed during acquisition"
            );
            if purpose == LayerfsRemount::Settlement {
                anyhow::ensure!(
                    owns_layerfs_workspace(id, ws),
                    "settlement requires an owned workspace"
                );
            }
            let warm: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM layerfs_mount_lifecycle
                 WHERE workspace_handle = ?1 AND remounted_at IS NULL)",
                [&meta.workspace_handle],
                |row| row.get(0),
            )?;
            let caller = warm
                .then(|| ProjectionStore::layerfs_caller_for_thread(conn, &thread))
                .transpose()?;
            Ok((ws.clone(), caller))
        })?;

        // Only intentional unmounts are automatically recovered. Broken, busy and
        // mismatched mounts still fail the ordinary readiness check.
        let ws = if let Some(caller) = caller {
            let handle = &ws.layerfs.as_ref().unwrap().workspace_handle;
            let mounted = backend
                .remount_workspace(&ws, &caller)
                .await
                .map_err(|err| anyhow::anyhow!("{}: {err}", err.code()))?;
            self.db.lock().unwrap().transaction(|tx| {
                ProjectionStore::record_layerfs_remount(tx, handle, &mounted, purpose)
            })?;
            tracing::info!(thread = %id, workspace = %handle, ?purpose, "remounted LayerFS workspace");
            mounted
        } else {
            ws
        };
        Ok((mount, ws))
    }

    /// Reap after the owner releases its binding. Retained aliases (including
    /// handoffs) protect both the branch and the mount's external build caches.
    pub async fn reap_owned_layerfs_workspace(
        &self,
        owner: &ThreadId,
        ws: &WorkspaceBinding,
    ) -> Result<bool> {
        if !owns_layerfs_workspace(owner, ws) {
            return Ok(false);
        }
        let mount = self.lock_layerfs_mount(&ws.root_path).await;
        self.reap_locked_layerfs_workspace(ws, &mount).await
    }

    pub(super) async fn reap_locked_layerfs_workspace(
        &self,
        ws: &WorkspaceBinding,
        _mount: &tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<bool> {
        let meta = ws.layerfs.as_ref().unwrap();
        if self.with_read_connection(|conn| Self::layerfs_referenced(conn, ws, None))?
            || self.layerfs_terminal_busy(ws)
        {
            return Ok(false);
        }
        self.workspace_backend()
            .context("LayerFS backend unavailable")?
            .remove_worktree(ws)
            .await?;
        self.db.lock().unwrap().connection().execute(
            "DELETE FROM layerfs_mount_lifecycle WHERE workspace_handle = ?1",
            [&meta.workspace_handle],
        )?;
        let root = ws.root_path.clone();
        tokio::task::spawn_blocking(move || {
            for mode in [RuntimeMode::FullAccess, RuntimeMode::Auto] {
                let path = layerfs_cargo_target_dir(&root, mode);
                match std::fs::remove_dir_all(&path) {
                    Ok(()) => tracing::info!(path = %path.display(), "removed LayerFS Cargo cache"),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => tracing::warn!(path = %path.display(), %error, "failed to remove LayerFS Cargo cache"),
                }
            }
        }).await?;
        Ok(true)
    }
}

impl ProjectionStore {
    pub fn mount_work_pending(conn: &rusqlite::Connection, id: &ThreadId) -> anyhow::Result<bool> {
        if Self::has_pending_layerfs_capture(conn, id)? {
            return Ok(true);
        }
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM runs WHERE thread_id = ?1 AND status IN ('queued','running')
                UNION ALL SELECT 1 FROM checkpoints WHERE thread_id = ?1 AND status = 'pending'
                UNION ALL SELECT 1 FROM pending_settle_scripts WHERE thread_id = ?1
                UNION ALL SELECT 1 FROM worktree_setup WHERE thread_id = ?1 AND status IN ('pending','starting','waiting'))",
            [id.as_str()],
            |row| row.get(0),
        )?)
    }
}

impl Orchestrator {
    pub(super) fn layerfs_terminal_busy(&self, ws: &WorkspaceBinding) -> bool {
        self.layerfs_terminal_check
            .read()
            .unwrap()
            .as_ref()
            .is_some_and(|busy| busy(&ws.root_path))
    }

    pub(super) fn layerfs_referenced(
        conn: &Connection,
        ws: &WorkspaceBinding,
        except: Option<&ThreadId>,
    ) -> Result<bool> {
        let meta = ws.layerfs.as_ref().unwrap();
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id IS NOT ?5 AND (json_extract(workspace_json, '$.rootPath') = ?1
             OR json_extract(workspace_json, '$.layerfs.workspaceHandle') = ?2
             OR (json_extract(workspace_json, '$.layerfs.project') = ?3
             AND json_extract(workspace_json, '$.layerfs.branch') = ?4)))",
            params![ws.root_path,meta.workspace_handle,meta.project,meta.branch,except.map(ThreadId::as_str)],
            |row| row.get(0),
        )?)
    }
}
