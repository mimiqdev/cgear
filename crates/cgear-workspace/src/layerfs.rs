//! Optional LayerFS execution workspace backend backed by the `layerfs` CLI (`>= 2.0.2`).
//!
//! Design invariants:
//! - Git remains the durable delivery/PR authority; this backend never invokes
//!   `layerfs branch merge` and never silently falls back to the host checkout.
//! - Every CLI invocation passes `--caller <actor>` plus `--json --detail` for
//!   provenance tracking (`file history --traversal provenance`).
//! - `/.lww` policies are strictly limited to ignored/build artifacts
//!   (`%include .gitignore` and `/.git/index`), never source files.
//! - Clean `project init` rejects linked Git worktrees and dirty working trees
//!   while allowing ignored directories (`node_modules/`, `target/`) for warm caches.
//! - Single-host SQLite stores are supported; `LayerfsStoreKind::Postgres` fails
//!   closed until shared multi-machine store support lands.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use cgear_contracts::{
    LayerfsBindingMeta, LayerfsStoreKind, ThreadId, WorkspaceBackend, WorkspaceBackendError,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode, WorktreePullRequest,
};
pub use cgear_contracts::{
    LayerfsCompactResult, LayerfsFileHistoryEntry, LayerfsFileHistoryPage,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::layerfs_probe::run_command_with_timeout;
use crate::vcs::{git_succeeds, run_git_output, run_git_stdout};
use crate::worktree::{
    normalize_pinned_sha, requested_branch, resolve_base_commit, short_thread_id,
    verify_pinned_commit, worktree_directory_name,
};

pub const DEFAULT_LAYERFS_STORE_NAME: &str = "cgear";
pub const DEFAULT_LAYERFS_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
pub const DEFAULT_LAYERFS_INIT_TIMEOUT: Duration = Duration::from_secs(300);
pub const IGNORED_ONLY_LWW_RULES: &str = "%include .gitignore\n/.git/index\n";

const MAX_CLI_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_PAGINATION_PAGES: usize = 50;

/// Configuration for [`LayerfsBackend`].
#[derive(Debug, Clone)]
pub struct LayerfsBackendConfig {
    pub binary_path: PathBuf,
    pub layerfs_root: PathBuf,
    pub mounts_root: PathBuf,
    pub store_name: String,
    pub store_kind: LayerfsStoreKind,
    pub command_timeout: Duration,
    pub init_timeout: Duration,
    pub busy_timeout: Duration,
    pub busy_poll_interval: Duration,
}

impl LayerfsBackendConfig {
    pub fn new(
        binary_path: impl Into<PathBuf>,
        layerfs_root: impl Into<PathBuf>,
        mounts_root: impl Into<PathBuf>,
    ) -> Self {
        Self {
            binary_path: binary_path.into(),
            layerfs_root: layerfs_root.into(),
            mounts_root: mounts_root.into(),
            store_name: DEFAULT_LAYERFS_STORE_NAME.to_owned(),
            store_kind: LayerfsStoreKind::Sqlite,
            command_timeout: DEFAULT_LAYERFS_COMMAND_TIMEOUT,
            init_timeout: DEFAULT_LAYERFS_INIT_TIMEOUT,
            busy_timeout: Duration::from_secs(30),
            busy_poll_interval: Duration::from_millis(250),
        }
    }
}

/// Deterministic actor provenance passed via `--caller` on every LayerFS CLI call.
///
/// Provenance is strictly for audit/history (`file history --traversal provenance`),
/// never for authorization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayerfsCaller {
    System,
    Thread(ThreadId),
    TopicLead { topic_id: String, thread_id: ThreadId },
    TopicWorker { topic_id: String, thread_id: ThreadId },
    Custom(String),
}

impl LayerfsCaller {
    pub fn as_caller_string(&self) -> Result<String, WorkspaceBackendError> {
        match self {
            Self::System => Ok("system:cgear".to_owned()),
            Self::Thread(thread_id) => Ok(format!("thread:{}", sanitize_caller_segment(thread_id.as_str()))),
            Self::TopicLead { topic_id, thread_id } => Ok(format!(
                "topic:{}:lead:{}",
                sanitize_caller_segment(topic_id),
                sanitize_caller_segment(thread_id.as_str())
            )),
            Self::TopicWorker { topic_id, thread_id } => Ok(format!(
                "topic:{}:worker:{}",
                sanitize_caller_segment(topic_id),
                sanitize_caller_segment(thread_id.as_str())
            )),
            Self::Custom(raw) => validate_caller_value(raw),
        }
    }
}

impl fmt::Display for LayerfsCaller {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.as_caller_string() {
            Ok(s) => f.write_str(&s),
            Err(_) => f.write_str("invalid-caller"),
        }
    }
}

/// Result returned by [`LayerfsBackend::commit_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsCommitResult {
    pub commit: String,
    #[serde(default)]
    pub unchanged: bool,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
}

/// Live workspace state reported by LayerFS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayerfsWorkspaceHealth {
    Ready {
        branch: Option<String>,
        commit: Option<String>,
        branch_head: Option<String>,
        branch_moved: bool,
        changes_count: usize,
    },
    /// A mounted workspace is performing an operation, e.g. a turn-boundary commit.
    Busy {
        activity: Option<String>,
        op: Option<serde_json::Value>,
    },
    /// Normal idle state (e.g. 60s idle daemon exit or workspace currently unmounted).
    IdleOrUnmounted {
        reason: String,
        remediation: Option<String>,
    },
    /// Broken FUSE/NFS mount (EIO / transport endpoint disconnected).
    Broken {
        reason: String,
        remediation: Option<String>,
    },
    /// Store or host reached capacity limit.
    CapacityExceeded {
        reason: String,
        remediation: Option<String>,
    },
}

/// Structured error parsed from `layerfs --json` failure output (typically exit 125).
#[derive(Debug, Clone, PartialEq, Eq)]
struct LayerfsCliError {
    code: Option<String>,
    message: String,
    fix: Option<String>,
    exit_code: Option<i32>,
}

impl LayerfsCliError {
    fn is_not_found(&self) -> bool {
        self.code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("NotFound"))
    }

    fn is_already_exists(&self) -> bool {
        self.code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("AlreadyExists"))
    }

    fn is_capacity(&self) -> bool {
        self.code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("Capacity"))
    }

    fn is_unsupported(&self) -> bool {
        self.code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("Unsupported"))
    }

    fn is_broken_mount(&self) -> bool {
        if self
            .code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("Broken") || c.eq_ignore_ascii_case("EIO"))
        {
            return true;
        }
        let lower = self.message.to_ascii_lowercase();
        lower.contains("transport endpoint is not connected")
            || lower.contains("mount is broken")
            || lower.contains("enotconn")
            || lower.contains("input/output error")
    }

    fn is_unavailable(&self) -> bool {
        self.code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("Unavailable"))
    }

    fn formatted_message(&self) -> String {
        match (self.code.as_deref(), self.fix.as_deref()) {
            (Some(code), Some(fix)) => format!("{code}: {} ({fix})", self.message),
            (Some(code), None) => format!("{code}: {}", self.message),
            (None, Some(fix)) => format!("{} ({fix})", self.message),
            (None, None) => self.message.clone(),
        }
    }

    fn into_workspace_error(self, mount_path: Option<&str>) -> WorkspaceBackendError {
        if self.is_capacity() {
            return WorkspaceBackendError::CapacityExceeded {
                reason: self.message,
                remediation: self.fix,
            };
        }
        if self.is_broken_mount() {
            return WorkspaceBackendError::MountBroken {
                path: mount_path.unwrap_or("<unknown>").to_owned(),
                reason: self.message,
                remediation: self
                    .fix
                    .or_else(|| Some("unmount and remount the workspace".to_owned())),
            };
        }
        if let Some(path) = mount_path
            && (self.is_not_found() || self.is_unavailable())
        {
            return WorkspaceBackendError::MountUnavailable {
                path: path.to_owned(),
                reason: self.message,
                remediation: self
                    .fix
                    .or_else(|| Some("remount the LayerFS workspace before continuing".to_owned())),
            };
        }
        if self.is_unavailable() && mount_path.is_none() {
            return WorkspaceBackendError::Unavailable {
                backend: WorkspaceBackendKind::Layerfs,
                reason: self.formatted_message(),
            };
        }
        if self.is_unsupported() {
            return WorkspaceBackendError::Unsupported {
                backend: WorkspaceBackendKind::Layerfs,
                operation: self.formatted_message(),
            };
        }
        WorkspaceBackendError::CommandFailed(format!(
            "layerfs command failed (exit {:?}): {}",
            self.exit_code,
            self.formatted_message()
        ))
    }
}

/// Emit the canonical ignored-only `/.lww` policy for LayerFS workspaces.
///
/// Strictly limited to ignored/build artifacts (`%include .gitignore` and `/.git/index`).
/// Source files must never be added to `/.lww`.
pub fn build_ignored_only_lww_rules() -> String {
    IGNORED_ONLY_LWW_RULES.to_owned()
}

/// Validate that a `/.lww` policy contains only allowed ignored/build-artifact entries.
pub fn validate_ignored_only_lww_policy(content: &str) -> Result<(), WorkspaceBackendError> {
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line != "%include .gitignore" && line != "/.git/index" {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "refusing disallowed /.lww rule '{line}': only '%include .gitignore' and '/.git/index' are permitted (source files must never use LWW)"
            )));
        }
    }
    Ok(())
}

/// Derive a collision-resistant LayerFS project slug `<sanitized_basename>-<8hex_sha256>`.
pub fn derive_project_slug(canonical_repo_root: &Path) -> String {
    let base = canonical_repo_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("repo");
    let mut sanitized = String::with_capacity(base.len().min(32));
    let mut prev_dash = false;
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() {
            sanitized.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !sanitized.is_empty() {
            sanitized.push('-');
            prev_dash = true;
        }
        if sanitized.len() >= 32 {
            break;
        }
    }
    let trimmed = sanitized.trim_matches('-');
    let prefix = if trimmed.is_empty() { "repo" } else { trimmed };

    let mut hasher = Sha256::new();
    hasher.update(canonical_repo_root.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let hash8 = hex::encode(&digest[..4]);
    format!("{prefix}-{hash8}")
}

/// Classify a `layerfs workspace status --json --detail` result into an explicit health state.
pub fn classify_workspace_status(
    result: &Result<serde_json::Value, WorkspaceBackendError>,
) -> LayerfsWorkspaceHealth {
    match result {
        Ok(value) => {
            let state = value
                .get("state")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase());
            match state.as_deref() {
                Some("busy") => LayerfsWorkspaceHealth::Busy {
                    activity: value.get("activity").and_then(|v| v.as_str()).map(str::to_owned),
                    op: value.get("op").cloned(),
                },
                Some("broken") => LayerfsWorkspaceHealth::Broken {
                    reason: value
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("LayerFS mount reported broken state")
                        .to_owned(),
                    remediation: value
                        .get("fix")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned)
                        .or_else(|| Some("unmount and remount the workspace".to_owned())),
                },
                Some("idle") | Some("stopped") | Some("unmounted") => {
                    LayerfsWorkspaceHealth::IdleOrUnmounted {
                        reason: value
                            .get("reason")
                            .and_then(|v| v.as_str())
                            .unwrap_or("LayerFS daemon is idle or workspace is not mounted")
                            .to_owned(),
                        remediation: value
                            .get("fix")
                            .and_then(|v| v.as_str())
                            .map(str::to_owned)
                            .or_else(|| {
                                Some("remount the LayerFS workspace to resume".to_owned())
                            }),
                    }
                }
                Some("ready") => {
                    let changes_count = value
                        .get("changes_count")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize)
                        .or_else(|| {
                            value
                                .get("changes")
                                .and_then(|v| v.as_array())
                                .map(Vec::len)
                        })
                        .unwrap_or(0);
                    LayerfsWorkspaceHealth::Ready {
                        branch: value.get("branch").and_then(|v| v.as_str()).map(str::to_owned),
                        commit: value.get("commit").and_then(|v| v.as_str()).map(str::to_owned),
                        branch_head: value
                            .get("branch_head")
                            .and_then(|v| v.as_str())
                            .map(str::to_owned),
                        branch_moved: value
                            .get("branch_moved")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                        changes_count,
                    }
                }
                other => LayerfsWorkspaceHealth::IdleOrUnmounted {
                    reason: format!(
                        "unexpected or missing workspace status state: {}",
                        other.unwrap_or("<missing>")
                    ),
                    remediation: Some(
                        "inspect the workspace with `layerfs workspace doctor`".to_owned(),
                    ),
                },
            }
        }
        Err(WorkspaceBackendError::CapacityExceeded {
            reason,
            remediation,
        }) => LayerfsWorkspaceHealth::CapacityExceeded {
            reason: reason.clone(),
            remediation: remediation.clone(),
        },
        Err(WorkspaceBackendError::MountBroken {
            reason,
            remediation,
            ..
        }) => LayerfsWorkspaceHealth::Broken {
            reason: reason.clone(),
            remediation: remediation.clone(),
        },
        Err(WorkspaceBackendError::MountUnavailable {
            reason,
            remediation,
            ..
        }) => LayerfsWorkspaceHealth::IdleOrUnmounted {
            reason: reason.clone(),
            remediation: remediation.clone(),
        },
        Err(other) => LayerfsWorkspaceHealth::IdleOrUnmounted {
            reason: other.to_string(),
            remediation: Some("inspect the workspace with `layerfs workspace doctor`".to_owned()),
        },
    }
}

/// Optional LayerFS execution filesystem backend using the `layerfs` CLI.
#[derive(Clone)]
pub struct LayerfsBackend {
    config: LayerfsBackendConfig,
    store_init_lock: Arc<Mutex<()>>,
    project_init_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl fmt::Debug for LayerfsBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LayerfsBackend")
            .field("binary_path", &self.config.binary_path)
            .field("layerfs_root", &self.config.layerfs_root)
            .field("mounts_root", &self.config.mounts_root)
            .field("store_name", &self.config.store_name)
            .field("store_kind", &self.config.store_kind)
            .finish()
    }
}

impl LayerfsBackend {
    /// Construct a lazy backend handle. Performs no I/O and spawns no processes.
    pub fn new(config: LayerfsBackendConfig) -> Self {
        Self {
            config,
            store_init_lock: Arc::new(Mutex::new(())),
            project_init_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> &LayerfsBackendConfig {
        &self.config
    }

    /// Fork a child workspace from an existing parent LayerFS branch (Lead -> Worker / Arena).
    pub async fn prepare_child_workspace_from_parent(
        &self,
        parent_meta: &LayerfsBindingMeta,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        git_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let parent_meta = parent_meta.clone();
        let child_thread_id = child_thread_id.clone();
        let at_commit = at_commit.map(str::to_owned);
        let caller = caller.to_owned();
        let git_branch = git_branch.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            backend.prepare_child_from_parent_blocking(
                &parent_meta,
                &child_thread_id,
                at_commit.as_deref(),
                &caller,
                git_branch.as_deref(),
            )
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Commit uncommitted changes inside a mounted LayerFS workspace back to its branch.
    pub async fn commit_workspace(
        &self,
        binding: &WorkspaceBinding,
        message: &str,
        caller: &str,
    ) -> Result<LayerfsCommitResult, WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        let message = message.to_owned();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.commit_workspace_blocking(&binding, &message, &caller)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Remount an existing LayerFS branch binding at its managed mountpoint.
    pub async fn remount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || backend.remount_workspace_blocking(&binding, &caller))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Query file provenance history across parent/child branches (`--traversal provenance`).
    pub async fn file_history_provenance(
        &self,
        binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<LayerfsFileHistoryPage, WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        let rel_path = rel_path.to_owned();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.file_history_provenance_blocking(&binding, &rel_path, &caller)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Read-only check returning `Some(commit)` when the project is already initialized in the Store.
    pub async fn get_project_base_status(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = repo_root.to_owned();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.get_project_base_status_blocking(&repo_root, &caller)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Reclaim dead bytes from the configured LayerFS Store (`layerfs store compact`).
    pub async fn compact_store(
        &self,
        caller: &str,
    ) -> Result<LayerfsCompactResult, WorkspaceBackendError> {
        let backend = self.clone();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || backend.compact_store_blocking(&caller))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Unmount a LayerFS workspace while preserving its branch and committed state in the Store.
    pub async fn unmount_workspace_preserve_branch(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || backend.unmount_workspace_blocking(&binding, &caller))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    /// Query and classify the live health status of a LayerFS binding.
    pub fn check_workspace_health(
        &self,
        meta: &LayerfsBindingMeta,
        root_path: &str,
        caller: &str,
    ) -> LayerfsWorkspaceHealth {
        self.probe_workspace_health(meta, root_path, caller, self.config.command_timeout)
    }

    fn probe_workspace_health(
        &self,
        meta: &LayerfsBindingMeta,
        root_path: &str,
        caller: &str,
        timeout: Duration,
    ) -> LayerfsWorkspaceHealth {
        if let Err(err) = self.ensure_supported_store_kind() {
            return LayerfsWorkspaceHealth::IdleOrUnmounted {
                reason: err.to_string(),
                remediation: None,
            };
        }
        // Probe the mount root metadata first so Linux EIO / ENOTCONN is detected immediately.
        #[cfg(unix)]
        if let Err(io_err) = fs::symlink_metadata(root_path)
            && matches!(io_err.raw_os_error(), Some(libc::EIO) | Some(libc::ENOTCONN))
        {
            return LayerfsWorkspaceHealth::Broken {
                reason: format!("mountpoint returned OS error: {io_err}"),
                remediation: Some("unmount and remount the workspace".to_owned()),
            };
        }
        let res = self.run_json_command(
            &["workspace", "status", &meta.workspace_handle],
            caller,
            timeout,
            Some(root_path),
        );
        classify_workspace_status(&res)
    }

    fn ensure_supported_store_kind(&self) -> Result<(), WorkspaceBackendError> {
        if self.config.store_kind != LayerfsStoreKind::Sqlite {
            return Err(WorkspaceBackendError::Unsupported {
                backend: WorkspaceBackendKind::Layerfs,
                operation: format!(
                    "LayerFS store kind {:?} (only sqlite is supported in this phase; postgres is reserved for a later phase)",
                    self.config.store_kind
                ),
            });
        }
        Ok(())
    }

    fn project_ref(&self, slug: &str) -> String {
        format!("{}/{slug}", self.config.store_name)
    }

    fn project_lock(&self, project_ref: &str) -> Arc<Mutex<()>> {
        let mut map = self
            .project_init_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.entry(project_ref.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn run_raw_cli(
        &self,
        args: &[&str],
        caller: &str,
        timeout: Duration,
    ) -> Result<serde_json::Value, LayerfsCliError> {
        let caller = validate_caller_value(caller).map_err(|err| LayerfsCliError {
            code: Some("InvalidInput".to_owned()),
            message: err.to_string(),
            fix: None,
            exit_code: None,
        })?;
        // Safety rail: never invoke `layerfs branch merge` on repositories containing `.git/`.
        if args.len() >= 2 && args[0] == "branch" && args[1] == "merge" {
            return Err(LayerfsCliError {
                code: Some("Unsupported".to_owned()),
                message: "layerfs branch merge is forbidden for Git-backed C-Gear workspaces"
                    .to_owned(),
                fix: Some("merge branches using Git / PRs instead".to_owned()),
                exit_code: None,
            });
        }

        let mut cmd = Command::new(&self.config.binary_path);
        cmd.env("LAYERFS_ROOT", &self.config.layerfs_root);
        cmd.args(args);
        cmd.args(["--caller", &caller, "--json", "--detail"]);

        let label = format!("layerfs {}", args.join(" "));
        let output =
            run_command_with_timeout(&mut cmd, timeout, MAX_CLI_OUTPUT_BYTES, &label).map_err(
                |message| {
                    let is_timeout = message.to_ascii_lowercase().contains("timed out");
                    LayerfsCliError {
                        // Do not map CLI timeouts to `Unavailable`/`MountUnavailable`:
                        // a timed-out commit must never be mistaken for an unmounted workspace.
                        code: if is_timeout {
                            None
                        } else {
                            Some("Unavailable".to_owned())
                        },
                        message,
                        fix: None,
                        exit_code: None,
                    }
                },
            )?;

        let stdout_str = String::from_utf8_lossy(&output.stdout);
        let stderr_str = String::from_utf8_lossy(&output.stderr);

        if output.status.success() {
            let trimmed = stdout_str.trim();
            if trimmed.is_empty() {
                return Ok(serde_json::json!({}));
            }
            return serde_json::from_str(trimmed).map_err(|err| LayerfsCliError {
                code: None,
                message: format!("invalid JSON from `{label}`: {err}: {}", truncate_snippet(trimmed)),
                fix: None,
                exit_code: output.status.code(),
            });
        }

        Err(parse_cli_error(
            &stdout_str,
            &stderr_str,
            output.status.code(),
            &label,
        ))
    }

    fn run_json_command(
        &self,
        args: &[&str],
        caller: &str,
        timeout: Duration,
        mount_path: Option<&str>,
    ) -> Result<serde_json::Value, WorkspaceBackendError> {
        self.run_raw_cli(args, caller, timeout)
            .map_err(|err| err.into_workspace_error(mount_path))
    }

    fn ensure_home_and_store_blocking(&self) -> Result<(), WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let _guard = self.store_init_lock.lock().unwrap_or_else(|e| e.into_inner());
        let sys_caller = LayerfsCaller::System.as_caller_string()?;

        fs::create_dir_all(&self.config.layerfs_root).map_err(|err| {
            WorkspaceBackendError::Io(format!(
                "failed to create layerfs root {}: {err}",
                self.config.layerfs_root.display()
            ))
        })?;

        match self.run_raw_cli(&["home", "init"], &sys_caller, self.config.command_timeout) {
            Ok(_) => {}
            Err(err) if err.is_already_exists() => {}
            Err(err) => return Err(err.into_workspace_error(None)),
        }

        match self.run_raw_cli(
            &["store", "get", &self.config.store_name],
            &sys_caller,
            self.config.command_timeout,
        ) {
            Ok(val) => self.validate_store_engine(&val),
            Err(err) if err.is_not_found() => {
                match self.run_raw_cli(
                    &["store", "create", &self.config.store_name],
                    &sys_caller,
                    self.config.command_timeout,
                ) {
                    Ok(val) => {
                        if val.get("engine").is_some() {
                            self.validate_store_engine(&val)
                        } else {
                            let confirm = self
                                .run_raw_cli(
                                    &["store", "get", &self.config.store_name],
                                    &sys_caller,
                                    self.config.command_timeout,
                                )
                                .map_err(|e| e.into_workspace_error(None))?;
                            self.validate_store_engine(&confirm)
                        }
                    }
                    Err(create_err) if create_err.is_already_exists() => {
                        let val = self
                            .run_raw_cli(
                                &["store", "get", &self.config.store_name],
                                &sys_caller,
                                self.config.command_timeout,
                            )
                            .map_err(|e| e.into_workspace_error(None))?;
                        self.validate_store_engine(&val)
                    }
                    Err(create_err) => Err(create_err.into_workspace_error(None)),
                }
            }
            Err(err) => Err(err.into_workspace_error(None)),
        }
    }

    fn validate_store_engine(&self, store_val: &serde_json::Value) -> Result<(), WorkspaceBackendError> {
        let engine = store_val.get("engine").and_then(|v| v.as_str());
        let expected = match self.config.store_kind {
            LayerfsStoreKind::Sqlite => "sqlite",
            LayerfsStoreKind::Postgres => "postgres",
        };
        if engine != Some(expected) {
            return Err(WorkspaceBackendError::Unsupported {
                backend: WorkspaceBackendKind::Layerfs,
                operation: format!(
                    "LayerFS store '{}' engine '{}' does not match configured store kind '{expected}'",
                    self.config.store_name,
                    engine.unwrap_or("<missing>")
                ),
            });
        }
        Ok(())
    }

    fn ensure_project_initialized_blocking(
        &self,
        repo_root: &Path,
    ) -> Result<(PathBuf, String), WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let canonical = preflight_repository_not_linked_worktree(repo_root)?;
        let slug = derive_project_slug(&canonical);
        let project_ref = self.project_ref(&slug);

        self.ensure_home_and_store_blocking()?;

        let lock = self.project_lock(&project_ref);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let sys_caller = LayerfsCaller::System.as_caller_string()?;

        match self.run_raw_cli(
            &["project", "get", &project_ref],
            &sys_caller,
            self.config.command_timeout,
        ) {
            Ok(_) => return Ok((canonical, project_ref)),
            Err(err) if err.is_not_found() => {}
            Err(err) => return Err(err.into_workspace_error(None)),
        }

        // Enforce clean working tree right before importing the base snapshot.
        preflight_clean_working_tree(&canonical)?;

        let folder = canonical.to_string_lossy().into_owned();
        match self.run_raw_cli(
            &["project", "init", &project_ref, &folder],
            &sys_caller,
            self.config.init_timeout,
        ) {
            Ok(_) => {
                // Re-check cleanliness after import so concurrent edits cannot pollute the shared base.
                if let Err(err) = preflight_clean_working_tree(&canonical) {
                    let _ = self.run_raw_cli(
                        &["project", "delete", &project_ref],
                        &sys_caller,
                        self.config.command_timeout,
                    );
                    return Err(err);
                }
                Ok((canonical, project_ref))
            }
            Err(err) if err.is_already_exists() => Ok((canonical, project_ref)),
            Err(err) => Err(err.into_workspace_error(None)),
        }
    }

    fn prepare_mount_dir(&self, thread_id: &ThreadId) -> Result<PathBuf, WorkspaceBackendError> {
        self.prepare_named_mount_dir(&worktree_directory_name(thread_id))
    }

    fn prepare_named_mount_dir(&self, name: &str) -> Result<PathBuf, WorkspaceBackendError> {
        fs::create_dir_all(&self.config.mounts_root).map_err(|err| {
            WorkspaceBackendError::Io(format!(
                "failed to create LayerFS mounts root {}: {err}",
                self.config.mounts_root.display()
            ))
        })?;
        let canonical_root = fs::canonicalize(&self.config.mounts_root).map_err(|err| {
            WorkspaceBackendError::Io(format!(
                "failed to resolve LayerFS mounts root {}: {err}",
                self.config.mounts_root.display()
            ))
        })?;
        let target = canonical_root.join(name);
        if !lexical_is_strict_child(&target, &canonical_root) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "computed mount path {} escapes mounts root {}",
                target.display(),
                canonical_root.display()
            )));
        }
        validate_or_create_empty_mount_dir(&target)?;
        Ok(target)
    }

    fn cleanup_failed_prepare(
        &self,
        project_ref: &str,
        lfs_branch: &str,
        workspace_handle: Option<&str>,
        mount_dir: Option<&Path>,
    ) {
        let sys_caller = "system:cgear";
        if let Some(handle) = workspace_handle {
            let _ = self.run_raw_cli(
                &["workspace", "unmount", handle],
                sys_caller,
                self.config.command_timeout,
            );
        }
        let _ = self.run_raw_cli(
            &["branch", "remove", project_ref, lfs_branch],
            sys_caller,
            self.config.command_timeout,
        );
        if let Some(dir) = mount_dir
            && self.is_under_mounts_root_lexical(dir)
        {
            let _ = fs::remove_dir(dir);
        }
    }

    fn is_under_mounts_root_lexical(&self, path: &Path) -> bool {
        let root = fs::canonicalize(&self.config.mounts_root)
            .unwrap_or_else(|_| self.config.mounts_root.clone());
        let root_norm = lexical_normalize(&root);
        let path_norm = lexical_normalize(path);
        if lexical_is_strict_child(&path_norm, &root_norm) {
            return true;
        }
        // Also accept uncanonicalized mounts_root prefix when tests pass a symlinked parent.
        let raw_root_norm = lexical_normalize(&self.config.mounts_root);
        lexical_is_strict_child(&path_norm, &raw_root_norm)
    }

    fn fork_and_mount(
        &self,
        project_ref: &str,
        parent_branch: &str,
        at_commit: Option<&str>,
        thread_id: &ThreadId,
        branch_prefix: &str,
        caller: &str,
    ) -> Result<(PathBuf, LayerfsBindingMeta), WorkspaceBackendError> {
        let lfs_branch = unique_layerfs_name(branch_prefix, thread_id);
        let base = self.fork_branch(project_ref, parent_branch, &lfs_branch, at_commit, caller)?;
        self.mount_fork(project_ref, parent_branch, lfs_branch, base, thread_id, caller)
    }

    fn fork_branch(
        &self,
        project_ref: &str,
        parent_branch: &str,
        lfs_branch: &str,
        at_commit: Option<&str>,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        let mut fork_args = vec!["branch", "fork", project_ref, lfs_branch, parent_branch];
        if let Some(commit) = at_commit {
            let trimmed = commit.trim();
            if trimmed.is_empty() {
                return Err(WorkspaceBackendError::CommandFailed(
                    "layerfs fork --at commit must not be empty".to_owned(),
                ));
            }
            fork_args.push("--at");
            fork_args.push(trimmed);
        }
        let fork_val = self.run_json_command(&fork_args, caller, self.config.command_timeout, None)?;
        Ok(fork_val.get("commit").and_then(|v| v.as_str()).map(str::to_owned))
    }

    fn mount_fork(
        &self,
        project_ref: &str,
        parent_branch: &str,
        lfs_branch: String,
        base_layerfs_commit: Option<String>,
        thread_id: &ThreadId,
        caller: &str,
    ) -> Result<(PathBuf, LayerfsBindingMeta), WorkspaceBackendError> {
        let ws_name = unique_layerfs_name("cgear", thread_id);
        let mount_dir = match self.prepare_mount_dir(thread_id) {
            Ok(dir) => dir,
            Err(err) => {
                self.cleanup_failed_prepare(project_ref, &lfs_branch, None, None);
                return Err(err);
            }
        };
        let mount_dir_str = mount_dir.to_string_lossy().into_owned();
        let expected_handle = format!("host:{ws_name}");
        let mount_val = match self.run_json_command(
            &[
                "workspace",
                "mount",
                project_ref,
                &lfs_branch,
                "--host",
                "--path",
                &mount_dir_str,
                "--name",
                &ws_name,
            ],
            caller,
            self.config.command_timeout,
            Some(&mount_dir_str),
        ) {
            Ok(val) => val,
            Err(err) => {
                // Best-effort unmount handles timeouts or malformed success responses
                // where the daemon may already have mounted the workspace.
                self.cleanup_failed_prepare(
                    project_ref,
                    &lfs_branch,
                    Some(&expected_handle),
                    Some(&mount_dir),
                );
                return Err(err);
            }
        };

        let workspace_handle = mount_val
            .get("workspace")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or(expected_handle);
        let workspace_id = mount_val
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let mount_commit = mount_val
            .get("commit")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or(base_layerfs_commit);

        let meta = LayerfsBindingMeta {
            store: self.config.store_name.clone(),
            store_kind: Some(self.config.store_kind),
            project: project_ref.to_owned(),
            branch: lfs_branch,
            parent_branch: Some(parent_branch.to_owned()),
            workspace_handle,
            workspace_id,
            caller: Some(caller.to_owned()),
            base_layerfs_commit: mount_commit,
            last_commit_id: None,
        };
        Ok((mount_dir, meta))
    }

    fn restore_snapshot_blocking(
        &self,
        binding: &WorkspaceBinding,
        thread_id: &ThreadId,
        commit: &str,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let old = require_layerfs_meta(binding)?;
        let branch = unique_layerfs_name("thread", thread_id);
        let base = self.fork_branch(&old.project, &old.branch, &branch, Some(commit), caller)?;
        // Unmount destroys the writable overlay. Preserve it on the old branch until
        // the replacement is verified and its binding has been durably published.
        let detach = || {
            if base.as_deref() != Some(commit) {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "LayerFS fork did not return requested snapshot {commit}"
                )));
            }
            self.commit_workspace_blocking(binding, "cgear: before rollback", caller)?;
            self.run_json_command(
                &["workspace", "unmount", &old.workspace_handle],
                caller,
                self.config.command_timeout,
                Some(&binding.root_path),
            )?;
            Ok(())
        };
        if let Err(err) = detach() {
            self.cleanup_failed_prepare(&old.project, &branch, None, None);
            return Err(err);
        }

        let (path, meta) = self.mount_fork(&old.project, &old.branch, branch, base, thread_id, caller)?;
        let mut restored = binding.clone();
        restored.layerfs = Some(meta);
        let meta = restored.layerfs.as_ref().unwrap();
        let finish = || {
            if meta.base_layerfs_commit.as_deref() != Some(commit) {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "LayerFS mount did not restore requested snapshot {commit}"
                )));
            }
            self.verify_live_workspace_binding(meta, &binding.root_path, caller)?;
            self.commit_workspace_blocking(&restored, "cgear: checkpoint rollback", caller)
        };
        match finish() {
            Ok(result) => {
                restored.layerfs.as_mut().unwrap().last_commit_id = Some(result.commit);
                Ok(restored)
            }
            Err(err) => {
                self.cleanup_failed_prepare(&meta.project, &meta.branch, Some(&meta.workspace_handle), Some(&path));
                Err(err)
            }
        }
    }

    fn prepare_worktree_blocking(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let (canonical, project_ref) =
            self.ensure_project_initialized_blocking(Path::new(repo_root))?;
        let branch = requested_branch(&canonical, thread_id, new_branch)?;
        let base_commit = resolve_base_commit(&canonical, base_ref)?;
        let named_ref = base_ref.map(str::trim).filter(|s| !s.is_empty());

        let branch_ref = format!("refs/heads/{branch}");
        if git_succeeds(&canonical, &["show-ref", "--verify", "--quiet", &branch_ref]) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "branch {branch} already exists in {}",
                canonical.display()
            )));
        }

        let caller = LayerfsCaller::Thread(thread_id.clone()).as_caller_string()?;
        let (mount_dir, mut meta) =
            self.fork_and_mount(&project_ref, "main", None, thread_id, "thread", &caller)?;

        let git_result = (|| -> Result<(String, String, String), WorkspaceBackendError> {
            sync_host_commit_into_mount(&canonical, &mount_dir, &base_commit, named_ref)?;
            // Host namespace is authoritative; `-B` handles stale refs left in the imported snapshot.
            let out = run_git_output(
                &mount_dir,
                &["checkout", "--no-track", "-B", &branch, &base_commit],
            )
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !out.status.success() {
                let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "git checkout -B {branch} failed in LayerFS mount: {detail}"
                )));
            }
            verify_checked_out_branch_and_head(&mount_dir, &branch, &base_commit)?;
            let commit_id = self.persist_prepared_checkout(
                &meta.workspace_handle,
                &mount_dir,
                &caller,
            )?;
            Ok((branch, base_commit, commit_id))
        })();

        match git_result {
            Ok((branch, base_commit, init_commit)) => {
                meta.last_commit_id = Some(init_commit.clone());
                meta.base_layerfs_commit = Some(init_commit);
                Ok(WorkspaceBinding {
                    mode: WorkspaceMode::Worktree,
                    backend: WorkspaceBackendKind::Layerfs,
                    root_path: mount_dir.to_string_lossy().into_owned(),
                    branch: Some(branch),
                    base_commit: Some(base_commit),
                    repositories: Vec::new(),
                    layerfs: Some(meta),
                })
            }
            Err(err) => {
                self.cleanup_failed_prepare(
                    &project_ref,
                    &meta.branch,
                    Some(&meta.workspace_handle),
                    Some(&mount_dir),
                );
                Err(err)
            }
        }
    }

    fn prepare_child_from_parent_blocking(
        &self,
        parent_meta: &LayerfsBindingMeta,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        git_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let (mount_dir, mut meta) = self.fork_and_mount(
            &parent_meta.project,
            &parent_meta.branch,
            at_commit,
            child_thread_id,
            "worker",
            caller,
        )?;

        let git_result = (|| -> Result<(Option<String>, Option<String>, Option<String>), WorkspaceBackendError> {
            let inside = run_git_output(&mount_dir, &["rev-parse", "--is-inside-work-tree"])
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !inside.status.success() || String::from_utf8_lossy(&inside.stdout).trim() != "true" {
                return Ok((None, None, None));
            }
            let (branch, init_commit) = if let Some(requested) = git_branch {
                let branch = requested_branch(&mount_dir, child_thread_id, Some(requested))?;
                let out = run_git_output(&mount_dir, &["checkout", "--no-track", "-b", &branch])
                    .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
                if !out.status.success() {
                    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                    return Err(WorkspaceBackendError::CommandFailed(format!(
                        "git checkout -b {branch} failed in child LayerFS mount: {detail}"
                    )));
                }
                let commit_id = self.persist_prepared_checkout(
                    &meta.workspace_handle,
                    &mount_dir,
                    caller,
                )?;
                (Some(branch), Some(commit_id))
            } else {
                (
                    run_git_stdout(&mount_dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok(),
                    None,
                )
            };
            let head_commit = run_git_stdout(&mount_dir, &["rev-parse", "--verify", "HEAD^{commit}"]).ok();
            Ok((branch, head_commit, init_commit))
        })();

        match git_result {
            Ok((branch, base_commit, init_commit)) => {
                if let Some(commit_id) = init_commit {
                    meta.last_commit_id = Some(commit_id.clone());
                    meta.base_layerfs_commit = Some(commit_id);
                }
                Ok(WorkspaceBinding {
                    mode: WorkspaceMode::Worktree,
                    backend: WorkspaceBackendKind::Layerfs,
                    root_path: mount_dir.to_string_lossy().into_owned(),
                    branch,
                    base_commit,
                    repositories: Vec::new(),
                    layerfs: Some(meta),
                })
            }
            Err(err) => {
                self.cleanup_failed_prepare(
                    &parent_meta.project,
                    &meta.branch,
                    Some(&meta.workspace_handle),
                    Some(&mount_dir),
                );
                Err(err)
            }
        }
    }

    fn checkout_existing_branch_blocking(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let (canonical, project_ref) =
            self.ensure_project_initialized_blocking(Path::new(repo_root))?;
        let branch = requested_branch(&canonical, thread_id, Some(branch))?;
        let expected = normalize_pinned_sha(expected_sha)
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        verify_pinned_commit(&canonical, &expected)
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        let branch_ref = format!("refs/heads/{branch}");
        let host_branch_spec = format!("{branch_ref}^{{commit}}");
        let host_branch_sha = run_git_stdout(
            &canonical,
            &["rev-parse", "--verify", "--quiet", &host_branch_spec],
        )
        .map_err(|_| {
            WorkspaceBackendError::CommandFailed(format!(
                "local branch '{branch}' does not exist in {}",
                canonical.display()
            ))
        })?
        .to_ascii_lowercase();
        if host_branch_sha != expected {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "local branch '{branch}' moved in {}: expected {expected}, found {host_branch_sha}",
                canonical.display()
            )));
        }

        let caller = LayerfsCaller::Thread(thread_id.clone()).as_caller_string()?;
        let (mount_dir, mut meta) =
            self.fork_and_mount(&project_ref, "main", None, thread_id, "thread", &caller)?;

        let git_result = (|| -> Result<(String, String, String), WorkspaceBackendError> {
            sync_host_commit_into_mount(&canonical, &mount_dir, &expected, Some(&branch_ref))?;
            // Use `-B <branch> <sha>` (never `checkout -- <branch>`, which is pathspec syntax).
            let out = run_git_output(&mount_dir, &["checkout", "-B", &branch, &expected])
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !out.status.success() {
                let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "git checkout -B {branch} {expected} failed in LayerFS mount: {detail}"
                )));
            }
            verify_checked_out_branch_and_head(&mount_dir, &branch, &expected)?;
            let commit_id = self.persist_prepared_checkout(
                &meta.workspace_handle,
                &mount_dir,
                &caller,
            )?;
            Ok((branch, expected, commit_id))
        })();

        match git_result {
            Ok((branch, expected, init_commit)) => {
                meta.last_commit_id = Some(init_commit.clone());
                meta.base_layerfs_commit = Some(init_commit);
                Ok(WorkspaceBinding {
                    mode: WorkspaceMode::Worktree,
                    backend: WorkspaceBackendKind::Layerfs,
                    root_path: mount_dir.to_string_lossy().into_owned(),
                    branch: Some(branch),
                    base_commit: Some(expected),
                    repositories: Vec::new(),
                    layerfs: Some(meta),
                })
            }
            Err(err) => {
                self.cleanup_failed_prepare(
                    &project_ref,
                    &meta.branch,
                    Some(&meta.workspace_handle),
                    Some(&mount_dir),
                );
                Err(err)
            }
        }
    }

    fn persist_prepared_checkout(
        &self,
        workspace_handle: &str,
        mount_dir: &Path,
        caller: &str,
    ) -> Result<String, WorkspaceBackendError> {
        let mount_str = mount_dir.to_string_lossy();
        let val = self.run_json_command(
            &[
                "workspace",
                "commit",
                workspace_handle,
                "-m",
                "cgear: initialize workspace checkout",
            ],
            caller,
            self.config.command_timeout,
            Some(&mount_str),
        )?;
        val.get("commit")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .ok_or_else(|| {
                WorkspaceBackendError::CommandFailed(
                    "layerfs workspace commit response missing `commit` field".to_owned(),
                )
            })
    }

    fn commit_workspace_blocking(
        &self,
        binding: &WorkspaceBinding,
        message: &str,
        caller: &str,
    ) -> Result<LayerfsCommitResult, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let meta = require_layerfs_meta(binding)?;
        let val = self.run_json_command(
            &["workspace", "commit", &meta.workspace_handle, "-m", message],
            caller,
            self.config.command_timeout,
            Some(&binding.root_path),
        )?;
        let commit = val
            .get("commit")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                WorkspaceBackendError::CommandFailed(
                    "layerfs workspace commit response missing `commit` field".to_owned(),
                )
            })?
            .to_owned();
        Ok(LayerfsCommitResult {
            commit,
            unchanged: val
                .get("unchanged")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            branch: val.get("branch").and_then(|v| v.as_str()).map(str::to_owned),
            parent: val.get("parent").and_then(|v| v.as_str()).map(str::to_owned),
        })
    }

    fn remount_workspace_blocking(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let caller = validate_caller_value(caller)?;
        let meta = require_layerfs_meta(binding)?;
        let ws_name = meta
            .workspace_handle
            .strip_prefix("host:")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                WorkspaceBackendError::CommandFailed(format!(
                    "invalid LayerFS host workspace handle '{}'",
                    meta.workspace_handle
                ))
            })?;
        let mount_path = PathBuf::from(&binding.root_path);
        if !self.is_under_mounts_root_lexical(&mount_path) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "refusing to remount path outside mounts root: {}",
                mount_path.display()
            )));
        }

        let mount_str = mount_path.to_string_lossy().into_owned();
        match self.check_workspace_health(meta, &binding.root_path, &caller) {
            LayerfsWorkspaceHealth::Busy { .. } => {
                return Err(WorkspaceBackendError::MountUnavailable {
                    path: binding.root_path.clone(),
                    reason: "cannot remount a busy LayerFS workspace".to_owned(),
                    remediation: Some("retry after the active operation completes".to_owned()),
                });
            }
            LayerfsWorkspaceHealth::Ready {
                commit,
                branch_head,
                ..
            } => {
                // On explicit recovery remount, adopt a refreshed live workspace_id when
                // path, project, and branch all match.
                let live_id =
                    self.verify_live_workspace_binding_inner(meta, &mount_str, &caller, true)?;
                let mut updated_meta = meta.clone();
                if let Some(id) = live_id {
                    updated_meta.workspace_id = Some(id);
                }
                if let Some(c) = branch_head.or(commit) {
                    updated_meta.last_commit_id = Some(c);
                }
                updated_meta.caller = Some(caller);
                let mut updated = binding.clone();
                updated.layerfs = Some(updated_meta);
                return Ok(updated);
            }
            LayerfsWorkspaceHealth::Broken { .. } => {
                if let Err(err) = self.run_raw_cli(
                    &["workspace", "unmount", &meta.workspace_handle],
                    &caller,
                    self.config.command_timeout,
                ) {
                    tracing::warn!(
                        workspace = %meta.workspace_handle,
                        error = %err.formatted_message(),
                        "best-effort unmount of broken LayerFS workspace failed before remount"
                    );
                }
            }
            LayerfsWorkspaceHealth::IdleOrUnmounted { .. } => {}
            LayerfsWorkspaceHealth::CapacityExceeded {
                reason,
                remediation,
            } => {
                return Err(WorkspaceBackendError::CapacityExceeded {
                    reason,
                    remediation,
                });
            }
        }

        validate_or_create_empty_mount_dir(&mount_path)?;
        let val = self.run_json_command(
            &[
                "workspace",
                "mount",
                &meta.project,
                &meta.branch,
                "--host",
                "--path",
                &mount_str,
                "--name",
                ws_name,
            ],
            &caller,
            self.config.command_timeout,
            Some(&mount_str),
        )?;
        let mut updated_meta = meta.clone();
        updated_meta.workspace_handle = val
            .get("workspace")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| meta.workspace_handle.clone());
        updated_meta.workspace_id = val
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or_else(|| meta.workspace_id.clone());
        if let Some(commit) = val.get("commit").and_then(|v| v.as_str()) {
            updated_meta.base_layerfs_commit = Some(commit.to_owned());
            updated_meta.last_commit_id = Some(commit.to_owned());
        }
        updated_meta.caller = Some(caller.clone());
        self.verify_live_workspace_binding(&updated_meta, &mount_str, &caller)?;
        let mut updated = binding.clone();
        updated.layerfs = Some(updated_meta);
        Ok(updated)
    }

    fn refresh_project_base_blocking(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<String, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let caller = validate_caller_value(caller)?;
        let canonical = preflight_repository_not_linked_worktree(Path::new(repo_root))?;
        let slug = derive_project_slug(&canonical);
        let project_ref = self.project_ref(&slug);

        self.ensure_home_and_store_blocking()?;

        let lock = self.project_lock(&project_ref);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        preflight_clean_working_tree(&canonical)?;

        let project_val = match self.run_raw_cli(
            &["project", "get", &project_ref],
            &caller,
            self.config.command_timeout,
        ) {
            Ok(val) => Some(val),
            Err(err) if err.is_not_found() => None,
            Err(err) => return Err(err.into_workspace_error(None)),
        };

        let Some(proj_val) = project_val else {
            let folder = canonical.to_string_lossy().into_owned();
            let init_val = self.run_json_command(
                &["project", "init", &project_ref, &folder],
                &caller,
                self.config.init_timeout,
                None,
            )?;
            if let Err(err) = preflight_clean_working_tree(&canonical) {
                let _ = self.run_raw_cli(
                    &["project", "delete", &project_ref],
                    &caller,
                    self.config.command_timeout,
                );
                return Err(err);
            }
            if let Some(commit) = init_val.get("commit").and_then(|v| v.as_str()) {
                return Ok(commit.to_owned());
            }
            let get_val = self.run_json_command(
                &["project", "get", &project_ref],
                &caller,
                self.config.command_timeout,
                None,
            )?;
            return get_val
                .get("commit")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
                .ok_or_else(|| {
                    WorkspaceBackendError::CommandFailed(
                        "layerfs project init/get response missing `commit` field".to_owned(),
                    )
                });
        };

        let main_head = match proj_val.get("commit").and_then(|v| v.as_str()) {
            Some(c) if !c.trim().is_empty() => c.to_owned(),
            _ => {
                let br_val = self.run_json_command(
                    &["branch", "get", &project_ref, "main"],
                    &caller,
                    self.config.command_timeout,
                    None,
                )?;
                br_val
                    .get("commit")
                    .and_then(|v| v.as_str())
                    .filter(|c| !c.trim().is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| {
                        WorkspaceBackendError::CommandFailed(
                            "layerfs main branch response missing `commit` field".to_owned(),
                        )
                    })?
            }
        };

        let head_sha = run_git_stdout(&canonical, &["rev-parse", "--verify", "HEAD^{commit}"])
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        let head_branch =
            run_git_stdout(&canonical, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
        let named_ref = head_branch.as_deref().map(|b| format!("refs/heads/{b}"));

        let nonce = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let refresh_branch = format!("refresh-{nonce}");
        let ws_name = format!("cgear-refresh-{nonce}");
        let expected_handle = format!("host:{ws_name}");

        self.run_json_command(
            &[
                "branch",
                "fork",
                &project_ref,
                &refresh_branch,
                "main",
                "--at",
                &main_head,
            ],
            &caller,
            self.config.command_timeout,
            None,
        )?;

        let mount_dir = match self.prepare_named_mount_dir(&format!(".refresh-{nonce}")) {
            Ok(dir) => dir,
            Err(err) => {
                self.cleanup_failed_prepare(&project_ref, &refresh_branch, None, None);
                return Err(err);
            }
        };

        struct RefreshGuard<'a> {
            backend: &'a LayerfsBackend,
            project_ref: &'a str,
            branch: &'a str,
            handle: String,
            mount_dir: PathBuf,
        }
        impl Drop for RefreshGuard<'_> {
            fn drop(&mut self) {
                self.backend.cleanup_failed_prepare(
                    self.project_ref,
                    self.branch,
                    Some(&self.handle),
                    Some(&self.mount_dir),
                );
            }
        }

        let mut guard = RefreshGuard {
            backend: self,
            project_ref: &project_ref,
            branch: &refresh_branch,
            handle: expected_handle,
            mount_dir: mount_dir.clone(),
        };

        let mount_str = mount_dir.to_string_lossy().into_owned();
        let mount_val = self.run_json_command(
            &[
                "workspace",
                "mount",
                &project_ref,
                &refresh_branch,
                "--host",
                "--path",
                &mount_str,
                "--name",
                &ws_name,
            ],
            &caller,
            self.config.command_timeout,
            Some(&mount_str),
        )?;
        if let Some(handle) = mount_val.get("workspace").and_then(|v| v.as_str()) {
            guard.handle = handle.to_owned();
        }

        sync_host_commit_into_mount(&canonical, &mount_dir, &head_sha, named_ref.as_deref())?;
        let checkout_args: Vec<&str> = if let Some(ref b) = head_branch {
            vec!["checkout", "--no-track", "-B", b.as_str(), &head_sha]
        } else {
            vec!["checkout", "--detach", &head_sha]
        };
        let out = run_git_output(&mount_dir, &checkout_args)
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        if !out.status.success() {
            let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "git checkout failed during LayerFS base refresh: {detail}"
            )));
        }
        let reset = run_git_output(&mount_dir, &["reset", "--hard", &head_sha])
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        if !reset.status.success() {
            let detail = String::from_utf8_lossy(&reset.stderr).trim().to_owned();
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "git reset --hard failed during LayerFS base refresh: {detail}"
            )));
        }
        // Wipe stale ignored files/dirs before re-syncing current host warm caches (preserves .git/ and tracked files).
        let clean = run_git_output(&mount_dir, &["clean", "-fdx"])
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
        if !clean.status.success() {
            let detail = String::from_utf8_lossy(&clean.stderr).trim().to_owned();
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "git clean -fdx failed during LayerFS base refresh: {detail}"
            )));
        }
        sync_ignored_entries(&canonical, &mount_dir)?;

        let short_sha: String = head_sha.chars().take(12).collect();
        let commit_msg = format!("cgear: refresh base from {short_sha}");
        let commit_val = self.run_json_command(
            &["workspace", "commit", &guard.handle, "-m", &commit_msg],
            &caller,
            self.config.init_timeout,
            Some(&mount_str),
        )?;
        let commit_id = commit_val
            .get("commit")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                WorkspaceBackendError::CommandFailed(
                    "layerfs workspace commit response missing `commit` field".to_owned(),
                )
            })?
            .to_owned();

        let publish_val = self.run_json_command(
            &[
                "branch",
                "publish",
                &project_ref,
                &refresh_branch,
                "--at",
                &commit_id,
                "--expected",
                &main_head,
            ],
            &caller,
            self.config.command_timeout,
            None,
        )?;
        let published_commit = publish_val
            .get("commit")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or(commit_id);
        Ok(published_commit)
    }

    fn file_history_provenance_blocking(
        &self,
        binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<LayerfsFileHistoryPage, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let meta = require_layerfs_meta(binding)?;
        let project_path = normalize_project_path(rel_path)?;
        let mut entries = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();
        let mut truncated = false;
        for page_idx in 0..MAX_PAGINATION_PAGES {
            let mut args = vec![
                "file",
                "history",
                &meta.project,
                &meta.branch,
                &project_path,
                "--traversal",
                "provenance",
            ];
            if let Some(ref c) = cursor {
                args.push("--cursor");
                args.push(c);
            }
            let val = self.run_json_command(
                &args,
                caller,
                self.config.command_timeout,
                Some(&binding.root_path),
            )?;
            let items = val
                .get("items")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    WorkspaceBackendError::CommandFailed(
                        "layerfs file history response missing `items` array".to_owned(),
                    )
                })?;
            for item in items {
                let entry: LayerfsFileHistoryEntry =
                    serde_json::from_value(item.clone()).map_err(|err| {
                        WorkspaceBackendError::CommandFailed(format!(
                            "invalid entry in layerfs file history response: {err}"
                        ))
                    })?;
                entries.push(entry);
            }
            let next = val
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match next {
                Some(next_cursor) => {
                    if !seen_cursors.insert(next_cursor.to_owned()) {
                        return Err(WorkspaceBackendError::CommandFailed(format!(
                            "layerfs file history returned repeated pagination cursor '{next_cursor}'"
                        )));
                    }
                    if page_idx + 1 >= MAX_PAGINATION_PAGES {
                        truncated = true;
                        break;
                    }
                    cursor = Some(next_cursor.to_owned());
                }
                None => break,
            }
        }
        Ok(LayerfsFileHistoryPage { entries, truncated })
    }

    fn get_project_base_status_blocking(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let caller = validate_caller_value(caller)?;
        let canonical = preflight_repository_not_linked_worktree(Path::new(repo_root))?;
        let slug = derive_project_slug(&canonical);
        let project_ref = self.project_ref(&slug);

        match self.run_raw_cli(
            &["project", "get", &project_ref],
            &caller,
            self.config.command_timeout,
        ) {
            Ok(val) => {
                let commit = val
                    .get("commit")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned);
                Ok(Some(commit.unwrap_or_default()))
            }
            Err(err) if err.is_not_found() => Ok(None),
            Err(err) => Err(err.into_workspace_error(None)),
        }
    }

    fn compact_store_blocking(
        &self,
        caller: &str,
    ) -> Result<LayerfsCompactResult, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let caller = validate_caller_value(caller)?;
        let store_bytes_before =
            measure_layerfs_store_bytes(&self.config.layerfs_root, &self.config.store_name);
        let val = self.run_json_command(
            &["store", "compact", &self.config.store_name],
            &caller,
            self.config.init_timeout,
            None,
        )?;
        let store_bytes_after =
            measure_layerfs_store_bytes(&self.config.layerfs_root, &self.config.store_name);

        let store = val
            .get("store")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| self.config.store_name.clone());
        let outcome = val
            .get("outcome")
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let freed_bytes = val
            .get("freed_bytes")
            .or_else(|| val.get("freedBytes"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        Ok(LayerfsCompactResult {
            store,
            outcome,
            freed_bytes,
            dead_bytes: val
                .get("dead_bytes")
                .or_else(|| val.get("deadBytes"))
                .and_then(|v| v.as_u64()),
            discarded_bytes: val
                .get("discarded_bytes")
                .or_else(|| val.get("discardedBytes"))
                .and_then(|v| v.as_u64()),
            reusable_bytes: val
                .get("reusable_bytes")
                .or_else(|| val.get("reusableBytes"))
                .and_then(|v| v.as_u64()),
            generation_before: val
                .get("generation_before")
                .or_else(|| val.get("generationBefore"))
                .and_then(|v| v.as_u64()),
            generation_after: val
                .get("generation_after")
                .or_else(|| val.get("generationAfter"))
                .and_then(|v| v.as_u64()),
            peak_temp_bytes: val
                .get("peak_temp_bytes")
                .or_else(|| val.get("peakTempBytes"))
                .and_then(|v| v.as_u64()),
            residue_bytes: val
                .get("residue_bytes")
                .or_else(|| val.get("residueBytes"))
                .and_then(|v| v.as_u64()),
            store_bytes_before,
            store_bytes_after,
            estimate: val.get("estimate").and_then(|v| v.as_bool()),
        })
    }

    fn unmount_workspace_blocking(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let caller = validate_caller_value(caller)?;
        let meta = require_layerfs_meta(binding)?;

        match self.run_raw_cli(
            &["workspace", "unmount", &meta.workspace_handle],
            &caller,
            self.config.command_timeout,
        ) {
            Ok(_) => tracing::info!(
                workspace = %meta.workspace_handle, path = %binding.root_path,
                branch = %meta.branch, "reclaimed LayerFS mount"
            ),
            Err(err) if err.is_not_found() => {}
            Err(err) => return Err(err.into_workspace_error(Some(&binding.root_path))),
        }

        // Preserve the LayerFS branch and committed state in the Store for on-demand remount.
        let mount_path = Path::new(&binding.root_path);
        if self.is_under_mounts_root_lexical(mount_path)
            && let Err(err) = fs::remove_dir(mount_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(
                path = %mount_path.display(),
                %err,
                "could not remove empty LayerFS mount directory after unmount"
            );
        }
        Ok(())
    }

    fn remove_worktree_blocking(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let meta = require_layerfs_meta(binding)?;
        let sys_caller = LayerfsCaller::System.as_caller_string()?;

        self.unmount_workspace_blocking(binding, &sys_caller)?;
        match self.run_raw_cli(
            &["branch", "remove", &meta.project, &meta.branch],
            &sys_caller,
            self.config.command_timeout,
        ) {
            Ok(_) => tracing::info!(
                project = %meta.project, branch = %meta.branch, "removed LayerFS branch"
            ),
            Err(err) if err.is_not_found() => {}
            Err(err) => return Err(err.into_workspace_error(Some(&binding.root_path))),
        }
        Ok(())
    }

    fn inspect_workspace_blocking(&self, path: &str) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let sys_caller = LayerfsCaller::System.as_caller_string()?;
        let mut cursor: Option<String> = None;
        for _page in 0..MAX_PAGINATION_PAGES {
            let mut args = vec!["workspace", "list", "--limit", "1000"];
            if let Some(ref c) = cursor {
                args.push("--cursor");
                args.push(c);
            }
            let val = self.run_json_command(
                &args,
                &sys_caller,
                self.config.command_timeout,
                Some(path),
            )?;
            let items = val
                .get("items")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    WorkspaceBackendError::CommandFailed(
                        "layerfs workspace list response missing `items` array".to_owned(),
                    )
                })?;
            for item in items {
                let item_path = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
                if item_path == path {
                    let workspace_handle = item
                        .get("workspace")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let project = item
                        .get("project")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let branch = item
                        .get("branch")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let git_branch =
                        run_git_stdout(Path::new(path), &["symbolic-ref", "--quiet", "--short", "HEAD"])
                            .ok();
                    let head_commit =
                        run_git_stdout(Path::new(path), &["rev-parse", "--verify", "HEAD^{commit}"])
                            .ok();
                    return Ok(WorkspaceBinding {
                        mode: WorkspaceMode::Worktree,
                        backend: WorkspaceBackendKind::Layerfs,
                        root_path: path.to_owned(),
                        branch: git_branch,
                        base_commit: head_commit,
                        repositories: Vec::new(),
                        layerfs: Some(LayerfsBindingMeta {
                            store: self.config.store_name.clone(),
                            store_kind: Some(self.config.store_kind),
                            project,
                            branch,
                            parent_branch: None,
                            workspace_handle,
                            workspace_id: item.get("id").and_then(|v| v.as_str()).map(str::to_owned),
                            caller: item
                                .get("caller")
                                .and_then(|v| v.as_str())
                                .map(str::to_owned),
                            base_layerfs_commit: None,
                            last_commit_id: None,
                        }),
                    });
                }
            }
            let next = val
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match next {
                Some(next_cursor) if cursor.as_deref() != Some(next_cursor) => {
                    cursor = Some(next_cursor.to_owned());
                }
                _ => break,
            }
        }
        Err(WorkspaceBackendError::MountUnavailable {
            path: path.to_owned(),
            reason: "LayerFS workspace not listed as mounted".to_owned(),
            remediation: Some("remount the LayerFS workspace".to_owned()),
        })
    }
    fn verify_live_workspace_binding(
        &self,
        meta: &LayerfsBindingMeta,
        root_path: &str,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.verify_live_workspace_binding_inner(meta, root_path, caller, false)
            .map(|_| ())
    }

    fn verify_live_workspace_binding_inner(
        &self,
        meta: &LayerfsBindingMeta,
        root_path: &str,
        caller: &str,
        allow_id_update: bool,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        let expected_path = normalize_mount_parent_lexical(Path::new(root_path));
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();
        for page_idx in 0..MAX_PAGINATION_PAGES {
            let mut args = vec!["workspace", "list", "--project", &meta.project, "--limit", "1000"];
            if let Some(ref c) = cursor {
                args.push("--cursor");
                args.push(c);
            }
            let val = self.run_json_command(
                &args,
                caller,
                self.config.command_timeout,
                Some(root_path),
            )?;
            let items = val
                .get("items")
                .and_then(|v| v.as_array())
                .ok_or_else(|| WorkspaceBackendError::MountUnavailable {
                    path: root_path.to_owned(),
                    reason: "layerfs workspace list response missing `items` array".to_owned(),
                    remediation: Some("remount the LayerFS workspace".to_owned()),
                })?;
            for item in items {
                let handle = item.get("workspace").and_then(|v| v.as_str()).unwrap_or("");
                if handle != meta.workspace_handle {
                    continue;
                }
                let live_path = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let actual_path = normalize_mount_parent_lexical(Path::new(live_path));
                if actual_path != expected_path {
                    return Err(WorkspaceBackendError::MountUnavailable {
                        path: root_path.to_owned(),
                        reason: format!(
                            "live LayerFS workspace '{}' is mounted at '{live_path}', expected '{root_path}'",
                            meta.workspace_handle
                        ),
                        remediation: Some(
                            "remount the LayerFS workspace at its managed path".to_owned(),
                        ),
                    });
                }
                let live_project = item.get("project").and_then(|v| v.as_str()).unwrap_or("");
                if live_project != meta.project {
                    return Err(WorkspaceBackendError::MountUnavailable {
                        path: root_path.to_owned(),
                        reason: format!(
                            "live LayerFS workspace '{}' belongs to project '{live_project}', expected '{}'",
                            meta.workspace_handle, meta.project
                        ),
                        remediation: Some("remount the LayerFS workspace".to_owned()),
                    });
                }
                let live_branch = item.get("branch").and_then(|v| v.as_str()).unwrap_or("");
                if live_branch != meta.branch {
                    return Err(WorkspaceBackendError::MountUnavailable {
                        path: root_path.to_owned(),
                        reason: format!(
                            "live LayerFS workspace '{}' serves branch '{live_branch}', expected '{}'",
                            meta.workspace_handle, meta.branch
                        ),
                        remediation: Some("remount the LayerFS workspace".to_owned()),
                    });
                }
                let live_id = item.get("id").and_then(|v| v.as_str()).map(str::to_owned);
                if !allow_id_update
                    && let Some(expected_id) = meta.workspace_id.as_deref()
                    && live_id.as_deref() != Some(expected_id)
                {
                    return Err(WorkspaceBackendError::MountUnavailable {
                        path: root_path.to_owned(),
                        reason: format!(
                            "live LayerFS workspace '{}' has id {:?}, expected '{expected_id}'",
                            meta.workspace_handle, live_id
                        ),
                        remediation: Some("remount the LayerFS workspace".to_owned()),
                    });
                }
                return Ok(live_id);
            }
            let next = val
                .get("next_cursor")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match next {
                Some(next_cursor) => {
                    if !seen_cursors.insert(next_cursor.to_owned()) {
                        return Err(WorkspaceBackendError::CommandFailed(format!(
                            "layerfs workspace list returned repeated pagination cursor '{next_cursor}'"
                        )));
                    }
                    if page_idx + 1 >= MAX_PAGINATION_PAGES {
                        return Err(WorkspaceBackendError::MountUnavailable {
                            path: root_path.to_owned(),
                            reason: format!(
                                "workspace '{}' not found within {MAX_PAGINATION_PAGES} pages of `workspace list`",
                                meta.workspace_handle
                            ),
                            remediation: Some(
                                "inspect mounted workspaces with `layerfs workspace list`".to_owned(),
                            ),
                        });
                    }
                    cursor = Some(next_cursor.to_owned());
                }
                None => break,
            }
        }
        Err(WorkspaceBackendError::MountUnavailable {
            path: root_path.to_owned(),
            reason: format!(
                "workspace '{}' is not listed as mounted for project '{}'",
                meta.workspace_handle, meta.project
            ),
            remediation: Some("remount the LayerFS workspace".to_owned()),
        })
    }
}

#[async_trait]
impl WorkspaceBackend for LayerfsBackend {
    fn kind(&self) -> WorkspaceBackendKind {
        WorkspaceBackendKind::Layerfs
    }

    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
        let meta = require_layerfs_meta(binding)?;
        let caller = meta.caller.as_deref().unwrap_or("system:cgear");
        // The prior turn may still be committing. Only retry the read-only status probe.
        let deadline = Instant::now() + self.config.busy_timeout;
        let probe = |remaining: Duration| {
            self.probe_workspace_health(
                meta,
                &binding.root_path,
                caller,
                remaining.min(self.config.command_timeout),
            )
        };
        let mut health = probe(self.config.busy_timeout);
        while matches!(health, LayerfsWorkspaceHealth::Busy { .. }) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(self.config.busy_poll_interval.min(remaining));
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            health = probe(remaining);
        }
        match health {
            LayerfsWorkspaceHealth::Busy { activity, op } => {
                Err(WorkspaceBackendError::MountUnavailable {
                    path: binding.root_path.clone(),
                    reason: format!(
                        "timed out after {:?} waiting for busy LayerFS workspace {} (activity: {}, op: {})",
                        self.config.busy_timeout,
                        meta.workspace_handle,
                        activity.as_deref().unwrap_or("unknown"),
                        op.unwrap_or_default(),
                    ),
                    remediation: Some("retry after the active operation completes".to_owned()),
                })
            }
            LayerfsWorkspaceHealth::Ready { .. } => {
                self.verify_live_workspace_binding(meta, &binding.root_path, caller)
            }
            LayerfsWorkspaceHealth::IdleOrUnmounted {
                reason,
                remediation,
            } => Err(WorkspaceBackendError::MountUnavailable {
                path: binding.root_path.clone(),
                reason,
                remediation,
            }),
            LayerfsWorkspaceHealth::Broken {
                reason,
                remediation,
            } => Err(WorkspaceBackendError::MountBroken {
                path: binding.root_path.clone(),
                reason,
                remediation,
            }),
            LayerfsWorkspaceHealth::CapacityExceeded {
                reason,
                remediation,
            } => Err(WorkspaceBackendError::CapacityExceeded {
                reason,
                remediation,
            }),
        }
    }

    fn validate_managed_workspace(
        &self,
        project_root: &Path,
        thread_id: &ThreadId,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        let meta = require_layerfs_meta(binding)?;
        let valid_handle = meta
            .workspace_handle
            .strip_prefix("host:")
            .is_some_and(|name| !name.is_empty());
        if !valid_handle {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "invalid LayerFS workspace handle '{}': expected host:<name>",
                meta.workspace_handle
            )));
        }

        let canonical_project =
            fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
        let expected_project = self.project_ref(&derive_project_slug(&canonical_project));
        if meta.project != expected_project {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "LayerFS workspace project '{}' does not match registered project '{}' ({expected_project})",
                meta.project,
                project_root.display()
            )));
        }

        // Canonicalize only mounts_root (not the potentially broken FUSE mountpoint).
        let thread_dir = worktree_directory_name(thread_id);
        let actual_path = lexical_normalize(Path::new(&binding.root_path));
        let canonical_mounts = fs::canonicalize(&self.config.mounts_root)
            .unwrap_or_else(|_| self.config.mounts_root.clone());
        let expected_canonical = lexical_normalize(&canonical_mounts.join(&thread_dir));
        let expected_raw = lexical_normalize(&self.config.mounts_root.join(&thread_dir));
        if actual_path != expected_canonical && actual_path != expected_raw {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "LayerFS workspace path '{}' does not match expected managed mountpoint '{}' for thread '{thread_id}'",
                binding.root_path,
                expected_canonical.display()
            )));
        }

        // Fail closed if the mountpoint is unmounted, idle-exited, or broken.
        self.ensure_ready(binding)
    }

    async fn fetch_pull_request_base(
        &self,
        repo_root: &str,
        selection: &WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        let root = PathBuf::from(repo_root);
        let selection = selection.clone();
        tokio::task::spawn_blocking(move || {
            let pr = crate::forge::resolve_pull_request(&root, &selection.url)?;
            anyhow::ensure!(
                pr.url == selection.url && pr.head_sha.as_deref() == Some(&selection.head_sha),
                "Pull request head changed. Refresh before creating a thread."
            );
            crate::pr_head::fetch_pr_head(&root, &pr)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))
    }

    fn finish_pull_request_checkout(
        &self,
        binding: &WorkspaceBinding,
        selection: &WorktreePullRequest,
    ) -> Result<(), WorkspaceBackendError> {
        let _meta = require_layerfs_meta(binding)?;
        let root = Path::new(&binding.root_path);
        let Some(branch) = binding.branch.as_deref() else {
            return Err(WorkspaceBackendError::CommandFailed(
                "Missing review branch".into(),
            ));
        };
        let current_branch =
            run_git_stdout(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
        let current_head =
            run_git_stdout(root, &["rev-parse", "--verify", "HEAD^{commit}"]).ok();
        if current_branch.as_deref() != Some(branch)
            || current_head.as_deref() != Some(selection.head_sha.as_str())
        {
            return Err(WorkspaceBackendError::CommandFailed(
                "Checkout changed while preparing the pull request. Local files were preserved."
                    .into(),
            ));
        }
        let key = crate::forge::review_branch_key(branch);
        if let Err(err) = run_git_stdout(root, &["config", "--local", &key, &selection.url]) {
            tracing::warn!(%err, "could not record the PR for the review branch");
        }
        Ok(())
    }

    async fn checkout_existing_branch(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let repo = repo_root.to_owned();
        let thread = thread_id.clone();
        let branch = branch.to_owned();
        let sha = expected_sha.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.checkout_existing_branch_blocking(&repo, &thread, &branch, &sha)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn prewarm_project(&self, repo_root: &str) -> Result<(), WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = PathBuf::from(repo_root);
        tokio::task::spawn_blocking(move || {
            backend
                .ensure_project_initialized_blocking(&repo_root)
                .map(|_| ())
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn prepare_worktree(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = repo_root.to_owned();
        let thread_id = thread_id.clone();
        let base_ref = base_ref.map(str::to_owned);
        let new_branch = new_branch.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            backend.prepare_worktree_blocking(
                &repo_root,
                &thread_id,
                base_ref.as_deref(),
                new_branch.as_deref(),
            )
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn prepare_task_folder(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _base_ref: Option<&str>,
        _new_branch: Option<&str>,
        _repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: WorkspaceBackendKind::Layerfs,
            operation: "multi-repository task folder".to_owned(),
        })
    }

    async fn remove_worktree(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        tokio::task::spawn_blocking(move || backend.remove_worktree_blocking(&binding))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn commit_workspace_state(
        &self,
        binding: &WorkspaceBinding,
        message: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.commit_workspace(binding, message, caller)
            .await
            .map(|res| Some(res.commit))
    }

    async fn candidate_diff_stats(
        &self,
        binding: &WorkspaceBinding,
        base: &str,
        commit: &str,
        caller: &str,
    ) -> Result<cgear_contracts::CandidateDiffStats, WorkspaceBackendError> {
        let project = require_layerfs_meta(binding)?.project.clone();
        let backend = self.clone();
        let (base, commit, caller) = (base.to_owned(), commit.to_owned(), caller.to_owned());
        tokio::task::spawn_blocking(move || {
            let mut stats = cgear_contracts::CandidateDiffStats::default();
            let mut cursor = None::<String>;
            loop {
                let mut args = vec!["commit", "diff", &project, &commit, "--from", &base, "--with", "patch"];
                if let Some(token) = cursor.as_deref() {
                    args.extend(["--cursor", token]);
                }
                let page = backend.run_json_command(&args, &caller, backend.config.command_timeout, None)?;
                for item in page["items"].as_array().ok_or_else(|| {
                    WorkspaceBackendError::CommandFailed("LayerFS diff missing items".to_owned())
                })? {
                    let path = item["path"].as_str().unwrap_or_default();
                    if matches!(item["type"].as_str(), Some("directory" | "dir"))
                        || path == "/.git" || path.starts_with("/.git/")
                    {
                        continue;
                    }
                    stats.files_changed += 1;
                    let Some(lines) = item["hunks"].as_array() else { continue };
                    for (index, line) in lines.iter().enumerate() {
                        // LayerFS includes a trailing split sentinel for newline-terminated files.
                        if index + 1 == lines.len() && line["text"] == ""
                            && matches!(item["change"].as_str(), Some("added" | "deleted"))
                        {
                            continue;
                        }
                        match line["op"].as_str() {
                            Some("+") => stats.insertions += 1,
                            Some("-") => stats.deletions += 1,
                            _ => {}
                        }
                    }
                }
                cursor = page["next_cursor"].as_str().map(str::to_owned);
                if cursor.is_none() {
                    return Ok(stats);
                }
            }
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn restore_workspace_snapshot(
        &self,
        binding: &WorkspaceBinding,
        thread_id: &ThreadId,
        commit: &str,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let binding = binding.clone();
        let thread_id = thread_id.clone();
        let commit = commit.to_owned();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.restore_snapshot_blocking(&binding, &thread_id, &commit, &caller)
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn retire_workspace_branch(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        let backend = self.clone();
        let meta = require_layerfs_meta(binding)?.clone();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || {
            backend.run_json_command(
                &["branch", "remove", &meta.project, &meta.branch],
                &caller,
                backend.config.command_timeout,
                None,
            ).map(|_| ())
        })
        .await
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn remount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        LayerfsBackend::remount_workspace(self, binding, caller).await
    }

    async fn refresh_project_base(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<String, WorkspaceBackendError> {
        let backend = self.clone();
        let repo_root = repo_root.to_owned();
        let caller = caller.to_owned();
        tokio::task::spawn_blocking(move || backend.refresh_project_base_blocking(&repo_root, &caller))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    async fn prepare_child_from_parent(
        &self,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let parent_meta = require_layerfs_meta(parent_binding)?;
        self.prepare_child_workspace_from_parent(
            parent_meta,
            child_thread_id,
            at_commit,
            caller,
            new_branch,
        )
        .await
    }

    async fn file_history_provenance(
        &self,
        binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<LayerfsFileHistoryPage, WorkspaceBackendError> {
        LayerfsBackend::file_history_provenance(self, binding, rel_path, caller).await
    }

    async fn get_project_base_status(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        LayerfsBackend::get_project_base_status(self, repo_root, caller).await
    }

    async fn compact_store(
        &self,
        caller: &str,
    ) -> Result<LayerfsCompactResult, WorkspaceBackendError> {
        LayerfsBackend::compact_store(self, caller).await
    }

    async fn unmount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        LayerfsBackend::unmount_workspace_preserve_branch(self, binding, caller).await
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let backend = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || backend.inspect_workspace_blocking(&path))
            .await
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
    }

    fn worktree_path_exists(&self, thread_id: &ThreadId) -> Option<bool> {
        if !self.config.mounts_root.exists() {
            return Some(false);
        }
        let target = self
            .config
            .mounts_root
            .join(worktree_directory_name(thread_id));
        Some(fs::symlink_metadata(&target).is_ok())
    }
}

fn measure_layerfs_store_bytes(layerfs_root: &Path, store_name: &str) -> Option<u64> {
    let store_dir = layerfs_root.join("home").join("store").join(store_name);
    let mut found = false;
    let mut total = 0u64;
    for filename in ["store.sqlite", "store.sqlite-wal", "store.sqlite-shm"] {
        if let Ok(meta) = fs::metadata(store_dir.join(filename))
            && meta.is_file()
        {
            found = true;
            total = total.saturating_add(meta.len());
        }
    }
    found.then_some(total)
}

fn require_layerfs_meta(binding: &WorkspaceBinding) -> Result<&LayerfsBindingMeta, WorkspaceBackendError> {
    if binding.backend != WorkspaceBackendKind::Layerfs {
        return Err(WorkspaceBackendError::Unavailable {
            backend: binding.backend,
            reason: format!(
                "workspace backend {:?} is not handled by LayerfsBackend",
                binding.backend
            ),
        });
    }
    binding.layerfs.as_ref().ok_or_else(|| {
        WorkspaceBackendError::CommandFailed(format!(
            "LayerFS workspace binding at '{}' is missing layerfs metadata",
            binding.root_path
        ))
    })
}

fn preflight_repository_not_linked_worktree(repo_root: &Path) -> Result<PathBuf, WorkspaceBackendError> {
    let canonical = fs::canonicalize(repo_root).map_err(|err| {
        WorkspaceBackendError::NotARepository(format!("{}: {err}", repo_root.display()))
    })?;
    if !canonical.is_dir() {
        return Err(WorkspaceBackendError::NotARepository(
            repo_root.display().to_string(),
        ));
    }
    let dot_git = canonical.join(".git");
    let meta = fs::symlink_metadata(&dot_git).map_err(|_| {
        WorkspaceBackendError::NotARepository(format!(
            "{} does not contain a .git directory",
            canonical.display()
        ))
    })?;
    if meta.is_file() {
        let content = fs::read_to_string(&dot_git).unwrap_or_default();
        if content.trim_start().starts_with("gitdir:") {
            return Err(WorkspaceBackendError::Unavailable {
                backend: WorkspaceBackendKind::Layerfs,
                reason: format!(
                    "repository '{}' is a linked Git worktree (.git contains absolute gitdir:), which breaks inside LayerFS mounts",
                    canonical.display()
                ),
            });
        }
        return Err(WorkspaceBackendError::NotARepository(format!(
            "{}/.git is not a directory",
            canonical.display()
        )));
    }
    if !meta.is_dir() {
        return Err(WorkspaceBackendError::NotARepository(format!(
            "{}/.git is not a directory",
            canonical.display()
        )));
    }
    let inside = run_git_output(&canonical, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !inside.status.success() || String::from_utf8_lossy(&inside.stdout).trim() != "true" {
        return Err(WorkspaceBackendError::NotARepository(
            canonical.display().to_string(),
        ));
    }
    Ok(canonical)
}

fn preflight_clean_working_tree(canonical_repo: &Path) -> Result<(), WorkspaceBackendError> {
    if !git_succeeds(
        canonical_repo,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    ) {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "repository {} has no commits to initialize as a LayerFS base",
            canonical_repo.display()
        )));
    }
    let prefix = run_git_stdout(canonical_repo, &["rev-parse", "--show-prefix"])
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !prefix.is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "LayerFS project init requires the Git repository root (got subdirectory prefix '{prefix}')"
        )));
    }
    // Omit --ignored intentionally: ignored dirs (node_modules/, target/) are kept for warm cache inheritance.
    let status = run_git_stdout(
        canonical_repo,
        &["status", "--porcelain", "--untracked-files=normal"],
    )
    .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !status.trim().is_empty() {
        let preview = truncate_snippet(status.trim());
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "working tree has uncommitted or untracked changes; commit or stash before initializing a clean LayerFS base ({preview})"
        )));
    }
    let lww_path = canonical_repo.join(".lww");
    match fs::symlink_metadata(&lww_path) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "repository {} has non-regular /.lww entry; only regular ignored-only /.lww files are permitted",
                    canonical_repo.display()
                )));
            }
            let content = fs::read_to_string(&lww_path).map_err(|err| {
                WorkspaceBackendError::Io(format!("failed to read {}: {err}", lww_path.display()))
            })?;
            validate_ignored_only_lww_policy(&content)?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(WorkspaceBackendError::Io(format!(
                "failed to inspect {}: {err}",
                lww_path.display()
            )));
        }
    }
    Ok(())
}

fn validate_or_create_empty_mount_dir(target: &Path) -> Result<(), WorkspaceBackendError> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "mount path {} exists and is not a directory",
                    target.display()
                )));
            }
            let mut entries = fs::read_dir(target).map_err(|err| {
                WorkspaceBackendError::Io(format!(
                    "failed to inspect mount path {}: {err}",
                    target.display()
                ))
            })?;
            if entries.next().is_some() {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "mount path {} already exists and is not empty",
                    target.display()
                )));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(target).map_err(|mkdir_err| {
                WorkspaceBackendError::Io(format!(
                    "failed to create mount path {}: {mkdir_err}",
                    target.display()
                ))
            })?;
        }
        Err(err) => {
            return Err(WorkspaceBackendError::Io(format!(
                "failed to stat mount path {}: {err}",
                target.display()
            )));
        }
    }
    Ok(())
}

fn sync_ignored_entries(host_repo: &Path, mount_dir: &Path) -> Result<(), WorkspaceBackendError> {
    let out = run_git_output(
        host_repo,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    )
    .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "git ls-files ignored scan failed during LayerFS base refresh: {detail}"
        )));
    }
    for raw in out.stdout.split(|b| *b == 0) {
        if raw.is_empty() {
            continue;
        }
        let rel = String::from_utf8_lossy(raw);
        let rel_trimmed = rel.trim_end_matches('/');
        if rel_trimmed.is_empty() || rel_trimmed == ".git" || rel_trimmed.starts_with(".git/") {
            continue;
        }
        let rel_path = Path::new(rel_trimmed);
        if rel_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        {
            continue;
        }
        let src = host_repo.join(rel_path);
        let dst = mount_dir.join(rel_path);
        copy_entry_if_changed(&src, &dst)?;
    }
    Ok(())
}

fn copy_entry_if_changed(src: &Path, dst: &Path) -> Result<(), WorkspaceBackendError> {
    let src_meta = match fs::symlink_metadata(src) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(WorkspaceBackendError::Io(format!(
                "failed to stat ignored entry {}: {err}",
                src.display()
            )));
        }
    };
    let file_type = src_meta.file_type();
    if file_type.is_symlink() {
        #[cfg(unix)]
        {
            let target = fs::read_link(src).map_err(|err| {
                WorkspaceBackendError::Io(format!("failed to read symlink {}: {err}", src.display()))
            })?;
            if let Ok(dst_meta) = fs::symlink_metadata(dst) {
                if dst_meta.file_type().is_symlink()
                    && fs::read_link(dst).ok().as_ref() == Some(&target)
                {
                    return Ok(());
                }
                if dst_meta.is_dir() {
                    fs::remove_dir_all(dst).map_err(|err| {
                        WorkspaceBackendError::Io(format!(
                            "failed to replace dir {} with symlink: {err}",
                            dst.display()
                        ))
                    })?;
                } else {
                    fs::remove_file(dst).map_err(|err| {
                        WorkspaceBackendError::Io(format!(
                            "failed to replace file {} with symlink: {err}",
                            dst.display()
                        ))
                    })?;
                }
            }
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    WorkspaceBackendError::Io(format!(
                        "failed to create parent dir {}: {err}",
                        parent.display()
                    ))
                })?;
            }
            std::os::unix::fs::symlink(&target, dst).map_err(|err| {
                WorkspaceBackendError::Io(format!(
                    "failed to create symlink {}: {err}",
                    dst.display()
                ))
            })?;
        }
        return Ok(());
    }
    if file_type.is_dir() {
        if let Ok(dst_meta) = fs::symlink_metadata(dst)
            && !dst_meta.is_dir()
        {
            fs::remove_file(dst).map_err(|err| {
                WorkspaceBackendError::Io(format!(
                    "failed to replace non-dir {} with dir: {err}",
                    dst.display()
                ))
            })?;
        }
        fs::create_dir_all(dst).map_err(|err| {
            WorkspaceBackendError::Io(format!("failed to create dir {}: {err}", dst.display()))
        })?;
        let entries = fs::read_dir(src).map_err(|err| {
            WorkspaceBackendError::Io(format!("failed to read dir {}: {err}", src.display()))
        })?;
        for entry in entries {
            let entry = entry.map_err(|err| {
                WorkspaceBackendError::Io(format!(
                    "failed to read dir entry in {}: {err}",
                    src.display()
                ))
            })?;
            copy_entry_if_changed(&entry.path(), &dst.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if file_type.is_file() {
        if let Ok(dst_meta) = fs::symlink_metadata(dst) {
            if dst_meta.file_type().is_file()
                && dst_meta.len() == src_meta.len()
                && dst_meta.modified().ok() == src_meta.modified().ok()
            {
                return Ok(());
            }
            if dst_meta.is_dir() {
                fs::remove_dir_all(dst).map_err(|err| {
                    WorkspaceBackendError::Io(format!(
                        "failed to replace dir {} with file: {err}",
                        dst.display()
                    ))
                })?;
            } else if dst_meta.file_type().is_symlink() {
                fs::remove_file(dst).map_err(|err| {
                    WorkspaceBackendError::Io(format!(
                        "failed to replace symlink {} with file: {err}",
                        dst.display()
                    ))
                })?;
            }
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                WorkspaceBackendError::Io(format!(
                    "failed to create parent dir {}: {err}",
                    parent.display()
                ))
            })?;
        }
        fs::copy(src, dst).map_err(|err| {
            WorkspaceBackendError::Io(format!(
                "failed to copy ignored file {} -> {}: {err}",
                src.display(),
                dst.display()
            ))
        })?;
    }
    Ok(())
}

fn parse_cli_error(
    stdout: &str,
    stderr: &str,
    exit_code: Option<i32>,
    label: &str,
) -> LayerfsCliError {
    for candidate in [stdout.trim(), stderr.trim()] {
        if candidate.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(candidate)
            && val.is_object()
        {
            let code = val
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let message = val
                .get("message")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| truncate_snippet(candidate));
            let fix = val.get("fix").and_then(|v| v.as_str()).map(str::to_owned);
            if code.is_some() || val.get("message").is_some() {
                return LayerfsCliError {
                    code,
                    message,
                    fix,
                    exit_code,
                };
            }
        }
    }
    let fallback = if !stderr.trim().is_empty() {
        truncate_snippet(stderr.trim())
    } else if !stdout.trim().is_empty() {
        truncate_snippet(stdout.trim())
    } else {
        format!("`{label}` failed with exit code {exit_code:?}")
    };
    LayerfsCliError {
        code: None,
        message: fallback,
        fix: None,
        exit_code,
    }
}

fn sanitize_caller_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    if out.is_empty() {
        "unknown".to_owned()
    } else {
        out
    }
}

fn validate_caller_value(raw: &str) -> Result<String, WorkspaceBackendError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(
            "LayerFS --caller value must not be empty".to_owned(),
        ));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "LayerFS --caller value '{trimmed}' must not contain whitespace or control characters"
        )));
    }
    Ok(trimmed.to_owned())
}

fn unique_layerfs_name(prefix: &str, thread_id: &ThreadId) -> String {
    let short = short_thread_id(thread_id)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>();
    let short = short.trim_matches('-');
    let short = if short.is_empty() { "t" } else { short };
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}-{short}-{}", &nonce[..8])
}

fn normalize_project_path(rel_path: &str) -> Result<String, WorkspaceBackendError> {
    if rel_path.contains('\0') {
        return Err(WorkspaceBackendError::CommandFailed(
            "file history path must not contain NUL bytes".to_owned(),
        ));
    }
    let trimmed = rel_path.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(WorkspaceBackendError::CommandFailed(
            "file history path must not be empty".to_owned(),
        ));
    }
    for segment in trimmed.split('/') {
        if segment == ".." {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "file history path '{rel_path}' must not contain '..' segments"
            )));
        }
    }
    Ok(format!("/{trimmed}"))
}

fn normalize_mount_parent_lexical(path: &Path) -> PathBuf {
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        let canon_parent = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        return lexical_normalize(&canon_parent.join(name));
    }
    lexical_normalize(path)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn lexical_is_strict_child(path: &Path, root: &Path) -> bool {
    let p = lexical_normalize(path);
    let r = lexical_normalize(root);
    p != r && p.starts_with(&r)
}

fn sync_host_commit_into_mount(
    host_repo: &Path,
    mount_dir: &Path,
    target_sha: &str,
    named_ref: Option<&str>,
) -> Result<(), WorkspaceBackendError> {
    let expected = target_sha.to_ascii_lowercase();
    let commit_spec = format!("{expected}^{{commit}}");
    if let Ok(resolved) = run_git_stdout(mount_dir, &["rev-parse", "--verify", "--quiet", &commit_spec])
        && resolved.to_ascii_lowercase() == expected
    {
        return Ok(());
    }

    let host_str = host_repo.to_string_lossy().into_owned();
    let mut candidates: Vec<&str> = Vec::with_capacity(3);
    candidates.push(&expected);
    if let Some(r) = named_ref.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(r);
    }
    candidates.push("HEAD");

    let mut last_err = String::new();
    for spec in candidates {
        match run_git_output(mount_dir, &["fetch", "--no-tags", "--", &host_str, spec]) {
            Ok(out) if out.status.success() => {
                if let Ok(resolved) =
                    run_git_stdout(mount_dir, &["rev-parse", "--verify", "--quiet", &commit_spec])
                    && resolved.to_ascii_lowercase() == expected
                {
                    return Ok(());
                }
            }
            Ok(out) => {
                last_err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            }
            Err(err) => {
                last_err = err.to_string();
            }
        }
    }

    Err(WorkspaceBackendError::CommandFailed(format!(
        "failed to sync target commit {expected} from host repository '{}' into LayerFS mount '{}': {}",
        host_repo.display(),
        mount_dir.display(),
        if last_err.is_empty() {
            "commit still missing after fetch"
        } else {
            &last_err
        }
    )))
}

fn verify_checked_out_branch_and_head(
    mount_dir: &Path,
    expected_branch: &str,
    expected_sha: &str,
) -> Result<(), WorkspaceBackendError> {
    let actual_ref = run_git_stdout(mount_dir, &["symbolic-ref", "--quiet", "HEAD"]).map_err(
        |err| {
            WorkspaceBackendError::CommandFailed(format!(
                "expected branch '{expected_branch}' checked out in LayerFS mount, but HEAD is detached or unreadable: {err}"
            ))
        },
    )?;
    let expected_ref = format!("refs/heads/{expected_branch}");
    if actual_ref != expected_ref {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "branch mismatch in LayerFS mount: expected '{expected_ref}', found '{actual_ref}'"
        )));
    }
    let actual_head = run_git_stdout(mount_dir, &["rev-parse", "--verify", "HEAD^{commit}"])
        .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
        .to_ascii_lowercase();
    let expected = expected_sha.to_ascii_lowercase();
    if actual_head != expected {
        return Err(WorkspaceBackendError::CommandFailed(format!(
            "branch '{expected_branch}' HEAD mismatch in LayerFS mount: expected {expected}, found {actual_head}"
        )));
    }
    Ok(())
}

fn truncate_snippet(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let snippet: String = chars.by_ref().take(240).collect();
    if chars.next().is_some() {
        format!("{snippet}...")
    } else {
        snippet
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt as _;
        let path = dir.join(name);
        fs::write(&path, body).expect("write script");
        let mut perms = fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).expect("chmod");
        path
    }

    fn init_git_repo(dir: &Path, with_ignored_node_modules: bool) {
        fs::create_dir_all(dir).expect("mkdir repo");
        assert!(run_git_output(dir, &["init", "-b", "main"]).unwrap().status.success());
        assert!(run_git_output(dir, &["config", "user.email", "test@cgear.local"]).unwrap().status.success());
        assert!(run_git_output(dir, &["config", "user.name", "C-Gear Test"]).unwrap().status.success());
        fs::write(dir.join("README.md"), "initial\n").expect("write readme");
        if with_ignored_node_modules {
            fs::write(dir.join(".gitignore"), "node_modules/\ntarget/\n").expect("write gitignore");
            fs::create_dir_all(dir.join("node_modules/pkg")).expect("mkdir node_modules");
            fs::write(dir.join("node_modules/pkg/index.js"), "module.exports = 42;\n")
                .expect("write index.js");
        }
        assert!(run_git_output(dir, &["add", "."]).unwrap().status.success());
        assert!(run_git_output(dir, &["commit", "-m", "initial"]).unwrap().status.success());
    }

    #[test]
    fn caller_formats_deterministic_provenance_ids() {
        assert_eq!(LayerfsCaller::System.as_caller_string().unwrap(), "system:cgear");
        assert_eq!(
            LayerfsCaller::Thread(ThreadId::new("thread_abc")).as_caller_string().unwrap(),
            "thread:thread_abc"
        );
        assert_eq!(
            LayerfsCaller::TopicLead {
                topic_id: "top:1".to_owned(),
                thread_id: ThreadId::new("th:2"),
            }
            .as_caller_string()
            .unwrap(),
            "topic:top-1:lead:th-2"
        );
        assert_eq!(
            LayerfsCaller::TopicWorker {
                topic_id: "top1".to_owned(),
                thread_id: ThreadId::new("th3"),
            }
            .as_caller_string()
            .unwrap(),
            "topic:top1:worker:th3"
        );
        assert!(LayerfsCaller::Custom("  ".to_owned()).as_caller_string().is_err());
        assert!(LayerfsCaller::Custom("has space".to_owned()).as_caller_string().is_err());
    }

    #[test]
    fn lww_policy_allows_only_ignored_and_git_index() {
        let rules = build_ignored_only_lww_rules();
        assert_eq!(rules, "%include .gitignore\n/.git/index\n");
        validate_ignored_only_lww_policy(&rules).expect("canonical rules valid");
        validate_ignored_only_lww_policy("# comment\n%include .gitignore\n\n/.git/index\n")
            .expect("comments and blanks allowed");
        for bad in ["*.rs", "src/", "/package.json", "/*", "/.git/HEAD", "%include .lww"] {
            assert!(
                validate_ignored_only_lww_policy(bad).is_err(),
                "must reject source/unsafe LWW rule: {bad}"
            );
        }
    }

    #[test]
    fn project_slug_is_deterministic_and_collision_resistant() {
        let a = Path::new("/work/alpha/app");
        let b = Path::new("/work/beta/app");
        let slug_a1 = derive_project_slug(a);
        let slug_a2 = derive_project_slug(a);
        let slug_b = derive_project_slug(b);
        assert_eq!(slug_a1, slug_a2);
        assert_ne!(slug_a1, slug_b);
        assert!(slug_a1.starts_with("app-"));
        assert_eq!(slug_a1.len(), "app-".len() + 8);
    }

    #[test]
    fn classifies_ready_idle_broken_and_capacity_statuses() {
        let ready = classify_workspace_status(&Ok(serde_json::json!({
            "state": "ready",
            "branch": "thread-1",
            "commit": "abc",
            "branch_head": "abc",
            "branch_moved": false,
            "changes": [{"path": "/a"}]
        })));
        assert_eq!(
            ready,
            LayerfsWorkspaceHealth::Ready {
                branch: Some("thread-1".to_owned()),
                commit: Some("abc".to_owned()),
                branch_head: Some("abc".to_owned()),
                branch_moved: false,
                changes_count: 1,
            }
        );

        let broken = classify_workspace_status(&Ok(serde_json::json!({
            "state": "broken",
            "reason": "EIO on fuse root"
        })));
        assert!(matches!(broken, LayerfsWorkspaceHealth::Broken { .. }));

        let idle_exit = classify_workspace_status(&Err(WorkspaceBackendError::MountUnavailable {
            path: "/mnt/w".to_owned(),
            reason: "daemon exited after 60s idle".to_owned(),
            remediation: None,
        }));
        assert!(matches!(idle_exit, LayerfsWorkspaceHealth::IdleOrUnmounted { .. }));

        let capacity = classify_workspace_status(&Err(WorkspaceBackendError::CapacityExceeded {
            reason: "store quota reached".to_owned(),
            remediation: Some("free space".to_owned()),
        }));
        assert!(matches!(capacity, LayerfsWorkspaceHealth::CapacityExceeded { .. }));
    }

    #[test]
    fn postgres_store_kind_fails_closed() {
        let mut cfg = LayerfsBackendConfig::new("/bin/false", "/tmp/lfs", "/tmp/mnt");
        cfg.store_kind = LayerfsStoreKind::Postgres;
        let backend = LayerfsBackend::new(cfg);
        let rt = tokio::runtime::Runtime::new().unwrap();
        let err = rt
            .block_on(backend.prepare_worktree("/tmp/repo", &ThreadId::new("t1"), None, None))
            .unwrap_err();
        assert!(matches!(err, WorkspaceBackendError::Unsupported { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_preflight_rejects_linked_worktree_and_dirty_repo() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-preflight-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let linked = base.join("linked");
        let log = base.join("calls.log");
        init_git_repo(&repo, true);
        assert!(
            run_git_output(
                &repo,
                &["worktree", "add", "-b", "wt-linked", linked.to_str().unwrap()],
            )
            .unwrap()
            .status
            .success()
        );
        let fake_bin = write_script(
            &base,
            "layerfs",
            &format!("#!/bin/sh\necho \"$@\" >> '{}'\nexit 125\n", log.display()),
        );
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        // 1. Linked worktree rejected before invoking layerfs CLI at all.
        let err = rt
            .block_on(backend.prepare_worktree(linked.to_str().unwrap(), &ThreadId::new("t_wt"), None, None))
            .unwrap_err();
        assert!(err.to_string().contains("linked Git worktree"), "got: {err}");
        assert!(!log.exists(), "layerfs CLI must not run on linked worktree");

        // 2. Dirty working tree rejected right before `project init`.
        let fake_project_missing = write_script(
            &base,
            "layerfs-dirty",
            r#"#!/bin/sh
echo "$@" >> "$LAYERFS_CALL_LOG"
case "$1 $2" in
  "home init") echo '{"home":"/h","unchanged":false,"outcome":"created"}' ;;
  "store get") echo '{"engine":"sqlite","state":"ready"}' ;;
  "project get") echo '{"error":"NotFound","message":"missing","fix":null}'; exit 125 ;;
  *) echo '{"error":"InvalidInput","message":"unexpected call"}'; exit 125 ;;
esac
"#,
        );
        let mut cfg = LayerfsBackendConfig::new(&fake_project_missing, base.join("lfs"), base.join("mnt"));
        // Use a dedicated wrapper that injects the log path safely.
        let wrapper = write_script(
            &base,
            "layerfs-dirty-wrap",
            &format!(
                "#!/bin/sh\nLAYERFS_CALL_LOG='{}' exec '{}' \"$@\"\n",
                log.display(),
                fake_project_missing.display()
            ),
        );
        cfg.binary_path = wrapper;
        let backend2 = LayerfsBackend::new(cfg);

        fs::write(repo.join("untracked.txt"), "dirty\n").expect("write dirty");
        let err = rt
            .block_on(backend2.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_dirty"), None, None))
            .unwrap_err();
        assert!(
            err.to_string().contains("uncommitted or untracked"),
            "got: {err}"
        );
        let calls = fs::read_to_string(&log).unwrap_or_default();
        assert!(!calls.contains("project init"), "must not call project init on dirty repo");

        // 3. Repo dirtied during `project init` triggers best-effort `project delete` and fails closed.
        let clean_repo = base.join("clean-race-repo");
        init_git_repo(&clean_repo, false);
        let race_log = base.join("race-calls.log");
        let race_script = format!(
            r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open({race_log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": "/h", "unchanged": False}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["project", "get"]:
    print(json.dumps({{"error": "NotFound", "message": "missing"}}))
    sys.exit(125)
elif args[:2] == ["project", "init"]:
    with open(os.path.join(args[3], "race-dirty.txt"), "w") as f:
        f.write("edited mid-import\n")
    print(json.dumps({{"commit": "c0", "unchanged": False, "outcome": "created"}}))
elif args[:2] == ["project", "delete"]:
    print(json.dumps({{"ok": True, "outcome": "deleted"}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": "unexpected"}}))
    sys.exit(125)
"#,
            race_log = race_log.display().to_string(),
        );
        let race_bin = write_script(&base, "layerfs-init-race", &race_script);
        let race_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &race_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let err = rt
            .block_on(race_backend.prepare_worktree(
                clean_repo.to_str().unwrap(),
                &ThreadId::new("t_init_race"),
                None,
                None,
            ))
            .unwrap_err();
        assert!(
            err.to_string().contains("uncommitted or untracked"),
            "expected post-init dirty rejection, got: {err}"
        );
        let race_calls = fs::read_to_string(&race_log).unwrap_or_default();
        assert!(
            race_calls.contains("project delete"),
            "expected best-effort project delete after mid-import dirty detection:\n{race_calls}"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_full_lifecycle_enforces_caller_and_error_mapping() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-fake-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let log = base.join("calls.log");
        let state_dir = base.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        init_git_repo(&repo, true);

        let script = format!(
            r#"#!/usr/bin/env python3
import json, os, shutil, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
if "--caller" not in args:
    print(json.dumps({{"error": "InvalidInput", "message": "missing --caller", "fix": None}}))
    sys.exit(125)
ci = args.index("--caller")
if ci + 1 >= len(args) or not args[ci + 1]:
    print(json.dumps({{"error": "InvalidInput", "message": "empty --caller", "fix": None}}))
    sys.exit(125)
caller = args[ci + 1]
if args[:2] == ["branch", "merge"]:
    print(json.dumps({{"error": "Unsupported", "message": "branch merge forbidden", "fix": None}}))
    sys.exit(125)
mode = os.environ.get("FAKE_STATUS_MODE", "ready")
state_dir = {state_dir:?}
proj_marker = os.path.join(state_dir, "proj_created")
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": state_dir, "unchanged": False, "outcome": "created"}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["store", "create"]:
    print(json.dumps({{"ok": True, "outcome": "created", "store": args[2], "engine": "sqlite"}}))
elif args[:2] == ["project", "get"]:
    if not os.path.exists(proj_marker):
        print(json.dumps({{"error": "NotFound", "message": "project missing", "fix": None}}))
        sys.exit(125)
    print(json.dumps({{"store": "cgear", "state": "ready", "commit": "c0"}}))
elif args[:2] == ["project", "init"]:
    with open(proj_marker, "w") as f:
        f.write(args[3])
    print(json.dumps({{"commit": "c0", "unchanged": False, "outcome": "created", "project": args[2]}}))
elif args[:2] == ["branch", "fork"]:
    b = args[3]
    print(json.dumps({{"commit": "c1", "outcome": "forked", "branch": b, "base": "c0", "root": "r1"}}))
elif args[:2] == ["branch", "remove"]:
    print(json.dumps({{"ok": True, "outcome": "removed"}}))
elif args[:2] == ["workspace", "mount"]:
    pi = args.index("--path")
    mount_path = args[pi + 1]
    ni = args.index("--name")
    ws_name = args[ni + 1]
    src = open(proj_marker).read()
    # Populate empty mount dir with a copy of the clean repo (including ignored node_modules).
    for entry in os.listdir(src):
        s = os.path.join(src, entry)
        d = os.path.join(mount_path, entry)
        if os.path.isdir(s):
            shutil.copytree(s, d)
        else:
            shutil.copy2(s, d)
    ws_file = os.path.join(state_dir, "workspaces.json")
    ws_list = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    ws_list.append({{"workspace": f"host:{{ws_name}}", "path": mount_path, "project": args[2], "branch": args[3], "id": "ws1", "caller": caller}})
    json.dump(ws_list, open(ws_file, "w"))
    print(json.dumps({{"workspace": f"host:{{ws_name}}", "path": mount_path, "outcome": "mounted", "branch": args[3], "commit": "c1", "base_layer": "b1", "root": "r1", "id": "ws1", "namespace": 1}}))
elif args[:2] == ["workspace", "list"]:
    ws_file = os.path.join(state_dir, "workspaces.json")
    ws_list = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    print(json.dumps({{"items": ws_list}}))
elif args[:2] == ["workspace", "status"]:
    if mode == "broken":
        print(json.dumps({{"state": "broken", "reason": "transport endpoint not connected", "fix": "unmount"}}))
    elif mode == "capacity":
        print(json.dumps({{"error": "Capacity", "message": "store quota exceeded", "fix": "clean up"}}))
        sys.exit(125)
    elif mode == "idle":
        print(json.dumps({{"error": "Unavailable", "message": "daemon exited after 60s idle", "fix": "remount"}}))
        sys.exit(125)
    else:
        print(json.dumps({{"changes": [], "branch_moved": False, "state": "ready", "branch": "b", "commit": "c1", "branch_head": "c1"}}))
elif args[:2] == ["workspace", "commit"]:
    print(json.dumps({{"commit": "c2", "unchanged": False, "outcome": "committed", "branch": "b", "parent": "c1"}}))
elif args[:2] == ["workspace", "unmount"]:
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
elif args[:2] == ["file", "history"]:
    print(json.dumps({{"items": [
        {{"commit": "c2", "change": "modified", "message": "worker edit", "parent": "c1", "created_at": "2027-01-01T00:00:00Z"}},
        {{"commit": "c1", "change": "modified", "message": "lead edit", "parent": "c0", "created_at": "2027-01-01T00:00:00Z"}}
    ]}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unknown {{args}}", "fix": None}}))
    sys.exit(125)
"#,
            log = log.display().to_string(),
            state_dir = state_dir.display().to_string(),
        );
        let fake_bin = write_script(&base, "layerfs", &script);
        let mounts_root = base.join("mnt");
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        let lead_tid = ThreadId::new("thread_lead1");
        let lead_binding = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &lead_tid, None, None))
            .expect("lead prepare");
        assert_eq!(lead_binding.backend, WorkspaceBackendKind::Layerfs);
        assert!(Path::new(&lead_binding.root_path).join("node_modules/pkg/index.js").exists());
        backend.ensure_ready(&lead_binding).expect("lead ready");
        backend
            .validate_managed_workspace(&repo, &lead_tid, &lead_binding)
            .expect("validate managed");

        let committed = rt
            .block_on(backend.commit_workspace(&lead_binding, "lead edit", "topic:t1:lead:l1"))
            .expect("lead commit");
        assert_eq!(committed.commit, "c2");

        let worker_tid = ThreadId::new("thread_worker1");
        let worker_binding = rt
            .block_on(backend.prepare_child_workspace_from_parent(
                lead_binding.layerfs.as_ref().unwrap(),
                &worker_tid,
                Some(&committed.commit),
                "topic:t1:worker:w1",
                Some("worker-branch"),
            ))
            .expect("worker fork");
        assert_eq!(
            worker_binding.layerfs.as_ref().unwrap().parent_branch.as_deref(),
            Some(lead_binding.layerfs.as_ref().unwrap().branch.as_str())
        );
        assert!(
            worker_binding
                .layerfs
                .as_ref()
                .and_then(|m| m.last_commit_id.as_ref())
                .is_some(),
            "child workspace with requested git_branch must persist checkout commit"
        );

        let history_page = rt
            .block_on(backend.file_history_provenance(
                &worker_binding,
                "README.md",
                "topic:t1:worker:w1",
            ))
            .expect("history");
        assert!(!history_page.truncated);
        assert_eq!(history_page.entries.len(), 2);
        assert_eq!(history_page.entries[0].commit, "c2");
        assert!(
            history_page.entries[0].created_at.is_some(),
            "created_at must deserialize from snake_case JSON"
        );

        // Error mapping tests via status wrapper scripts.
        for (mode, expected_code) in [
            ("broken", "workspace_mount_broken"),
            ("capacity", "workspace_capacity_exceeded"),
            ("idle", "workspace_mount_unavailable"),
        ] {
            let wrap = write_script(
                &base,
                &format!("layerfs-{mode}"),
                &format!(
                    "#!/bin/sh\nFAKE_STATUS_MODE='{mode}' exec '{}' \"$@\"\n",
                    fake_bin.display()
                ),
            );
            let b = LayerfsBackend::new(LayerfsBackendConfig::new(
                &wrap,
                base.join("lfs"),
                &mounts_root,
            ));
            let err = b.ensure_ready(&lead_binding).unwrap_err();
            assert_eq!(err.code(), expected_code, "mode={mode} err={err}");
        }

        // Remove copies out of mount dir so remove_dir can succeed cleanly (fake CLI didn't unmount).
        fs::remove_dir_all(&worker_binding.root_path).unwrap();
        fs::create_dir_all(&worker_binding.root_path).unwrap();
        fs::remove_dir_all(&lead_binding.root_path).unwrap();
        fs::create_dir_all(&lead_binding.root_path).unwrap();

        rt.block_on(backend.remove_worktree(&worker_binding)).expect("remove worker");
        rt.block_on(backend.remove_worktree(&lead_binding)).expect("remove lead");
        assert!(!Path::new(&worker_binding.root_path).exists());
        assert!(!Path::new(&lead_binding.root_path).exists());

        // Verify every single CLI invocation carried --caller and never ran `branch merge`.
        let calls = fs::read_to_string(&log).expect("read log");
        assert!(!calls.is_empty());
        for line in calls.lines() {
            assert!(line.contains("--caller "), "missing --caller in: {line}");
            assert!(!line.starts_with("branch merge"), "forbidden branch merge in: {line}");
        }
        assert!(calls.contains("--at c2"), "expected --at c2 in worker fork");
        assert!(calls.contains("--traversal provenance"), "expected provenance traversal");
        let unmount_lines: Vec<&str> = calls
            .lines()
            .filter(|line| line.starts_with("workspace unmount "))
            .collect();
        assert_eq!(unmount_lines.len(), 2, "expected 2 unmount calls, got:\n{calls}");
        for line in unmount_lines {
            assert!(
                line.contains("--caller system:cgear --json --detail"),
                "expected standard provenance/json flags in unmount: {line}"
            );
            assert!(
                !line.contains("--discard") && !line.contains("--force"),
                "v2.0.2 unmount must not pass --discard or --force: {line}"
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_syncs_new_host_commit_and_checks_out_colliding_branch_name() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-sync-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let state_dir = base.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        init_git_repo(&repo, true);

        let c1 = run_git_stdout(&repo, &["rev-parse", "HEAD"]).unwrap();
        let snapshot_dir = state_dir.join("snapshot");

        let script = format!(
            r#"#!/usr/bin/env python3
import json, os, shutil, sys
args = sys.argv[1:]
state_dir = {state_dir:?}
snap = {snapshot_dir:?}
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": state_dir, "unchanged": False, "outcome": "created"}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["project", "get"]:
    if not os.path.exists(snap):
        print(json.dumps({{"error": "NotFound", "message": "missing", "fix": None}}))
        sys.exit(125)
    print(json.dumps({{"store": "cgear", "state": "ready", "commit": "c0"}}))
elif args[:2] == ["project", "init"]:
    shutil.copytree(args[3], snap)
    print(json.dumps({{"commit": "c0", "unchanged": False, "outcome": "created", "project": args[2]}}))
elif args[:2] == ["branch", "fork"]:
    print(json.dumps({{"commit": "c1", "outcome": "forked", "branch": args[3], "base": "c0", "root": "r1"}}))
elif args[:2] == ["branch", "remove"]:
    print(json.dumps({{"ok": True, "outcome": "removed"}}))
elif args[:2] == ["workspace", "mount"]:
    pi = args.index("--path")
    mount_path = args[pi + 1]
    ni = args.index("--name")
    ws_name = args[ni + 1]
    for entry in os.listdir(snap):
        s = os.path.join(snap, entry)
        d = os.path.join(mount_path, entry)
        if os.path.isdir(s):
            shutil.copytree(s, d)
        else:
            shutil.copy2(s, d)
    ws_file = os.path.join(state_dir, "workspaces.json")
    ws_list = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    ws_list.append({{"workspace": f"host:{{ws_name}}", "path": mount_path, "project": args[2], "branch": args[3], "id": "ws1"}})
    json.dump(ws_list, open(ws_file, "w"))
    print(json.dumps({{"workspace": f"host:{{ws_name}}", "path": mount_path, "outcome": "mounted", "branch": args[3], "commit": "c1", "id": "ws1"}}))
elif args[:2] == ["workspace", "list"]:
    ws_file = os.path.join(state_dir, "workspaces.json")
    ws_list = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    print(json.dumps({{"items": ws_list}}))
elif args[:2] == ["workspace", "status"]:
    print(json.dumps({{"changes": [], "branch_moved": False, "state": "ready", "branch": "b", "commit": "c1", "branch_head": "c1"}}))
elif args[:2] == ["workspace", "commit"]:
    print(json.dumps({{"commit": "c_init", "unchanged": False, "outcome": "committed", "branch": "b", "parent": "c1"}}))
elif args[:2] == ["workspace", "unmount"]:
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}", "fix": None}}))
    sys.exit(125)
"#,
            state_dir = state_dir.display().to_string(),
            snapshot_dir = snapshot_dir.display().to_string(),
        );
        let fake_bin = write_script(&base, "layerfs-sync", &script);
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        // 1. Initialize project at C1.
        let t1 = ThreadId::new("thread_sync_1");
        let b1 = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &t1, None, None))
            .expect("initial prepare at C1");
        assert_eq!(b1.base_commit.as_deref(), Some(c1.as_str()));

        // 2. Advance host repo to C2 and also add a tracked file named `feature`
        //    plus a branch named `feature` pointing at C2.
        fs::write(repo.join("README.md"), "updated at c2\n").unwrap();
        fs::write(repo.join("feature"), "file colliding with branch name\n").unwrap();
        assert!(run_git_output(&repo, &["add", "."]).unwrap().status.success());
        assert!(run_git_output(&repo, &["commit", "-m", "advance to c2"]).unwrap().status.success());
        let c2 = run_git_stdout(&repo, &["rev-parse", "HEAD"]).unwrap();
        assert_ne!(c1, c2);
        assert!(run_git_output(&repo, &["branch", "feature", &c2]).unwrap().status.success());

        // 3. Second workspace must sync C2 from host repo (not stale C1 snapshot) while preserving node_modules/.
        let t2 = ThreadId::new("thread_sync_2");
        let b2 = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &t2, None, None))
            .expect("second prepare should sync C2");
        assert_eq!(b2.base_commit.as_deref(), Some(c2.as_str()));
        assert_eq!(
            fs::read_to_string(Path::new(&b2.root_path).join("README.md")).unwrap(),
            "updated at c2\n"
        );
        assert!(Path::new(&b2.root_path).join("node_modules/pkg/index.js").is_file());

        // 4. checkout_existing_branch with colliding file/branch name `feature` checks out the branch at pinned C2.
        let t3 = ThreadId::new("thread_sync_3");
        let b3 = rt
            .block_on(backend.checkout_existing_branch(repo.to_str().unwrap(), &t3, "feature", &c2))
            .expect("checkout_existing_branch with colliding file name");
        assert_eq!(b3.branch.as_deref(), Some("feature"));
        assert_eq!(b3.base_commit.as_deref(), Some(c2.as_str()));
        let actual_branch =
            run_git_stdout(Path::new(&b3.root_path), &["symbolic-ref", "--short", "HEAD"]).unwrap();
        let actual_head =
            run_git_stdout(Path::new(&b3.root_path), &["rev-parse", "HEAD"]).unwrap();
        assert_eq!(actual_branch, "feature");
        assert_eq!(actual_head, c2);

        // 4b. checkout_existing_branch rejects when host refs/heads/<branch> moved or was deleted,
        //     even when the old commit object still exists in the repository.
        let moved_err = rt
            .block_on(backend.checkout_existing_branch(repo.to_str().unwrap(), &ThreadId::new("thread_sync_moved"), "feature", &c1))
            .unwrap_err();
        assert!(
            moved_err.to_string().contains("moved"),
            "expected moved-branch rejection, got: {moved_err}"
        );
        let deleted_err = rt
            .block_on(backend.checkout_existing_branch(repo.to_str().unwrap(), &ThreadId::new("thread_sync_del"), "no-such-branch", &c2))
            .unwrap_err();
        assert!(
            deleted_err.to_string().contains("does not exist"),
            "expected missing-branch rejection, got: {deleted_err}"
        );

        // 5. validate_managed_workspace rejects wrong project and wrong thread_id.
        let wrong_project = base.join("other-repo");
        fs::create_dir_all(&wrong_project).unwrap();
        assert!(
            backend
                .validate_managed_workspace(&wrong_project, &t2, &b2)
                .is_err(),
            "must reject mismatched project"
        );
        assert!(
            backend
                .validate_managed_workspace(&repo, &t1, &b2)
                .is_err(),
            "must reject mismatched thread_id"
        );

        // 6. validate_managed_workspace fails closed when mount is unmounted/unavailable.
        let offline_bin = write_script(
            &base,
            "layerfs-unmounted",
            "#!/bin/sh\necho '{\"error\":\"NotFound\",\"message\":\"not mounted\",\"fix\":\"remount\"}'\nexit 125\n",
        );
        let offline_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &offline_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let err = offline_backend
            .validate_managed_workspace(&repo, &t2, &b2)
            .unwrap_err();
        assert_eq!(err.code(), "workspace_mount_unavailable");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_unmounts_on_malformed_mount_response_and_paginates_history_and_list() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-page-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let log = base.join("calls.log");
        init_git_repo(&repo, false);

        let script = format!(
            r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": "/h", "unchanged": False}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["project", "get"]:
    print(json.dumps({{"store": "cgear", "state": "ready", "commit": "c0"}}))
elif args[:2] == ["branch", "fork"]:
    print(json.dumps({{"commit": "c1", "outcome": "forked", "branch": args[3]}}))
elif args[:2] == ["branch", "remove"]:
    print(json.dumps({{"ok": True, "outcome": "removed"}}))
elif args[:2] == ["workspace", "mount"]:
    print("NOT VALID JSON")
elif args[:2] == ["workspace", "unmount"]:
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
elif args[:2] == ["file", "history"]:
    if "--cursor" not in args:
        print(json.dumps({{"items": [{{"commit": "c2", "message": "p1", "created_at": "2027-01-01T00:00:00Z"}}], "next_cursor": "cur2"}}))
    else:
        print(json.dumps({{"items": [{{"commit": "c1", "message": "p2", "created_at": "2027-01-01T00:00:01Z"}}]}}))
elif args[:2] == ["workspace", "list"]:
    if "--cursor" not in args:
        print(json.dumps({{"items": [{{"workspace": "host:other", "path": "/nope", "project": "cgear/p", "branch": "b"}}], "next_cursor": "wcur2"}}))
    else:
        print(json.dumps({{"items": [{{"workspace": "host:target", "path": "/target/ws", "project": "cgear/p", "branch": "b2"}}]}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
            log = log.display().to_string(),
        );
        let fake_bin = write_script(&base, "layerfs-page", &script);
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        // Malformed mount response must trigger best-effort `workspace unmount`.
        let err = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_bad"), None, None))
            .unwrap_err();
        assert!(err.to_string().contains("invalid JSON"), "got: {err}");
        let calls = fs::read_to_string(&log).unwrap();
        let unmount_line = calls
            .lines()
            .find(|line| line.starts_with("workspace unmount host:"))
            .unwrap_or_else(|| {
                panic!("expected best-effort unmount on malformed mount JSON, got:\n{calls}")
            });
        assert!(
            unmount_line.contains("--caller system:cgear --json --detail"),
            "expected standard provenance/json flags in unmount: {unmount_line}"
        );
        assert!(
            !unmount_line.contains("--discard") && !unmount_line.contains("--force"),
            "v2.0.2 unmount must not pass --discard or --force: {unmount_line}"
        );

        let dummy_binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: "/target/ws".to_owned(),
            branch: Some("main".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p".to_owned(),
                branch: "b2".to_owned(),
                parent_branch: None,
                workspace_handle: "host:target".to_owned(),
                workspace_id: None,
                caller: Some("thread:t".to_owned()),
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        };

        let history_page = rt
            .block_on(backend.file_history_provenance(&dummy_binding, "README.md", "thread:t"))
            .expect("paginated file history");
        assert!(!history_page.truncated);
        assert_eq!(history_page.entries.len(), 2);
        assert_eq!(history_page.entries[0].commit, "c2");
        assert!(
            history_page.entries[0].created_at.is_some(),
            "created_at must deserialize from snake_case JSON"
        );
        assert_eq!(history_page.entries[1].commit, "c1");

        let inspected = rt
            .block_on(backend.inspect_workspace("/target/ws"))
            .expect("paginated workspace list");
        assert_eq!(inspected.layerfs.unwrap().workspace_handle, "host:target");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    fn status_test_binding(base: &Path) -> WorkspaceBinding {
        WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: base.join("expected-mount").to_string_lossy().into_owned(),
            branch: Some("feat".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "thread-b1".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: "host:ws-1".to_owned(),
                workspace_id: Some("id-1".to_owned()),
                caller: Some("thread:t1".to_owned()),
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        }
    }

    #[cfg(unix)]
    #[test]
    fn rollback_mount_failure_keeps_original_branch_and_cleans_up_only_the_fork() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-switch-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let binding = status_test_binding(&base);
        let bin = write_script(
            &base, "layerfs-switch",
            r#"#!/bin/sh
set -eu
echo "$@" >> "$LAYERFS_ROOT/calls"
case "$1 $2" in
  "branch fork") echo '{"commit":"target"}' ;;
  "workspace commit") echo '{"commit":"backup"}' ;;
  "workspace unmount"|"branch remove") echo '{"ok":true}' ;;
  "workspace mount") echo '{"error":"Unavailable","message":"mount failed"}'; exit 1 ;;
  *) exit 2 ;;
esac
"#,
        );
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(bin, &base, &base));
        let err = backend.restore_snapshot_blocking(
            &binding, &ThreadId::new("expected-mount"), "target", "thread:t1",
        ).unwrap_err();
        assert!(err.to_string().contains("mount failed"), "{err}");
        let log = fs::read_to_string(base.join("calls")).unwrap();
        let calls: Vec<_> = log.lines().collect();
        assert_eq!(calls.len(), 6, "{log}");
        let branch = calls[0].split_whitespace().nth(3).unwrap();
        assert!(calls[0].contains("thread-b1 --at target --caller thread:t1"));
        assert!(calls[1].starts_with("workspace commit host:ws-1"));
        assert!(calls[2].starts_with("workspace unmount host:ws-1"));
        assert!(calls[3].starts_with(&format!("workspace mount cgear/p1 {branch} ")));
        assert!(calls[..4].iter().all(|line| line.contains("--caller thread:t1")));
        assert!(calls[4].starts_with("workspace unmount host:cgear-"));
        assert!(calls[5].starts_with(&format!("branch remove cgear/p1 {branch} ")));
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_ensure_ready_waits_only_while_busy_and_checks_identity() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-busy-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let binding = status_test_binding(&base);
        let bin = write_script(
            &base,
            "layerfs-busy",
            r#"#!/bin/sh
set -eu
cd "$LAYERFS_ROOT"
echo "$2" >> calls
case "$1 $2" in
  "workspace status")
    if [ ! -e polled ]; then
      touch polled
      echo '{"state":"busy","activity":"committing","op":{"name":"commit","phase":"publish"}}'
    else
      cat next
    fi ;;
  "workspace list")
    printf '{"items":[{"workspace":"host:ws-1","path":"%s/expected-mount","project":"cgear/p1","branch":"thread-b1","id":"%s"}]}\n' "$PWD" "$(cat id)" ;;
  *) exit 1 ;;
esac
"#,
        );
        let mut config = LayerfsBackendConfig::new(bin, &base, &base);
        config.busy_poll_interval = Duration::from_millis(5);
        config.busy_timeout = Duration::from_secs(2);
        let backend = LayerfsBackend::new(config.clone());
        for (state, id, expected) in [
            ("ready", "id-1", Ok(())),
            ("ready", "wrong-id", Err("workspace_mount_unavailable")),
            ("broken", "id-1", Err("workspace_mount_broken")),
            ("unmounted", "id-1", Err("workspace_mount_unavailable")),
        ] {
            fs::write(base.join("next"), serde_json::json!({"state": state}).to_string()).unwrap();
            fs::write(base.join("id"), id).unwrap();
            let result = backend.ensure_ready(&binding).map_err(|err| err.code());
            assert_eq!(result, expected, "state={state}, id={id}");
            let calls = fs::read_to_string(base.join("calls")).unwrap();
            let expected_calls = if state == "ready" {
                "status\nstatus\nlist\n"
            } else {
                "status\nstatus\n"
            };
            assert_eq!(calls, expected_calls);
            fs::remove_file(base.join("calls")).unwrap();
            fs::remove_file(base.join("polled")).unwrap();
        }

        // The deadline must also bound the sleep when less than one poll interval remains.
        config.busy_timeout = Duration::from_millis(150);
        config.busy_poll_interval = Duration::from_secs(3);
        let backend = LayerfsBackend::new(config);
        let started = Instant::now();
        let err = backend.ensure_ready(&binding).unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(err.code(), "workspace_mount_unavailable");
        for detail in ["timed out", "busy", "committing", "publish"] {
            assert!(err.to_string().contains(detail), "{err}");
        }
        assert_eq!(fs::read_to_string(base.join("calls")).unwrap(), "status\n");

        // Recovery must never unmount or replace the active workspace.
        fs::write(base.join("next"), r#"{"state":"busy"}"#).unwrap();
        let err = backend.remount_workspace_blocking(&binding, "thread:t1").unwrap_err();
        assert!(err.to_string().contains("busy"));
        assert_eq!(fs::read_to_string(base.join("calls")).unwrap(), "status\nstatus\n");
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_ensure_ready_rejects_mismatched_identity_missing_state_and_truncated_history() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-id-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let binding = status_test_binding(&base);
        let rt = tokio::runtime::Runtime::new().unwrap();

        for (case, expected_code) in [
            ("missing_state", "workspace_mount_unavailable"),
            ("wrong_path", "workspace_mount_unavailable"),
            ("wrong_branch", "workspace_mount_unavailable"),
            ("wrong_id", "workspace_mount_unavailable"),
            ("missing_id", "workspace_mount_unavailable"),
        ] {
            let script = format!(
                r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
case = {case:?}
if args[:2] == ["workspace", "status"]:
    if case == "missing_state":
        print(json.dumps({{"changes": []}}))
    else:
        print(json.dumps({{"state": "ready", "changes": []}}))
elif args[:2] == ["workspace", "list"]:
    item = {{
        "workspace": "host:ws-1",
        "path": {wrong_path:?} if case == "wrong_path" else {expected_path:?},
        "project": "cgear/p1",
        "branch": "other-branch" if case == "wrong_branch" else "thread-b1",
    }}
    if case != "missing_id":
        item["id"] = "id-other" if case == "wrong_id" else "id-1"
    print(json.dumps({{"items": [item]}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": "unexpected"}}))
    sys.exit(125)
"#,
                case = case,
                wrong_path = base.join("other-mount").to_string_lossy().into_owned(),
                expected_path = binding.root_path,
            );
            let bin = write_script(&base, &format!("layerfs-{case}"), &script);
            let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
                &bin,
                base.join("lfs"),
                base.join("mnt"),
            ));
            let err = backend.ensure_ready(&binding).unwrap_err();
            assert_eq!(err.code(), expected_code, "case={case} err={err}");
        }

        // Store engine mismatch or missing engine must fail closed with Unsupported.
        let repo = base.join("repo");
        init_git_repo(&repo, false);
        for (case, store_resp) in [
            ("pg_engine", r#"{"engine":"postgresql","state":"ready"}"#),
            ("missing_engine", r#"{"state":"ready"}"#),
        ] {
            let script = format!(
                r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": "/h", "unchanged": False}}))
elif args[:2] == ["store", "get"]:
    print({store_resp:?})
else:
    print(json.dumps({{"error": "InvalidInput", "message": "unexpected"}}))
    sys.exit(125)
"#,
                store_resp = store_resp,
            );
            let bin = write_script(&base, &format!("layerfs-{case}"), &script);
            let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
                &bin,
                base.join("lfs"),
                base.join("mnt"),
            ));
            let err = rt
                .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_eng"), None, None))
                .unwrap_err();
            assert!(
                matches!(err, WorkspaceBackendError::Unsupported { .. }),
                "case={case} expected Unsupported, got: {err}"
            );
        }

        // Also validate engine after `store create` returns AlreadyExists.
        let create_race_script = r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
state_flag = sys.argv[0] + ".seen"
if args[:2] == ["home", "init"]:
    print(json.dumps({"home": "/h", "unchanged": False}))
elif args[:2] == ["store", "get"]:
    if not os.path.exists(state_flag):
        open(state_flag, "w").close()
        print(json.dumps({"error": "NotFound", "message": "missing"}))
        sys.exit(125)
    print(json.dumps({"engine": "postgresql", "state": "ready"}))
elif args[:2] == ["store", "create"]:
    print(json.dumps({"error": "AlreadyExists", "message": "exists"}))
    sys.exit(125)
else:
    print(json.dumps({"error": "InvalidInput", "message": "unexpected"}))
    sys.exit(125)
"#;
        let race_bin = write_script(&base, "layerfs-create-race", create_race_script);
        let race_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &race_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let err = rt
            .block_on(race_backend.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_race"), None, None))
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceBackendError::Unsupported { .. }),
            "create race expected Unsupported, got: {err}"
        );

        // If `store create` omits `engine`, confirm via `store get` and validate `engine`.
        let create_no_engine_script = r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
state_flag = sys.argv[0] + ".seen"
if args[:2] == ["home", "init"]:
    print(json.dumps({"home": "/h", "unchanged": False}))
elif args[:2] == ["store", "get"]:
    if not os.path.exists(state_flag):
        open(state_flag, "w").close()
        print(json.dumps({"error": "NotFound", "message": "missing"}))
        sys.exit(125)
    print(json.dumps({"engine": "postgresql", "state": "ready"}))
elif args[:2] == ["store", "create"]:
    print(json.dumps({"ok": True, "outcome": "created"}))
else:
    print(json.dumps({"error": "InvalidInput", "message": "unexpected"}))
    sys.exit(125)
"#;
        let no_eng_bin = write_script(&base, "layerfs-create-no-engine", create_no_engine_script);
        let no_eng_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &no_eng_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let err = rt
            .block_on(no_eng_backend.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_noeng"), None, None))
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceBackendError::Unsupported { .. }),
            "create without engine expected Unsupported after confirming store get, got: {err}"
        );

        // Repeated cursor must return Err; exceeding MAX_PAGINATION_PAGES sets truncated=true.
        let repeat_script = r#"#!/usr/bin/env python3
import json
print(json.dumps({"items": [{"commit": "c1"}], "next_cursor": "same"}))
"#;
        let repeat_bin = write_script(&base, "layerfs-repeat", repeat_script);
        let repeat_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &repeat_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let err = rt
            .block_on(repeat_backend.file_history_provenance(&binding, "README.md", "thread:t1"))
            .unwrap_err();
        assert!(err.to_string().contains("repeated pagination cursor"), "got: {err}");

        let endless_script = r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
cur = args[args.index("--cursor") + 1] if "--cursor" in args else "0"
nxt = str(int(cur) + 1)
print(json.dumps({"items": [{"commit": f"c{cur}"}], "next_cursor": nxt}))
"#;
        let endless_bin = write_script(&base, "layerfs-endless", endless_script);
        let endless_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &endless_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let page = rt
            .block_on(endless_backend.file_history_provenance(&binding, "README.md", "thread:t1"))
            .expect("truncated page");
        assert!(page.truncated);
        assert_eq!(page.entries.len(), MAX_PAGINATION_PAGES);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn real_linux_fuse_end_to_end_lifecycle() {
        struct CleanupGuard<'a> {
            backend: &'a LayerfsBackend,
            rt: &'a tokio::runtime::Runtime,
            base: PathBuf,
            bindings: Vec<WorkspaceBinding>,
            active: bool,
        }

        impl Drop for CleanupGuard<'_> {
            fn drop(&mut self) {
                if !self.active {
                    return;
                }
                for binding in self.bindings.iter().rev() {
                    if let Err(e) = self.rt.block_on(self.backend.remove_worktree(binding)) {
                        eprintln!("warning: RAII cleanup remove_worktree failed: {e}");
                    }
                }
                let _ = fs::remove_dir_all(&self.base);
            }
        }

        let cap = crate::layerfs_probe::probe_layerfs_capability(None);
        if !cap.available {
            eprintln!("skipping real_linux_fuse_end_to_end_lifecycle: {:?}", cap.reason);
            return;
        }
        let Some(binary_path) = cap.binary_path.map(PathBuf::from) else {
            return;
        };
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        let cache_root = home.join(".cache");
        let _ = fs::create_dir_all(&cache_root);
        // SQLite Store requires ext4/xfs/btrfs (not tmpfs).
        let is_supported_fs = run_command_with_timeout(
            Command::new("df").args(["-T", cache_root.to_str().unwrap()]),
            Duration::from_secs(5),
            4096,
            "df -T",
        )
        .ok()
        .is_some_and(|out| {
            let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
            text.contains("ext4") || text.contains("xfs") || text.contains("btrfs")
        });
        if !is_supported_fs {
            eprintln!("skipping real_linux_fuse_end_to_end_lifecycle: ~/.cache is not ext4/xfs/btrfs");
            return;
        }

        let base = cache_root.join(format!("cgear-lfs-e2e-{}", uuid::Uuid::new_v4().simple()));
        let repo = base.join("repo");
        let lfs_root = base.join("layerfs");
        let mounts_root = base.join("mounts");
        init_git_repo(&repo, true);

        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            binary_path,
            lfs_root,
            mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();
        let mut guard = CleanupGuard {
            backend: &backend,
            rt: &rt,
            base: base.clone(),
            bindings: Vec::new(),
            active: true,
        };

        let lead_tid = ThreadId::new("thread_e2e_lead");
        let lead_binding = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &lead_tid, None, None))
            .expect("real layerfs prepare_worktree (lead)");
        guard.bindings.push(lead_binding.clone());

        // 1. Verify ignored node_modules/pkg/index.js is inherited inside the FUSE mount.
        let nm_file = Path::new(&lead_binding.root_path).join("node_modules/pkg/index.js");
        assert!(nm_file.is_file(), "expected ignored {} inside FUSE mount", nm_file.display());
        assert!(fs::read_to_string(&nm_file).unwrap().contains("42"));

        // 2. Lead edits README.md and commits.
        fs::write(Path::new(&lead_binding.root_path).join("README.md"), "lead change\n").unwrap();
        let lead_commit = rt
            .block_on(backend.commit_workspace(
                &lead_binding,
                "lead edit",
                "topic:e2e:lead:lead1",
            ))
            .expect("lead commit failed");

        // 3. Worker forks from Lead at --at <lead_commit>.
        let worker_tid = ThreadId::new("thread_e2e_worker");
        let worker_binding = rt
            .block_on(backend.prepare_child_workspace_from_parent(
                lead_binding.layerfs.as_ref().unwrap(),
                &worker_tid,
                Some(&lead_commit.commit),
                "topic:e2e:worker:worker1",
                None,
            ))
            .expect("worker fork failed");
        guard.bindings.push(worker_binding.clone());

        // Verify worker sees Lead's edit AND ignored node_modules/.
        assert_eq!(
            fs::read_to_string(Path::new(&worker_binding.root_path).join("README.md")).unwrap(),
            "lead change\n"
        );
        assert!(Path::new(&worker_binding.root_path).join("node_modules/pkg/index.js").is_file());

        // 4. Worker edits README.md and commits.
        fs::write(Path::new(&worker_binding.root_path).join("README.md"), "worker change\n")
            .unwrap();
        let worker_commit = rt
            .block_on(backend.commit_workspace(
                &worker_binding,
                "worker edit",
                "topic:e2e:worker:worker1",
            ))
            .expect("worker commit failed");
        assert_ne!(worker_commit.commit, lead_commit.commit);

        // 5. Provenance history spans worker -> lead -> base.
        let history_page = rt
            .block_on(backend.file_history_provenance(
                &worker_binding,
                "README.md",
                "topic:e2e:worker:worker1",
            ))
            .expect("file history failed");
        assert!(!history_page.truncated);
        assert!(
            history_page.entries.len() >= 2,
            "expected multi-step provenance, got {:?}",
            history_page.entries
        );
        let commits: Vec<&str> = history_page.entries.iter().map(|h| h.commit.as_str()).collect();
        assert!(commits.contains(&lead_commit.commit.as_str()));
        assert!(commits.contains(&worker_commit.commit.as_str()));
        assert!(
            history_page
                .entries
                .iter()
                .filter(|h| h.commit == lead_commit.commit || h.commit == worker_commit.commit)
                .all(|h| h.created_at.is_some()),
            "real layerfs commit history entries must populate created_at: {:?}",
            history_page.entries
        );
        assert!(
            lead_binding
                .layerfs
                .as_ref()
                .and_then(|m| m.last_commit_id.as_ref())
                .is_some(),
            "lead binding should persist initial prepared checkout commit"
        );

        // 6. ensure_ready and validate_managed_workspace succeed on both mounted workspaces.
        backend.ensure_ready(&lead_binding).expect("lead ensure_ready");
        backend.ensure_ready(&worker_binding).expect("worker ensure_ready");
        backend
            .validate_managed_workspace(&repo, &lead_tid, &lead_binding)
            .expect("lead validate_managed_workspace");
        backend
            .validate_managed_workspace(&repo, &worker_tid, &worker_binding)
            .expect("worker validate_managed_workspace");

        // 7. Explicit teardown & assertions on the happy path; guard handles early panics.
        guard.active = false;
        rt.block_on(backend.remove_worktree(&worker_binding))
            .expect("worker remove_worktree");
        assert!(
            !Path::new(&worker_binding.root_path).exists(),
            "worker mount dir should be removed"
        );
        rt.block_on(backend.remove_worktree(&lead_binding))
            .expect("lead remove_worktree");
        assert!(
            !Path::new(&lead_binding.root_path).exists(),
            "lead mount dir should be removed"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_preflight_rejects_disallowed_lww_policy() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-lww-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let log = base.join("calls.log");
        init_git_repo(&repo, false);

        fs::write(repo.join(".lww"), "%include .gitignore\nsrc/lib.rs\n").unwrap();
        assert!(run_git_output(&repo, &["add", ".lww"]).unwrap().status.success());
        assert!(run_git_output(&repo, &["commit", "-m", "bad lww"]).unwrap().status.success());

        let fake_bin = write_script(
            &base,
            "layerfs-lww",
            &format!(
                r#"#!/bin/sh
echo "$@" >> '{}'
case "$1 $2" in
  "home init") echo '{{"home":"/h","unchanged":false}}' ;;
  "store get") echo '{{"engine":"sqlite","state":"ready"}}' ;;
  "project get") echo '{{"error":"NotFound","message":"missing"}}'; exit 125 ;;
  *) echo '{{"error":"InvalidInput","message":"unexpected"}}'; exit 125 ;;
esac
"#,
                log.display()
            ),
        );
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            base.join("mnt"),
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();
        let err = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &ThreadId::new("t_lww"), None, None))
            .unwrap_err();
        assert!(err.to_string().contains("refusing disallowed /.lww rule"), "got: {err}");
        let calls = fs::read_to_string(&log).unwrap_or_default();
        assert!(!calls.contains("project init"), "must not call project init with bad /.lww");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_remount_unmounts_broken_and_verifies_live_binding() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-remount-{}", uuid::Uuid::new_v4()));
        let mounts_root = base.join("mnt");
        let mount_path = mounts_root.join("t-remount");
        let state_dir = base.join("state");
        let log = base.join("calls.log");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&mounts_root).unwrap();

        let script = format!(
            r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
ws_file = os.path.join({state_dir:?}, "ws.json")
if args[:2] == ["workspace", "status"]:
    print(json.dumps({{"state": "broken", "reason": "transport endpoint not connected"}}))
elif args[:2] == ["workspace", "unmount"]:
    if os.path.exists(ws_file):
        os.remove(ws_file)
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
elif args[:2] == ["workspace", "mount"]:
    pi = args.index("--path")
    ni = args.index("--name")
    item = {{
        "workspace": f"host:{{args[ni + 1]}}",
        "path": args[pi + 1],
        "project": args[2],
        "branch": args[3],
        "id": "ws-new-id",
        "commit": "c-remounted",
    }}
    json.dump([item], open(ws_file, "w"))
    print(json.dumps(item))
elif args[:2] == ["workspace", "list"]:
    items = json.load(open(ws_file)) if os.path.exists(ws_file) else []
    print(json.dumps({{"items": items}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
            log = log.display().to_string(),
            state_dir = state_dir.display().to_string(),
        );
        let fake_bin = write_script(&base, "layerfs-remount", &script);
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: mount_path.to_string_lossy().into_owned(),
            branch: Some("feat".to_owned()),
            base_commit: Some("abc".to_owned()),
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "thread-b1".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: "host:cgear-t1".to_owned(),
                workspace_id: Some("ws-old-id".to_owned()),
                caller: Some("thread:t1".to_owned()),
                base_layerfs_commit: Some("c0".to_owned()),
                last_commit_id: Some("c1".to_owned()),
            }),
        };

        let rt = tokio::runtime::Runtime::new().unwrap();
        let updated = rt
            .block_on(WorkspaceBackend::remount_workspace(&backend, &binding, "thread:t1"))
            .expect("remount broken workspace");
        let meta = updated.layerfs.expect("layerfs meta");
        assert_eq!(meta.workspace_id.as_deref(), Some("ws-new-id"));
        assert_eq!(meta.last_commit_id.as_deref(), Some("c-remounted"));
        assert_eq!(meta.base_layerfs_commit.as_deref(), Some("c-remounted"));
        assert!(mount_path.is_dir(), "mount dir should be recreated");

        let calls = fs::read_to_string(&log).unwrap();
        let unmount_pos = calls
            .find("workspace unmount host:cgear-t1 --caller thread:t1 --json --detail")
            .expect("broken workspace unmount");
        let mount_pos = calls.find("workspace mount cgear/p1 thread-b1").expect("mount after unmount");
        let list_pos = calls.find("workspace list --project cgear/p1").expect("verify live binding");
        assert!(unmount_pos < mount_pos && mount_pos < list_pos, "wrong call order:\n{calls}");
        assert!(
            !calls.contains("--discard") && !calls.contains("--force"),
            "v2.0.2 recovery unmount must not pass --discard or --force:\n{calls}"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_refresh_project_base_publishes_with_expected_commit() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-refresh-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let state_dir = base.join("state");
        let log = base.join("calls.log");
        fs::create_dir_all(&state_dir).unwrap();
        init_git_repo(&repo, true);

        let snap = state_dir.join("snap");
        let script = format!(
            r#"#!/usr/bin/env python3
import json, os, shutil, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
snap = {snap:?}
if args[:2] == ["home", "init"]:
    print(json.dumps({{"home": {state_dir:?}, "unchanged": False}}))
elif args[:2] == ["store", "get"]:
    print(json.dumps({{"engine": "sqlite", "state": "ready"}}))
elif args[:2] == ["project", "get"]:
    if not os.path.exists(snap):
        print(json.dumps({{"error": "NotFound", "message": "missing"}}))
        sys.exit(125)
    print(json.dumps({{"store": "cgear", "state": "ready", "commit": "c-main-0"}}))
elif args[:2] == ["project", "init"]:
    shutil.copytree(args[3], snap)
    print(json.dumps({{"commit": "c-main-0", "outcome": "created"}}))
elif args[:2] == ["branch", "fork"]:
    print(json.dumps({{"commit": "c-main-0", "outcome": "forked", "branch": args[3]}}))
elif args[:2] == ["workspace", "mount"]:
    mp = args[args.index("--path") + 1]
    name = args[args.index("--name") + 1]
    for entry in os.listdir(snap):
        s = os.path.join(snap, entry)
        d = os.path.join(mp, entry)
        if os.path.isdir(s):
            shutil.copytree(s, d)
        else:
            shutil.copy2(s, d)
    print(json.dumps({{"workspace": f"host:{{name}}", "path": mp, "commit": "c-main-0"}}))
elif args[:2] == ["workspace", "commit"]:
    print(json.dumps({{"commit": "c-refresh-1", "unchanged": False}}))
elif args[:2] == ["branch", "publish"]:
    print(json.dumps({{"commit": "c-main-1", "unchanged": False}}))
elif args[:2] == ["workspace", "unmount"]:
    print(json.dumps({{"ok": True}}))
elif args[:2] == ["branch", "remove"]:
    print(json.dumps({{"ok": True}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
            log = log.display().to_string(),
            snap = snap.display().to_string(),
            state_dir = state_dir.display().to_string(),
        );
        let fake_bin = write_script(&base, "layerfs-refresh", &script);
        let mounts_root = base.join("mnt");
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        // First call initializes the project base.
        let c0 = rt
            .block_on(WorkspaceBackend::refresh_project_base(&backend, repo.to_str().unwrap(), "system:cgear"))
            .expect("init base");
        assert_eq!(c0, "c-main-0");

        // Advance host repo and refresh.
        fs::write(repo.join("README.md"), "updated\n").unwrap();
        assert!(run_git_output(&repo, &["add", "README.md"]).unwrap().status.success());
        assert!(run_git_output(&repo, &["commit", "-m", "v2"]).unwrap().status.success());

        let c1 = rt
            .block_on(WorkspaceBackend::refresh_project_base(&backend, repo.to_str().unwrap(), "system:cgear"))
            .expect("refresh base");
        assert_eq!(c1, "c-main-1");

        let calls = fs::read_to_string(&log).unwrap();
        assert!(calls.contains("--at c-main-0"), "expected fork --at c-main-0:\n{calls}");
        assert!(calls.contains("branch publish"), "expected branch publish:\n{calls}");
        assert!(calls.contains("--at c-refresh-1 --expected c-main-0"), "expected optimistic publish:\n{calls}");
        let unmount_line = calls
            .lines()
            .find(|line| line.starts_with("workspace unmount host:cgear-refresh-"))
            .unwrap_or_else(|| panic!("expected temp unmount:\n{calls}"));
        assert!(
            unmount_line.contains("--caller system:cgear --json --detail"),
            "expected standard provenance/json flags in temp unmount: {unmount_line}"
        );
        assert!(
            !unmount_line.contains("--discard") && !unmount_line.contains("--force"),
            "v2.0.2 temp unmount must not pass --discard or --force: {unmount_line}"
        );
        assert!(calls.contains("branch remove "), "expected temp branch removal:\n{calls}");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn real_linux_fuse_remount_and_non_destructive_refresh_base() {
        struct CleanupGuard<'a> {
            backend: &'a LayerfsBackend,
            rt: &'a tokio::runtime::Runtime,
            base: PathBuf,
            bindings: Vec<WorkspaceBinding>,
            active: bool,
        }
        impl Drop for CleanupGuard<'_> {
            fn drop(&mut self) {
                if !self.active {
                    return;
                }
                for binding in self.bindings.iter().rev() {
                    let _ = self.rt.block_on(self.backend.remove_worktree(binding));
                }
                let _ = fs::remove_dir_all(&self.base);
            }
        }

        let cap = crate::layerfs_probe::probe_layerfs_capability(None);
        if !cap.available {
            eprintln!("skipping real_linux_fuse_remount_and_non_destructive_refresh_base: {:?}", cap.reason);
            return;
        }
        let Some(binary_path) = cap.binary_path.map(PathBuf::from) else {
            return;
        };
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        let cache_root = home.join(".cache");
        let _ = fs::create_dir_all(&cache_root);
        let is_supported_fs = run_command_with_timeout(
            Command::new("df").args(["-T", cache_root.to_str().unwrap()]),
            Duration::from_secs(5),
            4096,
            "df -T",
        )
        .ok()
        .is_some_and(|out| {
            let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
            text.contains("ext4") || text.contains("xfs") || text.contains("btrfs")
        });
        if !is_supported_fs {
            eprintln!("skipping real_linux_fuse_remount_and_non_destructive_refresh_base: ~/.cache is not ext4/xfs/btrfs");
            return;
        }

        let base = cache_root.join(format!("cgear-lfs-e2e-p3a-{}", uuid::Uuid::new_v4().simple()));
        let repo = base.join("repo");
        let lfs_root = base.join("layerfs");
        let mounts_root = base.join("mounts");
        init_git_repo(&repo, true);
        fs::write(repo.join(".gitignore"), "node_modules/\ntarget/\nstale-cache/\n").unwrap();
        fs::write(repo.join("node_modules/old.js"), "stale file inside kept dir\n").unwrap();
        fs::create_dir_all(repo.join("stale-cache")).unwrap();
        fs::write(repo.join("stale-cache/temp.txt"), "entire dir to delete\n").unwrap();
        fs::write(repo.join("OLD.md"), "old file\n").unwrap();
        assert!(run_git_output(&repo, &["add", ".gitignore", "OLD.md"]).unwrap().status.success());
        assert!(run_git_output(&repo, &["commit", "-m", "add old and stale ignored"]).unwrap().status.success());

        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            binary_path,
            lfs_root,
            mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();
        let mut guard = CleanupGuard {
            backend: &backend,
            rt: &rt,
            base: base.clone(),
            bindings: Vec::new(),
            active: true,
        };

        // 1. Create active thread t1 at v1.
        let t1_id = ThreadId::new("thread_p3a_t1");
        let t1 = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &t1_id, None, None))
            .expect("prepare t1");
        guard.bindings.push(t1.clone());
        fs::write(Path::new(&t1.root_path).join("LOCAL.md"), "t1-local\n").unwrap();

        // 2. Advance host repo to v2 (modify README, add NEW.md, delete OLD.md,
        //    update ignored cache, delete one file inside kept dir, delete entire ignored dir).
        fs::write(repo.join("README.md"), "v2 content\n").unwrap();
        fs::write(repo.join("NEW.md"), "new file\n").unwrap();
        fs::remove_file(repo.join("OLD.md")).unwrap();
        fs::write(repo.join("node_modules/pkg/index.js"), "module.exports = 99;\n").unwrap();
        fs::remove_file(repo.join("node_modules/old.js")).unwrap();
        fs::remove_dir_all(repo.join("stale-cache")).unwrap();
        assert!(run_git_output(&repo, &["add", "-A"]).unwrap().status.success());
        assert!(run_git_output(&repo, &["commit", "-m", "v2"]).unwrap().status.success());
        let v2_sha = run_git_stdout(&repo, &["rev-parse", "HEAD"]).unwrap();

        // 3. Non-destructive base refresh advances main without mutating active thread t1.
        let refreshed_commit = rt
            .block_on(WorkspaceBackend::refresh_project_base(&backend, repo.to_str().unwrap(), "system:cgear"))
            .expect("refresh_project_base");
        assert!(!refreshed_commit.is_empty());

        assert_eq!(fs::read_to_string(Path::new(&t1.root_path).join("README.md")).unwrap(), "initial\n");
        assert!(Path::new(&t1.root_path).join("OLD.md").is_file(), "active thread must keep OLD.md");
        assert!(!Path::new(&t1.root_path).join("NEW.md").exists(), "active thread must not see NEW.md");
        assert!(Path::new(&t1.root_path).join("node_modules/old.js").is_file(), "active thread must keep old.js");
        assert!(Path::new(&t1.root_path).join("stale-cache/temp.txt").is_file(), "active thread must keep stale-cache");
        assert_eq!(fs::read_to_string(Path::new(&t1.root_path).join("LOCAL.md")).unwrap(), "t1-local\n");

        // 4. New thread t2 created after refresh receives updated v2 base and clean ignored cache.
        let t2_id = ThreadId::new("thread_p3a_t2");
        let t2 = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &t2_id, None, None))
            .expect("prepare t2");
        guard.bindings.push(t2.clone());
        assert_eq!(t2.base_commit.as_deref(), Some(v2_sha.as_str()));
        assert_eq!(fs::read_to_string(Path::new(&t2.root_path).join("README.md")).unwrap(), "v2 content\n");
        assert!(Path::new(&t2.root_path).join("NEW.md").is_file());
        assert!(!Path::new(&t2.root_path).join("OLD.md").exists());
        assert!(
            fs::read_to_string(Path::new(&t2.root_path).join("node_modules/pkg/index.js"))
                .unwrap()
                .contains("99"),
            "expected refreshed warm ignored cache in new thread"
        );
        assert!(
            !Path::new(&t2.root_path).join("node_modules/old.js").exists(),
            "deleted file inside kept ignored dir must be removed on base refresh"
        );
        assert!(
            !Path::new(&t2.root_path).join("stale-cache").exists(),
            "deleted ignored directory must be removed on base refresh"
        );

        // 5. Commit t1, unmount externally, then remount via WorkspaceBackend::remount_workspace.
        let t1_commit = rt
            .block_on(WorkspaceBackend::commit_workspace_state(&backend, &t1, "t1 turn checkpoint", "thread:p3a_t1"))
            .expect("commit t1")
            .expect("layerfs commit id");
        let handle = t1.layerfs.as_ref().unwrap().workspace_handle.clone();
        backend
            .run_json_command(&["workspace", "unmount", &handle], "thread:p3a_t1", backend.config.command_timeout, Some(&t1.root_path))
            .expect("unmount t1");
        assert!(backend.ensure_ready(&t1).is_err(), "unmounted t1 must fail closed");

        let t1_remounted = rt
            .block_on(WorkspaceBackend::remount_workspace(&backend, &t1, "thread:p3a_t1"))
            .expect("remount t1");
        backend.ensure_ready(&t1_remounted).expect("remounted t1 must be ready");
        assert_eq!(
            t1_remounted.layerfs.as_ref().unwrap().last_commit_id.as_deref(),
            Some(t1_commit.as_str())
        );
        assert_eq!(fs::read_to_string(Path::new(&t1_remounted.root_path).join("LOCAL.md")).unwrap(), "t1-local\n");
        assert_eq!(fs::read_to_string(Path::new(&t1_remounted.root_path).join("README.md")).unwrap(), "initial\n");

        guard.active = false;
        rt.block_on(backend.remove_worktree(&t2)).expect("remove t2");
        rt.block_on(backend.remove_worktree(&t1_remounted)).expect("remove t1");
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn remount_rejects_non_empty_or_symlink_and_maps_unavailable_without_mount_path() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-p2-{}", uuid::Uuid::new_v4()));
        let mounts_root = base.join("mnt");
        let mount_path = mounts_root.join("t-bad");
        let log = base.join("calls.log");
        fs::create_dir_all(&mounts_root).unwrap();

        let idle_bin = write_script(
            &base,
            "layerfs-idle",
            &format!(
                r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
if args[:2] == ["workspace", "status"]:
    print(json.dumps({{"state": "idle", "reason": "daemon stopped"}}))
else:
    print(json.dumps({{"error": "Unavailable", "message": "daemon down", "fix": "restart"}}))
    sys.exit(125)
"#,
                log = log.display().to_string(),
            ),
        );
        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &idle_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: mount_path.to_string_lossy().into_owned(),
            branch: Some("feat".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "thread-b1".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: "host:cgear-t1".to_owned(),
                workspace_id: Some("ws-1".to_owned()),
                caller: Some("thread:t1".to_owned()),
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        };
        let rt = tokio::runtime::Runtime::new().unwrap();

        // 1. Non-empty directory rejected before calling `workspace mount`.
        fs::create_dir_all(&mount_path).unwrap();
        fs::write(mount_path.join("leftover.txt"), "data").unwrap();
        let err = rt
            .block_on(WorkspaceBackend::remount_workspace(&backend, &binding, "thread:t1"))
            .unwrap_err();
        assert!(err.to_string().contains("not empty"), "got: {err}");
        let calls = fs::read_to_string(&log).unwrap_or_default();
        assert!(!calls.contains("workspace mount"), "must not mount over non-empty dir:\n{calls}");

        // 2. Symlink rejected before calling `workspace mount`.
        fs::remove_dir_all(&mount_path).unwrap();
        let outside = base.join("outside");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, &mount_path).unwrap();
        let err = rt
            .block_on(WorkspaceBackend::remount_workspace(&backend, &binding, "thread:t1"))
            .unwrap_err();
        assert!(err.to_string().contains("not a directory"), "got: {err}");

        // 3. CLI `Unavailable` without mount path maps to WorkspaceBackendError::Unavailable.
        let cli_err = LayerfsCliError {
            code: Some("Unavailable".to_owned()),
            message: "daemon unreachable".to_owned(),
            fix: None,
            exit_code: Some(125),
        };
        assert!(matches!(
            cli_err.into_workspace_error(None),
            WorkspaceBackendError::Unavailable {
                backend: WorkspaceBackendKind::Layerfs,
                ..
            }
        ));

        // 4. Ready remount adopts refreshed live workspace_id when path/project/branch match,
        //    while ensure_ready remains strict on mismatched workspace_id.
        fs::remove_file(&mount_path).unwrap();
        let ready_bin = write_script(
            &base,
            "layerfs-ready-new-id",
            &format!(
                r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["workspace", "status"]:
    print(json.dumps({{"state": "ready", "branch": "thread-b1", "commit": "c-live", "branch_head": "c-live", "changes": []}}))
elif args[:2] == ["workspace", "list"]:
    print(json.dumps({{"items": [{{
        "workspace": "host:cgear-t1",
        "path": {mount_path:?},
        "project": "cgear/p1",
        "branch": "thread-b1",
        "id": "ws-live-new"
    }}]}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
                mount_path = mount_path.to_string_lossy().into_owned(),
            ),
        );
        let ready_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &ready_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        assert!(
            ready_backend.ensure_ready(&binding).is_err(),
            "ensure_ready must still reject stale workspace_id"
        );
        let adopted = rt
            .block_on(WorkspaceBackend::remount_workspace(&ready_backend, &binding, "thread:t1"))
            .expect("remount should adopt live workspace_id when path/project/branch match");
        let adopted_meta = adopted.layerfs.unwrap();
        assert_eq!(adopted_meta.workspace_id.as_deref(), Some("ws-live-new"));
        assert_eq!(adopted_meta.last_commit_id.as_deref(), Some("c-live"));

        // 5. CapacityExceeded health check is preserved and never falls through to mountpoint checks.
        let cap_log = base.join("cap-calls.log");
        let cap_bin = write_script(
            &base,
            "layerfs-capacity",
            &format!(
                r#"#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({cap_log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
print(json.dumps({{"error": "Capacity", "message": "store quota reached", "fix": "free space"}}))
sys.exit(125)
"#,
                cap_log = cap_log.display().to_string(),
            ),
        );
        let cap_backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &cap_bin,
            base.join("lfs"),
            &mounts_root,
        ));
        let cap_err = rt
            .block_on(WorkspaceBackend::remount_workspace(&cap_backend, &binding, "thread:t1"))
            .unwrap_err();
        assert!(matches!(cap_err, WorkspaceBackendError::CapacityExceeded { .. }), "got: {cap_err}");
        let cap_calls = fs::read_to_string(&cap_log).unwrap_or_default();
        assert!(!cap_calls.contains("workspace mount"), "must not call mount on CapacityExceeded:\n{cap_calls}");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn compact_store_project_status_and_unmount_preserve_branch() {
        let base = std::env::temp_dir().join(format!("cgear-lfs-ops-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let lfs_root = base.join("lfs");
        let mounts_root = base.join("mnt");
        let log = base.join("calls.log");
        init_git_repo(&repo, false);
        let store_dir = lfs_root.join("home").join("store").join("cgear");
        fs::create_dir_all(&store_dir).unwrap();
        fs::write(store_dir.join("store.sqlite"), vec![0u8; 4096]).unwrap();
        fs::create_dir_all(&mounts_root).unwrap();
        let mount_path = mounts_root.join("t-unmount");
        fs::create_dir_all(&mount_path).unwrap();

        let fake_bin = write_script(
            &base,
            "layerfs-ops",
            &format!(
                r#"#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open({log:?}, "a") as f:
    f.write(" ".join(args) + "\n")
if args[:2] == ["project", "get"]:
    if os.path.exists({present_flag:?}):
        print(json.dumps({{"store": "cgear", "state": "ready", "commit": "lfs-base-abc123"}}))
    else:
        print(json.dumps({{"error": "NotFound", "message": "missing"}}))
        sys.exit(125)
elif args[:2] == ["store", "compact"]:
    p = {sqlite_path:?}
    with open(p, "wb") as sf:
        sf.write(b"\0" * 2048)
    print(json.dumps({{
        "freed_bytes": 2048,
        "outcome": "compacted",
        "store": "cgear",
        "generation_before": 1,
        "generation_after": 2,
        "dead_bytes": 2048,
        "discarded_bytes": 0,
        "reusable_bytes": 0,
        "peak_temp_bytes": 1024,
        "residue_bytes": 0,
        "estimate": True,
    }}))
elif args[:2] == ["workspace", "unmount"]:
    if os.path.exists({missing_ws_flag:?}):
        print(json.dumps({{"error": "NotFound", "message": "no workspace"}}))
        sys.exit(125)
    print(json.dumps({{"ok": True, "outcome": "unmounted"}}))
else:
    print(json.dumps({{"error": "InvalidInput", "message": f"unexpected {{args}}"}}))
    sys.exit(125)
"#,
                log = log.display().to_string(),
                present_flag = base.join("project-present").display().to_string(),
                sqlite_path = store_dir.join("store.sqlite").display().to_string(),
                missing_ws_flag = base.join("ws-missing").display().to_string(),
            ),
        );

        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            &fake_bin,
            &lfs_root,
            &mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();

        // 1. project get NotFound -> Ok(None)
        assert_eq!(
            rt.block_on(backend.get_project_base_status(repo.to_str().unwrap(), "system:cgear"))
                .unwrap(),
            None
        );

        // 2. project get ready -> Ok(Some(commit))
        fs::write(base.join("project-present"), "1").unwrap();
        assert_eq!(
            rt.block_on(backend.get_project_base_status(repo.to_str().unwrap(), "system:cgear"))
                .unwrap(),
            Some("lfs-base-abc123".to_owned())
        );

        // 3. compact_store returns v2.0.2 stats and before/after file sizes
        let compacted = rt.block_on(backend.compact_store("system:cgear")).unwrap();
        assert_eq!(compacted.store, "cgear");
        assert_eq!(compacted.outcome.as_deref(), Some("compacted"));
        assert_eq!(compacted.freed_bytes, 2048);
        assert_eq!(compacted.store_bytes_before, Some(4096));
        assert_eq!(compacted.store_bytes_after, Some(2048));
        assert_eq!(compacted.generation_before, Some(1));
        assert_eq!(compacted.generation_after, Some(2));
        assert_eq!(compacted.estimate, Some(true));

        // 4. unmount_workspace unmounts without calling branch remove
        let binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: mount_path.to_string_lossy().into_owned(),
            branch: Some("feat".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "worker-b1".to_owned(),
                parent_branch: Some("main".to_owned()),
                workspace_handle: "host:cgear-w1".to_owned(),
                workspace_id: Some("ws-1".to_owned()),
                caller: Some("topic:top1:worker:w1".to_owned()),
                base_layerfs_commit: None,
                last_commit_id: Some("c1".to_owned()),
            }),
        };
        rt.block_on(backend.unmount_workspace_preserve_branch(&binding, "topic:top1:worker:w1"))
            .unwrap();
        assert!(!mount_path.exists(), "empty mount dir removed after unmount");

        // 5. unmount_workspace tolerates NotFound idempotently
        fs::write(base.join("ws-missing"), "1").unwrap();
        rt.block_on(backend.unmount_workspace_preserve_branch(&binding, "topic:top1:worker:w1"))
            .unwrap();

        // 6. commit_workspace timeout maps to CommandFailed (never MountUnavailable).
        let timeout_bin = write_script(
            &base,
            "layerfs-commit-timeout",
            "#!/usr/bin/env python3\nimport time\ntime.sleep(5)\n",
        );
        let mut timeout_cfg = LayerfsBackendConfig::new(&timeout_bin, &lfs_root, &mounts_root);
        timeout_cfg.command_timeout = Duration::from_millis(120);
        let timeout_backend = LayerfsBackend::new(timeout_cfg);
        let err = rt
            .block_on(timeout_backend.commit_workspace_state(&binding, "save", "topic:top1:worker:w1"))
            .expect_err("timed-out commit must fail");
        assert!(
            matches!(err, WorkspaceBackendError::CommandFailed(_)),
            "expected CommandFailed on commit timeout, got: {err:?}"
        );

        let calls = fs::read_to_string(&log).unwrap();
        assert!(
            calls.contains("store compact cgear --caller system:cgear --json --detail"),
            "missing compact call:\n{calls}"
        );
        assert!(
            !calls.contains("branch remove"),
            "unmount_workspace must preserve branch in store:\n{calls}"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn real_linux_fuse_unmount_preserve_branch_remount_and_compact() {
        struct CleanupGuard<'a> {
            backend: &'a LayerfsBackend,
            rt: &'a tokio::runtime::Runtime,
            base: PathBuf,
            bindings: Vec<WorkspaceBinding>,
            active: bool,
        }
        impl Drop for CleanupGuard<'_> {
            fn drop(&mut self) {
                if !self.active {
                    return;
                }
                for binding in self.bindings.iter().rev() {
                    let _ = self.rt.block_on(self.backend.remove_worktree(binding));
                }
                let _ = fs::remove_dir_all(&self.base);
            }
        }

        let cap = crate::layerfs_probe::probe_layerfs_capability(None);
        if !cap.available {
            eprintln!("skipping real_linux_fuse_unmount_preserve_branch_remount_and_compact: {:?}", cap.reason);
            return;
        }
        let Some(binary_path) = cap.binary_path.map(PathBuf::from) else {
            return;
        };
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        let cache_root = home.join(".cache");
        let _ = fs::create_dir_all(&cache_root);
        let is_supported_fs = run_command_with_timeout(
            Command::new("df").args(["-T", cache_root.to_str().unwrap()]),
            Duration::from_secs(5),
            4096,
            "df -T",
        )
        .ok()
        .is_some_and(|out| {
            let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
            text.contains("ext4") || text.contains("xfs") || text.contains("btrfs")
        });
        if !is_supported_fs {
            eprintln!("skipping real_linux_fuse_unmount_preserve_branch_remount_and_compact: ~/.cache is not ext4/xfs/btrfs");
            return;
        }

        let base = cache_root.join(format!("cgear-lfs-e2e-ops-{}", uuid::Uuid::new_v4().simple()));
        let repo = base.join("repo");
        let lfs_root = base.join("layerfs");
        let mounts_root = base.join("mounts");
        init_git_repo(&repo, false);

        let backend = LayerfsBackend::new(LayerfsBackendConfig::new(
            binary_path,
            lfs_root,
            mounts_root,
        ));
        let rt = tokio::runtime::Runtime::new().unwrap();
        let mut guard = CleanupGuard {
            backend: &backend,
            rt: &rt,
            base: base.clone(),
            bindings: Vec::new(),
            active: true,
        };

        // 1. Before init, status is None.
        assert_eq!(
            rt.block_on(WorkspaceBackend::get_project_base_status(
                &backend,
                repo.to_str().unwrap(),
                "system:cgear",
            ))
            .unwrap(),
            None
        );

        // 2. Prewarm project, then status returns Some(commit).
        rt.block_on(WorkspaceBackend::prewarm_project(&backend, repo.to_str().unwrap()))
            .expect("prewarm_project");
        let base_commit = rt
            .block_on(WorkspaceBackend::get_project_base_status(
                &backend,
                repo.to_str().unwrap(),
                "system:cgear",
            ))
            .expect("get_project_base_status after prewarm")
            .expect("initialized commit");
        assert!(!base_commit.is_empty());

        // 3. Prepare workspace, write and commit a file.
        let tid = ThreadId::new("thread_ops_unmount");
        let binding = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &tid, None, None))
            .expect("prepare_worktree");
        guard.bindings.push(binding.clone());
        fs::write(Path::new(&binding.root_path).join("PERSISTED.txt"), "kept across unmount\n").unwrap();
        let commit_id = rt
            .block_on(WorkspaceBackend::commit_workspace_state(&backend, &binding, "before unmount", "thread:ops_unmount"))
            .expect("commit")
            .expect("commit id");

        // 4. Unmount preserving branch in Store (and idempotent second unmount).
        rt.block_on(WorkspaceBackend::unmount_workspace(&backend, &binding, "thread:ops_unmount"))
            .expect("unmount_workspace");
        assert!(backend.ensure_ready(&binding).is_err(), "unmounted workspace must fail closed");
        rt.block_on(WorkspaceBackend::unmount_workspace(&backend, &binding, "thread:ops_unmount"))
            .expect("second unmount_workspace is idempotent");

        // 5. Remount restores committed file and commit id.
        let remounted = rt
            .block_on(WorkspaceBackend::remount_workspace(&backend, &binding, "thread:ops_unmount"))
            .expect("remount_workspace");
        backend.ensure_ready(&remounted).expect("remounted ready");
        assert_eq!(
            remounted.layerfs.as_ref().unwrap().last_commit_id.as_deref(),
            Some(commit_id.as_str())
        );
        assert_eq!(
            fs::read_to_string(Path::new(&remounted.root_path).join("PERSISTED.txt")).unwrap(),
            "kept across unmount\n"
        );

        // 6. Remove worktree and run real `layerfs store compact`.
        guard.active = false;
        rt.block_on(backend.remove_worktree(&remounted)).expect("remove_worktree");
        let compact = rt
            .block_on(WorkspaceBackend::compact_store(&backend, "system:cgear"))
            .expect("compact_store");
        assert_eq!(compact.store, "cgear");
        assert!(compact.store_bytes_before.is_some());
        assert!(compact.store_bytes_after.is_some());
        assert!(compact.outcome.is_some());

        let _ = fs::remove_dir_all(&base);
    }
}
