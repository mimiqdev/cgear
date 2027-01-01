//! One settlement command at a time. Never execute declarations from a checkout.
use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::Result;
use cgear_contracts::{SettlementOverride, ThreadId, WorkspaceBackend, WorkspaceBinding};
use cgear_core::{
    Orchestrator, ProjectionStore, SettingsStore, orchestrator::check_handoff_mutation_lock,
    projection::LayerfsRemount,
};
use cgear_workspace::{PtyEvent, PtyManager, WorkspaceBackendRouter, pty::PtyLocation};
use rusqlite::{Connection, OptionalExtension};
use tokio::sync::broadcast::error::RecvError;

use crate::workspace_api::project_scripts::resolve_project_script_roles;

pub(crate) struct SettlementScripts {
    orchestrator: Orchestrator,
    terminals: Arc<PtyManager>,
    workspace_router: Arc<WorkspaceBackendRouter>,
    workspace_gates: crate::workspace_api::WorkspaceGates,
    serial: tokio::sync::Mutex<()>,
}

#[derive(PartialEq)]
struct Launch {
    owner: ThreadId,
    project: PathBuf,
    workspace: WorkspaceBinding,
    command: String,
    stop: bool,
}

enum Decision {
    Skip,
    Held,
    Start(Launch),
}

fn decide(conn: &Connection, key: &str) -> Result<Decision> {
    let Some((owner, path, revision)) = conn
        .query_row(
            "SELECT thread_id, worktree_path, settings_revision FROM pending_settle_scripts
         WHERE command_id = ?1 AND ready = 1",
            [key],
            |row| {
                Ok((
                    ThreadId::new(row.get::<_, String>(0)?),
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(Decision::Skip);
    };
    let Some(thread) = ProjectionStore::get_thread_shell(conn, &owner)? else {
        return Ok(Decision::Skip);
    };
    if thread.settled_override != Some(SettlementOverride::Settled)
        || thread.archived_at.is_some()
        || thread.active_run_id.is_some()
        || thread.link_origin.as_ref().is_some_and(|link| link.fenced)
        || check_handoff_mutation_lock(&thread).is_some()
    {
        return Ok(Decision::Skip);
    }
    let Some(workspace) = thread.workspace.filter(|w| w.root_path == path) else {
        return Ok(Decision::Skip);
    };
    let Some(project_id) = thread.project_id.as_ref() else {
        return Ok(Decision::Skip);
    };
    let Some(project) = ProjectionStore::get_project_shell(conn, project_id)?
        .filter(|project| project.archived_at.is_none())
    else {
        return Ok(Decision::Skip);
    };
    let settings = SettingsStore::get_project_scripts(conn, project_id)?;
    if settings.revision != revision {
        return Ok(Decision::Skip);
    }
    let Some(script) = resolve_project_script_roles(&settings.scripts)
        .settle
        .filter(|s| s.source == "settings")
    else {
        return Ok(Decision::Skip);
    };
    // Shared children never tear down their parent's checkout. Other independent
    // occupants keep the job pending until they leave the workspace.
    let mut stmt = conn.prepare(
        "SELECT id, parent_thread_id, archived_at IS NULL AND coalesce(settled_override,'active') != 'settled'
         FROM threads LEFT JOIN thread_settlements ON thread_id = id
         WHERE json_extract(workspace_json, '$.rootPath') = ?1"
    )?;
    let occupants = stmt
        .query_map([&path], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, bool>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let present = |id: &str| occupants.iter().any(|(other, _, _)| other == id);
    if thread
        .lineage
        .parent_thread_id
        .as_ref()
        .is_some_and(|p| present(p.as_str()))
    {
        return Ok(Decision::Skip);
    }
    if occupants.iter().any(|(id, parent, active)| {
        *active && id != owner.as_str() && !parent.as_deref().is_some_and(present)
    }) {
        return Ok(Decision::Held);
    }
    Ok(Decision::Start(Launch {
        owner,
        project: project.workspace_root.into(),
        workspace,
        command: script.command,
        stop: script.options.stop_on_settle.unwrap_or(false),
    }))
}

impl SettlementScripts {
    pub(crate) fn new(
        orchestrator: Orchestrator,
        terminals: Arc<PtyManager>,
        workspace_router: Arc<WorkspaceBackendRouter>,
        workspace_gates: crate::workspace_api::WorkspaceGates,
    ) -> Self {
        Self {
            orchestrator,
            terminals,
            workspace_router,
            workspace_gates,
            serial: Default::default(),
        }
    }

    fn db(&self) -> std::sync::MutexGuard<'_, cgear_core::Database> {
        self.orchestrator.db().lock().unwrap()
    }

    pub(crate) fn recover(self: &Arc<Self>) -> Result<()> {
        // No live PTYs survive a service restart.
        let count = self
            .db()
            .connection()
            .execute("UPDATE pending_settle_scripts SET ready = 1", [])?;
        if count > 0 {
            self.wake();
        }
        Ok(())
    }

    pub(crate) fn ready(self: &Arc<Self>, command: &str) -> Result<()> {
        self.db().connection().execute(
            "UPDATE pending_settle_scripts SET ready = 1 WHERE command_id = ?1",
            [command],
        )?;
        self.wake();
        Ok(())
    }

    pub(crate) fn wake(self: &Arc<Self>) {
        let worker = self.clone();
        tokio::spawn(async move {
            let _slot = worker.serial.lock().await;
            if let Err(error) = worker.drain().await {
                tracing::warn!(%error, "settlement queue failed");
            }
        });
    }

    fn discard(&self, key: &str) -> Result<()> {
        self.db().connection().execute(
            "DELETE FROM pending_settle_scripts WHERE command_id = ?1",
            [key],
        )?;
        Ok(())
    }

    async fn drain(self: &Arc<Self>) -> Result<()> {
        let keys = {
            let db = self.db();
            let mut stmt = db.connection().prepare(
                "SELECT command_id FROM pending_settle_scripts WHERE ready = 1 ORDER BY rowid",
            )?;
            stmt.query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for key in keys {
            match self.launch(&key).await {
                Ok(Some(info)) => {
                    let manager = self.terminals.clone();
                    let sweep = self.orchestrator.layerfs_sweep_notify();
                    let wait = tokio::spawn(async move {
                        observe(manager, info).await;
                        sweep.notify_one();
                    });
                    // Release the slot after five minutes. The observer still owns cleanup.
                    if tokio::time::timeout(Duration::from_secs(300), wait)
                        .await
                        .is_err()
                    {
                        tracing::warn!(%key, "settlement script still running");
                    }
                }
                Ok(None) => (),
                Err(error) => {
                    tracing::warn!(%key, %error, "settlement launch skipped");
                    self.discard(&key)?;
                }
            }
        }
        Ok(())
    }

    async fn launch(
        self: &Arc<Self>,
        key: &str,
    ) -> Result<Option<cgear_contracts::TerminalSessionInfo>> {
        let decision = decide(self.db().connection(), key)?;
        let mut plan = match decision {
            Decision::Start(plan) => plan,
            Decision::Held => return Ok(None),
            Decision::Skip => {
                self.discard(key)?;
                return Ok(None);
            }
        };
        let permit = self.workspace_gates.settlement_launch(&plan.owner).await;
        let mount = if plan.workspace.backend == cgear_contracts::WorkspaceBackendKind::Layerfs {
            let (mount, workspace) = self
                .orchestrator
                .acquire_layerfs_workspace(
                    &plan.owner,
                    &plan.workspace,
                    self.workspace_router.as_ref(),
                    LayerfsRemount::Settlement,
                )
                .await?;
            plan.workspace = workspace;
            Some(mount)
        } else {
            None
        };
        let worker = self.clone();
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guards = (permit, mount);
            worker.register(&key, plan)
        })
        .await?
    }

    fn register(
        &self,
        key: &str,
        plan: Launch,
    ) -> Result<Option<cgear_contracts::TerminalSessionInfo>> {
        self.workspace_router.validate_managed_workspace(
            &plan.project,
            &plan.owner,
            &plan.workspace,
        )?;
        let location = PtyLocation {
            project_root: plan.project.clone(),
            cwd: plan.workspace.root_path.clone().into(),
            is_worktree: true,
        };
        self.terminals
            .run_script_if(&plan.owner, &location, &plan.command, plan.stop, || {
                let db = self.db();
                let conn = db.connection();
                let allowed = match decide(conn, key)? {
                    Decision::Start(latest) => plan == latest,
                    Decision::Held => return Ok(false),
                    Decision::Skip => false,
                };
                // Consume before fork. A crash after this point must not repeat a destructive command.
                let claimed = conn.execute(
                    "DELETE FROM pending_settle_scripts WHERE command_id = ?1",
                    [key],
                )?;
                Ok(allowed && claimed == 1)
            })
    }
}

pub(crate) async fn observe(
    manager: Arc<PtyManager>,
    info: cgear_contracts::TerminalSessionInfo,
) -> Option<i32> {
    loop {
        let (snapshot, mut events) = manager.attach(&info.id, None, 0).ok()?;
        if snapshot.generation != info.id.as_str() {
            return None;
        }
        if !snapshot.running {
            if snapshot.exit_code == Some(0) {
                let _ = manager.close_session(&info.id, &snapshot.generation);
            } else {
                tracing::warn!(thread = %info.thread_id, exit = ?snapshot.exit_code, "project script failed; terminal retained");
            }
            return snapshot.exit_code;
        }
        loop {
            match events.recv().await {
                Ok(PtyEvent::Output { .. }) => continue,
                Ok(PtyEvent::Exit(_)) | Err(RecvError::Lagged(_)) => break,
                _ => return None,
            }
        }
    }
}
