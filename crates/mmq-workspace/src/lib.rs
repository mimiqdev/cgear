//! Workspace runtime for mmq-studio: Git worktrees, optional LayerFS backend,
//! VCS/diff inspection, filesystem access, checkpoints, handoff bundles, and PTY sessions.

pub use mmq_contracts::{
    CheckpointRecord, CheckpointRollbackSafety, CheckpointStatus, CiCheckStatus, CiLogsResult,
    CiRerunResult, FileContent, FileEntry, FileSearchMatch, FileWriteRequest, FileWriteResult,
    ForgeKind, GitBranchInfo, GitBranchesSnapshot, GitChangeEntry, GitChangeStatus,
    GitCommitRequest, GitCommitResult, GitFilePatch, GitStatusSnapshot, HandoffUntrackedFile,
    HandoffWorkspaceBundle, HandoffWorkspaceSummary, PullRequestCheck, PullRequestCreateRequest,
    PullRequestInfo, PullRequestReviewState, PullRequestState, TerminalCreateRequest, TerminalId,
    TerminalSessionInfo, ThreadPullRequestSnapshot, WorkspaceBackend, WorkspaceBackendError,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};

pub mod checkpoint;
pub mod filesystem;
pub mod forge;
pub mod pty;
pub mod vcs;
pub mod worktree;

pub use checkpoint::{
    capture_checkpoint, check_rollback_safety, checkpoint_ref, rollback_to_checkpoint,
};
pub use filesystem::{
    list_entries, read_file, resolve_safe_path, search_files, write_file,
};
pub use forge::{
    DEFAULT_MAX_CI_LOG_BYTES, ForgeRemote, create_pull_request, current_branch,
    detect_forge_remote, fetch_ci_logs, get_branch_pull_request, parse_forge_remote,
    parse_github_pr_json, rerun_ci,
};
pub use pty::{PTY_RING_BUFFER_BYTES, PtyEvent, PtyManager};
pub use vcs::{
    MAX_DIFF_PATCH_BYTES, MAX_HANDOFF_BUNDLE_BYTES, apply_handoff_bundle, export_handoff_bundle,
    file_sha256, git_checkout_branch, git_commit, git_discard_file, git_file_diff,
    git_list_branches, git_stage_file, git_status, git_unstage_file, summarize_handoff_workspace,
};
pub use worktree::{
    GitWorktreeBackend, LayerFsStubBackend, branch_name_for_thread, worktree_path_for_thread,
};
