//! Share the same setup barrier between worktree creation and provider delivery.
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};

use anyhow::{Context, Result, bail, ensure};
use cgear_contracts::{RuntimeMode, TerminalSessionInfo, ThreadId, WorkspaceBackend, WorkspaceBinding};
use cgear_core::{
    Database, ProjectionStore, SettingsStore, orchestrator::setup_authorized,
    workspace_hooks::WorktreeSetup,
};
use cgear_workspace::{PtyManager, WorkspaceBackendRouter, pty::PtyLocation};
use rusqlite::{Connection, OptionalExtension};
use tokio::sync::Mutex as Gate;

use crate::workspace_api::project_scripts::{SetupMode, SetupScript, resolve_project_script_roles};

#[derive(Clone)]
pub(crate) struct SetupRunner {
    db: Arc<Mutex<Database>>,
    terminals: Arc<PtyManager>,
    workspace_router: Arc<WorkspaceBackendRouter>,
    workspace_gates: crate::workspace_api::WorkspaceGates,
    ceiling: RuntimeMode,
    gates: Arc<Mutex<HashMap<ThreadId, Weak<Gate<()>>>>>,
}

#[derive(PartialEq)]
struct Plan {
    script: SetupScript,
    project: PathBuf,
    workspace: WorkspaceBinding,
}

impl SetupRunner {
    pub fn new(
        db: Arc<Mutex<Database>>,
        terminals: Arc<PtyManager>,
        workspace_router: Arc<WorkspaceBackendRouter>,
        workspace_gates: crate::workspace_api::WorkspaceGates,
        ceiling: RuntimeMode,
    ) -> Self {
        Self {
            db,
            terminals,
            workspace_router,
            workspace_gates,
            ceiling,
            gates: Default::default(),
        }
    }

    pub fn recover(&self) -> Result<()> {
        let db = self.db.lock().unwrap();
        db.connection().execute(
            "UPDATE worktree_setup SET status=CASE status WHEN 'background' THEN 'background_failed' ELSE 'failed' END,
              error='Setup interrupted by server restart. Check the worktree before retrying.', terminal_id=NULL
             WHERE status IN ('starting','waiting','background')",[])?;
        db.connection().execute(
            "UPDATE worktree_setup SET terminal_id=NULL WHERE terminal_id IS NOT NULL",
            [],
        )?;
        Ok(())
    }

    fn plan(&self, conn: &Connection, owner: &ThreadId, attempt: &str) -> Result<Option<Plan>> {
        let row = conn.query_row(
            "SELECT worktree_path,settings_revision FROM worktree_setup WHERE thread_id=?1 AND attempt=?2 AND status='pending'",
            [owner.as_str(), attempt],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
        let Some((path, revision)) = row else {
            return Ok(None);
        };
        let Some(thread) = ProjectionStore::get_thread_shell(conn, owner)? else {
            return Ok(None);
        };
        if !setup_authorized(conn, &thread, self.ceiling)? {
            return Ok(None);
        }
        let Some(workspace) = thread.workspace.filter(|w| w.root_path == path) else {
            return Ok(None);
        };
        let Some(project_id) = thread.project_id.as_ref() else {
            return Ok(None);
        };
        let Some(project) = ProjectionStore::get_project_shell(conn, project_id)?
            .filter(|p| p.archived_at.is_none())
        else {
            return Ok(None);
        };
        let settings = SettingsStore::get_project_scripts(conn, project_id)?;
        ensure!(
            settings.revision == revision,
            "Project scripts changed before setup. Review and retry."
        );
        let Some(script) = resolve_project_script_roles(&settings.scripts)
            .setup
            .filter(|s| s.script.source == "settings")
        else {
            return Ok(None);
        };
        Ok(Some(Plan {
            script,
            project: project.workspace_root.into(),
            workspace,
        }))
    }

    fn launch(
        &self,
        owner: &ThreadId,
        attempt: &str,
    ) -> Result<Option<(TerminalSessionInfo, SetupMode)>> {
        let Some(plan) = self.plan(self.db.lock().unwrap().connection(), owner, attempt)? else {
            return Ok(None);
        };
        let _permit = self.workspace_gates.script_launch(owner);
        self.workspace_router
            .validate_managed_workspace(&plan.project, owner, &plan.workspace)?;
        let location = PtyLocation {
            project_root: plan.project.clone(),
            cwd: plan.workspace.root_path.clone().into(),
            is_worktree: true,
        };
        let script = &plan.script.script;
        let info = self.terminals.run_script_if(
            owner,
            &location,
            &script.command,
            script.options.stop_on_settle.unwrap_or(false),
            || {
                let db = self.db.lock().unwrap();
                let conn = db.connection();
                if self.plan(conn, owner, attempt)?.as_ref() != Some(&plan) {
                    return Ok(false);
                }
                let claimed = conn.execute(
                    "UPDATE worktree_setup SET status='starting' WHERE attempt=?1 AND status='pending'",
                    [attempt],
                )?;
                Ok(claimed == 1)
            },
        )?;
        let Some(info) = info else { return Ok(None) };
        let phase = if plan.script.mode == SetupMode::Wait {
            "waiting"
        } else {
            "background"
        };
        self.db.lock().unwrap().connection().execute(
            "UPDATE worktree_setup SET status=?1, terminal_id=?2 WHERE attempt=?3",
            [phase, info.id.as_str(), attempt],
        )?;
        Ok(Some((info, plan.script.mode)))
    }

    fn finish(&self, attempt: &str, error: Option<&str>) -> Result<()> {
        let db = self.db.lock().unwrap();
        let conn = db.connection();
        if let Some(message) = error {
            conn.execute(
                "UPDATE worktree_setup SET status=CASE status WHEN 'background' THEN 'background_failed' ELSE 'failed' END,
                 error=?2 WHERE attempt=?1",
                [attempt, message],
            )?;
        } else {
            conn.execute("DELETE FROM worktree_setup WHERE attempt=?1", [attempt])?;
        }
        Ok(())
    }

    async fn observe(&self, info: TerminalSessionInfo, attempt: &str) -> Result<()> {
        let exit = crate::settle_scripts::observe(self.terminals.clone(), info).await;
        let error = match exit {
            Some(0) => None,
            Some(code) => Some(format!(
                "Worktree setup failed with exit code {code}. Check Terminals and retry."
            )),
            None => Some(
                "Worktree setup ended without an exit code. Check the worktree and retry."
                    .to_owned(),
            ),
        };
        self.finish(attempt, error.as_deref())?;
        if let Some(error) = error {
            bail!(error)
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl WorktreeSetup for SetupRunner {
    async fn prepare(&self, owner: &ThreadId) -> Result<()> {
        let gate = {
            let mut gates = self.gates.lock().unwrap();
            gates.retain(|_, gate| gate.strong_count() > 0);
            let weak = gates.entry(owner.clone()).or_default();
            weak.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Gate::new(()));
                *weak = Arc::downgrade(&gate);
                gate
            })
        };
        let _guard = gate.lock().await;
        let row = self
            .db
            .lock()
            .unwrap()
            .connection()
            .query_row(
                "SELECT attempt,status,error FROM worktree_setup WHERE thread_id=?1",
                [owner.as_str()],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((attempt, status, error)) = row else {
            return Ok(());
        };
        match status.as_str() {
            "background" | "background_failed" => return Ok(()),
            "pending" => (),
            _ => bail!(error.unwrap_or_else(|| "Worktree setup has not finished.".to_string())),
        }
        let runner = self.clone();
        let id = owner.clone();
        let key = attempt.clone();
        let result = tokio::task::spawn_blocking(move || runner.launch(&id, &key))
            .await
            .context("setup launch interrupted")
            .and_then(|r| r);
        match result {
            Ok(Some((info, SetupMode::Wait))) => self.observe(info, &attempt).await,
            Ok(Some((info, SetupMode::Async))) => {
                let runner = self.clone();
                tokio::spawn(async move {
                    if let Err(error) = runner.observe(info, &attempt).await {
                        tracing::warn!(%error,"background worktree setup failed");
                    }
                });
                Ok(())
            }
            Ok(None) => self.finish(&attempt, None),
            Err(error) => {
                tracing::warn!(%error,"could not launch worktree setup");
                let message = "Worktree setup could not start. Check the checkout and script settings before retrying.";
                self.finish(&attempt, Some(message))?;
                bail!(message)
            }
        }
    }
}

/// Resume only never-claimed jobs. Claimed jobs require operator review after a restart.
pub(crate) fn resume_pending(state: &crate::http_ws::AppState) -> Result<()> {
    let Some(setup) = state.orchestrator.worktree_setup() else {
        return Ok(());
    };
    let pending = {
        let db = state.db();
        let mut stmt = db
            .connection()
            .prepare("SELECT thread_id FROM worktree_setup WHERE status='pending'")?;
        stmt.query_map([], |row| Ok(ThreadId::new(row.get::<_, String>(0)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for owner in pending {
        let setup = setup.clone();
        tokio::spawn(async move {
            if let Err(error) = setup.prepare(&owner).await {
                tracing::warn!(%error, %owner, "pending setup failed");
            }
        });
    }
    Ok(())
}

pub(crate) fn snapshot(
    conn: &Connection,
    owner: &ThreadId,
) -> Result<Option<cgear_contracts::WorktreeSetupSnapshot>> {
    Ok(conn
        .query_row(
            "SELECT attempt,status,terminal_id,error FROM worktree_setup WHERE thread_id=?1",
            [owner.as_str()],
            |r| {
                Ok(cgear_contracts::WorktreeSetupSnapshot {
                    attempt: r.get(0)?,
                    status: r.get(1)?,
                    terminal_id: r.get(2)?,
                    error: r.get(3)?,
                })
            },
        )
        .optional()?)
}

pub(crate) fn retry(
    conn: &Connection,
    owner: &ThreadId,
    request: cgear_contracts::RetryWorktreeSetup,
    ceiling: RuntimeMode,
) -> Result<Option<cgear_contracts::WorktreeSetupSnapshot>> {
    let Some(thread) = ProjectionStore::get_thread_shell(conn, owner)? else {
        return Ok(None);
    };
    let Some(ws) = thread.workspace.as_ref() else {
        return Ok(None);
    };
    let Some(project_id) = thread.project_id.as_ref() else {
        return Ok(None);
    };
    if !setup_authorized(conn, &thread, ceiling)?
        || thread.active_run_id.is_some()
        || SettingsStore::get_project_scripts(conn, project_id)?.revision
            != request.expected_revision
    {
        return Ok(None);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let updated = conn.execute(
        "UPDATE worktree_setup SET attempt=?1,settings_revision=?2,status='pending',terminal_id=NULL,error=NULL
        WHERE thread_id=?3 AND attempt=?4 AND worktree_path=?5 AND status IN ('failed','background_failed')",
        [&id,&request.expected_revision,owner.as_str(),&request.attempt,&ws.root_path])?;
    if updated == 0 {
        return Ok(None);
    }
    snapshot(conn, owner)
}
