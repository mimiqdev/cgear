use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::ids::{IsoDateTime, RunId, ThreadId};

macro_rules! entity_id {
    ($name:ident, $prefix:expr) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            pub fn generate() -> Self {
                Self(format!("{}_{}", $prefix, uuid::Uuid::new_v4()))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_owned())
            }
        }
    };
}

entity_id!(TerminalId, "term");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceMode {
    Shared,
    Worktree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceBackendKind {
    GitWorktree,
    #[serde(rename = "layerfs")]
    Layerfs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerfsStoreKind {
    Sqlite,
    Postgres,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsBindingMeta {
    pub store: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_kind: Option<LayerfsStoreKind>,
    pub project: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_branch: Option<String>,
    pub workspace_handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_layerfs_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_commit_id: Option<String>,
}

/// Single provenance history entry returned by `WorkspaceBackend::file_history_provenance`.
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
    #[serde(default, alias = "created_at")]
    pub created_at: Option<String>,
}

/// Paginated provenance history result returned by `WorkspaceBackend::file_history_provenance`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsFileHistoryPage {
    pub entries: Vec<LayerfsFileHistoryEntry>,
    pub truncated: bool,
}

/// Compaction summary returned by `WorkspaceBackend::compact_store`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsCompactResult {
    pub store: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, alias = "freed_bytes")]
    pub freed_bytes: u64,
    #[serde(default, alias = "dead_bytes", skip_serializing_if = "Option::is_none")]
    pub dead_bytes: Option<u64>,
    #[serde(default, alias = "discarded_bytes", skip_serializing_if = "Option::is_none")]
    pub discarded_bytes: Option<u64>,
    #[serde(default, alias = "reusable_bytes", skip_serializing_if = "Option::is_none")]
    pub reusable_bytes: Option<u64>,
    #[serde(default, alias = "generation_before", skip_serializing_if = "Option::is_none")]
    pub generation_before: Option<u64>,
    #[serde(default, alias = "generation_after", skip_serializing_if = "Option::is_none")]
    pub generation_after: Option<u64>,
    #[serde(default, alias = "peak_temp_bytes", skip_serializing_if = "Option::is_none")]
    pub peak_temp_bytes: Option<u64>,
    #[serde(default, alias = "residue_bytes", skip_serializing_if = "Option::is_none")]
    pub residue_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_bytes_before: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_bytes_after: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate: Option<bool>,
}

/// Background initialization state for a project's LayerFS base snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerfsProjectInitState {
    Idle,
    Initializing,
    Ready,
    Failed,
}

/// Status returned by `GET /api/projects/{project_id}/layerfs/status` and `POST .../layerfs/init`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsProjectStatus {
    pub project_id: String,
    pub state: LayerfsProjectInitState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerfsCapability {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_route: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBackendCapabilities {
    pub git_worktree: bool,
    pub layerfs: LayerfsCapability,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBinding {
    pub mode: WorkspaceMode,
    pub backend: WorkspaceBackendKind,
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// Nested checkouts relative to both the registered project and the isolated root.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repositories: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layerfs: Option<LayerfsBindingMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceBackendError {
    Unsupported {
        backend: WorkspaceBackendKind,
        operation: String,
    },
    Unavailable {
        backend: WorkspaceBackendKind,
        reason: String,
    },
    MountUnavailable {
        path: String,
        reason: String,
        remediation: Option<String>,
    },
    MountBroken {
        path: String,
        reason: String,
        remediation: Option<String>,
    },
    CapacityExceeded {
        reason: String,
        remediation: Option<String>,
    },
    NotARepository(String),
    Io(String),
    CommandFailed(String),
}

impl WorkspaceBackendError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unsupported { .. } | Self::Unavailable { .. } => "workspace_backend_unavailable",
            Self::MountUnavailable { .. } => "workspace_mount_unavailable",
            Self::MountBroken { .. } => "workspace_mount_broken",
            Self::CapacityExceeded { .. } => "workspace_capacity_exceeded",
            Self::NotARepository(_) => "workspace_not_a_repository",
            Self::Io(_) => "workspace_io_error",
            Self::CommandFailed(_) => "workspace_command_failed",
        }
    }
}

impl fmt::Display for WorkspaceBackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported { backend, operation } => {
                write!(f, "workspace backend {backend:?} does not support {operation}")
            }
            Self::Unavailable { backend, reason } => {
                write!(f, "workspace backend {backend:?} is unavailable: {reason}")
            }
            Self::MountUnavailable {
                path,
                reason,
                remediation,
            } => {
                if let Some(hint) = remediation {
                    write!(f, "workspace mount unavailable at {path}: {reason} ({hint})")
                } else {
                    write!(f, "workspace mount unavailable at {path}: {reason}")
                }
            }
            Self::MountBroken {
                path,
                reason,
                remediation,
            } => {
                if let Some(hint) = remediation {
                    write!(f, "workspace mount broken at {path}: {reason} ({hint})")
                } else {
                    write!(f, "workspace mount broken at {path}: {reason}")
                }
            }
            Self::CapacityExceeded {
                reason,
                remediation,
            } => {
                if let Some(hint) = remediation {
                    write!(f, "workspace capacity exceeded: {reason} ({hint})")
                } else {
                    write!(f, "workspace capacity exceeded: {reason}")
                }
            }
            Self::NotARepository(path) => write!(f, "{path} is not a git repository"),
            Self::Io(message) => write!(f, "workspace io error: {message}"),
            Self::CommandFailed(message) => write!(f, "workspace command failed: {message}"),
        }
    }
}

impl std::error::Error for WorkspaceBackendError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(tag = "kind", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum WorktreeBranch {
    New { name: String },
    Existing { name: String, head_sha: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePullRequest {
    pub url: String,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFastForward {
    pub branch: String,
    pub local_sha: String,
    pub target: WorktreePullRequest,
}

/// Abstraction over a thread's execution workspace (shared checkout, Git worktree, or LayerFS).
#[async_trait]
pub trait WorkspaceBackend: Send + Sync {
    fn kind(&self) -> WorkspaceBackendKind;

    fn has_backend(&self, kind: WorkspaceBackendKind) -> bool {
        self.kind() == kind
    }

    /// Fail-closed check verifying that an existing binding is mounted/present and usable.
    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
        if binding.backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend: binding.backend,
                reason: format!("workspace backend {:?} is not registered", binding.backend),
            });
        }
        Ok(())
    }

    /// Verify that a managed workspace binding still belongs to `thread_id` under `project_root`.
    fn validate_managed_workspace(
        &self,
        _project_root: &std::path::Path,
        _thread_id: &ThreadId,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        if binding.backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend: binding.backend,
                reason: format!("workspace backend {:?} is not registered", binding.backend),
            });
        }
        Ok(())
    }

    /// Resolve and fetch before acquiring the orchestration command lock.
    async fn fetch_pull_request_base(
        &self,
        _repo_root: &str,
        _selection: &WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "pull request worktree".to_owned(),
        })
    }

    async fn fetch_pull_request_base_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        selection: &WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.fetch_pull_request_base(repo_root, selection).await
    }

    /// Verify the live checkout and associate the review branch with its source PR.
    fn finish_pull_request_checkout(
        &self,
        _binding: &WorkspaceBinding,
        _selection: &WorktreePullRequest,
    ) -> Result<(), WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "record pull request checkout".to_owned(),
        })
    }

    async fn checkout_existing_branch(
        &self,
        _repo_root: &str,
        _thread_id: &ThreadId,
        _branch: &str,
        _expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "checkout existing branch".to_owned(),
        })
    }

    async fn checkout_existing_branch_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.checkout_existing_branch(repo_root, thread_id, branch, expected_sha)
            .await
    }

    /// Optional pre-lock hook to initialize slow backend state (such as LayerFS `project init`)
    /// without holding the orchestration command lock.
    async fn prewarm_project(&self, _repo_root: &str) -> Result<(), WorkspaceBackendError> {
        Ok(())
    }

    async fn prewarm_project_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
    ) -> Result<(), WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.prewarm_project(repo_root).await
    }

    async fn prepare_worktree(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError>;

    async fn prepare_worktree_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.prepare_worktree(repo_root, thread_id, base_ref, new_branch)
            .await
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
            backend: self.kind(),
            operation: "multi-repository task folder".to_owned(),
        })
    }

    async fn prepare_task_folder_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
        repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.prepare_task_folder(repo_root, thread_id, base_ref, new_branch, repositories)
            .await
    }

    async fn remove_worktree(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError>;

    /// Persist a backend-native snapshot commit at a turn boundary.
    /// Backends without separate filesystem commits return `Ok(None)`.
    async fn commit_workspace_state(
        &self,
        _binding: &WorkspaceBinding,
        _message: &str,
        _caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        Ok(None)
    }

    /// Compare immutable LayerFS commits, including untracked files outside Git.
    async fn candidate_diff_stats(
        &self,
        _binding: &WorkspaceBinding,
        _base: &str,
        _commit: &str,
        _caller: &str,
    ) -> Result<crate::CandidateDiffStats, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "candidate_diff_stats".to_owned(),
        })
    }

    /// Switch an isolated mount to an exact snapshot and commit the restored state.
    /// The old branch remains recoverable until the caller publishes the new binding.
    async fn restore_workspace_snapshot(
        &self,
        _binding: &WorkspaceBinding,
        _thread_id: &ThreadId,
        _commit: &str,
        _caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "restore_workspace_snapshot".to_owned(),
        })
    }

    /// Retire an unreferenced branch without touching the replacement mount.
    async fn retire_workspace_branch(
        &self,
        _binding: &WorkspaceBinding,
        _caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "retire_workspace_branch".to_owned(),
        })
    }

    /// Safely recover and remount an existing isolated workspace binding.
    async fn remount_workspace(
        &self,
        _binding: &WorkspaceBinding,
        _caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "remount_workspace".to_owned(),
        })
    }

    /// Non-destructively refresh the project's shared base snapshot so new threads
    /// see the latest clean commit without mutating active thread branches.
    async fn refresh_project_base(
        &self,
        _repo_root: &str,
        _caller: &str,
    ) -> Result<String, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "refresh_project_base".to_owned(),
        })
    }

    /// Fork a child isolated workspace from an existing parent binding (Lead -> Worker / Arena).
    async fn prepare_child_from_parent(
        &self,
        _parent_binding: &WorkspaceBinding,
        _child_thread_id: &ThreadId,
        _at_commit: Option<&str>,
        _caller: &str,
        _new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "prepare_child_from_parent".to_owned(),
        })
    }

    async fn prepare_child_from_parent_for(
        &self,
        backend: WorkspaceBackendKind,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        if backend != self.kind() {
            return Err(WorkspaceBackendError::Unavailable {
                backend,
                reason: format!("workspace backend {backend:?} is not registered"),
            });
        }
        self.prepare_child_from_parent(
            parent_binding,
            child_thread_id,
            at_commit,
            caller,
            new_branch,
        )
        .await
    }

    /// Query file provenance history across parent/child branches (`--traversal provenance`).
    async fn file_history_provenance(
        &self,
        _binding: &WorkspaceBinding,
        _rel_path: &str,
        _caller: &str,
    ) -> Result<LayerfsFileHistoryPage, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "file_history_provenance".to_owned(),
        })
    }

    /// Read-only probe returning the initialized base commit if the project exists in the backend store.
    async fn get_project_base_status(
        &self,
        _repo_root: &str,
        _caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "get_project_base_status".to_owned(),
        })
    }

    /// Reclaim dead bytes from the backend store (`layerfs store compact`).
    async fn compact_store(
        &self,
        _caller: &str,
    ) -> Result<LayerfsCompactResult, WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "compact_store".to_owned(),
        })
    }

    /// Unmount an isolated workspace while preserving its branch and committed state in the store.
    async fn unmount_workspace(
        &self,
        _binding: &WorkspaceBinding,
        _caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        Err(WorkspaceBackendError::Unsupported {
            backend: self.kind(),
            operation: "unmount_workspace".to_owned(),
        })
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError>;

    /// Returns `Some(true)` if the backend's worktree path for `thread_id` already exists on disk,
    /// `Some(false)` if it does not yet exist, or `None` if unknown.
    fn worktree_path_exists(&self, _thread_id: &ThreadId) -> Option<bool> {
        None
    }

    fn worktree_path_exists_for(
        &self,
        backend: WorkspaceBackendKind,
        thread_id: &ThreadId,
    ) -> Option<bool> {
        if backend != self.kind() {
            return None;
        }
        self.worktree_path_exists(thread_id)
    }
}

// --- VCS & Diff types ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GitChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    #[serde(default)]
    pub staged: bool,
    #[serde(default)]
    pub unstaged: bool,
    pub status: GitChangeStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSnapshot {
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    pub has_primary_remote: bool,
    pub is_default_ref: bool,
    pub has_upstream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_ref: Option<String>,
    pub ahead_of_default_count: u32,
    #[serde(default)]
    pub ahead: u32,
    #[serde(default)]
    pub behind: u32,
    #[serde(default)]
    pub entries: Vec<GitChangeEntry>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitRefKind {
    #[default]
    All,
    Local,
    Remote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    pub name: String,
    #[serde(default)]
    pub current: bool,
    pub is_default: bool,
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub is_remote: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanFoldersResult {
    pub workspace_root: String,
    pub is_git_repository: bool,
    pub code_workspace_file: Option<String>,
    pub folders: Vec<WorkspaceScannedFolder>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScannedFolder {
    pub path: String,
    pub name: String,
    pub is_git_repository: bool,
    pub source: WorkspaceFolderSource,
    pub has_commits: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceFolderSource {
    Child,
    CodeWorkspace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchesSnapshot {
    /// Opaque, JS-safe equality token for the complete local and remote ref set.
    pub refs_revision: u64,
    pub is_repo: bool,
    pub has_primary_remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_at_repository_root: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(default)]
    pub branches: Vec<GitBranchInfo>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<usize>,
    #[serde(default)]
    pub total_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGitRemoteInfo {
    pub is_git_repo: bool,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFilePatch {
    pub path: String,
    #[serde(default)]
    pub staged: bool,
    pub patch: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub commit_sha: String,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitActionErrorKind {
    HookFailed,
    RemoteRejected,
    NothingToCommit,
    NoUpstream,
    NotAGitRepo,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitOperationResult {
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<GitActionErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitStackedAction {
    Commit,
    CommitPush,
    CommitPushPr,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStackedResume {
    pub step: GitResumeStep,
    pub commit: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitResumeStep {
    Push,
    PullRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStackedActionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
    pub action: GitStackedAction,
    #[serde(default)]
    pub feature_branch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<GitStackedResume>,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub stage_all: bool,
    /// Exact repository-relative status paths. Commits their full working copies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStackedStepResult {
    pub step: String,
    pub ok: bool,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stderr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<GitActionErrorKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStackedActionResult {
    pub ok: bool,
    #[serde(default)]
    pub steps: Vec<GitStackedStepResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<GitActionErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub author: String,
    pub committed_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitsSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub commits: Vec<GitCommitSummary>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitDiffScope {
    #[default]
    Working,
    Staged,
    Unstaged,
    BranchBase,
    Commit,
    Checkpoint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewDiffChangeType {
    Change,
    RenamePure,
    RenameChanged,
    New,
    Deleted,
}

pub const REVIEW_FILE_GROUP_LIMIT: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffFileInput {
    pub path: String,
    pub previous_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffFileContentsInput {
    pub scope: GitDiffScope,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
    pub old_path: String,
    pub new_path: String,
    pub change_type: ReviewDiffChangeType,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffFileContentsResult {
    pub old_contents: String,
    pub new_contents: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffGroupRequest {
    #[serde(default)]
    pub include_file_fingerprints: bool,
    pub scope: GitDiffScope,
    pub target_ref: Option<String>,
    pub base_ref: Option<String>,
    pub ignore_whitespace: bool,
    pub files: Vec<ReviewDiffFileInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffGroup {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub fingerprints: std::collections::BTreeMap<String, String>,
    /// Only complete, unambiguously matched sections. Retry omitted files individually.
    pub patches: Vec<GitFilePatch>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffFileStat {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub path: String,
    pub previous_path: Option<String>,
    pub change_type: ReviewDiffChangeType,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsDiffSnapshot {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_mode: Option<ReviewCompletionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<ReviewDiffFileStat>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub patches_deferred: bool,
    pub scope: GitDiffScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default)]
    pub staged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub ignore_whitespace: bool,
    pub patch: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub binary: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewCompletionMode {
    Unchanged,
    AppendFiles,
}

// --- Checkpoint types ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointStatus {
    Pending,
    Captured,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub id: String,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub git_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layerfs_commit_id: Option<String>,
    pub status: CheckpointStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRollbackSafety {
    pub safe: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub dirty_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnRepositoryDiff {
    pub name: String,
    pub repository_path: String,
    pub relative_path: String,
    pub diff: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnDiff {
    pub thread_id: ThreadId,
    pub from_turn_count: usize,
    pub to_turn_count: usize,
    pub diff: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<ThreadTurnRepositoryDiff>>,
}

// --- Filesystem types ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    #[serde(default)]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub exists: bool,
    pub path: String,
    pub content: String,
    pub sha256: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub binary: bool,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileWriteRequest {
    pub path: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_revisions: Option<Vec<String>>,
    /// Publish only if no file exists, including an empty file.
    #[serde(default)]
    pub create_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWriteResult {
    pub path: String,
    pub sha256: String,
    #[serde(default)]
    pub conflict: bool,
    pub missing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchMatchRange {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchMatch {
    pub path: String,
    pub line: u32,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub match_ranges: Vec<FileSearchMatchRange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContentSearchResult {
    pub matches: Vec<FileSearchMatch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub regex_fallback_error: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredFileEntry {
    pub path: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredFilesResult {
    pub files: Vec<IgnoredFileEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsBrowseEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_git_repo: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsBrowseResult {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_path: Option<String>,
    pub entries: Vec<FsBrowseEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileEntryKind {
    File,
    Directory,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntryFilter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<FileEntryKind>,
    #[serde(default)]
    pub image_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntryMatch {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntrySearchResult {
    pub query: String,
    pub matches: Vec<FileEntryMatch>,
    pub truncated: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectScriptIcon {
    #[default]
    Play,
    Test,
    Lint,
    Configure,
    Build,
    Debug,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScriptOptions {
    #[serde(default)]
    pub icon: ProjectScriptIcon,
    #[serde(default)]
    pub run_on_worktree_create: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_on_settle: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_on_settle: Option<bool>,
    #[serde(rename = "async", default, skip_serializing_if = "Option::is_none")]
    pub asynchronous: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_open_preview: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScript {
    #[serde(flatten)]
    pub options: ProjectScriptOptions,
    pub id: String,
    pub name: String,
    pub command: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunProjectScriptRequest {
    pub script: ProjectScript,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_terminal_id: Option<TerminalId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScriptSettings {
    pub revision: String,
    pub scripts: Vec<ProjectScript>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveProjectScriptsRequest {
    pub expected_revision: String,
    pub scripts: Vec<ProjectScript>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSetupSnapshot {
    pub attempt: String,
    pub status: String,
    pub terminal_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryWorktreeSetup {
    pub attempt: String,
    pub expected_revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScriptsSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<WorktreeSetupSnapshot>,
    pub revision: String,
    pub warnings: Vec<String>,
    pub scripts: Vec<ProjectScript>,
}

// --- Terminal PTY types ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: TerminalId,
    pub thread_id: ThreadId,
    pub cwd: String,
    pub shell: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub created_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCreateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_on_settle: Option<bool>,
    pub cols: u16,
    pub rows: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
}

// --- Forge & Pull Request types ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForgeKind {
    Github,
    Forgejo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestState {
    Open,
    Draft,
    Merged,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestReviewState {
    Approved,
    ChangesRequested,
    ReviewRequired,
    Commented,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CiCheckStatus {
    Passing,
    Failing,
    Pending,
    Neutral,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheck {
    pub name: String,
    pub status: CiCheckStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestInfo {
    pub forge: ForgeKind,
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: PullRequestState,
    pub head_branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_cross_repository: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_repository_name_with_owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_repository_owner_login: Option<String>,
    pub base_branch: String,
    pub review_state: PullRequestReviewState,
    pub ci_status: CiCheckStatus,
    #[serde(default)]
    pub checks: Vec<PullRequestCheck>,
    #[serde(default)]
    pub checks_passed: u32,
    #[serde(default)]
    pub checks_failed: u32,
    #[serde(default)]
    pub checks_pending: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_files: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PullRequestDiffFileStatus {
    Added,
    Modified,
    Removed,
    Renamed,
    Copied,
    Changed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestDiffFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub status: PullRequestDiffFileStatus,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_omitted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestDiffResponse {
    pub forge: ForgeKind,
    pub repo: String,
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub files: Vec<PullRequestDiffFile>,
    #[serde(default)]
    pub total_additions: u32,
    #[serde(default)]
    pub total_deletions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPullRequestSnapshot {
    /// Current commit of a local branch explicitly linked to the returned PR.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_local_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forge: Option<ForgeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub fetched_at: IsoDateTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PullRequestLinkSource {
    Manual,
    Created,
    Agent,
    Stack,
    StackDismissed,
}

impl PullRequestLinkSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Created => "created",
            Self::Agent => "agent",
            Self::Stack => "stack",
            Self::StackDismissed => "stack-dismissed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "manual" => Some(Self::Manual),
            "created" => Some(Self::Created),
            "agent" => Some(Self::Agent),
            "stack" => Some(Self::Stack),
            "stack-dismissed" => Some(Self::StackDismissed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PullRequestWatchUntil {
    Checks,
    Merged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPullRequestWatch {
    pub started_at: IsoDateTime,
    pub head_sha: Option<String>,
    #[serde(default)]
    pub failed_checks: Vec<String>,
    #[serde(default)]
    pub passed: bool,
    #[serde(default)]
    pub passed_checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owed_checks: Vec<String>,
    pub remarks_through: IsoDateTime,
    #[serde(default)]
    pub remark_ids: Vec<String>,
    #[serde(default)]
    pub conflicting: bool,
    #[serde(default)]
    pub wakes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_pending: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<PullRequestWatchUntil>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_at: Option<IsoDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPullRequestLink {
    pub thread_id: ThreadId,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub source: PullRequestLinkSource,
    pub linked_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<PullRequestInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<ThreadPullRequestWatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_watch: Option<ThreadPullRequestWatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCreateRequest {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(default)]
    pub draft: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiLogsResult {
    pub forge: ForgeKind,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_name: Option<String>,
    pub logs: String,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiRerunResult {
    pub forge: ForgeKind,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub triggered: bool,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiLogsResponse {
    pub ok: bool,
    pub output: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiRerunResponse {
    pub ok: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PullRequestActivityKind {
    Comments,
    Reviews,
    Commits,
    Artifacts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestArtifactMetadata {
    pub name: String,
    pub artifact_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestActivityEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<PullRequestArtifactMetadata>,
    pub id: String,
    pub author: String,
    pub text: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_state: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestActivityPage {
    pub number: u64,
    pub head_branch: String,
    pub kind: PullRequestActivityKind,
    pub entries: Vec<PullRequestActivityEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_page: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewThread {
    pub id: String,
    pub path: String,
    pub line: Option<u64>,
    pub side: ReviewSide,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub comments: Vec<PullRequestActivityEntry>,
    pub next_comments_cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewSide {
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", rename_all_fields = "camelCase")]
pub enum PullRequestDiscussionPage {
    Threads {
        threads: Vec<PullRequestReviewThread>,
        next_cursor: Option<String>,
    },
    Replies {
        review_thread_id: String,
        comments: Vec<PullRequestActivityEntry>,
        next_cursor: Option<String>,
    },
}

/// Point-in-time observations only. A subsequent removal must recheck under a lease.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskFolderInspection {
    pub blockers: Vec<String>,
    pub checkouts: Vec<TaskCheckoutInspection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCheckoutInspection {
    pub path: String,
    pub blockers: Vec<String>,
}

// ---------------------------------------------------------------------------
// Issue linking & reading (GitHub + Forgejo)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueState {
    Open,
    Closed,
}

impl IssueState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Closed => "closed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueLinkSource {
    Manual,
    Agent,
}

impl IssueLinkSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Agent => "agent",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "manual" => Some(Self::Manual),
            "agent" => Some(Self::Agent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueComment {
    pub id: String,
    pub author: Option<String>,
    pub body: String,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSummary {
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub display_key: String,
    pub title: String,
    pub state: IssueState,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    pub author: Option<String>,
    pub updated_at: IsoDateTime,
    pub comment_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetail {
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub display_key: String,
    pub title: String,
    pub state: IssueState,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    pub author: Option<String>,
    pub body: String,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub closed_at: Option<IsoDateTime>,
    pub comment_count: u32,
    #[serde(default)]
    pub comments: Vec<IssueComment>,
    pub comments_truncated: bool,
    pub writable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadIssueLink {
    pub thread_id: ThreadId,
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub display_key: String,
    pub title: String,
    pub state: IssueState,
    pub source: IssueLinkSource,
    pub linked_at: IsoDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadIssuesResponse {
    pub issues: Vec<ThreadIssueLink>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueListResponse {
    pub forge: ForgeKind,
    pub host: String,
    pub repository: String,
    pub issues: Vec<IssueSummary>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueCommentCreateRequest {
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkIssueRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layerfs_binding_meta_round_trips_positioning_b_fields() {
        let meta = LayerfsBindingMeta {
            store: "cgear".to_owned(),
            store_kind: Some(LayerfsStoreKind::Sqlite),
            project: "cgear/app".to_owned(),
            branch: "worker/task_1".to_owned(),
            parent_branch: Some("topic/topic_1".to_owned()),
            workspace_handle: "host:worker-task_1".to_owned(),
            workspace_id: Some("ws_123".to_owned()),
            caller: Some("topic:topic_1:worker:thread_1".to_owned()),
            base_layerfs_commit: Some("abc".to_owned()),
            last_commit_id: Some("def".to_owned()),
        };
        let value = serde_json::to_value(&meta).expect("serialize");
        assert_eq!(value["storeKind"], "sqlite");
        assert_eq!(value["parentBranch"], "topic/topic_1");
        assert_eq!(value["workspaceId"], "ws_123");
        assert_eq!(value["caller"], "topic:topic_1:worker:thread_1");
        assert!(value.get("mountId").is_none());

        let parsed: LayerfsBindingMeta = serde_json::from_value(value).expect("deserialize");
        assert_eq!(parsed, meta);

        let pg: LayerfsStoreKind = serde_json::from_str("\"postgres\"").expect("deserialize pg");
        assert_eq!(pg, LayerfsStoreKind::Postgres);
        assert_eq!(serde_json::to_string(&pg).expect("serialize pg"), "\"postgres\"");

        let minimal: LayerfsBindingMeta = serde_json::from_value(serde_json::json!({
            "store": "cgear",
            "project": "cgear/app",
            "branch": "thread/t1",
            "workspaceHandle": "host:thread-t1"
        }))
        .expect("deserialize minimal");
        assert_eq!(minimal.store_kind, None);
        assert_eq!(minimal.parent_branch, None);
        assert_eq!(minimal.workspace_id, None);
        assert_eq!(minimal.caller, None);
    }

    #[test]
    fn workspace_backend_error_codes_cover_layerfs_runtime_states() {
        let broken = WorkspaceBackendError::MountBroken {
            path: "/mnt/lfs/t1".to_owned(),
            reason: "EIO after parallel rm".to_owned(),
            remediation: Some("remount workspace".to_owned()),
        };
        assert_eq!(broken.code(), "workspace_mount_broken");
        assert!(broken.to_string().contains("EIO after parallel rm"));
        assert!(broken.to_string().contains("remount workspace"));

        let capacity = WorkspaceBackendError::CapacityExceeded {
            reason: "daemon workspace slots full".to_owned(),
            remediation: Some("unmount idle workspaces".to_owned()),
        };
        assert_eq!(capacity.code(), "workspace_capacity_exceeded");
        assert!(capacity.to_string().contains("daemon workspace slots full"));
        assert!(capacity.to_string().contains("unmount idle workspaces"));
    }
}
