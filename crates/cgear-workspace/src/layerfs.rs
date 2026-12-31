//! Optional LayerFS execution workspace backend backed by the `layerfs` CLI (`>= 2.0.1`).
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
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::{
    LayerfsBindingMeta, LayerfsStoreKind, ThreadId, WorkspaceBackend, WorkspaceBackendError,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode, WorktreePullRequest,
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

/// Single provenance history entry returned by [`LayerfsBackend::file_history_provenance`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsFileHistoryEntry {
    pub commit: String,
    #[serde(default)]
    pub change: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

/// Explicit runtime health classification distinguishing normal idle exit, broken mounts, and capacity limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayerfsWorkspaceHealth {
    Ready {
        branch: Option<String>,
        commit: Option<String>,
        branch_head: Option<String>,
        branch_moved: bool,
        changes_count: usize,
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
                remediation: self.fix.or_else(|| {
                    Some("unmount with --discard --force and remount the workspace".to_owned())
                }),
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
                        .or_else(|| {
                            Some("unmount with --discard --force and remount the workspace".to_owned())
                        }),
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
                _ => {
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
    ) -> Result<Vec<LayerfsFileHistoryEntry>, WorkspaceBackendError> {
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

    /// Query and classify the live health status of a LayerFS binding.
    pub fn check_workspace_health(
        &self,
        meta: &LayerfsBindingMeta,
        root_path: &str,
        caller: &str,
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
                remediation: Some(
                    "unmount with --discard --force and remount the workspace".to_owned(),
                ),
            };
        }
        let res = self.run_json_command(
            &["workspace", "status", &meta.workspace_handle],
            caller,
            self.config.command_timeout,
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
                |message| LayerfsCliError {
                    code: Some("Unavailable".to_owned()),
                    message,
                    fix: None,
                    exit_code: None,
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
            Ok(_) => Ok(()),
            Err(err) if err.is_not_found() => {
                match self.run_raw_cli(
                    &["store", "create", &self.config.store_name],
                    &sys_caller,
                    self.config.command_timeout,
                ) {
                    Ok(_) => Ok(()),
                    Err(create_err) if create_err.is_already_exists() => Ok(()),
                    Err(create_err) => Err(create_err.into_workspace_error(None)),
                }
            }
            Err(err) => Err(err.into_workspace_error(None)),
        }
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
            Ok(_) => Ok((canonical, project_ref)),
            Err(err) if err.is_already_exists() => Ok((canonical, project_ref)),
            Err(err) => Err(err.into_workspace_error(None)),
        }
    }

    fn prepare_mount_dir(&self, thread_id: &ThreadId) -> Result<PathBuf, WorkspaceBackendError> {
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
        let target = canonical_root.join(worktree_directory_name(thread_id));
        if !lexical_is_strict_child(&target, &canonical_root) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "computed mount path {} escapes mounts root {}",
                target.display(),
                canonical_root.display()
            )));
        }
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(WorkspaceBackendError::CommandFailed(format!(
                        "mount path {} exists and is not a directory",
                        target.display()
                    )));
                }
                let mut entries = fs::read_dir(&target).map_err(|err| {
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
                fs::create_dir_all(&target).map_err(|mkdir_err| {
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
                &["workspace", "unmount", handle, "--discard", "--force"],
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
        let caller = validate_caller_value(caller)?;
        let lfs_branch = unique_layerfs_name(branch_prefix, thread_id);
        let ws_name = unique_layerfs_name("cgear", thread_id);

        let mut fork_args = vec!["branch", "fork", project_ref, &lfs_branch, parent_branch];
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
        let fork_val = self.run_json_command(&fork_args, &caller, self.config.command_timeout, None)?;
        let base_layerfs_commit = fork_val
            .get("commit")
            .and_then(|v| v.as_str())
            .map(str::to_owned);

        let mount_dir = match self.prepare_mount_dir(thread_id) {
            Ok(dir) => dir,
            Err(err) => {
                self.cleanup_failed_prepare(project_ref, &lfs_branch, None, None);
                return Err(err);
            }
        };
        let mount_dir_str = mount_dir.to_string_lossy().into_owned();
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
            &caller,
            self.config.command_timeout,
            Some(&mount_dir_str),
        ) {
            Ok(val) => val,
            Err(err) => {
                self.cleanup_failed_prepare(project_ref, &lfs_branch, None, Some(&mount_dir));
                return Err(err);
            }
        };

        let workspace_handle = mount_val
            .get("workspace")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("host:{ws_name}"));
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
            caller: Some(caller),
            base_layerfs_commit: mount_commit,
            last_commit_id: None,
        };
        Ok((mount_dir, meta))
    }

    fn prepare_worktree_blocking(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        let (_canonical, project_ref) = self.ensure_project_initialized_blocking(Path::new(repo_root))?;
        let caller = LayerfsCaller::Thread(thread_id.clone()).as_caller_string()?;
        let (mount_dir, meta) =
            self.fork_and_mount(&project_ref, "main", None, thread_id, "thread", &caller)?;

        let git_result = (|| -> Result<(String, String), WorkspaceBackendError> {
            let branch = requested_branch(&mount_dir, thread_id, new_branch)?;
            let base_commit = resolve_base_commit(&mount_dir, base_ref)?;
            let branch_ref = format!("refs/heads/{branch}");
            if git_succeeds(&mount_dir, &["show-ref", "--verify", "--quiet", &branch_ref]) {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "branch {branch} already exists in LayerFS workspace {}",
                    mount_dir.display()
                )));
            }
            let out = run_git_output(
                &mount_dir,
                &["checkout", "--no-track", "-b", &branch, &base_commit],
            )
            .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !out.status.success() {
                let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "git checkout -b {branch} failed in LayerFS mount: {detail}"
                )));
            }
            Ok((branch, base_commit))
        })();

        match git_result {
            Ok((branch, base_commit)) => Ok(WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: WorkspaceBackendKind::Layerfs,
                root_path: mount_dir.to_string_lossy().into_owned(),
                branch: Some(branch),
                base_commit: Some(base_commit),
                repositories: Vec::new(),
                layerfs: Some(meta),
            }),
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
        let (mount_dir, meta) = self.fork_and_mount(
            &parent_meta.project,
            &parent_meta.branch,
            at_commit,
            child_thread_id,
            "worker",
            caller,
        )?;

        let git_result = (|| -> Result<(Option<String>, Option<String>), WorkspaceBackendError> {
            let inside = run_git_output(&mount_dir, &["rev-parse", "--is-inside-work-tree"])
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !inside.status.success() || String::from_utf8_lossy(&inside.stdout).trim() != "true" {
                return Ok((None, None));
            }
            let branch = if let Some(requested) = git_branch {
                let branch = requested_branch(&mount_dir, child_thread_id, Some(requested))?;
                let out = run_git_output(&mount_dir, &["checkout", "--no-track", "-b", &branch])
                    .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
                if !out.status.success() {
                    let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                    return Err(WorkspaceBackendError::CommandFailed(format!(
                        "git checkout -b {branch} failed in child LayerFS mount: {detail}"
                    )));
                }
                Some(branch)
            } else {
                run_git_stdout(&mount_dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()
            };
            let head_commit = run_git_stdout(&mount_dir, &["rev-parse", "--verify", "HEAD^{commit}"]).ok();
            Ok((branch, head_commit))
        })();

        match git_result {
            Ok((branch, base_commit)) => Ok(WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: WorkspaceBackendKind::Layerfs,
                root_path: mount_dir.to_string_lossy().into_owned(),
                branch,
                base_commit,
                repositories: Vec::new(),
                layerfs: Some(meta),
            }),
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
        let (_canonical, project_ref) = self.ensure_project_initialized_blocking(Path::new(repo_root))?;
        let caller = LayerfsCaller::Thread(thread_id.clone()).as_caller_string()?;
        let (mount_dir, meta) =
            self.fork_and_mount(&project_ref, "main", None, thread_id, "thread", &caller)?;

        let git_result = (|| -> Result<(String, String), WorkspaceBackendError> {
            let branch = requested_branch(&mount_dir, thread_id, Some(branch))?;
            let expected = normalize_pinned_sha(expected_sha)
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            verify_pinned_commit(&mount_dir, &expected)
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            let out = run_git_output(&mount_dir, &["checkout", "--", &branch])
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?;
            if !out.status.success() {
                let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "git checkout {branch} failed in LayerFS mount: {detail}"
                )));
            }
            let head = run_git_stdout(&mount_dir, &["rev-parse", "--verify", "HEAD^{commit}"])
                .map_err(|err| WorkspaceBackendError::CommandFailed(err.to_string()))?
                .to_ascii_lowercase();
            if head != expected {
                return Err(WorkspaceBackendError::CommandFailed(format!(
                    "branch '{branch}' HEAD mismatch in LayerFS mount: expected {expected}, found {head}"
                )));
            }
            Ok((branch, expected))
        })();

        match git_result {
            Ok((branch, expected)) => Ok(WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: WorkspaceBackendKind::Layerfs,
                root_path: mount_dir.to_string_lossy().into_owned(),
                branch: Some(branch),
                base_commit: Some(expected),
                repositories: Vec::new(),
                layerfs: Some(meta),
            }),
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
        fs::create_dir_all(&mount_path).map_err(|err| {
            WorkspaceBackendError::Io(format!(
                "failed to ensure mount dir {}: {err}",
                mount_path.display()
            ))
        })?;
        let mount_str = mount_path.to_string_lossy().into_owned();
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
            caller,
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
        }
        updated_meta.caller = Some(validate_caller_value(caller)?);
        let mut updated = binding.clone();
        updated.layerfs = Some(updated_meta);
        Ok(updated)
    }

    fn file_history_provenance_blocking(
        &self,
        binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<Vec<LayerfsFileHistoryEntry>, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let meta = require_layerfs_meta(binding)?;
        let project_path = normalize_project_path(rel_path)?;
        let val = self.run_json_command(
            &[
                "file",
                "history",
                &meta.project,
                &meta.branch,
                &project_path,
                "--traversal",
                "provenance",
            ],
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
        let mut entries = Vec::with_capacity(items.len());
        for item in items {
            let entry: LayerfsFileHistoryEntry = serde_json::from_value(item.clone()).map_err(|err| {
                WorkspaceBackendError::CommandFailed(format!(
                    "invalid entry in layerfs file history response: {err}"
                ))
            })?;
            entries.push(entry);
        }
        Ok(entries)
    }

    fn remove_worktree_blocking(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let meta = require_layerfs_meta(binding)?;
        let sys_caller = LayerfsCaller::System.as_caller_string()?;

        match self.run_raw_cli(
            &[
                "workspace",
                "unmount",
                &meta.workspace_handle,
                "--discard",
                "--force",
            ],
            &sys_caller,
            self.config.command_timeout,
        ) {
            Ok(_) => {}
            Err(err) if err.is_not_found() => {}
            Err(err) => return Err(err.into_workspace_error(Some(&binding.root_path))),
        }

        match self.run_raw_cli(
            &["branch", "remove", &meta.project, &meta.branch],
            &sys_caller,
            self.config.command_timeout,
        ) {
            Ok(_) => {}
            Err(err) if err.is_not_found() => {}
            Err(err) => {
                tracing::warn!(
                    project = %meta.project,
                    branch = %meta.branch,
                    error = %err.formatted_message(),
                    "best-effort LayerFS branch remove failed after unmount"
                );
            }
        }

        let mount_path = Path::new(&binding.root_path);
        if self.is_under_mounts_root_lexical(mount_path) {
            // Never use remove_dir_all: only remove an empty unmounted directory.
            if let Err(err) = fs::remove_dir(mount_path)
                && err.kind() != std::io::ErrorKind::NotFound
            {
                tracing::warn!(
                    path = %mount_path.display(),
                    %err,
                    "could not remove LayerFS mount directory after unmount"
                );
            }
        }
        Ok(())
    }

    fn inspect_workspace_blocking(&self, path: &str) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.ensure_supported_store_kind()?;
        let sys_caller = LayerfsCaller::System.as_caller_string()?;
        let val = self.run_json_command(
            &["workspace", "list"],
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
        Err(WorkspaceBackendError::MountUnavailable {
            path: path.to_owned(),
            reason: "LayerFS workspace not listed as mounted".to_owned(),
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
        let caller = meta
            .caller
            .clone()
            .unwrap_or_else(|| "system:cgear".to_owned());
        match self.check_workspace_health(meta, &binding.root_path, &caller) {
            LayerfsWorkspaceHealth::Ready { .. } => Ok(()),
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
        _project_root: &Path,
        _thread_id: &ThreadId,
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
        // Lexical containment check avoids blocking on a broken FUSE mount.
        if !self.is_under_mounts_root_lexical(Path::new(&binding.root_path)) {
            return Err(WorkspaceBackendError::CommandFailed(format!(
                "LayerFS workspace path '{}' is outside managed mounts root '{}'",
                binding.root_path,
                self.config.mounts_root.display()
            )));
        }
        Ok(())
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
    print(json.dumps({{"workspace": f"host:{{ws_name}}", "path": mount_path, "outcome": "mounted", "branch": args[3], "commit": "c1", "base_layer": "b1", "root": "r1", "id": "ws1", "namespace": 1}}))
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

        let history = rt
            .block_on(backend.file_history_provenance(
                &worker_binding,
                "README.md",
                "topic:t1:worker:w1",
            ))
            .expect("history");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].commit, "c2");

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

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn real_linux_fuse_end_to_end_lifecycle() {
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

        let lead_tid = ThreadId::new("thread_e2e_lead");
        let lead_binding = rt
            .block_on(backend.prepare_worktree(repo.to_str().unwrap(), &lead_tid, None, None))
            .expect("real layerfs prepare_worktree (lead)");

        let mut worker_binding: Option<WorkspaceBinding> = None;
        let test_result = (|| -> Result<(), String> {
            // 1. Verify ignored node_modules/pkg/index.js is inherited inside the FUSE mount.
            let nm_file = Path::new(&lead_binding.root_path).join("node_modules/pkg/index.js");
            if !nm_file.is_file() {
                return Err(format!("expected ignored {} inside FUSE mount", nm_file.display()));
            }
            let nm_content = fs::read_to_string(&nm_file).map_err(|e| e.to_string())?;
            if !nm_content.contains("42") {
                return Err(format!("unexpected node_modules content: {nm_content}"));
            }

            // 2. Lead edits README.md and commits.
            fs::write(Path::new(&lead_binding.root_path).join("README.md"), "lead change\n")
                .map_err(|e| e.to_string())?;
            let lead_commit = rt
                .block_on(backend.commit_workspace(
                    &lead_binding,
                    "lead edit",
                    "topic:e2e:lead:lead1",
                ))
                .map_err(|e| format!("lead commit failed: {e}"))?;

            // 3. Worker forks from Lead at --at <lead_commit>.
            let worker_tid = ThreadId::new("thread_e2e_worker");
            let wb = rt
                .block_on(backend.prepare_child_workspace_from_parent(
                    lead_binding.layerfs.as_ref().unwrap(),
                    &worker_tid,
                    Some(&lead_commit.commit),
                    "topic:e2e:worker:worker1",
                    None,
                ))
                .map_err(|e| format!("worker fork failed: {e}"))?;

            // Verify worker sees Lead's edit AND ignored node_modules/.
            let worker_readme =
                fs::read_to_string(Path::new(&wb.root_path).join("README.md"))
                    .map_err(|e| e.to_string())?;
            if worker_readme != "lead change\n" {
                worker_binding = Some(wb);
                return Err(format!("worker did not see lead edit: {worker_readme:?}"));
            }
            if !Path::new(&wb.root_path).join("node_modules/pkg/index.js").is_file() {
                worker_binding = Some(wb);
                return Err("worker did not inherit ignored node_modules/".to_owned());
            }

            // 4. Worker edits README.md and commits.
            fs::write(Path::new(&wb.root_path).join("README.md"), "worker change\n")
                .map_err(|e| e.to_string())?;
            let worker_commit = rt
                .block_on(backend.commit_workspace(
                    &wb,
                    "worker edit",
                    "topic:e2e:worker:worker1",
                ))
                .map_err(|e| format!("worker commit failed: {e}"))?;
            if worker_commit.commit == lead_commit.commit {
                worker_binding = Some(wb);
                return Err("worker commit matched lead commit unexpectedly".to_owned());
            }

            // 5. Provenance history spans worker -> lead -> base.
            let history = rt
                .block_on(backend.file_history_provenance(
                    &wb,
                    "README.md",
                    "topic:e2e:worker:worker1",
                ))
                .map_err(|e| format!("file history failed: {e}"))?;
            if history.len() < 2 {
                worker_binding = Some(wb);
                return Err(format!(
                    "expected multi-step provenance history, got {} entries: {history:?}",
                    history.len()
                ));
            }
            let commits: Vec<&str> = history.iter().map(|h| h.commit.as_str()).collect();
            if !commits.contains(&lead_commit.commit.as_str())
                || !commits.contains(&worker_commit.commit.as_str())
            {
                worker_binding = Some(wb);
                return Err(format!(
                    "provenance missing expected commits ({}, {}): {history:?}",
                    lead_commit.commit, worker_commit.commit
                ));
            }

            // 6. ensure_ready succeeds on both mounted workspaces.
            backend
                .ensure_ready(&lead_binding)
                .map_err(|e| format!("lead ensure_ready failed: {e}"))?;
            backend
                .ensure_ready(&wb)
                .map_err(|e| format!("worker ensure_ready failed: {e}"))?;

            worker_binding = Some(wb);
            Ok(())
        })();

        // Always unmount & clean up even on assertion failure.
        if let Some(wb) = worker_binding.as_ref() {
            let rm_w = rt.block_on(backend.remove_worktree(wb));
            if let Err(e) = &rm_w {
                eprintln!("warning: worker remove_worktree failed: {e}");
            }
            if test_result.is_ok() {
                rm_w.expect("worker remove_worktree");
                assert!(!Path::new(&wb.root_path).exists(), "worker mount dir should be removed");
            }
        }
        let rm_l = rt.block_on(backend.remove_worktree(&lead_binding));
        if let Err(e) = &rm_l {
            eprintln!("warning: lead remove_worktree failed: {e}");
        }
        if test_result.is_ok() {
            rm_l.expect("lead remove_worktree");
            assert!(
                !Path::new(&lead_binding.root_path).exists(),
                "lead mount dir should be removed"
            );
        }
        let _ = fs::remove_dir_all(&base);
        test_result.unwrap();
    }
}
