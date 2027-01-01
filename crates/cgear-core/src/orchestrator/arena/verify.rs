use super::*;
use cgear_contracts::CandidateVerifyResult;
use std::process::Stdio;
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{Duration, timeout},
};

impl Orchestrator {
    /// Called under the capture's mount lock, before the next turn can start.
    pub(crate) async fn capture_candidate(
        &self,
        run: &RunId,
        ws: &WorkspaceBinding,
        commit: &str,
        caller: &str,
    ) -> Result<()> {
        let meta = ws.layerfs.as_ref().unwrap();
        let input = self.with_read_transaction(|tx| {
            let row: Option<(String, String, Option<String>, String)> = tx
                .query_row(
                    "SELECT e.task_id, g.base_layerfs_commit_id, g.verify_command, g.topic_id
                 FROM delegated_tasks t JOIN candidate_group_entries e USING(task_id)
                 JOIN candidate_groups g USING(group_id)
                 WHERE t.child_run_id=?1 AND e.workspace_handle=?2 AND e.snapshot_json IS NULL",
                    params![run.as_str(), meta.workspace_handle],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((task, base, command, topic)) = row else {
                return Ok(None);
            };
            require_v2(tx)?;
            let authorized = if command.is_some() {
                let grant = ProjectionStore::get_run(tx, run)?
                    .and_then(|r| r.delegation_grant)
                    .context("Worker grant missing")?;
                let topic = ProjectionStore::get_topic_shell(tx, &TopicId::new(topic))?
                    .context("Topic missing")?;
                let revoked = match &grant.granted_by_session_id {
                    Some(sid) => {
                        is_session_revoked_in_tx(tx, self.session_active_check().as_deref(), sid)?
                    }
                    None => false,
                };
                !revoked
                    && renarrow_grant_ceiling_in_tx(
                        tx,
                        &grant,
                        self.config.host_max_runtime_mode,
                        topic.worker_runtime_ceiling,
                        None,
                    )? == RuntimeMode::FullAccess
            } else {
                false
            };
            Ok(Some((task, base, command, authorized)))
        })?;
        let Some((task, base, command, authorized)) = input else {
            return Ok(());
        };
        let backend = self
            .workspace_backend()
            .context("LayerFS backend unavailable")?;
        let stats = backend
            .candidate_diff_stats(ws, &base, commit, caller)
            .await
            .inspect_err(|error| tracing::warn!(%task,%error,"candidate diff unavailable"))
            .ok();
        let result = if let Some(command) = command {
            let outcome = if authorized {
                verify(&ws.root_path, &command).await
            } else {
                Err(anyhow::anyhow!("Full-access Worker grant no longer active"))
            };
            Some(outcome.unwrap_or_else(|e| CandidateVerifyResult {
                passed: false,
                exit_code: None,
                output: e.to_string(),
            }))
        } else {
            None
        };
        let snapshot = TaskWorkspaceSnapshot {
            layerfs_commit_id: commit.into(),
            workspace_handle: meta.workspace_handle.clone(),
            branch: Some(meta.branch.clone()),
        };
        self.db.lock().unwrap().connection().execute(
            "UPDATE candidate_group_entries SET snapshot_json=?1,diff_stats_json=?2,verify_result_json=?3 WHERE task_id=?4",
            params![serde_json::to_string(&snapshot)?,stats.map(|s|serde_json::to_string(&s)).transpose()?,
                result.map(|r|serde_json::to_string(&r)).transpose()?,task])?;
        Ok(())
    }
}

async fn verify(root: &str, script: &str) -> Result<CandidateVerifyResult> {
    const LIMIT: usize = 8192;
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(format!("exec 2>&1\n{script}"))
        .current_dir(root)
        .env(
            "CARGO_TARGET_DIR",
            crate::effect_worker::layerfs_cargo_target_dir(root, RuntimeMode::FullAccess),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn()?;
    #[cfg(unix)]
    let pid = child.id().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut output = Vec::new();
    let outcome = timeout(Duration::from_secs(300), async {
        (&mut stdout)
            .take(LIMIT as u64)
            .read_to_end(&mut output)
            .await?;
        tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await?;
        child.wait().await
    })
    .await;
    let status = match outcome {
        Ok(status) => status?,
        Err(_) => {
            #[cfg(unix)]
            // SAFETY: the unreaped child is the leader of its own process group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            let _ = child.kill().await;
            anyhow::bail!("Verification timed out after 300 seconds");
        }
    };
    Ok(CandidateVerifyResult {
        exit_code: status.code(),
        passed: status.success(),
        output: truncate_utf8_bytes(String::from_utf8_lossy(&output).into_owned(), LIMIT),
    })
}
