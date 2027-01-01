use super::*;
use cgear_contracts::CandidateVerifyResult;
use regex_lite::Regex;
use std::{process::Stdio, sync::LazyLock};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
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
        let input: Option<(String, String, Option<String>, String)> =
            self.with_read_connection(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT e.task_id, g.base_layerfs_commit_id, g.verify_command, g.topic_id
                         FROM delegated_tasks t JOIN candidate_group_entries e USING(task_id)
                         JOIN candidate_groups g USING(group_id)
                         WHERE t.child_run_id=?1 AND e.workspace_handle=?2
                           AND (e.snapshot_json IS NULL OR
                                (g.verify_command IS NOT NULL AND e.verify_result_json IS NULL))",
                        params![run.as_str(), meta.workspace_handle],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?)
            })?;
        let Some((task, base, command, topic)) = input else {
            return Ok(());
        };
        // A completed checkpoint is evidence even when the optional check is no
        // longer authorized. A replay can still finish an interrupted check.
        let stats = match self.workspace_backend() {
            Some(backend) => backend
                .candidate_diff_stats(ws, &base, commit, caller)
                .await
                .inspect_err(|error| tracing::warn!(%task,%error,"candidate diff unavailable"))
                .ok(),
            None => None,
        };
        let snapshot = TaskWorkspaceSnapshot {
            layerfs_commit_id: commit.into(),
            workspace_handle: meta.workspace_handle.clone(),
            branch: Some(meta.branch.clone()),
        };
        self.db.lock().unwrap().connection().execute(
            "UPDATE candidate_group_entries SET snapshot_json=?1,diff_stats_json=?2
             WHERE task_id=?3 AND snapshot_json IS NULL",
            params![
                serde_json::to_string(&snapshot)?,
                stats.map(|s| serde_json::to_string(&s)).transpose()?,
                task
            ],
        )?;
        if let Some(script) = command {
            let result = self
                .verify_candidate(run, &TopicId::new(topic), &ws.root_path, &script)
                .await
                .unwrap_or_else(|e| CandidateVerifyResult {
                    passed: false,
                    exit_code: None,
                    output: e.to_string(),
                });
            self.db.lock().unwrap().connection().execute(
                "UPDATE candidate_group_entries SET verify_result_json=?1 WHERE task_id=?2",
                params![serde_json::to_string(&result)?, task],
            )?;
        }
        Ok(())
    }

    async fn verify_candidate(
        &self,
        run: &RunId,
        topic: &TopicId,
        root: &str,
        script: &str,
    ) -> Result<CandidateVerifyResult> {
        let mut cmd = verify_command(root, script);
        // Serialize the launch with settings, revocations and ceiling changes.
        // Never hold the writer across the async diff or the running check.
        let (child, settings) = self.db.lock().unwrap().transaction(|tx| -> Result<_> {
            let settings = require_v2(tx)?;
            let grant = ProjectionStore::get_run(tx, run)?
                .and_then(|r| r.delegation_grant)
                .context("Worker grant missing")?;
            let topic = ProjectionStore::get_topic_shell(tx, topic)?.context("Topic missing")?;
            if let Some(sid) = &grant.granted_by_session_id {
                anyhow::ensure!(
                    !is_session_revoked_in_tx(tx, self.session_active_check().as_deref(), sid)?,
                    "Worker grant revoked"
                );
            }
            anyhow::ensure!(
                renarrow_grant_ceiling_in_tx(
                    tx,
                    &grant,
                    self.config.host_max_runtime_mode,
                    topic.worker_runtime_ceiling,
                    None,
                )? == RuntimeMode::FullAccess,
                "Full-access Worker grant no longer active"
            );
            Ok((cmd.spawn()?, settings))
        })?;
        let secrets = sensitive_values(settings);
        collect_result(child, &secrets).await
    }
}

fn verify_command(root: &str, script: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.env_clear();
    for key in [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "CARGO_BUILD_TARGET_DIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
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
    cmd
}

fn sensitive_values(settings: cgear_contracts::ServerSettings) -> Vec<String> {
    static KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^CGEAR_|token|secret|key|pass(word|wd)?|auth|cookie|credential|dsn")
            .unwrap()
    });
    let mut values: Vec<_> = std::env::vars_os()
        .filter(|(name, _)| KEY.is_match(&name.to_string_lossy()))
        .filter_map(|(_, value)| value.into_string().ok())
        .chain(
            settings
                .providers
                .into_values()
                .flat_map(|p| p.env.into_values()),
        )
        // As in MCP text redaction, avoid replacing short flags like "1" in every log line.
        .filter(|value| value.len() >= 4)
        .collect();
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    values.dedup();
    values
}

const LIMIT: usize = 8192;

fn redact_output(bytes: &[u8], secrets: &[String]) -> String {
    // Hide the whole line for structured credentials, including quoted values
    // with spaces. Known values may also appear without a key or across lines.
    static SENSITIVE_LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?im)^.*(?:",
            r"(?:cgear_\w+|token|secret|(?:api|access|private)[-_ ]?key|access_key_id|",
            r#"password|passwd|auth(?:orization)?|cookie|credentials?|signature|dsn)["']?[ \t]*[:=]"#,
            r"|--(?:token|password|api-key)\s+|\bbearer\s+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)",
            r"|://[^/\s]+@",
            r").*$"
        )).unwrap()
    });
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    for secret in secrets {
        if text.contains(secret) {
            text = text.replace(secret, &"*".repeat(secret.len()));
        }
    }
    let text = truncate_utf8_bytes(text, LIMIT);
    truncate_utf8_bytes(
        SENSITIVE_LINE.replace_all(&text, "[REDACTED]").into_owned(),
        LIMIT,
    )
}

#[cfg(unix)]
struct VerifyGroup(u32);

#[cfg(unix)]
impl Drop for VerifyGroup {
    fn drop(&mut self) {
        // SAFETY: process_group(0) created this group for the verification shell.
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
    }
}

async fn collect_result(mut child: Child, secrets: &[String]) -> Result<CandidateVerifyResult> {
    #[cfg(unix)]
    let group = VerifyGroup(child.id().unwrap());
    let mut stdout = child.stdout.take().unwrap();
    let mut output = Vec::new();
    // Look past the cutoff so a secret crossing it is masked in full.
    let capture = LIMIT + secrets.first().map_or(0, String::len);
    let drain = async {
        (&mut stdout)
            .take(capture as u64)
            .read_to_end(&mut output)
            .await?;
        tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await
    };
    let wait = async {
        let status = child.wait().await;
        // Background children can keep the pipe open after the shell exits.
        #[cfg(unix)]
        drop(group);
        status
    };
    let outcome = timeout(Duration::from_secs(300), async {
        tokio::try_join!(wait, drain)
    })
    .await
    .context("Verification timed out after 300 seconds")
    .and_then(|result| result.map_err(Into::into));
    if outcome.is_err() {
        let _ = child.kill().await;
    }
    let (status, _) = outcome?;
    Ok(CandidateVerifyResult {
        exit_code: status.code(),
        passed: status.success(),
        output: redact_output(&output, secrets),
    })
}
