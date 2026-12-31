//! Workspace runtime for c-gear: Git worktrees, optional LayerFS backend,
//! VCS/diff inspection, filesystem access, checkpoints, handoff bundles, and PTY sessions.

pub use cgear_contracts::{
    CheckpointRecord, CheckpointRollbackSafety, CheckpointStatus, CiCheckStatus, CiLogsResponse,
    CiLogsResult, CiRerunResponse, CiRerunResult, FileContent, FileContentSearchResult, FileEntry,
    FileEntryMatch, FileEntrySearchResult, FileSearchMatch, FileSearchMatchRange,
    FileWriteRequest, FileWriteResult, ForgeKind, FsBrowseEntry, FsBrowseResult,
    GitActionErrorKind, GitBranchInfo, GitBranchesSnapshot, GitChangeEntry, GitChangeStatus,
    GitCommitRequest, GitCommitResult, GitCommitSummary, GitCommitsSnapshot, GitDiffScope,
    GitFilePatch, GitOperationResult, GitRefKind, GitStackedAction, GitStackedActionRequest,
    GitStackedActionResult, GitStackedStepResult, GitStatusSnapshot, HandoffUntrackedFile,
    HandoffWorkspaceBundle, HandoffWorkspaceSummary, IgnoredFileEntry, IgnoredFilesResult,
    ProjectGitRemoteInfo, ProjectScript, ProjectScriptsSnapshot, PullRequestCheck,
    PullRequestCreateRequest,
    PullRequestInfo, PullRequestReviewState, PullRequestState, TerminalCreateRequest, TerminalId,
    TerminalSessionInfo, ThreadPullRequestSnapshot, ThreadTurnDiff, ThreadTurnRepositoryDiff,
    VcsDiffSnapshot, WorkspaceBackend, WorkspaceBackendCapabilities, WorkspaceBackendError,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode, LayerfsBindingMeta, LayerfsCapability,
};

pub mod checkpoint;
pub mod clone;
mod commit_selection;
mod feature_branch;
pub mod filesystem;
pub mod folders;
pub mod forge;
pub mod forge_issues;
pub mod layerfs;
pub mod layerfs_probe;
pub mod pr_head;
mod git_progress;
pub mod pty;
pub mod router;
pub mod stacked;
pub mod vcs;
#[cfg(target_os = "linux")]
pub mod vcs_watch;
pub mod worktree;

pub use checkpoint::{
    CHECKPOINT_DIFF_TRUNCATED_MARKER, EMPTY_TREE_SHA, baseline_checkpoint_ref,
    capture_baseline_checkpoint, capture_checkpoint, check_rollback_safety, checkpoint_base_ref,
    checkpoint_ref, diff_checkpoint_refs, diff_thread_repositories,
    discover_nested_git_repositories, inspect_checkpoint_evidence, rollback_to_checkpoint,
};
pub use filesystem::{
    browse_directory, discover_project_scripts, list_entries, list_ignored_files, read_file,
    resolve_safe_path, search_file_entries, search_files, search_files_advanced,
    search_files_content, search_files_with_options, write_file,
};
pub use forge::{
    DEFAULT_MAX_CI_LOG_BYTES, DEFAULT_PR_LIST_LIMIT, ForgeRemote, MAX_PR_LIST_LIMIT,
    create_pull_request, current_branch, detect_forge_remote, fetch_ci_logs,
    get_branch_pull_request, list_pull_requests_with_details, parse_forge_remote,
    parse_github_pr_json, rerun_ci,
};
pub use layerfs::{
    DEFAULT_LAYERFS_COMMAND_TIMEOUT, DEFAULT_LAYERFS_INIT_TIMEOUT, DEFAULT_LAYERFS_STORE_NAME,
    IGNORED_ONLY_LWW_RULES, LayerfsBackend, LayerfsBackendConfig, LayerfsCaller,
    LayerfsCommitResult, LayerfsFileHistoryEntry, LayerfsFileHistoryPage, LayerfsWorkspaceHealth,
    build_ignored_only_lww_rules, classify_workspace_status, derive_project_slug,
    validate_ignored_only_lww_policy,
};
pub use layerfs_probe::{
    MIN_LAYERFS_VERSION, parse_layerfs_version, platform_mount_route, probe_layerfs_capability,
};
pub use pty::{PTY_RING_BUFFER_BYTES, PtyEvent, PtyManager};
pub use router::WorkspaceBackendRouter;
pub use vcs::{
    DEFAULT_READONLY_DIFF_MAX_BYTES, DEFAULT_READONLY_LOG_LIMIT, DEFAULT_READONLY_LOG_MAX_BYTES,
    DEFAULT_READONLY_STATUS_MAX_FILES, MAX_DIFF_PATCH_BYTES, MAX_HANDOFF_BUNDLE_BYTES,
    MAX_READONLY_DIFF_MAX_BYTES, MAX_READONLY_LOG_LIMIT, MAX_READONLY_LOG_MAX_BYTES,
    MAX_READONLY_STATUS_MAX_FILES, MIN_READONLY_DIFF_MAX_BYTES, MIN_READONLY_LOG_MAX_BYTES,
    ReadOnlyGitDiff, ReadOnlyGitDiffRequest, ReadOnlyGitLog, ReadOnlyGitLogRequest,
    ReadOnlyGitStatus, ReadOnlyGitStatusCounts, apply_handoff_bundle, classify_git_error,
    export_handoff_bundle, file_sha256, git_checkout_branch, git_commit, git_diff_scoped,
    git_discard_file, git_file_diff, git_init, git_list_branch_commits, git_list_branches,
    git_list_branches_filtered, git_list_branches_paged, git_pull, git_push, git_remote_info,
    git_stage_all,
    git_stage_file, git_status, git_unstage_file, readonly_git_diff, readonly_git_log,
    readonly_git_status, summarize_handoff_workspace, validate_readonly_git_ref,
    validate_readonly_repo_path,
};
pub use worktree::{
    GitWorktreeBackend, branch_name_for_thread, worktree_path_for_thread,
};
